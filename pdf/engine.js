// PDF engine: opens documents, finds editable text, applies edits, renders and saves.
// Runs inside a worker (or on the page itself when workers are unavailable).
// Built on MuPDF (AGPL-3.0, Artifex Software). All work happens in this browser tab.
//
// Coordinates: "page space" is points from the top left of the page, y down.
// Text lives in a frame rotated by its reading direction dir=[c,s]:
//   x = u*c - v*s,  y = u*s + v*c   (v grows downwards; baselines have constant v)

let M = null;                       // the mupdf module
const docs = new Map();             // id -> open document
const famFonts = {};                // substitute fonts, by "fam/b/i"
const extra = {};                   // font files fetched by the page (Editor Sans, a trimmed and renamed Carlito)
let nextDoc = 1;

export async function init({ wasm, fonts = {}, module = './mupdf.js' }) {
  if (wasm) globalThis.$libmupdf_wasm_Module = { wasmBinary: wasm };
  M = await import(module);
  try { M.setUserCSS?.(''); } catch { }
  Object.assign(extra, fonts);
  return true;
}

/* ---------------------------------------------------------------- documents */

function openBytes(bytes, password) {
  let doc = M.Document.openDocument(bytes, 'application/pdf');
  if (doc.needsPassword()) {
    if (!password) return { needsPassword: true };
    if (!doc.authenticatePassword(password)) return { needsPassword: true, wrong: true };
  }
  return { doc };
}

export function open({ bytes, password }) {
  const r = openBytes(bytes, password);
  if (!r.doc) return r;
  const id = nextDoc++;
  const D = { id, doc: r.doc, bytes, password, pages: new Map(), subs: {} };
  docs.set(id, D);
  const pages = [];
  for (let n = 0, k = r.doc.countPages(); n < k; n++) {
    const p = r.doc.loadPage(n), b = p.getBounds();
    pages.push({ w: b[2] - b[0], h: b[3] - b[1] });
    p.destroy();
  }
  return { id, pages };
}

export function close({ id }) {
  const D = docs.get(id);
  if (D) { docs.delete(id); try { D.doc.destroy(); } catch { } }
}

// A photo or scan becomes a one-page PDF.
export function imageToPdf({ bytes, dpi = 150 }) {
  const doc = new M.PDFDocument(), img = new M.Image(bytes);
  const W = img.getWidth(), H = img.getHeight();
  let w = W * 72 / dpi, h = H * 72 / dpi;
  const k = Math.min(1, 792 / Math.max(w, h)) || 1;            // no larger than letter length
  const up = Math.max(w, h) * k < 500 ? 792 / Math.max(w, h) : k;
  w *= up; h *= up;
  const res = doc.addObject({ XObject: { Im0: doc.addImage(img) } });
  doc.insertPage(-1, doc.addPage([0, 0, w, h], 0, res, `q ${N(w)} 0 0 ${N(h)} 0 0 cm /Im0 Do Q`));
  return doc.saveToBuffer('compress').asUint8Array().slice();
}

const N = v => (Math.abs(v) < 1e-5 ? 0 : +v.toFixed(4)).toString();
const isNull = o => !o || o.isNull();

function getPage(D, n) {
  let P = D.pages.get(n);
  if (P) return P;
  const page = D.doc.loadPage(n), obj = page.getObject();
  const res = obj.getInheritable('Resources');
  P = { n, page, obj, res: isNull(res) ? D.doc.newDictionary() : res, body: readContents(obj), annots: [], fonts: null, clean: null };
  const an = obj.get('Annots');
  if (!isNull(an)) for (let i = 0; i < an.length; i++) P.annots.push(an.get(i));
  D.pages.set(n, P);
  return P;
}

