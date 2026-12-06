"use strict";
/* fiGapture fonts: find every web font a page declares (@font-face), and download the chosen ones as one
 * .zip, converted to the chosen format (needs src/engine/fontconv.js + vendor/brotli-decode.js).
 * window.__fgFonts = { find(), download(items, format, onProgress) } */
(() => {
  if (window.__fgFonts) return;
  const send = (m) => new Promise((res) => { try { chrome.runtime.sendMessage(m, (r) => res(chrome.runtime.lastError ? { ok: false, error: "Reload this page: fiGapture was updated." } : (r || { ok: false }))); } catch (e) { res({ ok: false, error: "Reload this page: fiGapture was updated." }); } });
  const b64ToBytes = (s) => { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };

  // Page fetch first (fonts are served with CORS headers, and the page's cookies/referrer apply); the
  // extension's own fetch when the page is not allowed to read the file.
  async function getBytes(url) {
    if (url.startsWith("data:")) return new Uint8Array(await (await fetch(url)).arrayBuffer());
    try { const r = await fetch(url); if (r.ok) return new Uint8Array(await r.arrayBuffer()); } catch (e) {}
    const r = await send({ action: "fonts:fetch", url, as: "bytes" });
    if (r && r.ok) return b64ToBytes(r.b64);
    throw new Error(r && r.needAccess ? "NEED_ACCESS" : (r && r.error) || "download failed");
  }
  async function getText(url) {
    try { const r = await fetch(url); if (r.ok) return await r.text(); } catch (e) {}
    const r = await send({ action: "fonts:fetch", url, as: "text" });
    if (r && r.ok) return r.text;
    return null;
  }

  const clean = (v) => String(v || "").trim().replace(/^["']|["']$/g, "").trim();
  // "url(a.woff2) format('woff2'), local(X), url(b.woff)" -> [{ url, format }]
  function parseSrc(src, base) {
    const out = [], re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)(?:\s*format\(\s*["']?([^"')]+)["']?\s*\))?/g;
    let m;
    while ((m = re.exec(src))) {
      const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!raw) continue;
      let url; try { url = new URL(raw, base).href; } catch (e) { continue; }
      let fmt = (m[4] || "").toLowerCase();
      if (!fmt) { const ext = (raw.split(/[?#]/)[0].match(/\.(woff2|woff|ttf|otf|eot|svg)$/i) || [])[1]; fmt = ext ? ext.toLowerCase() : (raw.startsWith("data:") ? (raw.match(/^data:[^;,]*?(woff2|woff|ttf|otf|sfnt|opentype|truetype)/i) || [])[1] || "" : ""); }
      fmt = fmt.replace("truetype", "ttf").replace("opentype", "otf").replace(/-variations$/, "");
      if (fmt === "embedded-opentype" || fmt === "eot" || fmt === "svg") continue;
      out.push({ url, format: fmt });
    }
    return out;
  }

  function faceFrom(style, base) {
    const family = clean(style.getPropertyValue("font-family"));
    const srcs = parseSrc(style.getPropertyValue("src"), base);
    if (!family || !srcs.length) return null;
    return {
      family, srcs,
      weight: (style.getPropertyValue("font-weight") || "400").trim().replace(/^normal$/, "400").replace(/^bold$/, "700"),
      style: (style.getPropertyValue("font-style") || "normal").trim().split(/\s+/)[0],
      stretch: (style.getPropertyValue("font-stretch") || "").trim(),
      range: (style.getPropertyValue("unicode-range") || "").trim(),
    };
  }

  async function walkRules(rules, base, out, depth, seenSheets) {
    for (const rule of Array.from(rules || [])) {
      if (rule.type === 5 || rule.constructor?.name === "CSSFontFaceRule") { const f = faceFrom(rule.style, base); if (f) out.push(f); }
      else if (rule.type === 3 && rule.href) { // @import
        const href = new URL(rule.href, base).href;
        let inner = null; try { inner = rule.styleSheet && rule.styleSheet.cssRules; } catch (e) {}
        if (inner) await walkRules(inner, href, out, depth + 1, seenSheets); else await walkText(href, out, depth + 1, seenSheets);
      } else if (rule.cssRules) await walkRules(rule.cssRules, base, out, depth, seenSheets);
    }
  }
  // A stylesheet the page may not read (another site): fetch its text and parse it here.
  async function walkText(href, out, depth, seenSheets) {
    if (depth > 4 || seenSheets.has(href)) return; seenSheets.add(href);
    const text = await getText(href); if (!text) return;
    const imports = []; text.replace(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?[^;]*;/g, (_, u) => { try { imports.push(new URL(u, href).href); } catch (e) {} return _; });
    for (const u of imports) await walkText(u, out, depth + 1, seenSheets);
    const sheet = new CSSStyleSheet();
    try { sheet.replaceSync(text.replace(/@import[^;]*;/g, "")); } catch (e) { return; }
    await walkRules(sheet.cssRules, href, out, depth, seenSheets);
  }

  const WEIGHTS = { 100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium", 600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black" };
  function styleName(f) {
    const ws = f.weight.split(/\s+/);
    let w = ws.length > 1 && ws[0] !== ws[1] ? "Variable" : (WEIGHTS[Math.round(parseInt(ws[0], 10) / 100) * 100] || ws[0]);
    const it = /italic|oblique/i.test(f.style);
    if (it) w = w === "Regular" ? "Italic" : w + " Italic";
    return w;
  }
  // Which character set a unicode-range part covers (sites often split one font into several files).
  function rangeName(r) {
    if (!r) return "";
    // Name the part after the biggest block of characters it covers (Google-Fonts-style subsets).
    let best = null, size = -1;
    (r.match(/U\+[0-9A-F?]+(?:-[0-9A-F]+)?/gi) || []).forEach((x) => {
      const [lo, hi] = x.slice(2).split("-"), a = parseInt(lo.replace(/\?/g, "0"), 16), b = hi ? parseInt(hi, 16) : parseInt(lo.replace(/\?/g, "F"), 16);
      if (b - a > size) { size = b - a; best = a; }
    });
    if (best == null) return "";
    const BLOCKS = [[0x0, 0xFF, "Latin"], [0x100, 0x2FF, "Latin Ext"], [0x300, 0x36F, "Accents"], [0x370, 0x3FF, "Greek"], [0x400, 0x45F, "Cyrillic"], [0x460, 0x52F, "Cyrillic Ext"], [0x530, 0x58F, "Armenian"], [0x590, 0x5FF, "Hebrew"], [0x600, 0x6FF, "Arabic"], [0x900, 0xDFF, "Indic"], [0xE00, 0xE7F, "Thai"], [0x10A0, 0x10FF, "Georgian"], [0x1C80, 0x1C8F, "Cyrillic Ext"], [0x1E00, 0x1E9F, "Latin Ext"], [0x1EA0, 0x1EFF, "Vietnamese"], [0x1F00, 0x1FFF, "Greek Ext"], [0x2000, 0x2BFF, "Symbols"], [0x2C60, 0x2C7F, "Latin Ext"], [0x2DE0, 0x2DFF, "Cyrillic Ext"], [0x3000, 0x9FFF, "CJK"], [0xA640, 0xA69F, "Cyrillic Ext"], [0xA720, 0xA7FF, "Latin Ext"], [0xAC00, 0xD7AF, "Korean"], [0x1F000, 0x1FAFF, "Emoji"]];
    const hit = BLOCKS.find(([lo, hi]) => best >= lo && best <= hi);
    return hit ? hit[2] : "U+" + best.toString(16).toUpperCase();
  }

  async function find() {
    const faces = [], seenSheets = new Set();
    const sheets = Array.from(document.styleSheets).concat(Array.from(document.adoptedStyleSheets || []));
    for (const s of sheets) {
      const base = s.href || document.baseURI;
      let rules = null; try { rules = s.cssRules; } catch (e) {}
      if (rules) await walkRules(rules, base, faces, 0, seenSheets);
      else if (s.href) await walkText(s.href, faces, 0, seenSheets);
    }
    // In use on this page = the browser loaded it.
    const loaded = new Set();
    const normW = (w) => String(w || "400").trim().replace(/^normal$/, "400").replace(/^bold$/, "700");
    const normS = (v) => String(v || "normal").trim().split(/\s+/)[0];
    try { document.fonts.forEach((ff) => { if (ff.status === "loaded") loaded.add(clean(ff.family).toLowerCase() + "|" + normW(ff.weight) + "|" + normS(ff.style)); }); } catch (e) {}
    const byKey = new Map();
    faces.forEach((f) => {
      // The same style declared twice with a different file is kept twice: sites do this with different fonts.
      const key = [f.family.toLowerCase(), f.weight, f.style, f.stretch, f.range, f.srcs[0].url].join("|");
      if (byKey.has(key)) return;
      const part = rangeName(f.range);
      byKey.set(key, {
        id: "f" + byKey.size, family: f.family, weight: f.weight, style: f.style, stretch: f.stretch, range: f.range, part,
        styleName: styleName(f), srcs: f.srcs, format: f.srcs[0].format || "?",
        used: loaded.has(f.family.toLowerCase() + "|" + f.weight + "|" + f.style),
      });
    });
    const list = Array.from(byKey.values());
    // A part label only matters when one style is split over several files.
    const count = {}; list.forEach((f) => { const k = f.family + "|" + f.styleName; count[k] = (count[k] || 0) + 1; });
    list.forEach((f) => { if (count[f.family + "|" + f.styleName] < 2) f.part = ""; });
    list.sort((a, b) => a.family.localeCompare(b.family) || (parseInt(a.weight, 10) - parseInt(b.weight, 10)) || a.style.localeCompare(b.style) || a.part.localeCompare(b.part));
    return list;
  }

  // ---- zip (stored, no compression: font files are compressed already or get it from the OS) ----
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (b) => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function zip(files) {
    const enc = new TextEncoder(), parts = [], central = [];
    let off = 0;
    const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    files.forEach((f) => {
      const name = enc.encode(f.name), crc = crc32(f.bytes), h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true); h.setUint32(18, f.bytes.length, true); h.setUint32(22, f.bytes.length, true);
      h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), name, f.bytes);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true); c.setUint32(20, f.bytes.length, true); c.setUint32(24, f.bytes.length, true);
      c.setUint16(28, name.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), name);
      off += 30 + name.length + f.bytes.length;
    });
    const csize = central.reduce((s, p) => s + p.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
    return new Blob(parts.concat(central, [new Uint8Array(e.buffer)]), { type: "application/zip" });
  }

  const safe = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "").replace(/\s+/g, " ").trim().slice(0, 80) || "Font";
  // Best source file for the format asked: no conversion when the site already has it.
  // Sources in the order to try: the best one for the format first, then the rest (a site may list a missing file).
  function srcOrder(f, format) {
    const order = format === "desktop" ? ["ttf", "otf", "woff", "woff2"] : format === "woff" ? ["woff", "ttf", "otf", "woff2"] : null;
    if (!order) return f.srcs.slice();
    const rank = (x) => { const i = order.indexOf(x.format); return i < 0 ? order.length : i; };
    return f.srcs.slice().sort((a, b) => rank(a) - rank(b));
  }
  // The weight stored in the font itself (OS/2 usWeightClass), 400 when unknown.
  const os2Weight = (b) => { try { const n = (b[4] << 8) | b[5]; for (let i = 0; i < n; i++) { const d = 12 + 16 * i; if (String.fromCharCode(b[d], b[d + 1], b[d + 2], b[d + 3]) === "OS/2") { const o = ((b[d + 8] << 24) >>> 0) + (b[d + 9] << 16) + (b[d + 10] << 8) + b[d + 11]; return ((b[o + 4] << 8) | b[o + 5]) || 400; } } } catch (e) {} return 400; };
  const hasTable = (b, tag) => { try { const n = (b[4] << 8) | b[5]; for (let i = 0; i < n; i++) { const d = 12 + 16 * i; if (String.fromCharCode(b[d], b[d + 1], b[d + 2], b[d + 3]) === tag) return true; } } catch (e) {} return false; };

  async function download(items, format, onProgress) {
    const conv = window.__fgFontConv;
    if (!conv) throw new Error("font converter not loaded");
    const files = [], failed = [], names = new Set();
    let needAccess = false;
    for (let i = 0; i < items.length; i++) {
      const f = items[i];
      onProgress && onProgress(i, items.length, f);
      try {
        let out = null, lastErr = null;
        for (const src of srcOrder(f, format)) {
          try { out = await conv.convert(await getBytes(src.url), format); break; } catch (e) { lastErr = e; }
        }
        if (!out) throw lastErr || new Error("no file");
        // "Variable" only when the file really is one (a static file may be declared for a weight range).
        let style = f.styleName;
        if (/Variable/.test(style) && (out.ext === "ttf" || out.ext === "otf") && !hasTable(out.bytes, "fvar")) style = style.replace("Variable", WEIGHTS[Math.round(os2Weight(out.bytes) / 100) * 100] || "Regular").replace("Regular Italic", "Italic");
        let base = safe(f.family) + "-" + safe(style).replace(/ /g, "") + (f.part ? "-" + safe(f.part).replace(/ /g, "") : "");
        let name = safe(f.family) + "/" + base + "." + out.ext, k = 2;
        while (names.has(name)) name = safe(f.family) + "/" + base + "-" + k++ + "." + out.ext;
        names.add(name);
        files.push({ name, bytes: out.bytes });
      } catch (e) {
        if (String(e.message) === "NEED_ACCESS") needAccess = true;
        failed.push({ family: f.family, style: f.styleName, error: String(e.message || e) });
      }
    }
    onProgress && onProgress(items.length, items.length, null);
    if (!files.length) return { ok: false, failed, needAccess };
    if (failed.length) files.push({ name: "NOT DOWNLOADED.txt", bytes: new TextEncoder().encode(failed.map((x) => `${x.family} ${x.style}: ${x.error}`).join("\n") + "\n") });
    const host = (location.hostname || "page").replace(/^www\./, "");
    const blob = zip(files), url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url; a.download = `${host} fonts.zip`; a.style.display = "none";
    (document.body || document.documentElement).appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return { ok: true, count: files.length - (failed.length ? 1 : 0), failed, needAccess, bytes: blob.size, name: a.download };
  }

  // For a page capture: the fonts the page uses, one desktop file (TTF/OTF) per family and style, so the
  // Figma side can install the ones this computer does not have. Latin part only when a style is split.
  const bytesToB64 = (b) => { let bin = ""; for (let i = 0; i < b.length; i += 8192) bin += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return btoa(bin); };
  async function forCapture(maxBytes) {
    const conv = window.__fgFontConv;
    if (!conv) return [];
    let list = await find();
    const used = list.filter((f) => f.used);
    if (used.length) list = used;
    const isLatin = (f) => !f.part || f.part === "Latin";
    const pick = new Map();
    list.forEach((f) => {
      const k = f.family.toLowerCase() + "|" + f.styleName, cur = pick.get(k);
      if (!cur || (isLatin(f) && !isLatin(cur))) pick.set(k, f);
    });
    const out = [], limit = maxBytes || 30 * 1024 * 1024;
    let total = 0;
    for (const f of pick.values()) {
      let o = null;
      for (const src of srcOrder(f, "desktop")) { try { o = await conv.convert(await getBytes(src.url), "desktop"); break; } catch (e) {} }
      if (!o || total + o.bytes.length > limit) continue;
      total += o.bytes.length;
      let style = f.styleName;
      if (/Variable/.test(style) && !hasTable(o.bytes, "fvar")) style = style.replace("Variable", WEIGHTS[Math.round(os2Weight(o.bytes) / 100) * 100] || "Regular").replace("Regular Italic", "Italic");
      let names = null; try { names = conv.names(o.bytes); } catch (e) {}
      out.push({
        family: f.family, style, weight: f.weight, italic: /italic|oblique/i.test(f.style),
        internalFamily: (names && (names[16] || names[1])) || f.family, internalStyle: (names && (names[17] || names[2])) || style,
        file: safe(f.family).replace(/ /g, "") + "-" + safe(style).replace(/ /g, "") + "." + o.ext,
        b64: bytesToB64(o.bytes),
      });
    }
    return out;
  }

  window.__fgFonts = { find, download, parseSrc, zip, forCapture };
})();
