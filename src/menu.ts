import { setTimeout as sleep } from "node:timers/promises";
import { focusTab, getTabPinned, runScript, US } from "./live.js";
import { runDiaAxTree } from "./sidebar-tree.js";

const ACTIVATE = `tell application "System Events"
  set frontName to name of first application process whose frontmost is true
end tell
if frontName is not "Dia" then
  tell application "Dia" to activate
  delay 0.45
end if

-- Dia ignores Escape on menus opened by automation, and stops answering AppleScript while any
-- menu stays open, so close menus with AXCancel instead of Escape.
on closeMenu(mbi)
  tell application "System Events"
    try
      perform action "AXCancel" of menu 1 of mbi
    end try
  end tell
end closeMenu`;

async function osa(script: string, args: Record<string, string> = {}): Promise<string> {
  try {
    return await runScript(script, args);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/-25211|not allowed assistive|assistive access/i.test(detail)) {
      throw new Error(
        "macOS has not granted Accessibility permission, which is required to drive Dia's " +
          "menus. Enable it for the app running this server in System Settings > Privacy & " +
          `Security > Accessibility. (${detail})`,
      );
    }
    throw new Error(`Dia menu automation failed: ${detail}`);
  }
}

export async function accessibilityAvailable(): Promise<boolean> {
  try {
    await osa(`tell application "System Events" to return (count processes) as text`);
    return true;
  } catch {
    return false;
  }
}

export const MAX_GROUP_DEPTH = 5;

function assertGroupQuery(name: string, what: string): void {
  if (!name.trim()) throw new Error(`${what} cannot be blank.`);
  if (name.length > 120) throw new Error(`${what} is too long (${name.length} characters).`);
  if (/[\n\r\t]/.test(name)) throw new Error(`${what} cannot contain line breaks or tabs.`);
}

/** Splits and validates a 1..5-level `"Parent > Subfolder"` path, preserving `/` inside names. */
export function parseGroupPath(groupPath: string): string[] {
  const raw = String(groupPath || "");
  if (!raw.trim()) throw new Error("Group name cannot be blank.");
  const segments = raw.split(">").map((s) => s.trim());
  if (segments.some((s) => s.length === 0)) {
    throw new Error(`Invalid group path "${groupPath}" — empty segment around ">".`);
  }
  if (segments.length > MAX_GROUP_DEPTH) {
    throw new Error(`Group path "${groupPath}" exceeds max depth of ${MAX_GROUP_DEPTH} levels.`);
  }
  for (const seg of segments) {
    assertGroupQuery(seg, "Group name");
  }
  return segments;
}

export function formatGroupPath(segments: string[]): string {
  return segments.join(" > ");
}

/** Validates text typed via `system attribute` + System Events (printable ASCII only). */
export function assertTypeable(name: string, what: string): void {
  assertGroupQuery(name, what);
  if (/[^\x20-\x7E]/.test(name)) {
    throw new Error(
      `${what} must contain printable ASCII characters only (` +
        `macOS system attribute mangles non-ASCII characters when typing).`,
    );
  }
}

