import assert from "node:assert/strict";
import test from "node:test";
import { buildDigest } from "../dist/digest.js";
import { exportMarkdown } from "../dist/export.js";
import { cleanSnapshotName, computeSnapshotDiff, filterRestorableTabs } from "../dist/snapshot.js";
import { buildTidyReport, isPrivateOrLocalUrl, normalizeUrl } from "../dist/tidy.js";

test("normalizeUrl strips tracking params, sorts query params, and lowercases host", () => {
  const cleaned = normalizeUrl(
    "https://Example.COM/path?utm_source=x&b=2&fbclid=123&a=1#",
  );
  assert.equal(cleaned, "https://example.com/path?a=1&b=2");
});

test("buildTidyReport detects duplicates, normalized duplicates, stale tabs, clusters, and group issues", () => {
  const oldChromeUs = (Date.now() - 45 * 86_400_000) * 1000 + 11644473600_000_000;
  const freshChromeUs = (Date.now() - 2 * 86_400_000) * 1000 + 11644473600_000_000;

  const tabs = [
    {
      id: "t1",
      title: "Docs",
      url: "https://docs.example.com/a",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
    {
      id: "t2",
      title: "Docs pinned",
      url: "https://docs.example.com/a",
      isPinned: true,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
    {
      id: "t3",
      title: "Docs UTM",
      url: "https://docs.example.com/a?utm_medium=email",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
    {
      id: "t4",
      title: "Docs 4",
      url: "https://docs.example.com/b",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
    {
      id: "t5",
      title: "Docs 5",
      url: "https://docs.example.com/c",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
    {
      id: "t6",
      title: "Docs 6",
      url: "https://docs.example.com/d",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
  ];

  const stats = new Map([
    ["https://docs.example.com/a", { visitCount: 5, lastVisit: freshChromeUs }],
    ["https://docs.example.com/b", { visitCount: 1, lastVisit: oldChromeUs }],
  ]);

  const report = buildTidyReport(
    tabs,
    { groups: ["Group 60", "Work"], duplicates: ["Group 60"] },
    stats,
    { staleDays: 30, deadUrls: new Set(["https://docs.example.com/c"]) },
  );

  const dup = report.findings.find((f) => f.kind === "duplicate");
  assert.ok(dup);
  // Pinned t2 is kept first, unpinned t1 is marked in closeIds.
  assert.deepEqual(dup.closeIds, ["t1"]);

  const normDup = report.findings.find((f) => f.kind === "normalizedDuplicate");
  assert.ok(normDup);
  // Exact duplicate t1 is already in duplicate.closeIds, so only t3 remains in normalizedDuplicate.closeIds.
  assert.deepEqual(normDup.closeIds, ["t3"]);

  assert.ok(report.findings.some((f) => f.kind === "stale" && f.ids.includes("t4")));
  assert.ok(report.findings.some((f) => f.kind === "domainCluster" && f.title === "docs.example.com"));
  assert.ok(report.findings.some((f) => f.kind === "autoNamedGroup" && f.title === "Group 60"));
  assert.ok(report.findings.some((f) => f.kind === "duplicateGroupName" && f.title === "Group 60"));
  assert.ok(report.findings.some((f) => f.kind === "deadLink" && f.ids.includes("t5")));
});

test("buildTidyReport skips staleness findings when History DB is unavailable", () => {
  const tabs = [
    {
      id: "t1",
      title: "Page",
      url: "https://example.com",
      isPinned: false,
      isFocused: false,
      loading: false,
      profileIndex: 1,
      profileName: "Personal",
    },
  ];
  const report = buildTidyReport(tabs, { groups: [], duplicates: [] }, new Map(), {
    historyAvailable: false,
  });
  assert.equal(report.findings.filter((f) => f.kind === "stale").length, 0);
  assert.match(report.note, /History DB unavailable/);
});

test("computeSnapshotDiff detects missing, new, moved, pinChanged, and cross-profile copies", () => {
  const snapshot = {
    name: "snap-1",
    takenAt: "2026-12-14T00:00:00Z",
    profiles: [{ index: 1, name: "Personal" }, { index: 2, name: "Work" }],
    groups: [],
    tabs: [
      { id: "1", url: "https://gone.test", title: "Gone", profileIndex: 1, profileName: "Personal", isPinned: false },
      { id: "2", url: "https://moved.test", title: "Moved", profileIndex: 1, profileName: "Personal", isPinned: false },
      { id: "3", url: "https://pinned.test", title: "Pinned", profileIndex: 1, profileName: "Personal", isPinned: false },
      { id: "4", url: "https://shared.test", title: "Shared P", profileIndex: 1, profileName: "Personal", isPinned: false },
      { id: "5", url: "https://shared.test", title: "Shared W", profileIndex: 2, profileName: "Work", isPinned: false },
    ],
  };

  const current = [
    { id: "2", url: "https://moved.test", title: "Moved", profileIndex: 2, profileName: "Work", isPinned: false, isFocused: false, loading: false },
    { id: "3", url: "https://pinned.test", title: "Pinned", profileIndex: 1, profileName: "Personal", isPinned: true, isFocused: false, loading: false },
    { id: "4", url: "https://shared.test", title: "Shared P", profileIndex: 1, profileName: "Personal", isPinned: false, isFocused: false, loading: false },
    { id: "6", url: "https://new.test", title: "New", profileIndex: 1, profileName: "Personal", isPinned: false, isFocused: false, loading: false },
  ];

  const diff = computeSnapshotDiff(snapshot, current);
  assert.deepEqual(diff.missingTabs.map((t) => `${t.profileName}:${t.url}`), [
    "Personal:https://gone.test",
    "Personal:https://moved.test",
    "Work:https://shared.test",
  ]);
  assert.deepEqual(diff.newTabs.map((t) => `${t.profileName}:${t.url}`), [
    "Work:https://moved.test",
    "Personal:https://new.test",
  ]);
  assert.deepEqual(diff.movedProfile, [{ url: "https://moved.test", from: "Personal", to: "Work" }]);
  assert.deepEqual(diff.pinChanged, [{ url: "https://pinned.test", wasPinned: false, isPinned: true }]);
});

test("buildDigest aggregates visits by host and emits pin/cross-profile suggestions", () => {
  const tabs = [
    { id: "1", title: "GitHub", url: "https://github.com/a", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" },
    { id: "2", title: "GitHub", url: "https://github.com/b", isPinned: false, isFocused: false, loading: false, profileIndex: 2, profileName: "Work" },
  ];
  const rows = [
    { url: "https://github.com/a", title: "Repo A", visitCount: 3, lastVisit: "2026-12-14T10:00:00Z" },
    ...Array.from({ length: 5 }, (_, i) => ({
      url: `https://docs.python.org/${i}`,
      title: `Py ${i}`,
      visitCount: 2,
      lastVisit: "2026-12-14T11:00:00Z",
    })),
  ];

  const digest = buildDigest(tabs, rows, 1, 10);
  assert.equal(digest.totalPages, 6);
  assert.equal(digest.totalVisits, 13);
  assert.equal(digest.groups[0].host, "docs.python.org");
  assert.ok(digest.suggestions.some((s) => s.includes("docs.python.org: 5 pages read")));
  assert.ok(digest.suggestions.some((s) => s.includes("github.com is open across 2 profiles")));
});

test("exportMarkdown renders pinned, unpinned, and bookmarks sections", () => {
  const md = exportMarkdown({
    title: "Dia — Work",
    tabs: [
      { id: "1", title: "Repo [Main]", url: "https://github.com/a/b", isPinned: true, isFocused: false, loading: false, profileIndex: 1, profileName: "Work" },
      { id: "2", title: "Search", url: "https://example.com", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Work" },
    ],
    bookmarks: [
      { id: "f1", name: "Folder", kind: "folder", path: "Folder", children: [{ id: "b1", name: "Link", kind: "url", url: "https://link.test", path: "Folder/Link" }] },
    ],
  });

  assert.match(md, /## Pinned/);
  assert.match(md, /Repo \\\[Main\\\]/);
  assert.match(md, /## Bookmarks/);
  assert.match(md, /_Exported \d{4}-\d{2}-\d{2} from Dia\._/);
});

test("buildTidyReport never puts pinned tabs in closeIds on duplicate, normalizedDuplicate, or deadLink", () => {
  const tabs = [
    { id: "p1", title: "Pin 1", url: "https://app.test", isPinned: true, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" },
    { id: "p2", title: "Pin 2", url: "https://app.test", isPinned: true, isFocused: false, loading: false, profileIndex: 2, profileName: "Work" },
    { id: "p3", title: "Pin UTM", url: "https://app.test?utm_source=x", isPinned: true, isFocused: false, loading: false, profileIndex: 2, profileName: "Work" },
  ];
  const report = buildTidyReport(tabs, { groups: [], duplicates: [] }, new Map(), {
    historyAvailable: false,
    deadUrls: new Set(["https://app.test"]),
  });
  for (const finding of report.findings) {
    assert.equal(finding.closeIds, undefined, `${finding.kind} must not suggest closing pinned tabs`);
  }
});

test("cleanSnapshotName and filterRestorableTabs validate snapshot names and URL schemes", () => {
  assert.equal(cleanSnapshotName("2026-12-15-snap.json"), "2026-12-15-snap");
  assert.throws(() => cleanSnapshotName(".."), /Invalid snapshot name/);
  assert.throws(() => cleanSnapshotName(".hidden"), /Invalid snapshot name/);
  assert.throws(() => cleanSnapshotName("   "), /Invalid snapshot name/);

  const { restorable, skipped } = filterRestorableTabs([
    { id: "1", url: "https://example.com", title: "OK", profileIndex: 1, profileName: "Personal", isPinned: false },
    { id: "2", url: "chrome://settings", title: "Internal", profileIndex: 1, profileName: "Personal", isPinned: false },
    { id: "3", url: "file:///etc/passwd", title: "Local", profileIndex: 1, profileName: "Personal", isPinned: false },
    { id: "4", url: "javascript:alert(1)", title: "JS", profileIndex: 1, profileName: "Personal", isPinned: false },
  ]);
  assert.deepEqual(restorable.map((t) => t.id), ["1"]);
  assert.deepEqual(
    skipped.map((s) => s.url),
    ["chrome://settings", "file:///etc/passwd", "javascript:alert(1)"],
  );
});

test("isPrivateOrLocalUrl blocks local/private hosts and buildTidyReport avoids false stale closes", () => {
  for (const priv of [
    "http://localhost:3000",
    "http://127.0.0.1:8080/api",
    "http://192.168.1.10/admin",
    "http://10.0.0.5",
    "http://169.254.169.254/latest/meta-data/",
    "http://nas.local/files",
  ]) {
    assert.equal(isPrivateOrLocalUrl(priv), true, priv);
  }
  assert.equal(isPrivateOrLocalUrl("https://example.com/docs"), false);

  const freshChromeUs = (Date.now() - 1 * 86_400_000) * 1000 + 11644473600_000_000;
  const stats = new Map([["https://docs.example.com/guide", { visitCount: 3, lastVisit: freshChromeUs }]]);
  const tabs = [
    { id: "sys", title: "Settings", url: "dia://settings", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" },
    { id: "hash", title: "Guide Section", url: "https://docs.example.com/guide#install", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" },
    { id: "fresh", title: "Brand New", url: "https://brandnew.example.org/", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" },
  ];

  const report = buildTidyReport(tabs, { groups: [], duplicates: [] }, stats, { historyAvailable: true });
  assert.equal(report.findings.some((f) => f.ids.includes("sys")), false);
  assert.equal(report.findings.some((f) => f.ids.includes("hash")), false);
  const freshStale = report.findings.find((f) => f.kind === "stale" && f.ids.includes("fresh"));
  assert.ok(freshStale);
  assert.equal(freshStale.closeIds, undefined);

  const nestedAuto = buildTidyReport(tabs, { groups: ["Work > Group 64"], duplicates: [] }, stats, {
    historyAvailable: true,
  });
  assert.ok(nestedAuto.findings.some((f) => f.kind === "autoNamedGroup" && f.title === "Work > Group 64"));
});
