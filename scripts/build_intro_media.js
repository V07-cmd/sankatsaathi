'use strict';

/**
 * SankatSaathi Intro Media Builder (Node.js + yt-dlp + ffmpeg)
 *
 * Accepts your own authorized local video/audio paths OR custom YouTube URLs
 * (and optional ytsearch1:... queries) via CLI flags or environment variables:
 *
 *   node scripts/build_intro_media.js \
 *     --civic "raw/street.mp4,raw/encroachment.mp4,raw/pothole.mp4,raw/queue.mp4" \
 *     --justice "raw/action1.mp4,raw/action2.mp4" \
 *     --theme "raw/theme.mp3" \
 *     --clip-sec 3.5
 *
 * Env var equivalents:
 *   CIVIC_SOURCES, JUSTICE_SOURCES, THEME_SOURCE, CLIP_SECONDS, THEME_START_SEC, THEME_DUR_SEC
 *
 * Outputs in public/media/:
 *   - civic_montage.mp4   (1280x720, -an, dark grade + grain, +faststart)
 *   - justice_montage.mp4 (1280x720, -an, heavy 35mm grain + crimson contrast, +faststart)
 *   - theme.mp3           (trimmed + loudnorm normalized)
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const MEDIA_DIR = path.join(REPO_ROOT, 'public', 'media');
const TMP_DIR = path.join(MEDIA_DIR, '_tmp_build');

const CIVIC_FILTER =
  'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,eq=contrast=1.2:brightness=-0.08:saturation=0.65,vignette=PI/4,noise=alls=14:allf=t+u,fps=24,format=yuv420p';

const JUSTICE_FILTER =
  'scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,eq=contrast=1.25:brightness=-0.1:saturation=0.55,vignette=PI/3.6,noise=alls=18:allf=t+u,fps=24,format=yuv420p';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = 'true';
    }
  }
  return out;
}

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync(cmd, ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
}

function splitSources(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveVideoSource(source, baseName) {
  if (/^https?:\/\//i.test(source) || /^ytsearch\d*:/i.test(source)) {
    console.log(`[yt-dlp] Fetching: ${source}`);
    const outTpl = path.join(TMP_DIR, `${baseName}.%(ext)s`);
    try {
      execFileSync(
        'yt-dlp',
        [
          '-f', 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/best',
          '--no-playlist',
          '-o', outTpl,
          source
        ],
        { stdio: 'inherit' }
      );
    } catch (err) {
      throw new Error(
        `yt-dlp failed for "${source}". Check that the URL is valid, accessible, and not blocked. (${err.message})`
      );
    }
    const found = fs.readdirSync(TMP_DIR).find((f) => f.startsWith(`${baseName}.`));
    if (!found) throw new Error(`Downloaded file not found for ${baseName}.`);
    return path.join(TMP_DIR, found);
  }

  const abs = path.isAbsolute(source) ? source : path.resolve(REPO_ROOT, source);
  if (!fs.existsSync(abs)) {
    throw new Error(`Local source file not found: ${abs}`);
  }
  return abs;
}

function resolveAudioSource(source, baseName) {
  if (/^https?:\/\//i.test(source) || /^ytsearch\d*:/i.test(source)) {
    console.log(`[yt-dlp] Extracting audio: ${source}`);
    const outTpl = path.join(TMP_DIR, `${baseName}.%(ext)s`);
    try {
      execFileSync(
        'yt-dlp',
        ['-x', '--audio-format', 'mp3', '--no-playlist', '-o', outTpl, source],
        { stdio: 'inherit' }
      );
    } catch (err) {
      throw new Error(
        `yt-dlp audio download failed for "${source}". Supply a valid URL or local .mp3/.wav file. (${err.message})`
      );
    }
    const found = fs.readdirSync(TMP_DIR).find((f) => f.startsWith(`${baseName}.`));
    if (!found) throw new Error(`Extracted audio file not found for ${baseName}.`);
    return path.join(TMP_DIR, found);
  }

  const abs = path.isAbsolute(source) ? source : path.resolve(REPO_ROOT, source);
  if (!fs.existsSync(abs)) {
    throw new Error(`Local audio source not found: ${abs}`);
  }
  return abs;
}

function buildMontage(sources, prefix, outFileName, filter, clipSeconds) {
  if (!sources.length) {
    console.log(`[skip] No sources supplied for ${outFileName} (pass --${prefix} "file1,file2")`);
    return;
  }

  const segPaths = [];
  for (let i = 0; i < sources.length; i++) {
    const raw = resolveVideoSource(sources[i], `${prefix}_raw_${i + 1}`);
    const seg = path.join(TMP_DIR, `${prefix}_seg_${i + 1}.mp4`);
    console.log(`[ffmpeg] Trimming ${clipSeconds}s dark/grain cut -> ${path.basename(seg)}`);
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-ss', '0',
        '-t', String(clipSeconds),
        '-i', raw,
        '-an',
        '-vf', filter,
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', '26',
        '-movflags', '+faststart',
        seg
      ],
      { stdio: 'pipe' }
    );
    segPaths.push(seg);
  }

  const concatTxt = path.join(TMP_DIR, `${prefix}_concat.txt`);
  fs.writeFileSync(
    concatTxt,
    segPaths.map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n') + '\n',
    'utf8'
  );

  const finalPath = path.join(MEDIA_DIR, outFileName);
  console.log(`[ffmpeg] Stitching ${segPaths.length} cut(s) -> ${finalPath}`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', concatTxt,
      '-an',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '26',
      '-movflags', '+faststart',
      finalPath
    ],
    { stdio: 'pipe' }
  );
  console.log(`[done] ${finalPath}`);
}

function buildTheme(themeSource, startSec, durSec) {
  if (!themeSource) {
    console.log('[skip] No --theme source provided for public/media/theme.mp3');
    return;
  }
  const raw = resolveAudioSource(themeSource, 'theme_raw');
  const finalPath = path.join(MEDIA_DIR, 'theme.mp3');
  const args = ['-y'];
  if (Number(startSec) > 0) args.push('-ss', String(startSec));
  if (Number(durSec) > 0) args.push('-t', String(durSec));
  args.push(
    '-i', raw,
    '-vn',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:st=0:d=1.2',
    '-c:a', 'libmp3lame',
    '-b:a', '192k',
    finalPath
  );
  console.log(`[ffmpeg] Normalizing theme score -> ${finalPath}`);
  execFileSync('ffmpeg', args, { stdio: 'pipe' });
  console.log(`[done] ${finalPath}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const civicSources = splitSources(args.civic || process.env.CIVIC_SOURCES);
  const justiceSources = splitSources(args.justice || process.env.JUSTICE_SOURCES);
  const themeSource = String(args.theme || process.env.THEME_SOURCE || '').trim();
  const clipSeconds = Number(args['clip-sec'] || process.env.CLIP_SECONDS) || 3.5;
  const themeStartSec = Number(args['theme-start'] || process.env.THEME_START_SEC) || 0;
  const themeDurSec = Number(args['theme-dur'] || process.env.THEME_DUR_SEC) || 0;

  if (!civicSources.length && !justiceSources.length && !themeSource) {
    console.log([
      'Usage:',
      '  node scripts/build_intro_media.js \\',
      '    --civic "path_or_url1,path_or_url2,path_or_url3,path_or_url4" \\',
      '    --justice "path_or_url1,path_or_url2" \\',
      '    --theme "path_or_url_to_theme.mp3" \\',
      '    [--clip-sec 3.5] [--theme-start 0] [--theme-dur 65]',
      '',
      'Provide your own authorized local files or URLs. Outputs are written to public/media/.'
    ].join('\n'));
    process.exit(1);
  }

  if (!hasBinary('ffmpeg')) {
    console.error('Error: ffmpeg is not installed or not in PATH.');
    process.exit(1);
  }
  const needsYtDlp = [...civicSources, ...justiceSources, themeSource]
    .filter(Boolean)
    .some((s) => /^https?:\/\//i.test(s) || /^ytsearch\d*:/i.test(s));
  if (needsYtDlp && !hasBinary('yt-dlp')) {
    console.error('Error: yt-dlp is required for URL/ytsearch inputs. Install it or pass local file paths.');
    process.exit(1);
  }

  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  try {
    buildMontage(civicSources, 'civic', 'civic_montage.mp4', CIVIC_FILTER, clipSeconds);
    buildMontage(justiceSources, 'justice', 'justice_montage.mp4', JUSTICE_FILTER, clipSeconds);
    buildTheme(themeSource, themeStartSec, themeDurSec);
  } finally {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error('\nFailed:', err.message);
  process.exit(1);
}