async function clickMenuItem(menuTitle: string, itemPrefixes: string[]): Promise<void> {
  // Click the menu bar item first so AppKit runs menuNeedsUpdate: and refreshes dynamic titles
  // (e.g. Pin vs Unpin) before we match ASCII prefixes in one atomic script.
  const out = await osa(
    `${ACTIVATE}
set US to (ASCII character 31)
set m to system attribute "DIA_ARG_MENU"
set rawPrefixes to system attribute "DIA_ARG_ITEMS"
set oldDelims to AppleScript's text item delimiters
set AppleScript's text item delimiters to US
set prefixes to text items of rawPrefixes
set AppleScript's text item delimiters to oldDelims
tell application "System Events" to tell process "Dia"
  set mbi to menu bar item m of menu bar 1
  click mbi
  delay 0.15
  try
    set m1 to menu 1 of mbi
    set namesList to name of every menu item of m1
    set enabledList to enabled of every menu item of m1
    repeat with pfx in prefixes
      set pStr to pfx as text
      repeat with idx from 1 to count of namesList
        set nm to item idx of namesList
        set en to item idx of enabledList
        if nm is not missing value and en is true then
          if (nm as text) starts with pStr then
            click menu item idx of m1
            return "ok"
          end if
        end if
      end repeat
    end repeat
    my closeMenu(mbi)
    set seen to ""
    repeat with idx from 1 to count of namesList
      set nm to item idx of namesList
      set en to item idx of enabledList
      if nm is not missing value then
        if seen is not "" then set seen to seen & ", "
        set seen to seen & (nm as text) & "(" & (en as text) & ")"
      end if
    end repeat
    return "miss:" & seen
  on error errMsg
    my closeMenu(mbi)
    error errMsg
  end try
end tell`,
    { MENU: menuTitle, ITEMS: itemPrefixes.join(US) },
  );

  if (out.trim() !== "ok") {
    const seen = out.startsWith("miss:") ? out.slice(5) : out;
    throw new Error(
      `No enabled item starting with ${itemPrefixes.map((p) => `"${p}"`).join(" or ")} in Dia's ${menuTitle} menu. ` +
        `Seen: [${seen}]`,
    );
  }
}

export interface GroupMenuItem {
  index: number;
  name: string;
}

export interface GroupMenuSections {
  pinnedGroups: GroupMenuItem[];
  unpinnedGroups: GroupMenuItem[];
  all: GroupMenuItem[];
}

/**
 * Splits raw `Move to Group` menu names by the first separator (`missing value`) while preserving
 * 1-based AppKit menu indices. When no separator exists, treats all groups as unpinnedGroups.
 */
export function splitGroupsBySeparator(rawNames: string[]): GroupMenuSections {
  const before: GroupMenuItem[] = [];
  const after: GroupMenuItem[] = [];
  let seenSeparator = false;

  for (let idx = 0; idx < rawNames.length; idx += 1) {
    const trimmed = String(rawNames[idx] ?? "").trim();
    if (!trimmed || trimmed === "missing value") {
      seenSeparator = true;
      continue;
    }
    const item: GroupMenuItem = { index: idx + 1, name: trimmed };
    if (seenSeparator) after.push(item);
    else before.push(item);
  }

  const pinnedGroups = seenSeparator ? before : [];
  const unpinnedGroups = seenSeparator ? after : before;
  return {
    pinnedGroups,
    unpinnedGroups,
    all: [...pinnedGroups, ...unpinnedGroups],
  };
}

