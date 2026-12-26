'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { callSarvamTTS, callSarvamVoiceClone, getConfig, isApiKeyConfigured } = require('../lib/sarvam');

const MEDIA_DIR = path.join(__dirname, '..', 'public', 'media');
const TMP_DIR = path.join(MEDIA_DIR, '_beats_v4');

/**
 * Each short line is synthesized separately with controlled silence gaps,
 * using native Devanagari for Hindi beats so Sarvam pronounces naturally
 * while showing punchy readable subtitles in intro_cues.json.
 */
const PHASE1_LINES = [
  {
    id: 'p1_1',
    lang: 'en-IN',
    tts: 'India. One billion people.',
    subtitle: 'India. One billion people.',
    gapAfter: 0.68
  },
  {
    id: 'p1_2',
    lang: 'en-IN',
    tts: 'Yeah, we grew fast. Big cities. Big promises.',
    subtitle: 'Yeah, we grew fast. Big cities. Big promises.',
    gapAfter: 0.62
  },
  {
    id: 'p1_3',
    lang: 'en-IN',
    tts: 'And outside your gate? Same broken roads. Same silent offices. Same excuses.',
    subtitle: 'And outside your gate? Same broken roads. Same silent offices. Same excuses.',
    gapAfter: 0.68
  },
  {
    id: 'p1_4',
    lang: 'hi-IN',
    tts: 'हर बार बस एक ही जवाब... कल आना।',
    subtitle: 'Har baar bas ek hi jawaab... "kal aana."',
    gapAfter: 0.35
  }
];

const PHASE2_LINES = [
  {
    id: 'p2_1',
    lang: 'hi-IN',
    tts: 'बस। बहुत हो गया।',
    subtitle: 'BAS. BOHOT HO GAYA.',
    gapAfter: 0.52
  },
  {
    id: 'p2_2',
    lang: 'hi-IN',
    tts: 'हर लापरवाही... हर झूठे वादे...',
    subtitle: 'Har laparwahi... har jhoothe vaade...',
    gapAfter: 0.42
  },
  {
    id: 'p2_3',
    lang: 'hi-IN',
    tts: 'का चुन-चुन कर हिसाब होगा।',
    subtitle: 'ka chun-chun kar HISAAB hoga.',
    gapAfter: 0.0
  }
];

function getDurationSec(filePath) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
    { encoding: 'utf8' }
  ).trim();
  return Number(out) || 0;
}

function makeSilenceWav(filePath, durationSec) {
  execFileSync(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', String(durationSec), filePath],
    { stdio: 'pipe' }
  );
}

function concatWavs(wavPaths, outPath) {
  const args = ['-y'];
  for (const p of wavPaths) args.push('-i', p);
  const refs = wavPaths.map((_, i) => `[${i}:a]`).join('');
  args.push(
    '-filter_complex', `${refs}concat=n=${wavPaths.length}:v=0:a=1[out]`,
    '-map', '[out]',
    '-ar', '24000',
    '-ac', '1',
    outPath
  );
  execFileSync('ffmpeg', args, { stdio: 'pipe' });
}

