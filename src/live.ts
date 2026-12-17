import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Field, record, and group separators. Chosen because they cannot occur in a URL or a tab title. */
export const US = "\u001F";
export const RS = "\u001E";
export const GS = "\u001D";

export type TabLayout = "sidebar" | "tabStrip";

export interface LiveProfile {
  index: number;
  name: string;
  tabCount: number;
  isActive: boolean;
}

export interface LiveTab {
  id: string;
  title: string;
  url: string;
  isPinned: boolean;
  isFocused: boolean;
  loading: boolean;
  profileIndex: number;
  profileName: string;
}

export interface WindowState {
  version: string;
  windowCount: number;
  windowId: string;
  windowName: string;
  tabLayout: TabLayout;
  activeProfileIndex: number;
  activeProfileName: string;
  activeTabId: string;
}

/**
 * Runs an AppleScript with user-controlled values supplied as environment variables and read
 * back with `system attribute`. Nothing is interpolated into the script source.
 */
export async function runScript(script: string, args: Record<string, string> = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(args)) env[`DIA_ARG_${key}`] = value;

  try {
    const { stdout } = await execFileAsync("osascript", ["-e", script], {
      env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30_000,
    });
    return stdout.replace(/\n$/, "");
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const detail = (err.stderr ?? err.message ?? String(error)).trim();
    throw new Error(`AppleScript failed: ${detail}`);
  }
}

/** Retries read-only scripts up to twice on transient Dia window errors during profile switches. */
async function runReadScript(script: string, args: Record<string, string> = {}): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runScript(script, args);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (attempt >= 2 || !/Can.?t get window|Invalid index.*-1719|-1728/i.test(msg)) throw error;
      await delay(300);
    }
  }
}

/** Parses 6 RS-delimited bulk property blocks (ids, titles, urls, pinned, focused, loading). */
export function parseBulkTabs(raw: string, profileIndex: number, profileName: string): LiveTab[] {
  if (!raw.trim()) return [];
  const [ids = "", titles = "", urls = "", pinned = "", focused = "", loading = ""] = raw.split(RS);
  const idParts = ids ? ids.split(US) : [];
  const titleParts = titles ? titles.split(US) : [];
  const urlParts = urls ? urls.split(US) : [];
  const pinnedParts = pinned ? pinned.split(US) : [];
  const focusedParts = focused ? focused.split(US) : [];
  const loadingParts = loading ? loading.split(US) : [];

  return idParts
    .filter((id) => id.length > 0)
    .map((id, i) => ({
      id,
      title: titleParts[i] ?? "",
      url: urlParts[i] ?? "",
      isPinned: pinnedParts[i] === "true",
      isFocused: focusedParts[i] === "true",
      loading: loadingParts[i] === "true",
      profileIndex,
      profileName,
    }));
}

/** Resolves a 1-based profile index or case-insensitive name, refusing ambiguous names. */
export function resolveProfile(profiles: LiveProfile[], input: string | number): LiveProfile {
  if (typeof input === "number") {
    const byIndex = profiles.find((p) => p.index === input);
    if (byIndex) return byIndex;
  } else {
    const trimmed = input.trim();
    if (/^\d+$/.test(trimmed)) {
      const byIndex = profiles.find((p) => p.index === Number(trimmed));
      if (byIndex) return byIndex;
    }
    const needle = trimmed.toLowerCase();
    const matches = profiles.filter((p) => p.name.toLowerCase() === needle);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(
        `Profile "${input}" matches ${matches.length} profiles. Use a 1-based index instead: ` +
          matches.map((p) => `${p.index} (${p.name})`).join(", "),
      );
    }
  }

  throw new Error(
    `No profile matching "${input}". Known profiles: ` +
      profiles.map((p) => `${p.index}: ${p.name}`).join(", "),
  );
}

export async function isDiaRunning(): Promise<boolean> {
  try {
    const out = await runScript(`return (application "Dia" is running) as text`);
    return out.trim() === "true";
  } catch {
    return false;
  }
}

