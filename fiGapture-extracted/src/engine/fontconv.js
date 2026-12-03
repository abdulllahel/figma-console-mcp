"use strict";
/* fiGapture font converter: WOFF / WOFF2 -> desktop font (TTF or OTF), and desktop font -> WOFF.
 * WOFF2 needs a Brotli decoder: vendor/brotli-decode.js sets globalThis.fgBrotliDecompress.
 * Works in a content script, the service worker and Node (for tests). Exposes globalThis.__fgFontConv. */
(() => {
  if (globalThis.__fgFontConv) return;

  const tagStr = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const u16 = (b, o) => (b[o] << 8) | b[o + 1];
  const i16 = (b, o) => { const v = u16(b, o); return v & 0x8000 ? v - 0x10000 : v; };
  const u32 = (b, o) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

  function sniff(b) {
    if (!b || b.length < 12) return null;
    const t = tagStr(b, 0);
    if (t === "wOF2") return "woff2";
    if (t === "wOFF") return "woff";
    if (t === "OTTO") return "otf";
    if (t === "ttcf") return "ttc";
    if (u32(b, 0) === 0x00010000 || t === "true") return "ttf";
    return null;
  }

  async function inflate(bytes) { // zlib (RFC 1950), as WOFF uses
    const ds = new DecompressionStream("deflate");
    const out = new Response(new Blob([bytes]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }
  async function deflate(bytes) {
    const cs = new CompressionStream("deflate");
    const out = new Response(new Blob([bytes]).stream().pipeThrough(cs));
    return new Uint8Array(await out.arrayBuffer());
  }

  // ---- write an sfnt (TTF/OTF) from { tag: bytes } ----
  function calcChecksum(b) {
    let sum = 0;
    const n = b.length & ~3;
    for (let i = 0; i < n; i += 4) sum = (sum + u32(b, i)) >>> 0;
    if (b.length & 3) { let last = 0; for (let i = n; i < b.length; i++) last |= b[i] << (24 - 8 * (i - n)); sum = (sum + (last >>> 0)) >>> 0; }
    return sum;
  }
  function buildSfnt(flavor, tables) {
    const tags = Object.keys(tables).sort();
    const num = tags.length;
    let es = 0; while ((1 << (es + 1)) <= num) es++;
    const sr = (1 << es) * 16;
    let off = 12 + 16 * num, size = off;
    tags.forEach((t) => { size += (tables[t].length + 3) & ~3; });
    const out = new Uint8Array(size), dv = new DataView(out.buffer);
    dv.setUint32(0, flavor); dv.setUint16(4, num); dv.setUint16(6, sr); dv.setUint16(8, es); dv.setUint16(10, num * 16 - sr);
    let headOff = -1;
    tags.forEach((t, i) => {
      const data = tables[t];
      if (t === "head" && data.length >= 12) { data[8] = data[9] = data[10] = data[11] = 0; headOff = off; }
      const d = 12 + 16 * i;
      for (let k = 0; k < 4; k++) out[d + k] = t.charCodeAt(k);
      dv.setUint32(d + 4, calcChecksum(data)); dv.setUint32(d + 8, off); dv.setUint32(d + 12, data.length);
      out.set(data, off); off += (data.length + 3) & ~3;
    });
    if (headOff >= 0) dv.setUint32(headOff + 8, (0xB1B0AFBA - calcChecksum(out)) >>> 0);
    return out;
  }
  function readSfnt(b) {
    const num = u16(b, 4), tables = {};
    for (let i = 0; i < num; i++) {
      const d = 12 + 16 * i, off = u32(b, d + 8), len = u32(b, d + 12);
      tables[tagStr(b, d)] = b.slice(off, off + len);
    }
    return { flavor: u32(b, 0), tables };
  }

  // ---- WOFF 1 ----
  async function woffToSfnt(b) {
    const flavor = u32(b, 4), num = u16(b, 12), tables = {};
    for (let i = 0; i < num; i++) {
      const d = 44 + 20 * i, off = u32(b, d + 4), comp = u32(b, d + 8), orig = u32(b, d + 12);
      const raw = b.subarray(off, off + comp);
      tables[tagStr(b, d)] = comp < orig ? await inflate(raw) : raw.slice();
    }
    return buildSfnt(flavor, tables);
  }
  async function sfntToWoff(sfnt) {
    const { flavor, tables } = readSfnt(sfnt);
    const tags = Object.keys(tables).sort(), num = tags.length, parts = [];
    let off = 44 + 20 * num;
    for (const t of tags) {
      const orig = tables[t], z = await deflate(orig), use = z.length < orig.length ? z : orig;
      parts.push({ t, orig, use, off }); off += (use.length + 3) & ~3;
    }
    const out = new Uint8Array(off), dv = new DataView(out.buffer);
    dv.setUint32(0, 0x774F4646); dv.setUint32(4, flavor); dv.setUint32(8, off); dv.setUint16(12, num);
    dv.setUint32(16, sfnt.length); dv.setUint16(20, 1);
    parts.forEach((p, i) => {
      const d = 44 + 20 * i;
      for (let k = 0; k < 4; k++) out[d + k] = p.t.charCodeAt(k);
      dv.setUint32(d + 4, p.off); dv.setUint32(d + 8, p.use.length); dv.setUint32(d + 12, p.orig.length); dv.setUint32(d + 16, calcChecksum(p.orig));
      out.set(p.use, p.off);
    });
    return out;
  }

  // ---- WOFF 2 ----
  const KNOWN = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep", "CFF ", "VORG", "EBDT", "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH", "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar", "gvar", "hsty", "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill"];

  class Reader {
    constructor(b, o = 0, end = b.length) { this.b = b; this.o = o; this.end = end; }
    need(n) { if (this.o + n > this.end) throw new Error("WOFF2 data is cut short"); }
    u8() { this.need(1); return this.b[this.o++]; }
    u16() { this.need(2); const v = u16(this.b, this.o); this.o += 2; return v; }
    i16() { this.need(2); const v = i16(this.b, this.o); this.o += 2; return v; }
    u32() { this.need(4); const v = u32(this.b, this.o); this.o += 4; return v; }
    bytes(n) { this.need(n); const v = this.b.subarray(this.o, this.o + n); this.o += n; return v; }
    base128() {
      let acc = 0;
      for (let i = 0; i < 5; i++) {
        const c = this.u8();
        if (i === 0 && c === 0x80) throw new Error("bad UIntBase128");
        if (acc & 0xFE000000) throw new Error("bad UIntBase128");
        acc = (acc * 128) + (c & 0x7f);
        if (!(c & 0x80)) return acc;
      }
      throw new Error("bad UIntBase128");
    }
    u255() {
      const c = this.u8();
      if (c === 253) return this.u16();
      if (c === 255) return 253 + this.u8();
      if (c === 254) return 506 + this.u8();
      return c;
    }
  }

  class Writer {
    constructor(n = 1024) { this.b = new Uint8Array(n); this.o = 0; }
    grow(n) { if (this.o + n <= this.b.length) return; let s = this.b.length * 2; while (s < this.o + n) s *= 2; const nb = new Uint8Array(s); nb.set(this.b.subarray(0, this.o)); this.b = nb; }
    u8(v) { this.grow(1); this.b[this.o++] = v & 255; }
    u16(v) { this.grow(2); this.b[this.o++] = (v >> 8) & 255; this.b[this.o++] = v & 255; }
    u32(v) { this.grow(4); this.b[this.o++] = (v >>> 24) & 255; this.b[this.o++] = (v >> 16) & 255; this.b[this.o++] = (v >> 8) & 255; this.b[this.o++] = v & 255; }
    bytes(a) { this.grow(a.length); this.b.set(a, this.o); this.o += a.length; }
    pad4() { while (this.o & 3) this.u8(0); }
    out() { return this.b.slice(0, this.o); }
  }

  function withSign(flag, base) { return flag & 1 ? base : -base; }
  // One point's delta from the glyph stream (WOFF2 "triplet" encoding).
  function triplet(flag, r) {
    let dx, dy;
    if (flag < 10) { dx = 0; dy = withSign(flag, ((flag & 14) << 7) + r.u8()); }
    else if (flag < 20) { dx = withSign(flag, (((flag - 10) & 14) << 7) + r.u8()); dy = 0; }
    else if (flag < 84) { const b0 = flag - 20, b1 = r.u8(); dx = withSign(flag, 1 + (b0 & 0x30) + (b1 >> 4)); dy = withSign(flag >> 1, 1 + ((b0 & 0x0c) << 2) + (b1 & 0x0f)); }
    else if (flag < 120) { const b0 = flag - 84, a = r.u8(), c = r.u8(); dx = withSign(flag, 1 + (Math.floor(b0 / 12) << 8) + a); dy = withSign(flag >> 1, 1 + (((b0 % 12) >> 2) << 8) + c); }
    else if (flag < 124) { const a = r.u8(), b2 = r.u8(), c = r.u8(); dx = withSign(flag, (a << 4) + (b2 >> 4)); dy = withSign(flag >> 1, ((b2 & 0x0f) << 8) + c); }
    else { const a = r.u8(), b = r.u8(), c = r.u8(), d = r.u8(); dx = withSign(flag, (a << 8) + b); dy = withSign(flag >> 1, (c << 8) + d); }
    return [dx, dy];
  }

  // Standard glyf encoding of a simple glyph.
  function writeSimple(w, endPts, xs, ys, on, instr, overlap, bbox) {
    w.u16(endPts.length); w.u16(bbox[0] & 0xffff); w.u16(bbox[1] & 0xffff); w.u16(bbox[2] & 0xffff); w.u16(bbox[3] & 0xffff);
    endPts.forEach((e) => w.u16(e));
    w.u16(instr.length); w.bytes(instr);
    const n = xs.length, flags = new Uint8Array(n), xb = new Writer(n * 2), yb = new Writer(n * 2);
    let px = 0, py = 0;
    for (let i = 0; i < n; i++) {
      let f = on[i] ? 1 : 0;
      if (i === 0 && overlap) f |= 0x40;
      const dx = xs[i] - px, dy = ys[i] - py; px = xs[i]; py = ys[i];
      if (dx === 0) f |= 0x10;
      else if (dx > -256 && dx < 256) { f |= 0x02; if (dx > 0) f |= 0x10; xb.u8(Math.abs(dx)); }
      else xb.u16(dx & 0xffff);
      if (dy === 0) f |= 0x20;
      else if (dy > -256 && dy < 256) { f |= 0x04; if (dy > 0) f |= 0x20; yb.u8(Math.abs(dy)); }
      else yb.u16(dy & 0xffff);
      flags[i] = f;
    }
    for (let i = 0; i < n;) { // run-length the flags
      let r = 0; while (i + r + 1 < n && flags[i + r + 1] === flags[i] && r < 255) r++;
      if (r > 0) { w.u8(flags[i] | 0x08); w.u8(r); } else w.u8(flags[i]);
      i += r + 1;
    }
    w.bytes(xb.out()); w.bytes(yb.out());
  }

  function reconstructGlyf(data, indexFormatOut) {
    const r = new Reader(data);
    r.u16(); // reserved
    const optionFlags = r.u16(), numGlyphs = r.u16(), indexFormat = r.u16();
    const sizes = []; for (let i = 0; i < 7; i++) sizes.push(r.u32());
    let o = r.o;
    const streams = sizes.map((s) => { const st = new Reader(data, o, o + s); o += s; return st; });
    const [nContour, nPoints, flagS, glyphS, compS, bboxS, instrS] = streams;
    let overlapBits = null;
    if (optionFlags & 1) overlapBits = data.subarray(o, o + ((numGlyphs + 7) >> 3));
    const bboxBitmapLen = 4 * ((numGlyphs + 31) >> 5);
    const bboxBitmap = bboxS.bytes(bboxBitmapLen);
    const hasBbox = (i) => (bboxBitmap[i >> 3] >> (7 - (i & 7))) & 1;
    const glyf = new Writer(data.length * 2), offsets = new Array(numGlyphs + 1), xMins = new Int16Array(numGlyphs);
    for (let g = 0; g < numGlyphs; g++) {
      offsets[g] = glyf.o;
      const nc = nContour.i16();
      if (nc === 0) { if (hasBbox(g)) throw new Error("empty glyph with a bounding box"); continue; }
      if (nc === -1) { // composite
        if (!hasBbox(g)) throw new Error("composite glyph without a bounding box");
        const bb = [bboxS.i16(), bboxS.i16(), bboxS.i16(), bboxS.i16()]; xMins[g] = bb[0];
        const start = compS.o; let flags, haveInstr = false;
        do {
          flags = compS.u16(); compS.u16();
          let n = flags & 0x0001 ? 4 : 2;
          if (flags & 0x0008) n += 2; else if (flags & 0x0040) n += 4; else if (flags & 0x0080) n += 8;
          compS.bytes(n);
          if (flags & 0x0100) haveInstr = true;
        } while (flags & 0x0020);
        const comp = data.subarray(start, compS.o);
        glyf.u16(0xffff); bb.forEach((v) => glyf.u16(v & 0xffff)); glyf.bytes(comp);
        if (haveInstr) { const il = glyphS.u255(); glyf.u16(il); glyf.bytes(instrS.bytes(il)); }
      } else { // simple
        const endPts = []; let total = 0;
        for (let c = 0; c < nc; c++) { total += nPoints.u255(); endPts.push(total - 1); }
        const xs = new Int32Array(total), ys = new Int32Array(total), on = new Uint8Array(total);
        let x = 0, y = 0;
        for (let p = 0; p < total; p++) {
          const fl = flagS.u8(), d = triplet(fl & 0x7f, glyphS);
          x += d[0]; y += d[1]; xs[p] = x; ys[p] = y; on[p] = fl & 0x80 ? 0 : 1;
        }
        const il = glyphS.u255(), instr = instrS.bytes(il);
        let bb;
        if (hasBbox(g)) bb = [bboxS.i16(), bboxS.i16(), bboxS.i16(), bboxS.i16()];
        else { let a = Infinity, b = Infinity, c = -Infinity, e = -Infinity; for (let p = 0; p < total; p++) { a = Math.min(a, xs[p]); b = Math.min(b, ys[p]); c = Math.max(c, xs[p]); e = Math.max(e, ys[p]); } bb = total ? [a, b, c, e] : [0, 0, 0, 0]; }
        xMins[g] = bb[0];
        const overlap = overlapBits && (overlapBits[g >> 3] >> (7 - (g & 7))) & 1;
        writeSimple(glyf, endPts, xs, ys, on, instr, overlap, bb);
      }
      glyf.pad4();
    }
    offsets[numGlyphs] = glyf.o;
    const fmt = indexFormatOut != null ? indexFormatOut : indexFormat;
    const loca = new Writer((numGlyphs + 1) * 4);
    offsets.forEach((v) => (fmt ? loca.u32(v) : loca.u16(v >> 1)));
    return { glyf: glyf.out(), loca: loca.out(), numGlyphs, indexFormat: fmt, xMins, empty: offsets.map((v, i) => i < numGlyphs && offsets[i + 1] === v) };
  }

  function reconstructHmtx(data, numGlyphs, numHMetrics, xMins, empty) {
    const r = new Reader(data), flags = r.u8();
    const adv = []; for (let i = 0; i < numHMetrics; i++) adv.push(r.u16());
    const lsb = [];
    for (let i = 0; i < numHMetrics; i++) lsb.push(flags & 1 ? (empty[i] ? 0 : xMins[i]) : r.i16());
    for (let i = numHMetrics; i < numGlyphs; i++) lsb.push(flags & 2 ? (empty[i] ? 0 : xMins[i]) : r.i16());
    const w = new Writer(numHMetrics * 4 + (numGlyphs - numHMetrics) * 2);
    for (let i = 0; i < numGlyphs; i++) { if (i < numHMetrics) w.u16(adv[i]); w.u16(lsb[i] & 0xffff); }
    return w.out();
  }

  function woff2ToSfnt(b) {
    if (typeof globalThis.fgBrotliDecompress !== "function") throw new Error("Brotli decoder missing");
    const r = new Reader(b);
    r.u32(); const flavor = r.u32(); r.u32(); const numTables = r.u16(); r.u16();
    r.u32(); const totalCompressed = r.u32(); r.u16(); r.u16(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32();
    if (flavor === 0x74746366) throw new Error("font collections (.ttc) are not supported");
    const dir = [];
    for (let i = 0; i < numTables; i++) {
      const fl = r.u8(), ti = fl & 0x3f, tag = ti === 63 ? tagStr(r.bytes(4), 0) : KNOWN[ti];
      const ver = (fl >> 6) & 3, origLength = r.base128();
      const transformed = tag === "glyf" || tag === "loca" ? ver !== 3 : ver !== 0;
      const len = transformed ? r.base128() : origLength;
      dir.push({ tag, origLength, transformed, len });
    }
    const stream = globalThis.fgBrotliDecompress(b.subarray(r.o, r.o + totalCompressed));
    let off = 0; const raw = {};
    dir.forEach((t) => { raw[t.tag] = stream.subarray(off, off + t.len); off += t.len; });
    const tables = {}, info = {};
    dir.forEach((t) => { if (!t.transformed) tables[t.tag] = raw[t.tag].slice(); });
    const g = dir.find((t) => t.tag === "glyf");
    if (g && g.transformed) {
      const head = tables.head, fmt = head ? i16(head, 50) : null;
      const rec = reconstructGlyf(raw.glyf, fmt);
      tables.glyf = rec.glyf; tables.loca = rec.loca; Object.assign(info, rec);
    }
    const h = dir.find((t) => t.tag === "hmtx");
    if (h && h.transformed) {
      if (!info.xMins) throw new Error("hmtx transform without glyf transform");
      tables.hmtx = reconstructHmtx(raw.hmtx, info.numGlyphs, u16(tables.hhea, 34), info.xMins, info.empty);
    }
    return buildSfnt(flavor, tables);
  }

  // ---- public ----
  // Any supported font -> { bytes, ext } in the asked format ('desktop' | 'woff' | 'original').
  async function convert(bytes, want, origExt) {
    const kind = sniff(bytes);
    if (!kind) throw new Error("not a font file");
    if (want === "original") return { bytes, ext: kind === "ttc" ? "ttc" : kind };
    let sfnt = bytes;
    if (kind === "woff2") sfnt = woff2ToSfnt(bytes);
    else if (kind === "woff") sfnt = await woffToSfnt(bytes);
    else if (kind === "ttc") return { bytes, ext: "ttc" };
    const ext = tagStr(sfnt, 0) === "OTTO" ? "otf" : "ttf";
    if (want === "woff") return { bytes: kind === "woff" ? bytes : await sfntToWoff(sfnt), ext: "woff" };
    return { bytes: sfnt, ext };
  }
  // Family / style names inside a desktop font (name table IDs 1, 2, 4, 16, 17).
  function names(sfnt) {
    try {
      const { tables } = readSfnt(sfnt), n = tables.name; if (!n) return {};
      const count = u16(n, 2), so = u16(n, 4), out = {};
      for (let i = 0; i < count; i++) {
        const d = 6 + 12 * i, pid = u16(n, d), eid = u16(n, d + 2), id = u16(n, d + 6), len = u16(n, d + 8), off = u16(n, d + 10);
        if (![1, 2, 4, 16, 17].includes(id) || out[id]) continue;
        const s = n.subarray(so + off, so + off + len);
        if (pid === 3 || pid === 0) { let t = ""; for (let k = 0; k + 1 < s.length; k += 2) t += String.fromCharCode(u16(s, k)); out[id] = t; }
        else if (pid === 1 && eid === 0) out[id] = String.fromCharCode(...s);
      }
      return out;
    } catch (e) { return {}; }
  }
  globalThis.__fgFontConv = { sniff, convert, woff2ToSfnt, woffToSfnt, sfntToWoff, names };
})();
