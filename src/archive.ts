import { ARCHIVE_FILE, createJsonFileCache, matchesTerms, SUPPORTED_ARCHIVE_VERSIONS } from "./paths.js";

/** Core Foundation epoch (2001-01-01T00:00:00Z) offset in seconds relative to Unix epoch. */
const CF_EPOCH_OFFSET_SEC = 978307200;

export const cfToDate = (seconds: number): Date => new Date((seconds + CF_EPOCH_OFFSET_SEC) * 1000);

interface RawArchivedTab {
  id?: string;
  url?: string;
  title?: string;
  archiveDate?: number;
  spaceID?: string;
  variant?: unknown;
}

interface RawArchiveContainer {
  id?: { profile?: { _0?: string } };
  archivedTabs?: RawArchivedTab[];
}

interface RawArchiveFile {
  version?: number;
  containers?: RawArchiveContainer[];
}

export interface ArchivedTab {
  id: string;
  title: string;
  url: string;
  archivedAt?: string;
  spaceId?: string;
  profileId?: string;
}

export function parseArchiveJson(raw: unknown): ArchivedTab[] {
  const data = raw as RawArchiveFile;
  if (typeof data?.version !== "number" || !SUPPORTED_ARCHIVE_VERSIONS.includes(data.version)) {
    throw new Error(
      `Unsupported Dia StorableAutoArchive schema version "${String(data?.version)}". ` +
        `Expected: ${SUPPORTED_ARCHIVE_VERSIONS.join(", ")}.`,
    );
  }

  const tabs: ArchivedTab[] = [];
  for (const container of data.containers ?? []) {
    const profileId = container.id?.profile?._0;
    for (const item of container.archivedTabs ?? []) {
      if (!item.id || !item.url) continue;
      tabs.push({
        id: item.id,
        title: item.title ?? item.url,
        url: item.url,
        archivedAt: typeof item.archiveDate === "number" ? cfToDate(item.archiveDate).toISOString() : undefined,
        spaceId: item.spaceID,
        profileId,
      });
    }
  }

  tabs.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
  return tabs;
}

export const loadArchive = createJsonFileCache(ARCHIVE_FILE, parseArchiveJson, []);

export function searchArchive(query: string, limit = 50): ArchivedTab[] {
  return loadArchive()
    .filter((t) => matchesTerms(`${t.title} ${t.url}`, query))
    .slice(0, limit);
}
