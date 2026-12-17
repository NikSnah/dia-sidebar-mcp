#!/usr/bin/env node
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { searchArchive } from "./archive.js";
import { flattenBookmarks, loadBookmarks, searchBookmarks, type BookmarkNode } from "./bookmarks.js";
import { browsingDigest } from "./digest.js";
import { exportMarkdown } from "./export.js";
import { chromeToDate, hostOf, searchHistory, urlStats } from "./history.js";
import * as live from "./live.js";
import * as menu from "./menu.js";
import { ALLOW_JS, ARCHIVE_FILE, audit, BOOKMARKS_FILE, HISTORY_DB, matchesTerms, READONLY } from "./paths.js";
import {
  diffSnapshot,
  listSnapshots,
  restoreSnapshot,
  takeSnapshot,
} from "./snapshot.js";
import { captureDiaWindow, readPageContent } from "./screen.js";
import { tidyReport } from "./tidy.js";

const server = new McpServer({ name: "dia-sidebar-mcp", version: "0.1.0" });
const MAX_MCP_MENU_TABS = 15;

const profileRef = z.union([z.string().min(1), z.number().int().positive()]);
const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//i.test(u), "Only http:// and https:// URLs are allowed");

const ok = (payload: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
    },
  ],
});

function findFolder(nodes: BookmarkNode[], query: string): BookmarkNode | undefined {
  const needle = query.trim().toLowerCase();
  for (const node of nodes) {
    if (node.kind === "folder") {
      if (node.name.toLowerCase() === needle || node.path.toLowerCase() === needle) return node;
      const hit = findFolder(node.children ?? [], query);
      if (hit) return hit;
    }
  }
  return undefined;
}

async function resolveProfileIndex(profile?: string | number): Promise<live.LiveProfile | undefined> {
  if (profile === undefined) return undefined;
  const profiles = await live.listProfiles();
  return live.resolveProfile(profiles, profile);
}

async function assignGroup(
  tabId: string,
  groupName: string,
  createFirst: boolean,
  state: { created: boolean },
): Promise<string> {
  if (createFirst && !state.created) {
    await menu.createGroupWithTab(tabId, groupName);
    state.created = true;
    await delay(500);
    return `created group "${groupName}"`;
  }
  await menu.moveTabToGroup(tabId, groupName);
  return `moved to group "${groupName}"`;
}

// ---------------------------------------------------------------------------
// Read & analyze
// ---------------------------------------------------------------------------

server.registerTool(
  "dia_status",
  {
    title: "Dia browser & MCP status",
    description:
      "Reports Dia running state, window layout, profiles and tab counts, menu groups " +
      "(flagging duplicate group names), Automation/Accessibility health, and data files.",
    inputSchema: {},
  },
  async () => {
    const running = await live.isDiaRunning();
    const files = {
      history: existsSync(HISTORY_DB),
      bookmarks: existsSync(BOOKMARKS_FILE),
      autoArchive: existsSync(ARCHIVE_FILE),
    };

    if (!running) {
      return ok({ running: false, files, readonly: READONLY, allowJs: ALLOW_JS });
    }

    let window: live.WindowState | { error: string };
    let profiles: live.LiveProfile[] | { error: string };
    try {
      window = await live.getWindowState();
      profiles = await live.listProfiles();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      window = { error: msg };
      profiles = { error: msg };
    }

    const accessibility = await menu.accessibilityAvailable();
    let groups: { groups: string[]; duplicates: string[] } | { error: string };
    if (accessibility) {
      try {
        groups = await menu.listGroups();
      } catch (error) {
        groups = { error: error instanceof Error ? error.message : String(error) };
      }
    } else {
      groups = { error: "Accessibility permission not granted." };
    }

    return ok({
      running: true,
      window,
      profiles,
      accessibility,
      groups,
      files,
      readonly: READONLY,
      allowJs: ALLOW_JS,
    });
  },
);

