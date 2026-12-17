import { existsSync } from "node:fs";
import { chromeToDate, hostOf, urlStats } from "./history.js";
import type { LiveTab } from "./live.js";
import { HISTORY_DB } from "./paths.js";

export type TidyFindingKind =
  | "duplicate"
  | "normalizedDuplicate"
  | "stale"
  | "domainCluster"
  | "autoNamedGroup"
  | "duplicateGroupName"
  | "deadLink";

export interface TidyFinding {
  kind: TidyFindingKind;
  ids: string[];
  closeIds?: string[];
  title: string;
  url?: string;
  profile?: string;
  detail: string;
}

export interface TidyReport {
  scanned: { tabs: number; groups: number };
  findings: TidyFinding[];
  summary: Record<string, number>;
  note: string;
}

const TRACKING_PARAM_EXACT = new Set([
  "fbclid",
  "gclid",
  "_gl",
  "_ga",
  "fbp",
  "fbc",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "sourceid",
]);

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  return (
    lower.startsWith("utm_") ||
    lower.startsWith("_ga_") ||
    TRACKING_PARAM_EXACT.has(lower)
  );
}

/** Strips common tracking query params, sorts remaining params, drops empty hash, lowercases host. */
export function normalizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hostname = parsed.hostname.toLowerCase();
    const kept: Array<[string, string]> = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!isTrackingParam(k)) kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    const out = parsed.toString();
    return !parsed.hash && out.endsWith("#") ? out.slice(0, -1) : out;
  } catch {
    return rawUrl;
  }
}

/** Returns true for loopback, link-local, RFC1918 private IPs, and .local hosts. */
export function isPrivateOrLocalUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) return true;
    if (host === "localhost" || host.endsWith(".local") || host === "::1") return true;
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe80:/i.test(host)) return true;
    const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31)
    );
  } catch {
    return true;
  }
}

function stripHash(url: string): string {
  const idx = url.indexOf("#");
  return idx >= 0 ? url.slice(0, idx) : url;
}

