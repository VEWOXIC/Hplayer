#!/usr/bin/env python
"""HolyPlayer AI sidecar.

Local-only SigLIP2 embedding service. The Node main process starts this
process, talks to it over 127.0.0.1 with a per-run token, and stops it when
HolyPlayer exits. No request leaves the machine.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import queue
import sqlite3
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

import numpy as np

VERSION = "1.1.1"

# The vision encoder is 224px. Keeping the source a little larger avoids
# decoding 4K frames just to throw the pixels away in the processor.
MAX_IMAGE_SIDE = 512
MAX_VIDEO_SIDE = 448


def log_event(payload):
    try:
        print(json.dumps(payload, ensure_ascii=False), flush=True)
    except Exception:
        pass


def l2norm(mat):
    mat = np.asarray(mat, dtype=np.float32)
    if mat.ndim == 1:
        norm = np.linalg.norm(mat)
        return mat / norm if norm > 1e-8 else mat
    norm = np.linalg.norm(mat, axis=1, keepdims=True)
    norm[norm < 1e-8] = 1.0
    return mat / norm


def pack_vector(vec):
    arr = np.asarray(vec, dtype=np.float16).reshape(-1)
    return arr.tobytes()


def unpack_vector(blob):
    if not blob:
        return None
    arr = np.frombuffer(blob, dtype=np.float16).astype(np.float32)
    return l2norm(arr)


def clamp(value, low, high):
    return max(low, min(high, value))


class Store:
    def __init__(self, db_path):
        self.path = db_path
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(db_path, check_same_thread=False, timeout=30)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self._init()
        self._cache_key = None
        self._cache_ids = []
        self._cache_mat = np.zeros((0, 0), dtype=np.float32)
        self._cache_meta = {}

    def _init(self):
        with self.lock:
            self.conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS meta (
                  key TEXT PRIMARY KEY,
                  value TEXT
                );
                CREATE TABLE IF NOT EXISTS media (
                  id TEXT PRIMARY KEY,
                  path TEXT NOT NULL,
                  kind TEXT NOT NULL,
                  mtime REAL NOT NULL,
                  size INTEGER NOT NULL,
                  width INTEGER DEFAULT 0,
                  height INTEGER DEFAULT 0,
                  duration REAL DEFAULT 0,
                  vector BLOB,
                  dim INTEGER DEFAULT 0,
                  frame_count INTEGER DEFAULT 0,
                  model TEXT NOT NULL,
                  updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_media_model ON media(model);
                CREATE TABLE IF NOT EXISTS segments (
                  media_id TEXT NOT NULL,
                  idx INTEGER NOT NULL,
                  start REAL NOT NULL,
                  end REAL NOT NULL,
                  vector BLOB NOT NULL,
                  PRIMARY KEY (media_id, idx)
                );
                """
            )
            self.conn.commit()

    def set_meta(self, key, value):
        with self.lock:
            self.conn.execute(
                "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (str(key), str(value)),
            )
            self.conn.commit()

    def get_meta(self, key):
        with self.lock:
            row = self.conn.execute("SELECT value FROM meta WHERE key=?", (str(key),)).fetchone()
            return row["value"] if row else None

    def get_media(self, media_id, model):
        with self.lock:
            row = self.conn.execute(
                "SELECT * FROM media WHERE id=? AND model=?", (str(media_id), str(model))
            ).fetchone()
            return dict(row) if row else None

    def upsert_media(self, item, vector, model, segments=None, frame_count=0):
        now = time.time()
        with self.lock:
            self.conn.execute(
                """
                INSERT INTO media(id,path,kind,mtime,size,width,height,duration,vector,dim,frame_count,model,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                  path=excluded.path, kind=excluded.kind, mtime=excluded.mtime, size=excluded.size,
                  width=excluded.width, height=excluded.height, duration=excluded.duration,
                  vector=excluded.vector, dim=excluded.dim, frame_count=excluded.frame_count,
                  model=excluded.model, updated_at=excluded.updated_at
                """,
                (
                    str(item["id"]),
                    str(item.get("path") or ""),
                    str(item.get("kind") or "image"),
                    float(item.get("mtime") or 0),
                    int(item.get("size") or 0),
                    int(item.get("width") or 0),
                    int(item.get("height") or 0),
                    float(item.get("duration") or 0),
                    pack_vector(vector),
                    int(len(vector)),
                    int(frame_count or 0),
                    str(model),
                    now,
                ),
            )
            self.conn.execute("DELETE FROM segments WHERE media_id=?", (str(item["id"]),))
            if segments:
                for seg in segments:
                    self.conn.execute(
                        "INSERT INTO segments(media_id,idx,start,end,vector) VALUES(?,?,?,?,?)",
                        (
                            str(item["id"]),
                            int(seg.get("idx") or 0),
                            float(seg.get("start") or 0),
                            float(seg.get("end") or 0),
                            pack_vector(seg["vector"]),
                        ),
                    )
            self.conn.commit()
            self._cache_key = None

    def delete_media(self, ids):
        ids = [str(value) for value in ids if value]
        if not ids:
            return
        with self.lock:
            for media_id in ids:
                self.conn.execute("DELETE FROM media WHERE id=?", (media_id,))
                self.conn.execute("DELETE FROM segments WHERE media_id=?", (media_id,))
            self.conn.commit()
            self._cache_key = None

    def counts(self, model):
        with self.lock:
            row = self.conn.execute(
                "SELECT COUNT(*) AS total, SUM(kind='image') AS images, SUM(kind='video') AS videos FROM media WHERE model=?",
                (str(model),),
            ).fetchone()
            seg = self.conn.execute("SELECT COUNT(*) AS total FROM segments").fetchone()
            return {
                "indexed": int(row["total"] or 0),
                "images": int(row["images"] or 0),
                "videos": int(row["videos"] or 0),
                "segments": int(seg["total"] or 0),
            }

    def existing_ids(self, model):
        with self.lock:
            rows = self.conn.execute("SELECT id,mtime,size FROM media WHERE model=?", (str(model),)).fetchall()
            return {row["id"]: (float(row["mtime"]), int(row["size"])) for row in rows}

    def all_vectors(self, model):
        key = str(model)
        with self.lock:
            rows = self.conn.execute(
                "SELECT id,kind,width,height,duration,vector FROM media WHERE model=? AND vector IS NOT NULL",
                (key,),
            ).fetchall()
        if self._cache_key == key:
            return self._cache_ids, self._cache_mat, self._cache_meta
        ids = []
        vectors = []
        meta = {}
        for row in rows:
            vec = unpack_vector(row["vector"])
            if vec is None:
                continue
            ids.append(row["id"])
            vectors.append(vec)
            meta[row["id"]] = {
                "kind": row["kind"],
                "width": row["width"] or 0,
                "height": row["height"] or 0,
                "duration": row["duration"] or 0,
            }
        mat = np.vstack(vectors).astype(np.float32) if vectors else np.zeros((0, 0), dtype=np.float32)
        self._cache_key = key
        self._cache_ids = ids
        self._cache_mat = mat
        self._cache_meta = meta
        return ids, mat, meta

    def segment_vectors(self, model):
        with self.lock:
            rows = self.conn.execute(
                "SELECT s.media_id,s.idx,s.start,s.end,s.vector FROM segments s JOIN media m ON m.id=s.media_id WHERE m.model=?",
                (str(model),),
            ).fetchall()
        out = []
        for row in rows:
            vec = unpack_vector(row["vector"])
            if vec is not None:
                out.append((row["media_id"], int(row["idx"]), float(row["start"]), float(row["end"]), vec))
        return out


