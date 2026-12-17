import {
  filterLogEntries,
  LIVE_WATCH_STORAGE_KEY,
  LOG_STORAGE_KEY,
  sanitizeForLog,
  VERBOSE_STORAGE_KEY,
} from "./logger.js";

const els = {
  diagBtn: document.getElementById("diagBtn"),
  copyReportBtn: document.getElementById("copyReportBtn"),
  downloadLogsBtn: document.getElementById("downloadLogsBtn"),
  clearLogsBtn: document.getElementById("clearLogsBtn"),
  debugStatus: document.getElementById("debugStatus"),
  diagGrid: document.getElementById("diagGrid"),
  diagSummary: document.getElementById("diagSummary"),
  probeStatus: document.getElementById("probeStatus"),
  probePageBtn: document.getElementById("probePageBtn"),
  probeShotBtn: document.getElementById("probeShotBtn"),
  probeSidebarBtn: document.getElementById("probeSidebarBtn"),
  probeNativeBtn: document.getElementById("probeNativeBtn"),
  probeOutput: document.getElementById("probeOutput"),
  logCount: document.getElementById("logCount"),
  liveWatchToggle: document.getElementById("liveWatchToggle"),
  verboseToggle: document.getElementById("verboseToggle"),
  levelFilter: document.getElementById("levelFilter"),
  sourceFilter: document.getElementById("sourceFilter"),
  searchFilter: document.getElementById("searchFilter"),
  logList: document.getElementById("logList"),
};

let allLogs = [];
let lastDiagnostics = null;

function renderDiagnostics(diag) {
  lastDiagnostics = diag;
  els.diagGrid.textContent = "";

  const caps = diag?.capabilities || {};
  for (const [name, supported] of Object.entries(caps)) {
    const item = document.createElement("div");
    item.className = `diag-item ${supported ? "ok" : "miss"}`;
    item.textContent = `${supported ? "✓" : "✕"} ${name}`;
    els.diagGrid.appendChild(item);
  }

  const summary = {
    extensionId: diag?.extensionId,
    version: diag?.version,
    settings: diag?.settings,
    vault: diag?.vault,
    nativeCompanion: diag?.nativeCompanion,
    sidebar: diag?.sidebar,
    activeTab: diag?.activeTab,
  };
  els.diagSummary.textContent = JSON.stringify(summary, null, 2);
  els.diagSummary.classList.remove("hidden");
  els.debugStatus.textContent = `Checked at ${new Date().toLocaleTimeString()}`;
}

function renderLogs() {
  const filtered = filterLogEntries(allLogs, {
    level: els.levelFilter.value,
    source: els.sourceFilter.value,
    query: els.searchFilter.value,
  });
  els.logCount.textContent = `${filtered.length} / ${allLogs.length}`;
  els.logList.textContent = "";

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "status-text";
    empty.textContent = "No matching log entries.";
    els.logList.appendChild(empty);
    return;
  }

  for (const entry of [...filtered].reverse()) {
    const row = document.createElement("div");
    row.className = `log-row level-${entry.level}`;

    const head = document.createElement("div");
    head.className = "log-row-head";

    const ts = document.createElement("span");
    ts.className = "log-ts";
    ts.textContent = (entry.ts || "").replace("T", " ").replace(/\.\d+Z$/, "Z");

    const lvl = document.createElement("span");
    lvl.className = `log-level ${entry.level}`;
    lvl.textContent = (entry.level || "info").toUpperCase();

    const src = document.createElement("span");
    src.className = "log-source";
    src.textContent = entry.source || "extension";

    const ev = document.createElement("span");
    ev.className = "log-event";
    ev.textContent = entry.event || "";

    head.appendChild(ts);
    head.appendChild(lvl);
    head.appendChild(src);
    head.appendChild(ev);

    if (Number.isFinite(entry.ms)) {
      const ms = document.createElement("span");
      ms.className = "log-ms";
      ms.textContent = `${entry.ms}ms`;
      head.appendChild(ms);
    }

    row.appendChild(head);
    if (entry.detail !== undefined) {
      const pre = document.createElement("pre");
      pre.className = "log-detail";
      pre.textContent =
        typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail, null, 2);
      row.appendChild(pre);
    }

    els.logList.appendChild(row);
  }
}

