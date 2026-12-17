import {
  createStallController,
  DEFAULT_STALL_TIMEOUT_MS,
  filterPlanAgainstLiveTabs,
  formatUsageSummary,
  runClaudeAgent,
} from "./agent.js";
import {
  buildChatPayload,
  CLAUDE_MODEL_PRESETS,
  isLoopbackHost,
  normalizeSettings,
  parseProseBlocks,
  parseSseLines,
  resolveProvider,
} from "./api.js";
import {
  addMemoryFact,
  DEFAULT_SKILLS,
  deleteThread,
  detectTriggerToken,
  expandSkillPrompt,
  filterMentionCandidates,
  filterSkillCandidates,
  MEMORY_STORAGE_KEY,
  mergeSkills,
  normalizeMemory,
  PENDING_PROMPT_KEY,
  replaceTriggerToken,
  SKILLS_STORAGE_KEY,
  THREADS_STORAGE_KEY,
  upsertThread,
} from "./dia-features.js";
import { createExtensionLogger } from "./logger.js";
import {
  analyzeSidebar,
  compactUrlForAi,
  isAuthRedirectUrl,
  parseOrganizePlan,
  unwrapAuthRedirectUrl,
} from "./organizer.js";
import {
  lockStoredVault,
  redactSecret,
  scrubLegacyPlaintextKey,
  unlockStoredVault,
} from "./vault.js";

const log = createExtensionLogger("sidepanel");
const agentLog = createExtensionLogger("agent");

const els = {
  chatTabBtn: document.getElementById("chatTabBtn"),
  organizeTabBtn: document.getElementById("organizeTabBtn"),
  chatView: document.getElementById("chatView"),
  organizeView: document.getElementById("organizeView"),
  pagePill: document.getElementById("pagePill"),
  profileBadge: document.getElementById("profileBadge"),
  threadSelect: document.getElementById("threadSelect"),
  newChatBtn: document.getElementById("newChatBtn"),
  lockBtn: document.getElementById("lockBtn"),
  settingsBtn: document.getElementById("settingsBtn"),
  clearBtn: document.getElementById("clearBtn"),
  unlockBar: document.getElementById("unlockBar"),
  unlockPassInput: document.getElementById("unlockPassInput"),
  unlockBtn: document.getElementById("unlockBtn"),
  unlockStatus: document.getElementById("unlockStatus"),
  setupBar: document.getElementById("setupBar"),
  setupSettingsBtn: document.getElementById("setupSettingsBtn"),
  emptyHero: document.getElementById("emptyHero"),
  heroSubtitle: document.getElementById("heroSubtitle"),
  chatScroll: document.getElementById("chatScroll"),
  messages: document.getElementById("messages"),
  autocompletePopover: document.getElementById("autocompletePopover"),
  attachedPills: document.getElementById("attachedPills"),
  includeText: document.getElementById("includeText"),
  includeScreenshot: document.getElementById("includeScreenshot"),
  includeSidebar: document.getElementById("includeSidebar"),
  webSearchToggleWrap: document.getElementById("webSearchToggleWrap"),
  includeWebSearch: document.getElementById("includeWebSearch"),
  modelQuickSelect: document.getElementById("modelQuickSelect"),
  aiOrganizeChip: document.getElementById("aiOrganizeChip"),
  promptInput: document.getElementById("promptInput"),
  sendBtn: document.getElementById("sendBtn"),
  orgStats: document.getElementById("orgStats"),
  undoOrgBtn: document.getElementById("undoOrgBtn"),
  orgRefreshBtn: document.getElementById("orgRefreshBtn"),
  aiPlanBtn: document.getElementById("aiPlanBtn"),
  organizeStatus: document.getElementById("organizeStatus"),
  organizeBody: document.getElementById("organizeBody"),
};

let settings = normalizeSettings(null);
let isVaultUnlocked = false;
let hasLockedVault = false;
let keyMode = "";
let nativeHostAvailable = false;
let history = [];
let activeAbort = null;
let sending = false;
let currentView = "chat";
let orgScanSeq = 0;
let activeTabId = null;
let orgActionBusy = false;
let activeCardUndoBtn = null;
let latestSidebarTabs = [];
let applyInFlightCount = 0;
let pagePillTimer = 0;
let profileBadgeTimer = 0;
let allSkills = [...DEFAULT_SKILLS];
let userMemory = normalizeMemory(null);
let savedThreads = [];
let activeThreadId = `thread-${Date.now()}`;
let attachedTabs = [];
let attachedSources = [];
let acState = null;
let mentionTabCache = [];
let pendingPromptBusy = false;

function syncEmptyHero() {
  if (!els.emptyHero) return;
  els.emptyHero.classList.toggle("hidden", els.messages.children.length > 0);
}

function renderAttachedPills() {
  if (!els.attachedPills) return;
  els.attachedPills.textContent = "";
  const hasAny = attachedTabs.length > 0 || attachedSources.length > 0;
  els.attachedPills.classList.toggle("hidden", !hasAny);
  if (!hasAny) return;

  for (const src of attachedSources) {
    const pill = document.createElement("span");
    pill.className = "attach-pill";
    const lbl = document.createElement("span");
    lbl.textContent = src === "history" ? "@History" : "@Bookmarks";
    const rm = document.createElement("button");
    rm.type = "button";
    rm.title = "Remove";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      attachedSources = attachedSources.filter((s) => s !== src);
      renderAttachedPills();
    });
    pill.appendChild(lbl);
    pill.appendChild(rm);
    els.attachedPills.appendChild(pill);
  }

  for (const tab of attachedTabs) {
    const pill = document.createElement("span");
    pill.className = "attach-pill";
    pill.title = tab.url || tab.title;
    const lbl = document.createElement("span");
    lbl.textContent = `@${tab.title || `Tab #${tab.id}`}`;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.title = "Remove";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      attachedTabs = attachedTabs.filter((t) => t.id !== tab.id);
      renderAttachedPills();
    });
    pill.appendChild(lbl);
    pill.appendChild(rm);
    els.attachedPills.appendChild(pill);
  }
}