class Embedder:
    def __init__(self, model_path, device="cuda", dtype="float16", batch_size=8):
        import torch
        from transformers import AutoModel, AutoProcessor

        self.torch = torch
        requested_cuda = str(device).startswith("cuda")
        if requested_cuda and not torch.cuda.is_available():
            raise RuntimeError(
                "没有检测到可用的 CUDA。AI 索引需要 NVIDIA 显卡和驱动；"
                "请更新驱动后在 AI 面板重新安装。"
            )
        self.device = torch.device(device)
        self.dtype = torch.float16 if (dtype == "float16" and self.device.type == "cuda") else torch.float32
        self.batch_size = max(1, int(batch_size or 8))
        self.processor = AutoProcessor.from_pretrained(model_path, local_files_only=True)
        self.model = AutoModel.from_pretrained(
            model_path,
            local_files_only=True,
            torch_dtype=self.dtype,
        ).to(self.device).eval()
        # torch.cuda.is_available() can be True even when the installed wheel
        # has no kernels for this GPU (the RTX 50 + cu121 failure mode).  A
        # tiny real kernel launch catches that here instead of failing every
        # video with "no kernel image is available".
        if self.device.type == "cuda":
            gpu_name = "unknown"
            compute = "unknown"
            try:
                gpu_index = self.device.index if self.device.index is not None else 0
                gpu_name = torch.cuda.get_device_name(gpu_index)
                major, minor = torch.cuda.get_device_capability(gpu_index)
                compute = f"{major}.{minor}"
                probe = torch.randn(8, 8, device=self.device, dtype=self.dtype)
                _ = probe @ probe
                torch.cuda.synchronize()
            except Exception as exc:
                raise RuntimeError(
                    "CUDA 自检失败：" + str(exc) +
                    "。当前 PyTorch " + torch.__version__ +
                    " / CUDA " + str(torch.version.cuda) +
                    "，显卡 " + gpu_name +
                    "。RTX 50 系列需要 PyTorch 2.7.1+cu128 和 NVIDIA 570 或更新驱动；"
                    "请在 AI 面板重新安装。"
                ) from exc
            log_event({
                "event": "cuda",
                "gpu": gpu_name,
                "compute": compute,
                "torch": torch.__version__,
                "cuda": torch.version.cuda,
            })
        config = self.model.config
        text_config = getattr(config, "text_config", None)
        vision_config = getattr(config, "vision_config", None)
        self.dim = int(
            getattr(config, "projection_dim", 0)
            or getattr(text_config, "projection_size", 0)
            or getattr(text_config, "hidden_size", 0)
            or getattr(vision_config, "hidden_size", 0)
            or getattr(config, "hidden_size", 0)
            or 0
        )
        self.model_path = model_path
        self.name = os.path.basename(os.path.normpath(model_path))

    def _features(self, inputs, mode):
        torch = self.torch
        prepared = {}
        for key, value in inputs.items():
            if torch.is_tensor(value):
                if value.is_floating_point():
                    prepared[key] = value.to(self.device, dtype=self.dtype)
                else:
                    prepared[key] = value.to(self.device)
            else:
                prepared[key] = value
        with torch.inference_mode():
            if mode == "image":
                feats = self.model.get_image_features(**prepared)
            else:
                feats = self.model.get_text_features(**prepared)
        if hasattr(feats, "pooler_output"):
            feats = feats.pooler_output
        elif isinstance(feats, (tuple, list)):
            feats = feats[0]
        return feats.detach().float().cpu().numpy()

    def images(self, images):
        if not images:
            return np.zeros((0, 0), dtype=np.float32)
        out = []
        for start in range(0, len(images), self.batch_size):
            chunk = images[start:start + self.batch_size]
            try:
                inputs = self.processor(images=chunk, return_tensors="pt")
            except Exception:
                # Very large images can still trip the processor; shrink on retry.
                chunk = [im.copy().resize((min(im.width, 1024), min(im.height, 1024))) for im in chunk]
                inputs = self.processor(images=chunk, return_tensors="pt")
            out.append(self._features(inputs, "image"))
        return l2norm(np.vstack(out))

    def texts(self, texts):
        if not texts:
            return np.zeros((0, 0), dtype=np.float32)
        inputs = self.processor(
            text=list(texts),
            padding="max_length",
            truncation=True,
            max_length=64,
            return_tensors="pt",
        )
        return l2norm(self._features(inputs, "text"))


class TextEmbedder:
    """Text tower only.

    Search and AI-tag prompts need the text encoder, not the vision tower.
    Keeping this separate lets the sidecar answer queries after ~2s of model
    loading instead of paying for the full SigLIP2 model (+2.5GB RSS) every
    time. It stays on CPU so searches never pin VRAM.
    """

    def __init__(self, model_path, device="cpu", dtype="float32"):
        import torch
        from transformers import AutoTokenizer, Siglip2TextModel

        self.torch = torch
        self.device = torch.device(device if (device != "cuda" or torch.cuda.is_available()) else "cpu")
        self.dtype = torch.float16 if (dtype == "float16" and self.device.type == "cuda") else torch.float32
        self.tokenizer = AutoTokenizer.from_pretrained(model_path, local_files_only=True)
        self.model = Siglip2TextModel.from_pretrained(
            model_path,
            local_files_only=True,
            torch_dtype=self.dtype,
            low_cpu_mem_usage=True,
        ).to(self.device).eval()
        config = self.model.config
        self.dim = int(
            getattr(config, "projection_size", 0)
            or getattr(config, "hidden_size", 0)
            or 0
        )
        self.model_path = model_path
        self.name = os.path.basename(os.path.normpath(model_path))

    def texts(self, texts):
        if not texts:
            return np.zeros((0, 0), dtype=np.float32)
        torch = self.torch
        inputs = self.tokenizer(
            list(texts),
            padding="max_length",
            truncation=True,
            max_length=64,
            return_tensors="pt",
        )
        prepared = {}
        for key, value in inputs.items():
            if torch.is_tensor(value):
                prepared[key] = value.to(self.device)
            else:
                prepared[key] = value
        with torch.inference_mode():
            feats = self.model(**prepared).pooler_output
        return l2norm(feats.detach().float().cpu().numpy())


def load_image(path):
    from PIL import Image, ImageOps

    with Image.open(path) as img:
        # JPEG draft mode decodes at 1/2, 1/4 or 1/8 scale when possible.
        # The encoder only sees 224px, so this is a large CPU saving.
        try:
            img.draft("RGB", (MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))
        except Exception:
            pass
        img = ImageOps.exif_transpose(img)
        img = img.convert("RGB")
        if img.width > MAX_IMAGE_SIDE or img.height > MAX_IMAGE_SIDE:
            img.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE), Image.Resampling.BILINEAR)
        return img.copy()


def sample_times(duration, count):
    if duration <= 0:
        return [0.0]
    if count <= 1:
        return [duration * 0.5]
    return [duration * (0.04 + 0.92 * i / (count - 1)) for i in range(count)]


