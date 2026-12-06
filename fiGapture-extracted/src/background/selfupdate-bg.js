"use strict";
/* fiGapture self-update (unpacked install): Chrome keeps running the code it loaded until the extension is
 * reloaded by hand, so a new version on disk was not used. The service worker reads manifest.json from disk
 * (an unpacked extension serves its files from disk) and, when the version there differs, reloads itself
 * once nothing is being captured. After the reload, pages that showed the toolbar get a fresh one.
 * Loaded by service-worker.js. */
const SELFUPDATE_ALARM = "fiGapture-selfupdate";

function selfUpdateBusy() {
  try {
    if (typeof pendingShots !== "undefined" && pendingShots.size) return true;
    if (typeof fgAnimTabs !== "undefined" && fgAnimTabs.size) return true;
    if (typeof batchTabs !== "undefined" && batchTabs.size) return true;
    if (typeof screenshotJobs !== "undefined" && screenshotJobs.size) return true;
  } catch (e) {}
  return false;
}

async function selfUpdateCheck() {
  try {
    const r = await fetch(chrome.runtime.getURL("manifest.json") + "?t=" + Date.now(), { cache: "no-store" });
    const disk = (await r.json()).version;
    const running = chrome.runtime.getManifest().version;
    if (!disk || disk === running || selfUpdateBusy()) return { running, disk, reloaded: false };
    console.info("[fiGapture] new version on disk", running, "->", disk, ": reloading");
    // Remember which tabs show the toolbar, so they get the new one after the reload.
    const tabs = await chrome.tabs.query({});
    const withBar = [];
    await Promise.all(tabs.map(async (t) => {
      try {
        const res = await chrome.scripting.executeScript({ target: { tabId: t.id }, world: "ISOLATED", func: (id) => !!document.getElementById(id), args: [TOOLBAR_HOST_ID] });
        if (res && res[0] && res[0].result) withBar.push(t.id);
      } catch (e) {}
    }));
    await chrome.storage.local.set({ fiGaptureReinject: withBar });
    chrome.runtime.reload();
    return { running, disk, reloaded: true };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}

async function selfUpdateReinject() {
  let ids = [];
  try { ({ fiGaptureReinject: ids = [] } = await chrome.storage.local.get("fiGaptureReinject")); await chrome.storage.local.remove("fiGaptureReinject"); } catch (e) {}
  for (const id of ids || []) {
    try {
      // The old toolbar belongs to the unloaded version and no longer works: take it away, then add the new one.
      await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, world: "ISOLATED", func: (hid) => { const n = document.getElementById(hid); if (n) n.remove(); }, args: [TOOLBAR_HOST_ID] });
      await injectIntoTab(id);
    } catch (e) {}
  }
}

chrome.runtime.onInstalled.addListener((d) => { if (d && d.reason === "update") selfUpdateReinject(); });
chrome.alarms.create(SELFUPDATE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a && a.name === SELFUPDATE_ALARM) selfUpdateCheck(); });
selfUpdateCheck();
