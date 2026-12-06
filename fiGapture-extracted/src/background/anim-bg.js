"use strict";
/* fiGapture: make scroll-animated pages capturable. The three fgAnimMain* functions run in the page's own
 * world (MAIN), where the site's libraries live:
 *  - prep:    switch smooth scrolling off (GSAP ScrollSmoother, or any fixed / clipping wrapper one screen tall
 *             that holds the whole page), so the page lies in normal flow and normal scrolling reaches it.
 *  - finish:  after the fast scroll, put scroll animations at their end state and hold them there.
 *  - restore: after the screenshots, put everything back (smooth scrolling recreated with its own settings).
 * Loaded by service-worker.js; the capture engine asks for each step with fgAnim:* messages. */

function fgAnimMainPrep() {
  const old = window.__fgAnim;
  if (old && old.active) return { already: true };
  const s = (window.__fgAnim = { active: true, smoother: null, marked: [], body: null, triggers: [], sheet: null, styleEl: null, sx: scrollX, sy: scrollY });
  const out = { libs: [] };
  try {
    const SS = window.ScrollSmoother, sm = SS && SS.get && SS.get();
    if (sm) { s.smoother = Object.assign({}, sm.vars); sm.kill(); out.libs.push("ScrollSmoother"); }
  } catch (e) { out.err = String(e && e.message); }
  // Other smooth-scroll wrappers: a visible box one screen tall, fixed or clipping, that holds most of the page.
  try {
    const vh = innerHeight, vw = innerWidth, total = document.body ? document.body.getElementsByTagName("*").length : 0;
    const cands = document.querySelectorAll("body > *, body > * > *, body > * > * > *");
    for (const el of cands) {
      if (el.closest("[data-fg-unsmooth]")) continue;
      const r = el.getBoundingClientRect();
      if (r.height > vh + 2 || r.height < vh * 0.6 || r.width < vw * 0.6) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.05) continue;
      if (!(cs.position === "fixed" || /^(hidden|clip)$/.test(cs.overflowY))) continue;
      const kid = [...el.children].sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
      const inner = Math.max(el.scrollHeight, kid ? kid.getBoundingClientRect().height : 0);
      if (inner < vh * 2) continue;
      if (total && el.getElementsByTagName("*").length < total * 0.5) continue; // a menu or pop-up, not the page
      el.setAttribute("data-fg-unsmooth", "wrap"); s.marked.push(el);
      if (kid) { kid.setAttribute("data-fg-unsmooth", "content"); s.marked.push(kid); }
      out.libs.push("wrapper " + String(el.className || el.id || el.tagName).slice(0, 40));
    }
  } catch (e) {}
  if (s.marked.length) {
    // A stylesheet rule with !important beats the library rewriting the inline transform every frame.
    const css = "[data-fg-unsmooth=wrap]{position:relative!important;inset:auto!important;height:auto!important;max-height:none!important;overflow:visible!important;transform:none!important}" +
      "[data-fg-unsmooth=content]{transform:none!important;translate:none!important}";
    try { const sh = new CSSStyleSheet(); sh.replaceSync(css); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sh]; s.sheet = sh; }
    catch (e) { const st = document.createElement("style"); st.textContent = css; (document.head || document.documentElement).appendChild(st); s.styleEl = st; }
    const b = document.body; // the library's scroll spacer would add a second page height
    if (b && b.style.height) { s.body = b.style.getPropertyValue("height"); b.style.removeProperty("height"); }
  }
  try { if (window.ScrollTrigger) window.ScrollTrigger.refresh(); } catch (e) {}
  out.marked = s.marked.length; out.docH = document.documentElement.scrollHeight;
  return out;
}

