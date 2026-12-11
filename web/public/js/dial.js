// A rotary dial picker. Items sit on an arc of a large wheel whose centre is
// off-screen to the left. Each step turns the wheel by STEP degrees; scale and
// opacity fall off with distance from the centre slot, and a bordered card
// marks that slot. Ticks and a dotted ring turn with the wheel. Motion is
// drag-driven (pointer), with inertia and a soft snap; wheel and arrow keys
// step one item at a time.
//
//   const dial = createDial(el, { render(item, i) -> Node, onPick(item, i), onFocus(item, i) });
//   dial.setItems([...]); dial.focus();

const STEP = 10; // degrees per item
const VISIBLE = 5; // items drawn each side of the centre
const RAD = Math.PI / 180;
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createDial(root, { render, onPick, onFocus = () => {}, label = 'Items' }) {
  root.classList.add('dial');
  root.tabIndex = 0;
  root.setAttribute('role', 'listbox');
  root.setAttribute('aria-label', label);
  root.innerHTML = '<div class="dial-wheel" aria-hidden="true"><div class="dial-ticks"></div><div class="dial-ring"></div></div><div class="dial-card" aria-hidden="true"></div><div class="dial-items"></div>';
  const wheel = root.querySelector('.dial-wheel');
  const card = root.querySelector('.dial-card');
  const layer = root.querySelector('.dial-items');

  let items = [];
  let nodes = [];
  let pos = 0; // fractional index at the centre slot
  let target = 0;
  let raf = 0;
  let geo = { R: 500, cx: 0, cy: 0, w: 0, h: 0 };
  let lastIdx = -1;

  const clamp = (v) => Math.max(0, Math.min(items.length - 1, v));

  function measure() {
    const w = root.clientWidth;
    const h = root.clientHeight;
    const R = Math.max(340, Math.min(900, h * 0.85));
    const left = Math.min(120, Math.max(84, w * 0.16)); // where the centre item starts
    geo = { R, cx: left - R, cy: h / 2, w, h, left };
    const ring = R * 2;
    wheel.style.width = wheel.style.height = `${ring}px`;
    wheel.style.left = `${geo.cx - R}px`;
    wheel.style.top = `${geo.cy - R}px`;
    card.style.left = `${left - 18}px`;
    card.style.width = `${Math.max(120, w - left - 6)}px`;
    paint();
  }

  function paint() {
    const { R, cx, cy, left } = geo;
    wheel.style.transform = `rotate(${-pos * STEP}deg)`;
    const center = Math.round(pos);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const d = i - pos;
      const ad = Math.abs(d);
      if (ad > VISIBLE + 0.5) { if (n.style.display !== 'none') n.style.display = 'none'; continue; }
      n.style.display = '';
      const a = d * STEP * RAD;
      const x = cx + R * Math.cos(a) - left;
      const y = cy + R * Math.sin(a);
      const s = Math.max(0.55, 1 - ad * 0.11);
      n.style.transform = `translate(${left + x}px, ${y}px) translateY(-50%) rotate(${d * STEP}deg) scale(${s})`;
      n.style.opacity = String(Math.max(0, 1 - ad * 0.24));
      n.classList.toggle('on', i === center);
      n.setAttribute('aria-selected', String(i === center));
    }
    if (center !== lastIdx && items.length) {
      lastIdx = center;
      root.setAttribute('aria-activedescendant', nodes[center]?.id || '');
      card.classList.remove('tick');
      void card.offsetWidth; // restart the pulse
      card.classList.add('tick');
      if (navigator.vibrate && dragging) navigator.vibrate(4);
      onFocus(items[center], center);
    }
  }

  function animate() {
    cancelAnimationFrame(raf);
    if (reduceMotion()) { pos = target; paint(); return; }
    const stepFrame = () => {
      const diff = target - pos;
      if (Math.abs(diff) < 0.002) { pos = target; paint(); return; }
      pos += diff * 0.2;
      paint();
      raf = requestAnimationFrame(stepFrame);
    };
    raf = requestAnimationFrame(stepFrame);
  }

  function go(i) {
    target = clamp(Math.round(i));
    animate();
  }

  // ---- drag with inertia
  let dragging = false;
  let startY = 0;
  let startPos = 0;
  let samples = [];
  let moved = 0;

  root.addEventListener('pointerdown', (e) => {
    if (!items.length || e.button > 0) return;
    dragging = true;
    moved = 0;
    startY = e.clientY;
    startPos = pos;
    samples = [{ t: performance.now(), p: pos }];
    cancelAnimationFrame(raf);
    root.setPointerCapture(e.pointerId);
    root.classList.add('dragging');
  });
  root.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = e.clientY - startY;
    moved = Math.max(moved, Math.abs(dy));
    const per = geo.R * Math.sin(STEP * RAD); // px per item at the centre
    let p = startPos - dy / per;
    // rubber band past the ends
    if (p < 0) p *= 0.3;
    else if (p > items.length - 1) p = items.length - 1 + (p - items.length + 1) * 0.3;
    pos = p;
    const now = performance.now();
    samples.push({ t: now, p });
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
    paint();
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove('dragging');
    try { root.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    if (moved < 6) {
      // a tap: on the centre card picks; elsewhere, turns to that item
      const hit = e.target.closest('.dial-item');
      const i = hit ? Number(hit.dataset.i) : Math.round(pos);
      if (i === Math.round(pos)) { go(i); onPick(items[i], i); } else go(i);
      return;
    }
    const a = samples[0];
    const b = samples[samples.length - 1];
    const v = b.t > a.t ? (b.p - a.p) / (b.t - a.t) : 0; // items per ms
    go(pos + v * 220);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);

  let wheelAcc = 0;
  root.addEventListener('wheel', (e) => {
    if (!items.length) return;
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) >= 40) {
      go(target + Math.sign(wheelAcc));
      wheelAcc = 0;
    }
  }, { passive: false });

  root.addEventListener('keydown', (e) => {
    if (!items.length) return;
    const k = e.key;
    if (k === 'ArrowDown' || k === 'ArrowRight') go(target + 1);
    else if (k === 'ArrowUp' || k === 'ArrowLeft') go(target - 1);
    else if (k === 'PageDown') go(target + 5);
    else if (k === 'PageUp') go(target - 5);
    else if (k === 'Home') go(0);
    else if (k === 'End') go(items.length - 1);
    else if (k === 'Enter' || k === ' ') onPick(items[Math.round(target)], Math.round(target));
    else return;
    e.preventDefault();
  });

  const ro = new ResizeObserver(measure);
  ro.observe(root);

  return {
    setItems(list, keep = true) {
      const prev = keep ? items[Math.round(target)] : null;
      items = list;
      layer.replaceChildren();
      nodes = list.map((item, i) => {
        const n = document.createElement('div');
        n.className = 'dial-item';
        n.id = `dial-${i}-${Math.random().toString(36).slice(2, 7)}`;
        n.setAttribute('role', 'option');
        n.dataset.i = String(i);
        n.append(render(item, i));
        layer.append(n);
        return n;
      });
      const keepIdx = prev ? list.indexOf(prev) : -1;
      pos = target = keepIdx >= 0 ? keepIdx : 0;
      lastIdx = -1;
      root.classList.toggle('empty', !list.length);
      measure();
    },
    go,
    index: () => Math.round(target),
    focus: () => root.focus({ preventScroll: true }),
    destroy() { ro.disconnect(); cancelAnimationFrame(raf); },
  };
}