export async function getWindowState(): Promise<WindowState> {
  const out = await runReadScript(`
set US to (ASCII character 31)
tell application "Dia"
  set ver to version
  set winCount to count of windows
  if winCount is 0 then error "Dia has no open windows."
  tell front window
    set wId to id
    set wName to name
    set tLayout to tab layout
    set apIdx to 0
    set apName to ""
    try
      set ap to active profile
      set apIdx to index of ap
      set apName to name of ap
    end try
    set atId to ""
    try
      set atId to id of active tab
    end try
    return ver & US & (winCount as text) & US & wId & US & wName & US & tLayout & US & (apIdx as text) & US & apName & US & atId
  end tell
end tell`);

  const [version = "", winCount = "0", windowId = "", windowName = "", layout = "sidebar", apIdx = "0", apName = "", atId = ""] =
    out.split(US);
  return {
    version,
    windowCount: Number(winCount) || 0,
    windowId,
    windowName,
    tabLayout: layout === "tabStrip" ? "tabStrip" : "sidebar",
    activeProfileIndex: Number(apIdx) || 0,
    activeProfileName: apName,
    activeTabId: atId,
  };
}

/** Parses RS/US-delimited profile rows from AppleScript output. */
export function parseProfiles(raw: string): LiveProfile[] {
  if (!raw.trim()) return [];
  return raw
    .split(RS)
    .filter((chunk) => chunk.length > 0)
    .map((chunk) => {
      const [idx = "0", name = "", tc = "0", act = "false"] = chunk.split(US);
      return {
        index: Number(idx),
        name,
        tabCount: Number(tc) || 0,
        isActive: act === "true",
      };
    });
}

const READ_PROFILES_AS = `    set activeIdx to 0
    try
      set activeIdx to index of active profile
    end try
    set profOut to ""
    repeat with p in every profile
      set idx to index of p
      set nm to name of p
      set tc to count of every tab of p
      set act to (idx is activeIdx) as text
      set profOut to profOut & (idx as text) & US & nm & US & (tc as text) & US & act & RS
    end repeat`;

const READ_BULK_TABS_AS = `    set tabsOut to ""
    if targetProf is not missing value and (count of every tab of targetProf) > 0 then
      set idList to id of every tab of targetProf
      set tiList to title of every tab of targetProf
      set urList to URL of every tab of targetProf
      set piList to isPinned of every tab of targetProf
      set foList to isFocused of every tab of targetProf
      set loList to loading of every tab of targetProf
      set oldDelims to AppleScript's text item delimiters
      set AppleScript's text item delimiters to US
      set tabsOut to (idList as text) & RS & (tiList as text) & RS & (urList as text) & RS & (piList as text) & RS & (foList as text) & RS & (loList as text)
      set AppleScript's text item delimiters to oldDelims
    end if`;

export async function listProfiles(): Promise<LiveProfile[]> {
  const out = await runReadScript(`
set US to (ASCII character 31)
set RS to (ASCII character 30)
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
${READ_PROFILES_AS}
    return profOut
  end tell
end tell`);

  return parseProfiles(out);
}

async function listProfileTabsRaw(profileIndex: number): Promise<string> {
  return runReadScript(
    `
set US to (ASCII character 31)
set RS to (ASCII character 30)
set wantedIdx to (system attribute "DIA_ARG_PROFILE_INDEX") as integer
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
    set targetProf to profile wantedIdx
${READ_BULK_TABS_AS}
    return tabsOut
  end tell
end tell`,
    { PROFILE_INDEX: String(profileIndex) },
  );
}

/** Fetches tabs in bulk per profile to avoid mid-loop index shifts. */
export async function listTabs(profileIndex?: number, knownProfiles?: LiveProfile[]): Promise<LiveTab[]> {
  const profiles = knownProfiles ?? (await listProfiles());
  const targets =
    profileIndex !== undefined
      ? [resolveProfile(profiles, profileIndex)]
      : profiles;

  const tabs: LiveTab[] = [];
  for (const p of targets) {
    if (p.tabCount === 0) continue;
    const raw = await listProfileTabsRaw(p.index);
    tabs.push(...parseBulkTabs(raw, p.index, p.name));
  }
  return tabs;
}