function fgAnimMainFinish() {
  const s = window.__fgAnim || (window.__fgAnim = { active: true, smoother: null, marked: [], body: null, triggers: [], sheet: null, styleEl: null, refresh: null });
  s.called = s.called || new WeakSet();
  s.merged = s.merged || [];
  const out = { finished: 0, held: 0, tweens: 0, called: 0, merged: 0 };
  const cbs = ["onEnter", "onUpdate", "onToggle"];
  const identity = (t) => !t || t === "none" || /^matrix\(1, 0, 0, 1, 0, 0\)$/.test(t) || /^matrix3d\(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1\)$/.test(t);
  // Text split into one element per letter/word/line (GSAP SplitText and similar: an aria-label on the element,
  // aria-hidden on the pieces) becomes one text again, so Figma gets one text layer instead of one per letter.
  // Only when the pieces look exactly like plain text now (same font and colour, no movement, fully shown).
  const merge = () => {
    document.querySelectorAll("[aria-label]").forEach((el) => {
      const prev = el.__fgMerged ? s.merged.find((m) => m.el === el) : null;
      if (prev && prev.parts.every((n) => n.parentNode === el)) return; // still merged; else the site split it again
      const kids = Array.from(el.children);
      if (!kids.length || !kids.every((k) => k.getAttribute("aria-hidden") === "true")) return;
      const norm = (x) => String(x || "").replace(/\s+/g, "").toLowerCase();
      if (norm(el.textContent) !== norm(el.getAttribute("aria-label"))) return;
      const base = getComputedStyle(el), keys = ["color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "letterSpacing", "textTransform"];
      const ref = {}; keys.forEach((k) => { ref[k] = base[k]; });
      for (const d of el.querySelectorAll("*")) {
        const c = getComputedStyle(d);
        if (c.display === "none" || c.visibility !== "visible" || parseFloat(c.opacity) < 0.99) return;
        if (!identity(c.transform) || (c.translate && c.translate !== "none") || c.backgroundClip === "text" || c.webkitBackgroundClip === "text") return;
        if (keys.some((k) => c[k] !== ref[k])) return;
      }
      const orig = Array.from(el.childNodes), parts = [];
      // Keep every line break the page shows: lines can sit several levels down (line mask > line > word > letter),
      // so walk the text in order and break wherever the text drops to a new line on screen.
      const lh = parseFloat(base.lineHeight) || parseFloat(base.fontSize) * 1.2 || 16;
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rg = document.createRange();
      const lines = [""];
      let top = null;
      for (let t = walk.nextNode(); t; t = walk.nextNode()) {
        const v = t.nodeValue || "";
        if (v.trim()) {
          rg.selectNodeContents(t);
          const r = rg.getClientRects()[0];
          if (r) {
            if (top !== null && r.top > top + lh * 0.5) lines.push("");
            if (top === null || r.top > top + lh * 0.5) top = r.top;
          }
        }
        lines[lines.length - 1] += v;
      }
      lines.forEach((l, i) => {
        if (i) parts.push(document.createElement("br"));
        parts.push(document.createTextNode(lines.length > 1 ? l.replace(/^\s+|\s+$/g, "") : l));
      });
      el.replaceChildren(...parts);
      el.__fgMerged = true; out.merged++;
      if (prev) { prev.orig = orig; prev.parts = parts; } else s.merged.push({ el, orig, parts });
    });
  };
  const apply = () => {
    try {
      const ST = window.ScrollTrigger;
      if (ST) ST.getAll().forEach((t) => {
        try { const tw = t.getTween && t.getTween(); if (tw) tw.kill(); } catch (e) {} // a scrub still easing back would undo the end state
        if (t.animation && t.animation.progress() < 1) { t.animation.progress(1); out.finished++; }
        // A trigger still short of its end (its scroller was the switched-off smooth wrapper, so it never moved):
        // run the site's own callbacks once as if it had been scrolled through, so scripted reveals show.
        if (!s.called.has(t) && t.progress < 1 && cbs.some((k) => typeof t.vars[k] === "function")) {
          s.called.add(t);
          const self = Object.create(t, { progress: { value: 1 }, direction: { value: 1 }, isActive: { value: true } });
          cbs.forEach((k) => { try { if (typeof t.vars[k] === "function") t.vars[k].call(t, self); } catch (e) {} });
          out.called++;
        }
        if (t.enabled !== false) { t.disable(false); s.triggers.push(t); out.held++; } // no reverse when scrolled back up
      });
    } catch (e) {}
    try { // freeze: a refresh (image loads, the screenshot resize) would recompute every trigger from scroll 0 and undo the above
      const ST = window.ScrollTrigger;
      if (ST && !s.refresh) {
        s.refresh = ST.refresh; ST.refresh = function () {};
        ST.config({ autoRefreshEvents: "none" });
      }
    } catch (e) {}
    try {
      const g = window.gsap;
      if (g && g.globalTimeline) g.globalTimeline.getChildren(true, true, false).forEach((t) => {
        if (t.paused() || (t.repeat && t.repeat() !== 0)) return; // menus, hovers and loops stay as they are
        if (t.progress() < 1) { t.progress(1); out.tweens++; }
      });
    } catch (e) {}
    try { merge(); } catch (e) {}
  };
  apply();
  // Hold the end state until the capture is over: a site may rebuild its animations (a resize, a re-split of
  // its text, a lazy image) and start them from the beginning again.
  if (!s.hold) s.hold = setInterval(() => { if (window.__fgAnim === s && s.active) apply(); }, 300);
  // Freeze scroll-linked styles (Webflow "while scrolling" interactions, parallax, scroll sliders): the screenshots
  // scroll the page piece by piece, and these would move again, so the screenshots no longer matched the layers.
  // Every later change to these properties, in inline styles, is put back. The capture's own changes (position,
  // isolation, visibility of sticky and fixed bars) are not in the list.
  if (!s.freeze) {
    const props = ["transform", "translate", "scale", "rotate", "opacity", "width", "height", "min-height", "max-height", "filter", "clip-path", "background-color", "color", "border-radius"];
    const probe = document.createElement("div");
    let undoing = false;
    s.freeze = new MutationObserver((list) => {
      if (undoing || !s.active) return;
      undoing = true;
      try {
        const seen = new Set(); // the first record of an element holds its style from before this batch
        for (const m of list) {
          const el = m.target;
          if (seen.has(el)) continue;
          seen.add(el);
          if (!el.style || el.id === "__figma_capture_ext_toolbar__") continue;
          probe.setAttribute("style", m.oldValue || "");
          for (const p of props) {
            const was = probe.style.getPropertyValue(p), wasP = probe.style.getPropertyPriority(p);
            if (el.style.getPropertyValue(p) === was && el.style.getPropertyPriority(p) === wasP) continue;
            if (was) el.style.setProperty(p, was, wasP); else el.style.removeProperty(p);
          }
        }
      } catch (e) {}
      s.freeze.takeRecords(); // our own put-backs
      undoing = false;
    });
    s.freeze.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["style"], attributeOldValue: true });
  }
  return out;
}