function appendWebSources(parentEl, webSources) {
  if (!Array.isArray(webSources) || webSources.length === 0) return;
  const box = document.createElement("div");
  box.className = "citations";
  for (const src of webSources) {
    if (!src?.url || !/^https?:\/\//i.test(src.url)) continue;
    const a = document.createElement("a");
    a.className = "citation-pill";
    a.href = src.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    let host = src.url;
    try {
      host = new URL(src.url).hostname.replace(/^www\./, "");
    } catch {
      // Fallback to raw URL.
    }
    a.textContent = src.title && src.title !== src.url ? `${src.title} (${host})` : host;
    a.title = src.url;
    box.appendChild(a);
  }
  if (box.childNodes.length > 0) {
    parentEl.appendChild(box);
  }
}

function attachCopyAction(msgEl, getPlainText) {
  const bar = document.createElement("div");
  bar.className = "msg-actions";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "msg-copy-btn";
  btn.textContent = "Copy";
  btn.addEventListener("click", async () => {
    const txt = String(getPlainText() || "").trim();
    if (!txt) return;
    await navigator.clipboard?.writeText(txt).catch(() => {});
    btn.textContent = "Copied";
    setTimeout(() => {
      btn.textContent = "Copy";
    }, 1200);
  });
  bar.appendChild(btn);
  msgEl.appendChild(bar);
}

function isNearBottom(el = els.chatScroll) {
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48;
}

function scrollChatToBottom() {
  if (els.chatScroll) {
    els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
  }
}

function resizePromptInput() {
  if (!els.promptInput) return;
  els.promptInput.style.height = "auto";
  els.promptInput.style.height = `${Math.min(els.promptInput.scrollHeight, 150)}px`;
}

function appendBoldAndText(container, text) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  for (const part of parts) {
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 5) {
      const strong = document.createElement("strong");
      strong.textContent = part.slice(2, -2);
      container.appendChild(strong);
    } else if (part) {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function appendInlineText(container, line) {
  const parts = line.split(/(`[^`]+`)/g);
  for (const part of parts) {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      const code = document.createElement("code");
      code.textContent = part.slice(1, -1);
      container.appendChild(code);
    } else if (part) {
      appendBoldAndText(container, part);
    }
  }
}

function renderProseSegment(el, prose) {
  for (const block of parseProseBlocks(prose)) {
    if (block.type === "heading") {
      const h = document.createElement(block.level <= 3 ? "h3" : "h4");
      appendInlineText(h, block.text);
      el.appendChild(h);
    } else if (block.type === "quote") {
      const bq = document.createElement("blockquote");
      appendInlineText(bq, block.text);
      el.appendChild(bq);
    } else if (block.type === "ul" || block.type === "ol") {
      const list = document.createElement(block.type);
      for (const item of block.items) {
        const li = document.createElement("li");
        appendInlineText(li, item);
        list.appendChild(li);
      }
      el.appendChild(list);
    } else if (block.type === "p") {
      const p = document.createElement("p");
      block.lines.forEach((l, idx) => {
        if (idx > 0) p.appendChild(document.createElement("br"));
        appendInlineText(p, l);
      });
      el.appendChild(p);
    }
  }
}

/** Renders markdown-lite text using safe DOM nodes (never innerHTML). */
function renderMessageContent(el, text) {
  el.textContent = "";
  const segments = String(text || "").split(/```/);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (i % 2 === 1) {
      const firstNewline = seg.indexOf("\n");
      const codeBody = firstNewline >= 0 ? seg.slice(firstNewline + 1) : seg;
      const pre = document.createElement("pre");
      pre.textContent = codeBody.replace(/\n$/, "");
      el.appendChild(pre);
    } else if (seg.trim()) {
      renderProseSegment(el, seg.trim());
    }
  }
  if (el.childNodes.length === 0) {
    el.textContent = text;
  }
}

const MAX_CHAT_DOM_MESSAGES = 40;

function addMessage(role, text, isError = false) {
  const stick = role === "user" || isNearBottom(els.chatScroll);
  const div = document.createElement("div");
  div.className = `msg ${role}${isError ? " error" : ""}`;
  renderMessageContent(div, text);
  els.messages.appendChild(div);
  while (els.messages.children.length > MAX_CHAT_DOM_MESSAGES) {
    els.messages.firstElementChild?.remove();
  }
  syncEmptyHero();
  if (stick) {
    scrollChatToBottom();
  }
  return div;
}

function syncModelQuickSelect() {
  const isClaude = resolveProvider(settings) === "anthropic";
  els.modelQuickSelect.classList.toggle("hidden", !isClaude);
  els.webSearchToggleWrap?.classList.toggle("hidden", !isClaude);
  if (!isClaude) return;
  const known = CLAUDE_MODEL_PRESETS.some((p) => p.id === settings.model);
  els.modelQuickSelect.textContent = "";
  for (const preset of CLAUDE_MODEL_PRESETS) {
    const opt = document.createElement("option");
    opt.value = preset.id;
    opt.textContent = preset.label;
    els.modelQuickSelect.appendChild(opt);
  }
  if (!known && settings.model) {
    const custom = document.createElement("option");
    custom.value = settings.model;
    custom.textContent = settings.model;
    els.modelQuickSelect.appendChild(custom);
  }
  els.modelQuickSelect.value = settings.model;
}

async function refreshNativeStatus() {
  const res = await chrome.runtime.sendMessage({ type: "NATIVE_HOST_CALL", action: "ping" }).catch(() => null);
  nativeHostAvailable = Boolean(res?.ok);
}

async function refreshUndoButton() {
  const res = await chrome.runtime.sendMessage({ type: "GET_UNDO_STATE" }).catch(() => null);
  els.undoOrgBtn.classList.toggle("hidden", !res?.canUndo);
}

function endpointRequiresKey(baseUrl) {
  try {
    return !isLoopbackHost(new URL(String(baseUrl || "")).hostname);
  } catch {
    return true;
  }
}

async function loadSettings() {
  const [cleanSettings, stored, session] = await Promise.all([
    scrubLegacyPlaintextKey(),
    chrome.storage.local.get([
      "diaAgentKeyVault",
      "diaAgentKeyMode",
      SKILLS_STORAGE_KEY,
      MEMORY_STORAGE_KEY,
      THREADS_STORAGE_KEY,
    ]),
    chrome.storage.session.get(["diaAgentUnlockedKey"]),
  ]);
  const { diaAgentKeyVault, diaAgentKeyMode } = stored || {};
  allSkills = mergeSkills(stored?.[SKILLS_STORAGE_KEY]);
  userMemory = normalizeMemory(stored?.[MEMORY_STORAGE_KEY]);
  if (Array.isArray(stored?.[THREADS_STORAGE_KEY])) {
    savedThreads = stored[THREADS_STORAGE_KEY];
    renderThreadSelector();
  }
  settings = normalizeSettings(cleanSettings);
  syncModelQuickSelect();

  keyMode = diaAgentKeyMode === "keychain" ? "keychain" : "";
  hasLockedVault = Boolean(diaAgentKeyVault?.vault);
  isVaultUnlocked = Boolean(session?.diaAgentUnlockedKey);

  const showUnlock = hasLockedVault && !isVaultUnlocked && keyMode !== "keychain";
  const showSetup =
    !hasLockedVault && !isVaultUnlocked && keyMode !== "keychain" && endpointRequiresKey(settings.baseUrl);
  els.unlockBar.classList.toggle("hidden", !showUnlock);
  els.setupBar.classList.toggle("hidden", !showSetup);
  els.lockBtn.classList.toggle("hidden", !isVaultUnlocked);
}

async function unlockInline() {
  if (els.unlockBtn.disabled) return;
  els.unlockBtn.disabled = true;
  els.unlockStatus.textContent = "";
  els.unlockStatus.classList.remove("error-text");
  try {
    const pass = els.unlockPassInput.value;
    await unlockStoredVault(pass);
    els.unlockPassInput.value = "";
    await loadSettings();
  } catch (err) {
    els.unlockStatus.classList.add("error-text");
    els.unlockStatus.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    els.unlockBtn.disabled = false;
  }
}

async function lockVault() {
  await lockStoredVault();
  els.unlockPassInput.value = "";
  await loadSettings();
}

async function fetchPageContext(includeText, includeScreenshot, tabId) {
  return chrome.runtime.sendMessage({
    type: "GET_PAGE_CONTEXT",
    includeText,
    includeScreenshot,
    maxChars: settings.maxChars,
    ...(Number.isInteger(tabId) && tabId > 0 ? { tabId } : {}),
  });
}

async function fetchTabContent(tabId, maxChars = 4000) {
  return chrome.runtime.sendMessage({
    type: "GET_TAB_CONTENT",
    tabId,
    maxChars,
  });
}

function updateProfileBadge(raw) {
  if (!els.profileBadge) return;
  const name = raw?.targetProfile?.name || raw?.activeProfile?.name || "";
  if (!raw?.profileScoped || !name) {
    els.profileBadge.classList.add("hidden");
    els.profileBadge.textContent = "";
    return;
  }
  els.profileBadge.textContent = `Active: ${name}`;
  els.profileBadge.title = `Scoped to Dia profile: ${name}`;
  els.profileBadge.classList.remove("hidden");
}

async function refreshProfileBadge() {
  if (!nativeHostAvailable || !els.profileBadge || applyInFlightCount > 0) return;
  const res = await chrome.runtime
    .sendMessage({ type: "NATIVE_HOST_CALL", action: "dia_list_profiles" })
    .catch(() => null);
  const profiles = Array.isArray(res?.profiles) ? res.profiles : [];
  const active = profiles.find((p) => p.isActive) ?? profiles[0] ?? null;
  if (!active?.name) {
    els.profileBadge.classList.add("hidden");
    els.profileBadge.textContent = "";
    return;
  }
  els.profileBadge.textContent = `Active: ${active.name}`;
  els.profileBadge.title = `Scoped to Dia profile: ${active.name}`;
  els.profileBadge.classList.remove("hidden");
}

async function fetchSidebarAnalysis(opts = {}) {
  const raw = await chrome.runtime.sendMessage({
    type: "GET_SIDEBAR_STATE",
    ...(opts.expandAll ? { expandAll: true } : {}),
  });
  updateProfileBadge(raw);
  const tabs = Array.isArray(raw?.tabs) ? raw.tabs : [];
  latestSidebarTabs = tabs;
  const groups = Array.isArray(raw?.groups) ? raw.groups : [];
  return {
    tabs,
    groups,
    tabGroupsSupported: Boolean(raw?.tabGroupsSupported),
    profileScoped: Boolean(raw?.profileScoped),
    activeProfile: raw?.activeProfile || null,
    targetProfile: raw?.targetProfile || null,
    analysis: analyzeSidebar(tabs, groups, { treeSkeleton: raw?.treeSkeleton }),
  };
}

function buildTabMeta(payload, metaSource) {
  const ids = new Set();
  if (Number.isInteger(payload?.focusTabId)) ids.add(payload.focusTabId);
  for (const id of payload?.closeIds || []) ids.add(id);
  for (const id of payload?.pinIds || []) ids.add(id);
  for (const id of payload?.unpinIds || []) ids.add(id);
  for (const id of payload?.ungroupIds || []) ids.add(id);
  for (const r of payload?.renameTabs || []) {
    if (Number.isInteger(r?.tabId)) ids.add(r.tabId);
  }
  for (const g of payload?.createGroups || []) {
    for (const id of g?.tabIds || []) ids.add(id);
  }
  const tabMeta = {};
  for (const id of ids) {
    const t = metaSource?.get(id);
    if (!t) continue;
    tabMeta[id] = {
      ...(t.diaId ? { diaId: t.diaId } : {}),
      url: t.url || "",
      title: t.title || "",
      pinned: Boolean(t.pinned),
      nativeOnly: Boolean(t.nativeOnly),
    };
  }
  return tabMeta;
}

async function applyActions(payload, tabsById) {
  const needsNative =
    Boolean(payload?.createGroups?.length) ||
    Boolean(payload?.ungroupIds?.length) ||
    Boolean(payload?.renameTabs?.length);
  const metaSource = tabsById || new Map(latestSidebarTabs.map((t) => [t.id, t]));
  const tabMeta = buildTabMeta(payload, metaSource);
  const touchesNativeOnly = Object.values(tabMeta).some((m) => m.nativeOnly);
  const autoSnapshot =
    nativeHostAvailable && ((payload?.closeIds?.length || 0) >= 5 || touchesNativeOnly);
  const targetProfile = payload?.profile;
  applyInFlightCount += 1;
  try {
    return await chrome.runtime
      .sendMessage({
        type: "APPLY_SIDEBAR_ACTIONS",
        ...payload,
        ...(Object.keys(tabMeta).length > 0 ? { tabMeta } : {}),
        ...(autoSnapshot ? { autoSnapshot: true } : {}),
        ...(targetProfile && targetProfile !== "active" ? { profile: targetProfile } : {}),
        ...(nativeHostAvailable && (needsNative || touchesNativeOnly) ? { useNativeGroups: true } : {}),
      })
      .catch((err) => ({
        applied: [],
        errors: [err instanceof Error ? err.message : String(err)],
        canUndo: false,
      }));
  } finally {
    applyInFlightCount -= 1;
  }
}

function showOrganizeBanner(text, kind = "ok") {
  els.organizeStatus.textContent = text;
  els.organizeStatus.className = `banner ${kind}`;
}

function makeButton(label, onClick, className = "icon-btn") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

function makeRow(title, subtitle, actions, onTitleClick) {
  const row = document.createElement("div");
  row.className = "org-row";

  const info = document.createElement("div");
  info.className = "org-row-info";

  const titleEl = document.createElement(onTitleClick ? "button" : "div");
  if (onTitleClick) titleEl.type = "button";
  titleEl.className = `org-row-title${onTitleClick ? " clickable" : ""}`;
  titleEl.textContent = title;
  if (onTitleClick) titleEl.addEventListener("click", onTitleClick);

  const subEl = document.createElement("div");
  subEl.className = "org-row-sub";
  subEl.textContent = subtitle;

  info.appendChild(titleEl);
  info.appendChild(subEl);

  const actionBox = document.createElement("div");
  actionBox.className = "org-row-actions";
  for (const btn of actions) actionBox.appendChild(btn);

  row.appendChild(info);
  row.appendChild(actionBox);
  return row;
}

async function runOrgAction(payload, tabsById) {
  if (orgActionBusy) return;
  orgActionBusy = true;
  try {
    const res = await applyActions(payload, tabsById);
    if (res?.errors?.length) {
      showOrganizeBanner(
        `${res.applied?.length ? `Applied (${res.applied.join(", ")}). ` : ""}Errors: ${res.errors.join("; ")}`,
        "error",
      );
    } else {
      showOrganizeBanner(`Applied: ${(res?.applied || []).join(", ") || "done"}`, "ok");
    }
    await refreshUndoButton();
    await refreshOrganizeView();
  } finally {
    orgActionBusy = false;
  }
}

async function runUndoOrg() {
  els.undoOrgBtn.disabled = true;
  try {
    const res = await chrome.runtime
      .sendMessage({ type: "UNDO_SIDEBAR_ACTIONS" })
      .catch((err) => ({ undone: [], errors: [err instanceof Error ? err.message : String(err)] }));
    if (res?.errors?.length) {
      showOrganizeBanner(
        `${res.undone?.length ? `Undone (${res.undone.join(", ")}). ` : ""}Errors: ${res.errors.join("; ")}`,
        "error",
      );
    } else {
      showOrganizeBanner(`Undone: ${(res?.undone || []).join(", ") || "done"}`, "ok");
    }
    await refreshUndoButton();
    await refreshOrganizeView();
  } finally {
    els.undoOrgBtn.disabled = false;
  }
}

async function refreshOrganizeView() {
  const seq = ++orgScanSeq;
  els.orgStats.textContent = "Scanning sidebar…";
  try {
    const { tabs, analysis, tabGroupsSupported, profileScoped, targetProfile } = await fetchSidebarAnalysis();
    if (seq !== orgScanSeq) return;
    const tabsById = new Map(tabs.map((t) => [t.id, t]));
    const { stats, duplicates, clusters, stale } = analysis;
    const scopePrefix = profileScoped && targetProfile?.name
      ? `[${targetProfile.name}] `
      : nativeHostAvailable
        ? ""
        : "[All profiles] ";
    els.orgStats.textContent =
      `${scopePrefix}${stats.total} tabs (${stats.live ?? stats.total} live · ${stats.pinned} pinned) · ${stats.groups} groups · ${stats.duplicateTabs} dupes · ${stats.stale} stale` +
      (tabGroupsSupported ? "" : " · tabGroups API unavailable");

    els.organizeBody.textContent = "";

    // Duplicates section
    const dupSec = document.createElement("div");
    dupSec.className = "org-section";
    const dupHead = document.createElement("div");
    dupHead.className = "org-section-head";
    const dupTitle = document.createElement("span");
    dupTitle.className = "org-section-title";
    dupTitle.textContent = `Duplicates (${duplicates.length})`;
    dupHead.appendChild(dupTitle);
    if (duplicates.length > 0) {
      const allCloseIds = duplicates.flatMap((d) => d.closeIds);
      dupHead.appendChild(
        makeButton(
          `Close all (${allCloseIds.length})`,
          () => runOrgAction({ closeIds: allCloseIds }, tabsById),
          "icon-btn danger-btn",
        ),
      );
    }
    dupSec.appendChild(dupHead);

    if (duplicates.length === 0) {
      const empty = document.createElement("div");
      empty.className = "status-text";
      empty.textContent = "No duplicate tabs found.";
      dupSec.appendChild(empty);
    } else {
      for (const dup of duplicates) {
        dupSec.appendChild(
          makeRow(
            dup.title,
            `${dup.count}× · ${compactUrlForAi(dup.normalizedUrl, 72)} (keeps 1, closes ${dup.closeIds.length})`,
            [
              makeButton("Focus", () => applyActions({ focusTabId: dup.keepId }, tabsById)),
              makeButton(
                `Close ${dup.closeIds.length}`,
                () => runOrgAction({ closeIds: dup.closeIds }, tabsById),
                "icon-btn danger-btn",
              ),
            ],
          ),
        );
      }
    }
    els.organizeBody.appendChild(dupSec);

    // Domain clusters section
    const clusterSec = document.createElement("div");
    clusterSec.className = "org-section";
    const clusterHead = document.createElement("div");
    clusterHead.className = "org-section-head";
    const clusterTitle = document.createElement("span");
    clusterTitle.className = "org-section-title";
    clusterTitle.textContent = `Domain clusters (${clusters.length})`;
    clusterHead.appendChild(clusterTitle);
    clusterSec.appendChild(clusterHead);

    const clusterHint = document.createElement("div");
    clusterHint.className = "status-text";
    clusterHint.textContent = "For URL-aware folders and nested Parent > Subfolder hierarchy, run AI Organize.";
    clusterSec.appendChild(clusterHint);

    if (clusters.length === 0) {
      const empty = document.createElement("div");
      empty.className = "status-text";
      empty.textContent = "No unpinned domains with 3+ tabs.";
      clusterSec.appendChild(empty);
    } else {
      for (const cluster of clusters) {
        const liveClusterIds = cluster.tabIds.filter((id) => !tabsById.get(id)?.nativeOnly);
        const actions = [];
        if (liveClusterIds.length > 0) {
          actions.push(
            makeButton(
              liveClusterIds.length < cluster.count ? `Group (${liveClusterIds.length})` : "Group",
              () => runOrgAction({ createGroups: [{ title: cluster.host, tabIds: liveClusterIds }] }, tabsById),
            ),
          );
        }
        actions.push(
          makeButton(
            `Close ${cluster.count}`,
            () => runOrgAction({ closeIds: cluster.tabIds }, tabsById),
            "icon-btn danger-btn",
          ),
        );
        clusterSec.appendChild(
          makeRow(
            `${cluster.host} (${cluster.count} tabs)`,
            (cluster.sampleUrls?.length ? cluster.sampleUrls : cluster.sampleTitles).join(" · "),
            actions,
          ),
        );
      }
    }
    els.organizeBody.appendChild(clusterSec);

    // Stale tabs section
    const staleSec = document.createElement("div");
    staleSec.className = "org-section";
    const staleHead = document.createElement("div");
    staleHead.className = "org-section-head";
    const staleTitle = document.createElement("span");
    staleTitle.className = "org-section-title";
    staleTitle.textContent = `Stale tabs 14d+ (${stale.length})`;
    staleHead.appendChild(staleTitle);
    if (stale.length > 0) {
      staleHead.appendChild(
        makeButton(
          `Close all (${stale.length})`,
          () => runOrgAction({ closeIds: stale.map((s) => s.id) }, tabsById),
          "icon-btn danger-btn",
        ),
      );
    }
    staleSec.appendChild(staleHead);

    if (stale.length === 0) {
      const empty = document.createElement("div");
      empty.className = "status-text";
      empty.textContent = "No unpinned tabs inactive for 14+ days.";
      staleSec.appendChild(empty);
    } else {
      for (const tab of stale.slice(0, 50)) {
        const visits = tabsById.get(tab.id)?.visitCount;
        staleSec.appendChild(
          makeRow(
            tab.title,
            `${tab.daysAgo}d inactive${typeof visits === "number" ? ` · ${visits} visit${visits === 1 ? "" : "s"}` : ""} · ${tab.url}`,
            [makeButton("Close", () => runOrgAction({ closeIds: [tab.id] }, tabsById), "icon-btn danger-btn")],
            () => applyActions({ focusTabId: tab.id }, tabsById),
          ),
        );
      }
    }
    els.organizeBody.appendChild(staleSec);
  } catch (err) {
    showOrganizeBanner(err instanceof Error ? err.message : String(err), "error");
  }
}

function switchView(view) {
  currentView = view;
  const isChat = view === "chat";
  els.chatView.classList.toggle("hidden", !isChat);
  els.organizeView.classList.toggle("hidden", isChat);
  els.chatTabBtn.classList.toggle("active", isChat);
  els.organizeTabBtn.classList.toggle("active", !isChat);
  els.chatTabBtn.setAttribute("aria-selected", String(isChat));
  els.organizeTabBtn.setAttribute("aria-selected", String(!isChat));
  els.clearBtn.classList.toggle("hidden", !isChat);
  if (!isChat) {
    refreshUndoButton();
    refreshOrganizeView();
  }
}

function formatPlanHistorySummary(plan) {
  if (!plan) return "";
  const parts = [];
  if (plan.groups?.length) {
    parts.push(`groups: ${plan.groups.map((g) => `"${g.title}" [${g.tabIds.join(",")}]`).join(", ")}`);
  }
  if (plan.pin?.length) parts.push(`pin: [${plan.pin.join(",")}]`);
  if (plan.unpin?.length) parts.push(`unpin: [${plan.unpin.join(",")}]`);
  if (plan.ungroup?.length) parts.push(`ungroup: [${plan.ungroup.join(",")}]`);
  if (plan.rename?.length) {
    parts.push(`rename: ${plan.rename.map((r) => `${r.tabId}->"${r.title}"`).join(", ")}`);
  }
  if (plan.close?.length) parts.push(`close: [${plan.close.map((c) => c.tabId).join(",")}]`);
  return `[Proposed plan — ${parts.join("; ")}]`;
}

function attachPlanCard(parentMsgEl, plan, tabsById, planProfile = "active") {
  const card = document.createElement("div");
  card.className = "plan-card";

  const title = document.createElement("div");
  title.className = "plan-title";
  title.textContent = plan.summary || "Proposed Sidebar Plan";
  card.appendChild(title);

  const header = document.createElement("div");
  header.className = "plan-header";
  const metaSpan = document.createElement("span");
  metaSpan.className = "status-text";
  const bulkBtns = document.createElement("div");
  bulkBtns.className = "plan-bulk-btns";
  header.appendChild(metaSpan);
  header.appendChild(bulkBtns);

  const itemsBox = document.createElement("div");
  itemsBox.className = "plan-items";

  const checks = [];
  let applyBtn = null;
  const updateApplyLabel = () => {
    if (!applyBtn) return;
    const count = checks.filter((c) => c.cb.checked).length;
    applyBtn.textContent = count > 0 ? `Apply selected (${count})` : "Select actions";
    applyBtn.disabled = count === 0;
  };

  bulkBtns.appendChild(
    makeButton("All", () => {
      for (const c of checks) {
        if (!c.cb.disabled) c.cb.checked = true;
      }
      updateApplyLabel();
    }),
  );
  bulkBtns.appendChild(
    makeButton("None", () => {
      for (const c of checks) {
        if (!c.cb.disabled) c.cb.checked = false;
      }
      updateApplyLabel();
    }),
  );

  const shortLabel = (s, max = 72) => {
    const clean = String(s || "");
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };

  function addPlanRow(text, entry, defaultChecked = true, isDanger = false, tooltip = "", container = itemsBox) {
    const label = document.createElement("label");
    label.className = `plan-item${isDanger ? " danger" : ""}`;
    if (tooltip) label.title = tooltip;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = defaultChecked;
    cb.addEventListener("change", updateApplyLabel);
    const span = document.createElement("span");
    span.textContent = text;
    label.appendChild(cb);
    label.appendChild(span);
    container.appendChild(label);
    checks.push({ cb, span, ...entry });
  }

  const planTabMeta = new Map();
  const trackPlanTab = (id) => {
    const t = tabsById.get(id);
    if (t && !planTabMeta.has(id)) planTabMeta.set(id, t);
  };

  const titleCounts = new Map();
  const countPlanIds = [
    ...plan.groups.flatMap((g) => g.tabIds),
    ...plan.pin,
    ...plan.unpin,
    ...(plan.ungroup || []),
    ...(plan.rename || []).map((r) => r.tabId),
    ...plan.close.map((c) => c.tabId),
  ];
  for (const id of new Set(countPlanIds)) {
    const key = String(tabsById.get(id)?.title || "").trim().toLowerCase();
    if (key) titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
  }
  const tabLabelWithUrl = (id, titleMax = 32) => {
    const t = tabsById.get(id);
    const title = t?.title || `#${id}`;
    const cUrl = t?.url ? compactUrlForAi(t.url, 48) : "";
    const dupCount = titleCounts.get(String(t?.title || "").trim().toLowerCase()) || 0;
    return dupCount > 1 && cUrl ? `${shortLabel(title, titleMax)} (${cUrl})` : shortLabel(title, titleMax);
  };
  const tabTooltip = (id, extra = "") => {
    const t = tabsById.get(id);
    const base = t?.title || `Tab #${id}`;
    const cUrl = t?.url ? compactUrlForAi(t.url, 96) : "";
    return `${base}${cUrl ? ` (${cUrl})` : ""}${extra ? ` — ${extra}` : ""}`;
  };

  let groupCount = 0;
  let groupedTabsTotal = 0;
  for (const grp of plan.groups) {
    const validIds = grp.tabIds.filter((id) => tabsById.has(id));
    if (validIds.length === 0) continue;
    for (const id of validIds) trackPlanTab(id);
    groupCount += 1;
    groupedTabsTotal += validIds.length;
    const fullNames = validIds.map((id) => tabTooltip(id)).join("\n");
    const sampleNames = validIds.slice(0, 3).map((id) => tabLabelWithUrl(id, 32)).join(", ");
    addPlanRow(
      `Group "${grp.title}" (${validIds.length} tabs: ${sampleNames})`,
      { kind: "group", grp: { title: grp.title, tabIds: validIds } },
      true,
      false,
      fullNames,
    );
  }

  let pinCount = 0;
  for (const id of plan.pin) {
    const tab = tabsById.get(id);
    if (!tab || tab.pinned) continue;
    trackPlanTab(id);
    pinCount += 1;
    addPlanRow(`Move to Pinned: ${tabLabelWithUrl(id, 52)}`, { kind: "pin", id }, true, false, tabTooltip(id));
  }

  for (const id of plan.unpin) {
    const tab = tabsById.get(id);
    if (!tab || !tab.pinned) continue;
    trackPlanTab(id);
    pinCount += 1;
    addPlanRow(`Unpin: ${tabLabelWithUrl(id, 52)}`, { kind: "unpin", id }, true, false, tabTooltip(id));
  }

  for (const id of plan.ungroup || []) {
    const tab = tabsById.get(id);
    if (!tab || tab.pinned) continue;
    trackPlanTab(id);
    addPlanRow(`Ungroup: ${tabLabelWithUrl(id, 52)}`, { kind: "ungroup", id }, true, false, tabTooltip(id));
  }

  for (const item of plan.rename || []) {
    const tab = tabsById.get(item.tabId);
    if (!tab) continue;
    trackPlanTab(item.tabId);
    const oldTitle = tab.title || `Tab #${item.tabId}`;
    addPlanRow(
      `Rename: "${shortLabel(oldTitle, 28)}" → "${item.title}"`,
      { kind: "rename", item: { tabId: item.tabId, title: item.title } },
      true,
      false,
      tabTooltip(item.tabId, `rename to "${item.title}"`),
    );
  }

  const validCloses = [];
  for (const item of plan.close) {
    const tab = tabsById.get(item.tabId);
    if (!tab) continue;
    trackPlanTab(item.tabId);
    validCloses.push({ item, tab });
  }

  let closeContainer = itemsBox;
  if (validCloses.length > 12) {
    const details = document.createElement("details");
    details.className = "plan-close-group";
    const summary = document.createElement("summary");
    summary.textContent = `Closes (${validCloses.length}) — checked, click to expand`;
    details.appendChild(summary);
    itemsBox.appendChild(details);
    closeContainer = details;
  }

  for (const { item, tab } of validCloses) {
    const isPinned = Boolean(tab.pinned);
    const isAuthBounce = isAuthRedirectUrl(tab.url);
    const intended = (isAuthBounce && (unwrapAuthRedirectUrl(tab.url) || tab.lastRealUrl)) || "";
    const intendedCompact = intended ? compactUrlForAi(intended, 48) : "";
    const rawTitle = tab.title || `Tab #${item.tabId}`;
    const cUrl = tab.url ? compactUrlForAi(tab.url, 48) : "";
    const full = `${tabTooltip(item.tabId, item.reason || "")}${intendedCompact ? ` → ${intendedCompact}` : ""}`;
    addPlanRow(
      `Close: ${shortLabel(rawTitle, 44)}${cUrl ? ` · ${cUrl}` : ""}${intendedCompact ? ` → ${intendedCompact}` : ""}${
        item.reason ? ` — ${item.reason}` : ""
      }${isPinned ? " (pinned — unchecked)" : isAuthBounce ? " (auth redirect — unchecked)" : ""}`,
      { kind: "close", id: item.tabId },
      !isPinned && !isAuthBounce,
      true,
      full,
      closeContainer,
    );
  }

  if (checks.length === 0) return;

  const breakdown = [];
  if (groupCount > 0) breakdown.push(`${groupCount} group${groupCount === 1 ? "" : "s"} (${groupedTabsTotal} tabs)`);
  if (validCloses.length > 0) breakdown.push(`${validCloses.length} close${validCloses.length === 1 ? "" : "s"}`);
  if (pinCount > 0) breakdown.push(`${pinCount} pin${pinCount === 1 ? "" : "s"}`);
  metaSpan.textContent = breakdown.join(" · ");
  card.appendChild(header);
  card.appendChild(itemsBox);

  const footer = document.createElement("div");
  footer.className = "plan-footer";
  const status = document.createElement("span");
  status.className = "status-text";

  applyBtn = makeButton(
    "Apply selected",
    async () => {
      const selectedCount = checks.filter((c) => c.cb.checked).length;
      if (selectedCount === 0) {
        updateApplyLabel();
        return;
      }
      applyBtn.disabled = true;
      const createGroups = checks
        .filter((c) => c.kind === "group" && c.cb.checked)
        .map((c) => c.grp);
      const pinIds = checks.filter((c) => c.kind === "pin" && c.cb.checked).map((c) => c.id);
      const unpinIds = checks.filter((c) => c.kind === "unpin" && c.cb.checked).map((c) => c.id);
      const ungroupIds = checks.filter((c) => c.kind === "ungroup" && c.cb.checked).map((c) => c.id);
      const renameTabs = checks.filter((c) => c.kind === "rename" && c.cb.checked).map((c) => c.item);
      const closeIds = checks.filter((c) => c.kind === "close" && c.cb.checked).map((c) => c.id);

      const res = await applyActions(
        {
          createGroups,
          pinIds,
          unpinIds,
          ungroupIds,
          renameTabs,
          closeIds,
          ...(planProfile && planProfile !== "active" ? { profile: planProfile } : {}),
        },
        planTabMeta,
      );
      const snapNote = res?.snapshotName ? ` (Snapshot: ${res.snapshotName})` : "";
      const cleanApply = !res?.errors?.length;
      if (cleanApply) {
        status.textContent = `Done: ${(res?.applied || []).join(", ")}${snapNote}`;
        for (const c of checks) c.cb.disabled = true;
        planTabMeta.clear();
        card.classList.add("applied");
        applyBtn.textContent = "Applied";
      } else {
        const closedSet = new Set(res?.closedIds || []);
        const pinnedSet = new Set(res?.pinnedIds || []);
        const unpinnedSet = new Set(res?.unpinnedIds || []);
        const ungroupedSet = new Set(res?.ungroupedIds || []);
        const renamedSet = new Set(res?.renamedIds || []);
        const groupedSet = new Set(res?.groupedTabIds || []);
        for (const c of checks) {
          if (!c.cb.checked) continue;
          let done = false;
          if (c.kind === "group") {
            const beforeLen = c.grp.tabIds.length;
            c.grp.tabIds = c.grp.tabIds.filter((id) => !groupedSet.has(id) && !closedSet.has(id));
            done = c.grp.tabIds.length === 0;
            if (!done && c.grp.tabIds.length < beforeLen && c.span) {
              c.span.textContent = `Group "${c.grp.title}" (${c.grp.tabIds.length} remaining)`;
            }
          } else {
            done =
              (c.kind === "close" && closedSet.has(c.id)) ||
              (c.kind === "pin" && pinnedSet.has(c.id)) ||
              (c.kind === "unpin" && unpinnedSet.has(c.id)) ||
              (c.kind === "ungroup" && ungroupedSet.has(c.id)) ||
              (c.kind === "rename" && renamedSet.has(c.item.tabId));
          }
          if (done) {
            c.cb.checked = false;
            c.cb.disabled = true;
          }
        }
        status.textContent = `${
          res?.applied?.length ? `Applied (${res.applied.join(", ")}). ` : ""
        }Issues: ${res.errors.join("; ")}${snapNote}`;
        updateApplyLabel();
      }

      if (res?.canUndo) {
        if (activeCardUndoBtn) {
          activeCardUndoBtn.remove();
          activeCardUndoBtn = null;
        }
        const undoBtn = makeButton("Undo", async () => {
          undoBtn.disabled = true;
          const undoRes = await chrome.runtime
            .sendMessage({ type: "UNDO_SIDEBAR_ACTIONS" })
            .catch((err) => ({ undone: [], errors: [err instanceof Error ? err.message : String(err)] }));
          status.textContent = undoRes?.errors?.length
            ? `Undo partial: ${undoRes.errors.join("; ")}`
            : `Undone: ${(undoRes?.undone || []).join(", ") || "done"}`;
          const remaining = Number(undoRes?.remainingClosed) || 0;
          if (remaining > 0) {
            undoBtn.disabled = false;
            undoBtn.textContent = `Undo next (${remaining})`;
          } else {
            undoBtn.remove();
            if (activeCardUndoBtn === undoBtn) activeCardUndoBtn = null;
          }
          refreshUndoButton();
        });
        activeCardUndoBtn = undoBtn;
        footer.insertBefore(undoBtn, status);
      }
      refreshUndoButton();
    },
    "primary-btn",
  );
  updateApplyLabel();

  footer.appendChild(applyBtn);
  footer.appendChild(status);
  card.appendChild(footer);
  parentMsgEl.appendChild(card);
}

async function refreshPagePill() {
  try {
    const ctx = await fetchPageContext(false, false);
    activeTabId = Number.isInteger(ctx?.tabId) ? ctx.tabId : null;
    els.pagePill.textContent = ctx?.title ? `${ctx.title} — ${ctx.url}` : "No active tab";
    els.pagePill.title = ctx?.url || "";
    if (els.heroSubtitle && ctx?.title) {
      els.heroSubtitle.textContent = `On ${ctx.title.slice(0, 64)}${ctx.title.length > 64 ? "…" : ""}`;
    }
  } catch {
    activeTabId = null;
    els.pagePill.textContent = "Unable to read active tab";
  }
}

function renderThreadSelector() {
  if (!els.threadSelect) return;
  const curVal = activeThreadId;
  els.threadSelect.textContent = "";
  const exists = savedThreads.some((t) => t.id === curVal);
  if (!exists) {
    const curOpt = document.createElement("option");
    curOpt.value = curVal;
    curOpt.textContent = "New thread";
    els.threadSelect.appendChild(curOpt);
  }
  for (const t of savedThreads) {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = t.title || "Untitled";
    els.threadSelect.appendChild(opt);
  }
  els.threadSelect.value = curVal;
}

async function persistCurrentThread(titleHint, webSources) {
  if (history.length === 0) return;
  const existing = savedThreads.find((t) => t.id === activeThreadId);
  const existingMsgs = Array.isArray(existing?.messages) ? existing.messages : [];
  const nextMsgs = history.map((m, idx) => {
    const isLastAssistant = idx === history.length - 1 && m.role === "assistant";
    const prior = existingMsgs[idx];
    const sources = isLastAssistant && webSources?.length ? webSources : prior?.webSources;
    return {
      role: m.role,
      content: m.content,
      ...(Array.isArray(sources) && sources.length > 0 ? { webSources: sources } : {}),
    };
  });
  savedThreads = upsertThread(savedThreads, {
    id: activeThreadId,
    title: existing?.title || titleHint,
    updatedAt: Date.now(),
    messages: nextMsgs,
  });
  renderThreadSelector();
  await chrome.storage.local.set({ [THREADS_STORAGE_KEY]: savedThreads }).catch(() => {});
}

function loadThreadById(id) {
  activeAbort?.abort();
  const found = savedThreads.find((t) => t.id === id);
  els.messages.textContent = "";
  if (!found) {
    activeThreadId = id || `thread-${Date.now()}`;
    history = [];
    syncEmptyHero();
    renderThreadSelector();
    return;
  }
  activeThreadId = found.id;
  history = (found.messages || []).map((m) => ({ role: m.role, content: m.content }));
  for (const m of found.messages || []) {
    const msgEl = addMessage(m.role, m.content);
    if (m.role === "assistant") {
      appendWebSources(msgEl, m.webSources);
      attachCopyAction(msgEl, () => m.content);
    }
  }
  syncEmptyHero();
  renderThreadSelector();
}

function startNewThread() {
  activeAbort?.abort();
  activeThreadId = `thread-${Date.now()}`;
  history = [];
  attachedTabs = [];
  attachedSources = [];
  renderAttachedPills();
  els.messages.textContent = "";
  syncEmptyHero();
  renderThreadSelector();
}

function createStreamRenderer(targetEl) {
  let latestText = "";
  let rafId = 0;
  return {
    schedule(text) {
      latestText = text;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const stick = isNearBottom(els.chatScroll);
        renderMessageContent(targetEl, latestText);
        if (stick) scrollChatToBottom();
      });
    },
    flush(text) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      const stick = isNearBottom(els.chatScroll);
      renderMessageContent(targetEl, text);
      if (stick) scrollChatToBottom();
    },
    cancel() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
  };
}

