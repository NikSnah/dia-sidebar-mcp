import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { cfToDate, parseArchiveJson } from "../dist/archive.js";
import { flattenBookmarks, parseBookmarksJson } from "../dist/bookmarks.js";
import { searchHistoryInDb, urlStatsFromDb } from "../dist/history.js";
import { parseBulkTabs, parseProfiles, resolveProfile, RS, US } from "../dist/live.js";
import {
  assertTypeable,
  formatGroupPath,
  MAX_GROUP_DEPTH,
  parseGroupPath,
  planGroupCreation,
  splitGroupsBySeparator,
  summarizeGroups,
} from "../dist/menu.js";
import { matchesTerms } from "../dist/paths.js";
import { buildExtractJs, pickDiaWindow } from "../dist/screen.js";
import { reconstructSidebarTree } from "../dist/sidebar-tree.js";

test("parseBulkTabs parses multiple tabs and boolean flags", () => {
  const raw = [
    ["id-1", "id-2"].join(US),
    ["Docs", "Home"].join(US),
    ["https://docs.example.com", "https://example.com"].join(US),
    ["true", "false"].join(US),
    ["false", "true"].join(US),
    ["false", "false"].join(US),
  ].join(RS);

  const tabs = parseBulkTabs(raw, 2, "Work");
  assert.equal(tabs.length, 2);
  assert.deepEqual(tabs[0], {
    id: "id-1",
    title: "Docs",
    url: "https://docs.example.com",
    isPinned: true,
    isFocused: false,
    loading: false,
    profileIndex: 2,
    profileName: "Work",
  });
  assert.equal(tabs[1].isFocused, true);
  assert.equal(tabs[1].isPinned, false);
});

test("parseBulkTabs handles empty input", () => {
  assert.deepEqual(parseBulkTabs("", 1, "Personal"), []);
});

test("parseProfiles parses profile rows and active flag", () => {
  assert.deepEqual(parseProfiles(""), []);
  const raw = [
    ["1", "Personal", "12", "true"].join(US),
    ["2", "Work", "4", "false"].join(US),
  ].join(RS);
  assert.deepEqual(parseProfiles(raw), [
    { index: 1, name: "Personal", tabCount: 12, isActive: true },
    { index: 2, name: "Work", tabCount: 4, isActive: false },
  ]);
});

test("resolveProfile resolves index, numeric string, and unique name, and rejects ambiguity", () => {
  const profiles = [
    { index: 1, name: "Personal", tabCount: 10, isActive: true },
    { index: 2, name: "Work", tabCount: 5, isActive: false },
    { index: 3, name: "Work", tabCount: 2, isActive: false },
  ];

  assert.equal(resolveProfile(profiles, 1).name, "Personal");
  assert.equal(resolveProfile(profiles, "2").index, 2);
  assert.equal(resolveProfile(profiles, "personal").index, 1);
  assert.throws(() => resolveProfile(profiles, "Work"), /matches 2 profiles/i);
  assert.throws(() => resolveProfile(profiles, "Missing"), /No profile matching/i);
});

test("parseBookmarksJson and flattenBookmarks parse Chromium tree and validate version", () => {
  const tree = parseBookmarksJson({
    version: 1,
    roots: {
      bookmark_bar: {
        id: "1",
        name: "Bookmarks Bar",
        type: "folder",
        children: [
          {
            id: "2",
            name: "Dev",
            type: "folder",
            children: [
              {
                id: "3",
                name: "MDN",
                type: "url",
                url: "https://developer.mozilla.org",
                date_added: "13350000000000000",
              },
            ],
          },
        ],
      },
    },
  });

  const flat = flattenBookmarks(tree);
  assert.equal(flat.length, 1);
  assert.equal(flat[0].name, "MDN");
  assert.equal(flat[0].folderPath, "Bookmarks Bar/Dev");
  assert.ok(flat[0].dateAdded?.startsWith("2024-"));

  assert.throws(() => parseBookmarksJson({ version: 99, roots: {} }), /Unsupported Dia Bookmarks/);
});

test("parseArchiveJson converts CF epoch dates, sorts newest first, and refuses unknown version", () => {
  assert.equal(cfToDate(0).toISOString(), "2001-01-01T00:00:00.000Z");

  const items = parseArchiveJson({
    version: 2,
    containers: [
      {
        id: { profile: { _0: "prof-1" } },
        archivedTabs: [
          { id: "a", url: "https://old.test", title: "Old", archiveDate: 100 },
          { id: "b", url: "https://new.test", title: "New", archiveDate: 200 },
        ],
      },
    ],
  });

  assert.equal(items.length, 2);
  assert.equal(items[0].id, "b");
  assert.equal(items[0].profileId, "prof-1");
  assert.throws(() => parseArchiveJson({ version: 3, containers: [] }), /Unsupported Dia StorableAutoArchive/);
});

