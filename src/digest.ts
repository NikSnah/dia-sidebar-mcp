import { hostOf, recentVisits, type HistoryRow } from "./history.js";
import type { LiveTab } from "./live.js";

export interface DigestGroup {
  host: string;
  visits: number;
  pages: number;
  profiles: string[];
  alreadyOpen: number;
  topPages: Array<{ title: string; url: string; visits: number }>;
}

export interface Digest {
  sinceDays: number;
  totalPages: number;
  totalVisits: number;
  groups: DigestGroup[];
  suggestions: string[];
}

export function buildDigest(
  tabs: LiveTab[],
  rows: HistoryRow[],
  sinceDays: number,
  topHosts: number,
): Digest {
  const openByUrl = new Map<string, LiveTab>();
  const openByHost = new Map<string, Set<string>>();

  for (const tab of tabs) {
    if (!tab.url) continue;
    openByUrl.set(tab.url, tab);
    const host = hostOf(tab.url);
    const set = openByHost.get(host) ?? new Set<string>();
    set.add(tab.profileName);
    openByHost.set(host, set);
  }

  const byHost = new Map<string, { visits: number; pages: HistoryRow[]; open: number }>();
  for (const row of rows) {
    const host = hostOf(row.url);
    const entry = byHost.get(host) ?? { visits: 0, pages: [], open: 0 };
    entry.visits += row.visitCount;
    entry.pages.push(row);
    if (openByUrl.has(row.url)) entry.open += 1;
    byHost.set(host, entry);
  }

  const groups: DigestGroup[] = [...byHost.entries()]
    .map(([host, e]) => ({
      host,
      visits: e.visits,
      pages: e.pages.length,
      profiles: [...(openByHost.get(host) ?? [])],
      alreadyOpen: e.open,
      topPages: e.pages
        .slice()
        .sort((a, b) => b.visitCount - a.visitCount)
        .slice(0, 3)
        .map((p) => ({ title: p.title, url: p.url, visits: p.visitCount })),
    }))
    .sort((a, b) => b.pages - a.pages)
    .slice(0, topHosts);

  const suggestions: string[] = [];
  for (const g of groups) {
    if (g.pages >= 5 && g.alreadyOpen === 0) {
      suggestions.push(
        `${g.host}: ${g.pages} pages read, nothing open. Candidate for a pinned tab or group.`,
      );
    }
    if (g.profiles.length > 1) {
      suggestions.push(`${g.host} is open across ${g.profiles.length} profiles (${g.profiles.join(", ")}).`);
    }
  }

  return {
    sinceDays,
    totalPages: rows.length,
    totalVisits: rows.reduce((n, r) => n + r.visitCount, 0),
    groups,
    suggestions,
  };
}

export function browsingDigest(tabs: LiveTab[], sinceDays = 1, topHosts = 15): Digest {
  const rows = recentVisits(sinceDays);
  return buildDigest(tabs, rows, sinceDays, topHosts);
}
