// Turns the quote/invoice pages, as the browser has laid them out, into an A4 PDF on the phone itself.
// The browser decides where everything goes; HarfBuzz (shaper.js) joins the Arabic letters; this file writes the PDF.
// Text stays real text, not a picture, so it prints sharp and the file stays small.
import { Blob as HbBlob, Buffer as HbBuffer, Direction, Face, Font, shape } from './shaper.js';

const W = 595.28, H = 841.89;
const FILES = {
  'Noto Naskh Arabic': { 400: 'n4', 700: 'n7' },
  'DM Sans': { 400: 'd4', 700: 'd7' },
  'Aref Ruqaa': { 400: 'r4', 700: 'r7' },
  'Times New Roman': { 400: 't4' }
};
const own = (family) => 'Shantik ' + family;
const here = (name) => new URL(name, import.meta.url).href;
const n = (x) => String(+x.toFixed(3));
const latin = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);

/* ---------- fonts ---------- */

let ready;
export function load() {
  if (!ready) ready = loadFonts().catch((e) => { ready = null; throw e; });
  return ready;
}
async function loadFonts() {
  const fonts = {};
  await Promise.all(Object.entries(FILES).flatMap(([family, weights]) => Object.entries(weights).map(async ([weight, file]) => {
    const r = await fetch(here(file + '.ttf'));
    if (!r.ok) throw new Error('font ' + file + ' ' + r.status);
    const data = await r.arrayBuffer();
    document.fonts.add(await new FontFace(own(family), data, { weight: weight }).load());
    const face = new Face(new HbBlob(data));
    fonts[family + weight] = { id: file, data: new Uint8Array(data), hb: new Font(face), upem: face.upem };
  })));
  return fonts;
}

function tablesOf(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength), out = {};
  for (let i = 0; i < v.getUint16(4); i++) {
    const p = 12 + i * 16;
    out[String.fromCharCode(...data.subarray(p, p + 4))] = data.subarray(v.getUint32(p + 8), v.getUint32(p + 8) + v.getUint32(p + 12));
  }
  return out;
}
const view = (a) => new DataView(a.buffer, a.byteOffset, a.byteLength);

// The same font with only the used letter shapes left in it. Glyph numbers do not change.
function subset(data, used) {
  const t = tablesOf(data), head = t.head.slice(), long = view(head).getInt16(50), count = view(t.maxp).getUint16(4), loca = view(t.loca);
  const at = (g) => (long ? loca.getUint32(g * 4) : loca.getUint16(g * 2) * 2);
  const keep = new Set([0]), todo = [0, ...used];
  while (todo.length) {
    const g = todo.pop();
    keep.add(g);
    const d = t.glyf.subarray(at(g), at(g + 1));
    if (d.length < 10 || view(d).getInt16(0) >= 0) continue;
    const v = view(d);
    for (let p = 10, more = true; more;) {
      const f = v.getUint16(p), part = v.getUint16(p + 2);
      if (!keep.has(part)) todo.push(part);
      p += 4 + (f & 1 ? 4 : 2) + (f & 8 ? 2 : f & 64 ? 4 : f & 128 ? 8 : 0);
      more = !!(f & 32);
    }
  }
  const parts = [], newLoca = new DataView(new ArrayBuffer((count + 1) * 4));
  let size = 0;
  for (let g = 0; g < count; g++) {
    newLoca.setUint32(g * 4, size);
    if (!keep.has(g)) continue;
    const d = t.glyf.subarray(at(g), at(g + 1)), padded = new Uint8Array((d.length + 3) & ~3);
    padded.set(d); parts.push(padded); size += padded.length;
  }
  newLoca.setUint32(count * 4, size);
  view(head).setInt16(50, 1); view(head).setUint32(8, 0);
  const out = { glyf: join(parts), head: head, hhea: t.hhea, hmtx: t.hmtx, loca: new Uint8Array(newLoca.buffer), maxp: t.maxp };
  const tags = Object.keys(out).sort(), dir = new Uint8Array(12 + tags.length * 16), dv = view(dir), body = [];
  const pow = 2 ** Math.floor(Math.log2(tags.length));
  dv.setUint32(0, 0x10000); dv.setUint16(4, tags.length); dv.setUint16(6, pow * 16); dv.setUint16(8, Math.log2(pow)); dv.setUint16(10, tags.length * 16 - pow * 16);
  let pos = dir.length;
  tags.forEach((tag, i) => {
    const p = 12 + i * 16, d = out[tag], padded = new Uint8Array((d.length + 3) & ~3);
    padded.set(d); dir.set(latin(tag), p);
    let sum = 0;
    const pv = view(padded);
    for (let q = 0; q < padded.length; q += 4) sum = (sum + pv.getUint32(q)) >>> 0;
    dv.setUint32(p + 4, sum); dv.setUint32(p + 8, pos); dv.setUint32(p + 12, d.length);
    body.push(padded); pos += padded.length;
  });
  return join([dir, ...body]);
}
function join(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  parts.forEach((p) => { out.set(p, at); at += p.length; });
  return out;
}

