// Time-rail lens picker. Items lie flat on a vertical timeline; the one at the
// focus line is magnified, and the rest shrink, fade and soften with distance,
// packing closer together like a lens compressing the edges. A rail on the
// left carries a node per item and labels where the day changes. The focus is
// framed by a HUD reticle (corner brackets, a scan sweep and an index readout).
// Drag (with inertia and snap), scroll, or use the keys to move.
//
//   const lens = createLens(el, { render(item, i) -> Node, marker(item, i) -> string,
//                                 onPick(item, i), onFocus(item, i), label });
//   lens.setItems([...]); lens.go(i); lens.index(); lens.focus();

const SPACING = 74; // px between neighbours at the focus line
const REACH = 3.4; // how quickly the spacing compresses (tanh scale)
const VISIBLE = 5;
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createLens(root, { render, marker = () => '', onPick, onFocus = () => {}, label = 'Items' }) {
  root.classList.add('lens');
  root.tabIndex = 0;
  root.setAttribute('role', 'listbox');
  root.setAttribute('aria-label', label);
  root.innerHTML = `
    <div class="lens-rail" aria-hidden="true"><i class="lens-line"></i></div>
    <div class="lens-reticle" aria-hidden="true"><b></b><b></b><b></b><b></b><span class="lens-scan"></span><span class="lens-idx"></span></div>
    <div class="lens-items"></div>`;
  const rail = root.querySelector('.lens-rail');
  const reticle = root.querySelector('.lens-reticle');
  const idx = root.querySelector('.lens-idx');
  const layer = root.querySelector('.lens-items');

  let items = [];
  let nodes = []; // { el, dot, tag }
  let pos = 0;
  let target = 0;
  let raf = 0;
  let h = 0;
  let lastIdx = -1;
  let dragging = false;

  const clamp = (v) => Math.max(0, Math.min(items.length - 1, v));
  const yOf = (d) => SPACING * REACH * Math.tanh(d / REACH);

  function paint() {
    const cy = h / 2;
    const center = Math.round(pos);
    for (let i = 0; i < nodes.length; i++) {
      const { el, dot, tag } = nodes[i];
      const d = i - pos;
      const ad = Math.abs(d);
      if (ad > VISIBLE) {
        if (el.style.display !== 'none') { el.style.display = 'none'; dot.style.display = 'none'; if (tag) tag.style.display = 'none'; }
        continue;
      }
      el.style.display = dot.style.display = '';
      if (tag) tag.style.display = '';
      const y = cy + yOf(d);
      const focus = Math.exp(-(d * d) / 1.6); // 1 at the focus line
      const s = 0.66 + 0.34 * focus;
      el.style.transform = `translate3d(${10 + ad * 5}px, ${y}px, 0) translateY(-50%) scale(${s})`;
      el.style.opacity = String(Math.max(0, Math.min(1, (VISIBLE - ad) / 2)) * (0.25 + 0.75 * Math.exp(-(d * d) / 5)));
      el.style.filter = ad > 1.2 ? `blur(${Math.min(2.4, (ad - 1.2) * 0.7).toFixed(2)}px)` : '';
      el.classList.toggle('on', i === center);
      el.setAttribute('aria-selected', String(i === center));
      dot.style.transform = `translate3d(0, ${y}px, 0) translateY(-50%) scale(${0.55 + 0.9 * focus})`;
      dot.classList.toggle('on', i === center);
      if (tag) { tag.style.transform = `translate3d(0, ${y}px, 0) translateY(-50%)`; tag.style.opacity = String(Math.max(0, 1 - ad * 0.3)); }
    }
    if (center !== lastIdx && items.length) {
      lastIdx = center;
      root.setAttribute('aria-activedescendant', nodes[center]?.el.id || '');
      idx.textContent = `${String(center + 1).padStart(2, '0')}/${String(items.length).padStart(2, '0')}`;
      reticle.classList.remove('sweep');
      void reticle.offsetWidth; // restart the scan animation
      reticle.classList.add('sweep');
      if (navigator.vibrate && dragging) navigator.vibrate(3);
      onFocus(items[center], center);
    }
  }

  function animate() {
    cancelAnimationFrame(raf);
    if (reduceMotion()) { pos = target; paint(); return; }
    const frame = () => {
      const diff = target - pos;
      if (Math.abs(diff) < 0.002) { pos = target; paint(); return; }
      pos += diff * 0.18;
      paint();
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
  }

  function go(i) {
    if (!items.length) return;
    target = clamp(Math.round(i));
    animate();
  }

  // ---- drag with inertia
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
    let p = startPos - dy / SPACING;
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
    try { root.releasePointerCapture(e.pointerId); } catch { /* released */ }
    if (moved < 6) {
      const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('.lens-item');
      const i = hit && layer.contains(hit) ? Number(hit.dataset.i) : Math.round(pos);
      if (i === Math.round(pos)) { go(i); onPick(items[i], i); } else go(i);
      return;
    }
    const a = samples[0];
    const b = samples[samples.length - 1];
    const v = b.t > a.t ? (b.p - a.p) / (b.t - a.t) : 0;
    go(pos + v * 240);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);

  let wheelAcc = 0;
  root.addEventListener('wheel', (e) => {
    if (!items.length) return;
    e.preventDefault();
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) >= 40) { go(target + Math.sign(wheelAcc)); wheelAcc = 0; }
  }, { passive: false });

  root.addEventListener('keydown', (e) => {
    if (!items.length) return;
    const k = e.key;
    if (k === 'ArrowDown') go(target + 1);
    else if (k === 'ArrowUp') go(target - 1);
    else if (k === 'PageDown') go(target + 5);
    else if (k === 'PageUp') go(target - 5);
    else if (k === 'Home') go(0);
    else if (k === 'End') go(items.length - 1);
    else if (k === 'Enter' || k === ' ') onPick(items[Math.round(target)], Math.round(target));
    else return;
    e.preventDefault();
  });

  const measure = () => { h = root.clientHeight; paint(); };
  const ro = new ResizeObserver(measure);
  ro.observe(root);

  return {
    setItems(list, keep = true) {
      const prev = keep ? items[Math.round(target)] : null;
      items = list;
      layer.replaceChildren();
      rail.querySelectorAll('.lens-dot, .lens-tag').forEach((n) => n.remove());
      let lastMark = '';
      nodes = list.map((item, i) => {
        const el = document.createElement('div');
        el.className = 'lens-item';
        el.id = `lens-${i}-${Math.random().toString(36).slice(2, 7)}`;
        el.setAttribute('role', 'option');
        el.dataset.i = String(i);
        el.append(render(item, i));
        layer.append(el);
        const dot = document.createElement('i');
        dot.className = 'lens-dot';
        rail.append(dot);
        const m = marker(item, i);
        let tag = null;
        if (m && m !== lastMark) {
          tag = document.createElement('span');
          tag.className = 'lens-tag';
          tag.textContent = m;
          rail.append(tag);
          lastMark = m;
        }
        return { el, dot, tag };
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