server.registerTool(
  "dia_list_tabs",
  {
    title: "List live Dia tabs",
    description:
      "Bulk-reads live tabs from Dia with optional filtering by profile, pinned state, " +
      "domain, or title/URL query, and optional History visit stats.",
    inputSchema: {
      profile: profileRef.optional().describe("Profile name or 1-based index"),
      pinned: z.boolean().optional().describe("Filter by pinned state"),
      domain: z.string().optional().describe("Filter by hostname substring"),
      query: z.string().optional().describe("Space-separated terms to match in title or URL"),
      withHistory: z.boolean().optional().describe("Attach visitCount and lastVisit from History DB"),
      limit: z.number().int().positive().max(1000).optional().describe("Default 200"),
    },
  },
  async ({ profile, pinned, domain, query, withHistory, limit }) => {
    const resolved = await resolveProfileIndex(profile);
    let tabs = await live.listTabs(resolved?.index);

    if (pinned !== undefined) tabs = tabs.filter((t) => t.isPinned === pinned);
    if (domain) {
      const d = domain.trim().toLowerCase();
      tabs = tabs.filter((t) => hostOf(t.url).toLowerCase().includes(d));
    }
    if (query) {
      tabs = tabs.filter((t) => matchesTerms(`${t.title} ${t.url}`, query));
    }

    const totalMatched = tabs.length;
    const sliced = tabs.slice(0, limit ?? 200);

    if (withHistory) {
      const stats = urlStats(sliced.map((t) => t.url).filter(Boolean));
      return ok({
        totalMatched,
        returned: sliced.length,
        tabs: sliced.map((t) => {
          const hist = stats.get(t.url);
          return {
            ...t,
            visitCount: hist?.visitCount ?? 0,
            lastVisit: hist ? chromeToDate(hist.lastVisit).toISOString() : undefined,
          };
        }),
      });
    }

    return ok({ totalMatched, returned: sliced.length, tabs: sliced });
  },
);

server.registerTool(
  "dia_search",
  {
    title: "Unified Dia search",
    description:
      "Searches across live tabs, Chromium Bookmarks, StorableAutoArchive, and History in one call.",
    inputSchema: {
      query: z.string().describe("Words to match; all must appear"),
      sources: z
        .array(z.enum(["tabs", "bookmarks", "archive", "history"]))
        .min(1)
        .optional()
        .describe('Defaults to ["tabs", "bookmarks", "archive"]'),
      profile: profileRef.optional().describe("Restrict live tabs search to one profile"),
      limit: z.number().int().positive().max(200).optional().describe("Max hits per source (default 50)"),
    },
  },
  async ({ query, sources, profile, limit }) => {
    const activeSources = new Set(sources ?? ["tabs", "bookmarks", "archive"]);
    const max = limit ?? 50;
    const results: Record<string, unknown> = {};

    if (activeSources.has("tabs")) {
      const resolved = await resolveProfileIndex(profile);
      const tabs = await live.listTabs(resolved?.index);
      const hits = tabs
        .filter((t) => matchesTerms(`${t.title} ${t.url}`, query))
        .slice(0, max);
      results.tabs = { count: hits.length, hits };
    }

    if (activeSources.has("bookmarks")) {
      const hits = searchBookmarks(query, max);
      results.bookmarks = { count: hits.length, hits };
    }

    if (activeSources.has("archive")) {
      const hits = searchArchive(query, max);
      results.archive = { count: hits.length, hits };
    }

    if (activeSources.has("history")) {
      const hits = searchHistory(query, max);
      results.history = { count: hits.length, hits };
    }

    return ok(results);
  },
);

server.registerTool(
  "dia_bookmarks",
  {
    title: "Read Dia bookmarks",
    description: "Reads Chromium Bookmarks JSON as a folder tree or flat list (read-only).",
    inputSchema: {
      folder: z.string().optional().describe("Return only this folder (name or path)"),
      flat: z.boolean().optional().describe("Return a flat bookmark list instead of a nested tree"),
    },
  },
  async ({ folder, flat }) => {
    const tree = loadBookmarks(true);
    let scoped = tree;
    if (folder) {
      const found = findFolder(tree, folder);
      if (!found) throw new Error(`No bookmark folder matching "${folder}".`);
      scoped = [found];
    }
    if (flat) {
      const items = flattenBookmarks(scoped);
      return ok({ count: items.length, bookmarks: items });
    }
    return ok({ roots: scoped });
  },
);

