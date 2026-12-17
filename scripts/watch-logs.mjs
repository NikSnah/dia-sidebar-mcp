#!/usr/bin/env node
import { appendFileSync, chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sanitizeForLog } from "../extension/logger.js";

export const DEFAULT_PORT = 47821;
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
export const EXT_ORIGIN_RE = /^chrome-extension:\/\/([a-p]{32})$/;

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

/** Handles loopback watcher HTTP requests, rejecting non-extension origins and oversized payloads. */
export async function handleWatchRequest(req, res, { onEntry, allowedExtId } = {}) {
  const origin = typeof req.headers?.origin === "string" ? req.headers.origin.trim() : "";
  const match = origin.match(EXT_ORIGIN_RE);
  if (!match || (allowedExtId && match[1] !== allowedExtId)) {
    sendJson(res, 403, { ok: false, error: "Forbidden origin" });
    return;
  }

  const corsHeaders = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Dia-Extension-Id",
    Vary: "Origin",
  };

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  const path = String(req.url || "/").split("?")[0];
  if (req.method === "GET" && path === "/health") {
    sendJson(res, 200, { ok: true, host: "127.0.0.1" }, corsHeaders);
    return;
  }

  if (req.method !== "POST" || path !== "/log") {
    sendJson(res, 404, { ok: false, error: "Not found" }, corsHeaders);
    return;
  }

  let totalBytes = 0;
  let aborted = false;
  const chunks = [];

  await new Promise((resolve) => {
    req.on("data", (chunk) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: "Payload too large" }, corsHeaders);
        req.destroy?.();
        resolve();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", resolve);
    req.on("error", () => {
      aborted = true;
      resolve();
    });
  });

  if (aborted || res.writableEnded) return;

  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    sendJson(res, 400, { ok: false, error: "Invalid JSON" }, corsHeaders);
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    sendJson(res, 400, { ok: false, error: "Expected log entry object" }, corsHeaders);
    return;
  }

  const clean = sanitizeForLog({
    extId: match[1],
    ts: parsed.ts || new Date().toISOString(),
    level: parsed.level || "info",
    source: parsed.source || "extension",
    event: parsed.event || "log",
    ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
    ...(Number.isFinite(parsed.ms) ? { ms: parsed.ms } : {}),
  });

  onEntry?.(clean);
  sendJson(res, 200, { ok: true }, corsHeaders);
}

export function createWatchServer(opts = {}) {
  return createServer((req, res) => {
    handleWatchRequest(req, res, opts).catch((err) => {
      if (!res.writableEnded) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

function formatLine(entry) {
  const time = String(entry.ts || "").slice(11, 19) || new Date().toISOString().slice(11, 19);
  const lvl = String(entry.level || "info").toUpperCase().padEnd(5);
  const ms = Number.isFinite(entry.ms) ? ` (${entry.ms}ms)` : "";
  const detail = entry.detail !== undefined ? ` ${JSON.stringify(entry.detail)}` : "";
  return `[${time}] ${lvl} ${entry.source} ${entry.event}${ms}${detail}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.DIA_LOG_PORT) || DEFAULT_PORT;
  const allowedExtId = process.env.DIA_EXT_ID?.trim() || undefined;
  const stateDir = join(homedir(), ".dia-sidebar-mcp");
  const logFile = join(stateDir, "extension-live.log");

  const persistLine = (entry) => {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify(entry)}\n`;
      if (existsSync(logFile) && statSync(logFile).size >= MAX_LOG_FILE_BYTES) {
        writeFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
      } else {
        appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
      }
      chmodSync(logFile, 0o600);
    } catch {
      // Keep stdout streaming working even if ~/.dia-sidebar-mcp is unwritable.
    }
  };

  const server = createWatchServer({
    allowedExtId,
    onEntry(entry) {
      persistLine(entry);
      process.stdout.write(`${formatLine(entry)}\n`);
    },
  });

  server.listen(port, "127.0.0.1", () => {
    const scope = allowedExtId
      ? `ext=${allowedExtId}`
      : "any valid chrome-extension://<32-id>; tip: set DIA_EXT_ID=<id> to pin one";
    process.stdout.write(`Dia live log watcher listening on http://127.0.0.1:${port}/log (${scope})\n`);
  });
}
