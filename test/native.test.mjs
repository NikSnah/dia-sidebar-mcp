import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  decodeNativeFrames,
  encodeNativeMessage,
  handleNativeRequest,
  maskKeyHint,
  MAX_NATIVE_MENU_TABS,
} from "../dist/native-host.js";

test("encodeNativeMessage and decodeNativeFrames handle single, batched, split, and oversized frames", () => {
  const f1 = encodeNativeMessage({ action: "ping" });
  const f2 = encodeNativeMessage({ ok: true, n: 42 });

  const combined = Buffer.concat([f1, f2]);
  const firstHalf = combined.subarray(0, f1.length + 3);
  const secondHalf = combined.subarray(f1.length + 3);

  const d1 = decodeNativeFrames(firstHalf);
  assert.deepEqual(d1.messages, [{ action: "ping" }]);
  assert.equal(d1.rest.length, 3);

  const d2 = decodeNativeFrames(Buffer.concat([d1.rest, secondHalf]));
  assert.deepEqual(d2.messages, [{ ok: true, n: 42 }]);
  assert.equal(d2.rest.length, 0);

  const badHeader = Buffer.alloc(4);
  badHeader.writeUInt32LE(2 * 1024 * 1024, 0);
  assert.throws(() => decodeNativeFrames(badHeader), /Invalid native message length/);
});

test("handleNativeRequest drives Keychain mock, unified search, snapshots, and READONLY guard", async () => {
  let savedKey = null;
  const mockDeps = {
    readonly: false,
    keychainAvailable: true,
    async keychainGet() {
      return savedKey;
    },
    async keychainSet(k) {
      savedKey = k;
    },
    async keychainDelete() {
      savedKey = null;
    },
    searchBookmarks(q) {
      return [{ id: "1", name: `BM ${q}`, url: "https://bm.test", folderPath: "Bar" }];
    },
    searchArchive() {
      return [];
    },
    searchHistory() {
      return [];
    },
    async listTabs() {
      return [{ id: "t1", title: "Dia Docs", url: "https://dia.test", isPinned: false, isFocused: false, loading: false, profileIndex: 1, profileName: "Personal" }];
    },
    async listProfiles() {
      return [{ index: 1, name: "Personal", tabCount: 1, isActive: true }];
    },
    async moveTabToProfile() {},
    async takeSnapshot(name) {
      return {
        name: name || "snap-1",
        takenAt: "2026-12-15T00:00:00Z",
        profiles: [{ index: 1, name: "Personal" }],
        tabs: [{ id: "t1", url: "https://dia.test", title: "Dia", profileIndex: 1, profileName: "Personal", isPinned: false }],
        groups: [],
      };
    },
  };

  assert.equal(maskKeyHint("sk-ant-12345678"), "••••5678");

  const ping = await handleNativeRequest({ action: "ping" }, mockDeps);
  assert.equal(ping.ok, true);
  assert.equal(ping.keychainAvailable, true);

  assert.equal((await handleNativeRequest({ action: "keychain_status" }, mockDeps)).hasKey, false);
  const setRes = await handleNativeRequest({ action: "keychain_set", apiKey: "sk-ant-test-9999" }, mockDeps);
  assert.equal(setRes.ok, true);
  assert.equal(setRes.keyHint, "••••9999");

  const getRes = await handleNativeRequest({ action: "keychain_get" }, mockDeps);
  assert.equal(getRes.apiKey, "sk-ant-test-9999");

  const searchRes = await handleNativeRequest({ action: "dia_search", query: "dia", sources: ["bookmarks", "tabs"] }, mockDeps);
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.results.bookmarks.count, 1);
  assert.equal(searchRes.results.tabs.count, 1);

  const snapRes = await handleNativeRequest({ action: "dia_snapshot", name: "checkpoint" }, mockDeps);
  assert.equal(snapRes.ok, true);
  assert.equal(snapRes.snapshot.name, "checkpoint");

  await handleNativeRequest({ action: "keychain_delete" }, mockDeps);
  assert.equal(savedKey, null);

  const roMove = await handleNativeRequest(
    { action: "dia_move_tab_profile", tabId: "t1", toProfile: 1 },
    { ...mockDeps, readonly: true },
  );
  assert.equal(roMove.ok, false);
  assert.match(roMove.error, /READONLY/);

  const unknown = await handleNativeRequest({ action: "nope" }, mockDeps);
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /Unknown native action/);
});