function buildSubBassImpactWav(filePath) {
  // Massive cinematic riser (0.9s) -> thunderclap sub-drop + metallic anvil clang (2.4s)
  const sr = 24000;
  const dur = 3.3;
  const n = Math.floor(sr * dur);
  const hitAt = 0.9;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    if (t < hitAt) {
      // Eerie reverse tension riser into impact
      const p = t / hitAt;
      const swell = Math.pow(p, 2.6);
      const rFreq = 58 + 260 * p * p;
      const noise = (Math.random() * 2 - 1) * 0.25;
      v = (Math.sin(2 * Math.PI * rFreq * t) * 0.28 + noise) * swell;
    } else {
      const dt = t - hitAt;
      const subFreq = 32 + 108 * Math.exp(-dt * 6.5);
      const boom = Math.sin(2 * Math.PI * subFreq * dt) * Math.exp(-dt * 1.45) * 0.82;
      const crack = (Math.random() * 2 - 1) * Math.exp(-dt * 24) * 0.42;
      // Metallic gavel / anvil clang overtones
      const clang =
        (Math.sin(2 * Math.PI * 196 * dt) * 0.14 +
          Math.sin(2 * Math.PI * 412 * dt) * 0.08 +
          Math.sin(2 * Math.PI * 739 * dt) * 0.05) *
        Math.exp(-dt * 3.1);
      v = boom + crack + clang;
    }
    buf.writeInt16LE(Math.round(Math.max(-0.98, Math.min(0.98, v)) * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function buildFinalSlamWav(filePath) {
  // Final verdict slam after "ka chun-chun kar HISAAB hoga."
  const sr = 24000;
  const dur = 1.6;
  const n = Math.floor(sr * dur);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 30 + 95 * Math.exp(-t * 9);
    const boom = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 2.2) * 0.78;
    const grit = (Math.random() * 2 - 1) * Math.exp(-t * 32) * 0.3;
    const v = Math.max(-0.98, Math.min(0.98, boom + grit));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

/**
 * Builds the scary triple-layer Aparichit vocal chain for one Phase 2 line:
 *   1. Lead commanding voice (slightly slower, compressed, chest + blade presence)
 *   2. Shadow sub-octave growl (-3 semitones, lowpassed, blended underneath)
 *   3. Ghost courtroom whisper/slap echo (highpassed multi-tap reverb)
 */
function shapeScaryAparichitLine(rawWav, outWav, usedClone) {
  const leadTempo = usedClone ? 'atempo=0.92' : 'asetrate=24000*0.86,aresample=24000,atempo=1.06';
  const filterGraph = [
    `[0:a]aresample=24000,aformat=channel_layouts=mono,silenceremove=stop_periods=-1:stop_duration=0.14:stop_threshold=-42dB,asplit=3[s1][s2][s3]`,
    `[s1]${leadTempo},equalizer=f=145:t=q:w=1.0:g=5,equalizer=f=2800:t=q:w=1.4:g=4.5,acompressor=threshold=-20dB:ratio=5:attack=4:release=90:makeup=5,volume=1.05[lead]`,
    `[s2]asetrate=24000*0.79,aresample=24000,atempo=1.16,lowpass=f=680,equalizer=f=110:t=q:w=1.1:g=6,volume=0.44[shadow]`,
    `[s3]${leadTempo},highpass=f=850,lowpass=f=4800,aecho=0.72:0.82:90|195|310:0.34|0.22|0.12,volume=0.34[ghost]`,
    `[lead][shadow][ghost]amix=inputs=3:duration=longest:normalize=0,alimiter=limit=0.94,loudnorm=I=-13:TP=-0.8:LRA=8[out]`
  ].join(';');

  execFileSync(
    'ffmpeg',
    ['-y', '-i', rawWav, '-filter_complex', filterGraph, '-map', '[out]', '-ar', '24000', '-ac', '1', outWav],
    { stdio: 'pipe' }
  );
}

async function synthLine(line, { useClone, voiceId, rawOut, wavOut, af, scaryStack = false }) {
  let cloned = false;
  if (useClone && voiceId) {
    const res = await callSarvamVoiceClone({ text: line.tts, languageCode: line.lang, voiceId });
    if (res.audio_base64) {
      fs.writeFileSync(rawOut, Buffer.from(res.audio_base64, 'base64'));
      cloned = true;
    } else {
      console.warn(`  [clone fallback on ${line.id}] ${res.tts_error || 'no audio'}`);
    }
  }
  if (!cloned) {
    const speaker = useClone ? 'aditya' : 'priya';
    const res = await callSarvamTTS(line.tts, line.lang, [], { speakerOverride: speaker, useCustomVoice: false });
    if (!res.audio_base64) {
      throw new Error(`TTS failed on ${line.id}: ${res.tts_error || 'no audio'}`);
    }
    fs.writeFileSync(rawOut, Buffer.from(res.audio_base64, 'base64'));
  }
  if (scaryStack) {
    shapeScaryAparichitLine(rawOut, wavOut, cloned);
  } else {
    execFileSync('ffmpeg', ['-y', '-i', rawOut, '-af', af, wavOut], { stdio: 'pipe' });
  }
  return cloned;
}

async function main() {
  if (!isApiKeyConfigured()) {
    console.error('Error: SARVAM_API_KEY is not configured in .env');
    process.exit(1);
  }

  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  const cfg = getConfig();
  const hasClone = Boolean(cfg.customVoiceId);
  let cloneHits = 0;

  const p1Wavs = [];
  const p2Wavs = [];
  const cues = [];

  console.log('[1/4] Rendering Phase 1 (calm, restrained — bulbul:v3 / priya)...');
  let t1 = 0;
  for (const line of PHASE1_LINES) {
    const raw = path.join(TMP_DIR, `${line.id}_raw.wav`);
    const wav = path.join(TMP_DIR, `${line.id}.wav`);
    // Slight warmth + clean compression + trim trailing dead air
    const p1Filter =
      'aresample=24000,aformat=channel_layouts=mono,silenceremove=stop_periods=-1:stop_duration=0.18:stop_threshold=-42dB,equalizer=f=220:t=q:w=1.2:g=2,loudnorm=I=-16:TP=-1.5:LRA=10';
    await synthLine(line, { useClone: false, voiceId: null, rawOut: raw, wavOut: wav, af: p1Filter });
    const d = getDurationSec(wav);
    cues.push({
      id: line.id,
      phase: 'phase1_female',
      start_sec: Number(t1.toFixed(2)),
      end_sec: Number((t1 + d).toFixed(2)),
      text: line.subtitle
    });
    p1Wavs.push(wav);
    t1 += d;
    if (line.gapAfter > 0) {
      const sil = path.join(TMP_DIR, `${line.id}_gap.wav`);
      makeSilenceWav(sil, line.gapAfter);
      p1Wavs.push(sil);
      t1 += line.gapAfter;
    }
    console.log(`  ✓ ${line.id} (${d.toFixed(2)}s)`);
  }

  const p1Master = path.join(MEDIA_DIR, 'part1_female.wav');
  concatWavs(p1Wavs, p1Master);
  const p1Total = getDurationSec(p1Master);

  // Start the 0.9s riser BEFORE Phase 1 ends so the thunderclap lands cleanly right after "kal aana."!
  const riserStartSec = Math.max(0, p1Total - 0.85);
  const hitAtSec = riserStartSec + 0.9;
  const p2StartSec = hitAtSec + 0.18;
  const riserMs = Math.round(riserStartSec * 1000);
  const p2StartMs = Math.round(p2StartSec * 1000);

  console.log(`[2/4] Rendering Phase 2 (triple-layer scary Aparichit — ${hasClone ? `Sarvam Clone ${cfg.customVoiceId}` : 'deep aditya'})...`);

  let t2 = p2StartSec;
  for (const line of PHASE2_LINES) {
    const raw = path.join(TMP_DIR, `${line.id}_raw.wav`);
    const wav = path.join(TMP_DIR, `${line.id}.wav`);
    const usedClone = await synthLine(line, {
      useClone: hasClone,
      voiceId: cfg.customVoiceId,
      rawOut: raw,
      wavOut: wav,
      af: '',
      scaryStack: true
    });
    if (usedClone) cloneHits += 1;
    const d = getDurationSec(wav);
    cues.push({
      id: 'phase2_double_morph',
      beat_id: line.id,
      phase: 'phase2_double_morph',
      start_sec: Number(t2.toFixed(2)),
      end_sec: Number((t2 + d).toFixed(2)),
      text: line.subtitle
    });
    p2Wavs.push(wav);
    t2 += d;
    if (line.gapAfter > 0) {
      const sil = path.join(TMP_DIR, `${line.id}_gap.wav`);
      makeSilenceWav(sil, line.gapAfter);
      p2Wavs.push(sil);
      t2 += line.gapAfter;
    }
    console.log(`  ✓ ${line.id} (${d.toFixed(2)}s, clone=${usedClone}, triple-layer)`);
  }

  const p2Master = path.join(MEDIA_DIR, 'part2_dramatic.wav');
  concatWavs(p2Wavs, p2Master);

  const dropWav = path.join(TMP_DIR, 'sub_drop.wav');
  buildSubBassImpactWav(dropWav);

  const slamWav = path.join(TMP_DIR, 'final_slam.wav');
  buildFinalSlamWav(slamWav);
  const slamMs = Math.max(0, Math.round((t2 - 0.12) * 1000));

  const totalEst = t2 + 1.45;
  const finalMp3 = path.join(MEDIA_DIR, 'intro_narration.mp3');
  const cuesPath = path.join(MEDIA_DIR, 'intro_cues.json');

  console.log(`[3/4] Mixing voices + riser/thunderclap @ ${hitAtSec.toFixed(2)}s + tritone horror drone -> ${finalMp3}`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i', p1Master,
      '-i', dropWav,
      '-i', p2Master,
      '-i', slamWav,
      '-f', 'lavfi', '-t', totalEst.toFixed(2), '-i', 'sine=frequency=36.71:sample_rate=24000',
      '-f', 'lavfi', '-t', totalEst.toFixed(2), '-i', 'sine=frequency=51.91:sample_rate=24000',
      '-filter_complex',
      `[0:a]aresample=24000,afade=t=out:st=${Math.max(0, p1Total - 0.35).toFixed(2)}:d=0.35[v1];` +
      `[1:a]aresample=24000,volume=0.82,adelay=${riserMs}|${riserMs}[hit];` +
      `[2:a]aresample=24000,volume=1.18,adelay=${p2StartMs}|${p2StartMs}[v2];` +
      `[3:a]aresample=24000,volume=0.78,adelay=${slamMs}|${slamMs}[slam];` +
      `[4:a]volume='if(lt(t,${hitAtSec.toFixed(2)}),0.06,0.16)':eval=frame,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, totalEst - 1.3).toFixed(2)}:d=1.3[d1];` +
      `[5:a]volume='if(lt(t,${hitAtSec.toFixed(2)}),0.0,0.095)':eval=frame,afade=t=out:st=${Math.max(0, totalEst - 1.3).toFixed(2)}:d=1.3[d2];` +
      `[v1][hit][v2][slam][d1][d2]amix=inputs=6:duration=longest:normalize=0,alimiter=limit=0.95[out]`,
      '-map', '[out]',
      '-codec:a', 'libmp3lame',
      '-b:a', '192k',
      finalMp3
    ],
    { stdio: 'pipe' }
  );

  const finalDur = getDurationSec(finalMp3);
  const cut = (n) => Number(((p1Total / 4) * n).toFixed(2));
  const manifest = {
    generated_at: new Date().toISOString(),
    script_version: '5.0-scary-triple-layer',
    used_cloned_voice: cloneHits > 0,
    custom_voice_id: cloneHits > 0 ? cfg.customVoiceId : null,
    total_duration_sec: Number(finalDur.toFixed(2)),
    overlap_start_sec: Number(hitAtSec.toFixed(2)),
    video_cuts: [
      { scene: 'crowded_indian_streets', start_sec: 0, end_sec: cut(1) },
      { scene: 'illegal_encroachment_construction', start_sec: cut(1), end_sec: cut(2) },
      { scene: 'broken_flooded_roads_accidents', start_sec: cut(2), end_sec: cut(3) },
      { scene: 'dark_stalled_govt_queues', start_sec: cut(3), end_sec: Number(p1Total.toFixed(2)) }
    ],
    cues: [
      ...cues,
      {
        id: 'fade_to_black_gate',
        phase: 'gate',
        start_sec: Number(finalDur.toFixed(2)),
        duration_sec: Number((finalDur - p2StartSec).toFixed(2))
      }
    ]
  };

  fs.writeFileSync(cuesPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.rmSync(TMP_DIR, { recursive: true, force: true });

  console.log(`\n[4/4] DONE! ${finalMp3} (${manifest.total_duration_sec}s, clone_beats=${cloneHits}/${PHASE2_LINES.length})`);
}

main().catch((err) => {
  console.error('\nFailed:', err.message);
  process.exit(1);
});