def video_segments(path, duration):
    """Return [(start,end,times)] for the video.

    Short videos get one segment with an adaptive 4-8 frames. Videos longer
    than 5 minutes are cut into ~2 minute segments, 6 frames each, so distant
    scenes can keep their own vectors.
    """
    if not duration or duration <= 0:
        return [(0.0, 0.0, [0.0])]
    if duration <= 300:
        # Short clips dominate large libraries.  Twelve random seeks per clip
        # made CPU decode the bottleneck while the GPU sat idle; 4-8 frames
        # are enough for a single SigLIP vector.
        if duration <= 20:
            count = 4
        elif duration <= 90:
            count = 6
        else:
            count = 8
        return [(0.0, duration, sample_times(duration, count))]
    seg_len = 120.0
    count = max(1, min(12, int(np.ceil(duration / seg_len))))
    seg_len = duration / count
    out = []
    for idx in range(count):
        start = idx * seg_len
        end = min(duration, (idx + 1) * seg_len)
        out.append((start, end, sample_times(end - start, 6)))
    return out


def read_video_frames(path, times):
    import cv2
    from PIL import Image

    cap = cv2.VideoCapture(path)
    if not cap.isOpened():
        return [], 0
    frames = []
    try:
        for t in times:
            cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, float(t)) * 1000.0)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            height, width = frame.shape[:2]
            scale = MAX_VIDEO_SIDE / max(height, width)
            if scale < 1.0:
                frame = cv2.resize(
                    frame,
                    (max(1, int(width * scale)), max(1, int(height * scale))),
                    interpolation=cv2.INTER_AREA,
                )
            frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frames.append(Image.fromarray(frame).copy())
    finally:
        cap.release()
    return frames, len(frames)


def otsu_threshold(scores):
    hist, edges = np.histogram(scores, bins=128, range=(-1.0, 1.0))
    total = hist.sum()
    if total <= 0:
        return 0.0
    hist = hist.astype(np.float64)
    centers = (edges[:-1] + edges[1:]) / 2.0
    weight_bg = np.cumsum(hist)
    weight_fg = total - weight_bg
    sum_total = np.dot(hist, centers)
    cum_mean = np.cumsum(hist * centers)
    mean_bg = cum_mean / np.maximum(weight_bg, 1e-9)
    mean_fg = (sum_total - cum_mean) / np.maximum(weight_fg, 1e-9)
    variance = weight_bg * weight_fg * (mean_bg - mean_fg) ** 2
    idx = int(np.argmax(variance))
    return float(centers[idx])


def suggest_threshold(scores):
    scores = np.asarray(scores, dtype=np.float32)
    if scores.size == 0:
        return 0.0, 0.0
    if scores.size < 12 or float(scores.max() - scores.min()) < 1e-4:
        return float(np.percentile(scores, 95)), float(np.percentile(scores, 50))
    threshold = otsu_threshold(scores)
    try:
        from sklearn.mixture import GaussianMixture

        values = scores.reshape(-1, 1)
        gm = GaussianMixture(n_components=2, covariance_type="full", random_state=7, max_iter=120).fit(values)
        means = gm.means_.reshape(-1)
        weights = gm.weights_.reshape(-1)
        if abs(means[0] - means[1]) > 0.04:
            order = np.argsort(means)
            low_mean, high_mean = means[order[0]], means[order[1]]
            low_weight, high_weight = weights[order[0]], weights[order[1]]
            # Weighted midpoint is more stable than solving the full GMM intersection.
            ratio = low_weight / max(1e-6, low_weight + high_weight)
            threshold = float(low_mean + (high_mean - low_mean) * clamp(0.35 + 0.3 * ratio, 0.3, 0.7))
    except Exception:
        pass
    lo = float(np.percentile(scores, 2))
    hi = float(np.percentile(scores, 98))
    threshold = float(clamp(threshold, lo, max(lo, hi - 0.01)))
    return threshold, float(np.median(scores))


class JobState:
    def __init__(self):
        self.lock = threading.RLock()
        self.reset()
        self.thread = None

    def reset(self):
        with self.lock:
            self.id = ""
            self.status = "idle"
            self.phase = "idle"
            self.total = 0
            self.done = 0
            self.skipped = 0
            self.failed = 0
            self.current = ""
            self.error = ""
            self.started_at = 0.0
            self.finished_at = 0.0
            self.cancelled = False
            self.speed = 0.0
            self.updated_at = 0.0
            self.interrupted = False

    def restore(self, data):
        with self.lock:
            self.id = str(data.get("id") or "")
            status = str(data.get("status") or "idle")
            self.status = "interrupted" if status == "running" else status
            self.phase = "paused" if status == "running" else str(data.get("phase") or "idle")
            self.total = int(data.get("total") or 0)
            self.done = int(data.get("done") or 0)
            self.skipped = int(data.get("skipped") or 0)
            self.failed = int(data.get("failed") or 0)
            self.current = ""
            self.error = str(data.get("error") or "")
            self.started_at = float(data.get("startedAt") or 0) / 1000.0
            self.finished_at = float(data.get("finishedAt") or 0) / 1000.0
            self.cancelled = bool(data.get("cancelled"))
            self.speed = float(data.get("speed") or 0)
            self.updated_at = float(data.get("updatedAt") or 0) / 1000.0
            self.interrupted = self.status == "interrupted"

    def snapshot(self):
        with self.lock:
            return {
                "id": self.id,
                "status": self.status,
                "phase": self.phase,
                "total": self.total,
                "done": self.done,
                "skipped": self.skipped,
                "failed": self.failed,
                "current": self.current,
                "error": self.error,
                "startedAt": self.started_at * 1000,
                "finishedAt": self.finished_at * 1000,
                "updatedAt": self.updated_at * 1000,
                "cancelled": self.cancelled,
                "interrupted": self.interrupted,
                "resumeAvailable": self.done > 0 and self.done < self.total and self.status in ("interrupted", "cancelled", "error"),
                "speed": self.speed,
            }