/** Reads all profiles, the active profile, and its bulk tab list in a single AppleScript call. */
export async function getActiveProfileState(): Promise<{
  profiles: LiveProfile[];
  activeProfile: LiveProfile | null;
  tabs: LiveTab[];
}> {
  const out = await runReadScript(`
set US to (ASCII character 31)
set RS to (ASCII character 30)
set GS to (ASCII character 29)
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
${READ_PROFILES_AS}
    set targetProf to missing value
    if activeIdx > 0 then
      set targetProf to profile activeIdx
    else if (count of every profile) > 0 then
      set targetProf to profile 1
    end if
${READ_BULK_TABS_AS}
    return profOut & GS & tabsOut
  end tell
end tell`);

  const [profRaw = "", tabsRaw = ""] = out.split(GS);
  const profiles = parseProfiles(profRaw);
  const activeProfile = profiles.find((p) => p.isActive) ?? profiles[0] ?? null;
  const tabs = activeProfile ? parseBulkTabs(tabsRaw, activeProfile.index, activeProfile.name) : [];
  return { profiles, activeProfile, tabs };
}

export async function getTabIds(profileIndex: number): Promise<string[]> {
  const out = await runReadScript(
    `
set US to (ASCII character 31)
set wantedIdx to (system attribute "DIA_ARG_PROFILE_INDEX") as integer
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
    set p to profile wantedIdx
    if (count of every tab of p) is 0 then return ""
    set idList to id of every tab of p
    set oldDelims to AppleScript's text item delimiters
    set AppleScript's text item delimiters to US
    set resultText to idList as text
    set AppleScript's text item delimiters to oldDelims
    return resultText
  end tell
end tell`,
    { PROFILE_INDEX: String(profileIndex) },
  );
  return out ? out.split(US).filter(Boolean) : [];
}

/**
 * Opens a URL in the target profile (or active profile) and returns the resulting tab id.
 * Diffs the tab id set before and after creation so insertion position never matters.
 */
export async function openUrl(
  url: string,
  opts: { profileIndex?: number; focus?: boolean } = {},
): Promise<string> {
  const targetIdx = opts.profileIndex ?? (await getWindowState()).activeProfileIndex;
  if (!targetIdx) throw new Error("No active profile found in front Dia window.");

  const before = new Set(await getTabIds(targetIdx));

  await runScript(
    `
set theURL to system attribute "DIA_ARG_URL"
set targetIdx to (system attribute "DIA_ARG_PROFILE_INDEX") as integer
tell application "Dia"
  tell front window
    tell profile targetIdx
      make new tab with properties {URL:theURL}
    end tell
  end tell
end tell`,
    { URL: url, PROFILE_INDEX: String(targetIdx) },
  );

  let id: string | undefined;
  for (let attempt = 0; attempt < 10 && !id; attempt += 1) {
    await delay(150);
    const afterIds = await getTabIds(targetIdx);
    id = afterIds.find((tid) => !before.has(tid));
  }

  if (!id) {
    const existing = (await listTabs(targetIdx)).find((t) => !before.has(t.id) && t.url === url);
    if (!existing) throw new Error(`Opened ${url} in profile ${targetIdx} but could not identify the resulting tab.`);
    id = existing.id;
  }

  if (opts.focus) await focusTab(id);
  return id;
}

async function runOnTab(
  tabId: string,
  actionSnippet: string,
  extraArgs: Record<string, string> = {},
  retryWindowRace = false,
): Promise<string> {
  const exec = retryWindowRace ? runReadScript : runScript;
  return exec(
    `
set wanted to system attribute "DIA_ARG_TAB_ID"
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
    repeat with p in every profile
      set t to missing value
      try
        set t to first tab of p whose id is wanted
      end try
      if t is not missing value then
        ${actionSnippet}
      end if
    end repeat
  end tell
end tell
return ""`,
    { ...extraArgs, TAB_ID: tabId },
  );
}

export async function getTabPinned(tabId: string): Promise<boolean | null> {
  const out = await runOnTab(tabId, `return (isPinned of t) as text`, {}, true);
  const trimmed = out.trim();
  return trimmed ? trimmed === "true" : null;
}