server.registerTool(
  "dia_tidy_report",
  {
    title: "Dia sidebar tidy report",
    description:
      "Finds exact duplicates, tracking-stripped duplicates, stale tabs (via History), " +
      "unpinned domain clusters, auto-named groups, duplicate group names, and optional dead links.",
    inputSchema: {
      profile: profileRef.optional().describe("Restrict tab scan to one profile"),
      staleDays: z.number().int().positive().max(3650).optional().describe("Default 30"),
      checkDeadLinks: z
        .boolean()
        .optional()
        .describe("Issue HEAD requests to detect 4xx/5xx URLs (slower; contacts sites)"),
    },
  },
  async ({ profile, staleDays, checkDeadLinks }) => {
    const resolved = await resolveProfileIndex(profile);
    const tabs = await live.listTabs(resolved?.index);
    let groupInfo = { groups: [] as string[], duplicates: [] as string[] };
    try {
      groupInfo = await menu.listGroups();
    } catch {
      // Accessibility unavailable; proceed with tab-level checks.
    }
    return ok(await tidyReport(tabs, groupInfo, { staleDays, checkDeadLinks }));
  },
);

server.registerTool(
  "dia_digest",
  {
    title: "Dia browsing digest",
    description:
      "Summarizes recent History visits by host and cross-references open tabs across profiles.",
    inputSchema: {
      sinceDays: z.number().int().positive().max(90).optional().describe("Default 1"),
      topHosts: z.number().int().positive().max(100).optional().describe("Default 15"),
    },
  },
  async ({ sinceDays, topHosts }) => {
    const tabs = await live.listTabs();
    return ok(browsingDigest(tabs, sinceDays ?? 1, topHosts ?? 15));
  },
);

server.registerTool(
  "dia_export_markdown",
  {
    title: "Export Dia tabs and bookmarks to markdown",
    description: "Renders open tabs (pinned/unpinned) and optional bookmarks as markdown links.",
    inputSchema: {
      profile: profileRef.optional().describe("Restrict tabs to one profile"),
      includeUnpinned: z.boolean().optional().describe("Default true"),
      includeBookmarks: z.boolean().optional().describe("Default false"),
    },
  },
  async ({ profile, includeUnpinned, includeBookmarks }) => {
    const resolved = await resolveProfileIndex(profile);
    let tabs = await live.listTabs(resolved?.index);
    if (includeUnpinned === false) tabs = tabs.filter((t) => t.isPinned);
    const bookmarks = includeBookmarks ? loadBookmarks() : undefined;
    const title = resolved ? `Dia — ${resolved.name}` : "Dia Sidebar";
    return ok(exportMarkdown({ title, tabs, bookmarks }));
  },
);

// ---------------------------------------------------------------------------
// Organize, act, screen & page
// ---------------------------------------------------------------------------

