param(
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'

$mobRoot = 'E:\folia oh\folia-mobile-arkui'
$foliaRoot = 'C:\Users\34045\Documents\Trae-CN\temp_20261229_01\folia-src'
$v11App = 'C:\Users\34045\Documents\Trae-CN\temp_20261229_01\v11full\resources\resfile\resources\app'
$v11BuiltinMods = 'C:\Users\34045\Documents\Trae-CN\temp_20261229_01\v11full\resources\resfile\resources\builtin-mods'

$pairs = @(
  @{ Src = (Join-Path $foliaRoot 'harmonyos\electron-layer\native\ohos_usb_dac_ff_defs.hpp'); Dst = (Join-Path $mobRoot 'entry\src\main\cpp\ohos_usb_dac_ff_defs.hpp'); IsDir = $false },
  @{ Src = (Join-Path $mobRoot 'entry\src\main\ets'); Dst = (Join-Path $foliaRoot 'harmonyos\mobile-arkui\entry\src\main\ets'); IsDir = $true },
  @{ Src = (Join-Path $mobRoot 'entry\src\main\cpp'); Dst = (Join-Path $foliaRoot 'harmonyos\mobile-arkui\entry\src\main\cpp'); IsDir = $true },
  @{ Src = (Join-Path $mobRoot 'entry\src\main\module.json5'); Dst = (Join-Path $foliaRoot 'harmonyos\mobile-arkui\entry\src\main\module.json5'); IsDir = $false },
  @{ Src = (Join-Path $mobRoot 'entry\src\main\resources\rawfile\folia-mobile-bridge.js'); Dst = (Join-Path $foliaRoot 'harmonyos\mobile-arkui\entry\src\main\resources\rawfile\folia-mobile-bridge.js'); IsDir = $false },
  @{ Src = (Join-Path $mobRoot 'AppScope\app.json5'); Dst = (Join-Path $foliaRoot 'harmonyos\mobile-arkui\AppScope\app.json5'); IsDir = $false },
  @{ Src = (Join-Path $foliaRoot 'harmonyos\builtin-mods\ohos-hw-center'); Dst = (Join-Path $foliaRoot 'harmonyos\electron-layer\builtin-mods\ohos-hw-center'); IsDir = $true },
  @{ Src = (Join-Path $foliaRoot 'harmonyos\builtin-mods\ohos-hw-center'); Dst = (Join-Path $v11BuiltinMods 'ohos-hw-center'); IsDir = $true }
)

Get-ChildItem -LiteralPath (Join-Path $foliaRoot 'harmonyos\electron-layer') -File |
  Where-Object { $_.Extension -in @('.cjs', '.js') } |
  ForEach-Object {
    $pairs += @{
      Src = $_.FullName
      Dst = (Join-Path $v11App $_.Name)
      IsDir = $false
    }
  }

$mismatches = 0
$synced = 0

function Check-Or-Copy-File([string]$src, [string]$dst) {
  if ($src -match 'album-wall-folia' -or $dst -match 'album-wall-folia') {
    throw "Refusing to touch album-wall-folia path: $src -> $dst"
  }
  $same = $false
  if (Test-Path -LiteralPath $dst) {
    $h1 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
    $h2 = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
    $same = ($h1 -eq $h2)
  }
  if (-not $same) {
    if ($VerifyOnly) {
      Write-Warning "DRIFT: $dst differs from $src"
      $script:mismatches += 1
    } else {
      $parent = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
      Copy-Item -LiteralPath $src -Destination $dst -Force
      $h1 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
      $h2 = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
      if ($h1 -ne $h2) { throw "SHA-256 verify failed after copy: $dst" }
      $script:synced += 1
    }
  }
}

foreach ($p in $pairs) {
  if ($p.IsDir) {
    if (-not (Test-Path -LiteralPath $p.Src)) { continue }
    $srcFiles = Get-ChildItem -LiteralPath $p.Src -Recurse -File
    foreach ($f in $srcFiles) {
      $rel = $f.FullName.Substring($p.Src.Length).TrimStart('\')
      $dstFile = Join-Path $p.Dst $rel
      Check-Or-Copy-File $f.FullName $dstFile
    }
  } else {
    if (-not (Test-Path -LiteralPath $p.Src)) { continue }
    Check-Or-Copy-File $p.Src $p.Dst
  }
}

if ($VerifyOnly -and $mismatches -gt 0) {
  throw "Mirror drift detected: $mismatches file(s) out of sync"
}
Write-Output ("HARMONY_MIRROR_OK synced=$synced mismatches=$mismatches AWF_TOUCHED=0")