function readContents(obj) {
  const c = obj.get('Contents');
  if (isNull(c)) return new Uint8Array(0);
  if (c.isStream()) return c.readStream().asUint8Array().slice();
  const parts = [];
  for (let i = 0; i < c.length; i++) { const s = c.get(i); if (s.isStream()) parts.push(s.readStream().asUint8Array().slice(), enc('\n')); }
  return join(parts);
}
const enc = s => new TextEncoder().encode(s);
function join(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/* -------------------------------------------------------------------- fonts */
// An original font is reused through its own dictionary: we invert its character map
// (ToUnicode, or its encoding) to learn which letters it holds and how to write them.

const NAMES = 'space 32 exclam 33 quotedbl 34 numbersign 35 dollar 36 percent 37 ampersand 38 quotesingle 39 parenleft 40 parenright 41 asterisk 42 plus 43 comma 44 hyphen 45 period 46 slash 47 zero 48 one 49 two 50 three 51 four 52 five 53 six 54 seven 55 eight 56 nine 57 colon 58 semicolon 59 less 60 equal 61 greater 62 question 63 at 64 bracketleft 91 backslash 92 bracketright 93 asciicircum 94 underscore 95 grave 96 braceleft 123 bar 124 braceright 125 asciitilde 126 quoteleft 8216 quoteright 8217 quotedblleft 8220 quotedblright 8221 endash 8211 emdash 8212 bullet 8226 ellipsis 8230 trademark 8482 copyright 169 registered 174 degree 176 section 167 paragraph 182 cent 162 sterling 163 yen 165 Euro 8364 onehalf 189 onequarter 188 threequarters 190 multiply 215 divide 247 plusminus 177 periodcentered 183 guillemotleft 171 guillemotright 187 germandbls 223 ae 230 AE 198 oslash 248 Oslash 216 aring 229 Aring 197 adieresis 228 Adieresis 196 odieresis 246 Odieresis 214 udieresis 252 Udieresis 220 aacute 225 eacute 233 iacute 237 oacute 243 uacute 250 agrave 224 egrave 232 igrave 236 ograve 242 ugrave 249 acircumflex 226 ecircumflex 234 icircumflex 238 ocircumflex 244 ucircumflex 251 atilde 227 ntilde 241 otilde 245 ccedilla 231 Ccedilla 199 Eacute 201 Ntilde 209'.split(' ');
const AGL = {}; for (let i = 0; i < NAMES.length; i += 2) AGL[NAMES[i]] = +NAMES[i + 1];
function uniOf(name) {
  if (/^[A-Za-z]$/.test(name)) return name.charCodeAt(0);
  if (AGL[name]) return AGL[name];
  const m = /^(?:uni|u)([0-9A-F]{4,5})$/.exec(name);
  return m ? parseInt(m[1], 16) : 0;
}

function parseToUnicode(txt) {
  const map = new Map(), hex = h => h.replace(/\s/g, '');
  const uni = h => { h = hex(h); return h.length === 4 ? parseInt(h, 16) : h.length === 2 ? parseInt(h, 16) : 0; };
  const add = (u, c) => { if (u > 0 && !map.has(u)) map.set(u, c); };
  for (const m of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const e of m[1].matchAll(/<([^>]*)>\s*<([^>]*)>/g)) add(uni(e[2]), parseInt(hex(e[1]), 16));
  for (const m of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
    for (const e of m[1].matchAll(/<([^>]*)>\s*<([^>]*)>\s*(?:<([^>]*)>|\[([^\]]*)\])/g)) {
      const a = parseInt(hex(e[1]), 16), b = Math.min(parseInt(hex(e[2]), 16), a + 65535);
      if (e[3] !== undefined) { const u = uni(e[3]); if (u) for (let c = a; c <= b; c++) add(u + c - a, c); }
      else [...e[4].matchAll(/<([^>]*)>/g)].forEach((x, i) => { if (a + i <= b) add(uni(x[1]), a + i); });
    }
  return map;
}

function readFontDict(dict) {
  const sub = dict.get('Subtype').asName(), base = isNull(dict.get('BaseFont')) ? '' : dict.get('BaseFont').asName();
  const out = { name: base, dict, bytes: sub === 'Type0' ? 2 : 1, codes: new Map(), width: () => null };
  if (sub === 'Type3') return null;
  const tu = dict.get('ToUnicode');
  let map = !isNull(tu) && tu.isStream() ? parseToUnicode(tu.readStream().asString()) : new Map();
  if (sub === 'Type0') {
    const e = dict.get('Encoding');
    if (!e.isName() || !/^Identity-H$/.test(e.asName()) || !map.size) return out;
    const d = dict.get('DescendantFonts', 0), dw = isNull(d.get('DW')) ? 1000 : d.get('DW').asNumber(), W = d.get('W'), ws = new Map();
    if (!isNull(W)) for (let i = 0; i < W.length;) {
      const a = W.get(i).asNumber(), x = W.get(i + 1);
      if (x.isArray()) { for (let j = 0; j < x.length; j++) ws.set(a + j, x.get(j).asNumber()); i += 2; }
      else { const w = W.get(i + 2).asNumber(); for (let c = a; c <= x.asNumber() && c < a + 9999; c++) ws.set(c, w); i += 3; }
    }
    out.codes = map; out.width = c => (ws.has(c) ? ws.get(c) : dw) / 1000;
    return out;
  }
  const fd = dict.get('FontDescriptor'), first = isNull(dict.get('FirstChar')) ? 0 : dict.get('FirstChar').asNumber(), W = dict.get('Widths');
  const ws = isNull(W) ? null : W.asJS().map(w => typeof w === 'number' ? w : +w || 0);
  const embedded = !isNull(fd) && ['FontFile', 'FontFile2', 'FontFile3'].some(k => !isNull(fd.get(k)));
  if (!map.size && !/symbol|dingbat|webding/i.test(base)) {
    const E = dict.get('Encoding'), eName = isNull(E) ? '' : E.isName() ? E.asName() : isNull(E.get('BaseEncoding')) ? '' : E.get('BaseEncoding').asName();
    const byCode = new Map(), all = Uint8Array.from({ length: 224 }, (_, i) => i + 32);
    if (eName === 'WinAnsiEncoding' || eName === 'MacRomanEncoding')
      [...new TextDecoder(eName[0] === 'W' ? 'windows-1252' : 'macintosh').decode(all)].forEach((ch, i) => byCode.set(i + 32, ch.codePointAt(0)));
    else if (!embedded) for (let c = 32; c < 127; c++) byCode.set(c, c === 39 ? 8217 : c === 96 ? 8216 : c);
    else if (!isNull(fd.get('FontFile')))                                   // Type 1: encoding is in the font program
      for (const m of fd.get('FontFile').readStream().asString().slice(0, 20000).matchAll(/dup\s+(\d+)\s*\/(\S+)\s+put/g)) byCode.set(+m[1], uniOf(m[2]));
    const df = !isNull(E) && E.isDictionary() ? E.get('Differences') : null;
    if (!isNull(df)) { let c = 0; for (let i = 0; i < df.length; i++) { const x = df.get(i); if (x.isNumber()) c = x.asNumber(); else byCode.set(c++, uniOf(x.asName())); } }
    for (const [c, u] of byCode) if (u && !map.has(u) && (!ws || (ws[c - first] || 0) > 0)) map.set(u, c);
  }
  out.codes = map; out.embedded = embedded;
  out.width = c => ws && ws[c - first] !== undefined ? ws[c - first] / 1000 : null;
  return out;
}

function harvest(D, P) {
  if (P.fonts) return P.fonts;
  const found = new Map(), lines = [];
  const text = t => {
    let last = null;
    t.walk({
      showGlyph(font, trm, g, u) {
        if (g < 0) { if (last) last.r.gids.delete(last.u); return; }     // tail of a ligature: forget its head
        let r = found.get(font.pointer);
        if (!r) found.set(font.pointer, r = { name: font.getName(), font: new M.Font(font.pointer), gids: new Map(), bold: font.isBold(), ital: font.isItalic(), mono: font.isMono(), serif: font.isSerif() });
        last = null;
        if (u > 0 && !r.gids.has(u)) { r.gids.set(u, g); last = { r, u }; }
      }
    });
  };
  const thin = (path, stroke, ctm) => {
    if (lines.length > 4000) return;
    try { const b = path.getBounds(stroke, ctm); if (b[3] - b[1] < 2.2 && b[2] - b[0] > 3) lines.push(b); } catch { }
  };
  try {
    const dev = new M.Device({
      fillText: t => text(t), strokeText: t => text(t), clipText: t => text(t), ignoreText: t => text(t),
      fillPath: (p, eo, ctm) => thin(p, null, ctm), strokePath: (p, st, ctm) => thin(p, st, ctm)
    });
    P.page.run(dev, M.Matrix.identity); dev.close();
  } catch { }
  // Font dictionaries reachable from the page, including form XObjects.
  const dicts = [], seen = new Set();
  const scan = (res, depth) => {
    if (isNull(res) || depth > 4) return;
    const f = res.get('Font'), x = res.get('XObject');
    if (!isNull(f)) f.forEach(v => { const k = v.isIndirect() ? v.asIndirect() : 0; if (k && seen.has(k)) return; seen.add(k); try { const r = readFontDict(v); if (r) dicts.push({ ...r, num: k }); } catch { } });
    if (!isNull(x)) x.forEach(v => { const k = v.isIndirect() ? v.asIndirect() : 0; if (!k || seen.has('x' + k)) return; seen.add('x' + k); if (!isNull(v.get('Resources'))) scan(v.get('Resources'), depth + 1); });
  };
  try { scan(P.res, 0); } catch { }
  P.fonts = new Map(); P.byPtr = new Map(); P.rules = lines;
  for (const [ptr, r] of found) {
    let best = null, score = -1;
    for (const d of dicts) {
      if (d.name !== r.name) continue;
      let hit = 0; for (const u of r.gids.keys()) if (d.codes.has(u)) hit++;
      if (hit > score) { score = hit; best = d; }
    }
    const ok = best && best.codes.size && score >= r.gids.size * 0.9;
    const plain = r.name.replace(/^[A-Z]{6}\+/, '');
    const F = {
      id: plain + '@' + (best ? best.num : 'x' + P.fonts.size), name: plain, d: ok ? best : null, r,
      b: r.bold || /bold|black|heavy|semibold|demi|CMBX/i.test(plain), i: r.ital || /ital|obli|CMTI|CMSL/i.test(plain), fam: family(plain, r)
    };
    while (P.fonts.has(F.id)) F.id += '+';
    P.fonts.set(F.id, F); P.byPtr.set(ptr, F);
  }
  return P.fonts;
}

function family(name, r) {
  if (/calibri|carlito|editorsans|candara|corbel/i.test(name)) return 'carlito';
  if (/cour|mono|consol|menlo|typewriter|CMTT/i.test(name) || r?.mono) return 'mono';
  if (/arial|helv|sans|aptos|segoe|verdana|tahoma|inter|roboto|lato|gothic|franklin|univers|frutiger|myriad/i.test(name)) return 'sans';
  if (/times|georgia|garamond|cambria|serif|roman|minion|palatino|bookman|century|caslon|CMR|CMBX|CMTI|SFRM|LMRoman|Nimbus ?Rom/i.test(name) || r?.serif) return 'serif';
  return 'sans';
}

const B14 = { sans: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'], serif: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'], mono: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'] };
function famFont(fam, b, i) {
  const k = (b ? 1 : 0) + (i ? 2 : 0);
  if (fam === 'carlito' && !extra['carlito' + k]) fam = 'sans';
  const key = fam + k;
  return famFonts[key] ||= { key, font: fam === 'carlito' ? new M.Font('EditorSans' + ['', '-Bold', '-Italic', '-BoldItalic'][k], extra['carlito' + k]) : new M.Font(B14[fam][k]) };
}

// A "face" knows how to measure and write characters: an original font, or a substitute.
function origFace(P, id) {
  const F = P.fonts?.get(id); if (!F) return null;
  if (F.face !== undefined) return F.face;
  if (F.d) {
    const { d, r } = F, subset = /^[A-Z]{6}\+/.test(r.name) || d.embedded;
    const has = u => d.codes.has(u) && (!subset || r.gids.has(u) || d.width(d.codes.get(u)) !== 0);
    return F.face = {
      id, has, width: u => { const c = d.codes.get(u), w = c === undefined ? null : d.width(c); if (w) return w; const g = r.gids.get(u) ?? r.font.encodeCharacter(u); return g ? r.font.advanceGlyph(g) : 0.25; },
      hex: u => d.codes.get(u).toString(16).padStart(d.bytes * 2, '0'), dict: () => d.dict
    };
  }
  return F.face = null;
}
function subFace(D, fam, b, i) {
  const f = famFont(fam, b, i);
  return D.subs[f.key] ||= {
    id: f.key, has: u => f.font.encodeCharacter(u) > 0, width: u => { const g = f.font.encodeCharacter(u); return g ? f.font.advanceGlyph(g) : 0.5; },
    hex: u => f.font.encodeCharacter(u).toString(16).padStart(4, '0'), ref: null, dict() { return this.ref ||= D.doc.addFont(f.font); }
  };
}
function faces(D, P, st) {
  const list = [], F = st.f && P.fonts?.get(st.f);
  if (F && F.b === !!st.b && F.i === !!st.i) list.push(origFace(P, st.f));
  else if (F) {                                             // bold or italic switched: look for a sibling in the document
    const root = s => s.replace(/[-, ]?(PS)?(MT)?[-, ]?(regular|bold|italic|oblique|roman|semi|demi)+(MT)?/gi, '').replace(/MT$/, '');
    for (const G of P.fonts.values()) if (G.b === !!st.b && G.i === !!st.i && root(G.name) === root(F.name)) list.push(origFace(P, G.id));
  }
  for (const fam of [st.fam || 'sans', 'carlito', 'sans', 'serif']) list.push(subFace(D, fam, st.b, st.i));
  return list.filter(Boolean);
}

/* ---------------------------------------------------- finding editable text */

const rot = (u, v, [c, s]) => [u * c - v * s, u * s + v * c];
const unrot = (x, y, [c, s]) => [x * c + y * s, -x * s + y * c];

export function extract({ id, n }) {
  const D = docs.get(id), P = getPage(D, n);
  if (P.info) return P.info;
  harvest(D, P);
  const b = P.page.getBounds(), rows = [], imgs = [];
  let block = -1, dir = [1, 0], cur = null, prev = null, glyphs = 0;
  const st = P.page.toStructuredText('preserve-whitespace,preserve-images');
  st.walk({
    onImageBlock(box) { imgs.push(box); },
    beginTextBlock() { block++; cur = null; prev = null; },
    beginLine(box, w, d) { dir = Math.abs(d[1]) < 1e-3 && d[0] > 0 ? [1, 0] : [d[0], d[1]]; },
    onChar(c, o, font, size, q, col) {
      if (c === '\u0000' || c === '\ufffd' && !P.byPtr.has(font.pointer)) return;
      const [u, v] = unrot(o[0], o[1], dir), e = unrot(q[2], q[3], dir)[0], space = /\s/.test(c);
      if (!space) glyphs++;
      const near = cur && prev && cur.dir[0] === dir[0] && cur.dir[1] === dir[1];
      const same = near && Math.abs(v - prev.v) < 0.2 * size && u > prev.u - 0.3 * size;
      const script = near && !same && Math.abs(v - cur.v) < 0.5 * Math.max(size, prev.sz) && Math.min(size, prev.sz) < 0.85 * Math.max(size, prev.sz) && u - prev.e < 0.6 * size && u - prev.e > -0.35 * size;
      const back = near && !same && !script && Math.abs(v - cur.v) < 0.2 * size && u > prev.e - 0.35 * size;    // returning from a superscript
      if (!same && !script && !back) rows.push(cur = { block, dir, v, chars: [] });
      const F = P.byPtr.get(font.pointer);
      const ch = { c: space ? ' ' : c, u, v, e, sz: size, col: col.slice(0, 3).map(x => +x.toFixed(3)), F };
      cur.chars.push(ch); prev = ch;
    }
  });
  const units = buildUnits(rows, b, P);
  const area = (b[2] - b[0]) * (b[3] - b[1]);
  const cover = Math.max(0, ...imgs.map(i => (Math.min(i[2], b[2]) - Math.max(i[0], b[0])) * (Math.min(i[3], b[3]) - Math.max(i[1], b[1])) / area));
  // Text painted invisibly under a scan (someone else's OCR) can't be restyled in place, so offer recognition instead.
  const hidden = cover > 0.7 && glyphs > 0 && /(^|\s)3\s+Tr\b/.test(new TextDecoder('latin1').decode(P.body.subarray(0, 200000)));
  P.info = { units: hidden ? [] : units, scan: hidden || (glyphs < 12 && cover > 0.3), hidden, cover };
  return P.info;
}

function buildUnits(rows, bounds, P) {
  const segs = [];
  for (const row of rows) {
    const cs = row.chars;
    while (cs.length && cs[cs.length - 1].c === ' ') cs.pop();
    while (cs.length && cs[0].c === ' ') cs.shift();
    if (!cs.length) continue;
    const big = Math.max(...cs.filter(c => c.c !== ' ').map(c => c.sz)), main = cs.find(c => c.sz === big) || cs[0], base = main.v;
    let seg = null, last = null, pend = false;
    const gaps = []; { let l = null; for (const c of cs) { if (c.c === ' ') continue; if (l && c.u - l.e > 0.12 * big) gaps.push(c.u - l.e); l = c; } }
    const tight = Math.min(...gaps), split = g => g > 1.5 * big || (g > 0.7 * big && (gaps.length === 1 || g > 2.2 * tight));   // table cells sit closer than you'd think
    const start = () => segs.push(seg = { block: row.block, dir: row.dir, v: base, chars: [], sz: big });
    for (const c of cs) {
      if (c.c === ' ') { pend = true; continue; }
      if (last) {
        const gap = c.u - last.e;
        if (split(gap)) start();
        else if (pend || gap > 0.18 * big) seg.chars.push({ ...last, c: ' ', u: last.e, e: c.u });
      } else start();
      pend = false; seg.chars.push(c); last = c;
    }
  }
  for (const s of segs) { s.u0 = s.chars[0].u; s.u1 = s.chars[s.chars.length - 1].e; s.text = s.chars.map(c => c.c).join(''); }
  // Join wrapped lines into paragraphs.
  const groups = [], pw = bounds[2] - bounds[0];
  const eq = (a, b, t = 1.5) => Math.abs(a - b) < t;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]; let g = null;
    for (let k = groups.length - 1; k >= 0 && k >= groups.length - 8; k--) {
      const G = groups[k], p = G[G.length - 1];
      if (p.block !== s.block || p.dir[0] !== s.dir[0] || p.dir[1] !== s.dir[1]) continue;
      const step = s.v - p.v;
      if (Math.abs(s.sz - p.sz) > 0.06 * p.sz || step < 0.85 * p.sz || step > 1.95 * p.sz) continue;
      if (G.length > 1 && !eq(step, p.v - G[G.length - 2].v, 0.15 * p.sz)) continue;
      const L = G.length > 1 ? eq(s.u0, p.u0) : eq(s.u0, p.u0) || (s.u0 < p.u0 && p.u0 - s.u0 < 5 * p.sz && s.u1 > p.u0) || (s.u0 > p.u0 && s.u0 - p.u0 < 3 * p.sz && /^([•●▪–\-*]|\(?\w{1,3}[.)])\s/.test(p.text));
      const C = eq(s.u0 + s.u1, p.u0 + p.u1, 3), R = eq(s.u1, p.u1);
      if (!L && !C && !R) continue;
      if (!L && G.length > 1 && eq(p.u0, G[G.length - 2].u0) || !L && G.length === 1 && R && !C && s.u0 > p.u0 && s.u0 - p.u0 < 4 * p.sz) continue;   // an indent starts a new paragraph
      const mates = segs.filter(x => x.block === s.block && x.dir === s.dir || x.block === s.block && x.u0 < p.u1 && x.u1 > p.u0);
      const right = Math.max(...mates.map(x => x.u1)), first = s.text.split(' ')[0];
      const fw = s.chars[Math.min(first.length, s.chars.length) - 1].e - s.u0;
      const span = C && !L ? Math.max(...mates.map(x => x.u1 - x.u0)) : right - p.u0;
      if (p.u1 - p.u0 + 0.25 * s.sz + fw <= span - 0.02 * s.sz) continue;                          // that word would have fit: a deliberate break
      const prose = p.u1 - p.u0 > 0.45 * pw || /^[a-z(,;]/.test(s.text) || (mates.length > 3 && mates.filter(x => x.u1 > right - 0.14 * (right - p.u0)).length > mates.length * 0.55);
      if (!prose) continue;
      g = G; break;
    }
    if (g) g.push(s); else groups.push([s]);
  }
  const units = groups.map((G, k) => makeUnit(G, k, bounds, P));
  // Widen ragged paragraphs to their column, so edits wrap where the page wraps.
  for (const a of units) if (a.lines.length > 1 && a.align === 'left') for (const o of units) if (o !== a && o.lines.length > 1 && eq(o.box.u, a.box.u, 2) && o.box.w > a.box.w && o.box.w < a.box.w * 1.15) a.box.w = o.box.w;
  return units;
}

