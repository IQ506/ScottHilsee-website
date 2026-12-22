// The editor's interface. All PDF work is done by engine.js in a worker.
const $ = id => document.getElementById(id), body = document.body, desk = $('desk');
const WASM_SIZE = 9800525;
const touch = matchMedia('(pointer:coarse)').matches;

let S = { name: '', files: [], pages: [], ocr: {}, sample: false };   // files: {id, sizes}; pages: {k, f, n, rot, edits}
let undo = [], redo = [], sel = null, tool = 'edit', zoom = 1, fitZ = 1, seq = 1, saved = null;
const info = {}, els = new Map();                                     // text found per source page; page elements
const keyOf = p => p.f + ':' + p.n, clone = o => structuredClone(o);

/* ------------------------------------------------------------ engine worker */
let call;
async function startEngine(progress) {
  const get = async (url, size, from, to) => {
    const r = await fetch(url); if (!r.ok) throw new Error('Could not load ' + url);
    if (!r.body) return new Uint8Array(await r.arrayBuffer());
    const rd = r.body.getReader(), parts = []; let n = 0;
    for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); n += value.length; progress(from + (to - from) * Math.min(1, n / size), n); }
    const out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out;
  };
  const wasm = await get('mupdf-wasm.wasm', WASM_SIZE, 0, 0.92), fonts = {};
  await Promise.all(['Regular', 'Bold', 'Italic', 'BoldItalic'].map(async (s, i) => { try { fonts['carlito' + i] = await get(`fonts/EditorSans-${s}.ttf`, 40000, 0.93, 0.97); } catch { } }));
  try {
    const w = await new Promise((ok, no) => {
      const w = new Worker(new URL('engine.js', document.baseURI), { type: 'module' }), t = setTimeout(() => no(new Error('slow')), 15000);
      w.onmessage = e => { if (e.data.up) { clearTimeout(t); ok(w); } }; w.onerror = e => { clearTimeout(t); no(new Error('worker')); };
    });
    const wait = new Map(); let k = 1;
    w.onmessage = e => { const { k, r, err } = e.data, p = wait.get(k); if (!p) return; wait.delete(k); err ? p[1](new Error(err)) : p[0](r); };
    call = (f, a, move = []) => new Promise((ok, no) => { wait.set(k, [ok, no]); w.postMessage({ k: k++, f, a }, move); });
  } catch {                                                          // no module workers here: run it on the page
    const { api } = await import('./engine.js'); call = async (f, a) => { await new Promise(r => setTimeout(r)); return api[f](a || {}); };
  }
  await call('init', { wasm, fonts });
  progress(1);
}