test("handleNativeRequest dia_create_named_group creates/moves unpinned tabs and honors READONLY", async () => {
  const menuActions = [];
  const auditLines = [];
  let created = false;
  const deps = {
    readonly: false,
    postCreateDelayMs: 0,
    audit(line) {
      auditLines.push(line);
    },
    async listTabs() {
      return [
        { id: "p1", url: "https://pinned.test", isPinned: true, profileIndex: 1, profileName: "Personal" },
        { id: "a1", url: "https://azure.test/1", isPinned: false, profileIndex: 1, profileName: "Personal" },
        { id: "a2", url: "https://azure.test/2", isPinned: false, profileIndex: 1, profileName: "Personal" },
      ];
    },
    async listProfiles() {
      return [{ index: 1, name: "Personal", tabCount: 3, isActive: true }];
    },
    async listGroupMenuItems() {
      return created ? [{ index: 4, name: "Azure" }] : [];
    },
    async createGroupWithTab(tabId, name) {
      created = true;
      menuActions.push(["create", tabId, name]);
    },
    async moveTabToGroup(tabId, name) {
      menuActions.push(["move", tabId, name]);
    },
  };

  const ro = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Azure", urls: ["https://azure.test/1"] },
    { ...deps, readonly: true },
  );
  assert.equal(ro.ok, false);
  assert.match(ro.error, /READONLY/);

  const res = await handleNativeRequest(
    {
      action: "dia_create_named_group",
      title: "Azure",
      urls: ["https://pinned.test", "https://azure.test/1", "https://azure.test/2"],
    },
    deps,
  );
  assert.equal(res.ok, true);
  assert.equal(res.movedCount, 2);
  assert.equal(res.skippedCount, 1);
  assert.deepEqual(menuActions, [
    ["create", "a1", "Azure"],
    ["move", "a2", "Azure"],
  ]);
  assert.ok(auditLines[0].includes('native create_named_group profile="Personal" "Azure" moved=2'));
});

