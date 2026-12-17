import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { searchArchive } from "./archive.js";
import { searchBookmarks } from "./bookmarks.js";
import { chromeToDate, searchHistory, urlStats } from "./history.js";
import * as live from "./live.js";
import * as menu from "./menu.js";
import { audit, matchesTerms, READONLY, STATE_DIR } from "./paths.js";
import { scanDiaSidebarTree } from "./sidebar-tree.js";
import { takeSnapshot } from "./snapshot.js";

const NATIVE_DEBUG = process.env.DIA_NATIVE_DEBUG === "1";
const NATIVE_LOG_FILE = join(STATE_DIR, "native-host.log");
const MAX_NATIVE_LOG_BYTES = 2 * 1024 * 1024;

function logNative(level: "info" | "error", event: string, detail?: Record<string, unknown>): void {
  if (!NATIVE_DEBUG && level !== "error") return;
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      ...(detail ? { detail } : {}),
    })}\n`;
    if (existsSync(NATIVE_LOG_FILE) && statSync(NATIVE_LOG_FILE).size >= MAX_NATIVE_LOG_BYTES) {
      writeFileSync(NATIVE_LOG_FILE, line, { encoding: "utf8", mode: 0o600 });
    } else {
      appendFileSync(NATIVE_LOG_FILE, line, { encoding: "utf8", mode: 0o600 });
    }
  } catch {
    // Never write native diagnostics to stdout (stdout carries length-prefixed JSON frames).
  }
}

const execFileAsync = promisify(execFile);

export const NATIVE_HOST_NAME = "com.dia_sidebar_mcp.host";
export const KEYCHAIN_SERVICE = "dia-sidebar-mcp";
export const KEYCHAIN_ACCOUNT = "api-key";
export const MAX_NATIVE_BYTES = 1024 * 1024;
export const MAX_NATIVE_MENU_TABS = 30;

export function maskKeyHint(key: string): string {
  const clean = String(key || "").trim();
  if (!clean) return "";
  return clean.length >= 8 ? `••••${clean.slice(-4)}` : "saved";
}

/** Encodes a response object into Chrome Native Messaging 4-byte LE + JSON frame format. */
export function encodeNativeMessage(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_NATIVE_BYTES) {
    throw new Error(`Native response exceeds ${MAX_NATIVE_BYTES} bytes.`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

/** Decodes complete Chrome Native Messaging frames from a buffer, returning leftover bytes. */
export function decodeNativeFrames(buffer: Buffer): { messages: unknown[]; rest: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;

  while (offset + 4 <= buffer.length) {
    const len = buffer.readUInt32LE(offset);
    if (len === 0 || len > MAX_NATIVE_BYTES) {
      throw new Error(`Invalid native message length: ${len}.`);
    }
    if (offset + 4 + len > buffer.length) {
      break;
    }
    const raw = buffer.subarray(offset + 4, offset + 4 + len).toString("utf8");
    messages.push(JSON.parse(raw));
    offset += 4 + len;
  }

  return { messages, rest: buffer.subarray(offset) };
}

function assertDarwin(): void {
  if (process.platform !== "darwin") {
    throw new Error("macOS Keychain is only supported on darwin.");
  }
}

export async function keychainSet(secret: string): Promise<void> {
  assertDarwin();
  const clean = String(secret || "").trim();
  if (!clean || !/^[\x20-\x7E]+$/.test(clean)) {
    throw new Error("API key must be non-empty printable ASCII to store in macOS Keychain.");
  }
  // Pass hex via `security -i` stdin so the secret never appears in process arguments (`ps`).
  const hex = Buffer.from(clean, "utf8").toString("hex");
  const cmd = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${KEYCHAIN_ACCOUNT} -X ${hex}\n`;

  await new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new Error("Keychain write timed out after 15000ms."));
    }, 15_000);
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `security exited with code ${code}`));
    });
    child.stdin.end(cmd);
  });
}