/* ---------- writing the file ---------- */

async function deflate(data) {
  if (typeof CompressionStream === 'undefined') return null;
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}
class Writer {
  constructor() { this.objs = []; }
  ref() { return this.objs.push(null); }
  set(id, body) { this.objs[id - 1] = latin(body); return id; }
  add(body) { return this.set(this.ref(), body); }
  async stream(dict, data) {
    const small = await deflate(data), d = small || data, id = this.ref();
    this.objs[id - 1] = join([latin('<<' + dict + (small ? '/Filter/FlateDecode' : '') + '/Length ' + d.length + '>>\nstream\n'), d, latin('\nendstream')]);
    return id;
  }
  end(root, info) {
    const parts = [Uint8Array.of(37, 80, 68, 70, 45, 49, 46, 55, 10, 37, 226, 227, 207, 211, 10)], at = [];
    let size = parts[0].length;
    const put = (p) => { parts.push(p); size += p.length; };
    this.objs.forEach((o, i) => { at.push(size); put(latin(i + 1 + ' 0 obj\n')); put(o); put(latin('\nendobj\n')); });
    const xref = size;
    put(latin('xref\n0 ' + (at.length + 1) + '\n0000000000 65535 f \n' + at.map((a) => String(a).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<</Size ' + (at.length + 1) + '/Root ' + root + ' 0 R/Info ' + info + ' 0 R>>\nstartxref\n' + xref + '\n%%EOF\n'));
    return join(parts);
  }
}
const hex = (s) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('');

async function writeFont(w, id, f) {
  const t = tablesOf(f.data), k = 1000 / f.upem, hhea = view(t.hhea), hmtx = view(t.hmtx), metrics = hhea.getUint16(34), head = view(t.head);
  // One shape can stand for several letters (the dots are drawn apart), so each shape-and-text pair has its own code.
  const codes = [...f.used.values()], place = new Uint8Array((codes.length + 1) * 2), name = 'SHNTIK+' + f.id;
  const width = (g) => Math.round(hmtx.getUint16(Math.min(g, metrics - 1) * 4) * k);
  const file = await w.stream('/Length1 ' + f.sub.length, f.sub);
  codes.forEach((c) => view(place).setUint16(c.code * 2, c.gid));
  const toGlyph = await w.stream('', place), map = codes.filter((c) => c.text);
  let cmap = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapType 2 def\n/CMapName /Shantik def\n1 begincodespacerange\n<0000><ffff>\nendcodespacerange\n';
  for (let i = 0; i < map.length; i += 100) {
    const part = map.slice(i, i + 100);
    cmap += part.length + ' beginbfchar\n' + part.map((c) => '<' + c.code.toString(16).padStart(4, '0') + '><' + hex(c.text) + '>').join('\n') + '\nendbfchar\n';
  }
  const uni = await w.stream('', latin(cmap + 'endcmap\nend\nend'));
  const box = [36, 38, 40, 42].map((p) => Math.round(head.getInt16(p) * k)).join(' '), up = Math.round(hhea.getInt16(4) * k), down = Math.round(hhea.getInt16(6) * k);
  const desc = w.add('<</Type/FontDescriptor/FontName/' + name + '/Flags 4/FontBBox[' + box + ']/ItalicAngle 0/Ascent ' + up + '/Descent ' + down + '/CapHeight ' + up + '/StemV 80/FontFile2 ' + file + ' 0 R>>');
  const cid = w.add('<</Type/Font/Subtype/CIDFontType2/BaseFont/' + name + '/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor ' + desc + ' 0 R/CIDToGIDMap ' + toGlyph + ' 0 R/DW 0/W[1[' + codes.map((c) => width(c.gid)).join(' ') + ']]>>');
  w.set(id, '<</Type/Font/Subtype/Type0/BaseFont/' + name + '/Encoding/Identity-H/DescendantFonts[' + cid + ' 0 R]/ToUnicode ' + uni + ' 0 R>>');
}

/* ---------- reading the page ---------- */

const rgb = (c) => {
  const m = /rgba?\(([^)]+)\)/.exec(c || '');
  if (!m) return null;
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return p.length > 3 && p[3] === 0 ? null : p.slice(0, 3);
};
const ink = (c, op) => c.map((x) => n(x / 255)).join(' ') + ' ' + op + '\n';
const RTL = /[\u0590-\u065f\u066a-\u06ef\u06fa-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/, NEUTRAL = /[^\p{L}\p{N}]/u, MARK = /\p{M}/u;

class Page {
  constructor(el, doc) {
    this.el = el; this.doc = doc; this.out = ''; this.pics = new Map();
    const r = el.getBoundingClientRect();
    this.x0 = r.left; this.y0 = r.top; this.k = W / r.width;
  }
  rect(r) { return { x: (r.left - this.x0) * this.k, y: (r.top - this.y0) * this.k, w: r.width * this.k, h: r.height * this.k }; }
  fill(c, x, y, w, h) { if (w > 0 && h > 0) this.out += ink(c, 'rg') + [x, H - y - h, w, h].map(n).join(' ') + ' re f\n'; }
  dot(c, x, y, d) {
    const r = d / 2, q = r * 0.5523, a = x + r, b = H - y - r;
    this.out += ink(c, 'rg') + [a + r, b].map(n).join(' ') + ' m ' + [[a + r, b + q, a + q, b + r, a, b + r], [a - q, b + r, a - r, b + q, a - r, b], [a - r, b - q, a - q, b - r, a, b - r], [a + q, b - r, a + r, b - q, a + r, b]].map((p) => p.map(n).join(' ') + ' c').join(' ') + ' f\n';
  }
  async walk(el, back) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    const r = this.rect(el.getBoundingClientRect()), bg = rgb(cs.backgroundColor), clip = el !== this.el && cs.overflowX === 'hidden';
    if (bg) { if (cs.borderTopLeftRadius === '50%') this.dot(bg, r.x, r.y, r.w); else this.fill(bg, r.x, r.y, r.w, r.h); }
    const side = (s) => (cs['border' + s + 'Style'] === 'solid' ? parseFloat(cs['border' + s + 'Width']) * this.k : 0), color = (s) => rgb(cs['border' + s + 'Color']) || [0, 0, 0];
    const t = side('Top'), b = side('Bottom'), l = side('Left'), e = side('Right');
    if (t) this.fill(color('Top'), r.x, r.y, r.w, t);
    if (b) this.fill(color('Bottom'), r.x, r.y + r.h - b, r.w, b);
    if (l) this.fill(color('Left'), r.x, r.y, l, r.h);
    if (e) this.fill(color('Right'), r.x + r.w - e, r.y, e, r.h);
    if (el.tagName === 'IMG') return this.image(el, cs, r, bg || back);
    if (clip) this.out += 'q ' + [r.x, H - r.y - r.h - 2, r.w, r.h + 4].map(n).join(' ') + ' re W n\n';
    for (const c of el.childNodes) {
      if (c.nodeType === 1) await this.walk(c, bg || back);
      else if (c.nodeType === 3 && c.data.trim()) this.text(c, el, cs);
    }
    if (clip) this.out += 'Q\n';
  }
  async image(img, cs, r, back) {
    const invert = /invert\(([\d.]+)\)/.exec(cs.filter), mult = cs.mixBlendMode === 'multiply', key = [img.src, invert && invert[1], mult].join('|');
    let id = this.doc.images.get(key);
    if (!id) this.doc.images.set(key, id = await this.picture(img, r, invert ? +invert[1] * 255 : -1, mult ? back : null));
    this.pics.set(id, 1);
    this.out += 'q ' + [r.w, 0, 0, r.h, r.x, H - r.y - r.h].map(n).join(' ') + ' cm /I' + id + ' Do Q\n';
  }
  async picture(img, r, tint, back) {
    if (!img.complete || !img.naturalWidth) await img.decode();
    // Codes for scanning keep their own pixels; other pictures are made no larger than print needs.
    const w = back ? img.naturalWidth : Math.min(img.naturalWidth, Math.round(r.w * 6)), h = Math.max(1, Math.round((w * img.naturalHeight) / img.naturalWidth));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    const c = cv.getContext('2d', { willReadFrequently: true });
    c.imageSmoothingQuality = 'high';
    c.drawImage(img, 0, 0, w, h);
    const px = c.getImageData(0, 0, w, h).data, color = new Uint8Array(w * h * 3), alpha = new Uint8Array(w * h);
    let clear = false;
    for (let i = 0; i < w * h; i++) {
      for (let j = 0; j < 3; j++) color[i * 3 + j] = tint >= 0 ? tint : back ? (px[i * 4 + j] * back[j]) / 255 : px[i * 4 + j];
      alpha[i] = px[i * 4 + 3];
      if (alpha[i] < 255) clear = true;
    }
    const dict = '/Type/XObject/Subtype/Image/Width ' + w + '/Height ' + h + '/BitsPerComponent 8';
    const mask = clear ? await this.doc.w.stream(dict + '/ColorSpace/DeviceGray', alpha) : 0;
    return this.doc.w.stream(dict + '/ColorSpace/DeviceRGB' + (mask ? '/SMask ' + mask + ' 0 R' : ''), color);
  }
  // Distance from the top of a letter's box to the line it stands on, asked from the browser once per style.
  baseline(el, cs) {
    const key = cs.fontFamily + cs.fontSize + cs.fontWeight, seen = this.doc.lines;
    if (!seen.has(key)) {
      const p = document.createElement('div'), t = document.createTextNode('0'), i = document.createElement('i');
      p.style.cssText = 'position:absolute;left:0;top:0;white-space:nowrap;line-height:3;font-family:' + cs.fontFamily + ';font-size:' + cs.fontSize + ';font-weight:' + cs.fontWeight;
      i.style.cssText = 'display:inline-block;width:0;height:0';
      p.append(t, i); this.doc.host.append(p);
      const r = document.createRange();
      r.selectNodeContents(t);
      seen.set(key, i.getBoundingClientRect().bottom - r.getBoundingClientRect().top);
      p.remove();
    }
    return seen.get(key);
  }
  text(node, el, cs) {
    const range = document.createRange(), s = node.data, size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 600 ? 700 : 400;
    const stack = cs.fontFamily.split(',').map((f) => f.replace(/["']/g, '').trim().replace(/^Shantik /, '')).filter((f) => FILES[f]).concat('Noto Naskh Arabic', 'DM Sans');
    const fonts = stack.map((f) => this.doc.fonts[f + (FILES[f][bold] ? bold : 400)]);
    const box = (a, b) => { range.setStart(node, a); range.setEnd(node, b); return range.getBoundingClientRect(); };
    // Letters with their place on the page; the browser has already put mixed Arabic and English in order.
    const chars = [];
    for (let i = 0; i < s.length;) {
      const code = s.codePointAt(i), len = code > 0xffff ? 2 : 1, ch = s.slice(i, i + len), prev = chars[chars.length - 1];
      const r = box(i, i + len), mark = MARK.test(ch);
      if (mark && prev) prev.end = i + len;
      else if (r.width > 0) {
        const font = fonts.find((f) => f.hb.nominalGlyph(/\s/.test(ch) ? 32 : code));
        if (font) chars.push({ at: i, end: i + len, ch: ch, font: font, top: r.top, mid: (r.left + r.right) / 2, h: r.height });
      }
      i += len;
    }
    const same = (a, b) => a && b && Math.abs(a.top - b.top) < size * 0.6;
    chars.forEach((c, i) => {
      const p = chars[i - 1], q = chars[i + 1];
      c.rtl = RTL.test(c.ch) && !/[\u066a-\u066c]/.test(c.ch) ? true : !NEUTRAL.test(c.ch) ? false : same(p, c) ? p.mid > c.mid : same(c, q) ? c.mid > q.mid : cs.direction === 'rtl';
    });
    const color = rgb(cs.color) || [0, 0, 0], drop = this.baseline(el, cs);
    for (let i = 0; i < chars.length;) {
      let j = i + 1;
      while (j < chars.length && chars[j].font === chars[i].font && chars[j].rtl === chars[i].rtl && same(chars[i], chars[j]) && chars[j].at === chars[j - 1].end) j++;
      const a = chars[i], z = chars[j - 1], r = box(a.at, z.end);
      this.run(s.slice(a.at, z.end).replace(/\s/g, ' '), a.font, a.rtl, (r.left - this.x0) * this.k, (Math.min(...chars.slice(i, j).map((c) => c.top)) + drop - this.y0) * this.k, size * this.k, (parseFloat(cs.wordSpacing) || 0) * this.k, color);
      i = j;
    }
  }
  run(str, font, rtl, x, y, size, space, color) {
    const b = new HbBuffer();
    b.addText(str);
    b.setDirection(rtl ? Direction.RTL : Direction.LTR);
    b.setScript(/[\u0600-\u06ff]/.test(str) ? 'Arab' : 'Latn');
    b.setLanguage(rtl ? 'ar' : 'en');
    shape(font.hb, b);
    const k = size / font.upem, infos = b.getGlyphInfos(), spots = b.getGlyphPositions(), starts = [...new Set(infos.map((g) => g.cluster))].sort((p, q) => p - q), said = new Set();
    if (!font.used) { font.used = new Map(); font.hmtx = null; }
    if (!font.hmtx) { const t = tablesOf(font.data); font.hmtx = view(t.hmtx); font.many = view(t.hhea).getUint16(34); }
    this.doc.used.add(font);
    let pen = x, at = NaN, line = NaN, open = '';
    this.out += 'BT ' + ink(color, 'rg') + '/' + font.id + ' ' + n(size) + ' Tf ';
    const shut = () => { if (open) this.out += '[<' + open + '>] TJ '; open = ''; };
    infos.forEach((g, i) => {
      const gid = g.codepoint, p = spots[i], next = starts[starts.indexOf(g.cluster) + 1], text = said.has(g.cluster) ? '' : str.slice(g.cluster, next);
      // A letter made of several shapes is one letter to whoever copies the text: only its base shape carries it.
      const wide = p.xAdvance > 0 || infos.filter((o) => o.cluster === g.cluster).length === 1;
      if (wide) said.add(g.cluster);
      const key = gid + '|' + (wide ? text : '');
      if (!font.used.has(key)) font.used.set(key, { code: font.used.size + 1, gid: gid, text: wide ? text : '' });
      const gx = pen + p.xOffset * k, gy = H - y + p.yOffset * k;
      // Along one line the gaps go inside the same piece of text, so numbers copy out whole.
      if (Math.abs(gy - line) < 0.01) { if (Math.abs(gx - at) >= 0.01) open += '>' + n(((at - gx) * 1000) / size) + '<'; } else { shut(); this.out += '1 0 0 1 ' + n(gx) + ' ' + n(gy) + ' Tm '; line = gy; }
      open += font.used.get(key).code.toString(16).padStart(4, '0');
      at = gx + font.hmtx.getUint16(Math.min(gid, font.many - 1) * 4) * k;
      pen += p.xAdvance * k + (str[g.cluster] === ' ' ? space : 0);
    });
    shut();
    this.out += 'ET\n';
  }
}

// pages: the A4 page elements, as HTML text. Returns the bytes of the PDF.
export async function make(pages, title) {
  const fonts = await load(), host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:900px;zoom:1;pointer-events:none;-webkit-text-size-adjust:100%;text-size-adjust:100%';
  const names = Object.keys(FILES);
  host.innerHTML = pages.map((p) => names.reduce((h, f) => h.replaceAll("'" + f + "'", "'" + own(f) + "'").replaceAll('&quot;' + f + '&quot;', "'" + own(f) + "'"), p)).join('');
  [...host.children].forEach((p) => { p.style.zoom = '1'; p.style.margin = '0'; p.style.boxShadow = 'none'; });
  document.body.append(host);
  try {
    await Promise.all([...host.querySelectorAll('img')].map((i) => i.decode().catch(() => { throw new Error('image'); })));
    const w = new Writer(), root = w.ref(), tree = w.ref(), res = w.ref(), used = new Set(), doc = { fonts: fonts, w: w, host: host, images: new Map(), lines: new Map(), used: used };
    Object.values(fonts).forEach((f) => { f.used = null; });
    const kids = [];
    for (const el of host.children) {
      const p = new Page(el, doc);
      await p.walk(el, [255, 255, 255]);
      const body = await w.stream('', latin(p.out));
      kids.push(w.add('<</Type/Page/Parent ' + tree + ' 0 R/MediaBox[0 0 ' + W + ' ' + H + ']/Resources ' + res + ' 0 R/Contents ' + body + ' 0 R>>'));
    }
    let list = '';
    for (const f of used) { f.sub = subset(f.data, [...f.used.values()].map((c) => c.gid)); const id = w.ref(); await writeFont(w, id, f); list += '/' + f.id + ' ' + id + ' 0 R'; }
    w.set(res, '<</Font<<' + list + '>>/XObject<<' + [...doc.images.values()].map((i) => '/I' + i + ' ' + i + ' 0 R').join('') + '>>>>');
    w.set(tree, '<</Type/Pages/Count ' + kids.length + '/Kids[' + kids.map((i) => i + ' 0 R').join(' ') + ']>>');
    w.set(root, '<</Type/Catalog/Pages ' + tree + ' 0 R/Lang(ar)/ViewerPreferences<</DisplayDocTitle true>>>>');
    const info = w.add('<</Title<feff' + hex(title) + '>/Producer(Shantik)>>');
    return w.end(root, info);
  } finally { host.remove(); }
}
