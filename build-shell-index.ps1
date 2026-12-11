# build-shell-index.ps1 — 껍데기(folder-lock) 파일의 SHA256 인덱스 생성.
# 프로그램(D102LabelPrinter)의 ExtSync 가 이 shell-files.json 을 raw 에서 받아
# 로컬 안정 경로와 대조 → 바뀐 파일만 다운로드·교체한다.
#
# ⚠ git autocrlf 로 raw(github)는 텍스트 파일을 LF 로 저장한다. 따라서 해시도
#    LF 기준으로 계산해야 ExtSync 의 다운로드(raw=LF) 검증과 일치한다.
#    텍스트 파일은 CRLF(0D0A)→LF(0A) 정규화 후 SHA256.
#
# 배포 절차: 껍데기 수정 → manifest version 올림 → 이 스크립트 실행 → git push.
# 로직 파일(app-files.json 대상)은 여기 포함하지 않는다(loader 가 즉시 로드).

$root = $PSScriptRoot
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json

# 껍데기 파일 = crx/폴더 교체가 필요했던 파일들(loader 로 원격 로드 안 되는 것).
$patterns = @(
  'manifest.json',
  'src/loader.js',
  'src/localbridge.js',
  'src/fsm.js',
  'src/background.js',
  'src/catalog-core.js',
  'src/order-lookup-core.js',
  'src/catalog-bg.js',
  'src/catalog-tab.js',
  'pages/catalog.html',
  'pages/catalog.css',
  'pages/catalog.js',
  'vendor/qrcode.js',
  'src/skin.js',
  'popup/popup.html',
  'popup/popup.css',
  'popup/popup.js',
  'popup/catalog-settings.js',
  'rules/cache.json',
  'src/erp.js',
  'src/orderimport-core.js',
  'src/orderimport-erp.js',
  'src/orderimport.js',
  'src/orderimport-xls.js',
  'vendor/xlsx.full.min.js',
  'src/saleimport-core.js',
  'src/saleimport-erp.js',
  'src/saleimport.js',
  'src/storeprice-core.js',
  'src/storeprice-erp.js',
  'src/storeprice.js',
  'src/arrival-core.js',
  'pages/arrival.html',
  'pages/arrival.js',
  'src/arrival-panel.js',
  'src/masteredit.js',
  'src/fashionstock-core.js',
  'src/fashionstock-erp.js',
  'src/fashionstock.js',
  'src/baljuremark.js'
)
$textExt = @('.js', '.json', '.html', '.htm', '.css', '.xml', '.md', '.txt', '.svg')

function Get-ShellHash([string]$path) {
  $bytes = [System.IO.File]::ReadAllBytes($path)
  $ext = [System.IO.Path]::GetExtension($path).ToLower()
  if ($textExt -contains $ext) {
    # CRLF(0D 0A) → LF(0A): git autocrlf 정규화를 재현해 raw(LF) 해시와 맞춘다.
    $out = New-Object System.Collections.Generic.List[byte]
    for ($i = 0; $i -lt $bytes.Length; $i++) {
      if ($bytes[$i] -eq 0x0D -and ($i + 1) -lt $bytes.Length -and $bytes[$i + 1] -eq 0x0A) { continue }
      $out.Add($bytes[$i])
    }
    $bytes = $out.ToArray()
  }
  # ⚠ SHA256::HashData 는 .NET 5+ 전용이라 Windows PowerShell 5.1 에서 없다. 5.1 로 돌리면
  #   메서드 예외가 파일마다 나는데도 스크립트는 계속 진행해 sha256 이 전부 빈 값인
  #   shell-files.json 을 쓰고 "N files" 성공 메시지까지 낸다(2026-07-18 실제로 당함).
  #   → 5.1/7 양쪽에서 되는 Create().ComputeHash 로 고정.
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
  return ([BitConverter]::ToString($digest)).Replace('-', '').ToLower()
}

$files = @()
foreach ($rel in $patterns) {
  $full = Join-Path $root $rel
  if (Test-Path $full) {
    $files += [ordered]@{ path = $rel.Replace('\', '/'); sha256 = (Get-ShellHash $full) }
  } else {
    Write-Warning "누락: $rel"
  }
}

# icons/* 전체 (바이너리 → 정규화 없이 원본 해시)
$iconDir = Join-Path $root 'icons'
if (Test-Path $iconDir) {
  foreach ($ic in Get-ChildItem $iconDir -File) {
    $files += [ordered]@{ path = "icons/$($ic.Name)"; sha256 = (Get-ShellHash $ic.FullName) }
  }
}

$out = [ordered]@{ version = $manifest.version; files = $files }
$json = $out | ConvertTo-Json -Depth 5
# ⚠ PS 5.1 의 `Set-Content -Encoding UTF8` 은 BOM 을 붙인다. 이 인덱스는 JSON.parse 대상이라
#   BOM 이 섞이면 파싱이 통째로 죽는다. → BOM 없는 UTF-8 로 직접 쓴다.
[System.IO.File]::WriteAllText((Join-Path $root 'shell-files.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "shell-files.json v$($manifest.version): $($files.Count) files (LF-normalized text hashes)"