test("summarizeGroups and assertTypeable enforce group safety rules", () => {
  const items = [
    { index: 1, name: "Work" },
    { index: 2, name: "Group 60" },
    { index: 4, name: "Group 60" },
    { index: 5, name: "Café" },
  ];

  const summary = summarizeGroups(items);
  assert.deepEqual(summary.groups, ["Work", "Group 60", "Café"]);
  assert.deepEqual(summary.duplicates, ["Group 60"]);

  assertTypeable("Valid Group 1", "Group name");
  assert.throws(() => assertTypeable("Café", "Group name"), /printable ASCII/);
  assert.throws(() => assertTypeable("   ", "Group name"), /blank/);
  assert.throws(() => assertTypeable("a\nb", "Group name"), /line breaks/);

  const splitWithSep = splitGroupsBySeparator(["Pinned A", "Pinned B", "missing value", "Work", "School"]);
  assert.deepEqual(splitWithSep.pinnedGroups, [
    { index: 1, name: "Pinned A" },
    { index: 2, name: "Pinned B" },
  ]);
  assert.deepEqual(splitWithSep.unpinnedGroups, [
    { index: 4, name: "Work" },
    { index: 5, name: "School" },
  ]);
  assert.equal(splitWithSep.all.length, 4);

  const splitNoSep = splitGroupsBySeparator(["Work", "School"]);
  assert.deepEqual(splitNoSep.pinnedGroups, []);
  assert.deepEqual(splitNoSep.unpinnedGroups, [
    { index: 1, name: "Work" },
    { index: 2, name: "School" },
  ]);

  assert.equal(MAX_GROUP_DEPTH, 5);
  assert.deepEqual(parseGroupPath("UI/UX"), ["UI/UX"]);
  assert.deepEqual(parseGroupPath("Work > Azure"), ["Work", "Azure"]);
  assert.equal(formatGroupPath(parseGroupPath("Work>Azure>MCP")), "Work > Azure > MCP");
  assert.deepEqual(parseGroupPath("A > B > C > D > E"), ["A", "B", "C", "D", "E"]);
  assert.throws(() => parseGroupPath("Work > "), /empty segment/);
  assert.throws(() => parseGroupPath("> Sub"), /empty segment/);
  assert.throws(() => parseGroupPath("A > B > C > D > E > F"), /max depth/);

  const nestedSplit = splitGroupsBySeparator([
    "Pinned",
    "Pinned > Sub",
    "missing value",
    "Next.js",
    "Next.js > AI",
  ]);
  assert.deepEqual(nestedSplit.pinnedGroups, [
    { index: 1, name: "Pinned" },
    { index: 2, name: "Pinned > Sub" },
  ]);
  assert.deepEqual(nestedSplit.unpinnedGroups, [
    { index: 4, name: "Next.js" },
    { index: 5, name: "Next.js > AI" },
  ]);

  assert.deepEqual(planGroupCreation(["Fresh"], [{ index: 1, name: "Work" }]), {
    deepestIdx: 0,
    ancestorPath: null,
  });
  assert.deepEqual(planGroupCreation(["Work", "NewSub"], [{ index: 1, name: "Work" }]), {
    deepestIdx: 1,
    ancestorPath: "Work",
  });
  assert.deepEqual(
    planGroupCreation(["Work", "Azure", "MCP"], [
      { index: 1, name: "Work" },
      { index: 2, name: "Work > Azure" },
    ]),
    { deepestIdx: 2, ancestorPath: "Work > Azure" },
  );
  assert.throws(
    () => planGroupCreation(["Work", "Azure"], [{ index: 1, name: "Work > Azure" }]),
    /already exists/,
  );
  assert.throws(
    () =>
      planGroupCreation(["Work", "Sub"], [
        { index: 1, name: "Work" },
        { index: 2, name: "Work" },
      ]),
    /appears 2 times/,
  );
});

