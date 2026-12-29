'use strict';

// Verification suite for:
// 1. All 23 Sarvam-supported languages present & wired in welcome language gate + whole-site i18n
// 2. Native UI + 6-step AI Bot Guide packs in all 11 Bulbul v3 voice languages
// 3. Motion-graphics AI bot DOM + inline JS syntax validity
// 4. POST /api/translate-ui endpoint (validation, fallback without API key, XSS guard, static asset serve)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const PORT = 3302;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ss_i18n_test_'));

async function waitForServer(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Server did not start in time');
}

(async () => {
  // 1. Validate public/i18n/translations.js structure
  const i18nSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'i18n', 'translations.js'), 'utf8');
  const ctx = { window: {} };
  vm.runInNewContext(i18nSrc, ctx, { filename: 'translations.js' });
  const packs = ctx.window.SANKAT_I18N;
  assert.ok(packs && typeof packs === 'object', 'SANKAT_I18N must be defined');

  const expectedLangs = ['en-IN', 'hi-IN', 'bn-IN', 'ta-IN', 'te-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'gu-IN', 'pa-IN', 'od-IN'];
  for (const code of expectedLangs) {
    assert.ok(packs[code]?.ui?.hero_title, `Missing ui.hero_title for ${code}`);
    assert.ok(packs[code]?.ui?.gate_title, `Missing ui.gate_title for ${code}`);
    assert.strictEqual(packs[code]?.botSteps?.length, 6, `Expected 6 botSteps for ${code}`);
    for (const step of packs[code].botSteps) {
      assert.ok(step.tag && step.title && step.text, `Incomplete bot step in ${code}`);
    }
  }

  // 2. Validate routing_rules.json 23 languages match public/index.html & inline script syntax
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'routing_rules.json'), 'utf8'));
  assert.strictEqual(rules.supported_languages.length, 23, 'Expected 23 Sarvam-supported languages');

  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  for (const lang of rules.supported_languages) {
    assert.ok(html.includes(`code: '${lang.code}'`), `ALL_LANGUAGES missing ${lang.code}`);
  }
  assert.ok(html.includes('<script src="/i18n/translations.js"></script>'), 'index.html must load /i18n/translations.js');
  assert.ok(html.includes('id="aiGuideSpotlight"'), 'Missing #aiGuideSpotlight');
  assert.ok(html.includes('id="aiGuideBot"'), 'Missing #aiGuideBot');
  assert.ok(html.includes('id="aiGuideCaptionDock"'), 'Missing #aiGuideCaptionDock');
  assert.ok(html.includes('id="aiGuideCaptionText"'), 'Missing #aiGuideCaptionText');
  assert.ok(html.includes('function startAiBotTour'), 'Missing startAiBotTour');
  assert.ok(html.includes('function applySiteTranslation'), 'Missing applySiteTranslation');
  assert.ok(html.includes('if (!localStorage.getItem(LANG_CHOSEN_KEY))'), 'Missing first-visit language selector gate');

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let validatedBlocks = 0;
  while ((m = scriptRe.exec(html))) {
    if (!/\bsrc=/.test(m[1])) {
      validatedBlocks += 1;
      new vm.Script(m[2], { filename: `inline-${validatedBlocks}.js` });
    }
  }
  assert.ok(validatedBlocks >= 2, 'Expected inline scripts to validate');

  // 3. Test live Express server endpoints (/i18n/translations.js & POST /api/translate-ui)
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      STORE_PATH: path.join(TMP_DIR, 'store.json'),
      OUTBOX_PATH: path.join(TMP_DIR, 'outbox.json'),
      FINGERPRINTS_PATH: path.join(TMP_DIR, 'fp.json'),
      PRIVATE_PHOTO_DIR: path.join(TMP_DIR, 'photos'),
      SARVAM_API_KEY: '',
      ESCALATION_JOB_INTERVAL_MS: '300000'
    },
    stdio: 'pipe'
  });

  try {
    await waitForServer();

    const staticJs = await fetch(`${BASE}/i18n/translations.js`);
    assert.strictEqual(staticJs.status, 200);

    const enRes = await fetch(`${BASE}/api/translate-ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language_code: 'en-IN', strings: { hero_title: 'Test Title' } })
    });
    assert.strictEqual(enRes.status, 200);
    const enJson = await enRes.json();
    assert.strictEqual(enJson.translations.hero_title, 'Test Title');

    const fbRes = await fetch(`${BASE}/api/translate-ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language_code: 'as-IN', strings: { hero_title: 'Say what broke in your language.' } })
    });
    assert.strictEqual(fbRes.status, 200);
    const fbJson = await fbRes.json();
    assert.strictEqual(fbJson.ok, true);
    assert.strictEqual(fbJson.fallback, true);
    assert.strictEqual(fbJson.language_code, 'as-IN');

    const badRes = await fetch(`${BASE}/api/translate-ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language_code: 'hi-IN', strings: 'not-an-object' })
    });
    assert.strictEqual(badRes.status, 400);

    const xssRes = await fetch(`${BASE}/api/translate-ui`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ language_code: 'hi-IN', strings: { a: '<script>alert(1)</script>' } })
    });
    assert.strictEqual(xssRes.status, 400, 'Security shield must reject XSS in /api/translate-ui');

    console.log('ALL LANGUAGE GATE, WHOLE-SITE I18N & AI BOT GUIDE CHECKS PASSED!');
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('LANGUAGE & BOT TOUR TEST FAILED:', err);
  process.exit(1);
});