function setBusy(busy) {
  els.sendBtn.textContent = busy ? "■" : "↑";
  els.sendBtn.title = busy ? "Stop" : "Send (Enter)";
  els.sendBtn.classList.toggle("stop", busy);
  els.aiPlanBtn.disabled = busy;
  for (const chip of document.querySelectorAll(".chip")) {
    chip.disabled = busy;
  }
}

async function sendPrompt(overridePrompt, opts = {}) {
  if (sending || activeAbort) return;

  const rawInput = (overridePrompt ?? els.promptInput.value).trim();
  if (!rawInput) return;
  closeAutocomplete();

  const expanded = expandSkillPrompt(rawInput, allSkills);
  const prompt = expanded.expandedPrompt;
  const organizeMode = Boolean(opts.organizeMode || expanded.organizeMode);

  sending = true;
  let assistantEl = null;
  let bodyEl = null;
  const turnT0 = Date.now();
  const turnMentionedTabs = [...attachedTabs];
  const turnMentionedSources = [...attachedSources];

  try {
    const includeText = opts.includeText ?? els.includeText.checked;
    const includeScreenshot = opts.includeScreenshot ?? els.includeScreenshot.checked;
    const includeSidebar = Boolean(opts.includeSidebar ?? els.includeSidebar.checked) || organizeMode;
    const enableWebSearch = Boolean(els.includeWebSearch?.checked);
    const turnTabId = activeTabId;

    const { diaAgentUnlockedKey } = await chrome.storage.session.get(["diaAgentUnlockedKey"]);
    let activeApiKey = typeof diaAgentUnlockedKey === "string" ? diaAgentUnlockedKey : "";

    if (!activeApiKey && keyMode === "keychain" && nativeHostAvailable) {
      const kc = await chrome.runtime.sendMessage({ type: "NATIVE_HOST_CALL", action: "keychain_get" }).catch(() => null);
      if (kc?.ok && kc.apiKey) {
        activeApiKey = kc.apiKey;
        await chrome.storage.session.set({ diaAgentUnlockedKey: activeApiKey, diaAgentKeyHint: kc.keyHint || "" });
      }
    }

    if (hasLockedVault && !activeApiKey) {
      addMessage(
        "assistant",
        "API key vault is locked. Enter your passphrase above or open Settings to unlock.",
        true,
      );
      els.unlockPassInput?.focus();
      return;
    }

    if (!activeApiKey && endpointRequiresKey(settings.baseUrl)) {
      els.setupBar.classList.remove("hidden");
      addMessage(
        "assistant",
        "No API key configured yet. Click Open Settings above to add your API key.",
        true,
      );
      return;
    }

    if (!overridePrompt) {
      els.promptInput.value = "";
      resizePromptInput();
    }
    const attachmentLabels = [
      ...turnMentionedSources.map((s) => (s === "history" ? "@History" : "@Bookmarks")),
      ...turnMentionedTabs.map((t) => `@${(t.title || `Tab #${t.id}`).slice(0, 32)}`),
    ];
    const displayPrompt =
      attachmentLabels.length > 0 ? `${rawInput}\n[${attachmentLabels.join(" · ")}]` : rawInput;
    addMessage("user", displayPrompt);
    attachedTabs = [];
    attachedSources = [];
    renderAttachedPills();

    if (activeApiKey) {
      chrome.runtime.sendMessage({ type: "TOUCH_VAULT_ACTIVITY" }).catch(() => {});
    }

    assistantEl = addMessage("assistant", "…");
    bodyEl = assistantEl;
    activeAbort = new AbortController();
    setBusy(true);
    const provider = resolveProvider(settings);
    log.info("chat_turn_start", {
      provider,
      model: settings.model,
      includeText,
      includeScreenshot,
      includeSidebar,
      organizeMode,
      enableWebSearch,
      mentions: turnMentionedTabs.length + turnMentionedSources.length,
    });

    if (provider === "anthropic") {
      assistantEl.textContent = "";
      const traceEl = document.createElement("div");
      traceEl.className = "tool-trace hidden";
      bodyEl = document.createElement("div");
      bodyEl.className = "msg-body";
      bodyEl.textContent = "Thinking…";
      assistantEl.appendChild(traceEl);
      assistantEl.appendChild(bodyEl);

      const pillById = new Map();
      const updateToolPill = ({ id, name, status, detail }) => {
        const stick = isNearBottom(els.chatScroll);
        traceEl.classList.remove("hidden");
        let pill = pillById.get(id);
        if (!pill) {
          pill = document.createElement("span");
          pillById.set(id, pill);
          traceEl.appendChild(pill);
        }
        pill.className = `tool-pill ${status}`;
        const label = detail ? `${name}: ${detail}` : `${name}…`;
        pill.textContent = status === "error" ? `! ${label}` : status === "done" ? `✓ ${label}` : `⋯ ${label}`;
        if (stick) scrollChatToBottom();
      };

      const streamUi = createStreamRenderer(bodyEl);

      let agentResult;
      try {
        agentResult = await runClaudeAgent({
          settings,
          apiKey: activeApiKey,
          history,
          prompt,
          hints: {
            includeText,
            includeScreenshot,
            includeSidebar,
            organizeMode,
            enableWebSearch,
            mentionedTabs: turnMentionedTabs,
            mentionedSources: turnMentionedSources,
          },
          memory: userMemory,
          tabId: turnTabId,
          nativeHostAvailable,
          executors: {
            getPageContext: ({ includeText: t, includeScreenshot: s, tabId: reqTabId }) =>
              fetchPageContext(t, s, reqTabId ?? turnTabId),
            getTabContent: ({ tabId, maxChars }) => fetchTabContent(tabId, maxChars),
            getSidebarAnalysis: fetchSidebarAnalysis,
            callNativeHost: (action, payload) =>
              chrome.runtime
                .sendMessage({ type: "NATIVE_HOST_CALL", action, payload })
                .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) })),
            rememberFact: async (fact) => {
              userMemory = addMemoryFact(userMemory, fact);
              await chrome.storage.local.set({ [MEMORY_STORAGE_KEY]: userMemory });
            },
          },
          onText: streamUi.schedule,
          onToolEvent: updateToolPill,
          onDebug: (ev) => {
            const level = ev?.level || "debug";
            agentLog[level](ev.event, ev.detail, ev.ms);
          },
          signal: activeAbort.signal,
        });
      } finally {
        streamUi.cancel();
      }

      if (agentResult.text) {
        streamUi.flush(agentResult.text);
      } else {
        bodyEl.textContent = agentResult.proposedPlan ? "" : "(empty response)";
      }

      const stickSources = isNearBottom(els.chatScroll);
      appendWebSources(assistantEl, agentResult.webSources);
      if (stickSources && agentResult.webSources?.length) scrollChatToBottom();

      if (agentResult.proposedPlan && Array.isArray(agentResult.sidebarTabs)) {
        const stick = isNearBottom(els.chatScroll);
        const tabsById = new Map(agentResult.sidebarTabs.map((t) => [t.id, t]));
        attachPlanCard(
          assistantEl,
          agentResult.proposedPlan,
          tabsById,
          agentResult.targetProfile?.index ?? "active",
        );
        if (stick) scrollChatToBottom();
      }

      const usageText = formatUsageSummary(agentResult.usage, agentResult.steps, settings.model);
      if (usageText) {
        const stick = isNearBottom(els.chatScroll);
        const usageEl = document.createElement("div");
        usageEl.className = "usage-meta";
        usageEl.textContent = usageText;
        assistantEl.appendChild(usageEl);
        if (stick) scrollChatToBottom();
      }
      if (agentResult.text) {
        attachCopyAction(assistantEl, () => agentResult.text);
      }

      const planNote = formatPlanHistorySummary(agentResult.proposedPlan);
      const assistantHistory = [agentResult.text, planNote].filter(Boolean).join("\n\n");
      history.push({ role: "user", content: rawInput });
      history.push({ role: "assistant", content: assistantHistory || "(proposed sidebar plan)" });
      if (history.length > 20) history = history.slice(-20);
      await persistCurrentThread(rawInput, agentResult.webSources);
      log.info(
        "chat_turn_done",
        {
          provider: "anthropic",
          steps: agentResult.steps,
          hasPlan: Boolean(agentResult.proposedPlan),
          truncated: Boolean(agentResult.truncated),
          usage: agentResult.usage,
        },
        Date.now() - turnT0,
      );
    } else {
      const pageContext =
        includeText || includeScreenshot
          ? await fetchPageContext(includeText, includeScreenshot, turnTabId)
          : undefined;

      if (includeScreenshot && pageContext?.screenshotError) {
        addMessage("assistant", `Screenshot warning: ${pageContext.screenshotError}`, true);
      }

      const mentionedTabBlocks = [];
      for (const mTab of turnMentionedTabs.slice(0, 5)) {
        if (mTab.nativeOnly) {
          mentionedTabBlocks.push(`Mentioned unloaded tab "${mTab.title}" (${mTab.url})`);
          continue;
        }
        const tCtx = await fetchTabContent(mTab.id, 4000).catch(() => null);
        if (tCtx) {
          mentionedTabBlocks.push(
            `Mentioned tab: ${tCtx.title || mTab.title} (${tCtx.url || mTab.url})\n${tCtx.text || tCtx.contextNote || ""}`,
          );
        }
      }

      let sidebarState = null;
      if (includeSidebar) {
        sidebarState = await fetchSidebarAnalysis();
      }

      const { url, headers, body } = buildChatPayload({
        settings: { ...settings, apiKey: activeApiKey },
        history,
        prompt,
        pageContext,
        sidebarContext: sidebarState?.analysis.compactForAi,
        mentionedTabBlocks,
        memory: userMemory,
        includeText,
        includeScreenshot,
        includeSidebar,
        organizeMode,
      });

      const watchdog = createStallController(activeAbort.signal, DEFAULT_STALL_TIMEOUT_MS);
      let fullReply = "";
      let openAiPlan = null;

      try {
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: watchdog.signal,
        });

        if (!response.ok) {
          const errBody = redactSecret(await response.text().catch(() => ""), activeApiKey);
          throw new Error(`HTTP ${response.status}: ${errBody.slice(0, 300) || response.statusText}`);
        }

        const contentType = response.headers.get("content-type") || "";

        if (contentType.includes("text/event-stream") && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let carry = "";
          const streamUi = createStreamRenderer(assistantEl);

          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              watchdog.bump();
              const parsed = parseSseLines(decoder.decode(value, { stream: true }), carry);
              carry = parsed.carry;
              if (parsed.deltas.length > 0) {
                fullReply += parsed.deltas.join("");
                streamUi.schedule(fullReply);
              }
              if (parsed.done) break;
            }

            const tail = parseSseLines(decoder.decode() + "\n", carry);
            if (tail.deltas.length > 0) {
              fullReply += tail.deltas.join("");
            }
            streamUi.flush(fullReply);
          } finally {
            streamUi.cancel();
            reader.cancel().catch(() => {});
          }
        } else {
          const json = await response.json();
          fullReply = json?.choices?.[0]?.message?.content || "";
          renderMessageContent(assistantEl, fullReply || "(empty response)");
        }
      } catch (err) {
        if (watchdog.isTimedOut()) {
          throw new Error("Request timed out (no response data).");
        }
        throw err;
      } finally {
        watchdog.cleanup();
      }

      if (sidebarState) {
        openAiPlan = filterPlanAgainstLiveTabs(parseOrganizePlan(fullReply), sidebarState.tabs || []);
        if (openAiPlan) {
          const stick = isNearBottom(els.chatScroll);
          const tabsById = new Map(sidebarState.tabs.map((t) => [t.id, t]));
          attachPlanCard(
            assistantEl,
            openAiPlan,
            tabsById,
            sidebarState.targetProfile?.index ?? "active",
          );
          if (stick) scrollChatToBottom();
        }
      }

      if (fullReply) {
        attachCopyAction(assistantEl, () => fullReply);
      }
      const planNote = formatPlanHistorySummary(openAiPlan);
      const assistantHistory = [fullReply, planNote].filter(Boolean).join("\n\n");
      history.push({ role: "user", content: rawInput });
      history.push({ role: "assistant", content: assistantHistory || fullReply });
      if (history.length > 20) history = history.slice(-20);
      await persistCurrentThread(rawInput);
    }
  } catch (err) {
    if (!assistantEl) {
      assistantEl = addMessage("assistant", err instanceof Error ? err.message : String(err), true);
      return;
    }
    if (err instanceof DOMException && err.name === "AbortError") {
      log.warn("chat_turn_aborted", undefined, Date.now() - turnT0);
      if (bodyEl.textContent === "…" || bodyEl.textContent === "Thinking…") {
        bodyEl.textContent = "[stopped]";
      } else {
        const stoppedEl = document.createElement("p");
        stoppedEl.className = "status-text";
        stoppedEl.textContent = "[stopped]";
        bodyEl.appendChild(stoppedEl);
      }
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("chat_turn_error", { error: msg }, Date.now() - turnT0);
      assistantEl.classList.add("error");
      bodyEl.textContent = msg;
    }
  } finally {
    sending = false;
    activeAbort = null;
    setBusy(false);
  }
}