export async function keychainGet(): Promise<string | null> {
  assertDarwin();
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { timeout: 10_000 },
    );
    const trimmed = stdout.replace(/\r?\n$/, "");
    return trimmed || null;
  } catch (error) {
    const msg = String((error as { stderr?: string; message?: string })?.stderr ?? error);
    if (/could not be found|SecKeychainSearchCopyNext|-25300/i.test(msg)) {
      return null;
    }
    throw new Error(`Keychain read failed: ${msg.trim()}`);
  }
}

export async function keychainDelete(): Promise<void> {
  assertDarwin();
  try {
    await execFileAsync(
      "/usr/bin/security",
      ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT],
      { timeout: 10_000 },
    );
  } catch (error) {
    const msg = String((error as { stderr?: string; message?: string })?.stderr ?? error);
    if (/could not be found|SecKeychainSearchCopyNext|-25300/i.test(msg)) {
      return;
    }
    throw new Error(`Keychain delete failed: ${msg.trim()}`);
  }
}

export interface NativeHostDeps {
  readonly: boolean;
  keychainAvailable: boolean;
  keychainGet: () => Promise<string | null>;
  keychainSet: (secret: string) => Promise<void>;
  keychainDelete: () => Promise<void>;
  searchBookmarks: typeof searchBookmarks;
  searchArchive: typeof searchArchive;
  searchHistory: typeof searchHistory;
  urlStats: typeof urlStats;
  listTabs: typeof live.listTabs;
  listProfiles: typeof live.listProfiles;
  getActiveProfileState?: typeof live.getActiveProfileState;
  focusTab: typeof live.focusTab;
  closeTabs: typeof live.closeTabs;
  moveTabToProfile: typeof live.moveTabToProfile;
  takeSnapshot: typeof takeSnapshot;
  listGroupSections: typeof menu.listGroupSections;
  listGroupMenuItems: typeof menu.listGroupMenuItems;
  createGroupWithTab: typeof menu.createGroupWithTab;
  moveTabToGroup: typeof menu.moveTabToGroup;
  renameTab: typeof menu.renameTab;
  removeTabFromGroup: typeof menu.removeTabFromGroup;
  setTabPinned: typeof menu.setTabPinned;
  scanSidebarTree?: typeof scanDiaSidebarTree;
  audit: typeof audit;
  postCreateDelayMs: number;
  isAborted: () => boolean;
}

const DEFAULT_DEPS: NativeHostDeps = {
  readonly: READONLY,
  keychainAvailable: process.platform === "darwin",
  keychainGet,
  keychainSet,
  keychainDelete,
  searchBookmarks,
  searchArchive,
  searchHistory,
  urlStats,
  listTabs: live.listTabs,
  listProfiles: live.listProfiles,
  getActiveProfileState: live.getActiveProfileState,
  focusTab: live.focusTab,
  closeTabs: live.closeTabs,
  moveTabToProfile: live.moveTabToProfile,
  takeSnapshot,
  listGroupSections: menu.listGroupSections,
  listGroupMenuItems: menu.listGroupMenuItems,
  createGroupWithTab: menu.createGroupWithTab,
  moveTabToGroup: menu.moveTabToGroup,
  renameTab: menu.renameTab,
  removeTabFromGroup: menu.removeTabFromGroup,
  setTabPinned: menu.setTabPinned,
  scanSidebarTree: scanDiaSidebarTree,
  audit,
  postCreateDelayMs: 500,
  isAborted: () => false,
};

function resolveTargetProfile(
  profiles: live.LiveProfile[],
  rawProfile: unknown,
): live.LiveProfile | null {
  if (profiles.length === 0) return null;
  if (
    rawProfile !== undefined &&
    rawProfile !== null &&
    rawProfile !== "" &&
    rawProfile !== "active" &&
    (typeof rawProfile === "string" || typeof rawProfile === "number")
  ) {
    return live.resolveProfile(profiles, rawProfile);
  }
  return profiles.find((p) => p.isActive) ?? profiles[0];
}

interface TabLookupItem {
  url: string;
  title?: string;
}