function makeUnit(G, k, bounds, P, src = 'pdf') {
  const dir = G[0].dir, styles = [], keyOf = new Map(), text = [], st = [], adv = [], lines = [];
  G.forEach((s, li) => {
    const a = text.length;
    for (let i = 1; i < s.chars.length; i++) {                 // a ligature arrives as one wide letter plus empty ones: share its width out
      if (s.chars[i].c === ' ' || s.chars[i].e - s.chars[i].u > 0.02 || !s.chars[i].F) continue;
      let h = i - 1, e = i; while (e + 1 < s.chars.length && s.chars[e + 1].c !== ' ' && s.chars[e + 1].e - s.chars[e + 1].u <= 0.02) e++;
      const run = s.chars.slice(h, e + 1), f = P && origFace(P, s.chars[h].F.id), w = run.map(c => f?.width(c.c.charCodeAt(0)) || 0.3), sum = w.reduce((x, y) => x + y), W = run[0].e - run[0].u; let u = run[0].u;
      run.forEach((c, j) => { c.u = u; u += W * w[j] / sum; c.e = u; }); i = e;
    }
    s.chars.forEach((c, i) => {
      const rise = Math.abs(s.v - c.v) > 0.08 * s.sz ? +(s.v - c.v).toFixed(2) : 0;
      const under = P?.rules?.some(b => dir[0] === 1 && b[1] > c.v && b[3] < c.v + 0.32 * c.sz && b[0] < c.u + 1 && b[2] > c.e - 1 && b[0] > s.u0 - 2 && b[2] < s.u1 + 2) || false;
      const F = c.F, o = { f: F && src === 'pdf' ? F.id : null, name: F?.name || '', fam: F?.fam || c.fam || 'sans', b: F ? F.b : !!c.b, i: F ? F.i : !!c.i, sz: +c.sz.toFixed(2), col: c.col, u: under, rs: rise };
      const key = JSON.stringify(o); let ix = keyOf.get(key);
      if (ix === undefined) { keyOf.set(key, ix = styles.length); styles.push(o); }
      const nx = s.chars[i + 1];
      text.push(c.c); st.push(ix); adv.push(+((nx ? nx.u : c.e) - c.u).toFixed(3));
    });
    lines.push({ s: a, e: text.length, u: s.u0, u1: s.u1, v: s.v });
    if (li < G.length - 1 && !(s.chars[s.chars.length - 1].c === '-' && /^[a-z]/.test(G[li + 1].text))) { text.push(' '); st.push(st[st.length - 1]); adv.push(0); }
  });
  const L = lines, u0 = Math.min(...L.map(l => l.u)), u1 = Math.max(...L.map(l => l.u1)), sz = Math.max(...G.map(s => s.sz));
  const near = (f, ls, t = 1.5) => ls.every(l => Math.abs(f(l) - f(ls[0])) < t);
  const lead = L.length > 1 ? (L[L.length - 1].v - L[0].v) / (L.length - 1) : sz * 1.2;
  let align = 'left', box = { u: u0, w: u1 - u0 + 0.6 };
  const horizontal = dir[0] > 0.98, m0 = bounds[0] + 18, m1 = bounds[2] - 18, mid = (bounds[0] + bounds[2]) / 2;
  if (L.length > 1) {
    const rest = L.slice(1), body = L.slice(0, -1);
    if (near(l => l.u, rest) && (L.length > 2 ? near(l => l.u1, body) : Math.abs(L[0].u1 - L[1].u1) < 1)) align = L.length > 2 ? 'justify' : 'left';
    else if (!near(l => l.u, L) && near(l => l.u + l.u1, L, 3)) align = 'center';
    else if (!near(l => l.u, L) && near(l => l.u1, L)) align = 'right';
  } else if (horizontal) {
    const c = (u0 + u1) / 2;
    if (Math.abs(c - mid) < 2 && u0 > m0 + 20) { align = 'center'; const h = Math.min(mid - m0, m1 - mid); box = { u: mid - h, w: 2 * h }; }
    else if (u0 > mid && bounds[2] - u1 < 0.17 * (bounds[2] - bounds[0]) && bounds[2] - u1 < u0 - bounds[0] - (bounds[2] - bounds[0]) * .5) { align = 'right'; box = { u: m0, w: u1 - m0 }; }
    else box = { u: u0, w: Math.max(u1 - u0 + 1, bounds[2] - Math.min(36, Math.max(12, u0)) - u0) };
  } else box = { u: u0, w: Math.max(u1 - u0, 5000) };
  return { id: (src === 'pdf' ? 'u' : 'r') + k, src, text: text.join(''), st, styles, adv, lines, box, align, lead: +lead.toFixed(3), sz, dir, rect: [u0, L[0].v - 0.82 * sz, u1, L[L.length - 1].v + 0.26 * sz] };
}

/* ------------------------------------------------------------------- layout */
// Lays an edited block out again. Lines nobody touched are reported as kept, and stay
// exactly as they are in the file; only changed or shifted lines are redrawn.

function layout(D, P, E, scale = 1) {
  const U = E.unit, t = [...E.text].length === E.text.length ? E.text : E.text.replace(/[\ud800-\udfff]/g, '?');
  const W = E.box.w, warn = new Set(), out = [], cache = new Map();
  const styleOf = i => E.styles[E.st[i]];
  // choose one face per word so a missing letter never leaves a mixed-font word
  const face = new Array(t.length);
  for (let i = 0; i < t.length;) {
    if (/\s/.test(t[i])) { i++; continue; }
    let j = i; while (j < t.length && !/\s/.test(t[j]) && E.st[j] === E.st[i]) j++;
    const S = styleOf(i), k = E.st[i]; let fs = cache.get(k); if (!fs) cache.set(k, fs = faces(D, P, S));
    const word = t.slice(i, j), us = [...word].map(c => c.codePointAt(0));
    let f = fs.find(x => us.every(u => x.has(u)));
    if (!f) { f = fs[0]; us.forEach(u => { if (!fs.some(x => x.has(u))) warn.add('missing:' + String.fromCodePoint(u)); }); }
    else if (S.f && fs[0] !== f && fs[0].hex) warn.add('substitute');
    for (; i < j; i++) face[i] = f.has(t.charCodeAt(i)) ? f : fs.find(x => x.has(t.charCodeAt(i))) || null;
  }
  for (let i = 0; i < t.length; i++) if (/\s/.test(t[i])) face[i] = (i && E.st[i - 1] === E.st[i] && face[i - 1]) || cache.get(E.st[i])?.[0] || (cache.set(E.st[i], faces(D, P, styleOf(i))), cache.get(E.st[i])[0]);
  const lineOf = U.lines, nat = i => { const S = styleOf(i); return (face[i] ? face[i].width(/\s/.test(t[i]) ? 32 : t.charCodeAt(i)) : 0.5) * S.sz * scale; };
  const sameStyle = i => { const o = E.o[i]; if (o < 0) return false; const a = U.styles[U.st[o]], b = styleOf(i); return a === b || JSON.stringify(a) === JSON.stringify(b); };
  // original spacing between neighbouring letters carries the document's kerning and tracking
  const sp = []; for (const l of U.lines) for (let i = l.s; i < l.e - 1; i++) if (U.text[i] === ' ') sp.push(U.adv[i] / U.styles[U.st[i]].sz);
  sp.sort((a, b) => a - b); const med = sp.length && E.align !== 'justify' ? sp[sp.length >> 1] : 0;
  const adv = i => {
    if (t[i] === '\n') return 0;
    const S = styleOf(i);
    if (/\s/.test(t[i])) return med ? med * S.sz * scale : nat(i) || 0.25 * S.sz * scale;
    const o = E.o[i];
    if (scale === 1 && U.src === 'pdf' && o >= 0 && E.o[i + 1] === o + 1 && U.text[o + 1] !== ' ' && sameStyle(i) && lineOf.some(l => o >= l.s && o + 1 < l.e)) return U.adv[o];
    return nat(i);
  };
  const vOf = k => { const L = U.lines; if (!L.length) return E.v + k * E.lead * scale; const d = E.v - L[0].v; return d + (k < L.length && scale === 1 && E.lead === U.lead ? L[k].v : (k < L.length && E.lead === U.lead && scale === 1 ? L[k].v : L[0].v + k * E.lead * scale)); };
  const du = E.box.u - U.box.u, moved = Math.abs(du) > 0.01 || U.lines.length && Math.abs(E.v - U.lines[0].v) > 0.01;
  const sameBox = Math.abs(W - U.box.w) < 0.01 && E.align === U.align && scale === 1;
  let i = 0, k = 0;
  while (i <= t.length) {
    if (i === t.length) { if (!t.length || t[i - 1] === '\n') out.push({ s: i, e: i, k: k++, hard: true }); break; }
    let e = -1, orig = -1;
    if (sameBox && E.o[i] >= 0) {
      const li = U.lines.findIndex(l => l.s === E.o[i]);
      if (li >= 0) {
        const l = U.lines[li], n = l.e - l.s; let ok = i + n <= t.length;
        for (let j = 0; ok && j < n; j++) ok = E.o[i + j] === l.s + j && sameStyle(i + j) && t[i + j] === U.text[l.s + j];
        const nx = i + n;
        if (ok && nx < t.length && t[nx] !== '\n') { const next = t[nx] === ' ' ? nx + 1 : nx; ok = next >= t.length || (li + 1 < U.lines.length && E.o[next] === U.lines[li + 1].s) || t[next] === '\n';
          if (!ok && t[nx] === ' ') { let w = adv(nx), j = next; while (j < t.length && !/\s/.test(t[j])) w += adv(j++); ok = l.u1 - U.box.u + w > W + 0.5; } }   // the changed word after it still doesn't fit here
        if (ok) { e = nx; orig = li; }
      }
    }
    const first = k === 0 || t[i - 1] === '\n', ind = first && U.lines.length > 1 && E.align !== 'center' && E.align !== 'right' ? U.lines[0].u - U.lines[1].u : 0;
    const base = U.lines.length > 1 ? Math.min(...U.lines.slice(1).map(l => l.u)) - U.box.u : 0;
    const left = Math.max(0, E.align === 'center' || E.align === 'right' ? 0 : base + ind);
    if (e < 0) {
      let w = 0, brk = -1, j = i;
      for (; j < t.length && t[j] !== '\n'; j++) {
        if (t[j] === ' ') brk = j;
        w += adv(j);
        if (t[j] !== ' ' && w > W - left + 0.5) break;
        if (t[j] === '-' && j > i) brk = j + 1;
      }
      e = j >= t.length || t[j] === '\n' ? j : brk > i ? brk : Math.max(j, i + 1);
    }
    let end = e; while (end > i && t[end - 1] === ' ' && orig < 0) end--;
    const hard = e >= t.length || t[e] === '\n';
    out.push({ s: i, e: end, k, orig, left, hard });
    i = e; if (t[i] === '\n') { i++; if (i === t.length) { out.push({ s: i, e: i, k: k + 1, hard: true }); break; } } else while (t[i] === ' ') i++;
    k++;
  }
  // place glyphs
  let u0 = Infinity, u1 = -Infinity, bottom = -Infinity, top = Infinity;
  for (const L of out) {
    L.v = vOf(L.k); L.g = [];
    const O = L.orig >= 0 ? U.lines[L.orig] : null;
    L.kept = !!O && L.orig === L.k && !moved && U.src !== 'new';
    const a = []; let w = 0;
    for (let j = L.s; j < L.e; j++) { a.push(O && U.src === 'pdf' ? U.adv[E.o[j]] : adv(j)); w += a[a.length - 1]; }
    let u = E.box.u + (L.left || 0), sz = 0;
    if (O) u = O.u + du;
    else if (E.align === 'center') u = E.box.u + (W - w) / 2;
    else if (E.align === 'right') u = E.box.u + W - w;
    else if (E.align === 'justify' && !L.hard) {
      const gaps = []; for (let j = L.s; j < L.e; j++) if (t[j] === ' ') gaps.push(j - L.s);
      const x = gaps.length ? (W - (L.left || 0) - 0.6 - w) / gaps.length : 0;
      if (x > -1.2 && x < 14) { gaps.forEach(g => a[g] += x); w += x * gaps.length; }
    }
    L.u = u; L.u1 = u + w;
    for (let j = L.s; j < L.e; j++) { const S = styleOf(j); sz = Math.max(sz, S.sz * scale); L.g.push({ c: t[j], u, w: a[j - L.s], S, f: face[j], i: j }); u += a[j - L.s]; }
    L.sz = sz || (E.styles[E.st[0]]?.sz || 12) * scale;
    u0 = Math.min(u0, L.u); u1 = Math.max(u1, L.u1); top = Math.min(top, L.v - 0.82 * L.sz); bottom = Math.max(bottom, L.v + 0.26 * L.sz);
  }
  return { lines: out, warn: [...warn], scale, rect: [u0, top, u1, bottom], over: u1 > E.box.u + W + 2 };
}