function closeAutocomplete() {
  acState = null;
  if (els.autocompletePopover) {
    els.autocompletePopover.classList.add("hidden");
    els.autocompletePopover.textContent = "";
  }
}

function selectAutocompleteItem(item) {
  if (!acState || !item) return;
  const curVal = els.promptInput.value;
  if (acState.kind === "/") {
    const { text, cursorPos } = replaceTriggerToken(curVal, acState.start, acState.end, `/${item.slug}`);
    els.promptInput.value = text;
    els.promptInput.setSelectionRange(cursorPos, cursorPos);
  } else {
    const { text, cursorPos } = replaceTriggerToken(curVal, acState.start, acState.end, "");
    els.promptInput.value = text;
    els.promptInput.setSelectionRange(cursorPos, cursorPos);
    if (item.kind === "source") {
      if (!attachedSources.includes(item.id)) attachedSources.push(item.id);
    } else if (attachedTabs.length < 5 && !attachedTabs.some((t) => t.id === item.id)) {
      attachedTabs.push({ id: item.id, title: item.title, url: item.url, nativeOnly: Boolean(item.nativeOnly) });
    }
    renderAttachedPills();
  }
  closeAutocomplete();
  resizePromptInput();
  els.promptInput.focus();
}

function renderAutocomplete() {
  if (!els.autocompletePopover || !acState || acState.items.length === 0) {
    closeAutocomplete();
    return;
  }
  els.autocompletePopover.textContent = "";
  acState.items.forEach((item, idx) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `ac-item${idx === acState.selectedIdx ? " active" : ""}`;
    row.setAttribute("role", "option");
    const t = document.createElement("span");
    t.className = "ac-title";
    t.textContent = acState.kind === "/" ? item.label : item.label || item.title;
    const d = document.createElement("span");
    d.className = "ac-detail";
    d.textContent = acState.kind === "/" ? item.description : item.detail;
    row.appendChild(t);
    row.appendChild(d);
    row.addEventListener("mousedown", (e) => {
      e.preventDefault();
      selectAutocompleteItem(item);
    });
    els.autocompletePopover.appendChild(row);
  });
  els.autocompletePopover.classList.remove("hidden");
}

