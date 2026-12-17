import {
  appendToRingBuffer,
  LIVE_WATCH_STORAGE_KEY,
  LIVE_WATCH_URL,
  LOG_STORAGE_KEY,
  makeLogEntry,
  MAX_LOG_ENTRIES,
  VERBOSE_STORAGE_KEY,
} from "./logger.js";
import { isAuthRedirectUrl } from "./organizer.js";

const NATIVE_HOST_NAME = "com.dia_sidebar_mcp.host";
const VAULT_LOCK_ALARM = "diaAgentVaultAutoLock";
const VAULT_TTL_MINUTES = 30;
export const ORIGINAL_URLS_STORAGE_KEY = "diaAgentTabOriginals";
export const MAX_MENU_OPS_PER_APPLY = 120;
export const MAX_UNDO_REOPEN_TABS = 15;
let lastNativeTabById = new Map();
let pendingSidebarState = null;
let pendingSidebarStateApi = null;
// Expanded scans open every Dia folder (~40s, moves the mouse): share one per burst of callers and reuse briefly.
const EXPANDED_STATE_TTL_MS = 120_000;
let expandedSidebarState = null;
let applyInFlight = false;
let tabOriginalsCache = null;
let tabOriginalsLoadPromise = null;
let tabOriginalsSaveTimer = 0;

/** Records a non-auth HTTP(S) URL for a tab ID so later cookie/SSO redirects do not lose context. */
export function recordTabOriginalUrl(storeObj, tab, maxEntries = 500) {
  if (!storeObj || typeof storeObj !== "object" || !tab) return false;
  const id = tab.id;
  const url = typeof tab.url === "string" ? tab.url : "";
  if (!Number.isInteger(id) || id <= 0 || !/^https?:\/\//i.test(url)) return false;
  if (isAuthRedirectUrl(url)) return false;
  const key = String(id);
  const title = String(tab.title || "").slice(0, 120);
  const existing = storeObj[key];
  if (existing && existing.url === url && (!title || existing.title === title)) {
    return false;
  }
  storeObj[key] = { url, title, seenAt: Date.now() };
  const keys = Object.keys(storeObj);
  if (keys.length > maxEntries) {
    keys
      .sort((a, b) => (storeObj[a]?.seenAt || 0) - (storeObj[b]?.seenAt || 0))
      .slice(0, keys.length - maxEntries)
      .forEach((k) => {
        delete storeObj[k];
      });
  }
  return true;
}

async function ensureTabOriginals(storageLocal = globalThis.chrome?.storage?.local) {
  if (tabOriginalsCache) return tabOriginalsCache;
  if (!storageLocal?.get) {
    tabOriginalsCache = {};
    return tabOriginalsCache;
  }
  if (!tabOriginalsLoadPromise) {
    tabOriginalsLoadPromise = storageLocal
      .get([ORIGINAL_URLS_STORAGE_KEY])
      .then((data) => {
        const raw = data?.[ORIGINAL_URLS_STORAGE_KEY];
        tabOriginalsCache = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
        return tabOriginalsCache;
      })
      .catch(() => {
        tabOriginalsCache = {};
        return tabOriginalsCache;
      })
      .finally(() => {
        tabOriginalsLoadPromise = null;
      });
  }
  return tabOriginalsLoadPromise;
}

function scheduleTabOriginalsSave(storageLocal = globalThis.chrome?.storage?.local) {
  if (!storageLocal?.set || !tabOriginalsCache) return;
  if (tabOriginalsSaveTimer) clearTimeout(tabOriginalsSaveTimer);
  tabOriginalsSaveTimer = setTimeout(() => {
    tabOriginalsSaveTimer = 0;
    if (!tabOriginalsCache) return;
    storageLocal.set({ [ORIGINAL_URLS_STORAGE_KEY]: tabOriginalsCache }).catch(() => {});
  }, 250);
}

function enrichTabsWithOriginals(tabs, originals) {
  if (!originals || !Array.isArray(tabs)) return tabs;
  return tabs.map((tab) => {
    if (!tab?.url || !isAuthRedirectUrl(tab.url)) return tab;
    const saved = originals[String(tab.id)];
    if (!saved?.url || isAuthRedirectUrl(saved.url)) return tab;
    return {
      ...tab,
      lastRealUrl: saved.url,
      ...(saved.title ? { lastRealTitle: saved.title } : {}),
    };
  });
}

export function createLogStore(storageLocal = globalThis.chrome?.storage?.local) {
  let writeChain = Promise.resolve();
  let cache = null;

  function enqueue(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function ensureLoaded() {
    if (cache) return cache;
    const data = await storageLocal
      .get([LOG_STORAGE_KEY, VERBOSE_STORAGE_KEY, LIVE_WATCH_STORAGE_KEY])
      .catch(() => ({}));
    cache = {
      logs: Array.isArray(data?.[LOG_STORAGE_KEY]) ? data[LOG_STORAGE_KEY] : [],
      verbose: Boolean(data?.[VERBOSE_STORAGE_KEY]),
      liveWatch: Boolean(data?.[LIVE_WATCH_STORAGE_KEY]),
    };
    return cache;
  }

  return {
    write(rawEntry) {
      return enqueue(async () => {
        if (!storageLocal || !rawEntry) return;
        const entry = rawEntry.ts && rawEntry.id ? rawEntry : makeLogEntry(rawEntry);
        const state = await ensureLoaded();
        if (entry.level === "debug" && !state.verbose) return;
        state.logs = appendToRingBuffer(state.logs, entry, MAX_LOG_ENTRIES);
        await storageLocal.set({ [LOG_STORAGE_KEY]: state.logs });
        if (state.liveWatch && typeof fetch === "function") {
          const extId = globalThis.chrome?.runtime?.id || "";
          fetch(LIVE_WATCH_URL, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(extId ? { "X-Dia-Extension-Id": extId } : {}),
            },
            body: JSON.stringify(entry),
          }).catch(() => {});
        }
      });
    },
    getAll() {
      return enqueue(async () => {
        if (!storageLocal) return { logs: [], verbose: false, liveWatch: false };
        const state = await ensureLoaded();
        return {
          logs: [...state.logs],
          verbose: state.verbose,
          liveWatch: state.liveWatch,
        };
      });
    },
    clear() {
      return enqueue(async () => {
        if (!storageLocal) return;
        const state = await ensureLoaded();
        state.logs = [];
        await storageLocal.set({ [LOG_STORAGE_KEY]: [] });
      });
    },
    setVerbose(verbose) {
      return enqueue(async () => {
        if (!storageLocal) return;
        const state = await ensureLoaded();
        state.verbose = Boolean(verbose);
        await storageLocal.set({ [VERBOSE_STORAGE_KEY]: state.verbose });
      });
    },
    setLiveWatch(enabled) {
      return enqueue(async () => {
        if (!storageLocal) return;
        const state = await ensureLoaded();
        state.liveWatch = Boolean(enabled);
        await storageLocal.set({ [LIVE_WATCH_STORAGE_KEY]: state.liveWatch });
      });
    },
  };
}

const defaultLogStore = createLogStore();

function logBg(level, event, detail, ms) {
  const entry = makeLogEntry({ level, source: "background", event, detail, ms });
  if (level === "error") {
    const detailText =
      entry.detail === undefined
        ? ""
        : typeof entry.detail === "string"
          ? entry.detail
          : JSON.stringify(entry.detail);
    if (event === "worker_error" || event === "worker_unhandled_rejection") {
      console.error(`[DiaAgent:bg] ${event} ${detailText}`.trim());
    } else {
      console.warn(`[DiaAgent:bg] ${event} ${detailText}`.trim());
    }
  }
  defaultLogStore.write(entry).catch(() => {});
}