async function readRawGroupMenuNames(refresh = false, forceAppleScript = false): Promise<string[]> {
  // Fast path (~0.5s vs up to ~7s): Swift reads the menu via AX. A closed menu keeps folders Dia already
  // deleted (e.g. emptied by a move) until it is opened, so for fresh reads open + close Tabs first.
  if (!forceAppleScript) {
    if (refresh) {
      await osa(`${ACTIVATE}
tell application "System Events" to tell process "Dia"
  set mbi to menu bar item "Tabs" of menu bar 1
  click mbi
  delay 0.15
  my closeMenu(mbi)
end tell`);
    }
    const ax = await runDiaAxTree(["--menu"]);
    try {
      const parsed = ax ? (JSON.parse(ax) as { ok?: boolean; raw?: unknown }) : null;
      if (parsed?.ok && Array.isArray(parsed.raw)) return parsed.raw.map(String);
    } catch {
      // fall through to AppleScript
    }
  }
  const body = refresh
    ? `set mbi to menu bar item "Tabs" of menu bar 1
  click mbi
  delay 0.15
  try
    set subMenu to menu 1 of menu item "Move to Group" of menu 1 of mbi
    set collected to my collectSubmenu(subMenu, "", 1)
    my closeMenu(mbi)
  on error errMsg
    my closeMenu(mbi)
    error errMsg
  end try`
    : `set subMenu to menu 1 of menu item "Move to Group" of menu 1 of menu bar item "Tabs" of menu bar 1
  set collected to my collectSubmenu(subMenu, "", 1)`;

  const out = await osa(
    `on collectSubmenu(m, prefix, depth)
  set outList to {}
  tell application "System Events"
    set namesList to name of every menu item of m
    set startIdx to 1
    if depth > 1 then
      set startIdx to (count of namesList) + 1
      repeat with s from 1 to count of namesList
        if item s of namesList is missing value then
          set startIdx to s + 1
          exit repeat
        end if
      end repeat
    end if
    repeat with idx from startIdx to count of namesList
      set nm to item idx of namesList
      if nm is missing value then
        if depth is 1 then set end of outList to "missing value"
      else
        set nmText to nm as text
        if prefix is "" then
          set fullPath to nmText
        else
          set fullPath to prefix & " > " & nmText
        end if
        set end of outList to fullPath
        if depth < ${MAX_GROUP_DEPTH} then
          try
            set mi to menu item idx of m
            if (count of menus of mi) > 0 then
              set childItems to my collectSubmenu(menu 1 of mi, fullPath, depth + 1)
              set outList to outList & childItems
            end if
          end try
        end if
      end if
    end repeat
  end tell
  return outList
end collectSubmenu

${refresh ? ACTIVATE : ""}
set US to (ASCII character 31)
tell application "System Events" to tell process "Dia"
  ${body}
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to US
  set resultText to collected as text
  set AppleScript's text item delimiters to oldDelims
  return resultText
end tell`,
  );

  return out ? out.split(US) : [];
}

/** Lists `Tabs > Move to Group` split into pinned and unpinned sections by the menu separator. */
export async function listGroupSections(refresh = false): Promise<GroupMenuSections> {
  return splitGroupsBySeparator(await readRawGroupMenuNames(refresh));
}

/**
 * Lists every named group in Tabs > Move to Group along with its real 1-based menu index
 * (accounting for separator items whose name is missing value).
 */
export async function listGroupMenuItems(refresh = false): Promise<GroupMenuItem[]> {
  return (await listGroupSections(refresh)).all;
}

export function summarizeGroups(items: GroupMenuItem[]): { groups: string[]; duplicates: string[] } {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  const groups = [...counts.keys()];
  const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([name]) => name);
  return { groups, duplicates };
}

export async function listGroups(): Promise<{ groups: string[]; duplicates: string[] }> {
  return summarizeGroups(await listGroupMenuItems());
}

/** Pins or unpins a tab idempotently by checking live isPinned state first. */
export async function setTabPinned(tabId: string, pinned: boolean): Promise<boolean> {
  const current = await getTabPinned(tabId);
  if (current === null) throw new Error(`No open tab with id ${tabId}.`);
  if (current === pinned) return false;

  await focusTab(tabId);
  await sleep(250);
  try {
    await clickMenuItem(
      "Tabs",
      pinned ? ["Pin", "Pin Tab", "Pin/Unpin Tab"] : ["Unpin", "Unpin Tab", "Pin/Unpin Tab"],
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const seenIdx = msg.indexOf("Seen: [");
    const seen = seenIdx >= 0 ? msg.slice(seenIdx) : "";
    if (pinned && (/Unpin\(true\)/i.test(seen) || /Edit Pinned Page\(true\)/i.test(seen))) {
      return false;
    }
    if (!pinned && /Pin\(true\)/i.test(seen) && !/Unpin\(true\)/i.test(seen)) {
      return false;
    }
    throw err;
  }

  let after: boolean | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await sleep(200);
    after = await getTabPinned(tabId);
    if (after === pinned) return true;
  }
  throw new Error(`Asked Dia to set pinned=${pinned} on tab ${tabId}, but isPinned is now ${after}.`);
}