async function ensureMentionTabs() {
  if (latestSidebarTabs.length > 0) {
    mentionTabCache = latestSidebarTabs;
    return mentionTabCache;
  }
  if (mentionTabCache.length > 0) return mentionTabCache;
  try {
    mentionTabCache = await chrome.tabs.query({ currentWindow: true });
  } catch {
    mentionTabCache = [];
  }
  return mentionTabCache;
}

async function refreshAutocomplete() {
  const token = detectTriggerToken(els.promptInput.value, els.promptInput.selectionStart);
  if (!token) {
    closeAutocomplete();
    return;
  }
  let activeToken = token;
  let items = [];
  if (token.kind === "/") {
    items = filterSkillCandidates(allSkills, token.query);
  } else {
    const tabs = await ensureMentionTabs();
    const stillHere = detectTriggerToken(els.promptInput.value, els.promptInput.selectionStart);
    if (!stillHere || stillHere.kind !== "@") return;
    activeToken = stillHere;
    items = filterMentionCandidates(tabs, stillHere.query, nativeHostAvailable);
  }
  if (items.length === 0) {
    closeAutocomplete();
    return;
  }
  acState = { kind: activeToken.kind, start: activeToken.start, end: activeToken.end, items, selectedIdx: 0 };
  renderAutocomplete();
}