async function runDiagnostics() {
  els.diagBtn.disabled = true;
  els.debugStatus.textContent = "Running diagnostics…";
  try {
    const diag = await chrome.runtime.sendMessage({ type: "DEBUG_RUN_DIAGNOSTICS" });
    renderDiagnostics(diag);
  } catch (err) {
    els.debugStatus.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    els.diagBtn.disabled = false;
  }
}

async function refreshLogs() {
  const res = await chrome.runtime.sendMessage({ type: "DEBUG_GET_LOGS" }).catch(() => null);
  allLogs = Array.isArray(res?.logs) ? res.logs : [];
  els.liveWatchToggle.checked = Boolean(res?.liveWatch);
  els.verboseToggle.checked = Boolean(res?.verbose);
  renderLogs();
}

async function runProbe(label, message) {
  els.probeStatus.textContent = `Running ${label}…`;
  const t0 = Date.now();
  try {
    const res = await chrome.runtime.sendMessage(message);
    const ms = Date.now() - t0;
    els.probeStatus.textContent = `${label}: ${ms}ms`;
    els.probeOutput.textContent = JSON.stringify(sanitizeForLog(res), null, 2);
    els.probeOutput.classList.remove("hidden");
  } catch (err) {
    els.probeStatus.textContent = `${label} failed`;
    els.probeOutput.textContent = err instanceof Error ? err.message : String(err);
    els.probeOutput.classList.remove("hidden");
  }
}

els.diagBtn.addEventListener("click", runDiagnostics);
els.copyReportBtn.addEventListener("click", async () => {
  const report = {
    generatedAt: new Date().toISOString(),
    diagnostics: lastDiagnostics,
    logs: allLogs,
  };
  await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
  els.debugStatus.textContent = "Copied redacted report to clipboard.";
});

els.downloadLogsBtn.addEventListener("click", () => {
  const report = {
    generatedAt: new Date().toISOString(),
    diagnostics: lastDiagnostics,
    logs: allLogs,
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `dia-agent-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

els.clearLogsBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "DEBUG_CLEAR_LOGS" }).catch(() => {});
  await refreshLogs();
});

els.verboseToggle.addEventListener("change", async () => {
  await chrome.runtime
    .sendMessage({
      type: "DEBUG_SET_VERBOSE",
      verbose: Boolean(els.verboseToggle.checked),
    })
    .catch(() => {});
});

els.liveWatchToggle.addEventListener("change", async () => {
  await chrome.runtime
    .sendMessage({
      type: "DEBUG_SET_LIVE_WATCH",
      enabled: Boolean(els.liveWatchToggle.checked),
    })
    .catch(() => {});
});

els.probePageBtn.addEventListener("click", () =>
  runProbe("Active Page DOM", { type: "GET_PAGE_CONTEXT", includeText: true, includeScreenshot: false, maxChars: 2000 }),
);
els.probeShotBtn.addEventListener("click", () =>
  runProbe("Screenshot", { type: "GET_PAGE_CONTEXT", includeText: false, includeScreenshot: true }),
);
els.probeSidebarBtn.addEventListener("click", () =>
  runProbe("Sidebar State", { type: "GET_SIDEBAR_STATE" }),
);
els.probeNativeBtn.addEventListener("click", () =>
  runProbe("Native Companion", { type: "NATIVE_HOST_CALL", action: "ping" }),
);

let renderLogsTimer = 0;
function scheduleRenderLogs() {
  if (renderLogsTimer) return;
  renderLogsTimer = setTimeout(() => {
    renderLogsTimer = 0;
    renderLogs();
  }, 150);
}

els.levelFilter.addEventListener("change", renderLogs);
els.sourceFilter.addEventListener("change", renderLogs);
els.searchFilter.addEventListener("input", scheduleRenderLogs);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (LOG_STORAGE_KEY in changes) {
    allLogs = Array.isArray(changes[LOG_STORAGE_KEY].newValue) ? changes[LOG_STORAGE_KEY].newValue : [];
    scheduleRenderLogs();
  }
  if (VERBOSE_STORAGE_KEY in changes) {
    els.verboseToggle.checked = Boolean(changes[VERBOSE_STORAGE_KEY].newValue);
  }
  if (LIVE_WATCH_STORAGE_KEY in changes) {
    els.liveWatchToggle.checked = Boolean(changes[LIVE_WATCH_STORAGE_KEY].newValue);
  }
});

await Promise.all([runDiagnostics(), refreshLogs()]);