async function checkDead(urls: string[], concurrency = 8, timeoutMs = 6000): Promise<Set<string>> {
  const dead = new Set<string>();
  const queue = urls.filter((u) => /^https?:/i.test(u) && !isPrivateOrLocalUrl(u));

  async function worker(): Promise<void> {
    while (queue.length > 0) {
      const url = queue.shift();
      if (!url) return;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { method: "HEAD", redirect: "follow", signal: controller.signal });
        if (res.status >= 400 && res.status !== 405 && res.status !== 403) dead.add(url);
      } catch {
        // Network failures are not proof a page is gone.
      } finally {
        clearTimeout(timer);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  return dead;
}

/** Sorts tabs so pinned tabs come first and are preserved when suggesting closeIds. */
function orderKeepFirst(group: LiveTab[]): LiveTab[] {
  return [...group].sort((a, b) => Number(b.isPinned) - Number(a.isPinned));
}

export function buildTidyReport(
  tabs: LiveTab[],
  groupInfo: { groups: string[]; duplicates: string[] },
  stats: Map<string, { visitCount: number; lastVisit: number }>,
  opts: { staleDays?: number; deadUrls?: Set<string>; historyAvailable?: boolean } = {},
): TidyReport {
  const staleDays = opts.staleDays ?? 30;
  const historyAvailable = opts.historyAvailable ?? stats.size > 0;
  const findings: TidyFinding[] = [];

  // Exact URL duplicates
  const exactCloseIds = new Set<string>();
  const byExact = new Map<string, LiveTab[]>();
  for (const tab of tabs) {
    if (!tab.url) continue;
    const list = byExact.get(tab.url) ?? [];
    list.push(tab);
    byExact.set(tab.url, list);
  }
  for (const [url, group] of byExact) {
    if (group.length < 2) continue;
    const ordered = orderKeepFirst(group);
    const closeIds = ordered.slice(1).filter((t) => !t.isPinned).map((t) => t.id);
    for (const id of closeIds) exactCloseIds.add(id);
    findings.push({
      kind: "duplicate",
      ids: ordered.map((t) => t.id),
      ...(closeIds.length > 0 ? { closeIds } : {}),
      title: hostOf(url),
      url,
      detail: `Exact URL open ${group.length} times (${ordered[0].isPinned ? "keeping pinned copy" : "keeping first"}).`,
    });
  }

  // Normalized URL duplicates (only when raw URLs actually differ; exclude exact duplicates already flagged)
  const byNorm = new Map<string, LiveTab[]>();
  for (const tab of tabs) {
    if (!tab.url) continue;
    const norm = normalizeUrl(tab.url);
    const list = byNorm.get(norm) ?? [];
    list.push(tab);
    byNorm.set(norm, list);
  }
  for (const [normUrl, group] of byNorm) {
    const distinctRaw = new Set(group.map((t) => t.url));
    if (distinctRaw.size < 2) continue;
    const ordered = orderKeepFirst(group);
    const remaining = ordered.slice(1).filter((t) => !exactCloseIds.has(t.id));
    if (remaining.length === 0) continue;
    const closeIds = remaining.filter((t) => !t.isPinned).map((t) => t.id);
    findings.push({
      kind: "normalizedDuplicate",
      ids: ordered.map((t) => t.id),
      ...(closeIds.length > 0 ? { closeIds } : {}),
      title: hostOf(normUrl),
      url: normUrl,
      detail: `${group.length} tabs match after stripping tracking parameters (${distinctRaw.size} raw URLs).`,
    });
  }

  // Stale tabs via History signal (skipped when History DB is unavailable)
  if (historyAvailable) {
    const cutoffMs = Date.now() - staleDays * 86_400_000;
    for (const tab of tabs) {
      if (!tab.url || !/^https?:\/\//i.test(tab.url)) continue;
      const hist = stats.get(tab.url) ?? stats.get(stripHash(tab.url));
      if (hist) {
        const lastMs = chromeToDate(hist.lastVisit).getTime();
        if (lastMs < cutoffMs) {
          const days = Math.floor((Date.now() - lastMs) / 86_400_000);
          findings.push({
            kind: "stale",
            ids: [tab.id],
            closeIds: tab.isPinned ? undefined : [tab.id],
            title: tab.title || tab.url,
            url: tab.url,
            profile: tab.profileName,
            detail: `History last visit ${days}d ago; ${hist.visitCount} lifetime visits${tab.isPinned ? " (pinned)" : ""}.`,
          });
        }
      } else if (!tab.isPinned) {
        findings.push({
          kind: "stale",
          ids: [tab.id],
          title: tab.title || tab.url,
          url: tab.url,
          profile: tab.profileName,
          detail: "Unpinned tab with no History visit record (review manually before closing).",
        });
      }
    }
  }

  // Domain clusters: 4+ unpinned tabs sharing a host in the same profile
  const byProfileHost = new Map<string, LiveTab[]>();
  for (const tab of tabs) {
    if (tab.isPinned || !tab.url) continue;
    const key = `${tab.profileIndex}\u0000${hostOf(tab.url)}`;
    const list = byProfileHost.get(key) ?? [];
    list.push(tab);
    byProfileHost.set(key, list);
  }
  for (const [key, cluster] of byProfileHost) {
    if (cluster.length < 4) continue;
    const [, host] = key.split("\u0000");
    findings.push({
      kind: "domainCluster",
      ids: cluster.map((t) => t.id),
      title: host,
      profile: cluster[0].profileName,
      detail: `${cluster.length} unpinned ${host} tabs in "${cluster[0].profileName}" — candidate for a group or cleanup.`,
    });
  }

  // Generic auto-named groups ("Group 58", etc.)
  for (const name of groupInfo.groups) {
    if (/(?:^| > )Group \d+$/i.test(name)) {
      findings.push({
        kind: "autoNamedGroup",
        ids: [],
        title: name,
        detail: `Generic auto-named group "${name}" — rename in Dia for clarity.`,
      });
    }
  }

  // Duplicate group names
  for (const name of groupInfo.duplicates) {
    findings.push({
      kind: "duplicateGroupName",
      ids: [],
      title: name,
      detail: `Group name "${name}" appears multiple times in Tabs > Move to Group and cannot be targeted unambiguously.`,
    });
  }

  // Dead links
  if (opts.deadUrls && opts.deadUrls.size > 0) {
    for (const tab of tabs) {
      if (!tab.url || !opts.deadUrls.has(tab.url)) continue;
      findings.push({
        kind: "deadLink",
        ids: [tab.id],
        closeIds: tab.isPinned ? undefined : [tab.id],
        title: tab.title || tab.url,
        url: tab.url,
        profile: tab.profileName,
        detail: "HEAD request returned 4xx/5xx.",
      });
    }
  }

  const summary: Record<string, number> = {};
  for (const f of findings) summary[f.kind] = (summary[f.kind] ?? 0) + 1;

  return {
    scanned: { tabs: tabs.length, groups: groupInfo.groups.length },
    findings,
    summary,
    note:
      "Nothing has been changed. Pass closeIds to dia_close_tabs or ids to dia_organize_tabs." +
      (historyAvailable ? "" : " History DB unavailable — staleness checks skipped."),
  };
}

export async function tidyReport(
  tabs: LiveTab[],
  groupInfo: { groups: string[]; duplicates: string[] },
  opts: { staleDays?: number; checkDeadLinks?: boolean } = {},
): Promise<TidyReport> {
  let stats = new Map<string, { visitCount: number; lastVisit: number }>();
  let historyAvailable = false;
  if (existsSync(HISTORY_DB)) {
    try {
      const lookupUrls = [
        ...new Set(tabs.flatMap((t) => (t.url ? [t.url, stripHash(t.url)] : []))),
      ];
      stats = urlStats(lookupUrls);
      historyAvailable = true;
    } catch {
      stats = new Map();
    }
  }

  let deadUrls: Set<string> | undefined;
  if (opts.checkDeadLinks) {
    const urls = [...new Set(tabs.map((t) => t.url).filter(Boolean))];
    deadUrls = await checkDead(urls);
  }

  return buildTidyReport(tabs, groupInfo, stats, {
    staleDays: opts.staleDays,
    deadUrls,
    historyAvailable,
  });
}