async function consumePendingPrompt() {
  if (pendingPromptBusy) return;
  pendingPromptBusy = true;
  try {
    const res = await chrome.storage.session?.get([PENDING_PROMPT_KEY]).catch(() => null);
    const pending = res?.[PENDING_PROMPT_KEY];
    if (!pending || !pending.prompt) return;
    await chrome.storage.session?.remove([PENDING_PROMPT_KEY]).catch(() => {});
    if (Date.now() - (pending.createdAt || 0) > 120_000) return;

    switchView("chat");
    if (pending.includeText !== undefined) els.includeText.checked = Boolean(pending.includeText);

    if (hasLockedVault && !isVaultUnlocked && keyMode !== "keychain") {
      els.promptInput.value = pending.prompt;
      resizePromptInput();
      els.unlockPassInput?.focus();
      return;
    }
    if (pending.autoSend) {
      await sendPrompt(pending.prompt, { includeText: pending.includeText ?? true });
    } else {
      els.promptInput.value = pending.prompt;
      resizePromptInput();
      els.promptInput.focus();
    }
  } finally {
    pendingPromptBusy = false;
  }
}

function triggerAiOrganize() {
  switchView("chat");
  sendPrompt("/organize", { includeText: false, includeScreenshot: false, includeSidebar: true, organizeMode: true });
}