/* ------------------------------------------------------------------ storage */
const store = {
  db: null,
  open() { return this.db ||= new Promise((ok, no) => { const r = indexedDB.open('pdf-text-editor', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); },
  async run(mode, fn) { const db = await this.open(); return new Promise((ok, no) => { const t = db.transaction('kv', mode), q = fn(t.objectStore('kv')); t.oncomplete = () => ok(q?.result); t.onerror = t.onabort = () => no(t.error); }); },
  get(k) { return this.run('readonly', s => s.get(k)); }, set(k, v) { return this.run('readwrite', s => s.put(v, k)); }, clear() { return this.run('readwrite', s => s.clear()); }
};
let keepT;
function keep() { clearTimeout(keepT); if (S.sample && !undo.length) return; keepT = setTimeout(() => store.set('doc', { name: S.name, n: S.files.length, pages: S.pages, ocr: S.ocr, sample: S.sample }).catch(() => { }), 500); }
addEventListener('pagehide', () => { try { store.set('doc', { name: S.name, n: S.files.length, pages: S.pages, ocr: S.ocr, sample: S.sample }); } catch { } });

/* ---------------------------------------------------------- opening documents */
async function toPdf(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (head.includes('%PDF-')) return bytes;
  // a photo: redraw it upright and hand it over as a page
  let bmp; try { bmp = await createImageBitmap(new Blob([bytes], { type: file.type })); } catch { throw new Error('That file isn’t a PDF or a picture this app can read.'); }
  const k = Math.min(1, 3400 / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas'); c.width = bmp.width * k; c.height = bmp.height * k;
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(bmp, 0, 0, c.width, c.height);
  const jpg = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  return call('imageToPdf', { bytes: new Uint8Array(await jpg.arrayBuffer()) });
}
async function openBytes(bytes, ask = true) {
  let password, r = await call('open', { bytes });
  while (r.needsPassword) {
    if (!ask) return null;
    $('pwp').textContent = r.wrong ? 'That password didn’t work. Try again.' : 'Enter its password to open it. The password stays in this tab.';
    $('pwi').value = ''; $('pw').returnValue = ''; $('pw').showModal(); await new Promise(ok => $('pw').addEventListener('close', ok, { once: true }));
    if ($('pw').returnValue !== 'yes') return null;
    password = $('pwi').value; $('pwi').value = ''; r = await call('open', { bytes, password });
  }
  r.form = await call('fields', { id: r.id }).catch(() => null) || { pages: [], values: {}, count: 0 };
  return r;
}
async function openFile(file) {
  finish(); status('Opening ' + file.name); await null;
  try {
    const bytes = await toPdf(file), r = await openBytes(bytes); if (!r) { refresh(); return; }
    for (const f of S.files) call('close', { id: f.id });
    for (const k in info) delete info[k];
    S = { name: file.name.replace(/\.[^.]+$/, ''), files: [r], ocr: {}, sample: false, pages: r.pages.map((_, n) => ({ k: 'p' + seq++, f: 0, n, rot: 0, edits: [] })) };
    undo = []; redo = []; saved = S.pages; zoom = 1; build(); desk.scrollTop = 0; setTool('edit'); aboutForm(r.form);
    try { await store.clear(); await store.set('file:0', bytes); } catch { } keep();
  } catch (e) { say(/isn’t a PDF/.test(e.message) ? e.message : 'That file couldn’t be opened. It may be damaged.'); refresh(); }
}
async function addFile(file) {
  try {
    const bytes = await toPdf(file), r = await openBytes(bytes); if (!r) return;
    const f = S.files.length; S.files.push(r); store.set('file:' + f, bytes).catch(() => { });
    commit([...S.pages, ...r.pages.map((_, n) => ({ k: 'p' + seq++, f, n, rot: 0, edits: [] }))]); say(`Added ${r.pages.length} page${r.pages.length > 1 ? 's' : ''} at the end.`);
  } catch (e) { say(e.message); }
}
async function restore() {
  const d = await store.get('doc').catch(() => null); if (!d?.pages?.length) return false;
  const files = []; for (let i = 0; i < d.n; i++) { const b = await store.get('file:' + i); if (!b) return false; const r = await openBytes(b, true); if (!r) return false; files.push(r); }
  S = { name: d.name, files, pages: d.pages, ocr: d.ocr || {}, sample: d.sample }; saved = null;
  seq = 1 + Math.max(0, ...d.pages.flatMap(p => [+p.k.slice(1) || 0, ...p.edits.map(e => +String(e.id).replace(/\D/g, '') || 0)]));
  build(); return true;
}
async function openSample() {
  const bytes = await call('sample'), r = await call('open', { bytes: bytes.slice() });
  S = { name: 'Sample quote', files: [r], ocr: {}, sample: true, pages: r.pages.map((_, n) => ({ k: 'p' + seq++, f: 0, n, rot: 0, edits: [] })) }; saved = S.pages; build();
  store.clear().then(() => store.set('file:0', bytes)).catch(() => { });
}

/* ------------------------------------------------------------------- history */
function commit(pages) { undo.push(S.pages); if (undo.length > 200) undo.shift(); redo = []; S.pages = pages; refresh(); keep(); }
const patch = (k, fn) => S.pages.map(p => p.k === k ? { ...p, edits: fn(p.edits) } : p);
function step(from, to) { finish(); if (!from.length) return; to.push(S.pages); S.pages = from.pop(); refresh(); keep(); if (!$('sorter').hidden) drawSorter(); }

/* ------------------------------------------------------------- pages on desk */
const sizeOf = p => S.files[p.f].pages[p.n];
const turned = p => { const { w, h } = sizeOf(p); return p.rot % 180 ? [h, w] : [w, h]; };
const Z = () => fitZ * zoom;
const seen = new IntersectionObserver(es => es.forEach(e => { const el = els.get(e.target.dataset.k); if (!el) return; el.vis = e.isIntersecting; if (el.vis) { found(page(el.k)); paint(el.k); } else if (el.cv.width > 1) { el.cv.width = el.cv.height = 1; el.sig = null; } }), { root: desk, rootMargin: '900px 0px' });
const page = k => S.pages.find(p => p.k === k);

function build() { $('boot').hidden = true; $('zoom').hidden = false; for (const e of els.values()) { seen.unobserve(e.el); e.el.remove(); } els.clear(); sel = null; refresh(); }
function refresh() {
  if (!S.files.length) return;
  const live = new Set(S.pages.map(p => p.k));
  for (const [k, e] of els) if (!live.has(k)) { seen.unobserve(e.el); e.el.remove(); els.delete(k); }
  fitZ = Math.min(1.45, (desk.clientWidth - (touch ? 16 : 48)) / Math.max(...S.pages.map(p => turned(p)[0])));
  let prev = null;
  for (const p of S.pages) {
    let e = els.get(p.k);
    if (!e) {
      const el = document.createElement('div'); el.className = 'pg'; el.dataset.k = p.k;
      el.innerHTML = '<div class="turn"><canvas></canvas><div class="ov"></div></div>';
      e = { k: p.k, el, turn: el.firstChild, cv: el.querySelector('canvas'), ov: el.querySelector('.ov'), rects: {} }; e.cv.width = e.cv.height = 1; els.set(p.k, e); hook(e); seen.observe(el);
    }
    if (prev ? prev.nextSibling !== e.el : $('pages').firstChild !== e.el) $('pages').insertBefore(e.el, prev ? prev.nextSibling : $('pages').firstChild);
    prev = e.el; size(p, e); if (e.vis) { boxes(p); paint(p.k); }
  }
  $('name').textContent = S.name; status();
  $('undo').disabled = !undo.length; $('redo').disabled = !redo.length; $('save').disabled = false; $('zfit').textContent = Math.round(Z() / (96 / 72) * 100) + '%';
  hint();
}
function size(p, e) {
  const z = Z(), { w, h } = sizeOf(p), [tw, th] = turned(p);
  e.el.style.width = tw * z + 'px'; e.el.style.height = th * z + 'px';
  e.turn.style.cssText = `width:${w * z}px;height:${h * z}px;transform:translate(-50%,-50%) rotate(${p.rot}deg)`;
}
function status(t) {
  if (t) { $('status').textContent = t; return; }
  const n = S.pages.length, c = new Set(S.pages.flatMap(p => p.edits.map(E => (E.kind === 'field' ? p.f : p.k) + E.id))).size;
  $('status').textContent = (S.sample ? 'Sample file, ' : '') + `${n} page${n === 1 ? '' : 's'}` + (c ? `, ${c} edit${c === 1 ? '' : 's'}` : '') + (S.pages !== saved && (c || undo.length) ? ', not saved' : '');
}
let toastT; function say(t) { $('toast').textContent = t; $('toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => $('toast').hidden = true, 5200); }

async function found(p) {                                            // look for editable text, once per source page
  if (!p) return; const k = keyOf(p); if (info[k]) { boxes(p); return info[k].wait ? info[k].wait : info[k]; }
  const wait = call('extract', { id: S.files[p.f].id, n: p.n }).catch(() => ({ units: [], scan: false })); info[k] = { units: [], wait };
  info[k] = await wait; S.pages.filter(q => keyOf(q) === k).forEach(boxes); hint(); return info[k];
}
const cross = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
function units(p) {
  const own = info[keyOf(p)]?.units || [], ocr = S.ocr[keyOf(p)]?.units || [];
  return own.length ? [...own, ...ocr.filter(u => !own.some(o => cross(o.rect, u.rect) > 0.25 * (u.rect[2] - u.rect[0]) * (u.rect[3] - u.rect[1])))] : ocr;
}

async function paint(k) {
  const e = els.get(k); if (!e || !e.vis) return; e.want = true; if (e.busy) return; e.busy = true;
  while (e.want && e.vis) {
    e.want = false; const p = page(k); if (!p) break;
    const { w, h } = sizeOf(p), dpr = Math.min(devicePixelRatio || 1, 3), cap = Math.sqrt((touch ? 6e6 : 16e6) / (w * h)), scale = Math.min(Z() * dpr, cap), edits = p.edits;
    if (e.sig?.[0] === edits && Math.abs(e.sig[1] - scale) < 0.01) continue;
    try {
      const r = await call('render', { id: S.files[p.f].id, n: p.n, edits, scale }); if (!els.has(k)) return;
      if (e.vis) { e.cv.width = r.w; e.cv.height = r.h; e.cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.data), r.w, r.h), 0, 0); e.sig = [edits, scale]; }
      e.rects = Object.fromEntries(r.info.map(x => [x.id, x])); boxes(page(k)); if (sel?.k === k) advise();
    } catch (err) { console.error(err); say('This page couldn’t be drawn.'); break; }
  }
  e.busy = false;
}

function place(el, r, dir, w, h) {
  const [c, s] = dir, x = r[0] * c - r[1] * s, y = r[0] * s + r[1] * c;
  el.style.left = x / w * 100 + '%'; el.style.top = y / h * 100 + '%'; el.style.width = (r[2] - r[0]) / w * 100 + '%'; el.style.height = (r[3] - r[1]) / h * 100 + '%';
  if (Math.abs(s) > 1e-4) el.style.transform = `rotate(${Math.atan2(s, c)}rad)`; else el.style.transform = '';
}
const objRect = E => E.kind === 'field' ? E.w.rect : E.kind === 'redact' ? E.rect : E.kind === 'mark' ? E.rects.reduce((a, r) => [Math.min(a[0], r[0]), Math.min(a[1], r[1]), Math.max(a[2], r[2]), Math.max(a[3], r[3])]) : E.strokes.flat().reduce((a, q) => [Math.min(a[0], q[0] - 3), Math.min(a[1], q[1] - 3), Math.max(a[2], q[0] + 3), Math.max(a[3], q[1] + 3)], [1e9, 1e9, -1e9, -1e9]);
function targets(p) {                                                // everything that can be picked up on a page
  const e = els.get(p.k), by = new Map(p.edits.map(E => [E.id, E])), out = [];
  for (const u of units(p)) if (!by.has(u.id)) out.push({ id: u.id, rect: u.rect, dir: u.dir, text: u.text });
  for (const w of widgets(p)) out.push({ id: 'w' + w.id, rect: w.rect, dir: [1, 0], text: w.type === 'radiobutton' ? near(p, w, 'right') || w.label : caption(p, w), field: w, obj: true });
  for (const E of p.edits) if (E.kind === 'field') continue; else if (E.kind === 'text') { if (!E.del) out.push({ id: E.id, rect: e?.rects[E.id]?.rect || E.unit.rect, dir: E.unit.dir, text: E.text, ed: true }); } else out.push({ id: E.id, rect: objRect(E), dir: [1, 0], text: { mark: 'Highlight', ink: 'Drawing', redact: 'Redaction' }[E.kind], ed: true, obj: true });
  return out;
}
function boxes(p) {
  const e = p && els.get(p.k); if (!e) return; const { w, h } = sizeOf(p), inf = info[keyOf(p)];
  e.hot = targets(p); const nodes = [];
  for (const t of e.hot) {
    if (sel?.k === p.k && sel.id === t.id) continue;
    const b = document.createElement('button'); b.className = t.field ? 'f' + (t.field.ro ? ' ro' : '') : 'u' + (t.ed ? ' ed' : ''); b.dataset.id = t.id; b.setAttribute('aria-label', (t.field ? 'Field: ' : t.obj ? '' : 'Edit text: ') + t.text.slice(0, 80));
    if (t.field?.on) b.setAttribute('aria-pressed', valueOf(p, t.field) === t.field.on); b.tabIndex = tool === 'edit' ? 0 : -1; place(b, t.rect, t.dir, w, h); nodes.push(b);
  }
  if (hits.length && hits[at]?.k === p.k && !$('p-find').hidden) { const m = hits[at], d = document.createElement('div'); d.className = 'hit'; place(d, m.rect, m.dir, w, h); nodes.push(d); }
  let box = e.ov.querySelector('.sel');
  if (sel?.k === p.k) {
    const E = sel.E, t = E.kind === 'text' ? { rect: e.rects[E.id]?.rect || E.unit.rect, dir: E.unit.dir } : { rect: objRect(E), dir: [1, 0] };
    if (!box) { box = document.createElement('div'); box.className = 'sel'; box.append(document.createElement('i')); grip(box, p.k); }
    const r = [...t.rect]; if (E.kind === 'text' && !E.text) { r[2] = r[0] + 40; r[1] = E.v - E.lead * 0.75; r[3] = E.v + E.lead * 0.25; } place(box, [r[0] - 2, r[1] - 2, r[2] + 2, r[3] + 2], t.dir, w, h); box.classList.toggle('still', E.kind === 'field'); box.firstChild.hidden = E.kind !== 'text' || E.align === 'center' || E.align === 'right'; nodes.push(box);
  }
  const svg = e.ov.querySelector('svg'); if (svg) nodes.push(svg);
  e.ov.replaceChildren(...nodes);
  // offer recognition on pages that are pictures
  const need = inf && !inf.wait && inf.scan && !S.ocr[keyOf(p)]; let ask = e.el.querySelector('.ask');
  if (need && !ask) { ask = document.createElement('div'); ask.className = 'ask'; ask.innerHTML = '<p>This page is a picture, so its text can’t be edited yet.</p><button class="hot">Recognize text</button>'; ask.querySelector('button').onclick = () => recognize([page(e.k)]); e.el.append(ask); }
  else if (!need && ask) ask.remove();
}

/* --------------------------------------------------------- pointer on a page */
function toPage(ev, k) {
  const p = page(k), r = els.get(k).el.getBoundingClientRect(), { w, h } = sizeOf(p), z = Z(), dx = (ev.clientX - r.left - r.width / 2) / z, dy = (ev.clientY - r.top - r.height / 2) / z, a = -p.rot * Math.PI / 180;
  return [dx * Math.cos(a) - dy * Math.sin(a) + w / 2, dx * Math.sin(a) + dy * Math.cos(a) + h / 2];
}
const inFrame = (x, y, [c, s]) => [x * c + y * s, -x * s + y * c];
function hook(e) {
  e.ov.addEventListener('click', ev => {
    const p = page(e.k); if (!p) return;
    if (tool === 'edit') {
      if (ev.target.closest('.sel')) { if (sel?.E.kind === 'text') $('ta').focus(); else if (sel?.E.kind === 'field') $('fbox').firstChild?.focus(); return; }
      const direct = ev.target.closest('button'); let id = direct?.dataset.id;
      if (!direct && ev.detail) {                                    // near misses count, for fingers
        const [x, y] = toPage(ev, e.k), slop = (touch ? 12 : 4) / Z(); let best = slop;
        for (const t of e.hot || []) { const [u, v] = inFrame(x, y, t.dir), d = Math.hypot(Math.max(t.rect[0] - u, 0, u - t.rect[2]), Math.max(t.rect[1] - v, 0, v - t.rect[3])); if (d < best) { best = d; id = t.id; } }
      }
      const w = id && e.hot.find(t => t.id === id)?.field; w ? pick(e.k, w) : id ? select(e.k, id) : finish();
    } else if (tool === 'add') { const [x, y] = toPage(ev, e.k); addText(p, x, y); }
  });
  e.ov.addEventListener('pointerdown', ev => {
    if (!['draw', 'mark', 'redact'].includes(tool) || !ev.isPrimary || ev.button) return; ev.preventDefault(); e.ov.setPointerCapture(ev.pointerId);
    const p = page(e.k), { w, h } = sizeOf(p), NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'); svg.setAttribute('viewBox', `0 0 ${w} ${h}`); e.ov.append(svg);
    const on = c => { const q = toPage(c, e.k); return [Math.max(0, Math.min(w, q[0])), Math.max(0, Math.min(h, q[1]))].map(v => +v.toFixed(2)); }, pts = [on(ev)], T = tool, col = pen[T];
    const show = () => {
      if (T === 'draw') svg.innerHTML = `<polyline fill="none" stroke="${hex(col)}" stroke-width="${pen.w}" stroke-linecap="round" stroke-linejoin="round" points="${pts.map(q => q.join()).join(' ')}"/>`;
      else { const rs = T === 'mark' ? spans(p, pts[0], pts[pts.length - 1]) : [boxOf(pts[0], pts[pts.length - 1])]; svg.innerHTML = rs.map(r => `<rect x="${r[0]}" y="${r[1]}" width="${r[2] - r[0]}" height="${r[3] - r[1]}" fill="${hex(col)}" opacity="${T === 'mark' ? 0.5 : 0.8}" stroke="${T === 'redact' ? '#b5831a' : 'none'}"/>`).join(''); }
    };
    const move = m => { for (const c of m.getCoalescedEvents?.().length ? m.getCoalescedEvents() : [m]) { const q = on(c), l = pts[pts.length - 1]; if (T !== 'draw' || Math.hypot(q[0] - l[0], q[1] - l[1]) > 0.8) pts.push(q); } show(); };
    const end = () => {
      e.ov.removeEventListener('pointermove', move); e.ov.removeEventListener('pointerup', end); e.ov.removeEventListener('pointercancel', end); e.ov.removeEventListener('lostpointercapture', end); svg.remove(); const a = pts[0], b = pts[pts.length - 1]; let E = null;
      if (T === 'draw') E = { kind: 'ink', strokes: [pts], col, w: pen.w };
      else if (T === 'mark') { const rects = Math.hypot(a[0] - b[0], a[1] - b[1]) > 2 ? spans(p, a, b) : []; if (rects.length) E = { kind: 'mark', rects, col }; }
      else { const r = boxOf(a, b); if (r[2] - r[0] > 2 && r[3] - r[1] > 2) E = { kind: 'redact', rect: r, col }; }
      if (E) commit(patch(e.k, es => [...es, { id: 'n' + seq++, ...E }]));
    };
    e.ov.addEventListener('pointermove', move); e.ov.addEventListener('pointerup', end); e.ov.addEventListener('pointercancel', end); e.ov.addEventListener('lostpointercapture', end); show();
  });
}
const boxOf = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map(v => +v.toFixed(2));
function spans(p, a, b) {                                            // a drag across text selects along its lines
  const lines = []; for (const u of units(p)) if (Math.abs(u.dir[1]) < 0.05 && !p.edits.some(E => E.id === u.id)) for (const l of u.lines) lines.push({ l, u, y: l.v + l.u * u.dir[1] });
  for (const E of p.edits) if (E.kind === 'text' && !E.del) { const r = els.get(p.k).rects[E.id]?.rect; if (r) lines.push({ l: { u: r[0], u1: r[2], v: r[3] - 0.26 * E.unit.sz }, box: r, y: r[3] }); }
  if (a[1] > b[1] + 4) [a, b] = [b, a];
  const top = Math.min(a[1], b[1]), bot = Math.max(a[1], b[1]), x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
  const hit = lines.map(q => ({ ...q, r: q.box || [q.l.u, q.y - 0.8 * q.u.sz, q.l.u1, q.y + 0.24 * q.u.sz] })).filter(q => q.r[1] < bot && q.r[3] > top && q.r[0] < x1 && q.r[2] > x0).sort((m, n) => m.r[1] - n.r[1]);
  if (!hit.length) return x1 - x0 > 2 && bot - top > 2 ? [boxOf(a, b)] : [];
  const one = hit[hit.length - 1].r[1] - hit[0].r[1] < 4;
  return hit.map((q, i) => { let l = q.r[0], r = q.r[2]; if (one || i === 0) l = Math.max(l, one ? x0 : a[0]); if (one || i === hit.length - 1) r = Math.min(r, one ? x1 : b[0]); return [l, q.r[1], r, q.r[3]].map(v => +v.toFixed(2)); }).filter(r => r[2] - r[0] > 1);
}
function grip(box, k) {                                              // drag the selected text to move it; drag the handle to change its width
  box.addEventListener('pointerdown', ev => {
    if (!sel || ev.button || sel.E.kind === 'field') return; const wide = ev.target.tagName === 'I', from = toPage(ev, k), E0 = clone(sel.E); let on = false; box.setPointerCapture(ev.pointerId);
    const move = m => {
      const q = toPage(m, k), dx = q[0] - from[0], dy = q[1] - from[1]; if (!on && Math.hypot(dx, dy) * Z() < 5) return; on = true;
      const E = sel.E; if (E.kind !== 'text') { const s = v => v.map((n, i) => +(n + (i % 2 ? dy : dx)).toFixed(2)); if (E.kind === 'redact') return; live(E.kind === 'mark' ? { rects: E0.rects.map(s) } : { strokes: E0.strokes.map(st => st.map(s)) }); return; }
      const [du, dv] = inFrame(dx, dy, E.unit.dir);
      if (wide) live({ box: { u: E0.box.u, w: Math.max(E.unit.sz * 2, (els.get(k).rects[E.id]?.rect?.[2] ?? E0.box.u + E0.box.w, from0 + du - E0.box.u)) } });
      else live({ box: { u: +(E0.box.u + du).toFixed(2), w: E0.box.w }, v: +(E0.v + dv).toFixed(2) });
    };
    const r0 = els.get(k).rects[sel.id]?.rect || sel.E.unit?.rect, from0 = r0 ? r0[2] : 0;
    const end = () => { box.removeEventListener('pointermove', move); box.removeEventListener('pointerup', end); box.removeEventListener('pointercancel', end); };
    box.addEventListener('pointermove', move); box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
  });
}

/* ------------------------------------------------------------- editing text */
const freshEdit = u => ({ id: u.id, kind: 'text', unit: u, text: u.text, st: [...u.st], o: u.st.map((_, i) => i), styles: [...u.styles], box: { ...u.box }, v: u.lines[0].v, align: u.align, lead: u.lead, fit: false, cur: 0 });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function dirty(E) {
  if (E.kind !== 'text') return true; const u = E.unit; if (u.src === 'new') return !!E.text.trim();
  return E.del || E.text !== u.text || E.align !== u.align || E.fit || !same(E.box, u.box) || Math.abs(E.v - u.lines[0].v) > 0.01 || E.lead !== u.lead || E.st.some((s, i) => !same(E.styles[s], u.styles[u.st[i]]));
}
function select(k, id) {
  finish(); const p = page(k), had = p.edits.find(E => E.id === id), u = !had && units(p).find(u => u.id === id); if (!had && !u) return;
  sel = { k, id, E: had || freshEdit(u), base: S.pages }; openPanel(); boxes(p); reveal(k);
}
function openPanel() {
  const E = sel.E;
  if (E.kind === 'text') { panel('p-text'); $('ttl').textContent = E.unit.src === 'new' ? 'New text' : E.unit.src === 'ocr' ? 'Recognized text' : 'Edit text'; $('ta').value = E.text; grow(); sel.a = sel.b = E.text.length; $('fit').checked = E.fit; $('fit').parentNode.hidden = E.unit.src === 'new'; fonts(); showStyle(); advise(); $('ta').focus({ preventScroll: true }); if (E.unit.src === 'new' || !touch) $('ta').setSelectionRange(E.text.length, E.text.length); }
  else { panel('p-obj'); $('ottl').textContent = { mark: 'Highlight', ink: 'Drawing', redact: 'Redaction' }[E.kind]; }
}
function reveal(k, rect) {
  const e = els.get(k), p = page(k), t = rect ? { rect: rect.rect, dir: rect.dir } : e.hot?.find(t => t.id === sel?.id) || { rect: sel?.E.unit?.rect || objRect(sel.E), dir: sel?.E.unit?.dir || [1, 0] };
  requestAnimationFrame(() => { const { h, w } = sizeOf(p), z = Z(), c = [(t.rect[0] + t.rect[2]) / 2, (t.rect[1] + t.rect[3]) / 2], x = c[0] * t.dir[0] - c[1] * t.dir[1], y = c[0] * t.dir[1] + c[1] * t.dir[0], a = p.rot * Math.PI / 180, dx = (x - w / 2) * z, dy = (y - h / 2) * z; const cx = e.el.offsetLeft + e.el.offsetWidth / 2 + dx * Math.cos(a) - dy * Math.sin(a), cy = e.el.offsetTop + e.el.offsetHeight / 2 + dx * Math.sin(a) + dy * Math.cos(a), H = desk.clientHeight, W = desk.clientWidth; if (cy < desk.scrollTop + H * 0.18 || cy > desk.scrollTop + H * 0.75) desk.scrollTop = cy - H * 0.42; if (cx < desk.scrollLeft + 30 || cx > desk.scrollLeft + W - 30) desk.scrollLeft = cx - W / 2; });
}
function live(change) {                                              // show a change at once; it joins the history when editing ends
  const E = sel.E = { ...sel.E, ...change }, keepIt = dirty(E); let had = false;
  S.pages = patch(sel.k, es => { const out = []; for (const x of es) if (x.id === E.id) { had = true; if (keepIt) out.push(E); } else out.push(x); if (!had && keepIt) out.push(E); return out; });
  boxes(page(sel.k)); paint(sel.k);
}
function finish() {
  if (!sel) return; const { base, k } = sel; sel = null;
  if (S.pages !== base) { const was = base.find(p => p.k === k)?.edits, now = page(k)?.edits; if (same(was, now)) S.pages = base; else { undo.push(base); redo = []; } }
  panel(); refresh(); keep();
}
function splice(E, a, b, ins) {                                      // replace characters a..b, new ones taking on the style beside them
  const s = E.text.length ? E.st[a > 0 && E.text[a - 1] !== '\n' ? (b > a ? a : a - 1) : Math.min(a, E.st.length - 1)] ?? E.st[a - 1] ?? E.cur : E.cur, n = ins.length;
  return { text: E.text.slice(0, a) + ins + E.text.slice(b), st: [...E.st.slice(0, a), ...Array(n).fill(s ?? 0), ...E.st.slice(b)], o: [...E.o.slice(0, a), ...Array(n).fill(-1), ...E.o.slice(b)], cur: s ?? 0 };
}
const grow = () => { if (CSS.supports('field-sizing', 'content')) return; const t = $('ta'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 2, innerHeight * 0.3) + 'px'; };
$('ta').addEventListener('input', () => {
  grow();
  const E = sel?.E; if (!E) return; const nv = $('ta').value.replace(/\r/g, ''), ov = E.text; if (nv === ov) return;
  const caret = $('ta').selectionStart; let a = 0, end = ov.length, nend = nv.length;
  while (a < end && a < nend && a < Math.max(caret, 1) && ov[a] === nv[a]) a++;
  while (end > a && nend > a && ov[end - 1] === nv[nend - 1]) { end--; nend--; }
  let ch = splice(E, a, end, nv.slice(a, nend)); if (sel.next !== undefined && nend > a) { for (let i = a; i < nend; i++) ch.st[i] = sel.next; ch.cur = sel.next; } sel.next = undefined;
  if (ch.text === E.unit.text && E.unit.src !== 'new' && ch.st.every((s, i) => same(E.styles[s], E.unit.styles[E.unit.st[i]]))) ch.o = E.unit.st.map((_, i) => i);
  sel.a = sel.b = caret; live(ch); showStyle();
});
document.addEventListener('selectionchange', () => { if (document.activeElement === $('ta') && sel) { const { selectionStart: a, selectionEnd: b } = $('ta'); if (a !== sel.a || b !== sel.b) { sel.a = a; sel.b = b; sel.next = undefined; showStyle(); } } });

const range = () => { const E = sel.E, [a, b] = sel.b > sel.a ? [sel.a, sel.b] : [0, E.text.length]; return [a, b]; };
const styleNow = () => { const E = sel.E; return E.styles[sel.next ?? E.st[sel.b > sel.a ? sel.a : Math.max(0, sel.a - 1)] ?? E.cur ?? 0]; };
function restyle(fn) {
  const E = sel.E, [a, b] = range(), styles = [...E.styles], map = new Map(), idx = i => { if (!map.has(i)) { const s = fn({ ...styles[i] }); let j = styles.findIndex(x => same(x, s)); if (j < 0) j = styles.push(s) - 1; map.set(i, j); } return map.get(i); };
  const st = E.st.map((s, i) => i >= a && i < b ? idx(s) : s), ch = { styles, st, cur: idx(E.cur ?? 0) }; if (sel.next !== undefined) sel.next = idx(sel.next);
  if (E.unit.src === 'new') ch.lead = Math.max(...(st.length ? st : [ch.cur]).map(i => styles[i].sz)) * 1.2;
  live(ch); showStyle();
}
const FAMS = [['sans', 'Helvetica'], ['serif', 'Times'], ['carlito', 'Editor Sans (like Calibri)'], ['mono', 'Courier']];
function fonts() {
  const seenF = new Map(); for (const u of units(page(sel.k))) for (const s of u.styles) if (s.f) { const n = s.name.replace(/[-,]?(PS)?(MT)?[-,]?(Regular|Bold|Italic|Oblique|Roman)+(MT)?$/i, ''); if (!seenF.has(n)) seenF.set(n, s); } for (const s of sel.E.styles) if (s.f) { const n = s.name.replace(/[-,]?(PS)?(MT)?[-,]?(Regular|Bold|Italic|Oblique|Roman)+(MT)?$/i, ''); if (!seenF.has(n)) seenF.set(n, s); }
  sel.docFonts = seenF; $('font').replaceChildren(...[...seenF.keys()].map(n => new Option(n + ' (in this file)', 'f:' + n)), ...FAMS.map(([v, n]) => new Option(n, v)));
}
function showStyle() {
  if (!sel || sel.E.kind !== 'text') return; const s = styleNow(); if (!s) return;
  $('font').value = s.f ? 'f:' + s.name.replace(/[-,]?(PS)?(MT)?[-,]?(Regular|Bold|Italic|Oblique|Roman)+(MT)?$/i, '') : s.fam; if (document.activeElement !== $('size')) $('size').value = +s.sz.toFixed(1);
  for (const [id, k] of [['fb', 'b'], ['fi', 'i'], ['fu', 'u']]) $(id).setAttribute('aria-pressed', !!s[k]);
  for (const b of $('cols').querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.c === hex(s.col)); $('col').value = hex(s.col);
  for (const b of $('aligns').children) b.setAttribute('aria-pressed', b.dataset.a === sel.E.align);
}
function advise() {
  if (!sel || sel.E.kind !== 'text') return; const E = sel.E, r = els.get(sel.k)?.rects[E.id], notes = [], n = $('note'); n.replaceChildren(); n.hidden = true; if (!r || E.del || !r.rect) return;
  const miss = r.warn.filter(w => w.startsWith('missing:')).map(w => w.slice(8)); if (miss.length) notes.push(`No font here can draw ${miss.join(' ')}, so it will be left out.`);
  if (r.warn.includes('substitute')) notes.push('The file’s own font is missing a letter you used, so that word is set in a close match.');
  const old = E.unit.src === 'new' ? null : E.unit.rect, hitsOther = els.get(sel.k).hot.some(t => t.id !== E.id && !t.obj && t.dir[0] === E.unit.dir[0] && over(t.rect, r.rect) && !(old && over(t.rect, old)));
  const pw = sizeOf(page(sel.k)).w; if (E.unit.dir[0] > 0.98 && r.rect[2] > pw - 2) notes.push('This runs off the edge of the page.');
  if (hitsOther) notes.push('This now overlaps other text.');
  const boxesHere = page(sel.k).edits.filter(x => x.kind === 'redact'); if (boxesHere.some(x => over(x.rect, r.rect) || old && over(x.rect, old))) notes.push('Part of this text is under a redaction. Check that the box still covers the right words.');
  if (!notes.length) return; n.textContent = notes.join(' ') + ' '; if (hitsOther && !E.fit && E.unit.src !== 'new') { const b = document.createElement('button'); b.textContent = 'Shrink to fit'; b.onclick = () => { $('fit').checked = true; live({ fit: true }); }; n.append(b); } n.hidden = false;
}
const over = (a, b) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > 1 && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > 1.5;

function addText(p, x, y) {
  finish(); const count = new Map(); let near = null, bd = 1e9;
  for (const u of units(p)) { const d = Math.abs((u.rect[1] + u.rect[3]) / 2 - y); if (u.dir[0] > 0.98 && d < bd && u.sz < 20) { bd = d; near = u; } }
  const st = near ? { ...near.styles[near.st[0]], rs: 0, u: false, b: false } : { f: null, name: '', fam: 'sans', b: false, i: false, sz: 12, col: [0, 0, 0], u: false, rs: 0 };
  if (st.f && near.styles[near.st[0]].b) { st.f = null; }
  const v = y + st.sz * 0.3, { w } = sizeOf(p), id = 'n' + seq++;
  const E = { id, kind: 'text', unit: { id, src: 'new', text: '', st: [], styles: [], adv: [], lines: [], box: { u: x, w: 0 }, align: 'left', lead: st.sz * 1.2, sz: st.sz, dir: [1, 0], rect: [x, v - st.sz * 0.8, x + 40, v + st.sz * 0.25] }, text: '', st: [], o: [], styles: [st], box: { u: +x.toFixed(2), w: Math.max(60, w - x - 18) }, v: +v.toFixed(2), align: 'left', lead: st.sz * 1.2, fit: false, cur: 0 };
  sel = { k: p.k, id, E, base: S.pages }; setTool('edit', true); openPanel(); boxes(p); reveal(p.k);
}

/* ------------------------------------------------------------- form fields */
const formOf = p => S.files[p.f].form, widgets = p => { const black = p.edits.filter(E => E.kind === 'redact'); return (formOf(p)?.pages[p.n] || []).filter(w => !black.some(E => over(E.rect, w.rect))); };
const valueOf = (p, w) => p.edits.find(E => E.id === 'f:' + w.name)?.value ?? formOf(p).values[w.name] ?? '';
// Forms often name fields "Text14". If there is no proper label, borrow the words printed beside or above the box.
function near(p, w, side) {
  const [x0, y0, x1, y1] = w.rect, cy = (y0 + y1) / 2; let best = null, bd = 1e9;
  for (const u of info[keyOf(p)]?.units || []) {
    if (u.dir[0] < 0.98 || u.text.length > 90) continue; const r = u.rect; let d = 1e9;
    if (side === 'left' && r[2] <= x0 + 4 && r[1] < y1 && r[3] > y0) d = x0 - r[2] + Math.abs((r[1] + r[3]) / 2 - cy);
    if (side === 'right' && r[0] >= x1 - 4 && r[1] < cy && r[3] > cy) d = r[0] - x1;
    if (side === 'above' && r[3] <= y0 + 5 && r[0] < x1 && r[2] > x0) d = (y0 - r[3]) + Math.abs(r[0] - x0) * 0.2;
    if (d < bd) { bd = d; best = u.text; }
  }
  return best && bd < (side === 'left' ? 160 : side === 'right' ? 30 : 16) ? best.replace(/[:.\s_]+$/, '').slice(0, 60) : '';
}
function caption(p, w) {
  if (w.label && w.label !== w.name && !/^(undefined|text|field|check ?box)?\d*$/i.test(w.label)) return w.label; if (!info[keyOf(p)] || info[keyOf(p)].wait) return w.label;
  if (w.type === 'radiobutton') { const first = formOf(p).pages[p.n].find(x => x.name === w.name); return near(p, first, 'left') || near(p, first, 'above') || 'Choose one'; }
  return near(p, w, w.type === 'checkbox' ? 'right' : 'left') || near(p, w, 'above') || near(p, w, w.type === 'checkbox' ? 'left' : 'right') || w.label;
}
function withField(p0, w, value) {                                   // one field can appear on several pages: fill it everywhere
  const id = 'f:' + w.name, asWas = value === (formOf(p0).values[w.name] ?? ''), E = { id, kind: 'field', name: w.name, value };
  return S.pages.map(p => p.f !== p0.f || !formOf(p).pages[p.n].some(x => x.name === w.name) ? p : { ...p, edits: asWas ? p.edits.filter(x => x.id !== id) : p.edits.some(x => x.id === id) ? p.edits.map(x => x.id === id ? E : x) : [...p.edits, E] });
}
function aboutForm(f) {
  if (f.xfa) say('This form uses Adobe’s XFA format, which only Adobe Acrobat can fill in.');
  else if (f.signed) say('This PDF is digitally signed. Saving a changed copy will make that signature invalid.');
}
function pick(k, w) {                                                // a tap on a field
  const p = page(k); if (w.ro) { say('The form keeps this field locked.'); return; }
  if (w.type === 'signature') { setTool('draw'); say('Draw your signature in the box.'); reveal(k, { rect: w.rect, dir: [1, 0] }); return; }
  if (w.on) { const now = valueOf(p, w), v = now !== w.on ? w.on : w.stay ? now : 'Off'; finish(); if (v !== now) commit(withField(page(k), w, v)); return; }
  openField(k, w);
}
function openField(k, w) {
  finish(); sel = { k, id: 'w' + w.id, E: { id: 'w' + w.id, kind: 'field', w }, base: S.pages }; const p = page(k), box = $('fbox'), now = valueOf(p, w); let el;
  $('fttl').textContent = caption(p, w); const put = v => { S.pages = withField(page(k), w, v); S.pages.forEach(q => { if (q.f === p.f && els.get(q.k)?.vis) paint(q.k); }); };
  if (w.type === 'signature') { el = document.createElement('button'); el.className = 'line'; el.textContent = 'Sign with the Draw tool'; el.onclick = () => pick(k, w); }
  else if (w.type === 'checkbox') { el = document.createElement('label'); el.className = 'ck'; const c = document.createElement('input'); c.type = 'checkbox'; c.id = 'fval'; c.checked = now === w.on; c.onchange = () => { put(c.checked ? w.on : 'Off'); boxes(page(k)); }; el.append(c, 'Checked'); }
  else if (w.type === 'radiobutton') { el = document.createElement('div'); el.className = 'g'; for (const x of formOf(p).pages[p.n].filter(x => x.name === w.name)) { const b = document.createElement('button'); b.textContent = near(p, x, 'right') || x.on; b.setAttribute('aria-pressed', now === x.on); b.onclick = () => { put(x.on); for (const q of el.children) q.setAttribute('aria-pressed', q === b); boxes(page(k)); }; el.append(b); } }
  else if (w.opts && !w.free) { el = document.createElement('select'); el.id = 'fval'; if (!w.opts.some(o => o[0] === '')) el.append(new Option('', '')); for (const [v, t] of w.opts) el.append(new Option(t, v)); el.value = now; if (el.value !== now) { const m = w.opts.find(o => o[1] === now); if (m) el.value = m[0]; } el.onchange = () => put(el.value); }
  else { el = document.createElement(w.multi ? 'textarea' : 'input'); el.id = 'fval'; if (!w.multi) el.type = w.pw ? 'password' : 'text'; if (w.max > 0) el.maxLength = w.max; el.autocomplete = 'off'; el.value = now.replace(/\r\n?/g, '\n'); el.oninput = () => put(el.value); if (w.opts) { const l = document.createElement('datalist'); l.id = 'fopts'; for (const [v, t] of w.opts) l.append(new Option(t, v)); el.setAttribute('list', 'fopts'); queueMicrotask(() => el.after(l)); } }
  el.setAttribute('aria-label', w.label); el.addEventListener('keydown', e => { if (e.key === 'Enter' && !w.multi && el.tagName !== 'DIV' && w.type !== 'signature' || e.key === 'Tab') { e.preventDefault(); hop(e.shiftKey ? -1 : 1); } });
  box.replaceChildren(el); const notes = [w.calc && 'The form normally works this value out itself. This app doesn’t, so type the result.', w.req && 'Required.', w.max > 0 && !w.opts && `Up to ${w.max} characters.`].filter(Boolean); $('fhint').textContent = notes.join(' '); $('fhint').hidden = !notes.length;
  panel('p-field'); boxes(p); reveal(k); (el.querySelector?.('input,button') || el).focus({ preventScroll: true }); el.select?.();
}
function fieldList() {                                               // in reading order of the file, each field and radio group once
  const got = new Set(), out = []; for (const p of S.pages) for (const w of widgets(p)) { const id = p.f + w.name; if (w.ro || got.has(id)) continue; got.add(id); out.push({ k: p.k, w }); } return out;
}
function hop(d) {
  const L = fieldList(); if (!L.length) return; let i = sel?.E.kind === 'field' ? L.findIndex(x => x.w.name === sel.E.w.name && page(x.k).f === page(sel.k).f) : -1; i += d; if (i >= L.length) { finish(); say('That was the last field.'); return; } if (i < 0) i = 0; const { k, w } = L[i];
  if (!els.get(k)?.vis) desk.scrollTop = els.get(k).el.offsetTop - 12; openField(k, w);
}
$('fnext').onclick = () => hop(1); $('fprev').onclick = () => hop(-1); $('fdone').onclick = finish;
$('fillgo').onclick = () => { const L = fieldList(), i = L.findIndex(x => ['', 'Off'].includes(valueOf(page(x.k), x.w)) && x.w.type !== 'signature'), t = L[Math.max(0, i)]; if (t) { if (!els.get(t.k)?.vis) desk.scrollTop = els.get(t.k).el.offsetTop - 12; openField(t.k, t.w); } };

/* ------------------------------------------------------------- recognition */
let reader = null, onTick = null, scanning = false;
function getReader() {
  return reader ||= (async () => {
    const r = await fetch('eng.traineddata.txt'); if (!r.ok) throw new Error('language data');      // Tesseract's English model, base64
    const lang = URL.createObjectURL(new Blob([Uint8Array.from(atob(await r.text()), c => c.charCodeAt(0))])), at = f => new URL(f, document.baseURI).href;
    const opt = { workerPath: at('tesseract-worker.min.js'), corePath: at('tesseract-core.wasm.js'), langPath: lang + '#', gzip: false, cacheMethod: 'none', logger: m => onTick?.(m) };
    let w; try { w = await Tesseract.createWorker('eng', 1, { ...opt, workerBlobURL: false }); } catch { w = await Tesseract.createWorker('eng', 1, { ...opt, workerBlobURL: true }); }
    await w.setParameters({ tessedit_pageseg_mode: '11' }); return w;
  })().catch(e => { reader = null; throw e; });
}
async function recognize(list) {
  if (scanning) { say('Already recognizing a page. One moment.'); return; } scanning = true; finish(); let n = 0, foundAny = 0;
  try {
    for (const p of list) {
      const key = keyOf(p), e = els.get(p.k); n++; if (S.ocr[key]) continue; let ask = e?.el.querySelector('.ask'), tell = t => { if (ask) ask.querySelector('p').textContent = t; status(t); };
      if (ask) { ask.querySelector('button')?.remove(); if (!ask.querySelector('.barr')) ask.insertAdjacentHTML('beforeend', '<div class="barr"><i></i></div>'); }
      const bar = ask?.querySelector('.barr i'), of = list.length > 1 ? ` (page ${n} of ${list.length})` : '';
      tell('Getting ready to read this page' + of); onTick = m => { if (m.status === 'recognizing text') { tell(`Reading the page, ${Math.round(m.progress * 100)}%${of}`); if (bar) bar.style.width = m.progress * 100 + '%'; } };
      const im = await call('ocrImage', { id: S.files[p.f].id, n: p.n, r: p.rot }), c = document.createElement('canvas'); c.width = im.w; c.height = im.h; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(im.data), im.w, im.h), 0, 0);
      const w = await getReader(), res = await w.recognize(c, {}, { blocks: true, text: false }); c.width = c.height = 1; const lines = [];
      for (const b of res.data.blocks || []) for (const g of b.paragraphs) for (const l of g.lines) lines.push({ x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1, by0: l.baseline.y0, by1: l.baseline.y1, words: l.words.filter(w => w.text.trim()).map(w => ({ t: w.text.trim(), x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1, conf: w.confidence })) });
      const r = await call('ocrUnits', { id: S.files[p.f].id, n: p.n, lines }); S.ocr[key] = r; foundAny += r.units.length; keep(); S.pages.filter(q => keyOf(q) === key).forEach(boxes);
    }
    say(foundAny ? 'Text recognized. Tap any outlined text to edit it, and check it against the scan.' : 'No readable text was found on this page.');
  } catch (e) { console.error(e); say('Text recognition couldn’t start. Check your connection and try again.'); list.forEach(p => els.get(p.k)?.el.querySelector('.ask')?.remove()); }
  onTick = null; scanning = false; refresh();
}
const scans = () => S.pages.filter(p => info[keyOf(p)]?.scan && !S.ocr[keyOf(p)]);

