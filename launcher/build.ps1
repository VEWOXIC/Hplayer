$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "C# compiler not found: $csc" }

$required = @(
  (Join-Path $root 'runtime\node.exe'),
  (Join-Path $root 'Microsoft.Web.WebView2.Core.dll'),
  (Join-Path $root 'Microsoft.Web.WebView2.WinForms.dll'),
  (Join-Path $root 'WebView2Loader.dll')
)
foreach ($path in $required) {
  if (-not (Test-Path $path)) { throw "Missing runtime file: $path" }
}

$refs = @(
  'System.dll',
  'System.Core.dll',
  'System.Drawing.dll',
  'System.Windows.Forms.dll',
  'System.Net.Http.dll',
  (Join-Path $root 'Microsoft.Web.WebView2.Core.dll'),
  (Join-Path $root 'Microsoft.Web.WebView2.WinForms.dll')
)

$out = Join-Path $root 'HolyPlayer.exe'
$args = @(
  '/nologo',
  '/target:winexe',
  '/platform:x64',
  '/optimize+',
  ('/win32manifest:' + (Join-Path $PSScriptRoot 'app.manifest')),
  ('/out:' + $out)
)
$icon = Join-Path $root 'app.ico'
if (Test-Path $icon) { $args += ('/win32icon:' + $icon) }
foreach ($ref in $refs) { $args += ('/reference:' + $ref) }
$args += (Join-Path $PSScriptRoot 'HolyPlayerHost.cs')

& $csc @args
if ($LASTEXITCODE -ne 0) { throw "csc failed with exit code $LASTEXITCODE" }
if (-not (Test-Path $out)) { throw "Build did not produce $out" }
Write-Host ("Built " + $out + " (" + (Get-Item $out).Length + " bytes)")
