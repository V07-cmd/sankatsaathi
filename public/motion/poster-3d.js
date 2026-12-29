/* ========================================================================= */
/* SankatSaathi Duet Poster Art Engine — Three.js (3D WebGL) + 2D Canvas     */
/* Renders minimalist black-ink kinetic artwork inside the 5 poster cards.   */
/* Pauses automatically when off-screen or under prefers-reduced-motion.     */
/* ========================================================================= */
import * as THREE from '/vendor/three.module.js';

const reducedMotion = () =>
  Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const POSTER_META = [
  { id: 'report',  num: '01', title: 'Report',  caption: 'Voice & photo complaint composer for 23 Indian languages.' },
  { id: 'tracker', num: '02', title: 'Tracker', caption: 'Real SLA countdowns, audit events, and case escalation.' },
  { id: 'feed',    num: '03', title: 'Feed',    caption: 'Local civic discussions with labelled demo resident posts.' },
  { id: 'call',    num: '04', title: 'Call',    caption: 'Live 1-on-1 multilingual voice call powered by Sarvam AI.' },
  { id: 'tools',   num: '05', title: 'Tools',   caption: 'Pipeline diagram, crew routing, drain sensors, and rule replay.' }
];

function sizeCanvas2d(canvas) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(120, Math.floor(rect.width));
  const h = Math.max(160, Math.floor(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// ---------------------------------------------------------------------------
// 2D Artworks (minimalist black-ink geometric motion)
// ---------------------------------------------------------------------------
function drawReport2d(canvas, t, hover) {
  const { ctx, w, h } = sizeCanvas2d(canvas);
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.56;
  const maxR = Math.min(w, h) * 0.36;
  ctx.strokeStyle = 'rgba(250, 245, 236, 0.9)';
  ctx.lineWidth = 1.6;
  const rings = 9;
  for (let i = 0; i < rings; i += 1) {
    const p = ((t * (0.32 + hover * 0.35)) + i / rings) % 1;
    const r = 10 + p * maxR;
    ctx.globalAlpha = (1 - p) * 0.85;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#faf5ec';
  ctx.beginPath();
  ctx.arc(cx, cy, 12 + Math.sin(t * 2.5) * 2.5, 0, Math.PI * 2);
  ctx.fill();
}

function drawTracker2d(canvas, t, hover) {
  const { ctx, w, h } = sizeCanvas2d(canvas);
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.56;
  const baseR = Math.min(w, h) * 0.33;
  ctx.strokeStyle = '#4e0b18';
  ctx.lineCap = 'round';
  const speed = 0.5 + hover * 0.8;
  for (let i = 0; i < 4; i += 1) {
    const r = Math.max(4, baseR - i * 16);
    const start = t * speed * (i % 2 === 0 ? 1 : -0.7) + i * 1.1;
    ctx.lineWidth = i === 0 ? 3.5 : 2;
    ctx.globalAlpha = 0.92 - i * 0.14;
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, start + Math.PI * (0.95 + i * 0.16));
    ctx.stroke();
  }
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 1.4;
  for (let k = 0; k < 24; k += 1) {
    const a = (k / 24) * Math.PI * 2;
    const r0 = baseR + 9;
    const r1 = r0 + (k % 3 === 0 ? 9 : 4);
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawCall2d(canvas, t, hover) {
  const { ctx, w, h } = sizeCanvas2d(canvas);
  ctx.clearRect(0, 0, w, h);
  const cy = h * 0.56;
  const amp = Math.min(w, h) * (0.14 + hover * 0.05);
  ctx.strokeStyle = '#4a0b16';
  const strands = 6;
  for (let s = 0; s < strands; s += 1) {
    ctx.lineWidth = s === 0 ? 2.4 : 1.1;
    ctx.globalAlpha = 0.9 - s * 0.12;
    ctx.beginPath();
    for (let x = 0; x <= w; x += 6) {
      const nx = x / w;
      const env = Math.sin(nx * Math.PI);
      const y = cy + Math.sin(nx * 9.5 - t * (1.8 + s * 0.18) + s * 0.55) * amp * env;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

// Crisp 2D fallback for WebGL-disabled environments
function drawEchoFallback2d(canvas, t) {
  const { ctx, w, h } = sizeCanvas2d(canvas);
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.56;
  const rx = Math.min(w, h) * 0.3;
  const ry = Math.min(w, h) * 0.16;
  ctx.strokeStyle = '#faf5ec';
  ctx.lineWidth = 1.4;
  for (let i = 0; i < 20; i += 1) {
    const a = (i / 20) * Math.PI + t * 0.25;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(a);
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

// ---------------------------------------------------------------------------
// Genuine Three.js 3D WebGL Artworks (Posters 03 & 05)
// ---------------------------------------------------------------------------
function createThreePoster(canvas, kind) {
  try {
    const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 0.75, 0.1, 100);
    camera.position.z = kind === 'echo' ? 7.8 : 6.4;

    const group = new THREE.Group();
    group.position.y = -0.18;
    scene.add(group);

    const inkMat = new THREE.MeshBasicMaterial({ color: 0xfaf5ec, wireframe: true });
    if (kind === 'echo') {
      const geo = new THREE.TorusKnotGeometry(0.95, 0.28, 96, 12, 2, 5);
      const mesh = new THREE.Mesh(geo, inkMat);
      group.add(mesh);
    } else {
      const coreGeo = new THREE.IcosahedronGeometry(0.92, 1);
      const edges = new THREE.EdgesGeometry(coreGeo);
      const lineMat = new THREE.LineBasicMaterial({ color: 0xfaf5ec });
      group.add(new THREE.LineSegments(edges, lineMat));
      const ring1 = new THREE.Mesh(new THREE.TorusGeometry(1.32, 0.022, 8, 64), new THREE.MeshBasicMaterial({ color: 0xfaf5ec }));
      ring1.rotation.x = Math.PI * 0.38;
      group.add(ring1);
      const ring2 = new THREE.Mesh(new THREE.TorusGeometry(1.52, 0.016, 8, 64), new THREE.MeshBasicMaterial({ color: 0xfaf5ec }));
      ring2.rotation.y = Math.PI * 0.35;
      ring2.rotation.x = Math.PI * 0.58;
      group.add(ring2);
    }

    function resize() {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(120, Math.floor(rect.width));
      const h = Math.max(160, Math.floor(rect.height));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }

    resize();
    return {
      is3d: true,
      resize,
      render(t, hover) {
        const mult = 1 + hover * 1.4;
        if (kind === 'echo') {
          group.rotation.y = t * 0.42 * mult;
          group.rotation.x = Math.sin(t * 0.31) * 0.45 + 0.35;
        } else {
          group.rotation.y = -t * 0.38 * mult;
          group.rotation.x = t * 0.22 * mult;
        }
        renderer.render(scene, camera);
      }
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Caption Bar & Interactive Poster Controller
// ---------------------------------------------------------------------------
function initDuetGallery() {
  const gallery = document.getElementById('duetGallerySection');
  if (!gallery) return;

  const posters = Array.from(gallery.querySelectorAll('.duet-poster'));
  const titleEl = document.getElementById('duetCaptionTitle');
  const descEl = document.getElementById('duetCaptionDesc');
  const counterEl = document.getElementById('duetCaptionCounter');
  const prevBtn = document.getElementById('duetCaptionPrev');
  const nextBtn = document.getElementById('duetCaptionNext');

  let activeIdx = 0;
  const hoverState = { report: 0, tracker: 0, feed: 0, call: 0, tools: 0 };

  function setCaption(idx) {
    activeIdx = ((idx % POSTER_META.length) + POSTER_META.length) % POSTER_META.length;
    const m = POSTER_META[activeIdx];
    posters.forEach((p, i) => p.classList.toggle('is-active', i === activeIdx));
    if (titleEl) titleEl.textContent = m.title;
    if (descEl) descEl.textContent = m.caption;
    if (counterEl) counterEl.textContent = `${m.num} / 0${POSTER_META.length}`;
  }

  function openSection(id) {
    const ws = document.getElementById('workspaceShell');
    document.body.classList.add('in-workspace');
    if (ws) ws.classList.remove('is-closed');
    if (typeof window.switchTab === 'function') window.switchTab(id);
    window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  function closeWorkspaceToGallery() {
    const ws = document.getElementById('workspaceShell');
    document.body.classList.remove('in-workspace');
    if (ws) ws.classList.add('is-closed');
    const gal = document.getElementById('duetGallerySection');
    if (gal) gal.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'instant', block: 'start' });
    // Resume poster canvases cleanly now that gallery is visible again
    isVisible = true;
    ensure();
  }

  posters.forEach((btn, idx) => {
    const id = btn.dataset.poster;
    btn.addEventListener('pointerenter', () => { hoverState[id] = 1; setCaption(idx); });
    btn.addEventListener('pointerleave', () => { hoverState[id] = 0; });
    btn.addEventListener('focus', () => setCaption(idx));
    btn.addEventListener('click', () => { setCaption(idx); openSection(id); });
  });

  if (prevBtn) prevBtn.addEventListener('click', () => setCaption(activeIdx - 1));
  if (nextBtn) nextBtn.addEventListener('click', () => setCaption(activeIdx + 1));

  // Build renderers for each poster canvas
  const feed3dCanvas = document.getElementById('posterCanvasFeed');
  const tools3dCanvas = document.getElementById('posterCanvasTools');
  const report2dCanvas = document.getElementById('posterCanvasReport');
  const tracker2dCanvas = document.getElementById('posterCanvasTracker');
  const call2dCanvas = document.getElementById('posterCanvasCall');

  const feed3d = feed3dCanvas ? createThreePoster(feed3dCanvas, 'echo') : null;
  const tools3d = tools3dCanvas ? createThreePoster(tools3dCanvas, 'orbit') : null;

  let isVisible = true;
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      isVisible = entries.some((e) => e.isIntersecting);
      if (isVisible) ensure();
    }, { threshold: 0.05 }).observe(gallery);
  }

  let raf = null;
  function renderFrame(ms) {
    raf = null;
    if (document.body.classList.contains('in-workspace')) return;
    const t = ms * 0.001;
    if (report2dCanvas) drawReport2d(report2dCanvas, t, hoverState.report);
    if (tracker2dCanvas) drawTracker2d(tracker2dCanvas, t, hoverState.tracker);
    if (call2dCanvas) drawCall2d(call2dCanvas, t, hoverState.call);
    if (feed3d) feed3d.render(t, hoverState.feed);
    else if (feed3dCanvas) drawEchoFallback2d(feed3dCanvas, t);
    if (tools3d) tools3d.render(t, hoverState.tools);
    else if (tools3dCanvas) drawEchoFallback2d(tools3dCanvas, t + 1.4);

    if (!reducedMotion() && isVisible && !document.hidden) {
      raf = requestAnimationFrame(renderFrame);
    }
  }

  function ensure() {
    if (raf !== null || reducedMotion() || document.hidden || !isVisible) return;
    raf = requestAnimationFrame(renderFrame);
  }

  window.addEventListener('resize', () => {
    if (feed3d) feed3d.resize();
    if (tools3d) tools3d.resize();
    renderFrame(performance.now());
  }, { passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ensure(); });

  // Staggered GSAP entrance for the 5 rectangles on scroll
  if (!reducedMotion() && typeof window.gsap !== 'undefined' && window.ScrollTrigger) {
    window.gsap.registerPlugin(window.ScrollTrigger);
    window.gsap.fromTo(
      posters,
      { opacity: 0, y: 28 },
      {
        opacity: 1,
        y: 0,
        duration: 0.58,
        stagger: 0.08,
        ease: 'power3.out',
        clearProps: 'transform',
        scrollTrigger: { trigger: gallery, start: 'top 80%', once: true }
      }
    );
  }

  setCaption(0);
  renderFrame(performance.now());
  ensure();

  window.__duetOpenSection = openSection;
  window.__duetCloseWorkspace = closeWorkspaceToGallery;
}

window.openDuetModal = (id) => {
  const el = document.getElementById(id);
  if (el) el.classList.remove('hidden');
};
window.closeDuetModal = (id) => {
  const el = document.getElementById(id);
  if (el) el.classList.add('hidden');
};
window.scrollToGallery = () => {
  if (window.__duetCloseWorkspace) {
    window.__duetCloseWorkspace();
  } else {
    document.body.classList.remove('in-workspace');
    const ws = document.getElementById('workspaceShell');
    if (ws) ws.classList.add('is-closed');
    const el = document.getElementById('duetGallerySection');
    if (el) el.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }
};
window.scrollToWorkspace = (tab) => {
  if (window.__duetOpenSection) {
    window.__duetOpenSection(tab || 'report');
  } else {
    document.body.classList.add('in-workspace');
    const ws = document.getElementById('workspaceShell');
    if (ws) ws.classList.remove('is-closed');
    if (tab && typeof window.switchTab === 'function') window.switchTab(tab);
    window.scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDuetGallery);
} else {
  initDuetGallery();
}