async function matchProfileUnpinnedTabs(
  d: NativeHostDeps,
  rawProfile: unknown,
  rawItems: Array<string | TabLookupItem>,
): Promise<
  | { error: string }
  | { targetProfile: live.LiveProfile; matched: live.LiveTab[]; skippedCount: number }
> {
  const items: TabLookupItem[] = rawItems
    .map((entry) =>
      typeof entry === "string"
        ? { url: entry }
        : { url: String(entry?.url || ""), ...(entry?.title ? { title: String(entry.title) } : {}) },
    )
    .filter((entry) => entry.url.length > 0)
    .slice(0, MAX_NATIVE_MENU_TABS);

  if (items.length === 0) {
    return { error: "Non-empty urls or items array is required." };
  }

  const profiles = await d.listProfiles();
  const targetProfile = resolveTargetProfile(profiles, rawProfile);
  if (!targetProfile) {
    return { error: "No Dia profile available." };
  }
  const rawTabs = await d.listTabs(targetProfile.index, profiles);
  const scopedTabs = rawTabs.filter((t) => t.profileIndex === targetProfile.index);

  // Scan bottom-up (tail to head): Dia puts Top Apps + pinned-folder tabs (all isPinned:false) at the
  // top and live unpinned sidebar tabs at the tail, avoiding hijacking pinned-folder duplicates.
  const used = new Set<number>();
  const resolved = new Array<live.LiveTab | undefined>(items.length);

  for (let k = 0; k < items.length; k += 1) {
    const item = items[k];
    if (!item.title) continue;
    for (let i = scopedTabs.length - 1; i >= 0; i -= 1) {
      if (used.has(i) || scopedTabs[i].isPinned) continue;
      if (scopedTabs[i].url === item.url && scopedTabs[i].title === item.title) {
        used.add(i);
        resolved[k] = scopedTabs[i];
        break;
      }
    }
  }

  for (let k = 0; k < items.length; k += 1) {
    if (resolved[k]) continue;
    const item = items[k];
    for (let i = scopedTabs.length - 1; i >= 0; i -= 1) {
      if (used.has(i) || scopedTabs[i].isPinned) continue;
      if (scopedTabs[i].url === item.url) {
        used.add(i);
        resolved[k] = scopedTabs[i];
        break;
      }
    }
  }

  const matched = resolved.filter((t): t is live.LiveTab => Boolean(t));
  if (matched.length === 0) {
    return { error: `No matching unpinned Dia tabs found in profile "${targetProfile.name}".` };
  }

  return {
    targetProfile,
    matched,
    skippedCount: items.length - matched.length,
  };
}

async function matchProfileTabsByDiaIds(
  d: NativeHostDeps,
  rawProfile: unknown,
  rawDiaIds: unknown[],
  { allowPinned = false } = {},
): Promise<
  | { error: string }
  | { targetProfile: live.LiveProfile; matched: live.LiveTab[]; skippedCount: number }
> {
  const diaIds = [
    ...new Set(rawDiaIds.map((id) => (typeof id === "string" ? id.trim() : "")).filter(Boolean)),
  ].slice(0, MAX_NATIVE_MENU_TABS);
  if (diaIds.length === 0) {
    return { error: "Non-empty diaIds array is required." };
  }

  const profiles = await d.listProfiles();
  const targetProfile = resolveTargetProfile(profiles, rawProfile);
  if (!targetProfile) {
    return { error: "No Dia profile available." };
  }

  const rawTabs = await d.listTabs(targetProfile.index, profiles);
  const byDiaId = new Map(
    rawTabs.filter((t) => t.profileIndex === targetProfile.index).map((t) => [t.id, t]),
  );

  const matched: live.LiveTab[] = [];
  for (const id of diaIds) {
    const tab = byDiaId.get(id);
    if (!tab) continue;
    if (!allowPinned && tab.isPinned) continue;
    matched.push(tab);
  }

  if (matched.length === 0) {
    return {
      error: `No matching ${allowPinned ? "" : "unpinned "}Dia tabs found in profile "${targetProfile.name}".`,
    };
  }

  return {
    targetProfile,
    matched,
    skippedCount: diaIds.length - matched.length,
  };
}

