import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as live from "./live.js";
import * as menu from "./menu.js";
import { audit, BOOKMARKS_FILE, SNAPSHOT_DIR } from "./paths.js";

export interface SnapshotTab {
  id: string;
  url: string;
  title: string;
  profileIndex: number;
  profileName: string;
  isPinned: boolean;
}

export interface Snapshot {
  name: string;
  takenAt: string;
  profiles: Array<{ index: number; name: string }>;
  tabs: SnapshotTab[];
  groups: string[];
  bookmarksBackup?: string;
  note?: string;
}

export const MAX_SNAPSHOTS = 50;
export const MAX_RESTORE_BATCH = 15;

function ensureDir(): void {
  mkdirSync(SNAPSHOT_DIR, { recursive: true, mode: 0o700 });
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
}

export function cleanSnapshotName(name: string): string {
  const stripped = basename(name.trim()).replace(/\.json$/i, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stripped)) {
    throw new Error(`Invalid snapshot name "${name}".`);
  }
  return stripped;
}

export function filterRestorableTabs(tabs: SnapshotTab[]): {
  restorable: SnapshotTab[];
  skipped: Array<{ url: string; reason: string }>;
} {
  const restorable: SnapshotTab[] = [];
  const skipped: Array<{ url: string; reason: string }> = [];
  for (const t of tabs) {
    if (/^https?:\/\//i.test(t.url)) {
      restorable.push(t);
    } else {
      skipped.push({ url: t.url, reason: "Skipped non-HTTP(S) URL." });
    }
  }
  return { restorable, skipped };
}

export async function takeSnapshot(name?: string): Promise<Snapshot> {
  ensureDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const finalName = safeName(name ? `${stamp}-${name}` : stamp);

  const profiles = await live.listProfiles();
  const tabs = await live.listTabs(undefined, profiles);

  let groups: string[] = [];
  let note: string | undefined;
  try {
    groups = (await menu.listGroups()).groups;
  } catch (error) {
    note = `Groups omitted: ${error instanceof Error ? error.message : String(error)}`;
  }

  let bookmarksBackup: string | undefined;
  if (existsSync(BOOKMARKS_FILE)) {
    bookmarksBackup = join(SNAPSHOT_DIR, `${finalName}.bookmarks.json`);
    copyFileSync(BOOKMARKS_FILE, bookmarksBackup);
    chmodSync(bookmarksBackup, 0o600);
  }

  const snapshot: Snapshot = {
    name: finalName,
    takenAt: new Date().toISOString(),
    profiles: profiles.map((p) => ({ index: p.index, name: p.name })),
    tabs: tabs.map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title,
      profileIndex: t.profileIndex,
      profileName: t.profileName,
      isPinned: t.isPinned,
    })),
    groups,
    bookmarksBackup,
    note,
  };

  writeFileSync(join(SNAPSHOT_DIR, `${finalName}.json`), JSON.stringify(snapshot, null, 2), { encoding: "utf-8", mode: 0o600 });
  for (const old of listSnapshots().slice(MAX_SNAPSHOTS)) {
    rmSync(join(SNAPSHOT_DIR, `${old}.json`), { force: true });
    rmSync(join(SNAPSHOT_DIR, `${old}.bookmarks.json`), { force: true });
  }
  audit(`snapshot ${finalName} — ${tabs.length} tabs, ${groups.length} groups`);
  return snapshot;
}

