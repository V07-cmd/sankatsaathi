# SankatSaathi Intro Media Sourcing & Processing Pipeline (Windows PowerShell)
# Produces:
#   public/media/civic_montage.mp4   (1280x720, silent, dark vignette + 35mm grain, faststart)
#   public/media/justice_montage.mp4 (1280x720, silent, dark vignette + 35mm grain, faststart)
#   public/media/theme.mp3           (loudnorm normalized background score)
#   public/media/aparichit_ref.wav   (optional trimmed 12s consented reference voice clip)
#
# Usage examples:
#   .\scripts\build_intro_media.ps1 -CivicSources @("raw\traffic.mp4","raw\pothole.mp4") -JusticeSources @("raw\justice1.mp4") -ThemeSource "raw\score.mp3"
#   .\scripts\build_intro_media.ps1 -CivicSources @("https://...") -JusticeSources @("https://...") -ThemeSource "https://..." -VoiceRefSource "raw\my_voice.wav"

param(
  [string[]]$CivicSources = @(),
  [string[]]$JusticeSources = @(),
  [string]$ThemeSource = "",
  [string]$VoiceRefSource = "",
  [int]$ClipSeconds = 4
)

$ErrorActionPreference = "Stop"

function Require-Tool([string]$Name, [string]$Hint) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    Write-Error "Missing required tool '$Name'. $Hint"
    exit 1
  }
}

Require-Tool "yt-dlp" "Install via: winget install yt-dlp.yt-dlp  (or pip install yt-dlp)"
Require-Tool "ffmpeg" "Install via: winget install Gyan.FFmpeg"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$MediaDir = Join-Path $RepoRoot "public\media"
$TmpDir = Join-Path $RepoRoot "public\media\_tmp"
New-Item -ItemType Directory -Force -Path $MediaDir | Out-Null
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

$VideoFilter = "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,eq=contrast=1.18:brightness=-0.06:saturation=0.75,vignette=PI/4,noise=alls=14:allf=t+u,fps=24,format=yuv420p"

function Resolve-Source([string]$Src, [string]$OutBase) {
  if ($Src -match "^https?://") {
    Write-Host "[yt-dlp] Downloading $Src ..."
    $outTpl = Join-Path $TmpDir "$OutBase.%(ext)s"
    & yt-dlp -f "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/best" --no-playlist -o $outTpl $Src
    if ($LASTEXITCODE -ne 0) { throw "yt-dlp failed for $Src" }
    $file = Get-ChildItem -Path $TmpDir -Filter "$OutBase.*" | Select-Object -First 1
    if (-not $file) { throw "Downloaded file not found for $OutBase" }
    return $file.FullName
  }
  if (-not (Test-Path $Src)) {
    throw "Local media source not found: $Src"
  }
  return (Resolve-Path $Src).Path
}

function Build-Montage([string[]]$Sources, [string]$Prefix, [string]$OutFile) {
  if ($Sources.Count -eq 0) {
    Write-Host "[skip] No sources provided for $OutFile"
    return
  }
  $segPaths = @()
  $i = 0
  foreach ($src in $Sources) {
    $i++
    $raw = Resolve-Source $src "${Prefix}_raw_${i}"
    $seg = Join-Path $TmpDir "${Prefix}_seg_${i}.mp4"
    Write-Host "[ffmpeg] Cutting ${ClipSeconds}s grain/vignette segment $i -> $seg"
    & ffmpeg -y -ss 0 -t $ClipSeconds -i $raw -an -vf $VideoFilter -c:v libx264 -preset fast -crf 26 -movflags +faststart $seg
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg trim failed for $raw" }
    $segPaths += $seg
  }

  $concatFile = Join-Path $TmpDir "${Prefix}_concat.txt"
  $segPaths | ForEach-Object { "file '$($_.Replace('\', '/'))'" } | Set-Content -Path $concatFile -Encoding UTF8

  $finalPath = Join-Path $MediaDir $OutFile
  Write-Host "[ffmpeg] Stitching montage -> $finalPath"
  & ffmpeg -y -f concat -safe 0 -i $concatFile -c:v libx264 -preset fast -crf 26 -an -movflags +faststart $finalPath
  if ($LASTEXITCODE -ne 0) { throw "ffmpeg concat failed for $OutFile" }
}

Build-Montage $CivicSources "civic" "civic_montage.mp4"
Build-Montage $JusticeSources "justice" "justice_montage.mp4"

if ($ThemeSource) {
  $rawTheme = Resolve-Source $ThemeSource "theme_raw"
  $outTheme = Join-Path $MediaDir "theme.mp3"
  Write-Host "[ffmpeg] Normalizing theme score (loudnorm) -> $outTheme"
  & ffmpeg -y -i $rawTheme -vn -af "loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=1.2" -c:a libmp3lame -b:a 192k $outTheme
  if ($LASTEXITCODE -ne 0) { throw "ffmpeg theme normalization failed" }
} else {
  Write-Host "[skip] No -ThemeSource provided for theme.mp3"
}

if ($VoiceRefSource) {
  $rawVoice = Resolve-Source $VoiceRefSource "voice_ref_raw"
  $outVoice = Join-Path $MediaDir "aparichit_ref.wav"
  Write-Host "[ffmpeg] Preparing consented 12s voice reference -> $outVoice"
  & ffmpeg -y -ss 0 -t 12 -i $rawVoice -vn -ac 1 -ar 24000 -af "loudnorm" $outVoice
  if ($LASTEXITCODE -ne 0) { throw "ffmpeg voice reference prep failed" }
}

Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
Write-Host "`nDone! Assets ready in $MediaDir"