/* ------------------------------------------------------------ tools & panel */
const pen = { draw: [0.02, 0.13, 0.35], mark: [1, 0.9, 0.25], redact: [0, 0, 0], w: 2 };
const hex = c => '#' + c.map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join(''), unhex = h => [1, 3, 5].map(i => +(parseInt(h.slice(i, i + 2), 16) / 255).toFixed(4));
const ICON = { edit: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>', add: '<path d="M4 7V5h10v2M9 5v12M7 17h4M18 13v7M14.500 16.500h7"/>', mark: '<path d="m9 15 8.500-9.500 3 3L12 17l-4 1zM4 21h16"/>', draw: '<path d="M3 17c3-8 6-11 7-9s-4 9-1 9 4-6 6-6 0 5 2 5 2-1 4-2"/>', redact: '<rect x="3" y="9" width="18" height="6" fill="currentColor"/><path d="M5 5h14M5 19h9"/>', find: '<circle cx="10.500" cy="10.500" r="6"/><path d="m15 15 5.500 5.500"/>', pages: '<rect x="8" y="3" width="12" height="15" rx="1.500"/><path d="M4 7v14h12"/>' };
const LABEL = { edit: 'Edit', add: 'Add', mark: 'Highlight', draw: 'Draw', redact: 'Redact', find: 'Find', pages: 'Pages' };
$('tools').innerHTML = Object.keys(LABEL).map(t => `<button data-t="${t}" id="t-${t}" aria-pressed="${t === 'edit'}"><svg class="i" viewBox="0 0 24 24">${ICON[t]}</svg>${LABEL[t]}</button>`).join('');
$('tools').insertAdjacentHTML('beforeend', '<a href="/" class="home">scotthilsee.com</a>');
$('tools').onclick = e => { const b = e.target.closest('button'); if (b && S.files.length) setTool(b.dataset.t); };
function setTool(t, keepSel) {
  if (!keepSel) finish(); tool = t; body.dataset.tool = t; for (const b of $('tools').querySelectorAll('button')) b.setAttribute('aria-pressed', b.dataset.t === t);
  $('sorter').hidden = t !== 'pages'; if (t === 'pages') drawSorter(); if (!keepSel) panel(); S.pages.forEach(p => { if (els.get(p.k)?.vis) boxes(p); }); if (t === 'find') { if (!touch) $('q').focus(); if ($('q').value) search(); }
}
function panel(id) {
  id ||= tool === 'find' ? 'p-find' : ['mark', 'draw', 'redact'].includes(tool) ? 'p-mark' : 'p-hint';
  for (const p of $('panel').children) p.hidden = p.id !== id; if (id === 'p-mark') penPanel(); $('panel').hidden = tool === 'pages'; body.classList.toggle('editing', id === 'p-text' || id === 'p-field'); hint();
}
function hint() {
  const n = scans().length, ff = S.files.length ? fieldList().length : 0; $('scanall').hidden = tool !== 'edit' || n < 2; $('fillgo').hidden = tool !== 'edit' || !ff;
  $('hint').textContent = !S.files.length ? 'Open a PDF to begin.' : tool === 'add' ? 'Tap the page where the new text should start.' : S.sample && !undo.length ? 'Try it: tap any outlined text in this sample, or open your own file.' : ff ? `This form has ${ff} field${ff > 1 ? 's' : ''}. Tap a shaded one, or any outlined text.` : 'Tap any outlined text to edit it.';
}
function penPanel() {
  const C = { mark: ['#ffe640', '#8df0a8', '#8fdcff', '#ff9ec7'], draw: ['#052159', '#0a0a0a', '#c1121f'], redact: ['#000000', '#ffffff'] }[tool]; pen[tool] ||= unhex(C[0]);
  $('mhint').textContent = { mark: 'Drag across text.', draw: 'Draw or sign with a finger.', redact: 'Drag a box. What’s under it is removed when you save.' }[tool]; if (!touch && tool === 'draw') $('mhint').textContent = 'Draw or sign on the page.';
  if (tool === 'mark' && !C.includes(hex(pen.mark))) pen.mark = unhex(C[0]); if (tool === 'draw' && !C.includes(hex(pen.draw))) pen.draw = unhex(C[0]);
  $('mcols').innerHTML = C.map(c => `<button class="sw" style="background:${c}" data-c="${c}" aria-label="Colour ${c}" aria-pressed="${hex(pen[tool]) === c}"></button>`).join('');
  $('wids').hidden = tool !== 'draw'; $('wids').innerHTML = [1, 2, 4].map(w => `<button data-w="${w}" aria-label="Pen width ${w}" aria-pressed="${pen.w === w}"><svg class="i" viewBox="0 0 24 24"><path d="M4 12h16" style="stroke-width:${w * 1.3}"/></svg></button>`).join('');
}
$('mcols').onclick = e => { const c = e.target.dataset.c; if (c) { pen[tool] = unhex(c); penPanel(); } };
$('wids').onclick = e => { const b = e.target.closest('button'); if (b) { pen.w = +b.dataset.w; penPanel(); } };

$('cols').innerHTML = ['#000000', '#c1121f', '#1d4ed8'].map(c => `<button class="sw" style="background:${c}" data-c="${c}" aria-label="Text colour ${c}"></button>`).join('') + '<label class="sw" title="Other colour"><input type="color" id="col" aria-label="Other text colour"></label>';
$('cols').onclick = e => { const c = e.target.dataset.c; if (c) restyle(s => ({ ...s, col: unhex(c) })); };
$('col').oninput = e => restyle(s => ({ ...s, col: unhex(e.target.value) }));
$('aligns').innerHTML = [['left', 'M4 6h16M4 11h10M4 16h14M4 21h8'], ['center', 'M4 6h16M7 11h10M5 16h14M8 21h8'], ['right', 'M4 6h16M10 11h10M6 16h14M12 21h8'], ['justify', 'M4 6h16M4 11h16M4 16h16M4 21h16']].map(([a, d]) => `<button data-a="${a}" aria-label="Align ${a}"><svg class="i" viewBox="0 0 24 26"><path d="${d}"/></svg></button>`).join('');
$('aligns').onclick = e => { const b = e.target.closest('button'); if (!b) return; const E = sel.E, r = els.get(sel.k).rects[E.id]?.rect || E.unit.rect, u = E.unit; let box = E.box; if (u.lines.length <= 1 && b.dataset.a !== E.align && same(E.box, u.box) && u.src !== 'new') { const { w } = sizeOf(page(sel.k)), m = Math.min(r[0], w - r[2], 72); if (b.dataset.a !== 'left' && u.dir[0] > 0.98) box = { u: m, w: w - 2 * m }; } live({ align: b.dataset.a, box: b.dataset.a === u.align ? { ...u.box } : box }); showStyle(); };
for (const [id, k] of [['fb', 'b'], ['fi', 'i'], ['fu', 'u']]) $(id).onclick = () => { const on = !styleNow()[k]; restyle(s => ({ ...s, [k]: on })); };
$('smaller').onclick = () => restyle(s => ({ ...s, sz: Math.max(3, Math.ceil(s.sz) - 1) })); $('bigger').onclick = () => restyle(s => ({ ...s, sz: Math.min(300, Math.floor(s.sz) + 1) }));
$('size').onchange = e => { const v = +e.target.value; if (v >= 3 && v <= 300) restyle(s => ({ ...s, sz: v })); else showStyle(); };
$('font').onchange = e => { const v = e.target.value; if (v.startsWith('f:')) { const d = sel.docFonts.get(v.slice(2)); restyle(s => ({ ...s, f: d.f, name: d.name, fam: d.fam, b: d.b, i: d.i })); } else restyle(s => ({ ...s, f: null, name: '', fam: v })); };
$('fit').onchange = e => live({ fit: e.target.checked });
for (const el of $('p-text').querySelectorAll('.fmt button')) el.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse' || document.activeElement === $('ta')) e.preventDefault(); });
$('done').onclick = $('odone').onclick = finish;
$('del').onclick = () => { if (sel.E.unit.src === 'new') live({ text: '', st: [], o: [] }); else live({ del: true }); finish(); };
$('odel').onclick = () => { const { k, id } = sel; finish(); commit(patch(k, es => es.filter(E => E.id !== id))); };
$('scanall').onclick = () => recognize(scans());

/* ------------------------------------------------------------ find & replace */
let hits = [], at = 0, term = '';
function letters(u, a, b) {                                          // where characters a..b of a block sit (its first line, if they wrap)
  const l = u.lines.find(l => a < l.e) || u.lines[0], x = i => l.u + u.adv.slice(l.s, i).reduce((s, w) => s + w, 0), z = u.styles[u.st[a]].sz; return [x(Math.max(a, l.s)), l.v - 0.85 * z, x(Math.min(b, l.e)), l.v + 0.28 * z];
}
async function search(step = 0) {
  const q = $('q').value; if (!q) { hits = []; $('fnote').textContent = 'Type something to find.'; S.pages.forEach(boxes); return; }
  const re = new RegExp(q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'gi'); $('fnote').textContent = 'Searching';
  for (const p of S.pages) if (!info[keyOf(p)] || info[keyOf(p)].wait) await found(p);
  const old = hits[at]; hits = [];
  for (const p of S.pages) {
    const by = new Map(p.edits.filter(E => E.kind === 'text').map(E => [E.id, E])), all = [...units(p).filter(u => !by.has(u.id)).map(u => ({ id: u.id, text: u.text, rect: u.rect, dir: u.dir, u })), ...[...by.values()].filter(E => !E.del).map(E => ({ id: E.id, text: E.text, rect: els.get(p.k)?.rects[E.id]?.rect || E.unit.rect, dir: E.unit.dir }))].sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0]);
    const black = p.edits.filter(E => E.kind === 'redact').map(E => E.rect);
    for (const t of all) for (const m of t.text.matchAll(re)) if (!(t.u && black.some(b => over(b, letters(t.u, m.index, m.index + m[0].length))))) hits.push({ k: p.k, id: t.id, a: m.index, b: m.index + m[0].length, rect: t.u ? letters(t.u, m.index, m.index + m[0].length) : t.rect, dir: t.dir, ctx: t.text.slice(Math.max(0, m.index - 18), m.index + m[0].length + 18) });
  }
  if (term === q && step) at = hits.length ? (at + step + hits.length) % hits.length : 0; else at = Math.max(0, term === q && old ? hits.findIndex(h => h.k === old.k && h.id === old.id && h.a >= old.a) : 0); term = q;
  const pend = scans().length, h = hits[at]; $('fnote').textContent = (h ? `${at + 1} of ${hits.length}, on page ${S.pages.findIndex(p => p.k === h.k) + 1}: “${h.ctx.trim()}”.` : 'No matches.') + (pend ? ` ${pend} scanned page${pend > 1 ? 's aren’t' : ' isn’t'} recognized yet.` : '');
  S.pages.forEach(p => { if (els.get(p.k)?.vis) boxes(p); }); if (h) reveal(h.k, h);
}
function replace(list) {
  if (!list.length) return; const r = $('r').value; let pages = S.pages; const by = new Map(); for (const h of list) { const k = h.k + '|' + h.id; if (!by.has(k)) by.set(k, []); by.get(k).push(h); }
  for (const hs of by.values()) { const p = pages.find(p => p.k === hs[0].k); let E = p.edits.find(E => E.id === hs[0].id) || freshEdit(units(p).find(u => u.id === hs[0].id)); for (const h of hs.sort((a, b) => b.a - a.a)) E = { ...E, ...splice(E, h.a, h.b, r) }; pages = pages.map(q => q.k !== p.k ? q : { ...q, edits: q.edits.some(x => x.id === E.id) ? q.edits.map(x => x.id === E.id ? E : x) : [...q.edits, E] }); }
  commit(pages); search();
}
$('p-find').onsubmit = e => { e.preventDefault(); search(1); }; $('prev').onclick = () => search(-1); $('rep').onclick = async () => { if (term !== $('q').value) await search(); else replace(hits.slice(at, at + 1)); };
$('repall').onclick = async () => { await search(); const n = hits.length; replace(hits); if (n) say(`Replaced ${n} match${n > 1 ? 'es' : ''}.`); }; let qT; $('q').oninput = () => { clearTimeout(qT); qT = setTimeout(() => search(), 250); };