async function removeFromGroupIfEnabled(): Promise<boolean> {
  const out = await osa(
    `${ACTIVATE}
tell application "System Events" to tell process "Dia"
  set mbi to menu bar item "Tabs" of menu bar 1
  click mbi
  delay 0.15
  try
    set m1 to menu 1 of mbi
    if exists menu item "Remove from Group" of m1 then
      if enabled of menu item "Remove from Group" of m1 is true then
        click menu item "Remove from Group" of m1
        return "removed"
      end if
    end if
    my closeMenu(mbi)
    return "none"
  on error errMsg
    my closeMenu(mbi)
    error errMsg
  end try
end tell`,
  );
  return out.trim() === "removed";
}

/**
 * Moves a tab into an existing group or nested subfolder (`"Parent > Subfolder"`) via
 * Tabs > Move to Group in a single atomic menu open.
 */
export async function moveTabToGroup(tabId: string, groupName: string): Promise<void> {
  const segments = parseGroupPath(groupName);
  // Focus the target tab before opening Move to Group so menu indices match its live sidebar position.
  await focusTab(tabId);
  await sleep(250);

  const out = await osa(
    `${ACTIVATE}
set US to (ASCII character 31)
set rawPath to system attribute "DIA_ARG_GROUP_PATH"
set oldDelims to AppleScript's text item delimiters
set AppleScript's text item delimiters to US
set segs to text items of rawPath
set AppleScript's text item delimiters to oldDelims
tell application "System Events" to tell process "Dia"
  set mbi to menu bar item "Tabs" of menu bar 1
  click mbi
  delay 0.15
  try
    set curMenu to menu 1 of menu item "Move to Group" of menu 1 of mbi
    repeat with segIdx from 1 to count of segs
      set targetName to item segIdx of segs
      set namesList to name of every menu item of curMenu
      set startIdx to 1
      if segIdx > 1 then
        set startIdx to 0
        repeat with s from 1 to count of namesList
          if item s of namesList is missing value then
            set startIdx to s + 1
            exit repeat
          end if
        end repeat
        if startIdx is 0 or startIdx > (count of namesList) then
          my closeMenu(mbi)
          return "miss" & US & targetName & US & ((count of namesList) as text)
        end if
      end if
      set exactMatches to {}
      set ciMatches to {}
      repeat with idx from startIdx to count of namesList
        set nm to item idx of namesList
        if nm is not missing value then
          set nmText to nm as text
          considering case
            if nmText is targetName then set end of exactMatches to idx
          end considering
          ignoring case
            if nmText is targetName then set end of ciMatches to idx
          end ignoring
        end if
      end repeat
      set matches to exactMatches
      if (count of matches) is 0 then set matches to ciMatches
      if (count of matches) is 0 then
        my closeMenu(mbi)
        return "miss" & US & targetName & US & ((count of namesList) as text)
      end if
      if (count of matches) > 1 then
        my closeMenu(mbi)
        return "dup" & US & targetName & US & ((count of matches) as text)
      end if
      set targetIdx to item 1 of matches
      set mi to menu item targetIdx of curMenu
      if segIdx < (count of segs) then
        if (count of menus of mi) is 0 then
          my closeMenu(mbi)
          return "nosub" & US & targetName
        end if
        set curMenu to menu 1 of mi
      else
        if (count of menus of mi) > 0 then
          click menu item 1 of menu 1 of mi
        else
          click mi
        end if
        return "ok"
      end if
    end repeat
    my closeMenu(mbi)
    return "miss" & US & "empty" & US & "0"
  on error errMsg
    my closeMenu(mbi)
    error errMsg
  end try
end tell`,
    { GROUP_PATH: segments.join(US) },
  );

  const trimmed = out.trim();
  const [statusKind = "", segName = groupName, countStr = "0"] = trimmed.split(US);
  if (statusKind === "miss") {
    throw new Error(
      `No group matching "${segName}" (from "${groupName}") in Tabs > Move to Group (${countStr} items checked).`,
    );
  }
  if (statusKind === "dup") {
    throw new Error(
      `Group name "${segName}" (from "${groupName}") appears ${countStr} times in Tabs > Move to Group; ` +
        `refusing to guess which group to target. Rename duplicates in Dia first.`,
    );
  }
  if (statusKind === "nosub") {
    throw new Error(`Group "${segName}" (in "${groupName}") has no subfolder submenu yet.`);
  }
  if (trimmed !== "ok") {
    throw new Error(`Unexpected response moving tab ${tabId} to "${groupName}": ${trimmed}`);
  }
  await sleep(200);
}