test("handleNativeRequest scopes dia_profile_state, dia_create_named_group, dia_rename_tab, and dia_remove_from_group to target profile", async () => {
  const actions = [];
  const allTabs = [
    { id: "p1-a", title: "Home", url: "https://a.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    { id: "p1-p", title: "Mail", url: "https://mail.test", isPinned: true, profileIndex: 1, profileName: "Personal" },
    { id: "p2-a", title: "Work Secret", url: "https://work.test", isPinned: false, profileIndex: 2, profileName: "Work" },
    { id: "p2-b", title: "Same URL", url: "https://a.test", isPinned: false, profileIndex: 2, profileName: "Work" },
  ];
  const profiles = [
    { index: 1, name: "Personal", tabCount: 2, isActive: true },
    { index: 2, name: "Work", tabCount: 2, isActive: false },
  ];
  const deps = {
    readonly: false,
    postCreateDelayMs: 0,
    audit(line) {
      actions.push(["audit", line]);
    },
    async listProfiles() {
      return profiles;
    },
    async listTabs(profileIndex) {
      return profileIndex ? allTabs.filter((t) => t.profileIndex === profileIndex) : allTabs;
    },
    async focusTab(tabId) {
      actions.push(["focus", tabId]);
    },
    async listGroupMenuItems(refresh) {
      actions.push(["menu", refresh]);
      return [{ index: 1, name: "Existing Group" }];
    },
    async createGroupWithTab(tabId, name) {
      actions.push(["create", tabId, name]);
    },
    async moveTabToGroup(tabId, name) {
      actions.push(["move", tabId, name]);
    },
    async renameTab(tabId, name) {
      actions.push(["rename", tabId, name]);
    },
    async removeTabFromGroup(tabId) {
      actions.push(["ungroup", tabId]);
    },
  };

  // Default active profile = Personal (profile 1)
  const activeState = await handleNativeRequest({ action: "dia_profile_state" }, deps);
  assert.equal(activeState.ok, true);
  assert.equal(activeState.targetProfile.name, "Personal");
  assert.deepEqual(activeState.tabs.map((t) => t.id), ["p1-a", "p1-p"]);
  assert.deepEqual(activeState.groups, ["Existing Group"]);

  // Explicit profile = Work (profile 2) does not leak active profile's groups
  const workState = await handleNativeRequest({ action: "dia_profile_state", profile: "Work" }, deps);
  assert.equal(workState.targetProfile.name, "Work");
  assert.deepEqual(workState.tabs.map((t) => t.id), ["p2-a", "p2-b"]);
  assert.deepEqual(workState.groups, []);

  // dia_create_named_group scoped to Personal never touches Work's https://work.test
  const crossFail = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Dev", urls: ["https://work.test"] },
    deps,
  );
  assert.equal(crossFail.ok, false);
  assert.match(crossFail.error, /Personal/);

  // Reuses existing group on Work (focuses target profile tab BEFORE reading Tabs menu)
  actions.length = 0;
  const workGroup = await handleNativeRequest(
    { action: "dia_create_named_group", profile: 2, title: "Existing Group", urls: ["https://a.test"] },
    deps,
  );
  assert.equal(workGroup.ok, true);
  assert.deepEqual(actions.slice(0, 3), [
    ["focus", "p2-b"],
    ["menu", true],
    ["move", "p2-b", "Existing Group"],
  ]);

  // Refuses duplicate group names in Tabs > Move to Group
  const dupGroup = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Group 1", urls: ["https://a.test"] },
    {
      ...deps,
      async listGroupMenuItems() {
        return [{ index: 1, name: "Group 1" }, { index: 2, name: "Group 1" }];
      },
    },
  );
  assert.equal(dupGroup.ok, false);
  assert.match(dupGroup.error, /appears 2 times/);

  // Rename & Remove from Group honor profile scoping, per-tab error tolerance, and READONLY
  const renamed = await handleNativeRequest(
    { action: "dia_rename_tab", profile: "Work", url: "https://a.test", title: "Same URL", newTitle: "Work Home" },
    deps,
  );
  assert.equal(renamed.ok, true);
  assert.equal(renamed.tabId, "p2-b");

  const ungrouped = await handleNativeRequest(
    { action: "dia_remove_from_group", profile: "Personal", urls: ["https://a.test", "https://mail.test"] },
    deps,
  );
  assert.equal(ungrouped.ok, true);
  assert.equal(ungrouped.removedCount, 1);
  assert.equal(ungrouped.skippedCount, 1);
  assert.deepEqual(ungrouped.removedUrls, ["https://a.test"]);

  // Partial ungroup failure continues past ungrouped tab
  const partialUngroup = await handleNativeRequest(
    { action: "dia_remove_from_group", profile: "Work", urls: ["https://work.test", "https://a.test"] },
    {
      ...deps,
      async removeTabFromGroup(tabId) {
        if (tabId === "p2-a") throw new Error("No enabled item starting with Remove from Group");
        actions.push(["ungroup", tabId]);
      },
    },
  );
  assert.equal(partialUngroup.ok, true);
  assert.equal(partialUngroup.removedCount, 1);
  assert.equal(partialUngroup.skippedCount, 1);
  assert.deepEqual(partialUngroup.removedUrls, ["https://a.test"]);

  const roRename = await handleNativeRequest(
    { action: "dia_rename_tab", url: "https://a.test", newTitle: "Blocked" },
    { ...deps, readonly: true },
  );
  assert.equal(roRename.ok, false);
  assert.match(roRename.error, /READONLY/);
});