els.chatTabBtn.addEventListener("click", () => switchView("chat"));
els.organizeTabBtn.addEventListener("click", () => switchView("organize"));
els.lockBtn.addEventListener("click", lockVault);
els.unlockBtn.addEventListener("click", unlockInline);
els.unlockPassInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") unlockInline();
});
els.settingsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
els.setupSettingsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
els.undoOrgBtn.addEventListener("click", runUndoOrg);
els.orgRefreshBtn.addEventListener("click", refreshOrganizeView);
els.modelQuickSelect.addEventListener("change", async () => {
  const model = els.modelQuickSelect.value;
  settings = { ...settings, model };
  await chrome.storage.local.set({ diaAgentSettings: settings });
});
els.threadSelect?.addEventListener("change", () => {
  loadThreadById(els.threadSelect.value);
});
els.newChatBtn?.addEventListener("click", startNewThread);
els.aiPlanBtn.addEventListener("click", triggerAiOrganize);
els.aiOrganizeChip.addEventListener("click", triggerAiOrganize);
els.clearBtn.addEventListener("click", async () => {
  const curId = activeThreadId;
  if (savedThreads.some((t) => t.id === curId)) {
    savedThreads = deleteThread(savedThreads, curId);
    await chrome.storage.local.set({ [THREADS_STORAGE_KEY]: savedThreads }).catch(() => {});
  }
  startNewThread();
});
els.sendBtn.addEventListener("click", () => {
  if (activeAbort) {
    activeAbort.abort();
    return;
  }
  sendPrompt();
});
els.promptInput.addEventListener("input", () => {
  resizePromptInput();
  refreshAutocomplete();
});
els.promptInput.addEventListener("blur", () => closeAutocomplete());
els.promptInput.addEventListener("keydown", (e) => {
  if (acState && acState.items.length > 0) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      acState.selectedIdx = (acState.selectedIdx + 1) % acState.items.length;
      renderAutocomplete();
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      acState.selectedIdx = (acState.selectedIdx - 1 + acState.items.length) % acState.items.length;
      renderAutocomplete();
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      e.preventDefault();
      selectAutocompleteItem(acState.items[acState.selectedIdx]);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      closeAutocomplete();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendPrompt();
  }
});