/**
 * Cmd+A + typing goes to whatever is focused; refuse unless a native text field (Dia's inline
 * rename field) has focus, so a missing rename field can never overwrite page content.
 */
async function assertRenameFieldFocused(what: string): Promise<void> {
  let last = "";
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) await sleep(250);
    const res = await runDiaAxTree(["--focus-check"]);
    if (res === null) {
      // shortcut: without the Swift helper only the role is checked (web text fields could pass); build it on macOS.
      const role = await osa(`tell application "System Events" to tell process "Dia"
  return value of attribute "AXRole" of (value of attribute "AXFocusedUIElement")
end tell`);
      if (role.trim() === "AXTextField") return;
      last = `bad:${role.trim()}`;
      continue;
    }
    if (res === "ok") return;
    last = res;
  }
  throw new Error(
    `${what}: Dia's inline rename field never took focus (${last}); refusing to type. ` +
      `Show the full Dia sidebar (not compact/auto-hidden) and keep Dia in front.`,
  );
}

async function typeNewGroupName(name: string): Promise<void> {
  await sleep(600);
  await assertRenameFieldFocused(`Naming group "${name}"`);
  await osa(
    `set t to system attribute "DIA_ARG_TEXT"
tell application "System Events"
  -- Bind first: inline "(name of ... whose ...) is not" can be sent to System Events as one whose-clause (-1700).
  set frontName to name of first application process whose frontmost is true
  if frontName is not "Dia" then error "Dia lost focus before typing."
  keystroke "a" using command down
  delay 0.1
  keystroke t
  delay 0.3
  key code 36
end tell`,
    { TEXT: name },
  );
}