function withTimeout(promise, ms, label = "Operation") {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms.`)), ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export const NATIVE_PORT_IDLE_MS = 30_000;
let activePortPool = null;

function teardownPortPool(pool, errPayload, repumpQueued = false) {
  if (!pool || pool.closed) return;
  pool.closed = true;
  if (activePortPool === pool) activePortPool = null;
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
  if (pool.activeTimer) {
    clearTimeout(pool.activeTimer);
    pool.activeTimer = null;
  }
  try {
    pool.port?.disconnect?.();
  } catch {
    // Ignore disconnect errors.
  }
  if (pool.activeItem) {
    const item = pool.activeItem;
    pool.activeItem = null;
    item.resolve(errPayload || { ok: false, unavailable: true, error: "Native host disconnected." });
  }
  const remaining = pool.queue.splice(0);
  if (remaining.length > 0) {
    if (repumpQueued) {
      for (const q of remaining) dispatchPooledNative(pool.hostName, pool.api, q);
    } else {
      const fallback = errPayload || { ok: false, unavailable: true, error: "Native host disconnected." };
      for (const q of remaining) q.resolve(fallback);
    }
  }
}

export function resetNativePort() {
  if (activePortPool) {
    teardownPortPool(activePortPool, { ok: false, unavailable: true, error: "Native host disconnected." }, false);
  }
}

function scheduleIdleClose(pool, idleMs) {
  if (pool.closed) return;
  if (pool.idleTimer) clearTimeout(pool.idleTimer);
  if (!Number.isFinite(idleMs) || idleMs <= 0) {
    teardownPortPool(pool, null, false);
    return;
  }
  pool.idleTimer = setTimeout(() => {
    if (!pool.activeItem && pool.queue.length === 0) {
      teardownPortPool(pool, null, false);
    }
  }, idleMs);
  pool.idleTimer.unref?.();
}

function pumpNextNativeItem(pool) {
  if (pool.closed || pool.activeItem || pool.queue.length === 0) return;
  if (pool.idleTimer) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
  const item = pool.queue.shift();
  pool.activeItem = item;
  pool.activeTimer = setTimeout(() => {
    teardownPortPool(
      pool,
      { ok: false, unavailable: true, error: `Native host timed out after ${item.timeoutMs}ms.` },
      true,
    );
  }, item.timeoutMs);
  pool.activeTimer.unref?.();
  try {
    pool.port.postMessage(item.payload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || "Native host error.");
    teardownPortPool(pool, { ok: false, unavailable: true, error: msg }, false);
  }
}

function dispatchPooledNative(hostName, api, item) {
  let pool = activePortPool;
  if (pool && (pool.closed || pool.hostName !== hostName || pool.api !== api)) {
    teardownPortPool(pool, { ok: false, unavailable: true, error: "Native host switched." }, false);
    pool = null;
  }

  if (!pool) {
    let port;
    try {
      port = api.runtime.connectNative.call(api.runtime, hostName);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "Native host error.");
      item.resolve({ ok: false, unavailable: true, error: msg });
      return;
    }
    if (!port || typeof port.postMessage !== "function") {
      item.resolve({ ok: false, unavailable: true, error: "Native messaging port unavailable." });
      return;
    }
    pool = {
      hostName,
      api,
      port,
      closed: false,
      activeItem: null,
      activeTimer: null,
      idleTimer: null,
      repliedOnce: false,
      queue: [],
    };
    activePortPool = pool;

    port.onMessage?.addListener((res) => {
      if (pool.closed) return;
      pool.repliedOnce = true;
      const doneItem = pool.activeItem;
      if (!doneItem) return;
      pool.activeItem = null;
      if (pool.activeTimer) {
        clearTimeout(pool.activeTimer);
        pool.activeTimer = null;
      }
      doneItem.resolve(res || { ok: false, error: "Empty native host response." });
      if (pool.queue.length > 0) {
        pumpNextNativeItem(pool);
      } else {
        scheduleIdleClose(pool, doneItem.idleMs);
      }
    });

    port.onDisconnect?.addListener(() => {
      if (pool.closed) return;
      const lastErr = api?.runtime?.lastError?.message;
      teardownPortPool(
        pool,
        { ok: false, unavailable: true, error: lastErr || "Native host disconnected." },
        Boolean(pool.repliedOnce),
      );
    });
  }

  pool.queue.push(item);
  pumpNextNativeItem(pool);
}

/**
 * Sends a native messaging request, preferring an idle-reused connectNative port (which disconnects/terminates
 * immediately on timeout or after NATIVE_PORT_IDLE_MS idle) and falling back to sendNativeMessage.
 */
export function sendNativeMessageSafe(hostName, payload, timeoutMs = 5000, api = globalThis.chrome, opts = {}) {
  const connectFn = api?.runtime?.connectNative;
  const sendFn = api?.runtime?.sendNativeMessage;
  if (typeof connectFn !== "function" && typeof sendFn !== "function") {
    return Promise.resolve({
      ok: false,
      unavailable: true,
      error: "chrome.runtime.sendNativeMessage is unavailable in this browser.",
    });
  }

  if (opts.dedicated && typeof connectFn === "function") {
    // Separate port for one long request: other calls keep the pooled port, and an open port keeps the
    // MV3 service worker alive for the whole wait (a bare sendNativeMessage may not).
    return new Promise((resolve) => {
      let port = null;
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          port?.disconnect();
        } catch {
          // already disconnected
        }
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, unavailable: true, error: `Native host timed out after ${timeoutMs}ms.` });
      }, timeoutMs);
      try {
        port = connectFn.call(api.runtime, hostName);
        port.onMessage.addListener((msg) => finish(msg || { ok: false, error: "Empty native host response." }));
        port.onDisconnect.addListener(() =>
          finish({ ok: false, unavailable: true, error: api?.runtime?.lastError?.message || "Native host disconnected." }),
        );
        port.postMessage(payload);
      } catch (err) {
        finish({ ok: false, unavailable: true, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  if (typeof connectFn === "function") {
    const idleMs = opts.idleMs ?? NATIVE_PORT_IDLE_MS;
    return new Promise((resolve) => {
      dispatchPooledNative(hostName, api, { payload, timeoutMs, idleMs, resolve });
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, unavailable: true, error: `Native host timed out after ${timeoutMs}ms.` });
    }, timeoutMs);

    const onError = (err) => {
      const msg = err instanceof Error ? err.message : String(err || "Native host error.");
      finish({ ok: false, unavailable: true, error: msg });
    };

    try {
      const maybePromise = sendFn.call(api.runtime, hostName, payload, (res) => {
        const lastErr = api?.runtime?.lastError?.message;
        finish(lastErr ? { ok: false, unavailable: true, error: lastErr } : res || { ok: false, error: "Empty native host response." });
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (res) => finish(res || { ok: false, error: "Empty native host response." }),
          onError,
        );
      }
    } catch (err) {
      onError(err);
    }
  });
}

async function runDiagnostics(api = globalThis.chrome) {
  const manifest = api?.runtime?.getManifest?.() || {};
  const capabilities = {
    sidePanel: Boolean(api?.sidePanel?.setPanelBehavior),
    tabsQuery: Boolean(api?.tabs?.query),
    tabsCaptureVisibleTab: Boolean(api?.tabs?.captureVisibleTab),
    tabsMove: Boolean(api?.tabs?.move),
    tabsGroup: Boolean(api?.tabs?.group),
    tabsUngroup: Boolean(api?.tabs?.ungroup),
    tabGroupsUpdate: Boolean(api?.tabGroups?.update),
    scripting: Boolean(api?.scripting?.executeScript),
    storageLocal: Boolean(api?.storage?.local),
    storageSession: Boolean(api?.storage?.session),
    alarms: Boolean(api?.alarms?.create),
    idle: Boolean(api?.idle?.onStateChanged),
    nativeMessaging: Boolean(api?.runtime?.sendNativeMessage),
    offscreenCanvas: typeof OffscreenCanvas === "function",
    createImageBitmap: typeof createImageBitmap === "function",
    webCrypto: Boolean(globalThis.crypto?.subtle),
  };

  let activeTab = null;
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      let host = "";
      try {
        host = new URL(tab.url || "").host;
      } catch {
        host = "(internal)";
      }
      activeTab = { id: tab.id, host, pinned: Boolean(tab.pinned) };
    }
  } catch (err) {
    activeTab = { error: err instanceof Error ? err.message : String(err) };
  }

  let sidebar = null;
  try {
    const state = await getSidebarState();
    sidebar = {
      tabs: state.tabs.length,
      groups: state.groups.length,
      tabGroupsSupported: state.tabGroupsSupported,
    };
  } catch (err) {
    sidebar = { error: err instanceof Error ? err.message : String(err) };
  }

  const [localData, sessionData] = await Promise.all([
    api?.storage?.local?.get(["diaAgentSettings", "diaAgentKeyVault", "diaAgentKeyMode"]).catch(() => ({})),
    api?.storage?.session?.get(["diaAgentUnlockedKey", "diaAgentKeyHint", "diaAgentLastUndo"]).catch(() => ({})),
  ]);

  let nativeCompanion = { connected: false };
  if (api?.runtime?.sendNativeMessage) {
    const t0 = Date.now();
    const ping = await sendNativeMessageSafe(NATIVE_HOST_NAME, { action: "ping" }, 4000, api);
    nativeCompanion = ping?.ok
      ? {
          connected: true,
          keychainAvailable: Boolean(ping.keychainAvailable),
          readonly: Boolean(ping.readonly),
          ms: Date.now() - t0,
        }
      : {
          connected: false,
          error: ping?.error || "Unavailable",
          ms: Date.now() - t0,
        };
  }

  const s = localData?.diaAgentSettings || {};
  return {
    extensionId: api?.runtime?.id || "",
    version: manifest.version || "",
    capabilities,
    settings: {
      provider: s.provider || "(auto)",
      baseUrl: s.baseUrl || "(default)",
      model: s.model || "(default)",
      maxChars: s.maxChars || 12000,
    },
    vault: {
      mode: localData?.diaAgentKeyMode || (localData?.diaAgentKeyVault ? "encrypted" : "session"),
      hasEncryptedDiskVault: Boolean(localData?.diaAgentKeyVault?.vault),
      sessionUnlocked: Boolean(sessionData?.diaAgentUnlockedKey),
      keyHint: localData?.diaAgentKeyVault?.keyHint || sessionData?.diaAgentKeyHint || "",
      hasUndoRecord: Boolean(sessionData?.diaAgentLastUndo),
    },
    nativeCompanion,
    sidebar,
    activeTab,
  };
}

function scheduleVaultAutoLock(api = globalThis.chrome) {
  if (api?.alarms?.create) {
    api.alarms.create(VAULT_LOCK_ALARM, { delayInMinutes: VAULT_TTL_MINUTES });
  }
}

function clearVaultSession(api = globalThis.chrome) {
  api?.storage?.session?.remove(["diaAgentUnlockedKey", "diaAgentKeyHint"]).catch(() => {});
  api?.alarms?.clear(VAULT_LOCK_ALARM).catch(() => {});
}

function enableSidePanelOnClick() {
  if (globalThis.chrome?.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

let lastFocusedWindowId = null;

function registerContextMenus() {
  if (!globalThis.chrome?.contextMenus?.create) return;
  const ignoreErr = () => void chrome.runtime?.lastError;
  const createAll = () => {
    chrome.contextMenus.create(
      {
        id: "dia-agent-ask-selection",
        title: "Ask Dia Agent about selection",
        contexts: ["selection"],
      },
      ignoreErr,
    );
    chrome.contextMenus.create(
      {
        id: "dia-agent-explain-page",
        title: "Explain this page with Dia Agent",
        contexts: ["page"],
      },
      ignoreErr,
    );
    chrome.contextMenus.create(
      {
        id: "dia-agent-summarize-page",
        title: "Summarize this page with Dia Agent",
        contexts: ["page"],
      },
      ignoreErr,
    );
  };
  if (typeof chrome.contextMenus.removeAll === "function") {
    chrome.contextMenus.removeAll(createAll);
  } else {
    createAll();
  }
}

async function openSidePanelWithPrompt(windowId, payload) {
  if (Number.isInteger(windowId) && globalThis.chrome?.sidePanel?.open) {
    chrome.sidePanel.open({ windowId }).catch(() => {});
  }
  await chrome.storage?.session
    ?.set({ diaAgentPendingPrompt: { ...payload, createdAt: Date.now() } })
    .catch(() => {});
  chrome.runtime?.sendMessage?.({ type: "PENDING_PROMPT_READY" }).catch(() => {});
}

if (typeof chrome !== "undefined" && chrome.runtime) {
  enableSidePanelOnClick();
  chrome.windows?.getLastFocused?.((w) => {
    if (chrome.runtime?.lastError) return;
    if (Number.isInteger(w?.id) && w.id >= 0) lastFocusedWindowId = w.id;
  });
  chrome.windows?.onFocusChanged?.addListener((winId) => {
    if (Number.isInteger(winId) && winId >= 0) lastFocusedWindowId = winId;
  });
  chrome.tabs?.onActivated?.addListener((info) => {
    if (Number.isInteger(info?.windowId) && info.windowId >= 0) lastFocusedWindowId = info.windowId;
  });
  chrome.tabs?.onUpdated?.addListener((_tabId, changeInfo, tab) => {
    if ((!changeInfo?.url && changeInfo?.status !== "complete") || !tab?.id) return;
    const snapshot = { id: tab.id, url: tab.url, title: tab.title };
    ensureTabOriginals()
      .then((store) => {
        if (recordTabOriginalUrl(store, snapshot)) scheduleTabOriginalsSave();
      })
      .catch(() => {});
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    ensureTabOriginals()
      .then((store) => {
        const key = String(tabId);
        if (key in store) {
          delete store[key];
          scheduleTabOriginalsSave();
        }
      })
      .catch(() => {});
  });
  chrome.runtime.onInstalled?.addListener(() => {
    enableSidePanelOnClick();
    registerContextMenus();
    logBg("info", "extension_installed");
  });
  chrome.runtime.onStartup?.addListener(() => {
    enableSidePanelOnClick();
    registerContextMenus();
    logBg("info", "extension_startup");
  });

  chrome.contextMenus?.onClicked?.addListener((info, tab) => {
    const winId = tab?.windowId;
    if (info.menuItemId === "dia-agent-ask-selection") {
      const sel = String(info.selectionText || "").trim();
      openSidePanelWithPrompt(winId, {
        prompt: sel ? `Explain this selection:\n\n> ${sel}` : "Explain the selected text on this page.",
        autoSend: true,
        includeText: true,
      });
    } else if (info.menuItemId === "dia-agent-explain-page") {
      openSidePanelWithPrompt(winId, {
        prompt: "Explain what this page is about in plain, direct terms.",
        autoSend: true,
        includeText: true,
      });
    } else if (info.menuItemId === "dia-agent-summarize-page") {
      openSidePanelWithPrompt(winId, {
        prompt: "/summarize",
        autoSend: true,
        includeText: true,
      });
    }
  });

  chrome.commands?.onCommand?.addListener((command, tab) => {
    if (command !== "ask-selection") return;
    openSidePanelWithPrompt(tab?.windowId, {
      prompt: "Explain the selected text or key idea on this page.",
      autoSend: true,
      includeText: true,
    });
  });

  chrome.omnibox?.onInputEntered?.addListener((text) => {
    const clean = String(text || "").trim();
    const payload = {
      prompt: clean,
      autoSend: Boolean(clean),
      includeText: true,
    };
    if (Number.isInteger(lastFocusedWindowId)) {
      openSidePanelWithPrompt(lastFocusedWindowId, payload);
      return;
    }
    chrome.tabs
      ?.query?.({ active: true, currentWindow: true })
      .then(([active]) => openSidePanelWithPrompt(active?.windowId, payload))
      .catch(() => openSidePanelWithPrompt(undefined, payload));
  });

  if (typeof self !== "undefined" && self.addEventListener) {
    self.addEventListener("error", (ev) => {
      logBg("error", "worker_error", { message: ev?.message || "Uncaught worker error" });
    });
    self.addEventListener("unhandledrejection", (ev) => {
      logBg("error", "worker_unhandled_rejection", {
        reason: ev?.reason instanceof Error ? ev.reason.message : String(ev?.reason || "unknown"),
      });
    });
  }

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== "session" || !("diaAgentUnlockedKey" in changes)) return;
    if (changes.diaAgentUnlockedKey.newValue) {
      scheduleVaultAutoLock();
      logBg("info", "vault_unlocked");
    } else {
      chrome.alarms?.clear(VAULT_LOCK_ALARM).catch(() => {});
      logBg("info", "vault_cleared");
    }
  });

  chrome.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm?.name === VAULT_LOCK_ALARM) {
      logBg("info", "vault_auto_lock_ttl");
      clearVaultSession();
    }
  });

  chrome.idle?.onStateChanged?.addListener((newState) => {
    if (newState === "locked") {
      logBg("info", "vault_auto_lock_os_screen");
      clearVaultSession();
    }
  });
}

async function extractDomContext(maxChars) {
  const limit = Math.min(Math.max(Number(maxChars) || 12000, 500), 100000);
  const selection = String(window.getSelection ? window.getSelection() : "").trim().slice(0, 2000);
  const headings = Array.from(document.querySelectorAll("h1,h2,h3"))
    .slice(0, 20)
    .map((el) => (el.innerText || "").trim())
    .filter(Boolean);
  const normalize = (s) => String(s || "").replace(/\n{3,}/g, "\n\n").trim();

  let ytTranscript = "";
  try {
    if (/^(?:www\.|m\.)?youtube\.com$/i.test(location.hostname) && location.pathname === "/watch") {
      const segEls = document.querySelectorAll("ytd-transcript-segment-renderer .segment-text");
      if (segEls.length > 0) {
        ytTranscript = Array.from(segEls)
          .map((el) => (el.textContent || "").trim())
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
      } else {
        let tracks = window.ytInitialPlayerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (!Array.isArray(tracks)) {
          for (const sc of document.querySelectorAll("script")) {
            const raw = sc.textContent || "";
            const m = raw.match(/"captionTracks"\s*:\s*(\[[\s\S]*?\])\s*[,}]/);
            if (m) {
              try {
                tracks = JSON.parse(m[1]);
                break;
              } catch {
                // Continue scanning script tags.
              }
            }
          }
        }
        if (Array.isArray(tracks) && tracks.length > 0) {
          const picked = tracks.find((t) => /^en/i.test(t?.languageCode || "")) || tracks[0];
          const baseUrl = String(picked?.baseUrl || "");
          if (/^https:\/\//i.test(baseUrl)) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 2500);
            try {
              const jsonUrl = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
              const resp = await fetch(jsonUrl, { signal: ctrl.signal });
              if (resp.ok) {
                const bodyText = await resp.text();
                if (bodyText.trim().startsWith("{")) {
                  const data = JSON.parse(bodyText);
                  const chunks = [];
                  for (const ev of Array.isArray(data?.events) ? data.events : []) {
                    if (!Array.isArray(ev?.segs)) continue;
                    const line = ev.segs.map((s) => String(s?.utf8 || "")).join("").replace(/\s+/g, " ").trim();
                    if (line) chunks.push(line);
                  }
                  ytTranscript = chunks.join(" ").replace(/\s+/g, " ").trim();
                }
              }
            } finally {
              clearTimeout(timer);
            }
          }
        }
      }
    }
  } catch {
    ytTranscript = "";
  }

  let primaryEl = document.querySelector("main, [role='main']");
  if (!primaryEl && document.querySelectorAll("article").length === 1) {
    primaryEl = document.querySelector("article");
  }
  const primaryClean = primaryEl ? normalize(primaryEl.innerText || primaryEl.textContent) : "";
  const bodyClean = normalize(document.body && (document.body.innerText || document.body.textContent));
  const domClean = primaryClean.length >= 300 ? primaryClean : bodyClean;
  const clean = ytTranscript
    ? `[YouTube Transcript]\n${ytTranscript}\n\n[Page]\n${domClean}`
    : domClean;
  return {
    selection,
    headings,
    text: clean.slice(0, limit),
    truncated: clean.length > limit,
    sparse: clean.length < 200,
  };
}

async function downscaleScreenshotDataUrl(dataUrl, maxEdge = 1568) {
  if (
    typeof dataUrl !== "string" ||
    !dataUrl.startsWith("data:image/") ||
    dataUrl.length < 150_000 ||
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas !== "function"
  ) {
    return dataUrl;
  }
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const longest = Math.max(bitmap.width, bitmap.height);
      if (longest <= maxEdge) return dataUrl;
      const scale = maxEdge / longest;
      const targetW = Math.max(1, Math.round(bitmap.width * scale));
      const targetH = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = new OffscreenCanvas(targetW, targetH);
      const ctx = canvas.getContext("2d");
      if (!ctx) return dataUrl;
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
      const bytes = new Uint8Array(await outBlob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      return `data:image/jpeg;base64,${btoa(bin)}`;
    } finally {
      bitmap.close();
    }
  } catch {
    return dataUrl;
  }
}

export async function getPageContext(
  { includeText = true, includeScreenshot = false, maxChars = 12000, tabId },
  api = globalThis.chrome,
) {
  let tab = null;
  if (Number.isInteger(tabId) && tabId > 0) {
    tab = await api.tabs.get(tabId).catch(() => null);
  }
  if (!tab) {
    const [active] = await api.tabs.query({ active: true, currentWindow: true });
    tab = active || null;
  }
  if (!tab) {
    return { tabId: null, url: "", title: "", contextNote: "No active tab found." };
  }

  const result = {
    tabId: tab.id,
    url: tab.url || "",
    title: tab.title || tab.url || "Untitled tab",
    selection: "",
    headings: [],
    text: "",
    truncated: false,
    sparse: false,
    screenshotDataUrl: undefined,
    contextNote: undefined,
    screenshotError: undefined,
  };

  if (includeText) {
    if (!tab.id || !/^https?:\/\//i.test(result.url)) {
      result.contextNote = "Page DOM unavailable on internal or non-HTTP(S) pages.";
      result.sparse = true;
    } else {
      try {
        const [{ result: extracted }] = await withTimeout(
          api.scripting.executeScript({
            target: { tabId: tab.id },
            func: extractDomContext,
            args: [maxChars],
          }),
          6000,
          "scripting.executeScript",
        );
        if (extracted) {
          result.selection = extracted.selection || "";
          result.headings = extracted.headings || [];
          result.text = extracted.text || "";
          result.truncated = Boolean(extracted.truncated);
          result.sparse = Boolean(extracted.sparse);
        }
      } catch (err) {
        result.contextNote = `Could not read page DOM (${err instanceof Error ? err.message : String(err)}).`;
        result.sparse = true;
      }
    }
  }

  if (includeScreenshot) {
    if (Number.isInteger(tabId) && tabId > 0 && !tab.active) {
      result.screenshotError = "Tab is no longer active — switch back to capture screenshot.";
    } else {
      try {
        const rawShot = await withTimeout(
          api.tabs.captureVisibleTab(tab.windowId, {
            format: "jpeg",
            quality: 80,
          }),
          6000,
          "tabs.captureVisibleTab",
        );
        result.screenshotDataUrl = await downscaleScreenshotDataUrl(rawShot, 1568);
      } catch (err) {
        result.screenshotError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return result;
}

export async function getTabContent({ tabId, maxChars = 4000 }, api = globalThis.chrome) {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    throw new Error("Valid numeric tabId is required.");
  }
  const sparseNote = (url, title, contextNote) => ({
    tabId,
    url,
    title,
    selection: "",
    headings: [],
    text: "",
    truncated: false,
    sparse: true,
    contextNote,
  });

  let tab = null;
  try {
    tab = await api.tabs.get(tabId);
  } catch (err) {
    return sparseNote(
      "",
      "",
      `Tab unavailable or unloaded (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!tab) {
    return sparseNote("", "", `Tab ${tabId} not found.`);
  }
  const url = tab.url || "";
  const title = tab.title || url || "Untitled tab";
  if (!/^https?:\/\//i.test(url)) {
    return sparseNote(url, title, "Cannot read internal or non-HTTP(S) tab.");
  }
  if (tab.discarded) {
    return sparseNote(url, title, "Tab is unloaded/sleeping — cannot read DOM without activating it.");
  }
  const limit = Math.min(Math.max(Number(maxChars) || 4000, 500), 12000);
  try {
    const [{ result: extracted }] = await withTimeout(
      api.scripting.executeScript({
        target: { tabId },
        func: extractDomContext,
        args: [limit],
      }),
      6000,
      "scripting.executeScript",
    );
    return {
      tabId,
      url,
      title,
      selection: extracted?.selection || "",
      headings: extracted?.headings || [],
      text: extracted?.text || "",
      truncated: Boolean(extracted?.truncated),
      sparse: Boolean(extracted?.sparse),
      contextNote: undefined,
    };
  } catch (err) {
    return sparseNote(
      url,
      title,
      `Could not read tab DOM (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
}

function normProfileUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ""));
    parsed.hash = "";
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }
    return parsed.toString();
  } catch {
    return String(rawUrl || "").replace(/#.*$/, "");
  }
}

/**
 * Merges live MV3 tabs with ALL native profile tabs so unloaded/folder tabs remain visible and
 * actionable via their exact Dia UUID (`diaId`) while preserving bottom-up live pairing.
 */
export function mergeProfileTabs(mv3Tabs = [], nativeProfileTabs = []) {
  if (!Array.isArray(nativeProfileTabs) || nativeProfileTabs.length === 0) return [];

  const candidates = mv3Tabs
    .map((tab, origIdx) => ({ tab, origIdx }))
    .sort((a, b) => {
      if (Boolean(b.tab?.active) !== Boolean(a.tab?.active)) {
        return Number(Boolean(b.tab?.active)) - Number(Boolean(a.tab?.active));
      }
      if (Boolean(a.tab?.discarded) !== Boolean(b.tab?.discarded)) {
        return Number(Boolean(a.tab?.discarded)) - Number(Boolean(b.tab?.discarded));
      }
      return a.origIdx - b.origIdx;
    });

  const usedNative = new Set();
  const usedOrig = new Set();
  const matchedResults = [];

  const findNativeMatch = (pred, scanFromTail) => {
    if (scanFromTail) {
      for (let i = nativeProfileTabs.length - 1; i >= 0; i -= 1) {
        if (!usedNative.has(i) && pred(nativeProfileTabs[i])) return i;
      }
    } else {
      for (let i = 0; i < nativeProfileTabs.length; i += 1) {
        if (!usedNative.has(i) && pred(nativeProfileTabs[i])) return i;
      }
    }
    return -1;
  };

  const pairPass = (matchFn) => {
    for (const item of candidates) {
      if (usedOrig.has(item.origIdx)) continue;
      const idx = findNativeMatch((nt) => matchFn(item.tab, nt), !item.tab?.pinned);
      if (idx < 0) continue;
      usedNative.add(idx);
      usedOrig.add(item.origIdx);
      const nt = nativeProfileTabs[idx];
      matchedResults.push({
        origIdx: item.origIdx,
        nativeIndex: idx,
        tab: {
          ...item.tab,
          diaId: nt.id,
          liveInWindow: true,
          nativeOnly: false,
          nativeIndex: idx,
          ...(typeof nt.groupPath === "string" && nt.groupPath ? { groupPath: nt.groupPath } : {}),
          ...(Array.isArray(nt.collapsedGroupRange) ? { collapsedGroupRange: nt.collapsedGroupRange } : {}),
          ...(typeof nt.isLoose === "boolean" ? { isLoose: nt.isLoose } : {}),
          ...(typeof nt.visitCount === "number" ? { visitCount: nt.visitCount } : {}),
          ...(typeof nt.lastVisitDaysAgo === "number" ? { lastVisitDaysAgo: nt.lastVisitDaysAgo } : {}),
          ...(typeof item.tab.lastAccessed !== "number" && typeof nt.lastVisitMs === "number"
            ? { lastAccessed: nt.lastVisitMs }
            : {}),
        },
      });
    }
  };

  pairPass((mt, nt) => (mt?.url || "") === (nt?.url || "") && Boolean(mt?.pinned) === Boolean(nt?.isPinned));
  pairPass((mt, nt) => (mt?.url || "") === (nt?.url || ""));
  pairPass((mt, nt) => normProfileUrl(mt?.url) === normProfileUrl(nt?.url));

  const usedIds = new Set(
    mv3Tabs.map((t) => t?.id).filter((id) => Number.isInteger(id) && id > 0),
  );
  let nextSyntheticId = 1;
  const unmatchedResults = [];

  for (let i = 0; i < nativeProfileTabs.length; i += 1) {
    if (usedNative.has(i)) continue;
    const nt = nativeProfileTabs[i];
    while (usedIds.has(nextSyntheticId)) nextSyntheticId += 1;
    const id = nextSyntheticId;
    usedIds.add(id);
    unmatchedResults.push({
      nativeIndex: i,
      tab: {
        id,
        diaId: nt.id,
        url: nt.url || "",
        title: nt.title || nt.url || "Untitled tab",
        pinned: Boolean(nt.isPinned),
        active: Boolean(nt.isFocused),
        discarded: true,
        groupId: -1,
        index: i,
        liveInWindow: false,
        nativeOnly: true,
        nativeIndex: i,
        ...(typeof nt.groupPath === "string" && nt.groupPath ? { groupPath: nt.groupPath } : {}),
        ...(Array.isArray(nt.collapsedGroupRange) ? { collapsedGroupRange: nt.collapsedGroupRange } : {}),
        ...(typeof nt.isLoose === "boolean" ? { isLoose: nt.isLoose } : {}),
        ...(typeof nt.visitCount === "number" ? { visitCount: nt.visitCount } : {}),
        ...(typeof nt.lastVisitDaysAgo === "number" ? { lastVisitDaysAgo: nt.lastVisitDaysAgo } : {}),
        ...(typeof nt.lastVisitMs === "number" ? { lastAccessed: nt.lastVisitMs } : {}),
      },
    });
  }

  if (unmatchedResults.length === 0) {
    return matchedResults.sort((a, b) => a.origIdx - b.origIdx).map((r) => r.tab);
  }
  return [...matchedResults, ...unmatchedResults]
    .sort((a, b) => a.nativeIndex - b.nativeIndex)
    .map((r) => r.tab);
}

export async function getSidebarState(opts = {}, api = globalThis.chrome) {
  if (applyInFlight) {
    const allTabs = await api.tabs.query({ currentWindow: true });
    return {
      tabs: allTabs,
      groups: [],
      pinnedGroups: [],
      unpinnedGroups: [],
      tabGroupsSupported: false,
      profileScoped: false,
      applyBusy: true,
      activeProfile: null,
      targetProfile: null,
      profiles: [],
      totalWindowTabs: allTabs.length,
      liveTabCount: allTabs.length,
    };
  }

  if (opts.expandAll && !opts.expandShared) {
    const cached = expandedSidebarState;
    if (cached && cached.api === api && Date.now() - cached.at < EXPANDED_STATE_TTL_MS) return cached.promise;
    const promise = getSidebarState({ ...opts, expandShared: true }, api);
    expandedSidebarState = { api, at: Date.now(), promise };
    const drop = () => {
      if (expandedSidebarState?.promise === promise) expandedSidebarState = null;
    };
    // Only keep a successful full-tree result; failures must be retryable.
    promise.then((res) => {
      if (!res?.treeSkeleton) drop();
    }, drop);
    return promise;
  }

  if (pendingSidebarState && pendingSidebarStateApi === api && !opts.expandAll) {
    return pendingSidebarState;
  }

  const task = (async () => {
    const allTabs = await api.tabs.query({ currentWindow: true });
    const originals = api?.storage?.local ? await ensureTabOriginals(api.storage.local) : {};
    let originalsDirty = false;
    for (const t of allTabs) {
      if (recordTabOriginalUrl(originals, t)) originalsDirty = true;
    }
    if (originalsDirty && api?.storage?.local) scheduleTabOriginalsSave(api.storage.local);

    const windowId = allTabs[0]?.windowId;
    let groups = [];
    let tabGroupsSupported = false;

    if (api.tabGroups?.query && windowId !== undefined) {
      try {
        groups = await withTimeout(api.tabGroups.query({ windowId }), 3000, "chrome.tabGroups.query");
        tabGroupsSupported = true;
      } catch {
        groups = [];
        tabGroupsSupported = false;
      }
    }

    const nativeState = await sendNativeMessageSafe(
      NATIVE_HOST_NAME,
      // expandAll opens every collapsed folder for an exact tree (~40s on large profiles).
      { action: "dia_profile_state", ...(opts.expandAll ? { expandAll: true } : {}) },
      opts.expandAll ? 180000 : 10000,
      api,
      // Own port, so other native calls (search, moves) don't queue behind the long scan.
      opts.expandAll ? { dedicated: true } : undefined,
    );

    if (nativeState?.ok && Array.isArray(nativeState.tabs)) {
      const mergedTabs = mergeProfileTabs(allTabs, nativeState.tabs);
      const nextMap = new Map();
      for (const t of mergedTabs) {
        if (Number.isInteger(t.id) && t.diaId) nextMap.set(t.id, t);
      }
      lastNativeTabById = nextMap;
      const tabs = enrichTabsWithOriginals(mergedTabs, originals);

      const pinnedGroups = Array.isArray(nativeState.pinnedGroups) ? nativeState.pinnedGroups : [];
      const unpinnedGroups = Array.isArray(nativeState.unpinnedGroups)
        ? nativeState.unpinnedGroups
        : [];
      if (groups.length === 0) {
        if (unpinnedGroups.length > 0 || pinnedGroups.length > 0) {
          groups = [
            ...unpinnedGroups.map((name, i) => ({ id: -(i + 1), title: name, pinned: false })),
            ...pinnedGroups.map((name, i) => ({ id: -(1000 + i + 1), title: name, pinned: true })),
          ];
        } else if (Array.isArray(nativeState.groups) && nativeState.groups.length > 0) {
          groups = nativeState.groups.map((name, i) => ({ id: -(i + 1), title: name, pinned: false }));
        }
      }
      return {
        tabs,
        groups,
        pinnedGroups,
        unpinnedGroups,
        tabGroupsSupported,
        profileScoped: true,
        activeProfile: nativeState.activeProfile || null,
        targetProfile: nativeState.targetProfile || null,
        profiles: Array.isArray(nativeState.profiles) ? nativeState.profiles : [],
        totalWindowTabs: allTabs.length,
        liveTabCount: tabs.filter((t) => t.liveInWindow).length,
        ...(typeof nativeState.treeSkeleton === "string" && nativeState.treeSkeleton
          ? { treeSkeleton: nativeState.treeSkeleton }
          : {}),
      };
    }

    return {
      tabs: enrichTabsWithOriginals(allTabs, originals),
      groups,
      pinnedGroups: [],
      unpinnedGroups: [],
      tabGroupsSupported,
      profileScoped: false,
      activeProfile: null,
      targetProfile: null,
      profiles: [],
      totalWindowTabs: allTabs.length,
      liveTabCount: allTabs.length,
    };
  })();

  pendingSidebarState = task;
  pendingSidebarStateApi = api;
  try {
    return await task;
  } finally {
    if (pendingSidebarState === task) {
      pendingSidebarState = null;
      pendingSidebarStateApi = null;
    }
  }
}

export async function applySidebarActions(payload = {}, api = globalThis.chrome, opts = {}) {
  if (applyInFlight && !opts.allowConcurrent) {
    return {
      applied: [],
      errors: ["Another sidebar apply is already in progress — wait for it to finish."],
      canUndo: false,
      closedIds: [],
      pinnedIds: [],
      unpinnedIds: [],
      renamedIds: [],
      ungroupedIds: [],
      groupedTabIds: [],
    };
  }
  applyInFlight = true;
  expandedSidebarState = null;
  try {
    return await runApplySidebarActions(payload, api, opts);
  } finally {
    applyInFlight = false;
  }
}

async function runApplySidebarActions(payload = {}, api = globalThis.chrome, opts = {}) {
  const opTimeoutMs = opts.opTimeoutMs ?? 2500;
  const maxMenuOps = opts.maxMenuOps ?? MAX_MENU_OPS_PER_APPLY;
  let menuOpsRemaining = maxMenuOps;
  let menuBudgetWarned = false;
  const applied = [];
  const errors = [];
  const noteMenuBudgetExceeded = () => {
    if (menuBudgetWarned) return;
    menuBudgetWarned = true;
    errors.push(
      `Paused remaining menu moves after ${maxMenuOps} tabs to prevent Dia/macOS overload — click Apply selected again for the rest.`,
    );
  };
  const undoRecord = {
    createdAt: new Date().toISOString(),
    closedTabs: [],
    pinnedIds: [],
    unpinnedIds: [],
    nativePins: [],
    renamedTabs: [],
    groupedTabIds: [],
  };
  const profileArg =
    payload.profile && payload.profile !== "active" ? { profile: payload.profile } : {};
  const closedSet = new Set();

  let liveById = null;
  const ensureLiveById = async () => {
    if (liveById) return liveById;
    try {
      const tabs = await withTimeout(api.tabs.query({ currentWindow: true }), opTimeoutMs, "tabs.query");
      liveById = new Map();
      for (const t of tabs) {
        liveById.set(t.id, { ...t });
      }
    } catch {
      liveById = new Map();
    }
    return liveById;
  };

  const getMeta = (id) =>
    liveById?.get(id) ||
    payload.tabMeta?.[id] ||
    payload.tabMeta?.[String(id)] ||
    (payload.tabMeta === undefined ? lastNativeTabById.get(id) : undefined);

  const getDiaId = (id) =>
    payload.tabMeta?.[id]?.diaId ||
    payload.tabMeta?.[String(id)]?.diaId ||
    liveById?.get(id)?.diaId ||
    (payload.tabMeta === undefined ? lastNativeTabById.get(id)?.diaId : undefined) ||
    "";

  let snapshotName;
  if (payload.autoSnapshot === true) {
    const snapRes = await sendNativeMessageSafe(
      NATIVE_HOST_NAME,
      { action: "dia_snapshot", name: "pre-organize" },
      10000,
      api,
    );
    if (snapRes?.ok && snapRes.snapshot?.name) {
      snapshotName = snapRes.snapshot.name;
      applied.push(`snapshot saved (${snapshotName})`);
    } else if (snapRes?.error && !snapRes?.unavailable) {
      errors.push(`auto-snapshot: ${snapRes.error}`);
    }
  }

  if (Number.isInteger(payload.focusTabId)) {
    const byId = await ensureLiveById();
    const diaId = getDiaId(payload.focusTabId);
    if (!byId.has(payload.focusTabId) && diaId) {
      const focusRes = await sendNativeMessageSafe(
        NATIVE_HOST_NAME,
        { action: "dia_focus_tab", tabId: diaId },
        10000,
        api,
      );
      if (focusRes?.ok) {
        applied.push(`focused tab ${payload.focusTabId}`);
      } else {
        errors.push(`focus tab ${payload.focusTabId}: ${focusRes?.error || "failed"}`);
      }
    } else {
      try {
        await withTimeout(api.tabs.update(payload.focusTabId, { active: true }), opTimeoutMs, "tabs.update(active)");
        applied.push(`focused tab ${payload.focusTabId}`);
      } catch (err) {
        errors.push(`focus tab ${payload.focusTabId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Run closeIds before pin/group so closed tabs are never grouped and partial failures never stall closes.
  if (Array.isArray(payload.closeIds) && payload.closeIds.length > 0) {
    const valid = [...new Set(payload.closeIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (valid.length > 0) {
      try {
        const byId = await ensureLiveById();
        const mv3Close = [];
        const nativeClose = [];
        for (const id of valid) {
          const mv3Tab = byId.get(id);
          if (mv3Tab) {
            if (mv3Tab.pinned) {
              errors.push(`tab ${id} is pinned — unpin before closing`);
            } else {
              mv3Close.push(id);
            }
            continue;
          }
          const meta = getMeta(id);
          const diaId = getDiaId(id);
          if (meta && diaId) {
            if (meta.pinned) {
              errors.push(`tab ${id} is pinned — unpin before closing`);
            } else {
              nativeClose.push({ id, diaId, tab: meta });
            }
          } else {
            errors.push(`tab ${id} already closed or not found`);
          }
        }
        if (mv3Close.length > 0) {
          const pendingClosed = [];
          for (const id of mv3Close) {
            const tab = byId.get(id);
            if (tab?.url && /^https?:\/\//i.test(tab.url)) {
              pendingClosed.push({
                url: tab.url,
                index: typeof tab.index === "number" ? tab.index : undefined,
                windowId: typeof tab.windowId === "number" ? tab.windowId : undefined,
              });
            }
          }
          await withTimeout(api.tabs.remove(mv3Close), opTimeoutMs, "tabs.remove");
          undoRecord.closedTabs.push(...pendingClosed);
          for (const id of mv3Close) closedSet.add(id);
          applied.push(`closed ${mv3Close.length} tab(s)`);
        }
        if (nativeClose.length > 0) {
          let totalNativeClosed = 0;
          for (let i = 0; i < nativeClose.length; i += 200) {
            const chunk = nativeClose.slice(i, i + 200);
            const nativeByDiaId = new Map(chunk.map((x) => [x.diaId, x]));
            const closeRes = await sendNativeMessageSafe(
              NATIVE_HOST_NAME,
              { action: "dia_close_tabs", tabIds: chunk.map((x) => x.diaId), ...profileArg },
              Math.max(15000, chunk.length * 250),
              api,
            );
            if (closeRes?.ok) {
              const closedList = Array.isArray(closeRes.closed) ? closeRes.closed : [];
              totalNativeClosed += closedList.length;
              for (const dId of closedList) {
                const entry = nativeByDiaId.get(dId);
                if (!entry) continue;
                closedSet.add(entry.id);
                if (entry.tab?.url && /^https?:\/\//i.test(entry.tab.url)) {
                  undoRecord.closedTabs.push({ url: entry.tab.url });
                }
              }
              for (const dId of closeRes.pinned || []) {
                const entry = nativeByDiaId.get(dId);
                errors.push(`tab ${entry ? entry.id : dId} is pinned — unpin before closing`);
              }
              for (const dId of closeRes.missing || []) {
                const entry = nativeByDiaId.get(dId);
                errors.push(`tab ${entry ? entry.id : dId} already closed or not found`);
              }
            } else {
              errors.push(`close native tabs: ${closeRes?.error || "failed"}`);
              break;
            }
          }
          if (totalNativeClosed > 0) {
            applied.push(`closed ${totalNativeClosed} native tab(s)`);
          }
        }
      } catch (err) {
        errors.push(`close tabs: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const returnedPinnedIds = [];
  const returnedUnpinnedIds = [];

  const applyPinList = async (ids, pinned) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const byId = await ensureLiveById();
    const nativeItems = [];
    for (const id of ids) {
      if (closedSet.has(id)) continue;
      if (!byId.has(id)) {
        const diaId = getDiaId(id);
        if (diaId) {
          nativeItems.push({ id, diaId });
          continue;
        }
      }
      const prevPinned = Boolean(byId.get(id)?.pinned);
      try {
        await withTimeout(api.tabs.update(id, { pinned }), opTimeoutMs, "tabs.update(pinned)");
        const entry = byId.get(id);
        if (entry) entry.pinned = pinned;
        if (pinned && !prevPinned) undoRecord.pinnedIds.push(id);
        if (!pinned && prevPinned) undoRecord.unpinnedIds.push(id);
        if (pinned) returnedPinnedIds.push(id);
        else returnedUnpinnedIds.push(id);
        applied.push(`${pinned ? "pinned" : "unpinned"} ${id}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timed out/i.test(msg)) {
          errors.push("Pin/unpin timed out — Dia MV3 tabs.update(pinned) did not respond.");
          break;
        }
        errors.push(`${pinned ? "pin" : "unpin"} ${id}: ${msg}`);
      }
    }

    if (nativeItems.length > 0) {
      if (menuOpsRemaining <= 0) {
        noteMenuBudgetExceeded();
        return;
      }
      const allowedNative = nativeItems.slice(0, menuOpsRemaining);
      if (allowedNative.length < nativeItems.length) {
        noteMenuBudgetExceeded();
      }
      menuOpsRemaining -= allowedNative.length;
      const byDiaId = new Map(allowedNative.map((x) => [x.diaId, x.id]));
      const pinRes = await sendNativeMessageSafe(
        NATIVE_HOST_NAME,
        { action: "dia_set_pinned", tabIds: allowedNative.map((x) => x.diaId), pinned, ...profileArg },
        Math.max(15000, allowedNative.length * 4000),
        api,
      );
      if (pinRes?.ok) {
        for (const dId of pinRes.updated || []) {
          const numId = byDiaId.get(dId);
          if (numId !== undefined) {
            if (pinned) returnedPinnedIds.push(numId);
            else returnedUnpinnedIds.push(numId);
            applied.push(`${pinned ? "pinned" : "unpinned"} ${numId}`);
          }
          undoRecord.nativePins.push({
            diaId: dId,
            pinned,
            ...(profileArg.profile ? { profile: profileArg.profile } : {}),
          });
        }
        for (const f of pinRes.failed || []) {
          const numId = byDiaId.get(f.tabId);
          errors.push(`${pinned ? "pin" : "unpin"} ${numId ?? f.tabId}: ${f.error}`);
        }
      } else {
        errors.push(`${pinned ? "pin" : "unpin"} native tabs: ${pinRes?.error || "failed"}`);
      }
    }
  };

  await applyPinList(payload.pinIds, true);
  await applyPinList(payload.unpinIds, false);

  const renamedIds = [];
  if (Array.isArray(payload.renameTabs) && payload.renameTabs.length > 0) {
    const byId = await ensureLiveById();
    for (const item of payload.renameTabs) {
      const id = item?.tabId;
      const newTitle = typeof item?.title === "string" ? item.title.trim() : "";
      if (!Number.isInteger(id) || id <= 0 || closedSet.has(id) || !newTitle) continue;
      const tab = byId.get(id) || getMeta(id);
      const diaId = getDiaId(id);
      if (!tab?.url && !diaId) {
        errors.push(`rename tab ${id}: tab not found`);
        continue;
      }
      if (menuOpsRemaining <= 0) {
        noteMenuBudgetExceeded();
        break;
      }
      menuOpsRemaining -= 1;
      const nativeRes = await sendNativeMessageSafe(
        NATIVE_HOST_NAME,
        {
          action: "dia_rename_tab",
          ...(diaId ? { diaId } : {}),
          url: tab?.url || "",
          title: tab?.title || "",
          newTitle,
          ...profileArg,
        },
        10000,
        api,
      );
      if (nativeRes?.ok) {
        renamedIds.push(id);
        const oldTitle = String(nativeRes.oldTitle || tab?.title || "").trim();
        const canRestoreTitle = oldTitle.length > 0 && /^[\x20-\x7E]+$/.test(oldTitle);
        if (canRestoreTitle) {
          undoRecord.renamedTabs.push({
            ...(nativeRes.tabId || diaId ? { diaId: nativeRes.tabId || diaId } : {}),
            url: tab?.url || "",
            oldTitle,
            newTitle,
            ...(profileArg.profile ? { profile: profileArg.profile } : {}),
          });
        }
        applied.push(
          `renamed tab ${id} to "${newTitle}"${canRestoreTitle ? "" : " (original title non-ASCII — manual undo)"}`,
        );
      } else if (nativeRes?.unavailable) {
        errors.push("Rename unavailable — install Native Companion for Dia tab renaming.");
        break;
      } else {
        errors.push(`rename tab ${id}: ${nativeRes?.error || "failed"}`);
      }
    }
  }

  const ungroupedIds = [];
  if (Array.isArray(payload.ungroupIds) && payload.ungroupIds.length > 0) {
    const valid = [...new Set(payload.ungroupIds.filter((id) => Number.isInteger(id) && id > 0 && !closedSet.has(id)))];
    if (valid.length > 0) {
      const byId = await ensureLiveById();
      if (payload.useNativeGroups) {
        if (menuOpsRemaining <= 0) {
          noteMenuBudgetExceeded();
        } else {
          const activeValid = valid.slice(0, menuOpsRemaining);
          if (activeValid.length < valid.length) {
            noteMenuBudgetExceeded();
          }
          const diaIds = activeValid.map((id) => getDiaId(id)).filter(Boolean);
          const urls = activeValid.map((id) => (byId.get(id) || getMeta(id))?.url).filter(Boolean);
          if (diaIds.length > 0 || urls.length > 0) {
            menuOpsRemaining -= activeValid.length;
            const useExactDiaIds = diaIds.length === activeValid.length;
            const nativeRes = await sendNativeMessageSafe(
              NATIVE_HOST_NAME,
              {
                action: "dia_remove_from_group",
                ...(useExactDiaIds ? { diaIds } : {}),
                urls,
                ...profileArg,
              },
              Math.max(15000, Math.max(diaIds.length, urls.length) * 4000),
              api,
            );
            if (nativeRes?.ok) {
              if (useExactDiaIds && Array.isArray(nativeRes.removedIds)) {
                const removedDiaSet = new Set(nativeRes.removedIds);
                for (const id of activeValid) {
                  if (removedDiaSet.has(getDiaId(id))) ungroupedIds.push(id);
                }
              } else if (Array.isArray(nativeRes.removedUrls)) {
                const removedCounts = new Map();
                for (const u of nativeRes.removedUrls) {
                  removedCounts.set(u, (removedCounts.get(u) ?? 0) + 1);
                }
                for (const id of activeValid) {
                  const u = (byId.get(id) || getMeta(id))?.url;
                  const left = u ? removedCounts.get(u) ?? 0 : 0;
                  if (left > 0) {
                    removedCounts.set(u, left - 1);
                    ungroupedIds.push(id);
                  }
                }
              } else if (!nativeRes.skippedCount) {
                ungroupedIds.push(...activeValid);
              }
              applied.push(`ungrouped ${nativeRes.removedCount} tab(s) (Dia menu)`);
              if (nativeRes.skippedCount > 0) {
                errors.push(`ungroup: skipped ${nativeRes.skippedCount} tab(s) (not grouped or unmatched)`);
              }
            } else if (!nativeRes?.unavailable) {
              errors.push(`ungroup: ${nativeRes?.error || "failed"}`);
            } else if (api.tabs?.ungroup) {
              try {
                await withTimeout(api.tabs.ungroup(activeValid), opTimeoutMs, "chrome.tabs.ungroup");
                ungroupedIds.push(...activeValid);
                applied.push(`ungrouped ${activeValid.length} tab(s)`);
              } catch (err) {
                errors.push(`ungroup: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }
        }
      } else if (api.tabs?.ungroup) {
        try {
          await withTimeout(api.tabs.ungroup(valid), opTimeoutMs, "chrome.tabs.ungroup");
          ungroupedIds.push(...valid);
          applied.push(`ungrouped ${valid.length} tab(s)`);
        } catch (err) {
          errors.push(`ungroup: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        errors.push("Ungroup unavailable — install Native Companion for Dia menu ungroup.");
      }
    }
  }

  if (Array.isArray(payload.createGroups) && payload.createGroups.length > 0) {
    const byId = await ensureLiveById();
    const appliedGroupTabIds = [];
    let renameTimedOut = false;
    for (const grp of payload.createGroups) {
      let skippedNativeOnly = 0;
      const tabIds = Array.isArray(grp?.tabIds)
        ? grp.tabIds.filter((id) => {
            if (!Number.isInteger(id) || closedSet.has(id)) return false;
            const mv3Tab = byId.get(id);
            if (mv3Tab) return !mv3Tab.pinned;
            const meta = getMeta(id);
            if (meta?.nativeOnly) {
              // Sleeping tabs have no MV3 tab but can still be moved by Dia id through the native companion.
              if (payload.useNativeGroups && grp?.title && getDiaId(id)) return !meta.pinned;
              skippedNativeOnly += 1;
              return false;
            }
            if (meta) return !meta.pinned;
            return byId.size === 0;
          })
        : [];
      if (skippedNativeOnly > 0) {
        errors.push(`group "${grp?.title || "Untitled"}": skipped ${skippedNativeOnly} unloaded/folder tab(s)`);
      }
      if (tabIds.length === 0) continue;

      if (payload.useNativeGroups && grp.title) {
        if (menuOpsRemaining <= 0) {
          noteMenuBudgetExceeded();
          break;
        }
        const batchTabIds = tabIds.slice(0, menuOpsRemaining);
        if (batchTabIds.length < tabIds.length) {
          noteMenuBudgetExceeded();
        }
        const diaIds = batchTabIds.map((id) => getDiaId(id)).filter(Boolean);
        const items = batchTabIds
          .map((id) => {
            const m = byId.get(id) || getMeta(id);
            return { url: m?.url || "", title: m?.title || "" };
          })
          .filter((item) => item.url.length > 0);
        const urls = items.map((item) => item.url);
        const useExactDiaIds = diaIds.length === batchTabIds.length && diaIds.length > 0;
        if (useExactDiaIds || urls.length > 0) {
          menuOpsRemaining -= batchTabIds.length;
          const nativeTimeoutMs = Math.max(15000, Math.max(diaIds.length, urls.length) * 4000);
          const nativeRes = await sendNativeMessageSafe(
            NATIVE_HOST_NAME,
            {
              action: "dia_create_named_group",
              title: grp.title,
              ...(useExactDiaIds ? { diaIds } : {}),
              urls,
              items,
              ...profileArg,
            },
            nativeTimeoutMs,
            api,
          );
          if (nativeRes?.ok) {
            if (Array.isArray(nativeRes.movedDiaIds)) {
              const movedSet = new Set(nativeRes.movedDiaIds);
              appliedGroupTabIds.push(...batchTabIds.filter((id) => movedSet.has(getDiaId(id))));
            } else {
              appliedGroupTabIds.push(...batchTabIds);
            }
            applied.push(`grouped ${nativeRes.movedCount} tab(s) into "${grp.title}" (Dia menu)`);
            if (nativeRes.skippedCount > 0) {
              errors.push(`group "${grp.title}": skipped ${nativeRes.skippedCount} unmatched/pinned tab(s)`);
            }
            continue;
          }
          if (!nativeRes?.unavailable) {
            errors.push(`group "${grp.title}" (Dia menu): ${nativeRes?.error || "failed"}`);
            continue;
          }
        }
      }

      try {
        if (!api.tabs.group) {
          throw new Error("chrome.tabs.group is not supported in this browser.");
        }
        let groupId = null;
        let groupedIds = [];
        const skippedIds = [];

        try {
          groupId = await withTimeout(api.tabs.group({ tabIds }), opTimeoutMs, "chrome.tabs.group");
          groupedIds = tabIds;
        } catch (batchErr) {
          const batchMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
          if (/timed out|not supported/i.test(batchMsg)) {
            throw batchErr;
          }
          // Retry per tab so one unloaded/other-profile TabSessionID does not abort the whole group.
          for (const id of tabIds) {
            try {
              const arg = groupId === null ? { tabIds: [id] } : { groupId, tabIds: [id] };
              const resId = await withTimeout(api.tabs.group(arg), opTimeoutMs, "chrome.tabs.group");
              if (groupId === null) groupId = resId;
              groupedIds.push(id);
            } catch (perErr) {
              const perMsg = perErr instanceof Error ? perErr.message : String(perErr);
              if (/timed out|not supported/i.test(perMsg)) {
                throw perErr;
              }
              skippedIds.push(id);
            }
          }
        }

        if (groupedIds.length === 0) {
          errors.push(
            `group "${grp.title || "Untitled"}": no groupable live tabs (${skippedIds.length} unloaded/other-profile)`,
          );
          continue;
        }
        if (skippedIds.length > 0) {
          errors.push(
            `group "${grp.title || "Untitled"}": skipped ${skippedIds.length} unloaded/other-profile tab(s)`,
          );
        }

        undoRecord.groupedTabIds.push(...groupedIds);
        appliedGroupTabIds.push(...groupedIds);
        if (grp.title && api.tabGroups?.update && !renameTimedOut) {
          try {
            await withTimeout(
              api.tabGroups.update(groupId, { title: grp.title }),
              opTimeoutMs,
              "chrome.tabGroups.update",
            );
          } catch (titleErr) {
            const titleMsg = titleErr instanceof Error ? titleErr.message : String(titleErr);
            if (/timed out/i.test(titleMsg)) {
              renameTimedOut = true;
              errors.push(
                `group "${grp.title}" created but rename failed: ${titleMsg} — Dia MV3 tabGroups.update timed out; rename in Dia or install Native Companion for named groups`,
              );
            } else {
              errors.push(`group "${grp.title}" created but rename failed: ${titleMsg}`);
            }
          }
        }
        applied.push(`grouped ${groupedIds.length} tab(s) into "${grp.title || "Untitled"}"`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timed out|not supported/i.test(msg)) {
          errors.push(
            "Tab grouping unavailable or timed out — Dia's sidebar does not support MV3 chrome.tabs.group. Other actions still applied; use Dia's Tabs > Move to Group menu or dia-sidebar MCP (dia_organize_tabs) for groups.",
          );
          break;
        }
        errors.push(`group "${grp?.title || "Untitled"}": ${msg}`);
      }
    }
    var returnedGroupTabIds = appliedGroupTabIds;
  }

  const canUndo =
    undoRecord.closedTabs.length +
      undoRecord.pinnedIds.length +
      undoRecord.unpinnedIds.length +
      undoRecord.nativePins.length +
      undoRecord.renamedTabs.length +
      undoRecord.groupedTabIds.length >
    0;

  if (canUndo && api?.storage?.session?.set) {
    await api.storage.session.set({ diaAgentLastUndo: undoRecord }).catch(() => {});
  }

  return {
    applied,
    errors,
    canUndo,
    ...(snapshotName ? { snapshotName } : {}),
    closedIds: [...closedSet],
    pinnedIds: returnedPinnedIds,
    unpinnedIds: returnedUnpinnedIds,
    renamedIds,
    ungroupedIds,
    groupedTabIds: returnedGroupTabIds || [],
  };
}

function scheduleDeferredDiscard(tabId, api) {
  if (!tabId || typeof api?.tabs?.discard !== "function") return;
  const onUpdated = api.tabs.onUpdated;
  if (!onUpdated?.addListener) {
    api.tabs.discard(tabId).catch(() => {});
    return;
  }
  const triggerDiscard = () => {
    setTimeout(() => {
      api.tabs.get?.(tabId)
        .then((t) => {
          if (t && !t.active && !t.discarded) {
            api.tabs.discard(tabId).catch(() => {});
          }
        })
        .catch(() => {});
    }, 500);
  };

  let done = false;
  let timer = 0;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    onUpdated.removeListener?.(listener);
  };
  const listener = (updatedId, changeInfo) => {
    if (updatedId !== tabId || changeInfo?.status !== "complete") return;
    finish();
    triggerDiscard();
  };

  api.tabs.get?.(tabId)
    .then((t) => {
      if (t?.status === "complete") {
        triggerDiscard();
      } else {
        timer = setTimeout(finish, 10_000);
        onUpdated.addListener(listener);
      }
    })
    .catch(() => {});
}

export async function undoLastSidebarActions(record, api = globalThis.chrome, opts = {}) {
  const opTimeoutMs = opts.opTimeoutMs ?? 2500;
  let target = record;
  if (!target && api?.storage?.session?.get) {
    const data = await api.storage.session.get(["diaAgentLastUndo"]).catch(() => ({}));
    target = data?.diaAgentLastUndo;
  }
  if (!target) {
    return { undone: [], errors: ["Nothing to undo."], remainingClosed: 0 };
  }

  const undone = [];
  const errors = [];
  let remainingClosed = [];
  const reopenedTabIds = [];

  if (Array.isArray(target.closedTabs) && target.closedTabs.length > 0) {
    const maxReopen = Math.max(1, opts.maxReopenTabs ?? MAX_UNDO_REOPEN_TABS);
    const ordered = target.closedTabs
      .filter((t) => t?.url && /^https?:\/\//i.test(t.url))
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const batch = ordered.slice(0, maxReopen);
    remainingClosed = ordered.slice(maxReopen);
    let reopenedCount = 0;
    for (const tab of batch) {
      try {
        const created = await withTimeout(
          api.tabs.create({
            url: tab.url,
            ...(typeof tab.index === "number" ? { index: tab.index } : {}),
            ...(typeof tab.windowId === "number" ? { windowId: tab.windowId } : {}),
            active: false,
          }),
          opTimeoutMs,
          "tabs.create",
        );
        if (created?.id) {
          reopenedTabIds.push(created.id);
        }
        reopenedCount += 1;
      } catch (err) {
        errors.push(`reopen ${tab.url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (reopenedCount > 0) undone.push(`reopened ${reopenedCount} tab(s)`);
    if (remainingClosed.length > 0) {
      errors.push(
        `Reopened first ${batch.length} of ${ordered.length} closed tabs to avoid Dia renderer/swap spike — click Undo again for remaining ${remainingClosed.length}.`,
      );
    }
  }

  if (Array.isArray(target.groupedTabIds) && target.groupedTabIds.length > 0) {
    const valid = [...new Set(target.groupedTabIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (valid.length > 0 && api.tabs?.ungroup) {
      try {
        await withTimeout(api.tabs.ungroup(valid), opTimeoutMs, "tabs.ungroup");
        undone.push(`ungrouped ${valid.length} tab(s)`);
      } catch (err) {
        errors.push(`ungroup tabs: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (Array.isArray(target.pinnedIds) && target.pinnedIds.length > 0) {
    for (const id of target.pinnedIds) {
      try {
        await withTimeout(api.tabs.update(id, { pinned: false }), opTimeoutMs, "tabs.update(pinned)");
        undone.push(`unpinned ${id}`);
      } catch (err) {
        errors.push(`unpin ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (Array.isArray(target.unpinnedIds) && target.unpinnedIds.length > 0) {
    for (const id of target.unpinnedIds) {
      try {
        await withTimeout(api.tabs.update(id, { pinned: true }), opTimeoutMs, "tabs.update(pinned)");
        undone.push(`re-pinned ${id}`);
      } catch (err) {
        errors.push(`re-pin ${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (Array.isArray(target.nativePins) && target.nativePins.length > 0) {
    for (const p of target.nativePins) {
      const res = await sendNativeMessageSafe(
        NATIVE_HOST_NAME,
        {
          action: "dia_set_pinned",
          tabIds: [p.diaId],
          pinned: !p.pinned,
          ...(p.profile ? { profile: p.profile } : {}),
        },
        10000,
        api,
      );
      if (res?.ok) {
        undone.push(`${p.pinned ? "unpinned" : "re-pinned"} native tab`);
      } else {
        errors.push(`undo native pin ${p.diaId}: ${res?.error || "failed"}`);
      }
    }
  }

  if (Array.isArray(target.renamedTabs) && target.renamedTabs.length > 0) {
    let renamedBack = 0;
    for (const r of target.renamedTabs) {
      if ((!r?.url && !r?.diaId) || !r?.oldTitle) continue;
      const res = await sendNativeMessageSafe(
        NATIVE_HOST_NAME,
        {
          action: "dia_rename_tab",
          ...(r.diaId ? { diaId: r.diaId } : {}),
          url: r.url || "",
          title: r.newTitle || "",
          newTitle: r.oldTitle,
          ...(r.profile ? { profile: r.profile } : {}),
        },
        10000,
        api,
      );
      if (res?.ok) {
        renamedBack += 1;
      } else {
        errors.push(`restore title "${r.oldTitle}": ${res?.error || "failed"}`);
      }
    }
    if (renamedBack > 0) undone.push(`restored title of ${renamedBack} tab(s)`);
  }

  if (remainingClosed.length > 0 && api?.storage?.session?.set) {
    await api.storage.session
      .set({
        diaAgentLastUndo: {
          createdAt: target.createdAt || new Date().toISOString(),
          closedTabs: remainingClosed,
          pinnedIds: [],
          unpinnedIds: [],
          nativePins: [],
          renamedTabs: [],
          groupedTabIds: [],
        },
      })
      .catch(() => {});
  } else {
    await api?.storage?.session?.remove?.(["diaAgentLastUndo"]).catch(() => {});
  }
  for (const id of reopenedTabIds) {
    scheduleDeferredDiscard(id, api);
  }
  return { undone, errors, remainingClosed: remainingClosed.length };
}

function replyAsync(fn, sendResponse, onError, timeoutMs = 20000) {
  let replied = false;
  const finish = (payload) => {
    if (replied) return;
    replied = true;
    clearTimeout(timer);
    try {
      sendResponse(payload);
    } catch {
      // Sender tab/panel already closed before reply arrived.
    }
  };
  const timer = setTimeout(() => {
    finish(onError("Background request timed out."));
  }, timeoutMs);

  Promise.resolve()
    .then(fn)
    .then(finish, (err) => {
      const text = err instanceof Error ? err.message : String(err);
      finish(onError(text));
    });
  return true;
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "GET_PAGE_CONTEXT") {
      const t0 = Date.now();
      return replyAsync(
        async () => {
          const res = await getPageContext(msg);
          logBg(
            "debug",
            "get_page_context",
            {
              url: res?.url,
              textChars: res?.text?.length || 0,
              sparse: Boolean(res?.sparse),
              screenshotBytes: res?.screenshotDataUrl?.length || 0,
              contextNote: res?.contextNote,
            },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("error", "get_page_context_failed", { error: text }, Date.now() - t0);
          return { tabId: null, url: "", title: "", contextNote: text };
        },
      );
    }

    if (msg?.type === "GET_SIDEBAR_STATE") {
      const t0 = Date.now();
      return replyAsync(
        async () => {
          const res = await getSidebarState(msg);
          logBg(
            "debug",
            "get_sidebar_state",
            {
              tabs: res.tabs.length,
              totalWindowTabs: res.totalWindowTabs,
              profileScoped: res.profileScoped,
              targetProfile: res.targetProfile?.name || null,
              discardedCount: res.tabs.filter((t) => t.discarded).length,
              groups: res.groups.length,
              tabGroupsSupported: res.tabGroupsSupported,
            },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("error", "get_sidebar_state_failed", { error: text }, Date.now() - t0);
          return {
            tabs: [],
            groups: [],
            tabGroupsSupported: false,
            profileScoped: false,
            profiles: [],
            error: text,
          };
        },
        msg?.expandAll ? 200_000 : undefined,
      );
    }

    if (msg?.type === "GET_TAB_CONTENT") {
      const t0 = Date.now();
      return replyAsync(
        async () => {
          const res = await getTabContent(msg);
          logBg(
            "debug",
            "get_tab_content",
            { tabId: msg?.tabId, textChars: res?.text?.length || 0, sparse: Boolean(res?.sparse) },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("error", "get_tab_content_failed", { tabId: msg?.tabId, error: text }, Date.now() - t0);
          return {
            tabId: msg?.tabId,
            url: "",
            title: "",
            text: "",
            headings: [],
            selection: "",
            truncated: false,
            sparse: true,
            contextNote: text,
          };
        },
      );
    }

    if (msg?.type === "APPLY_SIDEBAR_ACTIONS") {
      const t0 = Date.now();
      const totalGroupTabs = Array.isArray(msg.createGroups)
        ? msg.createGroups.reduce((n, g) => n + (Array.isArray(g?.tabIds) ? g.tabIds.length : 0), 0)
        : 0;
      const nativeSteps =
        totalGroupTabs +
        (Array.isArray(msg.renameTabs) ? msg.renameTabs.length : 0) +
        (Array.isArray(msg.ungroupIds) ? msg.ungroupIds.length : 0) +
        (Array.isArray(msg.pinIds) ? msg.pinIds.length : 0) +
        (Array.isArray(msg.unpinIds) ? msg.unpinIds.length : 0) +
        (Array.isArray(msg.closeIds) ? Math.ceil(msg.closeIds.length / 20) : 0);
      const hasNativeMeta = Boolean(msg.tabMeta && Object.keys(msg.tabMeta).length > 0);
      const deadlineMs =
        msg.useNativeGroups || hasNativeMeta || (Array.isArray(msg.renameTabs) && msg.renameTabs.length > 0)
          ? Math.max(45000, nativeSteps * 5000 + 20000)
          : 30000;
      return replyAsync(
        async () => {
          const res = await applySidebarActions(msg);
          logBg(
            res.errors.length ? "warn" : "info",
            "apply_sidebar_actions",
            { applied: res.applied, errors: res.errors, canUndo: res.canUndo },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("error", "apply_sidebar_actions_failed", { error: text }, Date.now() - t0);
          return { applied: [], errors: [text], canUndo: false };
        },
        deadlineMs,
      );
    }

    if (msg?.type === "UNDO_SIDEBAR_ACTIONS") {
      const t0 = Date.now();
      return replyAsync(
        async () => {
          const res = await undoLastSidebarActions();
          logBg(
            res.errors.length ? "warn" : "info",
            "undo_sidebar_actions",
            { undone: res.undone, errors: res.errors },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("error", "undo_sidebar_actions_failed", { error: text }, Date.now() - t0);
          return { undone: [], errors: [text], remainingClosed: 0 };
        },
        60000,
      );
    }

    if (msg?.type === "GET_UNDO_STATE") {
      return replyAsync(
        async () => {
          const s = await chrome.storage?.session?.get(["diaAgentLastUndo"]).catch(() => null);
          return { canUndo: Boolean(s?.diaAgentLastUndo) };
        },
        sendResponse,
        () => ({ canUndo: false }),
      );
    }

    if (msg?.type === "NATIVE_HOST_CALL") {
      const t0 = Date.now();
      const action = String(msg?.action || "");
      const timeoutMs =
        action === "dia_snapshot" || action === "dia_search"
          ? 20000
          : action.startsWith("keychain_")
            ? 15000
            : action === "ping"
              ? 4000
              : 10000;
      return replyAsync(
        async () => {
          const res = await sendNativeMessageSafe(
            NATIVE_HOST_NAME,
            {
              action: msg.action,
              ...(msg.payload || {}),
            },
            timeoutMs,
          );
          logBg(
            res?.ok ? "debug" : "warn",
            "native_host_call",
            { action: msg?.action, ok: Boolean(res?.ok), error: res?.error },
            Date.now() - t0,
          );
          return res;
        },
        sendResponse,
        (text) => {
          logBg("warn", "native_host_call_failed", { action: msg?.action, error: text }, Date.now() - t0);
          return { ok: false, unavailable: true, error: text };
        },
        timeoutMs + 5000,
      );
    }

    if (msg?.type === "DEBUG_LOG") {
      return replyAsync(
        async () => {
          await defaultLogStore.write(msg.entry);
          return { ok: true };
        },
        sendResponse,
        () => ({ ok: false }),
      );
    }

    if (msg?.type === "DEBUG_GET_LOGS") {
      return replyAsync(
        () => defaultLogStore.getAll(),
        sendResponse,
        () => ({ logs: [], verbose: false }),
      );
    }

    if (msg?.type === "DEBUG_CLEAR_LOGS") {
      return replyAsync(
        async () => {
          await defaultLogStore.clear();
          return { ok: true };
        },
        sendResponse,
        () => ({ ok: false }),
      );
    }

    if (msg?.type === "DEBUG_SET_VERBOSE") {
      return replyAsync(
        async () => {
          await defaultLogStore.setVerbose(msg.verbose);
          return { ok: true };
        },
        sendResponse,
        () => ({ ok: false }),
      );
    }

    if (msg?.type === "DEBUG_SET_LIVE_WATCH") {
      return replyAsync(
        async () => {
          await defaultLogStore.setLiveWatch(msg.enabled);
          return { ok: true };
        },
        sendResponse,
        () => ({ ok: false }),
      );
    }

    if (msg?.type === "DEBUG_RUN_DIAGNOSTICS") {
      return replyAsync(
        () => runDiagnostics(),
        sendResponse,
        (text) => ({ error: text }),
      );
    }

    if (msg?.type === "TOUCH_VAULT_ACTIVITY") {
      return replyAsync(
        async () => {
          const s = await chrome.storage?.session?.get(["diaAgentUnlockedKey"]).catch(() => null);
          if (s?.diaAgentUnlockedKey) scheduleVaultAutoLock();
          return { ok: true };
        },
        sendResponse,
        () => ({ ok: false }),
      );
    }

    return false;
  });
}
