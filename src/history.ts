import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HISTORY_DB, TMP_DIR } from "./paths.js";

/** Chromium stores times as microseconds since 1601-01-01. */
const CHROME_EPOCH_OFFSET_US = 11644473600_000_000;

export const chromeToDate = (t: number): Date => new Date((t - CHROME_EPOCH_OFFSET_US) / 1000);

export function chromeStringToIso(usStr?: string): string | undefined {
  if (!usStr) return undefined;
  const num = Number(usStr);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return chromeToDate(num).toISOString();
}

export interface HistoryRow {
  url: string;
  title: string;
  visitCount: number;
  lastVisit: string;
}

/**
 * Dia holds a lock on the live History database, so every read runs against a temporary copy.
 * The copy is deleted as soon as the query returns.
 */
const URL_STATS_TTL_MS = 30_000;
let cleanedTmp = false;
// 30s mtime-keyed cache helps both long-lived MCP server and extension's idle-reused connectNative port
let urlStatsCache: {
  mtimeMs: number;
  expiresAt: number;
  queriedAll: boolean;
  queried: Set<string>;
  map: Map<string, { visitCount: number; lastVisit: number }>;
} | null = null;

function cleanupStaleTmpHistory(): void {
  if (cleanedTmp) return;
  cleanedTmp = true;
  const cutoff = Date.now() - 3_600_000;
  try {
    for (const name of readdirSync(TMP_DIR)) {
      if (!name.startsWith("dia-history-") || !name.includes(".db")) continue;
      const full = join(TMP_DIR, name);
      try {
        if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true });
      } catch {
        // Ignore files vanishing mid-scan.
      }
    }
  } catch {
    // TMP_DIR cleanup is best-effort.
  }
}

function withHistory<T>(fn: (db: DatabaseSync) => T): T {
  cleanupStaleTmpHistory();
  if (!existsSync(HISTORY_DB)) {
    throw new Error(`Dia History database not found at ${HISTORY_DB}.`);
  }
  const tmp = join(TMP_DIR, `dia-history-${process.pid}-${randomUUID()}.db`);
  let db: DatabaseSync | null = null;
  try {
    copyFileSync(HISTORY_DB, tmp);
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(`${HISTORY_DB}${suffix}`)) {
        copyFileSync(`${HISTORY_DB}${suffix}`, `${tmp}${suffix}`);
      }
    }
    db = new DatabaseSync(tmp);
    db.exec("PRAGMA query_only = ON;");
    return fn(db);
  } finally {
    db?.close();
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      rmSync(`${tmp}${suffix}`, { force: true });
    }
  }
}

export function urlStatsFromDb(
  db: DatabaseSync,
  urls?: string[],
): Map<string, { visitCount: number; lastVisit: number }> {
  const out = new Map<string, { visitCount: number; lastVisit: number }>();
  if (urls !== undefined) {
    const unique = [...new Set(urls.filter(Boolean))];
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT url, visit_count, CAST(last_visit_time AS REAL) AS last_visit_time
             FROM urls WHERE last_visit_time > 0 AND url IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ url: string; visit_count: number; last_visit_time: number }>;
      for (const r of rows) {
        out.set(r.url, { visitCount: r.visit_count, lastVisit: r.last_visit_time });
      }
    }
    return out;
  }

  const rows = db
    .prepare(
      `SELECT url, visit_count, CAST(last_visit_time AS REAL) AS last_visit_time
         FROM urls WHERE last_visit_time > 0`,
    )
    .all() as Array<{ url: string; visit_count: number; last_visit_time: number }>;
  for (const r of rows) {
    out.set(r.url, { visitCount: r.visit_count, lastVisit: r.last_visit_time });
  }
  return out;
}