export async function handleNativeRequest(
  rawReq: unknown,
  deps: Partial<NativeHostDeps> = {},
): Promise<Record<string, unknown>> {
  const d: NativeHostDeps = { ...DEFAULT_DEPS, ...deps };
  const req = (rawReq && typeof rawReq === "object" ? rawReq : {}) as Record<string, unknown>;
  const action = typeof req.action === "string" ? req.action : "";

  try {
    if (action === "ping") {
      return {
        ok: true,
        host: NATIVE_HOST_NAME,
        version: "0.1.0",
        keychainAvailable: d.keychainAvailable,
        readonly: d.readonly,
      };
    }

    if (action === "keychain_status") {
      const key = await d.keychainGet();
      return { ok: true, hasKey: Boolean(key), keyHint: key ? maskKeyHint(key) : "" };
    }

    if (action === "keychain_set") {
      const apiKey = typeof req.apiKey === "string" ? req.apiKey.trim() : "";
      if (!apiKey) return { ok: false, error: "apiKey is required." };
      await d.keychainSet(apiKey);
      return { ok: true, keyHint: maskKeyHint(apiKey) };
    }

    if (action === "keychain_get") {
      const key = await d.keychainGet();
      return { ok: true, apiKey: key ?? "", keyHint: key ? maskKeyHint(key) : "" };
    }

    if (action === "keychain_delete") {
      await d.keychainDelete();
      return { ok: true };
    }

    if (action === "dia_search") {
      const query = typeof req.query === "string" ? req.query : "";
      const rawLimit = Number(req.limit);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 25;
      const validSources = ["bookmarks", "history", "archive", "tabs"] as const;
      const reqSources = Array.isArray(req.sources)
        ? req.sources.filter((s): s is (typeof validSources)[number] =>
            typeof s === "string" && (validSources as readonly string[]).includes(s),
          )
        : [];
      const active = new Set(reqSources.length > 0 ? reqSources : validSources);
      const results: Record<string, unknown> = {};

      if (active.has("bookmarks")) {
        const hits = d.searchBookmarks(query, limit);
        results.bookmarks = { count: hits.length, hits };
      }
      if (active.has("archive")) {
        const hits = d.searchArchive(query, limit);
        results.archive = { count: hits.length, hits };
      }
      if (active.has("history")) {
        const hits = d.searchHistory(query, limit);
        results.history = { count: hits.length, hits };
      }
      if (active.has("tabs")) {
        const tabs = await d.listTabs();
        const hits = tabs.filter((t) => matchesTerms(`${t.title} ${t.url}`, query)).slice(0, limit);
        results.tabs = { count: hits.length, hits };
      }
      return { ok: true, results };
    }

    if (action === "dia_list_profiles") {
      return { ok: true, profiles: await d.listProfiles() };
    }

    if (action === "dia_profile_state") {
      const wantsActive = req.profile === undefined || req.profile === null || req.profile === "" || req.profile === "active";
      const canUseSingleRead =
        wantsActive && d.getActiveProfileState && (Boolean(deps.getActiveProfileState) || (!deps.listProfiles && !deps.listTabs));
      let profiles: live.LiveProfile[];
      let active: live.LiveProfile | null;
      let targetProfile: live.LiveProfile | null;
      let rawTabs: live.LiveTab[];
      if (canUseSingleRead) {
        const single = await d.getActiveProfileState!();
        profiles = single.profiles;
        active = single.activeProfile;
        targetProfile = active;
        rawTabs = single.tabs;
      } else {
        profiles = await d.listProfiles();
        active = profiles.find((p) => p.isActive) ?? profiles[0] ?? null;
        targetProfile = resolveTargetProfile(profiles, req.profile);
        rawTabs = targetProfile ? await d.listTabs(targetProfile.index, profiles) : [];
      }
      const scopedTabs = targetProfile
        ? rawTabs.filter((t) => t.profileIndex === targetProfile.index)
        : [];
      let statsMap = new Map<string, { visitCount: number; lastVisit: number }>();
      if (req.includeHistory !== false) {
        try {
          statsMap = d.urlStats(scopedTabs.map((t) => t.url));
        } catch {
          statsMap = new Map();
        }
      }
      const nowMs = Date.now();
      const tabs = scopedTabs.map((t) => {
        const st = statsMap.get(t.url);
        if (!st) return t;
        const lastVisitMs = chromeToDate(st.lastVisit).getTime();
        const lastVisitDaysAgo = Number.isFinite(lastVisitMs)
          ? Math.max(0, Math.floor((nowMs - lastVisitMs) / 86_400_000))
          : undefined;
        return {
          ...t,
          visitCount: st.visitCount,
          ...(Number.isFinite(lastVisitMs) ? { lastVisitMs } : {}),
          ...(lastVisitDaysAgo !== undefined ? { lastVisitDaysAgo } : {}),
        };
      });
      let pinnedGroups: string[] = [];
      let unpinnedGroups: string[] = [];
      let groups: string[] = [];
      let enrichedTabs: Array<
        (typeof tabs)[number] & {
          groupPath?: string;
          collapsedGroupRange?: string[];
          isLoose?: boolean;
        }
      > = tabs;
      let treeSkeleton = "";
      if (targetProfile && active && targetProfile.index === active.index) {
        const canScanTree =
          d.scanSidebarTree &&
          (Boolean(deps.scanSidebarTree) || (!deps.listTabs && !deps.getActiveProfileState));
        let scanned = null;
        if (canScanTree && !deps.listGroupSections && !deps.listGroupMenuItems) {
          try {
            scanned = await d.scanSidebarTree!({ tabs, expandAll: req.expandAll === true });
          } catch {
            scanned = null;
          }
        }

        if (scanned && (scanned.pinnedGroups.length > 0 || scanned.unpinnedGroups.length > 0)) {
          pinnedGroups = [...new Set(scanned.pinnedGroups)];
          unpinnedGroups = [...new Set(scanned.unpinnedGroups)];
          groups = [...new Set([...pinnedGroups, ...unpinnedGroups])];
        } else {
          try {
            if (deps.listGroupSections || !deps.listGroupMenuItems) {
              const sections = await d.listGroupSections(false);
              pinnedGroups = menu.summarizeGroups(sections.pinnedGroups).groups;
              unpinnedGroups = menu.summarizeGroups(sections.unpinnedGroups).groups;
              groups = menu.summarizeGroups(sections.all).groups;
            } else {
              const menuItems = await d.listGroupMenuItems(false);
              unpinnedGroups = menu.summarizeGroups(menuItems).groups;
              groups = unpinnedGroups;
            }
          } catch {
            pinnedGroups = [];
            unpinnedGroups = [];
            groups = [];
          }
          if (canScanTree && !scanned) {
            try {
              scanned = await d.scanSidebarTree!({
                pinnedGroups,
                unpinnedGroups,
                tabs,
                expandAll: req.expandAll === true,
              });
            } catch {
              scanned = null;
            }
          }
        }

        if (scanned) {
          treeSkeleton = scanned.treeSkeleton;
          enrichedTabs = tabs.map((t) => {
            const ann = scanned.annotationsByDiaId.get(t.id);
            if (!ann) return t;
            return {
              ...t,
              ...(ann.groupPath ? { groupPath: ann.groupPath } : {}),
              ...(ann.collapsedGroupRange?.length ? { collapsedGroupRange: ann.collapsedGroupRange } : {}),
              ...(typeof ann.isLoose === "boolean" ? { isLoose: ann.isLoose } : {}),
            };
          });
        }
      }
      return {
        ok: true,
        profiles,
        activeProfile: active ? { index: active.index, name: active.name } : null,
        targetProfile: targetProfile ? { index: targetProfile.index, name: targetProfile.name } : null,
        tabs: enrichedTabs,
        pinnedGroups,
        unpinnedGroups,
        groups,
        ...(treeSkeleton ? { treeSkeleton } : {}),
      };
    }

    if (action === "dia_snapshot") {
      const name = typeof req.name === "string" && req.name.trim() ? req.name.trim() : undefined;
      const snap = await d.takeSnapshot(name);
      return {
        ok: true,
        snapshot: {
          name: snap.name,
          takenAt: snap.takenAt,
          tabs: snap.tabs.length,
          profiles: snap.profiles.length,
          groups: snap.groups.length,
          note: snap.note,
        },
      };
    }

    if (action === "dia_move_tab_profile") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to move tab." };
      const tabId = typeof req.tabId === "string" ? req.tabId : "";
      const toProfile = req.toProfile;
      if (!tabId || (typeof toProfile !== "string" && typeof toProfile !== "number")) {
        return { ok: false, error: "tabId and toProfile are required." };
      }
      const profiles = await d.listProfiles();
      const target = live.resolveProfile(profiles, toProfile);
      await d.moveTabToProfile(tabId, target.index);
      d.audit(`native move_tab_profile ${tabId} -> ${target.name}`);
      return { ok: true, profile: target.name };
    }

    if (action === "dia_focus_tab") {
      const tabId = typeof req.tabId === "string" ? req.tabId.trim() : "";
      if (!tabId) return { ok: false, error: "tabId is required." };
      await d.focusTab(tabId);
      return { ok: true, tabId };
    }

    if (action === "dia_close_tabs") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to close tabs." };
      const allUnique = Array.isArray(req.tabIds)
        ? [...new Set(req.tabIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))]
        : [];
      const tabIds = allUnique.slice(0, 250);
      const truncatedCount = Math.max(0, allUnique.length - tabIds.length);
      if (tabIds.length === 0) {
        return { ok: false, error: "Non-empty tabIds array is required." };
      }
      const profiles = await d.listProfiles();
      const targetProfile = resolveTargetProfile(profiles, req.profile);
      if (!targetProfile) {
        return { ok: false, error: "No Dia profile available." };
      }
      const res = await d.closeTabs(tabIds, targetProfile.index);
      d.audit(
        `native close_tabs profile="${targetProfile.name}" closed=${res.closed.length} pinned=${res.pinned.length} missing=${res.missing.length}`,
      );
      return {
        ok: true,
        profile: targetProfile.name,
        closed: res.closed,
        pinned: res.pinned,
        missing: res.missing,
        truncatedCount,
      };
    }

    if (action === "dia_set_pinned") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to pin/unpin tabs." };
      const tabIds = Array.isArray(req.tabIds)
        ? [...new Set(req.tabIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()))].slice(0, MAX_NATIVE_MENU_TABS)
        : [];
      const pinned = Boolean(req.pinned);
      if (tabIds.length === 0) {
        return { ok: false, error: "Non-empty tabIds array is required." };
      }
      const profiles = await d.listProfiles();
      const targetProfile = resolveTargetProfile(profiles, req.profile);
      if (!targetProfile) {
        return { ok: false, error: "No Dia profile available." };
      }
      const rawTabs = await d.listTabs(targetProfile.index, profiles);
      const allowedIds = new Set(
        rawTabs.filter((t) => t.profileIndex === targetProfile.index).map((t) => t.id),
      );
      const updated: string[] = [];
      const failed: Array<{ tabId: string; error: string }> = [];
      for (const id of tabIds) {
        if (d.isAborted()) break;
        if (!allowedIds.has(id)) {
          failed.push({ tabId: id, error: `Tab not found in profile "${targetProfile.name}".` });
          continue;
        }
        try {
          await d.setTabPinned(id, pinned);
          updated.push(id);
        } catch (err) {
          failed.push({ tabId: id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (updated.length === 0 && failed.length > 0) {
        return { ok: false, error: failed[0].error, updated, failed };
      }
      d.audit(`native set_pinned profile="${targetProfile.name}" pinned=${pinned} updated=${updated.length}`);
      return {
        ok: true,
        profile: targetProfile.name,
        updated,
        failed,
      };
    }

    if (action === "dia_create_named_group") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to group tabs." };
      const rawTitle = typeof req.title === "string" ? req.title.trim() : "";
      const diaIds = Array.isArray(req.diaIds)
        ? req.diaIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const lookupItems: Array<string | TabLookupItem> =
        Array.isArray(req.items) && req.items.length > 0
          ? (req.items as TabLookupItem[])
          : Array.isArray(req.urls)
            ? (req.urls.filter((u): u is string => typeof u === "string" && u.length > 0))
            : [];
      if (!rawTitle || (diaIds.length === 0 && lookupItems.length === 0)) {
        return { ok: false, error: "title and non-empty diaIds, items, or urls array are required." };
      }
      const title = menu.formatGroupPath(menu.parseGroupPath(rawTitle));

      const found =
        diaIds.length > 0
          ? await matchProfileTabsByDiaIds(d, req.profile, diaIds, { allowPinned: false })
          : await matchProfileUnpinnedTabs(d, req.profile, lookupItems);
      if ("error" in found) return { ok: false, error: found.error };
      const { targetProfile, matched, skippedCount } = found;

      if (!targetProfile.isActive) {
        await d.focusTab(matched[0].id);
        if (d.postCreateDelayMs > 0) await delay(Math.min(d.postCreateDelayMs, 300));
      }

      const existing = await d.listGroupMenuItems(true);
      const existingMatches = existing.filter((g) => g.name.toLowerCase() === title.toLowerCase());
      if (existingMatches.length > 1) {
        return {
          ok: false,
          error: `Group name "${title}" appears ${existingMatches.length} times in Tabs > Move to Group — rename duplicates in Dia first.`,
        };
      }
      const existingMatch = existingMatches[0];
      let movedCount = 0;
      const movedDiaIds: string[] = [];
      let failedCount = 0;
      let firstError = "";
      let toMove = matched;

      if (!existingMatch) {
        if (d.isAborted()) return { ok: false, error: "Client disconnected." };
        await d.createGroupWithTab(matched[0].id, title, existing, d.isAborted);
        movedCount += 1;
        movedDiaIds.push(matched[0].id);
        toMove = matched.slice(1);
        if (toMove.length > 0 && d.postCreateDelayMs > 0) {
          await delay(d.postCreateDelayMs);
        }
      }

      for (const t of toMove) {
        if (d.isAborted()) break;
        try {
          await d.moveTabToGroup(t.id, title);
          movedCount += 1;
          movedDiaIds.push(t.id);
        } catch (err) {
          failedCount += 1;
          if (!firstError) firstError = err instanceof Error ? err.message : String(err);
        }
      }

      if (movedCount === 0) {
        return { ok: false, error: firstError || `Could not move tabs into group "${title}".` };
      }

      d.audit(`native create_named_group profile="${targetProfile.name}" "${title}" moved=${movedCount}`);
      return {
        ok: true,
        title,
        profile: targetProfile.name,
        movedCount,
        movedDiaIds,
        skippedCount: skippedCount + failedCount,
      };
    }

    if (action === "dia_rename_tab") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to rename tab." };
      const diaId = typeof req.diaId === "string" ? req.diaId.trim() : "";
      const url = typeof req.url === "string" ? req.url : "";
      const newTitle = typeof req.newTitle === "string" ? req.newTitle.trim() : "";
      const prevTitle = typeof req.title === "string" ? req.title : "";
      if ((!diaId && !url) || !newTitle) {
        return { ok: false, error: "newTitle and either diaId or url are required." };
      }
      menu.assertTypeable(newTitle, "Tab name");

      const profiles = await d.listProfiles();
      const targetProfile = resolveTargetProfile(profiles, req.profile);
      if (!targetProfile) {
        return { ok: false, error: "No Dia profile available." };
      }
      const rawTabs = await d.listTabs(targetProfile.index, profiles);
      let matched: live.LiveTab | undefined;
      if (diaId) {
        matched = rawTabs.find((t) => t.profileIndex === targetProfile.index && t.id === diaId);
      } else {
        const scopedTabs = rawTabs.filter((t) => t.profileIndex === targetProfile.index && t.url === url);
        if (prevTitle) {
          for (let i = scopedTabs.length - 1; i >= 0; i -= 1) {
            if (scopedTabs[i].title === prevTitle) {
              matched = scopedTabs[i];
              break;
            }
          }
        }
        matched = matched ?? scopedTabs[scopedTabs.length - 1];
      }
      if (!matched) {
        return {
          ok: false,
          error: `No matching tab found in profile "${targetProfile.name}".`,
        };
      }

      await d.renameTab(matched.id, newTitle);
      d.audit(`native rename_tab profile="${targetProfile.name}" ${matched.id} "${newTitle}"`);
      return { ok: true, tabId: matched.id, oldTitle: matched.title, newTitle };
    }

    if (action === "dia_remove_from_group") {
      if (d.readonly) return { ok: false, error: "DIA_MCP_READONLY=1 — refusing to ungroup tabs." };
      const diaIds = Array.isArray(req.diaIds)
        ? req.diaIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const urls = Array.isArray(req.urls)
        ? req.urls.filter((u): u is string => typeof u === "string" && u.length > 0).slice(0, MAX_NATIVE_MENU_TABS)
        : [];
      if (diaIds.length === 0 && urls.length === 0) {
        return { ok: false, error: "Non-empty diaIds or urls array is required." };
      }

      const found =
        diaIds.length > 0
          ? await matchProfileTabsByDiaIds(d, req.profile, diaIds, { allowPinned: false })
          : await matchProfileUnpinnedTabs(d, req.profile, urls);
      if ("error" in found) return { ok: false, error: found.error };
      const { targetProfile, matched, skippedCount } = found;

      const removedUrls: string[] = [];
      const removedIds: string[] = [];
      let failedCount = 0;
      let firstError = "";
      for (const t of matched) {
        if (d.isAborted()) break;
        try {
          await d.removeTabFromGroup(t.id);
          removedUrls.push(t.url);
          removedIds.push(t.id);
        } catch (err) {
          failedCount += 1;
          if (!firstError) firstError = err instanceof Error ? err.message : String(err);
        }
      }

      if (removedUrls.length === 0) {
        return { ok: false, error: firstError || "No tabs could be removed from a group." };
      }

      d.audit(`native remove_from_group profile="${targetProfile.name}" removed=${removedUrls.length}`);
      return {
        ok: true,
        removedCount: removedUrls.length,
        skippedCount: skippedCount + failedCount,
        removedUrls,
        removedIds,
      };
    }

    return { ok: false, error: `Unknown native action: ${action || "(empty)"}` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runStdioHost(): Promise<void> {
  let pending: Buffer = Buffer.alloc(0);
  let queue: Promise<void> = Promise.resolve();
  let shuttingDown = false;

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    queue.finally(() => process.exit(code));
  };

  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") process.exit(0);
  });
  process.stdin.on("end", () => shutdown(0));
  process.stdin.on("close", () => shutdown(0));
  process.stdin.on("error", () => shutdown(1));

  process.stdin.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    let decoded;
    try {
      decoded = decodeNativeFrames(pending);
      pending = decoded.rest;
    } catch (err) {
      const res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      process.stdout.write(encodeNativeMessage(res));
      pending = Buffer.alloc(0);
      return;
    }

    for (const msg of decoded.messages) {
      queue = queue.then(async () => {
        if (shuttingDown) return;
        const action =
          msg && typeof msg === "object" && "action" in msg
            ? String((msg as { action?: unknown }).action || "")
            : "";
        try {
          const t0 = Date.now();
          const res = await handleNativeRequest(msg, { isAborted: () => shuttingDown });
          logNative(res.ok ? "info" : "error", action || "unknown", {
            ok: Boolean(res.ok),
            ms: Date.now() - t0,
            ...(res.error ? { error: String(res.error) } : {}),
          });
          if (!shuttingDown) process.stdout.write(encodeNativeMessage(res));
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          logNative("error", "encode_or_write_failed", { action: action || "unknown", error: errMsg });
          if (!shuttingDown) process.stdout.write(encodeNativeMessage({ ok: false, error: errMsg }));
        }
      });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runStdioHost().catch((err) => {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  });
}