for (const chip of document.querySelectorAll(".chip[data-skill]")) {
  chip.addEventListener("click", () => {
    const slug = chip.getAttribute("data-skill");
    if (slug) sendPrompt(`/${slug}`);
  });
}

chrome.tabs.onActivated.addListener(() => {
  mentionTabCache = [];
  if (applyInFlightCount > 0) return;
  if (pagePillTimer) clearTimeout(pagePillTimer);
  pagePillTimer = setTimeout(() => {
    pagePillTimer = 0;
    if (applyInFlightCount === 0) refreshPagePill();
  }, 250);
  if (nativeHostAvailable) {
    if (profileBadgeTimer) clearTimeout(profileBadgeTimer);
    profileBadgeTimer = setTimeout(() => {
      profileBadgeTimer = 0;
      if (applyInFlightCount === 0) refreshProfileBadge().catch(() => null);
    }, 1500);
  }
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (applyInFlightCount > 0) return;
  if (tab?.active && (changeInfo.status === "complete" || changeInfo.title || changeInfo.url)) {
    if (pagePillTimer) clearTimeout(pagePillTimer);
    pagePillTimer = setTimeout(() => {
      pagePillTimer = 0;
      if (applyInFlightCount === 0) refreshPagePill();
    }, 250);
  }
});

chrome.runtime.onMessage?.addListener((msg) => {
  if (msg?.type === "PENDING_PROMPT_READY") {
    consumePendingPrompt();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (
    (area === "local" &&
      ("diaAgentSettings" in changes ||
        "diaAgentKeyVault" in changes ||
        "diaAgentKeyMode" in changes ||
        SKILLS_STORAGE_KEY in changes ||
        MEMORY_STORAGE_KEY in changes)) ||
    (area === "session" && "diaAgentUnlockedKey" in changes)
  ) {
    loadSettings();
  }
  if (area === "session" && PENDING_PROMPT_KEY in changes && changes[PENDING_PROMPT_KEY].newValue) {
    consumePendingPrompt();
  }
  if (area === "session" && "diaAgentLastUndo" in changes) {
    refreshUndoButton();
    if (!changes.diaAgentLastUndo.newValue && activeCardUndoBtn) {
      activeCardUndoBtn.remove();
      activeCardUndoBtn = null;
    }
  }
});

window.addEventListener("error", (ev) => {
  log.error("sidepanel_uncaught_error", { message: ev?.message || "Uncaught error" });
});
window.addEventListener("unhandledrejection", (ev) => {
  log.error("sidepanel_unhandled_rejection", {
    reason: ev?.reason instanceof Error ? ev.reason.message : String(ev?.reason || "unknown"),
  });
});

await Promise.all([loadSettings(), refreshNativeStatus(), refreshUndoButton()]);
await Promise.all([refreshPagePill(), nativeHostAvailable ? refreshProfileBadge().catch(() => null) : Promise.resolve()]);
syncEmptyHero();
await consumePendingPrompt();
log.debug("sidepanel_ready", { provider: resolveProvider(settings), nativeHostAvailable });
