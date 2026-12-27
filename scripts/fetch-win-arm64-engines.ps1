# Windows arm64 (Snapdragon X) app: run after fetch-win-binaries.ps1, which stages the x64 engines.
# Engines with a native win-arm64 build replace their x64 copies; the rest stay x64 and run under
# Windows' Prism emulation.
#
#   native arm64  llama.cpp (Vulkan on the Adreno GPU, plus the CPU build), upstream ggml-org at the
#                 base tag of resources/engine-pins.json llama.ref. Our fork's -ogaiN release has no
#                 arm64 archives yet, so its additions (PTQ1_0 kernels, the MTP check) are absent here.
#                 ONNX Runtime (search, voice) through onnxruntime-node's own win32/arm64 binding,
#                 or the QNN build of it when -QnnDir is given (Snapdragon NPU for search).
#   x64 (Prism)   whisper.cpp (CPU, and Vulkan from main's cache), stable-diffusion.cpp, sherpa-onnx (Parakeet), FFmpeg: no win-arm64 archive
#                 at their pins (sherpa-onnx has one; switching it needs its own pin and hash).
#   left out      llama.cpp's CUDA and OpenVINO builds (no NVIDIA GPU or Intel NPU on a Snapdragon).
#
# Every download is checked against the SHA-256 GitHub records for the release asset.
param([string]$QnnDir = '')

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot\config\windows-vc-runtime.ps1"

$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$bin = Join-Path $root 'resources\bin'
$Pins = Get-Content (Join-Path $root 'resources\engine-pins.json') -Raw | ConvertFrom-Json
$tag = $Pins.llama.ref -replace '-ogai\d+$', ''
$tmp = Join-Path $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }) 'ogbin-arm64'
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$headers = @{ 'User-Agent' = 'offgrid-fetch-win-arm64' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }
$release = Invoke-RestMethod -Headers $headers "https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/$tag"

function Expand-Checked($name) {
  $asset = $release.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1
  if (-not $asset) { throw "llama.cpp $tag has no asset $name" }
  if ($asset.digest -notmatch '^sha256:([0-9a-f]{64})$') { throw "no SHA-256 recorded for $name" }
  $zip = Join-Path $tmp $name
  Invoke-WebRequest -Headers $headers -Uri $asset.browser_download_url -OutFile $zip
  $hash = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
  if ($hash -ne $Matches[1]) { throw "$name hash $hash is not the recorded $($Matches[1])" }
  $out = Join-Path $tmp ([System.IO.Path]::GetFileNameWithoutExtension($name))
  Expand-Archive -LiteralPath $zip -DestinationPath $out -Force
  Write-Host "  $name ($hash)"
  return $out
}

function Find-Server($dir) {
  $exe = Get-ChildItem -Path $dir -Recurse -Filter 'llama-server.exe' | Select-Object -First 1
  if (-not $exe) { throw "llama-server.exe missing in $dir" }
  return $exe.DirectoryName
}

Write-Host "== llama.cpp $tag, native win-arm64 =="
$cpu = Find-Server (Expand-Checked "llama-$tag-bin-win-cpu-arm64.zip")
$vulkan = Find-Server (Expand-Checked "llama-$tag-bin-win-vulkan-arm64.zip")
foreach ($name in @('llama', 'llama-cpu', 'llama-cuda', 'llama-openvino', 'cuda-runtime')) {
  $dir = Join-Path $bin $name
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
}
New-Item -ItemType Directory -Force -Path (Join-Path $bin 'llama'), (Join-Path $bin 'llama-cpu') | Out-Null
Copy-Item -Path (Join-Path $cpu '*') -Destination (Join-Path $bin 'llama-cpu') -Recurse -Force
# The Vulkan build loads the CPU backend beside it, as our fork's merged x64 archive does.
Copy-Item -Path (Join-Path $cpu '*') -Destination (Join-Path $bin 'llama') -Recurse -Force
Copy-Item -Path (Join-Path $vulkan '*') -Destination (Join-Path $bin 'llama') -Recurse -Force
foreach ($name in @('llama', 'llama-cpu')) { Copy-VCRuntime (Join-Path $bin $name) 'arm64' }

Write-Host '== ONNX Runtime, win32/arm64 =='
$bindings = @(
  (Join-Path $root 'node_modules\onnxruntime-node\bin\napi-v6\win32\arm64'),
  (Join-Path $root 'node_modules\@huggingface\transformers\node_modules\onnxruntime-node\bin\napi-v6\win32\arm64')
) | Where-Object { Test-Path -LiteralPath $_ }
if (-not $bindings) { throw 'onnxruntime-node win32/arm64 binding folder not found: run npm ci first' }
foreach ($binding in $bindings) {
  if ($QnnDir) {
    # The QNN binding (build-onnxruntime-qnn.yml): the same onnxruntime.dll, a binding that can load
    # Qualcomm's plugin, and the plugin with its licences under qnn/.
    Copy-Item -Path (Join-Path $QnnDir '*') -Destination $binding -Recurse -Force
    if (-not (Test-Path (Join-Path $binding 'qnn\onnxruntime_providers_qnn.dll'))) { throw "QNN plugin missing under $binding" }
  }
  Copy-VCRuntime $binding 'arm64'
  Write-Host "  $binding"
}

foreach ($p in @('llama\llama-server.exe', 'llama-cpu\llama-server.exe')) {
  $exe = Join-Path $bin $p
  if (-not (Test-Path -LiteralPath $exe)) { throw "REQUIRED arm64 runtime missing: $exe" }
}
Write-Host 'OK: native arm64 llama.cpp and ONNX Runtime staged; whisper, sd, sherpa and FFmpeg stay x64 (Prism).'