test("native host separates pinnedGroups/unpinnedGroups, matches bottom-up, and survives partial move failure", async () => {
  const movedIds = [];
  const tabs = [
    // Pinned-folder copy (Dia reports isPinned:false for pinned-folder items near top)
    { id: "old-pinned-folder-copy", title: "Old Folder Copy", url: "https://azure.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    // Live unpinned tabs at tail
    { id: "live-tail-1", title: "Azure Portal", url: "https://azure.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    { id: "live-tail-2", title: "Fail One", url: "https://fail.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    { id: "live-tail-3", title: "Claude Docs", url: "https://claude.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
  ];
  const deps = {
    readonly: false,
    postCreateDelayMs: 0,
    audit() {},
    async listProfiles() {
      return [{ index: 1, name: "Personal", tabCount: 4, isActive: true }];
    },
    async listTabs() {
      return tabs;
    },
    async listGroupSections() {
      return {
        pinnedGroups: [{ index: 1, name: "PinnedWork" }],
        unpinnedGroups: [{ index: 3, name: "Azure MCP" }],
        all: [{ index: 1, name: "PinnedWork" }, { index: 3, name: "Azure MCP" }],
      };
    },
    async listGroupMenuItems() {
      return [{ index: 1, name: "PinnedWork" }, { index: 3, name: "Azure MCP" }];
    },
    async moveTabToGroup(tabId) {
      if (tabId === "live-tail-2") throw new Error("Already in group");
      movedIds.push(tabId);
    },
  };

  const state = await handleNativeRequest({ action: "dia_profile_state" }, deps);
  assert.deepEqual(state.pinnedGroups, ["PinnedWork"]);
  assert.deepEqual(state.unpinnedGroups, ["Azure MCP"]);

  const grpRes = await handleNativeRequest(
    {
      action: "dia_create_named_group",
      title: "Azure MCP",
      items: [
        { url: "https://azure.test", title: "Azure Portal" },
        { url: "https://fail.test", title: "Fail One" },
        { url: "https://claude.test", title: "Claude Docs" },
      ],
    },
    deps,
  );
  assert.equal(grpRes.ok, true);
  assert.equal(grpRes.movedCount, 2);
  assert.equal(grpRes.skippedCount, 1);
  // Picked live-tail-1 from the tail, NOT old-pinned-folder-copy from the top
  assert.deepEqual(movedIds, ["live-tail-1", "live-tail-3"]);
});

test("dist/native-host.js stdio subprocess recovers cleanly across sequential requests", async () => {
  const hostPath = fileURLToPath(new URL("../dist/native-host.js", import.meta.url));
  const child = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = Buffer.alloc(0);
  const replies = [];

    await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("native-host subprocess timed out"));
    }, 5000);

    child.stdout.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const decoded = decodeNativeFrames(buf);
      buf = decoded.rest;
      replies.push(...decoded.messages);
      if (replies.length >= 2) {
        child.stdin.end();
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`native-host exited with code ${code}`));
    });
    child.on("error", reject);

    child.stdin.write(encodeNativeMessage({ action: "bad_action" }));
    child.stdin.write(encodeNativeMessage({ action: "ping" }));
  });

  assert.equal(replies[0].ok, false);
  assert.equal(replies[1].ok, true);
  assert.equal(replies[1].host, "com.dia_sidebar_mcp.host");
});