server.registerTool(
  "dia_open_tabs",
  {
    title: "Open URLs in Dia",
    description:
      `Opens 1..${MAX_MCP_MENU_TABS} URLs in a profile and optionally pins or files them into an existing or new group.`,
    inputSchema: {
      urls: z.array(httpUrl).min(1).max(MAX_MCP_MENU_TABS),
      profile: profileRef.optional().describe("Target profile name or 1-based index (defaults to active)"),
      pin: z.boolean().optional().describe("Pin opened tabs"),
      group: z.string().optional().describe('Existing or nested group ("Parent > Subfolder", max 5 levels)'),
      createGroup: z.boolean().optional().describe("Create a new group using `group` name"),
      focus: z.boolean().optional().describe("Focus the last opened tab"),
    },
  },
  async ({ urls, profile, pin, group, createGroup, focus }) => {
    if (READONLY) throw new Error("DIA_MCP_READONLY=1 — refusing to open tabs.");
    const resolved = await resolveProfileIndex(profile);
    const opened: Array<{ tabId: string; url: string; pinned: boolean; group?: string }> = [];
    const failed: Array<{ url: string; tabId?: string; error: string }> = [];
    const groupState = { created: false };

    for (const url of urls) {
      let tabId: string | undefined;
      try {
        tabId = await live.openUrl(url, { profileIndex: resolved?.index });
        let pinned = false;
        if (pin) {
          await menu.setTabPinned(tabId, true);
          pinned = true;
        }
        let assignedGroup: string | undefined;
        if (group) {
          await assignGroup(tabId, group, Boolean(createGroup), groupState);
          assignedGroup = group;
        }
        opened.push({ tabId, url, pinned, group: assignedGroup });
      } catch (error) {
        failed.push({
          url,
          ...(tabId ? { tabId } : {}),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (focus && opened.length > 0) {
      await live.focusTab(opened[opened.length - 1].tabId).catch(() => undefined);
    }

    audit(`open_tabs ${opened.length}/${urls.length} profile=${resolved?.name ?? "active"}`);
    return ok({ opened, failed });
  },
);

server.registerTool(
  "dia_organize_tabs",
  {
    title: "Batch organize Dia tabs",
    description:
      "Moves tabs across profiles (native AppleScript), assigns/creates groups, pins/unpins, " +
      "or renames a single tab.",
    inputSchema: {
      tabIds: z.array(z.string().min(1)).min(1).max(100),
      toProfile: profileRef.optional().describe("Destination profile name or 1-based index"),
      toGroup: z.string().optional().describe('Existing group or subfolder ("Parent > Subfolder", max 5 levels, Tabs > Move to Group)'),
      newGroup: z.string().optional().describe('Create a new group or subfolder ("Parent > Subfolder", max 5 levels)'),
      pin: z.boolean().optional().describe("Pin (true) or unpin (false)"),
      rename: z.string().optional().describe("Rename tab (requires tabIds length === 1)"),
    },
  },
  async ({ tabIds, toProfile, toGroup, newGroup, pin, rename }) => {
    if (READONLY) throw new Error("DIA_MCP_READONLY=1 — refusing to organize tabs.");
    if (toGroup && newGroup) {
      throw new Error("`toGroup` and `newGroup` are mutually exclusive.");
    }
    if (rename !== undefined && tabIds.length !== 1) {
      throw new Error("`rename` can only be used when `tabIds` has exactly 1 tab.");
    }
    if (
      toProfile === undefined &&
      toGroup === undefined &&
      newGroup === undefined &&
      pin === undefined &&
      rename === undefined
    ) {
      throw new Error("Specify at least one action: toProfile, toGroup, newGroup, pin, or rename.");
    }
    if ((pin !== undefined || toGroup !== undefined || newGroup !== undefined) && tabIds.length > MAX_MCP_MENU_TABS) {
      throw new Error(
        `Refusing to run UI-menu pin/group on ${tabIds.length} tabs at once (max ${MAX_MCP_MENU_TABS}) to prevent Dia renderer/swap overload. Batch in groups of ${MAX_MCP_MENU_TABS} or fewer.`,
      );
    }

    const destProfile = await resolveProfileIndex(toProfile);
    const results: Array<{ tabId: string; actions: string[] }> = [];
    const failed: Array<{ tabId: string; completedActions: string[]; error: string }> = [];
    const groupState = { created: false };

    for (const tabId of tabIds) {
      const actions: string[] = [];
      try {
        if (destProfile) {
          await live.moveTabToProfile(tabId, destProfile.index);
          actions.push(`moved to profile "${destProfile.name}"`);
        }
        if (pin !== undefined) {
          const changed = await menu.setTabPinned(tabId, pin);
          actions.push(changed ? (pin ? "pinned" : "unpinned") : `already ${pin ? "pinned" : "unpinned"}`);
        }
        if (newGroup || toGroup) {
          actions.push(await assignGroup(tabId, (newGroup ?? toGroup)!, Boolean(newGroup), groupState));
        }
        if (rename !== undefined) {
          await menu.renameTab(tabId, rename);
          actions.push(`renamed to "${rename}"`);
        }
        results.push({ tabId, actions });
      } catch (error) {
        failed.push({
          tabId,
          completedActions: actions,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    audit(`organize_tabs ${results.length}/${tabIds.length} succeeded`);
    return ok({ updated: results.length, results, failed });
  },
);

server.registerTool(
  "dia_close_tabs",
  {
    title: "Close explicit Dia tabs",
    description:
      "Closes tabs by explicit id list (1..200). Automatically takes a safety snapshot when closing " +
      "more than 5 tabs (override with snapshotFirst).",
    inputSchema: {
      tabIds: z.array(z.string().min(1)).min(1).max(200),
      snapshotFirst: z.boolean().optional().describe("Default true when tabIds.length > 5"),
    },
  },
  async ({ tabIds, snapshotFirst }) => {
    if (READONLY) throw new Error("DIA_MCP_READONLY=1 — refusing to close tabs.");

    let snapshotName: string | undefined;
    if (snapshotFirst ?? tabIds.length > 5) {
      snapshotName = (await takeSnapshot("before-close")).name;
    }

    const res = await live.closeTabs(tabIds);
    const failed: Array<{ id: string; error: string }> = [
      ...res.pinned.map((id) => ({ id, error: `Tab ${id} is pinned — unpin before closing.` })),
      ...res.missing.map((id) => ({ id, error: `Tab ${id} not found in front window.` })),
    ];

    audit(`close_tabs closed=${res.closed.length} failed=${failed.length} snapshot=${snapshotName ?? "none"}`);
    return ok({ closed: res.closed.length, snapshot: snapshotName, failed });
  },
);

server.registerTool(
  "dia_focus",
  {
    title: "Focus profile, tab, or layout",
    description: "Focuses a Dia profile or tab, and/or switches window tab layout (sidebar vs tabStrip).",
    inputSchema: {
      profile: profileRef.optional().describe("Profile name or 1-based index to focus"),
      tabId: z.string().min(1).optional().describe("Tab id to focus"),
      layout: z.enum(["sidebar", "tabStrip"]).optional().describe("Window tab layout"),
    },
  },
  async ({ profile, tabId, layout }) => {
    if (profile === undefined && tabId === undefined && layout === undefined) {
      throw new Error("Provide at least one of: profile, tabId, or layout.");
    }
    const resolved = await resolveProfileIndex(profile);
    if (resolved) await live.focusProfile(resolved.index);
    if (tabId) await live.focusTab(tabId);
    if (layout) await live.setTabLayout(layout);

    return ok({
      focusedProfile: resolved?.name,
      focusedTabId: tabId,
      layout,
    });
  },
);

server.registerTool(
  "dia_screenshot",
  {
    title: "Capture Dia window screenshot",
    description:
      "Captures the visible Dia browser window via macOS screencapture so agents can inspect what " +
      "is on screen. Optionally focuses a profile or tab first.",
    inputSchema: {
      profile: profileRef.optional().describe("Profile name or 1-based index to focus first"),
      tabId: z.string().min(1).optional().describe("Tab id to focus first"),
      format: z.enum(["jpeg", "png"]).optional().describe('Image format (default "jpeg")'),
      maxWidth: z.number().int().min(320).max(3840).optional().describe("Max pixel width (default 1600)"),
    },
  },
  async ({ profile, tabId, format, maxWidth }) => {
    const resolved = await resolveProfileIndex(profile);
    if (resolved) await live.focusProfile(resolved.index);
    if (tabId) await live.focusTab(tabId);
    if (resolved || tabId) await delay(300);

    const shot = await captureDiaWindow({ format, maxWidth });
    let windowState: live.WindowState | undefined;
    try {
      windowState = await live.getWindowState();
    } catch {
      // Window metadata is best-effort alongside the image.
    }

    return {
      content: [
        { type: "image" as const, data: shot.base64, mimeType: shot.mimeType },
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              windowId: shot.windowId,
              mimeType: shot.mimeType,
              bytes: shot.bytes,
              ...(windowState ? { window: windowState } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  },
);

server.registerTool(
  "dia_read_page",
  {
    title: "Read live Dia page text",
    description:
      "Extracts title, URL, selected text, headings, and body text from a live Dia tab (defaults to active tab). " +
      "Requires Dia to allow JavaScript from Apple Events; otherwise falls back with a hint to use dia_screenshot.",
    inputSchema: {
      tabId: z.string().min(1).optional().describe("Tab id (defaults to active tab)"),
      maxChars: z.number().int().min(500).max(100000).optional().describe("Default 12000"),
    },
  },
  async ({ tabId, maxChars }) => {
    const targetTabId = tabId ?? (await live.getWindowState()).activeTabId;
    if (!targetTabId) throw new Error("No active tab found in front Dia window.");
    return ok(await readPageContent(targetTabId, maxChars ?? 12000));
  },
);

if (ALLOW_JS) {
  server.registerTool(
    "dia_execute_js",
    {
      title: "Execute JavaScript in a Dia tab",
      description:
        "Runs JavaScript inside a live Dia tab and returns its string output. " +
        "Only registered when DIA_MCP_ALLOW_JS=1.",
      inputSchema: {
        tabId: z.string().min(1),
        javascript: z.string().min(1),
      },
    },
    async ({ tabId, javascript }) => {
      if (READONLY) throw new Error("DIA_MCP_READONLY=1 — refusing to execute JavaScript.");
      const result = await live.executeJs(tabId, javascript);
      audit(`execute_js tab=${tabId} chars=${javascript.length}`);
      return ok(result);
    },
  );
}

// ---------------------------------------------------------------------------
// Snapshots (3)
// ---------------------------------------------------------------------------

server.registerTool(
  "dia_snapshot",
  {
    title: "Snapshot live Dia state",
    description:
      "Saves live profiles, tabs, pinned state, group names, and a copy of Bookmarks to ~/.dia-sidebar-mcp/snapshots/.",
    inputSchema: {
      name: z.string().optional().describe("Optional label appended to timestamp"),
    },
  },
  async ({ name }) => {
    const snap = await takeSnapshot(name);
    return ok({
      name: snap.name,
      takenAt: snap.takenAt,
      profiles: snap.profiles.length,
      tabs: snap.tabs.length,
      groups: snap.groups.length,
      bookmarksBackup: snap.bookmarksBackup,
      note: snap.note,
    });
  },
);

server.registerTool(
  "dia_snapshot_diff",
  {
    title: "List or diff Dia snapshots",
    description:
      "Without `name`, lists saved snapshots newest first. With `name`, diffs that snapshot against live Dia.",
    inputSchema: {
      name: z.string().optional().describe("Snapshot name to diff; omit to list snapshots"),
    },
  },
  async ({ name }) => {
    if (!name) {
      const snapshots = listSnapshots();
      return ok({ count: snapshots.length, snapshots });
    }
    return ok(await diffSnapshot(name));
  },
);

server.registerTool(
  "dia_restore_snapshot",
  {
    title: "Restore missing tabs from a snapshot",
    description:
      "Reopens tabs from a snapshot that are no longer open in Dia, into their original profile, " +
      "and re-pins them. Defaults to dryRun=true.",
    inputSchema: {
      name: z.string().min(1),
      dryRun: z.boolean().optional().describe("Preview without opening tabs (default true)"),
      repin: z.boolean().optional().describe("Re-pin tabs that were pinned (default true)"),
    },
  },
  async ({ name, dryRun, repin }) => {
    const isDryRun = dryRun ?? true;
    if (!isDryRun && READONLY) {
      throw new Error("DIA_MCP_READONLY=1 — refusing to restore tabs.");
    }
    return ok(await restoreSnapshot(name, { dryRun: isDryRun, repin: repin ?? true }));
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