class Service:
    def __init__(self, args):
        self.args = args
        self.model_path = args.model_path
        self.model_name = args.model_name or os.path.basename(os.path.normpath(args.model_path))
        self.model_key = os.path.basename(os.path.normpath(args.model_path))
        self.store = Store(os.path.join(args.data_dir, "ai.sqlite"))
        self.embedder = None
        self.text_embedder = None
        self.embedder_lock = threading.Lock()
        self.map_lock = threading.Lock()
        self.map_cache_file = os.path.join(args.data_dir, "map-cache.json")
        self.loading = ""
        self.last_used_at = time.time()
        self.job = JobState()
        self.job_file = os.path.join(args.data_dir, "index-job.json")
        self._last_job_save = 0.0
        self._load_job()
        self.started_at = time.time()
        self.dim = 0
        self._idle_thread = threading.Thread(target=self._idle_loop, daemon=True)
        self._idle_thread.start()

    def _load_job(self):
        try:
            if not os.path.exists(self.job_file):
                return
            with open(self.job_file, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            self.job.restore(data)
            if self.job.status == "interrupted":
                # Previous host exited while indexing. Keep done/total so the
                # next click can continue from the last durable checkpoint.
                self.job.finished_at = time.time()
                self.job.updated_at = time.time()
                self._save_job()
        except Exception:
            self.job.reset()

    def _save_job(self):
        try:
            data = self.job.snapshot()
            data["savedAt"] = time.time() * 1000
            tmp = self.job_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(data, handle, ensure_ascii=False)
            os.replace(tmp, self.job_file)
        except Exception:
            pass

    def _persist_job(self, force=False):
        now = time.time()
        if not force and now - self._last_job_save < 2.0:
            return
        self._last_job_save = now
        with self.job.lock:
            self.job.updated_at = now
        self._save_job()

    def _drop_text_locked(self):
        if self.text_embedder is None:
            return
        try:
            del self.text_embedder
        except Exception:
            pass
        self.text_embedder = None

    def _drop_full_locked(self):
        if self.embedder is None:
            return
        try:
            del self.embedder
        except Exception:
            pass
        self.embedder = None

    def _collect(self):
        import gc
        gc.collect()
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    def ensure_text(self):
        """Load only the text tower, which is all search/tag prompts need."""
        with self.embedder_lock:
            if self.embedder is not None:
                self.last_used_at = time.time()
                return self.embedder
            if self.text_embedder is not None:
                self.last_used_at = time.time()
                return self.text_embedder
            self.loading = "text"
            try:
                text_started = time.time()
                # Search is interactive, but it must not pin ~2.8GB of VRAM.
                # CPU text encoding is ~340ms; GPU is reserved for batch indexing.
                self.text_embedder = TextEmbedder(
                    self.model_path,
                    device="cpu",
                    dtype="float32",
                )
                self.dim = self.text_embedder.dim
                self.store.set_meta("model", self.model_key)
                self.store.set_meta("model_path", self.model_path)
                self.store.set_meta("dim", self.dim)
                # Drop the temporary state-dict/allocator pages left by
                # from_pretrained; on Windows this can be several GB of
                # committed memory even though the weights are only ~2.8GB.
                self._collect()
                log_event({"event": "model", "mode": "text", "seconds": round(time.time() - text_started, 2)})
            finally:
                self.loading = ""
                self.last_used_at = time.time()
            return self.text_embedder

    def ensure_full(self):
        """Load the full model for indexing; release any text-only model first."""
        with self.embedder_lock:
            if self.embedder is not None:
                self.last_used_at = time.time()
                return self.embedder
            self.loading = "full"
            started = time.time()
            try:
                if self.text_embedder is not None:
                    self._drop_text_locked()
                    self._collect()
                self.embedder = Embedder(
                    self.model_path,
                    device=self.args.device,
                    dtype=self.args.dtype,
                    batch_size=self.args.batch_size,
                )
                self.dim = self.embedder.dim
                self.store.set_meta("model", self.model_key)
                self.store.set_meta("model_path", self.model_path)
                self.store.set_meta("dim", self.dim)
                log_event({"event": "model", "mode": "full", "seconds": round(time.time() - started, 2)})
            finally:
                self.loading = ""
                self.last_used_at = time.time()
            return self.embedder

    # Kept for older call sites; indexing always needs the vision tower.
    def ensure_embedder(self):
        return self.ensure_full()

    def release(self, mode="all"):
        mode = str(mode or "all").lower()
        if mode not in ("all", "text", "full"):
            return {"ok": False, "error": "mode 必须是 all/text/full"}
        with self.embedder_lock:
            if mode in ("all", "full") and self.job.thread and self.job.thread.is_alive():
                return {"ok": False, "error": "索引任务运行中，暂不卸载模型", "status": self.status()}
            released = []
            if mode in ("all", "text") and self.text_embedder is not None:
                self._drop_text_locked()
                released.append("text")
            if mode in ("all", "full") and self.embedder is not None:
                self._drop_full_locked()
                released.append("full")
            if released:
                self._collect()
                log_event({"event": "model-release", "mode": mode, "released": released})
            return {"ok": True, "released": released, "status": self.status()}

    def _idle_loop(self):
        while True:
            time.sleep(5)
            try:
                if self.job.thread and self.job.thread.is_alive():
                    continue
                idle = time.time() - self.last_used_at
                if idle < 90:
                    continue
                with self.embedder_lock:
                    if self.job.thread and self.job.thread.is_alive():
                        continue
                    if self.text_embedder is None and self.embedder is None:
                        continue
                    if time.time() - self.last_used_at < 90:
                        continue
                    self._drop_text_locked()
                    self._drop_full_locked()
                    self._collect()
                    log_event({"event": "model-release", "mode": "idle", "idle": round(idle, 1)})
            except Exception as exc:
                log_event({"event": "idle-error", "error": str(exc)})

    def status(self):
        counts = self.store.counts(self.model_key)
        if self.loading:
            mode = "loading_" + self.loading
        elif self.embedder is not None:
            mode = "full"
        elif self.text_embedder is not None:
            mode = "text"
        else:
            mode = "cold"
        active = self.embedder or self.text_embedder
        return {
            "ok": True,
            "version": VERSION,
            "model": self.model_name,
            "modelPath": self.model_path,
            "modelKey": self.model_key,
            "mode": mode,
            "loading": self.loading,
            "textLoaded": self.text_embedder is not None,
            "fullLoaded": self.embedder is not None,
            "device": (active.device.type if active is not None else "none"),
            "dtype": (str(active.dtype).replace("torch.", "") if active is not None else ""),
            "dim": self.dim or int(self.store.get_meta("dim") or 0),
            "indexed": counts,
            "job": self.job.snapshot(),
            "lastUsedAt": self.last_used_at * 1000,
            "idleSeconds": round(max(0.0, time.time() - self.last_used_at), 1),
            "startedAt": self.started_at * 1000,
            "db": self.store.path,
        }

    def missing(self, payload):
        """Return items with no vector, or whose file changed.

        This runs before the vision model is loaded, so background scheduling
        can decide whether a batch is worth waking the GPU for.
        """
        items = payload.get("items") or []
        if not isinstance(items, list):
            return {"ok": False, "error": "items 必须是数组"}
        existing = self.store.existing_ids(self.model_key)
        out = []
        for item in items:
            media_id = str(item.get("id") or "")
            path = str(item.get("path") or "")
            if not media_id or not path:
                continue
            try:
                stat = os.stat(path)
            except Exception:
                continue
            mtime = float(item.get("mtime") or stat.st_mtime * 1000)
            size = int(item.get("size") or stat.st_size)
            old = existing.get(media_id)
            if old:
                old_mtime, old_size = old
                if old_size == size and (old_mtime <= 0 or abs(old_mtime - mtime) < 1):
                    continue
            out.append(item)
        return {"ok": True, "items": out, "total": len(out), "indexed": len(existing)}

    def index(self, payload):
        if self.job.thread and self.job.thread.is_alive():
            return {"ok": False, "error": "已有索引任务在运行", "job": self.job.snapshot()}
        items = payload.get("items") or []
        if not isinstance(items, list):
            return {"ok": False, "error": "items 必须是数组"}
        self.job.reset()
        self.job.id = str(payload.get("jobId") or ("idx_" + str(int(time.time() * 1000))))
        self.job.status = "running"
        self.job.phase = "loading"
        self.job.total = len(items)
        self.job.started_at = time.time()
        self.job.updated_at = time.time()
        self.job.interrupted = False
        self._last_job_save = 0.0
        self._persist_job(True)
        self.job.thread = threading.Thread(target=self._run_index, args=(items, bool(payload.get("force"))), daemon=True)
        self.job.thread.start()
        return {"ok": True, "job": self.job.snapshot()}

    def _run_index(self, items, force):
        started = time.time()
        try:
            embedder = self.ensure_embedder()
            existing = self.store.existing_ids(self.model_key)
            self.job.phase = "indexing"
            self._persist_job(True)
            for pos, item in enumerate(items):
                if self.job.cancelled:
                    break
                media_id = str(item.get("id") or "")
                path = str(item.get("path") or "")
                kind = str(item.get("kind") or "image")
                if not media_id or not path:
                    self.job.failed += 1
                    self.job.done += 1
                    self._persist_job()
                    continue
                try:
                    stat = os.stat(path)
                except Exception:
                    self.job.failed += 1
                    self.job.done += 1
                    self.job.current = os.path.basename(path)
                    self._persist_job()
                    continue
                mtime = float(item.get("mtime") or stat.st_mtime * 1000)
                size = int(item.get("size") or stat.st_size)
                self.job.current = os.path.basename(path)
                if not force and media_id in existing:
                    old_mtime, old_size = existing[media_id]
                    # Older builds wrote mtime=0 because the bridge sent the
                    # wrong field. Treat that as "unknown" for one migration
                    # pass so already-indexed vectors are not recomputed.
                    if old_size == size and (old_mtime <= 0 or abs(old_mtime - mtime) < 1):
                        self.job.skipped += 1
                        self.job.done += 1
                        self._update_speed(started)
                        self._persist_job()
                        continue
                try:
                    if kind == "image":
                        image = load_image(path)
                        vec = embedder.images([image])[0]
                        self.store.upsert_media(item, vec, self.model_key, frame_count=1)
                    elif kind == "video":
                        duration = float(item.get("duration") or 0)
                        segs = video_segments(path, duration)
                        segment_rows = []
                        segment_vectors = []
                        total_frames = 0
                        for idx, (seg_start, seg_end, times) in enumerate(segs):
                            frames, count = read_video_frames(path, times)
                            total_frames += count
                            if not frames:
                                continue
                            vec = embedder.images(frames).mean(axis=0)
                            vec = l2norm(vec)
                            segment_rows.append({"idx": idx, "start": seg_start, "end": seg_end, "vector": vec})
                            segment_vectors.append((vec, max(0.01, seg_end - seg_start)))
                        if not segment_rows:
                            raise RuntimeError("无法从视频中读取画面")
                        # Merge adjacent, visually near-identical segments; keep distant scenes.
                        merged = []
                        for row in segment_rows:
                            if merged and float(np.dot(merged[-1]["vector"], row["vector"])) >= 0.92:
                                prev = merged[-1]
                                weight_prev = max(0.01, prev["end"] - prev["start"])
                                weight_row = max(0.01, row["end"] - row["start"])
                                total = weight_prev + weight_row
                                prev["vector"] = l2norm((prev["vector"] * weight_prev + row["vector"] * weight_row) / total)
                                prev["end"] = row["end"]
                            else:
                                merged.append(dict(row))
                        overall = l2norm(np.average(
                            np.vstack([row["vector"] for row in merged]),
                            axis=0,
                            weights=[max(0.01, row["end"] - row["start"]) for row in merged],
                        ))
                        self.store.upsert_media(item, overall, self.model_key, segments=merged, frame_count=total_frames)
                    else:
                        self.job.skipped += 1
                        self.job.done += 1
                        self._persist_job()
                        continue
                except Exception as exc:
                    # One broken/unsupported video must not abort the whole
                    # library. Count it, record it, and continue so the job can
                    # finish and future runs can resume around it.
                    self.job.failed += 1
                    self.job.done += 1
                    log_event({"event": "item-error", "id": media_id, "path": path, "error": str(exc)})
                    self._persist_job()
                    continue
                self.job.done += 1
                if self.job.done % 3 == 0:
                    self._update_speed(started)
                self._persist_job()
            self.job.phase = "done"
            self.job.status = "cancelled" if self.job.cancelled else "done"
        except Exception as exc:
            self.job.status = "error"
            self.job.phase = "error"
            self.job.error = str(exc)
            log_event({"event": "job-error", "error": str(exc), "trace": traceback.format_exc()[-2000:]})
        finally:
            self.job.finished_at = time.time()
            self.job.updated_at = time.time()
            self.job.current = ""
            self._update_speed(started)
            self._save_job()
            # A batch job is the only reason to hold the full vision model.
            # Drop it immediately so games/other GPU work get the VRAM back.
            with self.embedder_lock:
                if self.embedder is not None:
                    self._drop_full_locked()
                    self._collect()
                    log_event({"event": "model-release", "mode": "after-index"})

    def _update_speed(self, started):
        elapsed = max(0.01, time.time() - started)
        self.job.speed = self.job.done / elapsed

    def tag_preview(self, payload):
        embedder = self.ensure_text()
        name = str(payload.get("name") or "").strip() or "未命名"
        prompts = payload.get("prompts")
        if not isinstance(prompts, list) or not prompts:
            prompts = [
                "一张{name}的照片",
                "画面中有{name}",
                "包含{name}的图片",
                "a photo of {name}",
                "an image of {name}",
            ]
        prompts = [str(p).replace("{name}", name) for p in prompts][:12]
        text_vec = l2norm(embedder.texts(prompts).mean(axis=0))
        ids, mat, meta = self.store.all_vectors(self.model_key)
        if not ids:
            return {"ok": False, "error": "还没有建立语义索引，请先运行索引", "indexed": 0}
        if mat.shape[0] != len(ids):
            return {"ok": False, "error": "索引数据异常，请重建索引"}
        text_scores = mat @ text_vec
        scores = text_scores
        manual_ids = [str(v) for v in (payload.get("manualIds") or []) if str(v) in set(ids)]
        manual_count = len(manual_ids)
        visual_count = 0
        requested_weight = payload.get("visualWeight")
        explicit_weight = requested_weight is not None
        visual_weight = 0.0
        auto_visual_weight = 0.0
        if manual_count >= 2:
            index_map = {media_id: i for i, media_id in enumerate(ids)}
            samples = mat[[index_map[media_id] for media_id in manual_ids]]
            prototypes = build_prototypes(samples)
            visual_scores = np.max(mat @ prototypes.T, axis=1)
            # Auto mode keeps the previous behaviour: the more manual examples the
            # user gives, the more the preview trusts their visual prototypes.
            auto_visual_weight = min(0.85, manual_count / 10.0)
            if explicit_weight:
                try:
                    visual_weight = clamp(float(requested_weight), 0.0, 1.0)
                except (TypeError, ValueError):
                    visual_weight = auto_visual_weight
            else:
                visual_weight = auto_visual_weight
            scores = (1.0 - visual_weight) * text_scores + visual_weight * visual_scores
            visual_count = manual_count
        negative_ids = [str(v) for v in (payload.get("negativeIds") or [])]
        if not explicit_weight and len(manual_ids) >= 4 and len(negative_ids) >= 4:
            try:
                from sklearn.linear_model import LogisticRegression

                index_map = {media_id: i for i, media_id in enumerate(ids)}
                pos = [index_map[v] for v in manual_ids if v in index_map]
                neg = [index_map[v] for v in negative_ids if v in index_map]
                if len(pos) >= 3 and len(neg) >= 3:
                    x = np.vstack([mat[pos], mat[neg]])
                    y = np.array([1] * len(pos) + [0] * len(neg))
                    clf = LogisticRegression(max_iter=2000, class_weight="balanced").fit(x, y)
                    calibrated = clf.predict_proba(mat)[:, 1]
                    scores = calibrated
            except Exception:
                pass
        scores = np.asarray(scores, dtype=np.float32)
        threshold, median = suggest_threshold(scores)
        if manual_ids:
            # Manual positives must survive the suggested threshold; otherwise the
            # preview would contradict the user's own labels.
            index_map = {media_id: i for i, media_id in enumerate(ids)}
            manual_scores = [float(scores[index_map[media_id]]) for media_id in manual_ids if media_id in index_map]
            if manual_scores:
                threshold = min(threshold, min(manual_scores) - 0.002)
        if payload.get("threshold") is not None:
            try:
                threshold = clamp(float(payload.get("threshold")), float(scores.min()), float(scores.max()))
            except Exception:
                pass
        score_min = float(scores.min())
        score_max = float(scores.max())
        span = max(1e-4, score_max - score_min)
        pad = max(0.01, span * 0.08)
        hist_min = max(-1.0, score_min - pad)
        hist_max = min(1.0, score_max + pad)
        if hist_max - hist_min < 0.01:
            hist_max = min(1.0, hist_min + 0.01)
            hist_min = max(-1.0, hist_max - 0.01)
        hist, edges = np.histogram(scores, bins=40, range=(hist_min, hist_max))
        order = np.argsort(-scores)
        top = []
        for idx in order[:120]:
            media_id = ids[int(idx)]
            top.append({
                "id": media_id,
                "score": round(float(scores[int(idx)]), 5),
                "kind": meta.get(media_id, {}).get("kind", ""),
                "duration": meta.get(media_id, {}).get("duration", 0),
            })
        id_set = set(ids)
        target_ids = [str(v) for v in (payload.get("targetIds") or []) if str(v) in id_set][:50000]
        if target_ids:
            index_map = {media_id: i for i, media_id in enumerate(ids)}
            above_ids = [media_id for media_id in target_ids if float(scores[index_map[media_id]]) >= threshold]
        else:
            above_ids = [ids[int(idx)] for idx in np.where(scores >= threshold)[0]][:2000]
        return {
            "ok": True,
            "tag": name,
            "total": len(ids),
            "manualCount": manual_count,
            "visualCount": visual_count,
            "visualWeight": round(float(visual_weight), 4),
            "autoVisualWeight": round(float(auto_visual_weight), 4),
            "threshold": round(float(threshold), 5),
            "median": round(float(median), 5),
            "histogram": {
                "counts": [int(v) for v in hist.tolist()],
                "edges": [round(float(v), 4) for v in edges.tolist()],
            },
            "top": top,
            "above": int(np.sum(scores >= threshold)),
            "aboveIds": above_ids,
            "targetAbove": len(above_ids) if target_ids else None,
        }

    def explain(self, payload):
        return self.tag_preview(payload)

    def search(self, payload):
        embedder = self.ensure_text()
        query = str(payload.get("query") or "").strip()
        if not query:
            return {"ok": False, "error": "请输入搜索词"}
        limit = max(1, min(200, int(payload.get("limit") or 60)))
        vec = l2norm(embedder.texts([query])[0])
        ids, mat, meta = self.store.all_vectors(self.model_key)
        if not ids:
            return {"ok": False, "error": "还没有建立语义索引"}
        scores = mat @ vec
        order = np.argsort(-scores)[:limit]
        items = []
        for idx in order:
            media_id = ids[int(idx)]
            items.append({
                "id": media_id,
                "score": round(float(scores[int(idx)]), 5),
                "kind": meta.get(media_id, {}).get("kind", ""),
                "duration": meta.get(media_id, {}).get("duration", 0),
                "segmentStart": None,
            })
        # Long videos: also score stored segments and attach the best timestamp.
        segs = self.store.segment_vectors(self.model_key)
        if segs:
            best = {}
            for media_id, idx, start, end, seg_vec in segs:
                score = float(np.dot(seg_vec, vec))
                if media_id not in best or score > best[media_id][0]:
                    best[media_id] = (score, start)
            for item in items:
                hit = best.get(item["id"])
                if hit and hit[0] > item["score"] + 0.01:
                    item["score"] = round(hit[0], 5)
                    item["segmentStart"] = round(hit[1], 3)
        items.sort(key=lambda entry: entry["score"], reverse=True)
        return {"ok": True, "query": query, "items": items}

    def search_stream(self, payload):
        """Yield NDJSON-friendly events so the UI can paint hits as they arrive."""
        embedder = self.ensure_text()
        query = str(payload.get("query") or "").strip()
        if not query:
            yield {"type": "error", "error": "请输入搜索词"}
            return
        limit = max(1, min(200, int(payload.get("limit") or 120)))
        ids, mat, meta = self.store.all_vectors(self.model_key)
        if not ids:
            yield {"type": "error", "error": "还没有建立语义索引"}
            return
        vec = np.asarray(l2norm(embedder.texts([query])[0]), dtype=np.float32)
        yield {"type": "start", "total": len(ids), "query": query}
        # Long videos: pre-compute the best segment score for every media once.
        best_segment = {}
        try:
            for media_id, idx, start, end, seg_vec in self.store.segment_vectors(self.model_key):
                score = float(np.dot(seg_vec, vec))
                if media_id not in best_segment or score > best_segment[media_id][0]:
                    best_segment[media_id] = (score, start)
        except Exception:
            best_segment = {}
        batch_size = max(32, min(256, int(payload.get("batchSize") or 192)))
        per_batch = max(12, min(48, limit))
        total = len(ids)
        scanned = 0
        for start in range(0, total, batch_size):
            end = min(total, start + batch_size)
            scores = np.asarray(mat[start:end] @ vec, dtype=np.float32)
            local = []
            for offset, score in enumerate(scores):
                media_id = ids[start + offset]
                value = float(score)
                segment_start = None
                hit = best_segment.get(media_id)
                if hit and hit[0] > value + 0.01:
                    value = float(hit[0])
                    segment_start = round(float(hit[1]), 3)
                local.append((value, media_id, segment_start))
            local.sort(key=lambda entry: entry[0], reverse=True)
            items = []
            for value, media_id, segment_start in local[:per_batch]:
                items.append({
                    "id": media_id,
                    "score": round(value, 5),
                    "kind": meta.get(media_id, {}).get("kind", ""),
                    "duration": meta.get(media_id, {}).get("duration", 0),
                    "segmentStart": segment_start,
                })
            scanned = end
            yield {"type": "batch", "scanned": scanned, "total": total, "items": items}
        yield {"type": "done", "scanned": total, "total": total}

    def similar(self, payload):
        media_id = str(payload.get("id") or "")
        limit = max(1, min(200, int(payload.get("limit") or 40)))
        ids, mat, meta = self.store.all_vectors(self.model_key)
        if media_id not in ids:
            return {"ok": False, "error": "这个媒体还没有语义向量"}
        idx = ids.index(media_id)
        scores = mat @ mat[idx]
        order = np.argsort(-scores)[:limit + 1]
        items = []
        for pos in order:
            other = ids[int(pos)]
            if other == media_id:
                continue
            items.append({"id": other, "score": round(float(scores[int(pos)]), 5)})
        return {"ok": True, "id": media_id, "items": items[:limit]}

    def duplicates(self, payload):
        threshold = float(payload.get("threshold") or 0.998)
        threshold = max(0.5, min(0.9999, threshold))
        ids, mat, meta = self.store.all_vectors(self.model_key)
        total = len(ids)
        if total < 2:
            return {"ok": True, "total": total, "threshold": threshold, "groups": []}
        parent = list(range(total))
        best = [0.0] * total

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        chunk = 512
        for start in range(0, total, chunk):
            end = min(total, start + chunk)
            sims = mat[start:end] @ mat.T
            for offset in range(end - start):
                row = start + offset
                cols = np.where(sims[offset] >= threshold)[0]
                for col in cols:
                    other = int(col)
                    if other <= row:
                        continue
                    score = float(sims[offset, other])
                    if score > best[row]:
                        best[row] = score
                    if score > best[other]:
                        best[other] = score
                    union(row, other)
        buckets = {}
        for index in range(total):
            buckets.setdefault(find(index), []).append(index)
        groups = []
        for members in buckets.values():
            if len(members) < 2:
                continue
            members.sort(key=lambda index: best[index], reverse=True)
            score = max(best[index] for index in members)
            items = []
            for index in members[:80]:
                info = meta.get(ids[index], {})
                items.append({
                    "id": ids[index],
                    "score": round(float(best[index]), 5),
                    "kind": info.get("kind", ""),
                    "duration": info.get("duration", 0),
                })
            groups.append({
                "id": "dup_" + str(len(groups) + 1),
                "score": round(float(score), 5),
                "size": len(members),
                "items": items,
            })
        groups.sort(key=lambda group: (-group["size"], -group["score"]))
        return {"ok": True, "total": total, "threshold": threshold, "groups": groups[:200]}

    def _load_map_cache(self):
        empty = {"version": 1, "model": self.model_key, "savedAt": 0.0, "maps": {}}
        try:
            if not os.path.exists(self.map_cache_file):
                return empty
            with open(self.map_cache_file, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            if not isinstance(data, dict):
                return empty
            if data.get("model") != self.model_key:
                return empty
            if not isinstance(data.get("maps"), dict):
                data["maps"] = {}
            return data
        except Exception:
            return empty

    def _save_map_cache(self, cache):
        try:
            os.makedirs(os.path.dirname(self.map_cache_file), exist_ok=True)
            tmp = self.map_cache_file + ".tmp"
            with open(tmp, "w", encoding="utf-8") as handle:
                json.dump(cache, handle, ensure_ascii=False, separators=(",", ":"))
            os.replace(tmp, self.map_cache_file)
        except Exception as exc:
            log_event({"event": "map-cache-write-failed", "error": str(exc)})

    def _vector_hashes(self, mat):
        return [
            hashlib.blake2b(np.asarray(mat[idx], dtype=np.float32).tobytes(), digest_size=8).hexdigest()
            for idx in range(mat.shape[0])
        ]

    def _map_points_clusters(self, points):
        counts = {}
        for point in points:
            key = int(point.get("cluster", -1))
            counts[key] = counts.get(key, 0) + 1
        return [
            {"id": int(key), "count": int(value)}
            for key, value in sorted(counts.items(), key=lambda pair: -pair[1])
        ]

    def _full_map(self, ids, mat, meta, hashes, dims):
        method = "umap"
        try:
            import umap

            reducer = umap.UMAP(
                n_neighbors=min(15, max(2, len(ids) - 1)),
                min_dist=0.12,
                metric="cosine",
                random_state=7,
                n_components=dims,
            )
            coords = reducer.fit_transform(mat)
        except Exception:
            method = "pca"
            centered = mat - mat.mean(axis=0, keepdims=True)
            u, s, vt = np.linalg.svd(centered, full_matrices=False)
            coords = centered @ vt[:dims].T
        coords = np.asarray(coords, dtype=np.float32)
        if coords.ndim == 1:
            coords = coords.reshape(-1, 1)
        if coords.shape[1] < dims:
            coords = np.hstack([coords, np.zeros((coords.shape[0], dims - coords.shape[1]), dtype=np.float32)])
        for axis in range(dims):
            low = float(coords[:, axis].min())
            high = float(coords[:, axis].max())
            coords[:, axis] = (coords[:, axis] - low) / max(1e-8, high - low)
        labels = None
        cluster_method = "hdbscan"
        try:
            from sklearn.cluster import HDBSCAN

            clusterer = HDBSCAN(min_cluster_size=max(3, min(80, len(ids) // 40)), metric="cosine")
            labels = clusterer.fit_predict(mat)
        except Exception:
            labels = None
        # HDBSCAN is deliberately conservative; when it finds no cluster at all
        # (common for small libraries), fall back to KMeans so the map stays useful.
        if labels is None or len(set(int(v) for v in labels)) <= 1:
            from sklearn.cluster import KMeans

            k = max(2, min(18, int(round(np.sqrt(len(ids) / 2)))))
            labels = KMeans(n_clusters=k, n_init=10, random_state=7).fit_predict(mat)
            cluster_method = "kmeans"
        points = []
        for idx, media_id in enumerate(ids):
            points.append({
                "id": media_id,
                "x": round(float(coords[idx, 0]), 5),
                "y": round(float(coords[idx, 1]), 5),
                "z": round(float(coords[idx, 2]), 5) if dims >= 3 else 0.0,
                "cluster": int(labels[idx]),
                "kind": meta.get(media_id, {}).get("kind", ""),
                "vh": hashes[idx],
            })
        return {
            "method": method,
            "dims": dims,
            "clusterMethod": cluster_method,
            "points": points,
            "clusters": self._map_points_clusters(points),
            "total": len(points),
            "vectorDim": int(mat.shape[1]),
            "builtAt": time.time(),
            "cached": False,
            "incremental": False,
            "rebuilt": True,
            "added": 0,
            "removed": 0,
            "changed": 0,
            "reused": len(points),
        }

    def _incremental_map(self, cached, ids, mat, meta, hashes, dims):
        """Keep existing coordinates and project only new/changed vectors.

        Full UMAP is deterministic but expensive; when a handful of files are
        indexed we place them by their nearest cached neighbors instead. If a
        large part of the library changed we return None so the caller rebuilds.
        """
        if not isinstance(cached, dict) or cached.get("vectorDim") != int(mat.shape[1]):
            return None
        id_index = {str(media_id): idx for idx, media_id in enumerate(ids)}
        old_points = []
        removed = 0
        for point in cached.get("points") or []:
            media_id = str(point.get("id"))
            if media_id not in id_index:
                removed += 1
                continue
            old_points.append(point)
        if len(old_points) < 3:
            return None
        changed = [p for p in old_points if p.get("vh") != hashes[id_index[str(p["id"])]]]
        changed_ids = {str(p["id"]) for p in changed}
        base_points = [p for p in old_points if str(p["id"]) not in changed_ids]
        added_ids = [media_id for media_id in ids if str(media_id) not in {str(p["id"]) for p in old_points}]
        if len(changed) + len(added_ids) > max(80, int(len(ids) * 0.25)):
            return None
        if len(base_points) < 3:
            return None
        base_mat = mat[[id_index[str(p["id"])] for p in base_points]]
        projected = []
        for media_id in added_ids + [str(p["id"]) for p in changed]:
            idx = id_index[str(media_id)]
            vec = mat[idx]
            sims = base_mat @ vec
            k = min(8, len(base_points))
            order = np.argpartition(sims, -k)[-k:]
            order = order[np.argsort(sims[order])[::-1]]
            weights = np.clip(sims[order], 0.0, None) ** 3
            if float(weights.sum()) <= 1e-9:
                weights = np.ones(len(order), dtype=np.float32)
            total_weight = float(weights.sum())
            x = sum(float(base_points[int(i)]["x"]) * float(w) for i, w in zip(order, weights)) / total_weight
            y = sum(float(base_points[int(i)]["y"]) * float(w) for i, w in zip(order, weights)) / total_weight
            z = 0.0
            if dims >= 3:
                z = sum(float(base_points[int(i)].get("z", 0.0)) * float(w) for i, w in zip(order, weights)) / total_weight
            nearest = base_points[int(order[0])]
            point = {
                "id": str(media_id),
                "x": round(x, 5),
                "y": round(y, 5),
                "z": round(z, 5) if dims >= 3 else 0.0,
                "cluster": int(nearest.get("cluster", -1)),
                "kind": meta.get(str(media_id), {}).get("kind", ""),
                "vh": hashes[idx],
            }
            projected.append(point)
            base_points.append(point)
            base_mat = np.vstack([base_mat, vec[None, :]])
        points = base_points
        return {
            "method": cached.get("method") or "umap",
            "dims": dims,
            "clusterMethod": cached.get("clusterMethod") or "hdbscan",
            "points": points,
            "clusters": self._map_points_clusters(points),
            "total": len(points),
            "vectorDim": int(mat.shape[1]),
            "builtAt": cached.get("builtAt") or time.time(),
            "cached": True,
            "incremental": bool(projected or removed),
            "rebuilt": False,
            "added": len(added_ids),
            "removed": removed,
            "changed": len(changed),
            "reused": len(old_points) - len(changed),
            "generatedAt": time.time(),
        }

    def map_data(self, payload):
        ids, mat, meta = self.store.all_vectors(self.model_key)
        if len(ids) < 3:
            return {"ok": False, "error": "至少需要 3 个已索引媒体才能生成语义地图"}
        try:
            dims = int(payload.get("dims") or 2)
        except (TypeError, ValueError):
            dims = 2
        dims = 3 if dims >= 3 else 2
        force = bool(payload.get("force"))
        with self.map_lock:
            hashes = self._vector_hashes(mat)
            cache = self._load_map_cache()
            entry = cache["maps"].get(str(dims))
            result = None
            if entry and not force:
                try:
                    result = self._incremental_map(entry, ids, mat, meta, hashes, dims)
                except Exception as exc:
                    log_event({"event": "map-incremental-failed", "error": str(exc)})
                    result = None
            if result is None:
                result = self._full_map(ids, mat, meta, hashes, dims)
            cache["maps"][str(dims)] = {
                "dims": dims,
                "method": result.get("method"),
                "clusterMethod": result.get("clusterMethod"),
                "points": result.get("points"),
                "clusters": result.get("clusters"),
                "total": result.get("total"),
                "vectorDim": result.get("vectorDim"),
                "builtAt": result.get("builtAt"),
            }
            cache["savedAt"] = time.time()
            self._save_map_cache(cache)
            result["ok"] = True
            result["dims"] = dims
            result["total"] = len(result.get("points") or [])
            return result


def build_prototypes(samples, max_k=3):
    samples = np.asarray(samples, dtype=np.float32)
    if len(samples) <= 4:
        return l2norm(samples.mean(axis=0))[None, :]
    try:
        from sklearn.cluster import KMeans

        k = max(1, min(max_k, len(samples) // 3))
        if k <= 1:
            return l2norm(samples.mean(axis=0))[None, :]
        model = KMeans(n_clusters=k, n_init=10, random_state=7).fit(samples)
        return l2norm(model.cluster_centers_)
    except Exception:
        return l2norm(samples.mean(axis=0))[None, :]


SERVICE = None


class Handler(BaseHTTPRequestHandler):
    server_version = "HolyPlayerAI/" + VERSION

    def log_message(self, fmt, *args):
        return

    def _json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _auth(self):
        if not SERVICE.args.token:
            return True
        header = self.headers.get("Authorization") or ""
        return header == "Bearer " + SERVICE.args.token

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        if not self._auth():
            return self._json(403, {"error": "forbidden"})
        path = urlparse(self.path).path
        try:
            if path == "/health":
                return self._json(200, SERVICE.status())
            if path == "/status":
                return self._json(200, SERVICE.status())
            if path == "/job":
                return self._json(200, {"ok": True, "job": SERVICE.job.snapshot()})
            return self._json(404, {"error": "not found"})
        except Exception as exc:
            return self._json(500, {"error": str(exc)})

    def do_POST(self):
        if not self._auth():
            return self._json(403, {"error": "forbidden"})
        path = urlparse(self.path).path
        try:
            body = self._body()
            if path == "/warm":
                mode = str(body.get("mode") or "text").lower()
                if mode == "full":
                    SERVICE.ensure_full()
                else:
                    SERVICE.ensure_text()
                return self._json(200, {"ok": True, "status": SERVICE.status()})
            if path == "/release":
                return self._json(200, SERVICE.release(body.get("mode") or "all"))
            if path == "/missing":
                return self._json(200, SERVICE.missing(body))
            if path == "/index":
                return self._json(200, SERVICE.index(body))
            if path == "/cancel":
                SERVICE.job.cancelled = True
                SERVICE.job.updated_at = time.time()
                SERVICE._save_job()
                return self._json(200, {"ok": True, "job": SERVICE.job.snapshot()})
            if path == "/score":
                return self._json(200, SERVICE.tag_preview(body))
            if path == "/search-stream":
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    for event in SERVICE.search_stream(body):
                        self.wfile.write((json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8"))
                        self.wfile.flush()
                except Exception as exc:
                    try:
                        payload = json.dumps({"type": "error", "error": str(exc)}, ensure_ascii=False)
                        self.wfile.write((payload + "\n").encode("utf-8"))
                        self.wfile.flush()
                    except Exception:
                        pass
                return
            if path == "/search":
                return self._json(200, SERVICE.search(body))
            if path == "/similar":
                return self._json(200, SERVICE.similar(body))
            if path == "/map":
                return self._json(200, SERVICE.map_data(body))
            if path == "/duplicates":
                return self._json(200, SERVICE.duplicates(body))
            if path == "/prune":
                ids = body.get("ids") or []
                SERVICE.store.delete_media(ids)
                return self._json(200, {"ok": True, "removed": len(ids)})
            if path == "/shutdown":
                self._json(200, {"ok": True})
                threading.Thread(target=lambda: os._exit(0), daemon=True).start()
                return
            return self._json(404, {"error": "not found"})
        except Exception as exc:
            log_event({"event": "request-error", "path": path, "error": str(exc), "trace": traceback.format_exc()[-1500:]})
            return self._json(500, {"error": str(exc)})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--token", default="")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--model-path", required=True)
    parser.add_argument("--model-name", default="")
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--dtype", default="float16")
    parser.add_argument("--batch-size", type=int, default=8)
    args = parser.parse_args()
    global SERVICE
    SERVICE = Service(args)
    # Announce readiness immediately. Models are loaded lazily: the text tower
    # for search/tag prompts, the full vision tower only for batch indexing.
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    port = httpd.server_address[1]
    log_event({
        "event": "ready",
        "port": port,
        "version": VERSION,
        "model": SERVICE.model_name,
        "device": args.device,
        "dim": 0,
        "lazy": True,
    })
    try:
        httpd.serve_forever(poll_interval=0.4)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