export async function closeTabs(
  tabIds: string[],
  profileIndex?: number,
): Promise<{ closed: string[]; pinned: string[]; missing: string[] }> {
  const unique = [...new Set(tabIds.map((id) => String(id || "").trim()).filter(Boolean))];
  if (unique.length === 0) return { closed: [], pinned: [], missing: [] };

  const out = await runScript(
    `
set US to (ASCII character 31)
set RS to (ASCII character 30)
set rawIds to system attribute "DIA_ARG_TAB_IDS"
set targetIdx to (system attribute "DIA_ARG_PROFILE_INDEX") as integer
set oldDelims to AppleScript's text item delimiters
set AppleScript's text item delimiters to US
set wantedIds to text items of rawIds
set AppleScript's text item delimiters to oldDelims
tell application "Dia"
  if (count of windows) is 0 then error "Dia has no open windows."
  tell front window
    if targetIdx > 0 then
      set searchProfiles to {profile targetIdx}
    else
      set searchProfiles to every profile
    end if
    set outText to ""
    repeat with w in wantedIds
      set wanted to w as text
      if wanted is not "" then
        set foundTab to missing value
        repeat with p in searchProfiles
          try
            set foundTab to first tab of p whose id is wanted
            exit repeat
          end try
        end repeat
        if foundTab is missing value then
          set tag to "missing:" & wanted
        else if isPinned of foundTab then
          set tag to "pinned:" & wanted
        else
          close foundTab
          set tag to "closed:" & wanted
        end if
        if outText is "" then
          set outText to tag
        else
          set outText to outText & RS & tag
        end if
      end if
    end repeat
    return outText
  end tell
end tell`,
    {
      TAB_IDS: unique.join(US),
      PROFILE_INDEX: String(Number.isInteger(profileIndex) && profileIndex! > 0 ? profileIndex : 0),
    },
  );

  const closed: string[] = [];
  const pinned: string[] = [];
  const missing: string[] = [];
  for (const part of out ? out.split(RS) : []) {
    if (part.startsWith("closed:")) closed.push(part.slice(7));
    else if (part.startsWith("pinned:")) pinned.push(part.slice(7));
    else if (part.startsWith("missing:")) missing.push(part.slice(8));
  }
  return { closed, pinned, missing };
}

export async function moveTabToProfile(tabId: string, destProfileIndex: number): Promise<void> {
  const out = await runOnTab(
    tabId,
    `set destIdx to (system attribute "DIA_ARG_DEST_INDEX") as integer
move t to profile destIdx
return "ok"`,
    { DEST_INDEX: String(destProfileIndex) },
  );
  if (out.trim() !== "ok") throw new Error(`Tab ${tabId} not found in front window.`);
}

export async function focusProfile(profileIndex: number): Promise<void> {
  await runScript(
    `
set targetIdx to (system attribute "DIA_ARG_PROFILE_INDEX") as integer
tell application "Dia"
  tell front window
    tell profile targetIdx to focus
  end tell
end tell`,
    { PROFILE_INDEX: String(profileIndex) },
  );
}

export async function focusTab(tabId: string): Promise<void> {
  const out = await runOnTab(tabId, `tell t to focus\nreturn "ok"`);
  if (out.trim() !== "ok") throw new Error(`Tab ${tabId} not found in front window.`);
}

export async function setTabLayout(layout: TabLayout): Promise<void> {
  await runScript(
    `
set lay to system attribute "DIA_ARG_LAYOUT"
tell application "Dia"
  set tab layout of front window to lay
end tell`,
    { LAYOUT: layout },
  );
}

export async function executeJs(tabId: string, javascript: string): Promise<string> {
  const out = await runOnTab(
    tabId,
    `set js to system attribute "DIA_ARG_JS"
set res to execute t javascript js
if res is missing value then return "ok:"
return "ok:" & (res as text)`,
    { JS: javascript },
  );
  if (!out.startsWith("ok:")) throw new Error(`Tab ${tabId} not found in front window.`);
  return out.slice(3);
}