function fgAnimMainRestore() {
  const s = window.__fgAnim;
  if (!s || !s.active) return { none: true };
  s.active = false;
  if (s.hold) clearInterval(s.hold);
  if (s.freeze) { s.freeze.disconnect(); s.freeze = null; }
  (s.merged || []).slice().reverse().forEach((m) => { try { if (m.parts.every((p) => p.parentNode === m.el)) m.el.replaceChildren(...m.orig); delete m.el.__fgMerged; } catch (e) {} });
  s.marked.forEach((el) => el.removeAttribute("data-fg-unsmooth"));
  if (s.sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== s.sheet);
  if (s.styleEl) s.styleEl.remove();
  if (s.body != null && document.body) document.body.style.setProperty("height", s.body);
  try {
    const ST = window.ScrollTrigger;
    if (ST && s.refresh) { ST.refresh = s.refresh; ST.config({ autoRefreshEvents: "visibilitychange,DOMContentLoaded,load,resize" }); }
  } catch (e) {}
  s.triggers.forEach((t) => { try { t.enable(false); } catch (e) {} });
  let sm = null;
  if (s.smoother && window.ScrollSmoother) { try { sm = window.ScrollSmoother.create(s.smoother); } catch (e) {} }
  try { if (window.ScrollTrigger) window.ScrollTrigger.refresh(); } catch (e) {}
  // Back where the visitor was before the capture.
  try { window.scrollTo(s.sx || 0, s.sy || 0); if (sm && sm.scrollTo) sm.scrollTo(s.sy || 0, false); } catch (e) {}
  delete window.__fgAnim;
  return { restored: true };
}

const fgAnimTabs = new Map(); // tabId -> { frameId, timer }
async function fgAnimRun(tabId, frameId, func) {
  try {
    const r = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId || 0] }, world: "MAIN", func });
    return (r && r[0] && r[0].result) || null;
  } catch (e) { return { error: String((e && e.message) || e) }; }
}
async function fgAnimRestore(tabId) {
  const st = fgAnimTabs.get(tabId);
  if (!st) return;
  fgAnimTabs.delete(tabId); clearTimeout(st.timer);
  await fgAnimRun(tabId, st.frameId, fgAnimMainRestore);
}
async function fgAnimMessage(m, sender) {
  const tabId = sender && sender.tab && sender.tab.id, frameId = (sender && sender.frameId) || 0;
  if (!tabId) return { ok: false };
  if (m.action === "fgAnim:prep") {
    // Attach the screenshot debugger now, not after the layers: its "started debugging" bar shrinks the window,
    // and on resize the site's animation library rebuilds itself and would undo the finished animations.
    try {
      const e = shotsEntry(sender.tab);
      if (await e.attach) {
        await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "0" }).catch(() => {}); // the bar shows on first use
        await new Promise((res) => setTimeout(res, 600)); // let the page settle at its new height
      }
    } catch (e) {}
    const r = await fgAnimRun(tabId, frameId, fgAnimMainPrep);
    const st = fgAnimTabs.get(tabId) || { frameId };
    clearTimeout(st.timer); st.timer = setTimeout(() => fgAnimRestore(tabId), 240000); // never left off for long
    fgAnimTabs.set(tabId, st);
    return { ok: true, r };
  }
  if (m.action === "fgAnim:finish") return { ok: true, r: await fgAnimRun(tabId, frameId, fgAnimMainFinish) };
  if (m.action === "fgAnim:done") { // layers done: put back now, unless screenshots still follow (archiveFullPage restores)
    if (!pendingShots.has(tabId)) await fgAnimRestore(tabId);
    return { ok: true };
  }
  return { ok: false, error: "unknown action" };
}
