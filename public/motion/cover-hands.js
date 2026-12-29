/* ========================================================================= */
/* SankatSaathi Cover Motion Graphic — Chiaroscuro Reaching Hands + Grain    */
/* Brighter hand (top-right): heavy, grounded, nearly static sanctuary glow. */
/* Darker hand (bottom-left): desperate human reach with subtle tremor.      */
/* Analog 35mm film grain + sparse warm dust motes drifting toward light.    */
/* Automatically pauses off-screen, in workspace, or under reduced motion.   */
/* ========================================================================= */
(() => {
  const cover = document.getElementById('duetCover');
  const stage = document.getElementById('coverHandsStage');
  if (!cover || !stage) return;

  const divineEl = stage.querySelector('.cover-hand-divine');
  const humanEl = stage.querySelector('.cover-hand-human');
  const bloomEl = stage.querySelector('.cover-hands-bloom');
  const grainCanvas = document.getElementById('coverFilmGrain');
  const dustCanvas = document.getElementById('coverHandsParticles');

  const prefersReduced = () =>
    Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  // -------------------------------------------------------------------------
  // 1. Pre-bake crisp 35mm film grain tiles (fast, authentic, ~18 fps swap)
  // -------------------------------------------------------------------------
  const grainTiles = [];
  const TILE_SIZE = 192;
  if (grainCanvas && grainCanvas.getContext) {
    for (let k = 0; k < 5; k += 1) {
      const off = document.createElement('canvas');
      off.width = TILE_SIZE;
      off.height = TILE_SIZE;
      const octx = off.getContext('2d');
      const img = octx.createImageData(TILE_SIZE, TILE_SIZE);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const v = Math.random() * 255;
        // Subtle warm analog tint (ivory highlight bias)
        d[i] = Math.min(255, v * 1.04);
        d[i + 1] = Math.min(255, v * 0.98);
        d[i + 2] = Math.min(255, v * 0.92);
        d[i + 3] = Math.random() < 0.72 ? 52 : 95;
      }
      octx.putImageData(img, 0, 0);
      grainTiles.push(off);
    }
  }

  let grainW = 0;
  let grainH = 0;
  let grainPatternCache = [];

  function resizeCanvases() {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(240, Math.floor(rect.width));
    const h = Math.max(240, Math.floor(rect.height));

    if (grainCanvas) {
      // Keep grain canvas at crisp half-resolution for chunky authentic 35mm feel + speed
      grainW = Math.max(240, Math.floor(w * 0.65));
      grainH = Math.max(240, Math.floor(h * 0.65));
      if (grainCanvas.width !== grainW || grainCanvas.height !== grainH) {
        grainCanvas.width = grainW;
        grainCanvas.height = grainH;
        const gctx = grainCanvas.getContext('2d');
        grainPatternCache = grainTiles.map((tile) => gctx.createPattern(tile, 'repeat'));
      }
    }

    if (dustCanvas) {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      if (dustCanvas.width !== Math.floor(w * dpr) || dustCanvas.height !== Math.floor(h * dpr)) {
        dustCanvas.width = Math.floor(w * dpr);
        dustCanvas.height = Math.floor(h * dpr);
        const dctx = dustCanvas.getContext('2d');
        dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Sparse warm ivory dust motes drifting from the human hand toward light
  // -------------------------------------------------------------------------
  const MOTES = Array.from({ length: 24 }, (_, i) => ({
    x: 0.08 + Math.random() * 0.84,
    y: 0.1 + Math.random() * 0.82,
    r: 0.8 + Math.random() * 1.9,
    vx: 0.004 + Math.random() * 0.011, // gentle diagonal pull toward upper-right light
    vy: -(0.005 + Math.random() * 0.012),
    a: 0.16 + Math.random() * 0.36,
    phase: i * 1.37
  }));

  function drawDust(t, dt) {
    if (!dustCanvas) return;
    const dctx = dustCanvas.getContext('2d');
    const rect = stage.getBoundingClientRect();
    const w = Math.max(240, rect.width);
    const h = Math.max(240, rect.height);
    dctx.clearRect(0, 0, w, h);

    for (const m of MOTES) {
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (m.x > 1.04 || m.y < -0.04) {
        m.x = Math.random() * 0.72;
        m.y = 0.45 + Math.random() * 0.58;
      }
      const shimmer = 0.55 + 0.45 * Math.sin(t * 1.4 + m.phase);
      const px = m.x * w;
      const py = m.y * h;
      const alpha = m.a * shimmer;
      // Brighter near the upper-right sanctuary beam
      const beamBoost = Math.max(0.35, Math.min(1.4, (m.x + (1 - m.y)) * 0.75));
      dctx.fillStyle = `rgba(255, 246, 224, ${Math.min(0.65, alpha * beamBoost).toFixed(3)})`;
      dctx.beginPath();
      dctx.arc(px, py, m.r, 0, Math.PI * 2);
      dctx.fill();
    }
  }

  let lastGrainTick = 0;
  function drawGrain(now) {
    if (!grainCanvas || grainPatternCache.length === 0) return;
    if (now - lastGrainTick < 54) return; // ~18.5 fps authentic film cadence
    lastGrainTick = now;

    const gctx = grainCanvas.getContext('2d');
    const idx = Math.floor(Math.random() * grainPatternCache.length);
    const pat = grainPatternCache[idx];
    if (!pat) return;
    const ox = Math.floor(Math.random() * TILE_SIZE);
    const oy = Math.floor(Math.random() * TILE_SIZE);
    gctx.clearRect(0, 0, grainW, grainH);
    gctx.save();
    gctx.translate(-ox, -oy);
    gctx.fillStyle = pat;
    gctx.fillRect(ox, oy, grainW + TILE_SIZE, grainH + TILE_SIZE);
    gctx.restore();
  }

  // -------------------------------------------------------------------------
  // 3. Organic reaching curve for the human hand (desperate, hesitant, alive)
  // -------------------------------------------------------------------------
  function reachEnvelope(phase) {
    // 0.00 -> 0.42: urgent upward reach toward the radiant hand
    // 0.42 -> 0.68: agonizing peak hold (almost touching, trembles)
    // 0.68 -> 0.90: slow reluctant recoil / exhaustion
    // 0.90 -> 1.00: short breath before reaching again
    if (phase < 0.42) {
      const u = phase / 0.42;
      // Ease-out cubic with slight urgent push
      return 1 - Math.pow(1 - u, 2.7);
    }
    if (phase < 0.68) {
      const u = (phase - 0.42) / 0.26;
      // Faint straining surge then tiny tremor crest
      return 1 + Math.sin(u * Math.PI) * 0.08;
    }
    if (phase < 0.9) {
      const u = (phase - 0.68) / 0.22;
      const e = u * u * (3 - 2 * u);
      return 1 - e * 0.88;
    }
    const u = (phase - 0.9) / 0.1;
    return 0.12 - Math.sin(u * Math.PI * 0.5) * 0.12;
  }

  // Subtle pointer pull (never overtakes typography, pulls the reaching hand slightly closer)
  let ptrX = 0;
  let ptrY = 0;
  let smoothPtrX = 0;
  let smoothPtrY = 0;
  window.addEventListener('pointermove', (e) => {
    if (window.innerWidth < 768) return;
    ptrX = (e.clientX / window.innerWidth - 0.5) * 2;
    ptrY = (e.clientY / window.innerHeight - 0.5) * 2;
  }, { passive: true });

  // Visibility & lifecycle gating
  let isVisible = true;
  let rafId = null;
  let startTime = performance.now();
  let lastFrame = startTime;

  const observer = typeof IntersectionObserver !== 'undefined'
    ? new IntersectionObserver((entries) => {
        isVisible = entries.some((entry) => entry.isIntersecting);
        if (isVisible) ensureLoop();
      }, { threshold: 0.05 })
    : null;
  if (observer) observer.observe(cover);

  window.addEventListener('resize', resizeCanvases, { passive: true });
  resizeCanvases();

  function renderFrame(now) {
    rafId = null;
    if (!isVisible || document.body.classList.contains('in-workspace')) return;

    const reduced = prefersReduced();
    const dt = Math.min(0.05, Math.max(0.001, (now - lastFrame) / 1000));
    lastFrame = now;
    const t = (now - startTime) / 1000;

    // Smooth pointer inertia
    smoothPtrX += (ptrX - smoothPtrX) * 0.035;
    smoothPtrY += (ptrY - smoothPtrY) * 0.035;

    if (reduced) {
      if (divineEl) divineEl.style.transform = 'translate3d(0,0,0)';
      if (humanEl) humanEl.style.transform = 'translate3d(0,0,0)';
      drawGrain(now);
      return;
    }

    // --- Brighter hand (top-right): HEAVY, GROUNDED, NEARLY STATIC ---
    // Barely noticeable 9.5s breath (<1.8px drift), radiating calm weight.
    const divineBreath = Math.sin(t * 0.66);
    const dTx = -divineBreath * 1.1;
    const dTy = divineBreath * 1.6;
    const dScale = 1 + (divineBreath * 0.5 + 0.5) * 0.009;
    if (divineEl) {
      divineEl.style.transform = `translate3d(${dTx.toFixed(2)}px, ${dTy.toFixed(2)}px, 0) scale(${dScale.toFixed(4)})`;
    }
    if (bloomEl) {
      const bloomOp = 0.72 + Math.sin(t * 0.66 + 0.25) * 0.14;
      bloomEl.style.opacity = bloomOp.toFixed(3);
    }

    // --- Darker human hand (bottom-left): DESPERATE, STRAINING, TREMBLING ---
    // 7.2s organic reach-hold-falter cycle pulling along the diagonal toward top-right.
    const cycle = (t / 7.2) % 1;
    const reach = reachEnvelope(cycle);

    // Vulnerable tremor grows stronger as the fingers near peak reach (cannot quite touch)
    const strain = Math.max(0, Math.min(1, (reach - 0.52) / 0.48));
    const tremorX = strain * (Math.sin(t * 21.3) * 0.9 + Math.sin(t * 34.7) * 0.45);
    const tremorY = strain * (Math.cos(t * 24.9) * 0.9 + Math.sin(t * 31.1) * 0.45);
    const tremorRot = strain * Math.sin(t * 17.6) * 0.36;

    // Gentle diagonal reach toward the radiant hand + slight pointer tug
    const hTx = reach * 26 + tremorX + smoothPtrX * 6.5;
    const hTy = -reach * 24 + tremorY + smoothPtrY * 5.0;
    const hRot = -reach * 2.3 + tremorRot;
    const hScale = 1 + reach * 0.042;
    if (humanEl) {
      humanEl.style.transform = `translate3d(${hTx.toFixed(2)}px, ${hTy.toFixed(2)}px, 0) rotate(${hRot.toFixed(2)}deg) scale(${hScale.toFixed(4)})`;
    }

    drawDust(t, dt);
    drawGrain(now);

    rafId = requestAnimationFrame(renderFrame);
  }

  function ensureLoop() {
    if (!rafId && isVisible && !document.body.classList.contains('in-workspace')) {
      lastFrame = performance.now();
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  // Expose resume hook if user returns to cover from workspace
  window.resumeCoverHands = () => {
    isVisible = true;
    resizeCanvases();
    ensureLoop();
  };

  // Paint first static grain frame right away so zero pop-in
  drawGrain(performance.now());
  ensureLoop();
})();
