import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { telegramUrlInfo, parseTelegramPage } from '../importers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('telegramUrlInfo 识别公开频道、帖子和不支持的链接', () => {
  assert.deepEqual(telegramUrlInfo('https://t.me/s/telegram'), {
    kind: 'preview', channel: 'telegram', before: 0, url: 'https://t.me/s/telegram'
  });
  assert.deepEqual(telegramUrlInfo('https://t.me/s/telegram?before=453'), {
    kind: 'preview', channel: 'telegram', before: 453, url: 'https://t.me/s/telegram?before=453'
  });
  assert.deepEqual(telegramUrlInfo('https://t.me/telegram/452?single'), {
    kind: 'post', channel: 'telegram', postId: 452, url: 'https://t.me/s/telegram?before=453'
  });
  assert.deepEqual(telegramUrlInfo('https://telegram.me/durov'), {
    kind: 'preview', channel: 'durov', before: 0, url: 'https://t.me/s/durov'
  });
  assert.equal(telegramUrlInfo('https://t.me/c/1234567890/42').kind, 'private');
  assert.equal(telegramUrlInfo('https://t.me/+abcdefgh').kind, 'invite');
  assert.equal(telegramUrlInfo('https://t.me/joinchat/abc').kind, 'invite');
  assert.equal(telegramUrlInfo('https://t.me/share/url').kind, 'unsupported');
  assert.equal(telegramUrlInfo('https://example.com/s/telegram'), null);
  assert.equal(telegramUrlInfo('not a url'), null);
});

test('parseTelegramPage 解析图片、相册、视频并跳过多媒体缺失的帖子', async () => {
  const html = await fs.readFile(path.join(here, 'fixtures', 'telegram', 'demo-channel.html'), 'utf8');
  const parsed = parseTelegramPage(html, 'https://t.me/s/demo_channel');
  assert.equal(parsed.channel, 'demo_channel');
  assert.equal(parsed.channelName, 'Demo 频道');
  assert.deepEqual(parsed.posts.map((post) => post.postId), [101, 102, 104, 105]);

  const first = parsed.posts[0];
  assert.deepEqual(first.media, [
    { kind: 'image', url: 'https://cdn4.telesco.pe/file/photo-one.jpg' }
  ]);
  assert.equal(first.text, '第一张 图片 说明 & more');

  const album = parsed.posts[1];
  assert.deepEqual(album.media, [
    { kind: 'image', url: 'https://cdn4.telesco.pe/file/album-a.jpg?token=1&dc=2' },
    { kind: 'image', url: 'https://cdn5.telesco.pe/file/album-b.png' },
    { kind: 'video', url: 'https://cdn4.telesco.pe/file/clip.mp4?token=abc&dc=1' }
  ]);
  assert.equal(album.text, '相册：两张图 + 一段视频');

  const singleVideo = parsed.posts[2];
  assert.deepEqual(singleVideo.media, [
    { kind: 'video', url: 'https://cdn4.telesco.pe/file/second.webm' }
  ]);

  const repeated = parsed.posts[3];
  assert.deepEqual(repeated.media, [
    { kind: 'image', url: 'https://cdn4.telesco.pe/file/photo-one.jpg' },
    { kind: 'video', url: 'https://cdn4.telesco.pe/file/second.webm' }
  ]);
});

test('parseTelegramPage 在只有 og:title 时清理频道名前缀', () => {
  const html = `<html><head><meta property="og:title" content="Telegram: Contact @nasa"></head>
    <body><div data-post="nasa/1"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/a.jpg')"></a></div></body></html>`;
  const parsed = parseTelegramPage(html, 'https://t.me/s/nasa');
  assert.equal(parsed.channel, 'nasa');
  assert.equal(parsed.channelName, 'nasa');
  assert.equal(parsed.posts.length, 1);
  assert.equal(parsed.posts[0].media[0].url, 'https://cdn4.telesco.pe/file/a.jpg');
});

test('parseTelegramPage 在没有媒体时返回空列表', () => {
  const parsed = parseTelegramPage('<html><body><div data-post="demo_channel/1">纯文字</div></body></html>', 'https://t.me/s/demo_channel');
  assert.equal(parsed.posts.length, 0);
});
