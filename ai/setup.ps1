param(
  [string]$Model = "siglip2-so400m-patch14-224"
)
$ErrorActionPreference = "Stop"
$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here
$Python = Join-Path $Here "runtime\python\python.exe"
$Models = Join-Path $Here "models"
$ModelDir = Join-Path $Models $Model
$Reqs = Join-Path $Here "requirements.txt"

Write-Host "HolyPlayer AI setup" -ForegroundColor Cyan
Write-Host "  model: $Model"

# Reuse the user's proxy if one is configured; HuggingFace needs it on some networks.
try {
  $proxy = (Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue).ProxyServer
  if ($proxy -and -not $env:HTTPS_PROXY) {
    if ($proxy -notmatch "://") { $proxy = "http://$proxy" }
    $env:HTTP_PROXY = $proxy
    $env:HTTPS_PROXY = $proxy
  }
} catch { }

if (-not (Test-Path $Python)) {
  Write-Host "Downloading Python 3.11.9..." -ForegroundColor Yellow
  $installer = Join-Path $env:TEMP "holyplayer-python-3.11.9-amd64.exe"
  if (-not (Test-Path $installer)) {
    Invoke-WebRequest -Uri "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe" -OutFile $installer
  }
  $target = Join-Path $Here "runtime\python"
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  & $installer /quiet InstallAllUsers=0 TargetDir="$target" PrependPath=0 Include_test=0 Include_launcher=0 Include_pip=1
  if ($LASTEXITCODE -ne 0) { throw "Python installer failed with code $LASTEXITCODE" }
}

if (-not (Test-Path $Reqs)) { throw "Missing $Reqs" }
Write-Host "Installing Python packages (first run can take 10-20 minutes)..." -ForegroundColor Yellow
& $Python -m pip install --upgrade pip
& $Python -m pip install --no-cache-dir --upgrade -r $Reqs
if ($LASTEXITCODE -ne 0) { throw "pip install failed with code $LASTEXITCODE" }

New-Item -ItemType Directory -Force -Path $Models | Out-Null
if (-not (Test-Path (Join-Path $ModelDir "config.json"))) {
  Write-Host "Downloading SigLIP2 weights (about 3.5 GB)..." -ForegroundColor Yellow
  $repo = "google/$Model"
  $code = @"
from huggingface_hub import snapshot_download
snapshot_download(repo_id=r"$repo", local_dir=r"$ModelDir", local_dir_use_symlinks=False, resume_download=True)
"@
  & $Python -c $code
  if ($LASTEXITCODE -ne 0) { throw "Model download failed with code $LASTEXITCODE" }
}

$cudaProbe = @'
import torch
print("torch", torch.__version__, "cuda", torch.version.cuda)
if not torch.cuda.is_available():
    raise SystemExit("CUDA is not available: no usable NVIDIA GPU/driver found.")
name = torch.cuda.get_device_name(0)
major, minor = torch.cuda.get_device_capability(0)
x = torch.randn(8, 8, device="cuda")
y = x @ x
torch.cuda.synchronize()
print("GPU", name, "compute", f"{major}.{minor}")
print("CUDA OK")
'@
Write-Host "Checking CUDA kernels..." -ForegroundColor Yellow
& $Python -c $cudaProbe
if ($LASTEXITCODE -ne 0) {
  throw "CUDA self-test failed. RTX 50 needs PyTorch 2.7.1+cu128 and NVIDIA driver 570 or newer; update the driver, then reinstall from the AI panel."
}
Write-Host "AI setup complete." -ForegroundColor Green