/* -------------------------------------------------------------------- pages */
async function drawSorter() {
  const g = $('grid'); g.replaceChildren(...S.pages.map((p, i) => { const d = document.createElement('div'); d.className = 'th'; d.dataset.k = p.k; d.innerHTML = `<div class="im"><canvas width="1" height="1"></canvas></div><span>Page ${i + 1}</span><div class="g"><button data-a="up" aria-label="Move page ${i + 1} earlier" ${i ? '' : 'disabled'}>‹</button><button data-a="rot" aria-label="Rotate page ${i + 1}"><svg class="i" viewBox="0 0 24 24"><path d="M19 8a8 8 0 1 0 1 6M20 4v4.500h-4.500"/></svg></button><button data-a="del" aria-label="Delete page ${i + 1}" ${S.pages.length > 1 ? '' : 'disabled'}><svg class="i" viewBox="0 0 24 24"><path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/></svg></button><button data-a="down" aria-label="Move page ${i + 1} later" ${i < S.pages.length - 1 ? '' : 'disabled'}>›</button></div>`; return d; }));
  const run = drawSorter.run = {}; for (const d of [...g.children]) {
    if (drawSorter.run !== run || $('sorter').hidden) return; const p = page(d.dataset.k); if (!p) continue; const { w, h } = sizeOf(p), s = 380 / Math.max(w, h);
    const r = await call('render', { id: S.files[p.f].id, n: p.n, edits: p.edits, scale: s }), c = d.querySelector('canvas'), t = document.createElement('canvas'); t.width = r.w; t.height = r.h; t.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.data), r.w, r.h), 0, 0);
    const q = p.rot % 180; c.width = q ? r.h : r.w; c.height = q ? r.w : r.h; const x = c.getContext('2d'); x.translate(c.width / 2, c.height / 2); x.rotate(p.rot * Math.PI / 180); x.drawImage(t, -r.w / 2, -r.h / 2); const e = els.get(p.k); if (e) e.sig = null;
  }
}
$('grid').onclick = e => {
  const d = e.target.closest('.th'); if (!d) return; const i = S.pages.findIndex(p => p.k === d.dataset.k), a = e.target.closest('button')?.dataset.a, L = [...S.pages];
  if (!a) { if (e.target.tagName === 'CANVAS') { setTool('edit'); desk.scrollTop = els.get(d.dataset.k).el.offsetTop - 12; } return; }
  if (a === 'del') { L.splice(i, 1); say(`Page ${i + 1} deleted. Undo brings it back.`); } else if (a === 'rot') L[i] = { ...L[i], rot: (L[i].rot + 90) % 360 }; else { const j = i + (a === 'up' ? -1 : 1); [L[i], L[j]] = [L[j], L[i]]; }
  commit(L); drawSorter();
};
$('sdone').onclick = () => setTool('edit'); $('addpages').onclick = () => $('more').click(); $('more').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) { await addFile(f); drawSorter(); } };

