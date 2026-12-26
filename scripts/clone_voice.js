'use strict';

require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createClonedVoice, isApiKeyConfigured } = require('../lib/sarvam');

function parseArgs(argv) {
  const opts = {
    input: null,
    url: null,
    start: '00:00:00',
    duration: 12,
    name: 'SankatSaathiPersona',
    language: 'hi-IN',
    consent: false,
    keepNoise: false
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url') opts.url = argv[++i];
    else if (a === '--start') opts.start = argv[++i];
    else if (a === '--duration') opts.duration = Number(argv[++i]) || 12;
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--lang' || a === '--language') opts.language = argv[++i];
    else if (a === '--consent') opts.consent = true;
    else if (a === '--keep-noise') opts.keepNoise = true;
    else if (!a.startsWith('-')) positional.push(a);
  }
  if (positional.length > 0) opts.input = positional.join(' ');
  return opts;
}

function upsertEnv(key, value) {
  const envPath = path.join(__dirname, '..', '.env');
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const lines = existing ? existing.split(/\r?\n/) : [];
  let updated = false;
  const next = lines.map((line) => {
    if (line.startsWith(`${key}=`)) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) next.push(`${key}=${value}`);
  fs.writeFileSync(envPath, next.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!isApiKeyConfigured()) {
    console.error('Error: SARVAM_API_KEY is not set in .env');
    process.exit(1);
  }
  if (!opts.input && !opts.url) {
    console.log([
      'Usage:',
      '  npm run voice:clone -- path/to/voice_sample.mp3 --consent',
      '  npm run voice:clone -- --url "https://..." --start 00:00:12 --duration 12 --consent',
      '',
      'Options:',
      '  --name <name>       Voice name (default: SankatSaathiPersona)',
      '  --lang <code >      Reference language (default: hi-IN)',
      '  --start <hh:mm:ss>  Trim start offset (default: 00:00:00)',
      '  --duration <sec>    Clip length 5-15s (default: 12)',
      '  --consent           Confirm you hold speaker consent/rights to clone this voice'
    ].join('\n'));
    process.exit(1);
  }
  if (!opts.consent) {
    console.error('Error: Sarvam requires explicit speaker consent. Re-run with --consent to confirm you have rights to clone this voice.');
    process.exit(1);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-voice-'));
  let sourcePath = opts.input ? path.resolve(opts.input) : null;

  try {
    if (opts.url) {
      const dlTemplate = path.join(tmpDir, 'downloaded.%(ext)s');
      console.log('[1/3] Downloading audio with yt-dlp...');
      execFileSync('yt-dlp', ['-x', '--audio-format', 'wav', '-o', dlTemplate, opts.url], { stdio: 'inherit' });
      const files = fs.readdirSync(tmpDir).filter((f) => f.startsWith('downloaded.'));
      if (!files.length) throw new Error('yt-dlp did not produce an audio file.');
      sourcePath = path.join(tmpDir, files[0]);
    }

    if (!sourcePath || !fs.existsSync(sourcePath)) {
      throw new Error(`Input file not found: ${sourcePath}`);
    }

    const dur = Math.min(15, Math.max(5, opts.duration || 12));
    const cleanWav = path.join(tmpDir, 'clean_ref.wav');
    console.log(`[2/3] Normalizing ${dur}s mono 24kHz WAV via ffmpeg...`);
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-ss', opts.start,
        '-t', String(dur),
        '-i', sourcePath,
        '-vn',
        '-ac', '1',
        '-ar', '24000',
        '-af', 'highpass=f=80,loudnorm',
        cleanWav
      ],
      { stdio: 'pipe' }
    );

    console.log('[3/3] Uploading to Sarvam AI (POST /voices/create)...');
    const buf = fs.readFileSync(cleanWav);
    const result = await createClonedVoice({
      buffer: buf,
      filename: 'clean_ref.wav',
      mimeType: 'audio/wav',
      name: opts.name,
      language: opts.language,
      removeBackgroundNoise: !opts.keepNoise
    });

    if (!result.voice_id) {
      throw new Error(`Unexpected response from Sarvam: ${JSON.stringify(result.raw)}`);
    }

    upsertEnv('SARVAM_CUSTOM_VOICE_ID', result.voice_id);
    console.log('\nSUCCESS!');
    console.log(`voice_id: ${result.voice_id}`);
    if (result.reference_text) console.log(`detected_transcript: ${result.reference_text}`);
    console.log('Saved SARVAM_CUSTOM_VOICE_ID to .env automatically.');
    console.log('Next: run "npm run voice:intro" to generate the morphed dual-voice intro track.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\nFailed:', err.message);
  process.exit(1);
});