export function urlStats(urls?: string[]): Map<string, { visitCount: number; lastVisit: number }> {
  if (!existsSync(HISTORY_DB)) return new Map();
  if (urls !== undefined && urls.length === 0) return new Map();
  let mtimeMs = 0;
  try {
    const dbMtime = statSync(HISTORY_DB).mtimeMs;
    let walMtime = 0;
    try {
      walMtime = statSync(`${HISTORY_DB}-wal`).mtimeMs;
    } catch {
      walMtime = 0;
    }
    mtimeMs = Math.max(dbMtime, walMtime);
  } catch {
    return new Map();
  }
  const now = Date.now();
  if (!urlStatsCache || urlStatsCache.mtimeMs !== mtimeMs || now >= urlStatsCache.expiresAt) {
    urlStatsCache = {
      mtimeMs,
      expiresAt: now + URL_STATS_TTL_MS,
      queriedAll: false,
      queried: new Set<string>(),
      map: new Map(),
    };
  }
  if (urls === undefined) {
    if (!urlStatsCache.queriedAll) {
      urlStatsCache.map = withHistory((db) => urlStatsFromDb(db));
      urlStatsCache.queriedAll = true;
    }
    return new Map(urlStatsCache.map);
  }
  const unique = [...new Set(urls.filter(Boolean))];
  const missing = urlStatsCache.queriedAll
    ? []
    : unique.filter((u) => !urlStatsCache!.queried.has(u));
  if (missing.length > 0) {
    const fetched = withHistory((db) => urlStatsFromDb(db, missing));
    for (const u of missing) urlStatsCache.queried.add(u);
    for (const [k, v] of fetched) urlStatsCache.map.set(k, v);
  }
  const out = new Map<string, { visitCount: number; lastVisit: number }>();
  for (const u of unique) {
    const hit = urlStatsCache.map.get(u);
    if (hit) out.set(u, hit);
  }
  return out;
}

export function recentVisits(sinceDaysAgo: number, limit = 5000): HistoryRow[] {
  const cutoffUs = (Date.now() - sinceDaysAgo * 86_400_000) * 1000 + CHROME_EPOCH_OFFSET_US;
  return withHistory((db) => {
    const rows = db
      .prepare(
        `SELECT u.url AS url, u.title AS title, u.visit_count AS visit_count,
                CAST(MAX(v.visit_time) AS REAL) AS last_visit
           FROM urls u JOIN visits v ON v.url = u.id
          WHERE CAST(v.visit_time AS REAL) >= ?
          GROUP BY u.id
          ORDER BY last_visit DESC
          LIMIT ?`,
      )
      .all(cutoffUs, limit) as Array<{
      url: string;
      title: string | null;
      visit_count: number;
      last_visit: number;
    }>;
    return rows.map((r) => ({
      url: r.url,
      title: r.title ?? r.url,
      visitCount: r.visit_count,
      lastVisit: chromeToDate(r.last_visit).toISOString(),
    }));
  });
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

export function searchHistoryInDb(db: DatabaseSync, query: string, limit = 50): HistoryRow[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const clauses = ["last_visit_time > 0"];
  const params: Array<string | number> = [];

  for (const term of terms) {
    const pattern = `%${escapeLike(term)}%`;
    clauses.push("(LOWER(url) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(title, '')) LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  params.push(limit);

  const rows = db
    .prepare(
      `SELECT url, title, visit_count, CAST(last_visit_time AS REAL) AS last_visit
         FROM urls
        WHERE ${clauses.join(" AND ")}
        ORDER BY last_visit_time DESC
        LIMIT ?`,
    )
    .all(...params) as Array<{
    url: string;
    title: string | null;
    visit_count: number;
    last_visit: number;
  }>;

  return rows.map((r) => ({
    url: r.url,
    title: r.title ?? r.url,
    visitCount: r.visit_count,
    lastVisit: chromeToDate(r.last_visit).toISOString(),
  }));
}

export function searchHistory(query: string, limit = 50): HistoryRow[] {
  return withHistory((db) => searchHistoryInDb(db, query, limit));
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "(unparseable)";
  }
}