export function listSnapshots(): string[] {
  ensureDir();
  return readdirSync(SNAPSHOT_DIR)
    .filter((f) => f.endsWith(".json") && !f.endsWith(".bookmarks.json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort()
    .reverse();
}

export function readSnapshot(name: string): Snapshot {
  const clean = cleanSnapshotName(name);
  const path = join(SNAPSHOT_DIR, `${clean}.json`);
  if (!existsSync(path)) throw new Error(`No snapshot named "${name}".`);
  return JSON.parse(readFileSync(path, "utf-8")) as Snapshot;
}

export interface SnapshotDiff {
  snapshot: string;
  missingTabs: SnapshotTab[];
  newTabs: Array<{ id: string; url: string; title: string; profileName: string }>;
  movedProfile: Array<{ url: string; from: string; to: string }>;
  pinChanged: Array<{ url: string; wasPinned: boolean; isPinned: boolean }>;
}

function tabKey(profileName: string, url: string): string {
  return `${profileName.toLowerCase()}\u0000${url}`;
}

export function computeSnapshotDiff(snapshot: Snapshot, currentTabs: live.LiveTab[]): SnapshotDiff {
  const currentByKey = new Map<string, live.LiveTab>();
  for (const t of currentTabs) {
    if (!t.url) continue;
    const key = tabKey(t.profileName, t.url);
    if (!currentByKey.has(key)) currentByKey.set(key, t);
  }

  const snapByKey = new Map<string, SnapshotTab>();
  for (const t of snapshot.tabs) {
    if (!t.url) continue;
    const key = tabKey(t.profileName, t.url);
    if (!snapByKey.has(key)) snapByKey.set(key, t);
  }

  const missingTabs = snapshot.tabs.filter(
    (t) => t.url && !currentByKey.has(tabKey(t.profileName, t.url)),
  );
  const newTabs = currentTabs
    .filter((t) => t.url && !snapByKey.has(tabKey(t.profileName, t.url)))
    .map((t) => ({ id: t.id, url: t.url, title: t.title, profileName: t.profileName }));

  const movedProfile: SnapshotDiff["movedProfile"] = [];
  const seenMoves = new Set<string>();
  const newByUrl = new Map<string, typeof newTabs>();
  for (const n of newTabs) {
    const list = newByUrl.get(n.url) ?? [];
    list.push(n);
    newByUrl.set(n.url, list);
  }
  for (const m of missingTabs) {
    for (const n of newByUrl.get(m.url) ?? []) {
      if (n.profileName === m.profileName) continue;
      const moveKey = `${m.url}\u0000${m.profileName}\u0000${n.profileName}`;
      if (seenMoves.has(moveKey)) continue;
      seenMoves.add(moveKey);
      movedProfile.push({ url: m.url, from: m.profileName, to: n.profileName });
    }
  }

  const pinChanged: SnapshotDiff["pinChanged"] = [];
  for (const [key, snapTab] of snapByKey) {
    const cur = currentByKey.get(key);
    if (!cur) continue;
    if (cur.isPinned !== snapTab.isPinned) {
      pinChanged.push({ url: snapTab.url, wasPinned: snapTab.isPinned, isPinned: cur.isPinned });
    }
  }

  return {
    snapshot: snapshot.name,
    missingTabs,
    newTabs,
    movedProfile,
    pinChanged,
  };
}

export async function diffSnapshot(name: string): Promise<SnapshotDiff> {
  const snapshot = readSnapshot(name);
  const current = await live.listTabs();
  return computeSnapshotDiff(snapshot, current);
}

export interface RestoreReport {
  snapshot: string;
  takenAt: string;
  stillOpen: number;
  reopened: Array<{ url: string; profile: string; pinned: boolean; pinError?: string }>;
  failed: Array<{ url: string; reason: string }>;
  dryRun: boolean;
  note: string;
}

export async function restoreSnapshot(
  name: string,
  opts: { dryRun?: boolean; repin?: boolean; maxReopen?: number } = {},
): Promise<RestoreReport> {
  const dryRun = opts.dryRun ?? true;
  const repin = opts.repin ?? true;
  const maxReopen = Math.max(1, Math.min(Number(opts.maxReopen) || MAX_RESTORE_BATCH, 100));
  const snapshot = readSnapshot(name);

  const liveProfiles = await live.listProfiles();
  const currentTabs = await live.listTabs(undefined, liveProfiles);
  const currentKeys = new Set(
    currentTabs.filter((t) => t.url).map((t) => tabKey(t.profileName, t.url)),
  );
  const profileByName = new Map(liveProfiles.map((p) => [p.name.toLowerCase(), p]));
  const activeProfile = liveProfiles.find((p) => p.isActive) ?? liveProfiles[0];

  const missing = snapshot.tabs.filter(
    (t) => t.url && !currentKeys.has(tabKey(t.profileName, t.url)),
  );
  const { restorable, skipped } = filterRestorableTabs(missing);
  const reopened: RestoreReport["reopened"] = [];
  const failed: RestoreReport["failed"] = [...skipped];
  const batch = dryRun ? restorable : restorable.slice(0, maxReopen);
  const remaining = Math.max(0, restorable.length - batch.length);

  if (!dryRun) {
    for (const tab of batch) {
      const targetProfile =
        profileByName.get(tab.profileName.toLowerCase()) ??
        liveProfiles.find((p) => p.index === tab.profileIndex) ??
        activeProfile;

      try {
        const id = await live.openUrl(tab.url, { profileIndex: targetProfile?.index });
        let pinned = false;
        let pinError: string | undefined;
        if (repin && tab.isPinned) {
          try {
            await menu.setTabPinned(id, true);
            pinned = true;
          } catch (error) {
            pinError = error instanceof Error ? error.message : String(error);
          }
        }
        reopened.push({
          url: tab.url,
          profile: targetProfile?.name ?? tab.profileName,
          pinned,
          ...(pinError ? { pinError } : {}),
        });
      } catch (error) {
        failed.push({ url: tab.url, reason: String(error).slice(0, 160) });
      }
    }
    audit(`restore ${name} — reopened ${reopened.length}, failed ${failed.length}`);
  }

  return {
    snapshot: snapshot.name,
    takenAt: snapshot.takenAt,
    stillOpen: snapshot.tabs.length - missing.length,
    reopened: dryRun
      ? restorable.map((t) => ({ url: t.url, profile: t.profileName, pinned: repin && t.isPinned }))
      : reopened,
    failed,
    dryRun,
    note: dryRun
      ? `${restorable.length} tab(s) would be reopened` +
        (skipped.length > 0 ? ` (${skipped.length} non-HTTP(S) skipped)` : "") +
        `. Pass dryRun: false to apply (opens up to ${maxReopen} tabs per batch).`
      : `Reopened ${reopened.length} of ${batch.length} tab(s)` +
        (remaining > 0
          ? ` (capped at ${batch.length} per batch to prevent Dia renderer/swap spike; re-run restore for remaining ${remaining}).`
          : "."),
  };
}