function fitLayout(D, P, E) {
  let r = layout(D, P, E);
  if (!E.fit || !E.unit.lines.length) return r;
  const H = E.unit.lines.length, w = E.unit.rect[2] - E.unit.rect[0], ok = r => (E.unit.lines.length > 1 ? r.lines[r.lines.length - 1].v <= E.v + (H - 1) * E.unit.lead + 0.5 : r.lines.length === 1 && r.rect[2] - r.rect[0] <= w * 1.01 + 0.5);
  for (let s = 0.98; !ok(r) && s > 0.5; s -= 0.02) r = layout(D, P, E, s);
  return r;
}

/* ------------------------------------------------------------- form fields */
// Fields are found through the page's widgets. A field that appears in several places shares one name and one value.

const walkUp = (o, key) => { for (let k = 0; !isNull(o) && k < 12; k++, o = o.get('Parent')) { const v = o.get(key); if (!isNull(v)) return v; } return null; };
const onState = o => { const n = o.get('AP', 'N'); let on = null; if (!isNull(n) && n.isDictionary() && !n.isStream()) n.forEach((v, k) => { if (k !== 'Off' && on === null) on = k; }); return on; };
const isOn = o => { const a = o.get('AS'); return !isNull(a) && a.isName() && a.asName() !== 'Off'; };
const nameOf = (w, o) => w.getName() || '#' + o.asIndirect();

export function fields({ id }) {
  const D = docs.get(id), root = D.doc.getTrailer().get('Root'), form = root.get('AcroForm'), out = { pages: [], values: {}, count: 0, signed: false, xfa: false };
  const total = D.doc.countPages(); for (let n = 0; n < total; n++) out.pages.push([]);
  if (isNull(form)) return out;
  for (let n = 0; n < total; n++) {
    const an = D.doc.findPage(n).get('Annots'); if (isNull(an) || !an.length) continue;
    const page = D.doc.loadPage(n);
    for (const w of page.getWidgets()) try {
      const o = w.getObject(), type = w.getFieldType(), name = nameOf(w, o), flag = isNull(o.get('F')) ? 0 : o.get('F').asNumber();
      if (type === 'signature') { if (walkUp(o, 'V')) { out.signed = true; continue; } }
      if (type === 'button' || type === 'widget' || flag & 2 || flag & 32) continue;               // push buttons and hidden fields
      const f = { id: o.asIndirect() || out.count, name, label: w.getLabel() || name, type, rect: w.getBounds().map(v => +v.toFixed(2)), ro: w.isReadOnly(), req: !!(w.getFieldFlags() & 2) };
      if (type === 'text') { const ml = walkUp(o, 'MaxLen'); Object.assign(f, { multi: w.isMultiline(), comb: w.isComb(), pw: w.isPassword(), max: ml ? ml.asNumber() : 0 }); }
      if (w.isChoice()) { const v = w.getOptions(true), t = w.getOptions(false); f.opts = v.map((x, i) => [x, t[i] || x]); f.free = !!(w.getFieldFlags() & 1 << 18); }
      if (type === 'checkbox' || type === 'radiobutton') { f.on = onState(o) || 'Yes'; f.stay = type === 'radiobutton' && !!(w.getFieldFlags() & 1 << 14); if (isOn(o)) out.values[name] = o.get('AS').asName(); else out.values[name] ??= 'Off'; }
      else out.values[name] ??= w.getValue() || '';
      const aa = o.get('AA', 'C'); if (!isNull(aa)) f.calc = true;
      out.pages[n].push(f); out.count++;
    } catch { }
    page.destroy();
  }
  drawValues(D); dropBlankSignatures(D);                     // on screen only: MuPDF paints a SIGN tag in them. Saving starts from the original file.
  const nr = root.get('NeedsRendering'); out.xfa = !isNull(form.get('XFA')) && (!out.count || !isNull(nr) && nr.asBoolean());
  return out;
}

// Some programs save field values without drawing them and ask the reader to do it (NeedAppearances).
function drawValues(D) {
  const form = D.doc.getTrailer().get('Root', 'AcroForm'); if (isNull(form)) return; const na = form.get('NeedAppearances'); if (isNull(na) || !na.asBoolean()) return;
  for (let n = 0, k = D.doc.countPages(); n < k; n++) {
    const an = D.doc.findPage(n).get('Annots'); if (isNull(an) || !an.length) continue; const page = D.doc.loadPage(n), lists = [];
    for (const w of page.getWidgets()) try { const v = w.getValue(); if (!v || !(w.isText() || w.isChoice())) continue; if (w.isText()) w.setTextValue(v); else { w.setChoiceValue(v); lists.push([w, w.getObject(), v]); } w.update(); } catch { }
    page.update(); for (const [w, o, v] of lists) try { showChoice(D, w, o, v); } catch { }
    page.destroy();
  }
}

function fillFields(D, P, wanted) {
  const was = P.filled || new Map(); P.filled = new Map(); D.first ||= new Map(); const lists = [];
  for (const w of P.page.getWidgets()) try {
    const o = w.getObject(), name = nameOf(w, o), type = w.getFieldType(), box = type === 'checkbox' || type === 'radiobutton';
    if (!wanted.has(name) && !was.has(name)) continue;
    if (!D.first.has(name) || box && isOn(o) && !was.has(name)) D.first.set(name, box ? (isOn(o) ? o.get('AS').asName() : 'Off') : w.getValue() || '');
    const v = wanted.has(name) ? wanted.get(name) : D.first.get(name);
    if (wanted.has(name)) P.filled.set(name, v);
    if (box) {
      const on = v !== 'Off' && (onState(o) || 'Yes') === v; o.put('AS', D.doc.newName(on ? v : 'Off'));
      let top = o; while (isNull(top.get('T')) && !isNull(top.get('Parent'))) top = top.get('Parent'); top.put('V', D.doc.newName(v));
    } else if (type === 'text') w.setTextValue(v); else if (w.isChoice()) w.setChoiceValue(v);
    w.update();
    if (w.isChoice()) lists.push([w, o, v]);
  } catch { }
  P.page.update();
  for (const [w, o, v] of lists) try { showChoice(D, w, o, v); } catch { }
}
// The stored index must agree with the value, and a list box needs its chosen row marked (and scrolled into view).
function showChoice(D, w, o, v) {
  let top = o; while (isNull(top.get('T')) && !isNull(top.get('Parent'))) top = top.get('Parent');
  const at = Math.max(w.getOptions(true).indexOf(v), w.getOptions(false).indexOf(v)); for (const x of [o, top]) { x.delete('I'); x.delete('TI'); }
  if (!w.isListBox() || at < 0) return; const ix = D.doc.newArray(); ix.push(at); top.put('I', ix);
  const ap = o.get('AP', 'N'), box = ap.get('BBox').asJS(), t = ap.readStream().asString(), m = /BT\n([\s\S]*?)(-?[\d.]+) (-?[\d.]+) Td\n0 (-[\d.]+) Td/.exec(t); if (!m) return;
  const lead = -m[4], rows = Math.max(1, Math.floor((box[3] - 2) / lead)), skip = Math.max(0, at - rows + 1), y0 = +m[3] + skip * lead; if (skip) top.put('TI', skip);
  ap.writeStream(t.replace(m[0], `.6 .757 .855 rg\n1 ${N(y0 - lead * (at + 1.22))} ${N(box[2] - 2)} ${N(lead)} re\nf\n` + m[0].replace(`${m[2]} ${m[3]} Td`, `${m[2]} ${N(y0)} Td`)));
}

/* ----------------------------------------------------------- applying edits */

const rgb = c => c.map(x => N(x)).join(' ');
const quadOf = (u0, v0, u1, v1, d) => [...rot(u0, v0, d), ...rot(u1, v0, d), ...rot(u0, v1, d), ...rot(u1, v1, d)];
const poly = q => `${N(q[0])} ${N(q[1])} m ${N(q[2])} ${N(q[3])} l ${N(q[6])} ${N(q[7])} l ${N(q[4])} ${N(q[5])} l h`;

function textOps(L, dir, use, boxes = []) {
  let s = ''; const [c, sn] = dir, g = L.g;
  if (boxes.length) for (const x of g) {                    // never write letters under a redaction box
    if (!x.f) continue; const z = x.S.sz * L.scale, v = L.v - (x.S.rs || 0) * L.scale, q = quadOf(x.u + x.w * 0.15, v - 0.6 * z, x.u + x.w * 0.85, v - 0.05 * z, dir), X = [q[0], q[2], q[4], q[6]], Y = [q[1], q[3], q[5], q[7]];
    if (boxes.some(b => Math.min(...X) < b[2] && Math.max(...X) > b[0] && Math.min(...Y) < b[3] && Math.max(...Y) > b[1])) x.f = null;
  }
  for (let i = 0; i < g.length;) {
    if (!g[i].f) { i++; continue; }
    let j = i, body = '', hex = '';
    const S = g[i].S, f = g[i].f, size = S.sz * L.scale, start = g[i].u;
    for (; j < g.length && g[j].S === S && g[j].f === f; j++) {
      const sp = /\s/.test(g[j].c), u = sp ? 32 : g[j].c.charCodeAt(0);
      if (f.has(u)) { hex += f.hex(u); const adj = (f.width(u) * size - g[j].w) / size * 1000; if (Math.abs(adj) > 0.4) { body += `<${hex}> ${N(adj)} `; hex = ''; } }
      else { if (hex) body += `<${hex}> `; hex = ''; body += `${N(-g[j].w / size * 1000)} `; }
    }
    if (hex) body += `<${hex}>`;
    const [x, y] = rot(start, L.v - (S.rs || 0) * L.scale, dir);
    s += `BT /${use(f)} ${N(size)} Tf ${rgb(S.col)} rg ${N(c)} ${N(sn)} ${N(sn)} ${N(-c)} ${N(x)} ${N(y)} Tm [${body}] TJ ET\n`;
    if (S.u) { const e = g[j - 1]; s += `${rgb(S.col)} rg ${poly(quadOf(start, L.v + 0.1 * size, e.u + e.w, L.v + 0.1 * size + Math.max(0.5, size * 0.055), dir))} f\n`; }
    i = j;
  }
  return s;
}

