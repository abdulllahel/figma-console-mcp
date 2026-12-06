"use strict";
/* fiGapture fonts (service worker side): load the font finder into the page, and fetch a font or
 * stylesheet the page itself may not read (needs access to all sites). Loaded by service-worker.js. */
const FONT_SCRIPTS = ["vendor/brotli-decode.js", "src/engine/fontconv.js", "src/content/fonts.js"];
const FONT_MAX_BYTES = 40 * 1024 * 1024;

function fontsB64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(bin);
}

async function fontsMessage(m, tab) {
  switch (m.action) {
    case "fonts:inject": {
      if (!tab || !tab.id) return { ok: false, error: "No page" };
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", files: FONT_SCRIPTS });
      return { ok: true };
    }
    case "fonts:fetch": {
      let u; try { u = new URL(m.url); } catch (e) { return { ok: false, error: "bad link" }; }
      if (!/^https?:$/.test(u.protocol)) return { ok: false, error: "unsupported link" };
      if (!(await chrome.permissions.contains({ origins: [u.origin + "/*"] }))) return { ok: false, needAccess: true, error: "fiGapture needs access to " + u.hostname };
      try {
        const r = await fetch(u.href, { credentials: "omit", referrer: tab && tab.url ? tab.url : undefined, referrerPolicy: "unsafe-url" });
        if (!r.ok) return { ok: false, error: "HTTP " + r.status };
        if (m.as === "text") return { ok: true, text: await r.text() };
        const b = new Uint8Array(await r.arrayBuffer());
        if (b.length > FONT_MAX_BYTES) return { ok: false, error: "file is larger than 40 MB" };
        return { ok: true, b64: fontsB64(b) };
      } catch (e) { return { ok: false, error: String(e.message || e) }; }
    }
    case "fonts:access": // same small window the batch capture uses to ask for access to all sites
      chrome.windows.create({ url: chrome.runtime.getURL("pages/permissions/index.html"), type: "popup", width: 450, height: 350 });
      return { ok: true };
  }
  return { ok: false, error: "unknown action" };
}

// Page capture: the page's fonts as desktop files (see __fgFonts.forCapture), for installing on the Figma side.
async function fontsForCapture(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", files: FONT_SCRIPTS });
    const r = await chrome.scripting.executeScript({ target: { tabId }, world: "ISOLATED", func: () => (window.__fgFonts && window.__fgFonts.forCapture ? window.__fgFonts.forCapture() : []) });
    return (r && r[0] && r[0].result) || [];
  } catch (e) { console.warn("[fiGapture] fonts for capture", e); return []; }
}