test("searchHistoryInDb searches full table in SQLite, escapes LIKE wildcards, and orders newest first", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE urls (
      id INTEGER PRIMARY KEY,
      url TEXT,
      title TEXT,
      visit_count INTEGER,
      last_visit_time INTEGER
    );
  `);
  const baseUs = 13350000000000000;
  const stmt = db.prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)");
  stmt.run("https://docs.example.com/100%_real", "100% Real Docs", 4, baseUs + 1000);
  stmt.run("https://docs.example.com/1000_fake", "1000 Fake Docs", 2, baseUs + 2000);
  stmt.run("https://other.test/page", "Unrelated", 1, baseUs + 3000);

  const hits = searchHistoryInDb(db, "100% docs", 10);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].url, "https://docs.example.com/100%_real");
  assert.equal(hits[0].visitCount, 4);
  db.close();
});

test("pickDiaWindow ignores tiny titlebar strips, prefers onScreen, and falls back to largest", () => {
  assert.equal(pickDiaWindow([]), null);
  assert.equal(pickDiaWindow([{ id: 1, width: 3840, height: 30, onScreen: true }]), null);
  assert.equal(
    pickDiaWindow([
      { id: 10, width: 3840, height: 30, onScreen: true },
      { id: 20, width: 1400, height: 900, onScreen: false },
      { id: 30, width: 1200, height: 800, onScreen: true },
    ]),
    30,
  );
  assert.equal(
    pickDiaWindow([
      { id: 20, width: 1400, height: 900, onScreen: false },
      { id: 21, width: 800, height: 600, onScreen: false },
    ]),
    20,
  );
});

test("buildExtractJs clamps bounds, handles NaN, and produces valid JS", () => {
  assert.match(buildExtractJs(Number.NaN), /const limit = 12000;/);
  assert.match(buildExtractJs(10), /const limit = 500;/);
  assert.match(buildExtractJs(500000), /const limit = 100000;/);
  assert.doesNotThrow(() => new Function(buildExtractJs(1000)));
});

test("urlStatsFromDb scopes queries to requested URLs and matchesTerms filters multi-word queries", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE urls (
      id INTEGER PRIMARY KEY,
      url TEXT,
      visit_count INTEGER,
      last_visit_time INTEGER
    );
  `);
  const baseUs = 13350000000000000;
  const stmt = db.prepare("INSERT INTO urls (url, visit_count, last_visit_time) VALUES (?, ?, ?)");
  stmt.run("https://a.test/1", 5, baseUs);
  stmt.run("https://b.test/2", 9, baseUs + 10);

  const scoped = urlStatsFromDb(db, ["https://a.test/1", "https://missing.test"]);
  assert.equal(scoped.size, 1);
  assert.equal(scoped.get("https://a.test/1")?.visitCount, 5);
  assert.equal(urlStatsFromDb(db, []).size, 0);
  db.close();

  assert.equal(matchesTerms("Dia Sidebar Extension", "dia ext"), true);
  assert.equal(matchesTerms("Dia Sidebar Extension", "dia firefox"), false);
  assert.equal(matchesTerms("anything", "   "), true);
});

test("reconstructSidebarTree maps expanded folders, nested subfolders, collapsed gaps, and loose root tabs", () => {
  const sdefTabs = [
    { id: "fav-1", title: "YouTube", url: "https://youtube.com", isPinned: true },
    { id: "t-loose-top", title: "Google Calendar", url: "https://calendar.google.com", isPinned: false },
    { id: "t-collapsed", title: "Azure MCP npm", url: "https://npmjs.com/package/@azure/mcp", isPinned: false },
    { id: "t-ai-1", title: "Promptfoo", url: "https://promptfoo.dev", isPinned: false },
    { id: "t-ai-sub", title: "Anthropic Context Eng", url: "https://anthropic.com/engineering/context", isPinned: false },
  ];

  const unpinnedGroups = [
    "MCP & Cloud",
    "AI Tools",
    "AI Tools > Agents",
  ];

  const axSnapshot = {
    ok: true,
    fullSweep: true,
    folderBoxes: [
      { relX: -1, relY: 100, w: 256, h: 43, depth: 0 }, // MCP & Cloud (collapsed)
      { relX: -1, relY: 150, w: 256, h: 200, depth: 0 }, // AI Tools (expanded: 150..350)
      { relX: 15, relY: 250, w: 237, h: 84, depth: 1 }, // AI Tools > Agents (expanded: 250..334)
    ],
    tabs: [
      { relX: -1, relY: 40, w: 256, h: 43, depth: 0, title: "Google Calendar" },
      { relX: 15, relY: 190, w: 237, h: 43, depth: 1, title: "Promptfoo" },
      { relX: 31, relY: 290, w: 218, h: 43, depth: 2, title: "Anthropic Context Eng" },
    ],
  };

  const tree = reconstructSidebarTree({
    axSnapshot,
    pinnedGroups: [],
    unpinnedGroups,
    tabs: sdefTabs,
  });

  assert.ok(tree);
  assert.deepEqual(tree.annotationsByDiaId.get("t-loose-top"), { isLoose: true });
  assert.deepEqual(tree.annotationsByDiaId.get("t-collapsed"), { groupPath: "MCP & Cloud", isLoose: false });
  assert.deepEqual(tree.annotationsByDiaId.get("t-ai-1"), { groupPath: "AI Tools", isLoose: false });
  assert.deepEqual(tree.annotationsByDiaId.get("t-ai-sub"), { groupPath: "AI Tools > Agents", isLoose: false });
  assert.match(tree.treeSkeleton, /MCP & Cloud\//);
  assert.match(tree.treeSkeleton, /Agents\//);
  assert.match(tree.treeSkeleton, /\[Loose Unfiled Root Tabs\] \(1 tabs/);
});