function apply(D, n, edits, opt = {}) {
  const P = getPage(D, n), doc = D.doc, info = [];
  harvest(D, P);
  const strips = [], covers = [], boxes = edits.filter(E => E.kind === 'redact').map(E => E.rect);
  let ops = '', marks = '';
  const fontRes = new Map(), use = f => { if (!fontRes.has(f)) fontRes.set(f, 'EdF' + fontRes.size); return fontRes.get(f); };
  for (const E of edits) {
    if (E.kind === 'text') {
      const U = E.unit, r = E.del ? { lines: [], warn: [], rect: null } : fitLayout(D, P, E);
      const kept = new Set(r.lines.filter(l => l.kept).map(l => l.k));
      U.lines.forEach((l, k) => {
        if (kept.has(k)) return;
        if (U.src === 'ocr') { const p = 0.07 * U.sz, c = { u0: l.u - p, v0: l.v - l.up - p, u1: l.u1 + p, v1: l.v + l.dn + p, dir: U.dir, bg: l.bg }; c.q = quadOf(c.u0, c.v0, c.u1, c.v1, U.dir); covers.push(c); return; }
        for (let a = l.s, u = l.u; a < l.e;) {                       // one thin strip per run, through the middle of its letters
          let b = a, w = 0; while (b < l.e && U.st[b] === U.st[a]) w += U.adv[b++];
          const S = U.styles[U.st[a]], v = l.v - (S.rs || 0);
          strips.push(quadOf(u + 0.02 * S.sz, v - 0.34 * S.sz, u + w - 0.02 * S.sz, v - 0.14 * S.sz, U.dir));
          if (S.u) strips.push(quadOf(u - 3, v + 0.02 * S.sz, u + w + 3, v + 0.34 * S.sz, U.dir));
          u += w; a = b;
        }
      });
      for (const L of r.lines) if (!L.kept) { L.scale = r.scale; ops += textOps(L, U.dir, use, boxes); }
      info.push({ id: E.id, rect: r.rect, warn: r.warn, over: r.over, scale: r.scale, lines: r.lines.length, fonts: 0 });
    } else if (E.kind === 'redact') { const [a, b, c, d] = E.rect, q = [a, b, c, b, a, d, c, d]; marks += `${rgb(E.col)} rg ${poly(q)} f\n`; }
    else if (E.kind === 'mark') marks += `/EdM gs ${rgb(E.col)} rg ${E.rects.map(([a, b, c, d]) => poly([a, b, c, b, a, d, c, d])).join(' ')} f /EdN gs\n`;
    else if (E.kind === 'ink') marks += `1 J 1 j ${N(E.w)} w ${rgb(E.col)} RG ${E.strokes.map(inkPath).join(' ')} S\n`;
  }
  // 1. remove what was edited or redacted (cached: typing only changes step 2)
  const full = edits.filter(E => E.kind === 'redact').map(E => { const [a, b, c, d] = E.rect; return [a, b, c, b, a, d, c, d]; });
  const key = JSON.stringify([strips, full, opt.final ? covers.map(c => c.q) : 0]); let scrubbed = false;
  if (!P.stream) { P.stream = doc.addStream('', {}); }
  const wanted = new Map(edits.filter(E => E.kind === 'field').map(E => [E.name, E.value])), fkey = JSON.stringify([...wanted]);
  if ((P.fkey || '[]') !== fkey) {                           // put the page's fields back, then fill them in
    setAnnots(D, P); P.page.destroy(); P.page = doc.loadPage(n); fillFields(D, P, wanted); P.fkey = fkey; P.clean = null;
  }
  if (P.clean?.key !== key) {
    P.stream.writeStream(P.body); P.obj.put('Contents', P.stream); P.obj.put('Resources', P.res); setAnnots(D, P);
    P.page.destroy(); P.page = doc.loadPage(n);
    if (strips.length) { redact(P, strips, 0, 1, 0); setAnnots(D, P); P.page.destroy(); P.page = doc.loadPage(n); }      // rewording a link's text keeps the link
    if (full.length) { redact(P, full, opt.final ? 2 : 0, 1, 0); dropAnnots(D, P, boxes, opt.final); P.page.destroy(); P.page = doc.loadPage(n); }
    if (opt.final && covers.length) {
      try { scrubbed = scrubImages(D, P, covers); } catch { }
      if (!scrubbed) redact(P, covers.map(c => quadOf(c.u0, c.v0 + (c.v1 - c.v0) * 0.35, c.u1, c.v0 + (c.v1 - c.v0) * 0.6, c.dir)), 2, 0, 1);
    }
    P.clean = { key, body: strips.length || full.length || (opt.final && covers.length) ? readContents(P.obj) : P.body, res: P.obj.getInheritable('Resources') };
    if (isNull(P.clean.res)) P.clean.res = P.res;
    if (full.length && opt.final) P.clean.body = dropSpoken(P.clean.body);
  }
  // 2. draw the replacement
  const res = doc.newDictionary(), copy = (from, to) => { if (!isNull(from)) from.forEach((v, k) => to.put(k, v)); };
  copy(P.clean.res, res);
  const fd = doc.newDictionary(); copy(P.clean.res.get('Font'), fd); for (const [f, name] of fontRes) fd.put(name, f.dict()); res.put('Font', fd);
  const gs = doc.newDictionary(); copy(P.clean.res.get('ExtGState'), gs); gs.put('EdM', { Type: 'ExtGState', BM: 'Multiply', ca: 1 }); gs.put('EdN', { Type: 'ExtGState', BM: 'Normal', ca: 1 }); res.put('ExtGState', gs);
  const m = M.Matrix.invert(P.page.getTransform());
  let cover = '';
  if (covers.length && !scrubbed) {
    const xo = doc.newDictionary(); copy(P.clean.res.get('XObject'), xo); res.put('XObject', xo);
    covers.forEach((c, i) => { const w = c.u1 - c.u0, h = c.v1 - c.v0, [x, y] = rot(c.u0, c.v1, c.dir), [a, b] = c.dir; xo.put('EdP' + i, patchImage(D, c)); cover += `q ${N(w * a)} ${N(w * b)} ${N(h * b)} ${N(-h * a)} ${N(x)} ${N(y)} cm /EdP${i} Do Q\n`; });
  }
  const layer = cover + ops + marks + (opt.hiddenText ? hiddenOps(D, P, opt.hiddenText, use, fd) : '');
  P.stream.writeStream(layer ? join([enc('q\n'), P.clean.body, enc(`\nQ\nq ${m.map(N).join(' ')} cm\n${layer}Q\n`)]) : P.clean.body);
  P.obj.put('Contents', P.stream); P.obj.put('Resources', res);
  return info;
}

function setAnnots(D, P) {
  if (!P.annots.length) { P.obj.delete('Annots'); return; }
  const a = D.doc.newArray(); P.annots.forEach(o => a.push(o)); P.obj.put('Annots', a);
}
// Form fields, links and comments sit above the page, so a redaction has to remove them separately.
function dropAnnots(D, P, boxes, final) {
  const inv = M.Matrix.invert(P.page.getTransform()), rs = boxes.map(b => M.Rect.transform(b, inv)), an = P.obj.get('Annots'), keep = D.doc.newArray();
  const root = D.doc.getTrailer().get('Root'), form = root.get('AcroForm'), gone = new Set();
  if (!isNull(an)) for (let i = 0; i < an.length; i++) {
    const a = an.get(i), r = a.get('Rect'); let hit = false;
    if (!isNull(r)) { const q = r.asJS(), b = [Math.min(q[0], q[2]), Math.min(q[1], q[3]), Math.max(q[0], q[2]), Math.max(q[1], q[3])]; hit = rs.some(x => Math.min(x[2], b[2]) - Math.max(x[0], b[0]) > 0.5 && Math.min(x[3], b[3]) - Math.max(x[1], b[1]) > 0.5); }
    if (!hit) { keep.push(a); continue; }
    if (!final) continue;
    if (a.isIndirect()) gone.add(a.asIndirect());
    for (let o = a, k = 0; !isNull(o) && k < 8; o = o.get('Parent'), k++) for (const key of ['V', 'DV', 'RV', 'AP', 'Contents', 'RC', 'TU', 'MK']) o.delete(key);
  }
  P.obj.put('Annots', keep);
  if (!final) return;
  const prune = arr => { if (isNull(arr)) return; for (let i = arr.length - 1; i >= 0; i--) { const f = arr.get(i); if (f.isIndirect() && gone.has(f.asIndirect())) arr.delete(i); else prune(f.get('Kids')); } };
  if (!isNull(form)) { prune(form.get('Fields')); form.delete('XFA'); }
  for (const key of ['StructTreeRoot', 'MarkInfo']) root.delete(key);        // tags can repeat the words that were blacked out
}
// Hidden stand-in text (ActualText, Alt) in the page's own instructions can repeat redacted words too.
const dropSpoken = b => { let t = ''; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode(...b.subarray(i, i + 8192)); if (!/\/(ActualText|Alt|E)\b/.test(t)) return b; const o = t.replace(/\/(ActualText|Alt|E)\s*(\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|<[0-9A-Fa-f\s]*>)/g, ''); return Uint8Array.from(o, c => c.charCodeAt(0)); };
function redact(P, quads, img, line, text) {
  for (const q of quads) { const a = P.page.createAnnotation('Redact'); a.setRect([Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])]); a.setQuadPoints([q]); }
  P.page.applyRedactions(false, img, line, text);
}
function inkPath(p) {
  if (p.length === 1) return `${N(p[0][0])} ${N(p[0][1])} m ${N(p[0][0] + 0.01)} ${N(p[0][1])} l`;
  let s = `${N(p[0][0])} ${N(p[0][1])} m`;
  for (let i = 1; i < p.length; i++) {
    const a = p[i - 1], b = p[i], z = p[i - 2] || a, y = p[i + 1] || b;
    s += ` ${N(a[0] + (b[0] - z[0]) / 6)} ${N(a[1] + (b[1] - z[1]) / 6)} ${N(b[0] - (y[0] - a[0]) / 6)} ${N(b[1] - (y[1] - a[1]) / 6)} ${N(b[0])} ${N(b[1])} c`;
  }
  return s;
}
// Recognized words become an invisible text layer, so a saved scan can be searched and copied from.
function hiddenOps(D, P, words, use, fd) {
  const f = subFace(D, 'sans', false, false); let s = '';
  for (const w of words) {
    const t = [...w.t].filter(c => f.has(c.codePointAt(0))); if (!t.length) continue;
    const nat = t.reduce((a, c) => a + f.width(c.codePointAt(0)), 0) * w.sz; if (nat <= 0) continue;
    const [x, y] = rot(w.u, w.v, w.dir), [c, sn] = w.dir;
    s += `BT 3 Tr /${use(f)} ${N(w.sz)} Tf ${N((w.w / nat) * 100)} Tz ${N(c)} ${N(sn)} ${N(sn)} ${N(-c)} ${N(x)} ${N(y)} Tm <${t.map(c => f.hex(c.codePointAt(0))).join('')}> Tj ET\n`;
  }
  fd.put(use(f), f.dict());
  return s;
}