/* --------------------------------------------------------------------- zoom */
function setZoom(z, cx = desk.clientWidth / 2, cy = desk.clientHeight / 2) {
  z = Math.max(0.4, Math.min(6, z)); const f = z / zoom; if (f === 1) return; const x = desk.scrollLeft + cx, y = desk.scrollTop + cy; zoom = z; refresh(); desk.scrollLeft = x * f - cx; desk.scrollTop = y * f - cy;
}
$('zin').onclick = () => setZoom(zoom * 1.25); $('zout').onclick = () => setZoom(zoom / 1.25); $('zfit').onclick = () => setZoom(1);
desk.addEventListener('wheel', e => { if (!e.ctrlKey && !e.metaKey) return; e.preventDefault(); const r = desk.getBoundingClientRect(); setZoom(zoom * Math.exp(-e.deltaY * 0.0022), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
let pinch = null; const gap = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
desk.addEventListener('touchstart', e => { if (e.touches.length === 2) { const r = desk.getBoundingClientRect(); pinch = { d: gap(e.touches), z: zoom, x: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, y: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top, f: 1 }; $('pages').style.transformOrigin = `${desk.scrollLeft + pinch.x}px ${desk.scrollTop + pinch.y}px`; } }, { passive: true });
desk.addEventListener('touchmove', e => { if (pinch && e.touches.length === 2) { e.preventDefault(); pinch.f = Math.max(0.4 / pinch.z, Math.min(6 / pinch.z, gap(e.touches) / pinch.d)); $('pages').style.transform = `scale(${pinch.f})`; } }, { passive: false });
const unpinch = () => { if (!pinch) return; const p = pinch; pinch = null; $('pages').style.transform = ''; setZoom(p.z * p.f, p.x, p.y); }; desk.addEventListener('touchend', unpinch); desk.addEventListener('touchcancel', unpinch);
let rsT, lastW = 0; new ResizeObserver(() => { if (desk.clientWidth === lastW) return; lastW = desk.clientWidth; clearTimeout(rsT); rsT = setTimeout(refresh, 80); }).observe(desk);

/* ------------------------------------------------------------------- saving */
async function save() {
  finish(); $('nmi').value = S.name + (/-edited$/.test(S.name) ? '' : '-edited') + '.pdf'; const pend = scans().length, red = S.pages.some(p => p.edits.some(E => E.kind === 'redact')), todo = fieldList().filter(x => x.w.req && ['', 'Off'].includes(valueOf(page(x.k), x.w)));
  $('nmp').textContent = [red && 'Redacted areas will be removed for good in the saved copy.', Object.keys(S.ocr).length && 'Recognized scans will be searchable.', todo.length && `Required but empty: ${todo.slice(0, 4).map(x => caption(page(x.k), x.w)).join(', ')}${todo.length > 4 ? ` and ${todo.length - 4} more` : ''}.`].filter(Boolean).join(' '); $('lockrow').hidden = !fieldList().length || !S.pages.some(p => p.f === S.pages[0].f && widgets(p).length); $('lock').checked = false; $('nmp').hidden = !$('nmp').textContent; $('nm').returnValue = ''; $('nm').showModal();
}
$('save').onclick = save;
$('nm').addEventListener('close', async () => {
  if ($('nm').returnValue !== 'yes') return; let name = $('nmi').value.trim().replace(/[\\/:*?"<>|#&]+/g, ' ').trim() || 'document.pdf'; if (!/\.pdf$/i.test(name)) name += '.pdf';
  status('Building the PDF'); $('save').disabled = true;
  try {
    const words = {}; for (const [k, v] of Object.entries(S.ocr)) { const [f, n] = k.split(':'); words[S.files[f].id + ':' + n] = v.words; }
    const now = S.pages, bytes = await call('save', { pages: now.map(p => ({ d: S.files[p.f].id, n: p.n, rot: p.rot, edits: p.edits })), words, lock: $('lock').checked && !$('lockrow').hidden }), blob = new Blob([bytes], { type: 'application/pdf' });
    const l = document.createElement('a'); l.href = URL.createObjectURL(blob); l.download = name; document.body.append(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(l.href), 60000);
    saved = now; say(`Saved ${name}. Your original file is unchanged.`);
  } catch (e) { console.error(e); say('The PDF couldn’t be saved. Your edits are still here.'); }
  refresh();
});

/* ------------------------------------------------------------------- inputs */
$('open').onclick = () => $('file').click(); $('file').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f); };
$('undo').onclick = () => step(undo, redo); $('redo').onclick = () => step(redo, undo);
addEventListener('dragover', e => { if ([...e.dataTransfer?.types || []].includes('Files')) { e.preventDefault(); $('drop').hidden = false; } }); addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').hidden = true; }); addEventListener('drop', e => { e.preventDefault(); $('drop').hidden = true; const f = e.dataTransfer.files[0]; if (f && call) openFile(f); });
addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName), mod = e.ctrlKey || e.metaKey; if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') { if (sel) finish(); else if (tool !== 'edit') setTool('edit'); }
  else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (!$('save').disabled) save(); }
  else if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); if (S.files.length) { setTool('find'); $('q').focus(); } }
  else if (mod && e.key.toLowerCase() === 'z' && !(typing && document.activeElement !== document.body)) { e.preventDefault(); e.shiftKey ? step(redo, undo) : step(undo, redo); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !typing) { e.preventDefault(); if (sel.E.kind !== 'field') (sel.E.kind === 'text' ? $('del') : $('odel')).click(); }
  else if (sel?.E.kind === 'text' && !typing && e.key.startsWith('Arrow')) { e.preventDefault(); const d = e.shiftKey ? 10 : 1, E = sel.E; live({ box: { ...E.box, u: E.box.u + (e.key === 'ArrowRight' ? d : e.key === 'ArrowLeft' ? -d : 0) }, v: E.v + (e.key === 'ArrowDown' ? d : e.key === 'ArrowUp' ? -d : 0) }); }
});

/* -------------------------------------------------------------------- start */
body.dataset.tool = 'edit';
try {
  await startEngine((f, n) => { $('bootb').style.width = f * 100 + '%'; if (n && f < 0.92) $('status').textContent = `Loading ${(n / 1e6).toFixed(1)} of ${(WASM_SIZE / 1e6).toFixed(1)} MB`; });
  let ok = false; try { ok = await restore(); } catch { }
  if (!ok) { S = { name: '', files: [], pages: [], ocr: {}, sample: false }; await openSample(); }
  window.editor = { get state() { return S; }, call: (...a) => call(...a) };
} catch (e) { console.error(e); $('boott').textContent = 'The editor couldn’t load'; $('bootp').textContent = 'Check your connection and reload the page. An older browser may not be able to run it.'; $('status').textContent = ''; }