/** Resolves the deepest existing ancestor prefix for creating a top-level or nested group. */
export function planGroupCreation(
  segments: string[],
  existingItems: GroupMenuItem[],
): { deepestIdx: number; ancestorPath: string | null } {
  const counts = new Map<string, number>();
  for (const g of existingItems) {
    const key = g.name.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const fullPath = formatGroupPath(segments);
  if ((counts.get(fullPath.toLowerCase()) ?? 0) > 0) {
    throw new Error(
      `Group "${fullPath}" already exists in Tabs > Move to Group. Move tabs into it instead of creating a duplicate.`,
    );
  }

  let deepestIdx = 0;
  for (let len = segments.length - 1; len >= 1; len -= 1) {
    const prefix = formatGroupPath(segments.slice(0, len));
    const cnt = counts.get(prefix.toLowerCase()) ?? 0;
    if (cnt > 1) {
      throw new Error(
        `Ancestor group "${prefix}" appears ${cnt} times in Tabs > Move to Group; rename duplicates in Dia first.`,
      );
    }
    if (cnt === 1 && deepestIdx === 0) {
      deepestIdx = len;
    }
  }

  return {
    deepestIdx,
    ancestorPath: deepestIdx > 0 ? formatGroupPath(segments.slice(0, deepestIdx)) : null,
  };
}

/** Creates a top-level group or nested `"Parent > Subfolder"` hierarchy containing `tabId`. */
export async function createGroupWithTab(
  tabId: string,
  name?: string,
  existingItems?: GroupMenuItem[],
  isAborted?: () => boolean,
): Promise<void> {
  if (isAborted?.()) return;
  if (name === undefined) {
    await focusTab(tabId);
    await sleep(250);
    // Detach from any existing group first so New Group with Tab does not nest a folder inside a folder.
    if (await removeFromGroupIfEnabled()) {
      await sleep(250);
    }
    await clickMenuItem("Tabs", ["New Group with Tab"]);
    return;
  }

  const segments = parseGroupPath(name);
  for (const seg of segments) assertTypeable(seg, "Group name");

  const existing = existingItems ?? (await listGroupMenuItems(true));
  const { deepestIdx, ancestorPath } = planGroupCreation(segments, existing);

  if (deepestIdx === 0) {
    if (isAborted?.()) return;
    await focusTab(tabId);
    await sleep(250);
    // Detach from any existing group first so the root folder is created at top level.
    if (await removeFromGroupIfEnabled()) {
      await sleep(250);
    }
    if (isAborted?.()) return;
    await clickMenuItem("Tabs", ["New Group with Tab"]);
    await typeNewGroupName(segments[0]);
    if (segments.length > 1) await sleep(500);
  } else if (ancestorPath) {
    if (isAborted?.()) return;
    await moveTabToGroup(tabId, ancestorPath);
  }

  // Keeping the tab focused inside its parent folder makes Tabs > New Group with Tab nest inside it.
  for (let k = Math.max(1, deepestIdx); k < segments.length; k += 1) {
    if (isAborted?.()) return;
    await focusTab(tabId);
    await sleep(200);
    if (isAborted?.()) return;
    await clickMenuItem("Tabs", ["New Group with Tab"]);
    await typeNewGroupName(segments[k]);
    if (k < segments.length - 1) await sleep(500);
  }

  if (!isAborted?.()) {
    const expectedPath = formatGroupPath(segments).toLowerCase();
    let registered = false;
    // Dia can take a beat to rebuild Move to Group after inline rename commits.
    for (let attempt = 0; attempt < 3 && !registered; attempt += 1) {
      if (attempt > 0) await sleep(400);
      // Last attempt uses the slow AppleScript read, which opens Tabs and forces AppKit to rebuild it.
      const verifyItems = splitGroupsBySeparator(await readRawGroupMenuNames(true, attempt === 2)).all;
      registered = verifyItems.some((g) => g.name.trim().toLowerCase() === expectedPath);
    }
    if (!registered) {
      throw new Error(
        `Group "${formatGroupPath(segments)}" was created in Dia, but inline naming did not register (ensure Dia sidebar is visible and focused).`,
      );
    }
  }
}

/** Renames a tab via Tabs > Rename…. */
export async function renameTab(tabId: string, name: string): Promise<void> {
  assertTypeable(name, "Tab name");
  await focusTab(tabId);
  await sleep(250);
  await clickMenuItem("Tabs", ["Rename"]);
  await sleep(400);
  await assertRenameFieldFocused(`Renaming tab to "${name}"`);
  await osa(
    `set t to system attribute "DIA_ARG_TEXT"
tell application "System Events"
  -- Bind first: inline "(name of ... whose ...) is not" can be sent to System Events as one whose-clause (-1700).
  set frontName to name of first application process whose frontmost is true
  if frontName is not "Dia" then error "Dia lost focus before typing."
  keystroke "a" using command down
  delay 0.2
  keystroke t
  delay 0.3
  key code 36
end tell`,
    { TEXT: name },
  );
}

/** Removes a tab from its current group via Tabs > Remove from Group. */
export async function removeTabFromGroup(tabId: string): Promise<void> {
  await focusTab(tabId);
  await sleep(250);
  await clickMenuItem("Tabs", ["Remove from Group"]);
  await sleep(250);
}