/* ---------------------------------------------------------------- rendering */

function pixels(page, scale, r = 0) {
  const b = page.getBounds(), turn = M.Matrix.rotate(r);
  let m = M.Matrix.concat(M.Matrix.scale(scale, scale), turn);
  const box = M.Rect.transform(b, m); m = M.Matrix.concat(m, M.Matrix.translate(-box[0], -box[1]));
  const w = Math.max(1, Math.round(box[2] - box[0])), h = Math.max(1, Math.round(box[3] - box[1]));
  const pm = new M.Pixmap(M.ColorSpace.DeviceRGB, [0, 0, w, h], true); pm.clear(255);
  const dev = new M.DrawDevice(M.Matrix.identity, pm); page.run(dev, m); dev.close(); dev.destroy();
  const data = pm.getPixels().slice(); pm.destroy();
  return { w, h, data, m };
}

export function render({ id, n, edits = [], scale }) {
  const D = docs.get(id), P = getPage(D, n), info = edits.length || P.clean ? apply(D, n, edits) : [];
  const { w, h, data } = pixels(P.page, scale);
  return { w, h, data: data.buffer, info };
}

/* -------------------------------------------------- recognition (OCR) results */

// Gives the recognizer a picture of the page and remembers it for colour sampling.
export function ocrImage({ id, n, r = 0 }) {
  const D = docs.get(id), P = getPage(D, n), b = P.page.getBounds(), long = Math.max(b[2] - b[0], b[3] - b[1]);
  const scale = Math.min(300 / 72, 3600 / long), px = pixels(P.page, scale, r);
  P.ocr = { ...px, r };
  const clean = px.data.slice(); dropRules(clean, px.w, px.h, scale * 72);
  return { w: px.w, h: px.h, data: clean.buffer };
}

// Table borders confuse the recognizer; paint out long thin dark runs in its copy of the page.
function dropRules(d, w, h, dpi) {
  const long = dpi * 0.42 | 0, thick = Math.max(6, dpi / 24 | 0), g = new Uint8Array(w * h), kill = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11 < 165 ? 1 : 0;
  const pass = (n, m, step, side) => {                       // n lines of m pixels; step walks along, side walks across
    for (let a = 0; a < n; a++) for (let b = 0; b < m;) {
      const at = a * side; if (!g[at + b * step]) { b++; continue; }
      let e = b; while (e < m && g[at + e * step]) e++;
      if (e - b >= long) {
        let fat = 0; for (let q = 1; q < 6; q++) { const p = at + (b + ((e - b) * q / 6 | 0)) * step; let t = 1; for (let k = 1; k <= thick && a + k < n && g[p + k * side]; k++) t++; for (let k = 1; k <= thick && a - k >= 0 && g[p - k * side]; k++) t++; if (t > thick) fat++; }
        if (fat < 2) for (let q = b; q < e; q++) for (let k = -4; k <= 4; k++) if (a + k >= 0 && a + k < n) kill[at + q * step + k * side] = 1;
      }
      b = e;
    }
  };
  pass(h, w, 1, w); pass(w, h, w, 1);
  const tail = (n, m, step, side) => {                       // stubs left where a slightly tilted rule steps sideways
    for (let a = 6; a < n - 6; a++) for (let b = 0; b < m;) {
      const at = a * side; if (!g[at + b * step] || kill[at + b * step]) { b++; continue; }
      let e = b; while (e < m && g[at + e * step]) e++;
      if (e - b > dpi * 0.07) { const p = [0.1, 0.5, 0.9].map(q => at + (b + ((e - b) * q | 0)) * step); if (p.some(p => [-6, -5, -4, -3, 3, 4, 5, 6].some(k => kill[p + k * side])) || kill[at + Math.max(0, b - 3) * step] || kill[at + Math.min(m - 1, e + 3) * step]) for (let q = b; q < e; q++) for (let k = -3; k <= 3; k++) kill[at + q * step + k * side] = 1; }
      b = e;
    }
  };
  tail(w, h, w, 1); tail(h, w, 1, w);
  for (let j = 0, i = 0; j < kill.length; j++, i += 4) if (kill[j]) d[i] = d[i + 1] = d[i + 2] = 255;
}

