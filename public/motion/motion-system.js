/* ========================================================================= */
/* SankatSaathi Reusable Motion Design System (Vanilla JS + GSAP/ScrollTrig) */
/* Components: AnimatedHeading, AnimatedSection, AnimatedCard, MotionButton, */
/* VoiceWaveform (real Web Audio API FFT), RoutingVisualization,             */
/* AnimatedTimeline, HeroBackdrop.                                           */
/* ========================================================================= */
(function () {
  'use strict';

  const reducedMotion = () =>
    Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const isTouchDevice = () =>
    Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  const hasGsap = () => typeof window.gsap !== 'undefined';

  // -------------------------------------------------------------------------
  // 1. AnimatedHeading — word-by-word blur-to-sharp staggered reveal
  // -------------------------------------------------------------------------
  function animateHeading(el) {
    if (!el || el.dataset.smHeadingInit === '1') return;
    el.dataset.smHeadingInit = '1';
    const rawText = (el.dataset.smText || el.textContent || '').trim();
    const accentWord = (el.dataset.smAccent || '').toLowerCase();
    el.setAttribute('aria-label', rawText);
    el.innerHTML = '';

    const words = rawText.split(/\s+/).filter(Boolean);
    const spans = words.map((word) => {
      const sp = document.createElement('span');
      const stripped = word.replace(/[^a-z0-9]/gi, '').toLowerCase();
      sp.className = 'sm-word' + (accentWord && stripped === accentWord ? ' sm-hero-accent-word' : '');
      sp.setAttribute('aria-hidden', 'true');
      sp.textContent = word;
      el.appendChild(sp);
      return sp;
    });

    if (reducedMotion()) return;
    if (hasGsap()) {
      window.gsap.fromTo(
        spans,
        { opacity: 0, y: 14, filter: 'blur(6px)' },
        {
          opacity: 1,
          y: 0,
          filter: 'blur(0px)',
          duration: 0.62,
          stagger: 0.065,
          ease: 'power3.out',
          clearProps: 'filter,transform'
        }
      );
    }
  }

  // -------------------------------------------------------------------------
  // 2. HeroBackdrop — subtle ambient motes + mouse-responsive radial glow
  // -------------------------------------------------------------------------
  function initHeroBackdrop() {
    const stage = document.querySelector('.sm-hero-stage');
    const canvas = document.getElementById('smHeroParticles');
    if (!stage || !canvas) return;

    // Mouse-responsive ambient lighting (desktop only)
    if (!isTouchDevice() && !reducedMotion()) {
      stage.addEventListener('pointermove', (e) => {
        const r = stage.getBoundingClientRect();
        const px = ((e.clientX - r.left) / Math.max(1, r.width)) * 100;
        const py = ((e.clientY - r.top) / Math.max(1, r.height)) * 100;
        stage.style.setProperty('--hero-mx', `${px.toFixed(1)}%`);
        stage.style.setProperty('--hero-my', `${py.toFixed(1)}%`);
      }, { passive: true });
    }

    if (reducedMotion()) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const mobile = window.innerWidth < 640;
    const count = mobile ? 14 : 26;
    let w = 0, h = 0, raf = null;
    const motes = Array.from({ length: count }, (_, i) => ({
      x: Math.random(),
      y: Math.random(),
      vx: (Math.random() - 0.5) * 0.00018,
      vy: -0.00012 - Math.random() * 0.00022,
      r: 0.9 + Math.random() * 1.5,
      a: 0.14 + Math.random() * 0.28,
      cyan: i % 3 !== 0
    }));

    function resize() {
      const r = stage.getBoundingClientRect();
      w = Math.max(1, Math.floor(r.width));
      h = Math.max(1, Math.floor(r.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function frame() {
      raf = null;
      if (document.hidden || document.body.classList.contains('aparichit-3') || stage.offsetParent === null) return;
      ctx.clearRect(0, 0, w, h);
      for (const m of motes) {
        m.x += m.vx;
        m.y += m.vy;
        if (m.y < -0.05) { m.y = 1.05; m.x = Math.random(); }
        if (m.x < -0.05) m.x = 1.05;
        if (m.x > 1.05) m.x = -0.05;
        ctx.fillStyle = m.cyan ? `rgba(103,232,249,${m.a})` : `rgba(147,197,253,${m.a})`;
        ctx.beginPath();
        ctx.arc(m.x * w, m.y * h, m.r, 0, Math.PI * 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    }

    function ensure() {
      if (raf !== null || document.hidden || reducedMotion()) return;
      if (stage.offsetParent !== null && !document.body.classList.contains('aparichit-3')) {
        raf = requestAnimationFrame(frame);
      }
    }

    window.addEventListener('resize', resize, { passive: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) ensure(); });
    new MutationObserver(ensure).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    resize();
    ensure();
  }

  // -------------------------------------------------------------------------
  // 3. RoutingVisualization — 5-node AI civic workflow SVG (REAL state sync)
  // -------------------------------------------------------------------------
  const WORKFLOW_NODES = [
    { id: 'input', label: 'Citizen', sub: 'Input', desc: 'Voice note, typed report, optional EXIF-stripped photo & GPS pin.' },
    { id: 'sarvam', label: 'Sarvam', sub: 'Saaras AI', desc: 'Multilingual speech-to-text across 22 scheduled Indian languages + English.' },
    { id: 'classify', label: 'Issue', sub: 'Classify', desc: 'Safety override check + SLA routing rules identify urgency and category.' },
    { id: 'route', label: 'Dept.', sub: 'Routing', desc: 'Routes to DISCOM, PWD/NHAI, Traffic Police, or Municipality.' },
    { id: 'draft', label: 'Draft', sub: 'Notice', desc: 'Generates English formal notice, regional summary & voice confirmation.' }
  ];

  function buildWorkflowSvg(containerId, { compact = true } = {}) {
    const host = document.getElementById(containerId);
    if (!host) return null;

    const positions = compact ? [48, 126, 204, 282, 360] : [58, 154, 250, 346, 442];
    const vbW = compact ? 408 : 500;
    const cy = 44;

    const linksSvg = positions.slice(0, -1).map((x, idx) =>
      `<path class="sm-flow-line" d="M ${x + 19} ${cy} L ${positions[idx + 1] - 19} ${cy}" />` +
      `<path class="sm-flow-pulse" style="animation-delay:${idx * 0.28}s" d="M ${x + 19} ${cy} L ${positions[idx + 1] - 19} ${cy}" />`
    ).join('');

    const icons = [
      '<path d="M12 1a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M19 10v1a7 7 0 0 1-14 0v-1" fill="none" stroke="currentColor" stroke-width="1.7"/>',
      '<path d="M12 3l2.2 4.8L19 10l-4.8 2.2L12 17l-2.2-4.8L5 10l4.8-2.2z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>',
      '<circle cx="12" cy="12" r="7" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 9v4M12 16h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
      '<path d="M4 20h16M6 20V8l6-4 6 4v12M10 12h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
      '<path d="M7 4h7l5 5v11H7zM14 4v5h5M10 14h6M10 17h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
    ];

    const nodesSvg = WORKFLOW_NODES.map((node, idx) => `
      <g class="sm-node-group" data-wf-idx="${idx}" tabindex="0" role="button" aria-label="${node.label} ${node.sub}: ${node.desc}">
        <circle class="sm-node-ring" cx="${positions[idx]}" cy="${cy}" r="23" fill="rgba(34,211,238,0.16)" />
        <circle class="sm-node-circle" cx="${positions[idx]}" cy="${cy}" r="18" />
        <g transform="translate(${positions[idx] - 9},${cy - 9}) scale(0.75)" style="color:#7dd3fc">${icons[idx]}</g>
        <text class="sm-node-label" x="${positions[idx]}" y="${cy + 33}" text-anchor="middle">${node.label}</text>
        <text x="${positions[idx]}" y="${cy + 44}" text-anchor="middle" fill="#64748b" font-size="8.2" font-family="JetBrains Mono, monospace">${node.sub}</text>
      </g>
    `).join('');

    host.innerHTML = `
      <div class="sm-ai-viz">
        <div class="flex items-center justify-between gap-2 mb-1">
          <span class="font-mono text-[10px] uppercase tracking-[0.14em] text-cyan-300/90 flex items-center gap-1.5">
            <span class="w-1.5 h-1.5 rounded-full bg-cyan-400"></span>
            <span data-wf-title>${compact ? 'AI Civic Routing Pipeline' : 'Live Pipeline Status'}</span>
          </span>
          <span data-wf-badge class="font-mono text-[9.5px] uppercase tracking-wider px-2 py-0.5 rounded-full border border-slate-700 text-slate-400">${compact ? 'Interactive Preview' : 'Idle'}</span>
        </div>
        <svg viewBox="0 0 ${vbW} 98" class="w-full h-auto block" role="img" aria-label="SankatSaathi 5-stage AI civic routing pipeline">
          ${linksSvg}
          ${nodesSvg}
        </svg>
        <p data-wf-caption class="sm-node-caption mt-1 pt-1.5 border-t border-slate-800/80">${WORKFLOW_NODES[0].desc}</p>
      </div>
    `;

    const caption = host.querySelector('[data-wf-caption]');
    const badge = host.querySelector('[data-wf-badge]');
    const groups = Array.from(host.querySelectorAll('.sm-node-group'));

    function setActive(activeIdx, mode = 'idle') {
      groups.forEach((g, idx) => {
        g.classList.remove('is-active', 'is-done');
        if (mode === 'live') {
          if (idx < activeIdx) g.classList.add('is-done');
          else if (idx === activeIdx) g.classList.add('is-active');
        } else {
          if (idx === activeIdx) g.classList.add('is-active');
        }
      });
      const node = WORKFLOW_NODES[Math.max(0, Math.min(WORKFLOW_NODES.length - 1, activeIdx))];
      if (caption && node) caption.textContent = `${node.label} ${node.sub} — ${node.desc}`;
      if (badge) {
        badge.textContent = mode === 'live'
          ? (activeIdx >= WORKFLOW_NODES.length ? 'Completed' : `Stage ${Math.min(5, activeIdx + 1)}/5`)
          : 'Interactive Preview';
      }
    }

    groups.forEach((g, idx) => {
      g.addEventListener('mouseenter', () => { if (host.dataset.smLive !== '1') setActive(idx, 'idle'); });
      g.addEventListener('focus', () => { if (host.dataset.smLive !== '1') setActive(idx, 'idle'); });
      g.addEventListener('click', () => { if (host.dataset.smLive !== '1') setActive(idx, 'idle'); });
    });

    setActive(0, 'idle');
    return { setActive, host };
  }

  let heroWorkflow = null;
  let pipelineWorkflow = null;

  // Map existing 3-step pipelineLoader (`setPipelineStep(1|2|3|4)`) honestly onto 5 nodes
  function setPipelineState(step) {
    if (!pipelineWorkflow) return;
    pipelineWorkflow.host.dataset.smLive = '1';
    if (step <= 1) pipelineWorkflow.setActive(1, 'live');      // Sarvam Saaras STT
    else if (step === 2) pipelineWorkflow.setActive(2, 'live'); // Classify + route
    else if (step === 3) pipelineWorkflow.setActive(4, 'live'); // Drafting notice / TTS
    else pipelineWorkflow.setActive(5, 'live');                 // Actually finished
  }

  // -------------------------------------------------------------------------
  // 4. VoiceWaveform — REAL Web Audio API AnalyserNode microphone visualizer
  // -------------------------------------------------------------------------
  const VoiceWaveform = (() => {
    let audioCtx = null;
    let analyser = null;
    let source = null;
    let raf = null;
    let dataArr = null;
    let lastBars = null;
    let settling = false;

    function getEls() {
      return {
        canvas: document.getElementById('voiceWaveformCanvas'),
        box: document.getElementById('voiceRecorderBox')
      };
    }

    function drawIdle(canvas) {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(120, Math.floor(canvas.clientWidth || 240));
      const h = 36;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const mid = h / 2;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
      ctx.stroke();
    }

    function stop() {
      if (raf) { cancelAnimationFrame(raf); raf = null; }
      const { canvas, box } = getEls();
      if (box) {
        box.classList.remove('is-recording');
        if (lastBars) box.classList.add('is-settling');
      }
      if (source) { try { source.disconnect(); } catch {} source = null; }
      if (analyser) { try { analyser.disconnect(); } catch {} analyser = null; }
      if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }

      // Smoothly settle the last REAL measured bars down to zero (no fake waves!)
      if (canvas && lastBars && !reducedMotion()) {
        settling = true;
        const barsCopy = lastBars.slice();
        const settleLoop = () => {
          let maxVal = 0;
          const ctx = canvas.getContext('2d');
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.max(120, Math.floor(canvas.clientWidth || 240));
          const h = 36;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, w, h);
          const step = w / barsCopy.length;
          for (let i = 0; i < barsCopy.length; i += 1) {
            barsCopy[i] *= 0.82;
            if (barsCopy[i] > maxVal) maxVal = barsCopy[i];
            const barH = Math.max(2, barsCopy[i] * (h - 6));
            ctx.fillStyle = 'rgba(34, 211, 238, 0.65)';
            ctx.fillRect(i * step + 1, (h - barH) / 2, Math.max(2, step - 3), barH);
          }
          if (maxVal > 0.025 && settling) raf = requestAnimationFrame(settleLoop);
          else {
            settling = false;
            lastBars = null;
            if (box) box.classList.remove('is-settling');
            drawIdle(canvas);
          }
        };
        raf = requestAnimationFrame(settleLoop);
      } else {
        lastBars = null;
        if (box) box.classList.remove('is-settling');
        drawIdle(canvas);
      }
    }

    function start(mediaStream) {
      stop();
      settling = false;
      const { canvas, box } = getEls();
      if (box) { box.classList.remove('is-settling'); box.classList.add('is-recording'); }
      if (!canvas || !mediaStream) return;

      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { drawIdle(canvas); return; }
      try {
        audioCtx = new AC();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        source = audioCtx.createMediaStreamSource(mediaStream);
        source.connect(analyser);
        dataArr = new Uint8Array(analyser.frequencyBinCount);
      } catch {
        drawIdle(canvas);
        return;
      }

      const drawLive = () => {
        if (!analyser || !dataArr) return;
        analyser.getByteFrequencyData(dataArr);
        const ctx = canvas.getContext('2d');
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(120, Math.floor(canvas.clientWidth || 240));
        const h = 36;
        if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
          canvas.width = w * dpr;
          canvas.height = h * dpr;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const bars = 24;
        if (!lastBars || lastBars.length !== bars) lastBars = new Array(bars).fill(0);
        const step = w / bars;
        for (let i = 0; i < bars; i += 1) {
          const v = (dataArr[i] || 0) / 255;
          lastBars[i] = v;
          const barH = Math.max(2, v * (h - 4));
          const grad = ctx.createLinearGradient(0, (h - barH) / 2, 0, (h + barH) / 2);
          grad.addColorStop(0, v > 0.45 ? '#fb7185' : '#22d3ee');
          grad.addColorStop(1, v > 0.45 ? '#f43f5e' : '#3b82f6');
          ctx.fillStyle = grad;
          ctx.fillRect(i * step + 1, (h - barH) / 2, Math.max(2, step - 3), barH);
        }
        raf = requestAnimationFrame(drawLive);
      };
      raf = requestAnimationFrame(drawLive);
    }

    function init() {
      const { canvas } = getEls();
      if (canvas) drawIdle(canvas);
    }

    return { init, start, stop };
  })();

  // -------------------------------------------------------------------------
  // 5. AnimatedCard — subtle 3D tilt + radial light sheen on department cards
  // -------------------------------------------------------------------------
  function enhanceDepartmentCards() {
    const cards = document.querySelectorAll('.sm-dept-card');
    if (!cards.length) return;
    const allowTilt = !isTouchDevice() && !reducedMotion();

    cards.forEach((card) => {
      if (card.dataset.smCardInit === '1') return;
      card.dataset.smCardInit = '1';
      if (!allowTilt) return;

      card.addEventListener('pointermove', (e) => {
        const r = card.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        const nx = (x / Math.max(1, r.width)) - 0.5;
        const ny = (y / Math.max(1, r.height)) - 0.5;
        card.style.setProperty('--card-mx', `${x.toFixed(0)}px`);
        card.style.setProperty('--card-my', `${y.toFixed(0)}px`);
        card.style.setProperty('--card-spot-o', '1');
        card.style.transform = `perspective(900px) rotateX(${(-ny * 5.2).toFixed(2)}deg) rotateY(${(nx * 5.2).toFixed(2)}deg) translateY(-2px)`;
      }, { passive: true });

      card.addEventListener('pointerleave', () => {
        card.style.setProperty('--card-spot-o', '0');
        card.style.transform = '';
      }, { passive: true });
    });

    if (!reducedMotion() && hasGsap()) {
      window.gsap.fromTo(
        cards,
        { opacity: 0, y: 12 },
        { opacity: 1, y: 0, duration: 0.45, stagger: 0.07, ease: 'power2.out', clearProps: 'transform' }
      );
    }
  }

  function highlightDepartment(deptId) {
    document.querySelectorAll('.sm-dept-card').forEach((card) => {
      card.classList.toggle('is-selected', Boolean(deptId && card.dataset.deptId === deptId));
    });
  }

  // -------------------------------------------------------------------------
  // 6. AnimatedSection & AnimatedTimeline — selective GSAP ScrollTrigger
  // -------------------------------------------------------------------------
  function initScrollStory() {
    const story = document.getElementById('storySection');
    if (!story || reducedMotion()) return;
    const steps = Array.from(story.querySelectorAll('.sm-story-step'));
    const spine = document.getElementById('smStorySpineFill');

    if (hasGsap() && window.ScrollTrigger) {
      window.gsap.registerPlugin(window.ScrollTrigger);

      document.querySelectorAll('[data-sm-reveal]').forEach((el) => {
        if (el.dataset.smRevealed === '1') return;
        el.dataset.smRevealed = '1';
        window.gsap.fromTo(
          el,
          { opacity: 0, y: 20 },
          {
            opacity: 1,
            y: 0,
            duration: 0.6,
            ease: 'power3.out',
            scrollTrigger: { trigger: el, start: 'top 86%', once: true },
            clearProps: 'transform'
          }
        );
      });

      if (spine) {
        const len = spine.getTotalLength ? spine.getTotalLength() : 420;
        spine.style.strokeDasharray = String(len);
        spine.style.strokeDashoffset = String(len);
        window.gsap.to(spine, {
          strokeDashoffset: 0,
          ease: 'none',
          scrollTrigger: { trigger: story, start: 'top 80%', end: 'bottom 96%', scrub: 0.35 }
        });
      }

      steps.forEach((step, idx) => {
        window.gsap.fromTo(
          step,
          { opacity: 0.28, x: -10 },
          {
            opacity: 1,
            x: 0,
            duration: 0.45,
            ease: 'power2.out',
            scrollTrigger: {
              trigger: step,
              start: 'top 82%',
              once: true,
              onEnter: () => step.classList.add('is-lit')
            },
            delay: idx * 0.04,
            clearProps: 'transform'
          }
        );
      });
    } else if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (en.isIntersecting) {
            en.target.classList.add('is-lit');
            io.unobserve(en.target);
          }
        });
      }, { threshold: 0.25 });
      steps.forEach((s) => io.observe(s));
    }
  }

  // -------------------------------------------------------------------------
  // 7. Real SLA countdown helper & tracker entrance polish
  // -------------------------------------------------------------------------
  function formatSlaCountdown(ticket, normStatus) {
    if (normStatus === 'verified_fixed') return 'Closed — verified fixed';
    if (normStatus === 'escalated') return 'SLA breached — escalated';
    if (!ticket.due_at) return `${ticket.routed_authority?.sla_hours || 72}h SLA`;
    const diffMs = new Date(ticket.due_at).getTime() - Date.now();
    if (!Number.isFinite(diffMs)) return `${ticket.routed_authority?.sla_hours || 72}h SLA`;
    const absMins = Math.floor(Math.abs(diffMs) / 60000);
    const hrs = Math.floor(absMins / 60);
    const mins = absMins % 60;
    return diffMs <= 0 ? `Overdue by ${hrs}h ${mins}m` : `${hrs}h ${mins}m remaining`;
  }

  function animateTrackerCards() {
    if (reducedMotion() || !hasGsap()) return;
    const cards = document.querySelectorAll('#trackerList > article');
    if (!cards.length) return;
    window.gsap.fromTo(
      cards,
      { opacity: 0, y: 12 },
      { opacity: 1, y: 0, duration: 0.36, stagger: 0.05, ease: 'power2.out', clearProps: 'transform' }
    );
  }

  let slaTickTimer = null;
  function startSlaTicker() {
    if (slaTickTimer) return;
    slaTickTimer = setInterval(() => {
      document.querySelectorAll('[data-sla-due]').forEach((el) => {
        const due = el.dataset.slaDue;
        const status = el.dataset.slaStatus || '';
        el.textContent = formatSlaCountdown({ due_at: due }, status);
      });
    }, 30000);
  }

  function revealTranscriptField(el) {
    if (!el || reducedMotion()) return;
    el.classList.remove('sm-transcript-reveal');
    void el.offsetWidth;
    el.classList.add('sm-transcript-reveal');
  }

  // -------------------------------------------------------------------------
  // 8. Sideways Horizontal Section Transitions (GSAP directional slide + dots)
  // -------------------------------------------------------------------------
  const SECTION_META = [
    { id: 'report', num: '01', label: 'Report Issue' },
    { id: 'tracker', num: '02', label: 'Tracker' },
    { id: 'feed', num: '03', label: 'Civic Feed' },
    { id: 'call', num: '04', label: 'Voice Call' }
  ];

  function updateChapterIndicators(tabId) {
    const idx = Math.max(0, SECTION_META.findIndex((s) => s.id === tabId));
    const meta = SECTION_META[idx];
    document.querySelectorAll('[data-chapter-dot]').forEach((dot) => {
      const active = dot.dataset.chapterDot === tabId;
      dot.classList.toggle('is-active', active);
      dot.setAttribute('aria-current', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-chapter-label]').forEach((el) => {
      el.textContent = `${meta.num} / 04 · ${meta.label}`;
    });
    document.querySelectorAll('[data-chapter-prev]').forEach((btn) => {
      btn.disabled = idx === 0;
    });
    document.querySelectorAll('[data-chapter-next]').forEach((btn) => {
      btn.disabled = idx === SECTION_META.length - 1;
    });
  }

  function animateSectionSlide(panelEl, direction) {
    if (!panelEl || reducedMotion()) return;
    const dx = direction >= 0 ? 52 : -52;
    if (hasGsap()) {
      window.gsap.killTweensOf(panelEl);
      window.gsap.fromTo(
        panelEl,
        { opacity: 0, x: dx },
        {
          opacity: 1,
          x: 0,
          duration: 0.42,
          ease: 'power3.out',
          clearProps: 'transform,opacity',
          onComplete: () => {
            if (window.ScrollTrigger && panelEl.id === 'panelReport') {
              window.ScrollTrigger.refresh();
            }
          }
        }
      );
    }
  }

  function initSidewaysControls() {
    const stepBy = (delta) => {
      if (typeof window.switchTab !== 'function') return;
      const cur = typeof window.currentTab === 'string'
        ? window.currentTab
        : (SECTION_META.find((s) => !document.getElementById('panel' + s.id.charAt(0).toUpperCase() + s.id.slice(1))?.classList.contains('hidden'))?.id || 'report');
      const curIdx = Math.max(0, SECTION_META.findIndex((s) => s.id === cur));
      const nextIdx = Math.max(0, Math.min(SECTION_META.length - 1, curIdx + delta));
      if (nextIdx !== curIdx) window.switchTab(SECTION_META[nextIdx].id);
    };

    document.querySelectorAll('[data-chapter-prev]').forEach((btn) =>
      btn.addEventListener('click', () => stepBy(-1))
    );
    document.querySelectorAll('[data-chapter-next]').forEach((btn) =>
      btn.addEventListener('click', () => stepBy(1))
    );
    document.querySelectorAll('[data-chapter-dot]').forEach((dot) =>
      dot.addEventListener('click', () => {
        if (typeof window.switchTab === 'function') window.switchTab(dot.dataset.chapterDot);
      })
    );

    // Keyboard: Alt+Left / Alt+Right (never hijacks text input cursors!)
    window.addEventListener('keydown', (e) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const tag = (e.target && e.target.tagName) || '';
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); stepBy(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); stepBy(-1); }
    });

    // Touch horizontal swipe between sections on mobile
    let sx = 0, sy = 0, tracking = false;
    window.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const el = e.target;
      if (el && el.closest && el.closest('input, textarea, select, [role="dialog"], #devConsoleDrawer, #caseScreenModal, #ghostCameraModal, #scanModal')) {
        tracking = false;
        return;
      }
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });
    window.addEventListener('touchend', (e) => {
      if (!tracking || !e.changedTouches.length) return;
      tracking = false;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      if (Math.abs(dx) > 78 && Math.abs(dy) < 48) {
        stepBy(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    updateChapterIndicators('report');
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------
  function init() {
    document.querySelectorAll('[data-sm-heading]').forEach(animateHeading);
    initHeroBackdrop();
    heroWorkflow = buildWorkflowSvg('heroAiWorkflowHost', { compact: true });
    pipelineWorkflow = buildWorkflowSvg('pipelineAiWorkflowHost', { compact: false });
    VoiceWaveform.init();
    enhanceDepartmentCards();
    initScrollStory();
    initSidewaysControls();
    startSlaTicker();
  }

  window.SankatMotion = {
    init,
    animateHeading,
    enhanceDepartmentCards,
    highlightDepartment,
    setPipelineState,
    VoiceWaveform,
    revealTranscriptField,
    animateTrackerCards,
    animateSectionSlide,
    updateChapterIndicators,
    SECTION_META,
    formatSlaCountdown
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
