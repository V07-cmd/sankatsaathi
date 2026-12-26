'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { callSarvamTTS, callSarvamVoiceClone, getConfig, isApiKeyConfigured } = require('../lib/sarvam');

const MEDIA_DIR = path.join(__dirname, '..', 'public', 'media');
const TMP_DIR = path.join(MEDIA_DIR, '_beats_v6');

/**
 * v6.0 — Naturalness-first horror narration:
 * - No internal silenceremove (preserves natural human micro-breaths & cadence!)
 * - Phase 1: Pure, warm, natural priya delivery (restrained frustration)
 * - Phase 2: Subtle menacing shadow layer (-2 semitones, NOT muddy monster) +
 *            clean dark hall tail so the voice stays crystal-clear & genuinely chilling.
 */
const PHASE1_LINES = [
  {
    id: 'p1_1',
    lang: 'en-IN',
    tts: 'India. One billion people.',
    subtitle: 'India. One billion people.',
    gapAfter: 0.65
  },
  {
    id: 'p1_2',
    lang: 'en-IN',
    tts: 'Yeah, we grew fast. Big cities. Big promises.',
    subtitle: 'Yeah, we grew fast. Big cities. Big promises.',
    gapAfter: 0.6
  },
  {
    id: 'p1_3',
    lang: 'en-IN',
    tts: 'And outside your gate? Same broken roads. Same silent offices. Same excuses.',
    subtitle: 'And outside your gate? Same broken roads. Same silent offices. Same excuses.',
    gapAfter: 0.72
  },
  {
    id: 'p1_4',
    lang: 'hi-IN',
    tts: 'हर बार बस एक ही जवाब... कल आना।',
    subtitle: 'Har baar bas ek hi jawaab... "kal aana."',
    gapAfter: 0.32
  }
];