export function ocrUnits({ id, n, lines }) {
  const D = docs.get(id), P = getPage(D, n), O = P.ocr, inv = M.Matrix.invert(O.m), at = (x, y) => [x * inv[0] + y * inv[2] + inv[4], x * inv[1] + y * inv[3] + inv[5]];
  const k = Math.hypot(inv[0], inv[1]);
  const scrub = w => ({ ...w, t: w.t.replace(/^[|\]\[_¦]+|[|\]\[_¦]+$/g, '') });
  lines = lines.map(l => ({ ...l, words: l.words.map(scrub).filter(w => w.t).filter(w => w.conf > 25 && /[\p{L}\p{N}$%&@#•]/u.test(w.t)  || w.conf > 60) })).filter(l => l.words.length && l.words.reduce((a, w) => a + w.conf, 0) / l.words.length > 40);
  lines.sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1);
  // stack lines into blocks: close together vertically, overlapping horizontally, similar height
  lines.forEach((l, i) => {
    l.block = i;
    for (let j = i - 1; j >= 0; j--) {
      const p = lines[j], H = Math.max(p.y1 - p.y0, l.y1 - l.y0), over = Math.min(p.x1, l.x1) - Math.max(p.x0, l.x0);
      if (l.y0 - p.y0 > 0.5 * H && l.y0 - p.y1 < 0.55 * H && over > 0.4 * Math.min(p.x1 - p.x0, l.x1 - l.x0) && Math.min(p.y1 - p.y0, l.y1 - l.y0) > 0.55 * H) { l.block = p.block; break; }
    }
  });
  if (!lines.length) return { units: [], words: [] };
  for (const l of lines) { l.x0 = l.words[0].x0; l.x1 = l.words[l.words.length - 1].x1; l.y0 = Math.min(...l.words.map(w => w.y0)); l.y1 = Math.max(...l.words.map(w => w.y1)); }
  for (const l of lines) {
    const w = l.words[l.words.length - 1], H = l.y1 - l.y0, by = l.by1, d = O.data; if (!/[a-z]$/.test(w.t)) continue;
    let lo = 0, hi = 0, xe = 0; const t = sample(O, l), cut = (t.bg[0] + t.fg[0]) / 2 * 255; if (t.bg[0] < t.fg[0]) continue;
    for (let y = Math.max(0, l.y0 | 0); y < Math.min(O.h, l.y1 + 2); y++) for (let x = (w.x1 | 0) + 2; x < Math.min(O.w, w.x1 + H * 0.4); x++) if (d[(y * O.w + x) * 4] < cut) { if (y > by - H * 0.22) { lo++; xe = Math.max(xe, x); } else hi++; }
    if (hi < 2 && lo > H * H * 0.003 && lo < H * H * 0.05) { w.t += '.'; w.x1 = l.x1 = xe + 1; }
  }
  // one skew angle for the page: the median slope of the longer baselines
  const slopes = lines.filter(l => l.x1 - l.x0 > O.w * 0.12).map(l => Math.atan2(l.by1 - l.by0, l.x1 - l.x0)).sort((a, b) => a - b);
  let skew = slopes.length ? slopes[slopes.length >> 1] : 0; if (Math.abs(skew) > 0.12 || Math.abs(skew) < 0.0015) skew = 0;
  const a = skew + Math.atan2(inv[1], inv[0]), dir = Math.abs(a) < 1e-6 ? [1, 0] : [Math.cos(a), Math.sin(a)];
  // Which standard typeface explains the measured word widths best, block by block?
  const cand = ['serif', 'sans', 'carlito', 'mono'], natural = (t, fam, b) => { const f = famFont(fam, b, false).font; let w = 0; for (const c of t) { const g = f.encodeCharacter(c.codePointAt(0)); w += g ? f.advanceGlyph(g) : 0.5; } return w; };
  const ratios = (ws, fam, b) => ws.map(w => (w.x1 - w.x0) / Math.max(0.2, natural(w.t, fam, b) - 0.06)).sort((x, y) => x - y), median = a => a[a.length >> 1];
  const spread = (ws, fam, b) => { const r = ratios(ws, fam, b), m = median(r); return r.reduce((s, x) => s + Math.min(0.3, Math.abs(x / m - 1)), 0); };
  const pickFam = ls => { let best = Infinity, fam = 'sans', n = 0; for (const f of cand) { let e = 0; n = 0; for (const l of ls) { const ws = l.words.filter(w => w.t.length > 3); if (ws.length < 2) continue; e += Math.min(spread(ws, f, false), spread(ws, f, true) * 1.15); n += ws.length; } if (n && e < best) { best = e; fam = f; } } return { fam, n }; };
  const pageFam = pickFam(lines).fam, famOf = new Map();
  for (const l of lines) if (!famOf.has(l.block)) { const r = pickFam(lines.filter(x => x.block === l.block)); famOf.set(l.block, r.n >= 6 ? r.fam : pageFam); }
  // Bold shows as more ink than the regular weight would leave, compared with the rest of the page.
  for (const l of lines) {
    const ink = l.ink = sample(O, l), fam = famOf.get(l.block), cut = (ink.bg.reduce((a, b) => a + b) + ink.fg.reduce((a, b) => a + b)) / 6 * 255, neg = ink.bg[0] + ink.bg[1] + ink.bg[2] < ink.fg[0] + ink.fg[1] + ink.fg[2];
    const good = l.words.filter(w => w.t.length > 2), ws = good.length ? good : l.words;
    l.sr = median(ratios(ws, fam, false)); l.sb = median(ratios(ws, fam, true));
    for (const w of l.words) { let n = 0; for (let y = Math.max(0, w.y0 | 0); y <= Math.min(O.h - 1, w.y1); y++) for (let x = Math.max(0, w.x0 | 0); x <= Math.min(O.w - 1, w.x1); x++) { const i = (y * O.w + x) * 4; if (((O.data[i] + O.data[i + 1] + O.data[i + 2]) / 3 < cut) !== neg) n++; } w.r = n / (inkOf(w.t, fam, false) * l.sr * l.sr); w.q = n / (inkOf(w.t, fam, true) * l.sb * l.sb); }
  }
  const rs = lines.flatMap(l => l.words.filter(w => w.t.length > 3).map(w => w.r)).filter(x => x > 0).sort((a, b) => a - b), norm = Math.min(1.35, Math.max(0.75, rs.length ? median(rs) : 1));
  const rows = [], words = [];
  lines.forEach(l => {
    const fam = famOf.get(l.block), ink = l.ink, isBold = (r, q) => Math.abs(Math.log(q / norm)) < Math.abs(Math.log(r / norm)) * 0.8, long = l.words.filter(w => w.t.length > 2), sum = (long.length ? long : l.words).map(w => [w.r, w.q]);
    const lb = isBold(median(sum.map(x => x[0]).sort((a, b) => a - b)), median(sum.map(x => x[1]).sort((a, b) => a - b)));
    const tall = (l.y1 - l.y0) * k, size = Math.max(5, tall * 0.62, Math.min((lb ? l.sb : l.sr) * k, tall * 1.6)), slope = (l.by1 - l.by0) / Math.max(1, l.x1 - l.x0);
    const P0 = at(l.x0, l.by0), P1 = at(l.x1, l.by1), v = (unrot(...P0, dir)[1] + unrot(...P1, dir)[1]) / 2;
    const by = w => l.by0 + slope * ((w.x0 + w.x1) / 2 - l.x0);
    const row = { block: l.block, dir, v, chars: [], up: Math.max(...l.words.map(w => by(w) - w.y0)) * k, dn: Math.max(0.5, ...l.words.map(w => w.y1 - by(w))) * k, bg: paper(O, l, ink) };
    l.words.forEach((w, i) => {
      const bold = w.t.length > 3 ? isBold(w.r, w.q) : i ? l.words[i - 1].b : lb; w.b = bold;
      const u = unrot(...at(w.x0, by(w)), dir)[0], width = (w.x1 - w.x0) * k, total = natural(w.t, fam, bold) || 1; let x = u;
      words.push({ t: w.t, u, v, w: width, sz: size, dir });
      if (i) { const p = row.chars[row.chars.length - 1]; row.chars.push({ ...p, c: ' ', u: p.e, e: u }); }
      for (const c of w.t) { const cw = natural(c, fam, bold) / total * width; row.chars.push({ c, u: x, v, e: x + cw, sz: size, col: ink.fg, fam, b: bold, i: false, conf: w.conf }); x += cw; }
    });
    rows.push(row);
  });
  // even out sizes: lines within 8% of a common size share it
  const sizes = rows.map(r => r.chars[0].sz).sort((x, y) => x - y);
  rows.forEach(r => { const s = r.chars[0].sz, near = sizes.filter(x => Math.abs(x - s) < 0.08 * s), m = Math.round(near[near.length >> 1] * 2) / 2; r.chars.forEach(c => c.sz = m); });
  words.forEach(w => w.sz = Math.round(w.sz * 2) / 2);
  const b = P.page.getBounds(), fake = { rules: [] }, all = rows.map(r => ({ ...r, u0: r.chars[0].u, u1: r.chars[r.chars.length - 1].e }));
  const units = buildUnits(rows.map(r => ({ ...r, chars: r.chars.slice() })), b, fake).map((u, i) => ({ ...u, id: 'r' + i, src: 'ocr' }));
  for (const u of units) for (const l of u.lines) { const r = all.find(r => Math.abs(r.v - l.v) < 0.01 && l.u >= r.u0 - 1 && l.u1 <= r.u1 + 1); if (r) { l.up = r.up; l.dn = r.dn; l.bg = r.bg; } }
  P.ocr = null;
  return { units, words };
}

// The paper's tone along a line, as a small grid, so covered text leaves no visible patch.
function paper(O, l, ink) {
  const H = l.y1 - l.y0, nc = Math.max(2, Math.min(24, Math.round((l.x1 - l.x0) / (H * 2)))), neg = ink.bg[0] + ink.bg[1] + ink.bg[2] < ink.fg[0] + ink.fg[1] + ink.fg[2], grid = [];
  for (let r = 0; r < 2; r++) for (let c = 0; c < nc; c++) {
    const x0 = l.x0 + (l.x1 - l.x0) * c / nc, x1 = x0 + (l.x1 - l.x0) / nc, y0 = l.y0 + H * r / 2, y1 = y0 + H / 2, px = [], s = Math.max(1, H / 24 | 0);
    for (let y = Math.max(0, y0 | 0); y < Math.min(O.h, y1); y += s) for (let x = Math.max(0, x0 | 0); x < Math.min(O.w, x1); x += s) { const i = (y * O.w + x) * 4; px.push([O.data[i], O.data[i + 1], O.data[i + 2], O.data[i] + O.data[i + 1] + O.data[i + 2]]); }
    px.sort((a, b) => neg ? b[3] - a[3] : a[3] - b[3]);
    const cut = px.slice(px.length * 0.55 | 0, Math.max(1, px.length * 0.95 | 0)); grid.push([0, 1, 2].map(k => cut.length ? Math.round(cut.reduce((t, p) => t + p[k], 0) / cut.length) : Math.round(ink.bg[k] * 255)));
  }
  return { nc, grid };
}
const toneAt = (bg, x, y) => {                 // x, y in 0..1 across the line
  const cx = Math.max(0, Math.min(bg.nc - 1, x * bg.nc - 0.5)), i = Math.min(bg.nc - 2, cx | 0), fx = cx - i, fy = Math.max(0, Math.min(1, y * 2 - 0.5)), g = bg.grid;
  return [0, 1, 2].map(k => (g[i][k] * (1 - fx) + g[i + 1][k] * fx) * (1 - fy) + (g[bg.nc + i][k] * (1 - fx) + g[bg.nc + i + 1][k] * fx) * fy);
};
function patchImage(D, c) {
  const key = JSON.stringify([c.u0, c.v0, c.u1, c.v1]); D.patches ||= new Map(); if (D.patches.has(key)) return D.patches.get(key);
  const w = Math.max(2, Math.min(700, Math.ceil(c.u1 - c.u0))), h = Math.max(2, Math.ceil(c.v1 - c.v0)), pm = new M.Pixmap(M.ColorSpace.DeviceRGB, [0, 0, w, h], false), p = pm.getPixels(), st = pm.getStride();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) p.set(toneAt(c.bg, (x + 0.5) / w, (y + 0.5) / h), y * st + x * 3);
  const ref = D.doc.addImage(new M.Image(pm.asPNG())); D.patches.set(key, ref); return ref;
}
// On saving, the scanned letters themselves are painted out of the picture, not just covered.
function scrubImages(D, P, covers) {
  const placed = [], dev = new M.Device({ fillImage(img, ctm) { placed.push({ w: img.getWidth(), h: img.getHeight(), ctm }); } });
  P.page.run(dev, M.Matrix.identity); dev.close();
  const res = P.obj.getInheritable('Resources'), xo = isNull(res) ? null : res.get('XObject'); if (isNull(xo)) return false;
  const nx = D.doc.newDictionary(); let done = 0, big = 0; xo.forEach((v, k) => nx.put(k, v));
  const area = p => Math.abs(p.ctm[0] * p.ctm[3] - p.ctm[1] * p.ctm[2]);
  const keys = []; xo.forEach((v, k) => { if (v.isStream() && !isNull(v.get('Subtype')) && v.get('Subtype').asName() === 'Image') keys.push([k, v]); });
  for (const [k, v] of keys) {
    const at = placed.filter(p => p.w === v.get('Width').asNumber() && p.h === v.get('Height').asNumber()); if (at.length !== 1 || area(at[0]) < 5000) continue;
    big++; if (!isNull(v.get('SMask')) || !isNull(v.get('Mask'))) continue;
    let pm = D.doc.loadImage(v).toPixmap(); const n0 = pm.getNumberOfComponents(); if (n0 !== 1 && n0 !== 3) pm = pm.convertToColorSpace(M.ColorSpace.DeviceRGB);
    const n = pm.getNumberOfComponents(); if (n !== 1 && n !== 3) continue;
    const w = pm.getWidth(), h = pm.getHeight(), px = pm.getPixels(), st = pm.getStride(), I = M.Matrix.invert(at[0].ctm); let tones = new Set(); for (let i = 0; i < px.length && tones.size < 5; i += 997) tones.add(px[i]);
    for (const c of covers) {
      const q = c.q, xs = [], ys = []; for (let i = 0; i < 8; i += 2) { xs.push((q[i] * I[0] + q[i + 1] * I[2] + I[4]) * w); ys.push((q[i] * I[1] + q[i + 1] * I[3] + I[5]) * h); }
      const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(w - 1, Math.ceil(Math.max(...xs))), y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(h - 1, Math.ceil(Math.max(...ys))), m = at[0].ctm;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const X = (x + 0.5) / w, Y = (y + 0.5) / h, [u, v] = unrot(X * m[0] + Y * m[2] + m[4], X * m[1] + Y * m[3] + m[5], c.dir); if (u < c.u0 || u > c.u1 || v < c.v0 || v > c.v1) continue;
        const t = toneAt(c.bg, (u - c.u0) / (c.u1 - c.u0), (v - c.v0) / (c.v1 - c.v0)), i = y * st + x * n;
        if (n === 1) px[i] = t[0] * .3 + t[1] * .59 + t[2] * .11; else { px[i] = t[0]; px[i + 1] = t[1]; px[i + 2] = t[2]; }
      }
    }
    nx.put(k, D.doc.addImage(new M.Image(tones.size < 5 ? pm.asPNG() : pm.asJPEG(90, false)))); done++; pm.destroy();
  }
  if (done) { const r2 = D.doc.newDictionary(); res.forEach((v, k) => r2.put(k, v)); r2.put('XObject', nx); P.obj.put('Resources', r2); }
  return done > 0 && done === big;
}

const inkCache = new Map();
function inkOf(t, fam, b) {                    // area of ink a word leaves at size 1
  let a = 0;
  for (const c of t) {
    const key = fam + (b ? 1 : 0) + c; let v = inkCache.get(key);
    if (v === undefined) {
      const f = famFont(fam, b, false).font, g = f.encodeCharacter(c.codePointAt(0)), pm = new M.Pixmap(M.ColorSpace.DeviceGray, [0, 0, 80, 80], false); pm.clear(255);
      const dev = new M.DrawDevice(M.Matrix.identity, pm), tx = new M.Text(); tx.showGlyph(f, [48, 0, 0, -48, 10, 56], g, c.codePointAt(0)); dev.fillText(tx, M.Matrix.identity, M.ColorSpace.DeviceGray, [0], 1); dev.close(); dev.destroy(); tx.destroy();
      const p = pm.getPixels(); let n = 0; for (let i = 0; i < p.length; i++) n += 255 - p[i]; v = n / 255 / 48 / 48; pm.destroy(); inkCache.set(key, v);
    }
    a += v;
  }
  return a || 0.1;
}

// Paper colour is the brightest common tone around the line; ink is the darkest inside it.
function sample(O, l) {
  const { w, h, data } = O, x0 = Math.max(0, l.x0 | 0), x1 = Math.min(w - 1, l.x1 | 0), y0 = Math.max(0, l.y0 | 0), y1 = Math.min(h - 1, l.y1 | 0), px = [];
  const sx = Math.max(1, (x1 - x0) / 260 | 0), sy = Math.max(1, (y1 - y0) / 40 | 0);
  for (let y = y0; y <= y1; y += sy) for (let x = x0; x <= x1; x += sx) { const i = (y * w + x) * 4; px.push([data[i], data[i + 1], data[i + 2], data[i] * .3 + data[i + 1] * .59 + data[i + 2] * .11]); }
  px.sort((a, b) => a[3] - b[3]);
  const avg = (a, b) => { const s = px.slice(Math.floor(px.length * a), Math.max(Math.floor(px.length * b), Math.floor(px.length * a) + 1)); return [0, 1, 2].map(k => +(s.reduce((t, p) => t + p[k], 0) / s.length / 255).toFixed(3)); };
  let bg = avg(0.6, 0.85), fg = avg(0, 0.03); const L = c => c[0] * .3 + c[1] * .59 + c[2] * .11;
  if (L(bg) - L(fg) < 0.25) { const lo = avg(0.2, 0.5), hi = avg(0.97, 1); if (L(hi) - L(lo) > 0.3) { bg = lo; fg = hi; } }        // light text on dark
  if (Math.max(...fg) - Math.min(...fg) < 0.09 && L(fg) < 0.35) fg = [0.07, 0.07, 0.07];
  const mid = (L(bg) + L(fg)) / 2 * 255, dark = px.filter(p => L(bg) > L(fg) ? p[3] < mid : p[3] > mid).length / px.length;
  return { bg, fg, weight: dark };
}

/* ------------------------------------------------------------------- saving */

// An unsigned signature box would be stamped with the word SIGN when fields are made permanent.
function dropBlankSignatures(D) {
  for (let n = 0, k = D.doc.countPages(); n < k; n++) {
    const pg = D.doc.findPage(n), an = pg.get('Annots'); if (isNull(an)) continue; const keep = D.doc.newArray(); let cut = false;
    for (let i = 0; i < an.length; i++) { const a = an.get(i), ft = walkUp(a, 'FT'); if (ft && ft.isName() && ft.asName() === 'Sig' && !walkUp(a, 'V')) cut = true; else keep.push(a); }
    if (cut) pg.put('Annots', keep);
  }
}
// Moving or deleting pages makes MuPDF drop the form; hang the surviving fields back on it.
function relinkForm(D, form) {
  const root = D.doc.getTrailer().get('Root'), live = new Set(), tops = [], seen = new Set();
  for (let n = 0, k = D.doc.countPages(); n < k; n++) {
    const an = D.doc.findPage(n).get('Annots'); if (isNull(an)) continue;
    for (let i = 0; i < an.length; i++) { let o = an.get(i); if (isNull(o.get('Subtype')) || o.get('Subtype').asName() !== 'Widget' || !o.isIndirect()) continue; live.add(o.asIndirect()); while (!isNull(o.get('Parent'))) { o = o.get('Parent'); if (o.isIndirect()) live.add(o.asIndirect()); } if (o.isIndirect() && !seen.has(o.asIndirect())) { seen.add(o.asIndirect()); tops.push(o); } }
  }
  if (!tops.length) { root.delete('AcroForm'); return; }
  const prune = f => { const kids = f.get('Kids'); if (isNull(kids)) return; const keep = D.doc.newArray(); for (let i = 0; i < kids.length; i++) { const c = kids.get(i); if (!c.isIndirect() || live.has(c.asIndirect())) { keep.push(c); prune(c); } } f.put('Kids', keep); };
  const list = D.doc.newArray(); for (const t of tops) { prune(t); list.push(t); }
  form.put('Fields', list); root.put('AcroForm', form);
}

export function save({ pages, words = {}, lock = false }) {
  const main = pages[0].d, out = new Map();
  const fresh = d => { if (!out.has(d)) { const S = docs.get(d); out.set(d, { id: 'out' + d, doc: openBytes(S.bytes, S.password).doc, bytes: S.bytes, pages: new Map(), subs: {} }); try { drawValues(out.get(d)); } catch { } } return out.get(d); };
  for (const p of pages) {
    const D = fresh(p.d), hidden = words[p.d + ':' + p.n];
    if (p.edits.length || hidden) { apply(D, p.n, p.edits, { final: true, hiddenText: hidden && liveWords(hidden, p.edits) }); shrinkImages(D, D.pages.get(p.n)); }
    if (p.rot) { const o = D.doc.findPage(p.n), r = o.getInheritable('Rotate'); o.put('Rotate', (((isNull(r) ? 0 : r.asNumber()) + p.rot) % 360 + 360) % 360); }
  }
  for (const [d, D] of out) {
    const root = D.doc.getTrailer().get('Root'), form = root.get('AcroForm');
    if (pages.some(p => p.d === d && p.edits.some(E => E.kind === 'field'))) { if (!isNull(form)) form.delete('XFA'); root.delete('Perms'); }   // a stale XFA copy would hide the new values in Acrobat
    if (d !== main) try { dropBlankSignatures(D); D.doc.bake(true, true); } catch { }          // added pages keep their fields and notes as part of the page
  }
  const T = fresh(main), order = [], base = T.doc.countPages(); let end = base;
  for (const p of pages) if (p.d === main) order.push(p.n); else { T.doc.graftPage(end, out.get(p.d).doc, p.n); order.push(end++); }
  if (order.length !== base || order.some((x, i) => x !== i)) {
    const form = T.doc.getTrailer().get('Root', 'AcroForm'); T.doc.rearrangePages(order); if (!isNull(form)) relinkForm(T, form);
  }
  if (lock) { dropBlankSignatures(T); T.doc.bake(false, true); }
  const buf = T.doc.saveToBuffer('garbage=compact,compress=yes,compress-images=no,compress-fonts=yes').asUint8Array().slice();
  for (const D of out.values()) try { D.doc.destroy(); } catch { }
  return buf;
}

function liveWords(words, edits) {          // leave out recognized words that were edited away or redacted
  const gone = [];
  for (const E of edits) {
    if (E.kind === 'redact') gone.push(w => { const q = quadOf(w.u, w.v - 0.7 * w.sz, w.u + w.w, w.v, w.dir), X = [q[0], q[2], q[4], q[6]], Y = [q[1], q[3], q[5], q[7]], R = E.rect; return Math.min(...X) < R[2] && Math.max(...X) > R[0] && Math.min(...Y) < R[3] && Math.max(...Y) > R[1]; });
    if (E.kind === 'text' && E.unit.src === 'ocr') gone.push(w => E.unit.lines.some(l => Math.abs(l.v - w.v) < 0.01 && w.u >= l.u - 1 && w.u <= l.u1 + 1));
  }
  return words.filter(w => !gone.some(f => f(w)));
}

// Blanking pixels leaves a scan uncompressed-ish; put photographs back into JPEG.
function shrinkImages(D, P) {
  const x = P.obj.get('Resources', 'XObject'); if (isNull(x)) return;
  const before = new Set(); const o = P.res.get('XObject'); if (!isNull(o)) o.forEach(v => { if (v.isIndirect()) before.add(v.asIndirect()); });
  const todo = [];
  x.forEach((v, k) => { if (v.isIndirect() && !before.has(v.asIndirect()) && v.isStream() && !isNull(v.get('Subtype')) && v.get('Subtype').asName() === 'Image') todo.push([k, v]); });
  if (!todo.length) return;
  const nx = D.doc.newDictionary(); x.forEach((v, k) => nx.put(k, v));
  for (const [k, v] of todo) try {
    if (!isNull(v.get('SMask')) || !isNull(v.get('Mask')) || !isNull(v.get('ImageMask'))) continue;
    const img = D.doc.loadImage(v), raw = v.readRawStream().getLength(); if (raw < 150000 || img.getBitsPerComponent() !== 8) continue;
    const pm = img.toPixmap(), n = pm.getNumberOfComponents(); if (n !== 1 && n !== 3) continue;
    const jpg = pm.asJPEG(88, false); if (jpg.length < raw * 0.8) nx.put(k, D.doc.addImage(new M.Image(jpg)));
  } catch { }
  P.obj.get('Resources').put('XObject', nx);
}

/* ------------------------------------------------------------------ sample */

export function sample2() {
  const doc = new M.PDFDocument(), F = {}, add = (k, f) => F[k] = { f, ref: doc.addFont(f) };
  add('r', famFont('carlito', 0, 0).font); add('b', famFont('carlito', 1, 0).font); add('h', famFont('sans', 1, 0).font); add('s', famFont('serif', 0, 0).font);
  const W = (k, t, z) => [...t].reduce((a, c) => a + F[k].f.advanceGlyph(F[k].f.encodeCharacter(c.codePointAt(0))), 0) * z;
  const T = (k, z, x, y, t, col = '0.02 0.13 0.18') => `BT /${k} ${z} Tf ${col} rg 1 0 0 1 ${N(x)} ${N(792 - y)} Tm <${[...t].map(c => F[k].f.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('')}> Tj ET\n`;
  const para = (k, z, x, y, w, lead, t) => { let line = '', s = ''; for (const word of t.split(' ')) { const nx = line ? line + ' ' + word : word; if (W(k, nx, z) > w) { s += T(k, z, x, y, line + ' '); y += lead; line = word; } else line = nx; } return s + T(k, z, x, y, line); };
  const res = () => doc.addObject({ Font: Object.fromEntries(Object.entries(F).map(([k, v]) => [k, v.ref])) });
  const rows = [['Folding table, 6 ft', '12', '$41.00', '$492.00'], ['Stacking chair', '80', '$9.50', '$760.00'], ['Canopy, 10 x 20', '3', '$118.00', '$354.00']];
  let a = T('h', 24, 64, 92, 'Equipment rental quote') + T('r', 12, 64, 116, 'Prepared for the Summer Fair committee') + T('b', 12, 446, 92, 'Quote 1048') + T('r', 12, 446, 108, 'June 4');
  a += para('r', 12, 64, 156, 484, 16, 'Thank you for asking us to price the tables, chairs and canopies for this year\u2019s fair. The figures below cover delivery on Thursday afternoon, setup before gates open on Friday, and pickup on Monday morning.');
  a += '0.87 0.95 0.97 rg 64 552 484 24 re f\n' + ['Item', 'Quantity', 'Rate', 'Total'].map((t, i) => T('b', 12, [72, 292, 382, 472][i], 232, t)).join('');
  rows.forEach((r, j) => { a += r.map((t, i) => T('r', 12, [72, 292, 382, 472][i], 258 + j * 24, t)).join('') + `0.75 0.85 0.88 RG 0.6 w 64 ${526 - j * 24} m 548 ${526 - j * 24} l S\n`; });
  a += T('b', 12, 382, 334, 'Amount due') + T('b', 12, 472, 334, '$1,606.00');
  a += para('r', 12, 64, 384, 484, 16, 'A deposit of one quarter holds the date. The balance is due when the equipment is delivered, and any item returned clean and dry by noon on Monday carries no extra charge.');
  a += T('r', 12, 64, 456, 'Quote valid for 30 days.');
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, res(), a));
  let b = T('s', 21, 64, 96, 'Delivery instructions') + para('s', 13, 64, 136, 470, 18, 'Trucks should enter from the north gate and stop at the loading area beside the pavilion. The driver will need a signature before anything is unloaded.');
  b += para('s', 13, 64, 214, 470, 18, 'Please keep the fire lane clear at all times. If it rains, the canopies go up first and the tables stay on the truck until the ground is firm.') + T('s', 13, 64, 292, 'Contact on the day: 555-0142');
  const tmp = new M.PDFDocument(), t2 = doc; t2.insertPage(-1, t2.addPage([0, 0, 612, 792], 0, res(), b));
  const pg = t2.loadPage(1), px = pixels(pg, 200 / 72); pg.destroy();
  // photograph it: slight tilt, warm paper, sensor noise
  const { w, h, data } = px, ang = 0.009, ca = Math.cos(ang), sa = Math.sin(ang), pm = new M.Pixmap(M.ColorSpace.DeviceRGB, [0, 0, w, h], false), o = pm.getPixels(), st = pm.getStride?.() ?? w * 3; let seed = 7;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = x - w / 2, dy = y - h / 2, X = dx * ca + dy * sa + w / 2, Y = -dx * sa + dy * ca + h / 2, xi = Math.max(0, Math.min(w - 2, X | 0)), yi = Math.max(0, Math.min(h - 2, Y | 0)), fx = X - xi, fy = Y - yi, i = (yi * w + xi) * 4;
    const g = (data[i] * (1 - fx) + data[i + 4] * fx) * (1 - fy) + (data[i + w * 4] * (1 - fx) + data[i + w * 4 + 4] * fx) * fy;
    seed = seed * 16807 % 2147483647; const nz = (seed / 2147483647 - 0.5) * 9 - 7 * (x / w), q = y * st + x * 3;
    o[q] = 38 + g * 0.82 + nz; o[q + 1] = 37 + g * 0.808 + nz; o[q + 2] = 36 + g * 0.77 + nz;
  }
  const img = doc.addImage(new M.Image(pm.asJPEG(82, false)));
  doc.deletePage(1);
  doc.insertPage(-1, doc.addPage([0, 0, 612, 792], 0, doc.addObject({ XObject: { Im0: img } }), 'q 612 0 0 792 0 0 cm /Im0 Do Q'));
  return doc.saveToBuffer('garbage=compact,compress').asUint8Array().slice();
}

/* ------------------------------------------------------------------ wiring */

export const api = { init, open, close, fields, imageToPdf, extract, render, ocrImage, ocrUnits, save, sample: sample2 };

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async e => {
    const { k, f, a } = e.data;
    try {
      const r = await api[f](a || {}), move = r?.data instanceof ArrayBuffer ? [r.data] : r instanceof Uint8Array ? [r.buffer] : [];
      self.postMessage({ k, r }, move);
    } catch (err) { self.postMessage({ k, err: String(err?.message || err) }); }
  };
  self.postMessage({ up: true });
}