test("native host enriches History urlStats, runs batch close/pin/focus, and supports exact diaId targeting", async () => {
  const ops = [];
  const fortyDaysAgoMs = Date.now() - 40 * 86_400_000;
  const chromeLastVisitUs = (fortyDaysAgoMs + 11644473600_000) * 1000;
  const tabs = [
    { id: "dia-pin-1", title: "Top", url: "https://top.test", isPinned: true, profileIndex: 1, profileName: "Personal" },
    { id: "dia-u1", title: "Old Page", url: "https://old.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    { id: "dia-u2", title: "Work", url: "https://work.test", isPinned: false, profileIndex: 1, profileName: "Personal" },
    { id: "dia-other", title: "Other", url: "https://old.test", isPinned: false, profileIndex: 2, profileName: "Work" },
  ];
  const deps = {
    readonly: false,
    postCreateDelayMs: 0,
    audit(line) {
      ops.push(["audit", line]);
    },
    async listProfiles() {
      return [
        { index: 1, name: "Personal", tabCount: 3, isActive: true },
        { index: 2, name: "Work", tabCount: 1, isActive: false },
      ];
    },
    async listTabs(profileIndex) {
      return profileIndex ? tabs.filter((t) => t.profileIndex === profileIndex) : tabs;
    },
    urlStats() {
      return new Map([["https://old.test", { visitCount: 3, lastVisit: chromeLastVisitUs }]]);
    },
    async listGroupSections() {
      return { pinnedGroups: [], unpinnedGroups: [{ index: 1, name: "Dev" }], all: [{ index: 1, name: "Dev" }] };
    },
    async listGroupMenuItems() {
      return [{ index: 1, name: "Dev" }];
    },
    async focusTab(id) {
      ops.push(["focus", id]);
    },
    async closeTabs(ids, profileIndex) {
      ops.push(["closeTabs", ids, profileIndex]);
      return { closed: ids.filter((id) => id === "dia-u1"), pinned: ["dia-pin-1"], missing: ["ghost"] };
    },
    async setTabPinned(id, pinned) {
      ops.push(["setTabPinned", id, pinned]);
      return true;
    },
    async moveTabToGroup(id, name) {
      ops.push(["move", id, name]);
    },
    async removeTabFromGroup(id) {
      ops.push(["ungroup", id]);
    },
    async renameTab(id, title) {
      ops.push(["rename", id, title]);
    },
  };

  const state = await handleNativeRequest({ action: "dia_profile_state" }, deps);
  const oldTab = state.tabs.find((t) => t.id === "dia-u1");
  assert.equal(oldTab.visitCount, 3);
  assert.ok(oldTab.lastVisitDaysAgo >= 39 && oldTab.lastVisitDaysAgo <= 41);

  const focusRes = await handleNativeRequest({ action: "dia_focus_tab", tabId: "dia-u2" }, deps);
  assert.equal(focusRes.ok, true);

  const closeRes = await handleNativeRequest(
    { action: "dia_close_tabs", tabIds: ["dia-u1", "dia-pin-1", "ghost"] },
    deps,
  );
  assert.equal(closeRes.ok, true);
  assert.deepEqual(closeRes.closed, ["dia-u1"]);
  assert.deepEqual(closeRes.pinned, ["dia-pin-1"]);
  assert.equal(closeRes.truncatedCount, 0);

  const manyCloseIds = Array.from({ length: 260 }, (_, i) => `c-${i}`);
  const truncCloseRes = await handleNativeRequest({ action: "dia_close_tabs", tabIds: manyCloseIds }, deps);
  assert.equal(truncCloseRes.ok, true);
  assert.equal(truncCloseRes.truncatedCount, 10);

  const pinRes = await handleNativeRequest(
    { action: "dia_set_pinned", tabIds: ["dia-u2", "dia-other"], pinned: true },
    deps,
  );
  assert.equal(pinRes.ok, true);
  assert.deepEqual(pinRes.updated, ["dia-u2"]);
  assert.equal(pinRes.failed.length, 1);

  const grpRes = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Dev", diaIds: ["dia-u2", "dia-pin-1", "dia-other"] },
    deps,
  );
  assert.equal(grpRes.ok, true);
  assert.equal(grpRes.movedCount, 1);
  assert.deepEqual(grpRes.movedDiaIds, ["dia-u2"]);
  assert.equal(grpRes.skippedCount, 2);

  const renameRes = await handleNativeRequest(
    { action: "dia_rename_tab", diaId: "dia-u2", newTitle: "Work Portal" },
    deps,
  );
  assert.equal(renameRes.ok, true);
  assert.equal(renameRes.tabId, "dia-u2");

  const ungroupRes = await handleNativeRequest(
    { action: "dia_remove_from_group", diaIds: ["dia-u2"] },
    deps,
  );
  assert.equal(ungroupRes.ok, true);
  assert.deepEqual(ungroupRes.removedIds, ["dia-u2"]);

  // READONLY guards for new mutating actions
  assert.match(
    (await handleNativeRequest({ action: "dia_close_tabs", tabIds: ["dia-u1"] }, { ...deps, readonly: true })).error,
    /READONLY/,
  );
  assert.match(
    (await handleNativeRequest({ action: "dia_set_pinned", tabIds: ["dia-u2"], pinned: true }, { ...deps, readonly: true })).error,
    /READONLY/,
  );

  // includeHistory: false skips History urlStats and dia_create_named_group caps diaIds at MAX_NATIVE_MENU_TABS
  let urlStatsCalled = false;
  const noHistState = await handleNativeRequest(
    { action: "dia_profile_state", includeHistory: false },
    {
      ...deps,
      urlStats() {
        urlStatsCalled = true;
        return new Map();
      },
    },
  );
  assert.equal(urlStatsCalled, false);
  assert.equal(noHistState.tabs.find((t) => t.id === "dia-u1")?.visitCount, undefined);

  let movedWithCap = 0;
  const manyIds = Array.from({ length: MAX_NATIVE_MENU_TABS + 10 }, (_, i) => `many-${i}`);
  const manyTabs = manyIds.map((id) => ({
    id,
    title: id,
    url: `https://m.test/${id}`,
    isPinned: false,
    profileIndex: 1,
    profileName: "Personal",
  }));
  const capGroupRes = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Dev", diaIds: manyIds },
    {
      ...deps,
      async listTabs() {
        return manyTabs;
      },
      async moveTabToGroup() {
        movedWithCap += 1;
      },
    },
  );
  assert.equal(capGroupRes.ok, true);
  assert.equal(MAX_NATIVE_MENU_TABS, 30);
  assert.equal(movedWithCap, MAX_NATIVE_MENU_TABS);

  // isAborted() stops dia_create_named_group and dia_set_pinned loops mid-batch on disconnect
  let groupCallsBeforeAbort = 0;
  let abortedGroup = false;
  const abortGrpRes = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Dev", diaIds: ["many-0", "many-1", "many-2", "many-3"] },
    {
      ...deps,
      isAborted: () => abortedGroup,
      async listTabs() {
        return manyTabs.slice(0, 4);
      },
      async moveTabToGroup() {
        groupCallsBeforeAbort += 1;
        if (groupCallsBeforeAbort >= 2) abortedGroup = true;
      },
    },
  );
  assert.equal(abortGrpRes.ok, true);
  assert.equal(groupCallsBeforeAbort, 2);

  let pinCallsBeforeAbort = 0;
  let abortedPin = false;
  const abortPinRes = await handleNativeRequest(
    { action: "dia_set_pinned", tabIds: ["many-0", "many-1", "many-2"], pinned: true },
    {
      ...deps,
      isAborted: () => abortedPin,
      async listTabs() {
        return manyTabs.slice(0, 3);
      },
      async setTabPinned() {
        pinCallsBeforeAbort += 1;
        abortedPin = true;
      },
    },
  );
  assert.equal(abortPinRes.ok, true);
  assert.equal(pinCallsBeforeAbort, 1);

  // dia_profile_state uses single-call getActiveProfileState when provided, skipping separate listProfiles/listTabs
  let singleCalls = 0;
  const singleRes = await handleNativeRequest(
    { action: "dia_profile_state" },
    {
      ...deps,
      async getActiveProfileState() {
        singleCalls += 1;
        return {
          profiles: [{ index: 1, name: "Personal", tabCount: 1, isActive: true }],
          activeProfile: { index: 1, name: "Personal", tabCount: 1, isActive: true },
          tabs: [
            {
              id: "dia-u1",
              title: "Old",
              url: "https://old.test",
              isPinned: false,
              isFocused: false,
              loading: false,
              profileIndex: 1,
              profileName: "Personal",
            },
          ],
        };
      },
      async listProfiles() {
        throw new Error("should not call listProfiles");
      },
      async listTabs() {
        throw new Error("should not call listTabs");
      },
    },
  );
  assert.equal(singleRes.ok, true);
  assert.equal(singleCalls, 1);
  assert.equal(singleRes.tabs[0].visitCount, 3);
  assert.deepEqual(singleRes.unpinnedGroups, ["Dev"]);

  // dia_create_named_group normalizes subfolder paths, reuses existing nested groups, and creates missing subfolders
  const nestedOps = [];
  const nestedDeps = {
    ...deps,
    async listGroupMenuItems() {
      return [
        { index: 1, name: "Work" },
        { index: 2, name: "Work > Azure" },
      ];
    },
    async createGroupWithTab(id, title) {
      nestedOps.push(["create", id, title]);
    },
    async moveTabToGroup(id, title) {
      nestedOps.push(["move", id, title]);
    },
  };
  const existingSubRes = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Work>Azure", diaIds: ["dia-u1", "dia-u2"] },
    nestedDeps,
  );
  assert.equal(existingSubRes.ok, true);
  assert.equal(existingSubRes.title, "Work > Azure");
  assert.deepEqual(nestedOps, [
    ["move", "dia-u1", "Work > Azure"],
    ["move", "dia-u2", "Work > Azure"],
  ]);

  nestedOps.length = 0;
  const newSubRes = await handleNativeRequest(
    { action: "dia_create_named_group", title: "Work > NewSub", diaIds: ["dia-u1", "dia-u2"] },
    nestedDeps,
  );
  assert.equal(newSubRes.ok, true);
  assert.equal(newSubRes.title, "Work > NewSub");
  assert.deepEqual(nestedOps, [
    ["create", "dia-u1", "Work > NewSub"],
    ["move", "dia-u2", "Work > NewSub"],
  ]);
});