const PHASE2_LINES = [
  {
    id: 'p2_1',
    lang: 'hi-IN',
    tts: 'बस... बहुत हो गया।',
    subtitle: 'Bas... bohot ho gaya.',
    gapAfter: 0.65,
    triggersThemeAfter: true
  },
  {
    id: 'p2_2',
    lang: 'hi-IN',
    tts: 'हर टूटी सड़क, हर लटकते तार, हर बंद दफ़्तर की फ़ाइल...',
    subtitle: 'Har tooti sadak, har latakte taar, har band daftar ki file...',
    gapAfter: 0.5
  },
  {
    id: 'p2_3',
    lang: 'hi-IN',
    tts: 'तुम्हें लगा कोई नहीं देख रहा? तुम्हें लगा कोई हिसाब नहीं माँगेगा?',
    subtitle: 'Tumhe laga koi nahi dekh raha? Tumhe laga koi hisaab nahi maangega?',
    gapAfter: 0.52
  },
  {
    id: 'p2_4',
    lang: 'hi-IN',
    tts: 'हर लापरवाही, हर झूठे वादे, हर साइन किए गए घोटाले का...',
    subtitle: 'Har laparwahi, har jhoothe vaade, har sign kiye gaye ghotaale ka...',
    gapAfter: 0.45
  },
  {
    id: 'p2_5',
    lang: 'hi-IN',
    tts: 'चुन-चुन कर हिसाब होगा।',
    subtitle: 'chun-chun kar hisaab hoga.',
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

function buildImpactWav(filePath) {
  // Subtle eerie riser (0.75s) -> tight sub-bass dread drop (2.2s)
  const sr = 24000;
  const dur = 2.95;
  const n = Math.floor(sr * dur);
  const hitAt = 0.75;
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
      const p = t / hitAt;
      const swell = Math.pow(p, 2.8);
      v = (Math.sin(2 * Math.PI * (52 + 190 * p * p) * t) * 0.24 + (Math.random() * 2 - 1) * 0.14) * swell;
    } else {
      const dt = t - hitAt;
      const boom = Math.sin(2 * Math.PI * (34 + 86 * Math.exp(-dt * 7.2)) * dt) * Math.exp(-dt * 1.75) * 0.72;
      const crack = (Math.random() * 2 - 1) * Math.exp(-dt * 28) * 0.28;
      const clang = (Math.sin(2 * Math.PI * 196 * dt) * 0.08 + Math.sin(2 * Math.PI * 392 * dt) * 0.04) * Math.exp(-dt * 3.4);
      v = boom + crack + clang;
    }
    buf.writeInt16LE(Math.round(Math.max(-0.98, Math.min(0.98, v)) * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function buildFinalSlamWav(filePath) {
  const sr = 24000;
  const dur = 1.5;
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
    const boom = Math.sin(2 * Math.PI * (31 + 88 * Math.exp(-t * 9.5)) * t) * Math.exp(-t * 2.3) * 0.68;
    const grit = (Math.random() * 2 - 1) * Math.exp(-t * 32) * 0.2;
    buf.writeInt16LE(Math.round(Math.max(-0.98, Math.min(0.98, boom + grit)) * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

function shapePhase1Line(rawWav, outWav) {
  // Keep natural cadence intact — only trim excessive silence at very start, warm chest subtly
  const af =
    'aresample=24000,aformat=channel_layouts=mono,silenceremove=start_periods=1:start_threshold=-46dB,equalizer=f=210:t=q:w=1.2:g=1.8,loudnorm=I=-16:TP=-1.5:LRA=11';
  execFileSync('ffmpeg', ['-y', '-i', rawWav, '-af', af, '-ar', '24000', '-ac', '1', outWav], { stdio: 'pipe' });
}

function shapePhase2NaturalMenace(rawWav, outWav, usedClone) {
  // Naturalness-first demonic presence:
  // - Lead stays crisp & human (0.97x, gentle compression, warm low-mid, crisp diction)
  // - Subtle shadow double (-2 semitones, lowpassed, 0.24 mix — felt more than heard!)
  // - Clean tight dark room tail (no muddy triple-tap echo)
  const leadTempo = usedClone ? 'atempo=0.97' : 'asetrate=24000*0.91,aresample=24000,atempo=1.06';
  const filterGraph = [
    `[0:a]aresample=24000,aformat=channel_layouts=mono,silenceremove=start_periods=1:start_threshold=-46dB,asplit=3[s1][s2][s3]`,
    `[s1]${leadTempo},equalizer=f=150:t=q:w=1.1:g=3.2,equalizer=f=2900:t=q:w=1.3:g=2.5,acompressor=threshold=-22dB:ratio=3:attack=8:release=120:makeup=3,volume=1.08[lead]`,
    `[s2]asetrate=24000*0.87,aresample=24000,atempo=1.11,lowpass=f=760,equalizer=f=120:t=q:w=1.1:g=4,volume=0.26[shadow]`,
    `[s3]${leadTempo},highpass=f=600,lowpass=f=4200,aecho=0.55:0.65:82:0.22,volume=0.18[hall]`,
    `[lead][shadow][hall]amix=inputs=3:duration=longest:normalize=0,alimiter=limit=0.95,loudnorm=I=-14.5:TP=-1.0:LRA=9[out]`
  ].join(';');

  execFileSync(
    'ffmpeg',
    ['-y', '-i', rawWav, '-filter_complex', filterGraph, '-map', '[out]', '-ar', '24000', '-ac', '1', outWav],
    { stdio: 'pipe' }
  );
}

async function synthLine(line, { useClone, voiceId, rawOut, wavOut, isPhase2 = false }) {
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
  if (isPhase2) {
    shapePhase2NaturalMenace(rawOut, wavOut, cloned);
  } else {
    shapePhase1Line(rawOut, wavOut);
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

  console.log('[1/4] Rendering Phase 1 (natural human priya delivery)...');
  let t1 = 0;
  for (const line of PHASE1_LINES) {
    const raw = path.join(TMP_DIR, `${line.id}_raw.wav`);
    const wav = path.join(TMP_DIR, `${line.id}.wav`);
    await synthLine(line, { useClone: false, voiceId: null, rawOut: raw, wavOut: wav, isPhase2: false });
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

  const riserStartSec = Math.max(0, p1Total - 0.7);
  const hitAtSec = riserStartSec + 0.75;
  const p2StartSec = hitAtSec + 0.16;
  const riserMs = Math.round(riserStartSec * 1000);
  const p2StartMs = Math.round(p2StartSec * 1000);

  console.log(`[2/4] Rendering Phase 2 (extended natural menacing monologue — ${hasClone ? cfg.customVoiceId : 'aditya'})...`);
  let t2 = p2StartSec;
  let themeStartSec = null;
  for (const line of PHASE2_LINES) {
    const raw = path.join(TMP_DIR, `${line.id}_raw.wav`);
    const wav = path.join(TMP_DIR, `${line.id}.wav`);
    const usedClone = await synthLine(line, {
      useClone: hasClone,
      voiceId: cfg.customVoiceId,
      rawOut: raw,
      wavOut: wav,
      isPhase2: true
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
    if (line.triggersThemeAfter) {
      themeStartSec = Number(t2.toFixed(2));
    }
    if (line.gapAfter > 0) {
      const sil = path.join(TMP_DIR, `${line.id}_gap.wav`);
      makeSilenceWav(sil, line.gapAfter);
      p2Wavs.push(sil);
      t2 += line.gapAfter;
    }
    console.log(`  ✓ ${line.id} (${d.toFixed(2)}s, clone=${usedClone})${line.triggersThemeAfter ? ` [THEME @ ${themeStartSec}s]` : ''}`);
  }

  const p2Master = path.join(MEDIA_DIR, 'part2_dramatic.wav');
  concatWavs(p2Wavs, p2Master);

  const dropWav = path.join(TMP_DIR, 'sub_drop.wav');
  buildImpactWav(dropWav);
  const slamWav = path.join(TMP_DIR, 'final_slam.wav');
  buildFinalSlamWav(slamWav);
  const slamMs = Math.max(0, Math.round((t2 - 0.1) * 1000));

  const totalEst = t2 + 1.35;
  const finalMp3 = path.join(MEDIA_DIR, 'intro_narration.mp3');
  const cuesPath = path.join(MEDIA_DIR, 'intro_cues.json');

  console.log(`[3/4] Mixing voices + subtle riser/drop @ ${hitAtSec.toFixed(2)}s -> ${finalMp3}`);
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
      `[0:a]aresample=24000,afade=t=out:st=${Math.max(0, p1Total - 0.3).toFixed(2)}:d=0.3[v1];` +
      `[1:a]aresample=24000,volume=0.68,adelay=${riserMs}|${riserMs}[hit];` +
      `[2:a]aresample=24000,volume=1.12,adelay=${p2StartMs}|${p2StartMs}[v2];` +
      `[3:a]aresample=24000,volume=0.65,adelay=${slamMs}|${slamMs}[slam];` +
      `[4:a]volume='if(lt(t,${hitAtSec.toFixed(2)}),0.04,0.11)':eval=frame,afade=t=in:st=0:d=1.2,afade=t=out:st=${Math.max(0, totalEst - 1.2).toFixed(2)}:d=1.2[d1];` +
      `[5:a]volume='if(lt(t,${hitAtSec.toFixed(2)}),0.0,0.06)':eval=frame,afade=t=out:st=${Math.max(0, totalEst - 1.2).toFixed(2)}:d=1.2[d2];` +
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
    script_version: '7.0-extended-theme-cue',
    used_cloned_voice: cloneHits > 0,
    custom_voice_id: cloneHits > 0 ? cfg.customVoiceId : null,
    total_duration_sec: Number(finalDur.toFixed(2)),
    overlap_start_sec: Number(hitAtSec.toFixed(2)),
    theme_start_sec: themeStartSec !== null ? themeStartSec : Number(p2StartSec.toFixed(2)),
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
