export const MAX_LOG_ENTRIES = 300;
export const LOG_STORAGE_KEY = "diaAgentDebugLogs";
export const VERBOSE_STORAGE_KEY = "diaAgentDebugVerbose";
export const LIVE_WATCH_STORAGE_KEY = "diaAgentLiveWatch";
export const LIVE_WATCH_URL = "http://127.0.0.1:47821/log";

const SECRET_KEY_RE = /^(api[-_]?key|authorization|passphrase|secret|password|x-api-key|diaagentunlockedkey)$/i;

function sanitizeString(str) {
  const s = String(str);
  if (/^data:image\/[a-z0-9+.-]+;base64,/i.test(s)) {
    return `[image dataUrl ${s.length} chars]`;
  }
  const redacted = s
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted-key]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]");
  return redacted.length > 600 ? `${redacted.slice(0, 600)}… [truncated ${redacted.length} chars]` : redacted;
}

/** Recursively redacts secret keys, Bearer tokens, and base64 screenshots for safe local logging. */
export function sanitizeForLog(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
    };
  }
  if (depth >= 4) return "[max-depth]";

  if (Array.isArray(value)) {
    const sliced = value.slice(0, 30).map((item) => sanitizeForLog(item, depth + 1));
    if (value.length > 30) sliced.push(`… +${value.length - 30} more`);
    return sliced;
  }

  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k) || /apikey|passphrase|secret|password/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

let seq = 0;

export function makeLogEntry({ level = "info", source = "extension", event, detail, ms }) {
  seq = (seq + 1) % 100_000;
  const normalizedLevel =
    level === "error" || level === "warn" || level === "debug" ? level : "info";
  return {
    id: `${Date.now()}-${seq}`,
    ts: new Date().toISOString(),
    level: normalizedLevel,
    source: String(source || "extension"),
    event: sanitizeString(event || "log"),
    ...(detail !== undefined ? { detail: sanitizeForLog(detail) } : {}),
    ...(Number.isFinite(ms) ? { ms: Math.max(0, Math.round(ms)) } : {}),
  };
}

export function appendToRingBuffer(existing, entry, max = MAX_LOG_ENTRIES) {
  const base = Array.isArray(existing) ? existing : [];
  const next = [...base, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function filterLogEntries(entries, { level = "all", source = "all", query = "" } = {}) {
  const needle = String(query || "").trim().toLowerCase();
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (!entry) return false;
    if (level !== "all" && entry.level !== level) return false;
    if (source !== "all" && entry.source !== source) return false;
    if (!needle) return true;
    const hay = `${entry.event || ""} ${entry.source || ""} ${
      entry.detail !== undefined ? JSON.stringify(entry.detail) : ""
    }`.toLowerCase();
    return hay.includes(needle);
  });
}

// Text, not the object: copied console lines otherwise read "[object Object]".
const consoleDetail = (detail) => (detail === undefined ? "" : typeof detail === "string" ? detail : JSON.stringify(detail));

export function createExtensionLogger(source, sendFn) {
  const emit = (level, event, detail, ms) => {
    const entry = makeLogEntry({ level, source, event, detail, ms });
    if (level === "error") {
      console.error(`[DiaAgent:${source}] ${entry.event}`, consoleDetail(entry.detail));
    } else if (level === "warn") {
      console.warn(`[DiaAgent:${source}] ${entry.event}`, consoleDetail(entry.detail));
    }
    try {
      if (sendFn) {
        Promise.resolve(sendFn(entry)).catch(() => {});
      } else if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
        chrome.runtime.sendMessage({ type: "DEBUG_LOG", entry }).catch(() => {});
      }
    } catch {
      // Ignore logging errors during service worker teardown.
    }
    return entry;
  };

  return {
    debug: (event, detail, ms) => emit("debug", event, detail, ms),
    info: (event, detail, ms) => emit("info", event, detail, ms),
    warn: (event, detail, ms) => emit("warn", event, detail, ms),
    error: (event, detail, ms) => emit("error", event, detail, ms),
  };
}
