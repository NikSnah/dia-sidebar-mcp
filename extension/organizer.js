const TRACKING_PARAM_EXACT = new Set([
  "fbclid",
  "gclid",
  "_gl",
  "_ga",
  "fbp",
  "fbc",
  "mc_cid",
  "mc_eid",
  "ref",
  "ref_src",
  "sourceid",
]);

function isTrackingParam(key) {
  const lower = key.toLowerCase();
  return lower.startsWith("utm_") || lower.startsWith("_ga_") || TRACKING_PARAM_EXACT.has(lower);
}

/** Strips tracking query params, sorts remaining params, drops bare trailing '#', lowercases host. */
export function normalizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hostname = parsed.hostname.toLowerCase();
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!isTrackingParam(k)) kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    const out = parsed.toString();
    return !parsed.hash && out.endsWith("#") ? out.slice(0, -1) : out;
  } catch {
    return rawUrl;
  }
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function isHttpUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

const AUTH_HOST_RE = /^(?:signin|login|auth|sso|idp|idpz|accounts)\./i;
const AUTH_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|log-in|sso|saml2?|idp|oauth2?\/authorize|auth\/sign-?in)(?:\/|$)/i;
const RETURN_PARAM_KEYS = [
  "returnto",
  "return_to",
  "redirect_to",
  "redirect_uri",
  "redirect",
  "next",
  "continue",
  "url",
  "target",
  "dest",
  "relaystate",
];

/** Returns true when an HTTP(S) URL looks like an SSO / SAML / session-expired login bounce page. */
export function isAuthRedirectUrl(rawUrl) {
  if (!isHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return AUTH_HOST_RE.test(parsed.hostname) || AUTH_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** Extracts the non-auth destination URL from a login redirect query param (`returnTo`, `redirect_to`, etc.). */
export function unwrapAuthRedirectUrl(rawUrl) {
  if (!isAuthRedirectUrl(rawUrl)) return "";
  try {
    const parsed = new URL(rawUrl);
    const entries = [...parsed.searchParams.entries()];
    for (const keyLower of RETURN_PARAM_KEYS) {
      const match = entries.find(([k]) => k.toLowerCase() === keyLower);
      if (!match) continue;
      const val = String(match[1] || "").trim();
      if (!val) continue;
      let candidate = "";
      if (val.startsWith("/") && !val.startsWith("//")) {
        candidate = new URL(val, parsed.origin).toString();
      } else if (isHttpUrl(val)) {
        candidate = new URL(val).toString();
      }
      if (candidate && !isAuthRedirectUrl(candidate)) {
        return candidate;
      }
    }
  } catch {
    return "";
  }
  return "";
}

function resolveTabAuthInfo(tab) {
  if (!isHttpUrl(tab?.url) || !isAuthRedirectUrl(tab.url)) {
    return { authBounce: false, intendedUrl: "" };
  }
  const unwrapped = unwrapAuthRedirectUrl(tab.url);
  const fallback =
    typeof tab.lastRealUrl === "string" && isHttpUrl(tab.lastRealUrl) && !isAuthRedirectUrl(tab.lastRealUrl)
      ? tab.lastRealUrl
      : "";
  return { authBounce: true, intendedUrl: unwrapped || fallback };
}

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:state|token|access_token|id_token|code|nonce|session|sig|signature|auth|key)$/i;

/** Produces a short, secret-safe URL representation (`host[:port]/path?query#hash`) for AI/UI inspection. */
export function compactUrlForAi(rawUrl, maxLen = 140) {
  const raw = String(rawUrl || "");
  if (!isHttpUrl(raw)) {
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
  }
  try {
    const parsed = new URL(normalizeUrl(raw));
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : "";
    const path = parsed.pathname.replace(/\/+$/, "");

    const queryParts = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) continue;
      const val = v.length > 40 ? `${v.slice(0, 37)}…` : v;
      queryParts.push(val ? `${k}=${val}` : k);
    }
    const query = queryParts.length > 0 ? `?${queryParts.join("&")}` : "";

    let hash = "";
    if (parsed.hash && parsed.hash.length > 1) {
      const keptSegs = parsed.hash
        .slice(1)
        .split("/")
        .filter((seg) => seg.length > 0 && seg.length <= 24);
      if (keptSegs.length > 0) {
        const candidate = `#${keptSegs.join("/")}`;
        if (candidate.length <= 48) hash = candidate;
      }
    }

    const out = `${host}${port}${path}${query}${hash}`;
    return out.length > maxLen ? `${out.slice(0, maxLen - 1)}…` : out;
  } catch {
    return raw.length > maxLen ? `${raw.slice(0, maxLen - 1)}…` : raw;
  }
}

const AUTO_GROUP_RE = /(?:^| > )Group \d+$|\(Unnamed/i;

/** Builds a compact ASCII filesystem directory skeleton (`#id`, `[live]`, URLs, nested folders, loose root tabs). */
export function buildFilesystemSkeleton(tabs = [], groups = []) {
  const groupById = new Map(
    groups.map((g) => [g.id, (g.title || "Untitled").trim() || "Untitled"]),
  );

  const roots = [];
  const nodeByKey = new Map();
  const insertPath = (rawPath, pinned = false) => {
    const segs = String(rawPath || "")
      .split(">")
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, MAX_GROUP_DEPTH);
    if (segs.length === 0) return;
    let parent = null;
    for (let i = 0; i < segs.length; i += 1) {
      const curPath = segs.slice(0, i + 1).join(" > ");
      const key = `${pinned ? "P:" : "U:"}${curPath.toLowerCase()}`;
      let node = nodeByKey.get(key);
      if (!node) {
        node = { path: curPath, name: segs[i], pinned, children: [] };
        nodeByKey.set(key, node);
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
      parent = node;
    }
  };

  for (const g of groups) {
    insertPath((g.title || "Untitled").trim() || "Untitled", Boolean(g.pinned));
  }

  const tabsByPath = new Map();
  const pinnedTabs = [];
  const looseTabs = [];
  let collapsedSpanCount = 0;
  let unlocatedCount = 0;
  // With an AX sidebar scan, only tabs it saw at root are loose; unseen ones are likely in collapsed folders.
  const axScanned = tabs.some((t) => typeof t.isLoose === "boolean");

  for (const t of tabs) {
    if (t.pinned) {
      pinnedTabs.push(t);
      continue;
    }
    const grp = t.groupPath || groupById.get(t.groupId) || "";
    if (grp) {
      insertPath(grp, false);
      const key = grp.toLowerCase();
      const arr = tabsByPath.get(key) ?? [];
      arr.push(t);
      tabsByPath.set(key, arr);
    } else if (Array.isArray(t.collapsedGroupRange) && t.collapsedGroupRange.length > 0) {
      collapsedSpanCount += 1;
    } else if (axScanned && t.isLoose !== true) {
      unlocatedCount += 1;
    } else {
      looseTabs.push(t);
    }
  }

  const fmtTab = (t) => {
    const liveTag = t.liveInWindow ? " [live]" : "";
    const title = String(t.title || "Untitled").slice(0, 40);
    const url = compactUrlForAi(t.url, 56);
    return `#${t.id}${liveTag} ${title} (${url})`;
  };

  const lines = [`Filesystem Skeleton (${tabs.length} tabs · ${roots.length} top-level folders):`];
  if (pinnedTabs.length > 0) {
    lines.push(`├── [Pinned / Favorites] (${pinnedTabs.length})`);
    for (const pt of pinnedTabs.slice(0, 10)) {
      lines.push(`│   ├── ${fmtTab(pt)}`);
    }
  }

  const renderNode = (node, indent, isLast) => {
    const branch = isLast ? "└── " : "├── ";
    const nextIndent = indent + (isLast ? "    " : "│   ");
    const direct = [...(tabsByPath.get(node.path.toLowerCase()) ?? [])].sort(
      (a, b) => Number(Boolean(b.liveInWindow)) - Number(Boolean(a.liveInWindow)),
    );
    const isAuto = AUTO_GROUP_RE.test(node.path);
    const autoNote = isAuto ? " [AUTO-NAMED SHELL — rescue live tabs]" : "";
    const pinNote = node.pinned ? " [pinned folder]" : "";
    lines.push(
      `${indent}${branch}${node.name}/${direct.length > 0 ? ` (${direct.length} tabs)` : ""}${pinNote}${autoNote}`,
    );

    const previewLimit = isAuto || direct.some((t) => t.liveInWindow) ? 10 : 3;
    const shown = direct.slice(0, previewLimit);
    shown.forEach((t, idx) => {
      const lastRow = node.children.length === 0 && idx === shown.length - 1 && direct.length <= shown.length;
      lines.push(`${nextIndent}${lastRow ? "└── " : "├── "}${fmtTab(t)}`);
    });
    if (direct.length > shown.length) {
      lines.push(
        `${nextIndent}${node.children.length > 0 ? "├── " : "└── "}… +${direct.length - shown.length} more tab(s)`,
      );
    }
    node.children.forEach((child, idx) => {
      renderNode(child, nextIndent, idx === node.children.length - 1);
    });
  };

  if (roots.length > 0) {
    lines.push(`├── [Folder Tree]`);
    roots.forEach((r, idx) => renderNode(r, "│   ", idx === roots.length - 1));
  }
  if (collapsedSpanCount > 0) {
    lines.push(`├── [Collapsed-Folder Sleeping Tabs] (${collapsedSpanCount} tabs already filed inside collapsed folders)`);
  }
  if (unlocatedCount > 0) {
    lines.push(`├── [Unlocated Tabs] (${unlocatedCount} tabs not seen in sidebar scan — likely inside collapsed folders, not loose)`);
  }
  lines.push(`└── [Loose Unfiled Root Tabs] (${looseTabs.length} tabs — PRIORITY TO FILE)`);
  const sortedLoose = [...looseTabs].sort(
    (a, b) => Number(Boolean(b.liveInWindow)) - Number(Boolean(a.liveInWindow)),
  );
  for (const lt of sortedLoose.slice(0, 30)) {
    lines.push(`    ├── ${fmtTab(lt)}`);
  }
  if (sortedLoose.length > 30) {
    lines.push(`    └── … +${sortedLoose.length - 30} more loose tab(s)`);
  }
  return lines.join("\n");
}

export function analyzeSidebar(tabs = [], groups = [], opts = {}) {
  const staleDays = opts.staleDays ?? 14;
  const nowMs = opts.nowMs ?? Date.now();
  const cutoffMs = nowMs - staleDays * 86_400_000;

  const groupById = new Map(
    groups.map((g) => [g.id, (g.title || "Untitled").trim() || "Untitled"]),
  );

  const authByTab = new Map(tabs.map((t) => [t, resolveTabAuthInfo(t)]));

  // Duplicates by normalized URL (keeps pinned, then active, then non-auth, then lowest index; never closes pinned)
  const byNorm = new Map();
  for (const tab of tabs) {
    if (!isHttpUrl(tab.url)) continue;
    const info = authByTab.get(tab);
    if (info.authBounce && !info.intendedUrl) continue;
    const norm = normalizeUrl(info.authBounce && info.intendedUrl ? info.intendedUrl : tab.url);
    const list = byNorm.get(norm) ?? [];
    list.push(tab);
    byNorm.set(norm, list);
  }

  const duplicates = [];
  let duplicateTabs = 0;
  for (const [normUrl, group] of byNorm) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
      if (Boolean(b.active) !== Boolean(a.active)) return Number(Boolean(b.active)) - Number(Boolean(a.active));
      const aBounce = Boolean(authByTab.get(a)?.authBounce);
      const bBounce = Boolean(authByTab.get(b)?.authBounce);
      if (aBounce !== bBounce) return Number(aBounce) - Number(bBounce);
      return (a.index ?? 0) - (b.index ?? 0);
    });
    const closeIds = sorted
      .slice(1)
      .filter((t) => !t.pinned)
      .map((t) => t.id)
      .filter((id) => Number.isInteger(id));
    if (closeIds.length === 0) continue;
    duplicateTabs += closeIds.length;
    duplicates.push({
      normalizedUrl: normUrl,
      host: hostOf(normUrl),
      title: sorted[0].title || normUrl,
      keepId: sorted[0].id,
      closeIds,
      count: group.length,
    });
  }

  // Domain clusters: 3+ unpinned HTTP(S) tabs sharing a host
  const byHost = new Map();
  for (const tab of tabs) {
    if (tab.pinned || !isHttpUrl(tab.url)) continue;
    const host = hostOf(tab.url);
    if (!host) continue;
    const list = byHost.get(host) ?? [];
    list.push(tab);
    byHost.set(host, list);
  }
  const clusters = [...byHost.entries()]
    .filter(([, list]) => list.length >= 3)
    .map(([host, list]) => ({
      host,
      count: list.length,
      tabIds: list.map((t) => t.id).filter((id) => Number.isInteger(id)),
      sampleTitles: list.slice(0, 3).map((t) => t.title || t.url),
      sampleUrls: list.slice(0, 3).map((t) => compactUrlForAi(t.url, 80)),
    }))
    .sort((a, b) => b.count - a.count);

  // Stale unpinned tabs via Chrome lastAccessed timestamp
  const stale = [];
  for (const tab of tabs) {
    if (tab.pinned || !isHttpUrl(tab.url)) continue;
    if (typeof tab.lastAccessed !== "number" || tab.lastAccessed >= cutoffMs) continue;
    const daysAgo = Math.floor((nowMs - tab.lastAccessed) / 86_400_000);
    stale.push({
      id: tab.id,
      title: tab.title || tab.url,
      url: tab.url,
      daysAgo,
    });
  }
  stale.sort((a, b) => b.daysAgo - a.daysAgo);

  const pinnedCount = tabs.filter((t) => t.pinned).length;
  const discardedCount = tabs.filter((t) => t.discarded).length;
  const liveCount = tabs.filter((t) => t.liveInWindow).length;
  const pinnedGroups = [];
  const unpinnedGroups = [];
  for (const g of groups) {
    const title = (g.title || "Untitled").trim() || "Untitled";
    if (g.pinned) pinnedGroups.push(title);
    else unpinnedGroups.push(title);
  }
  const genericGroups = [...pinnedGroups, ...unpinnedGroups].filter((title) =>
    AUTO_GROUP_RE.test(title),
  );

  const maxAiTabs = 500;
  const hasLiveMetadata = tabs.some((t) => typeof t.liveInWindow === "boolean");
  const axScanned = tabs.some((t) => typeof t.isLoose === "boolean");
  const aiTabs = tabs.slice(0, maxAiTabs);
  const liveUnpinnedIds = aiTabs
    .filter((t) => Number.isInteger(t.id) && !t.pinned && (hasLiveMetadata ? Boolean(t.liveInWindow) : true))
    .map((t) => t.id);
  const priorityLiveUnpinnedIds = aiTabs
    .filter((t) => {
      if (!Number.isInteger(t.id) || t.pinned) return false;
      const isLive = hasLiveMetadata ? Boolean(t.liveInWindow) : true;
      if (!isLive) return false;
      const grp = t.groupPath || groupById.get(t.groupId) || "";
      if (t.isLoose === true) return true;
      if (!grp && !axScanned && !(Array.isArray(t.collapsedGroupRange) && t.collapsedGroupRange.length > 0)) return true;
      return AUTO_GROUP_RE.test(grp);
    })
    .map((t) => t.id);
  // Sleeping tabs (no MV3 tab, but a Dia id) can be filed too: the native companion moves them by Dia id.
  const fileable = aiTabs.filter(
    (t) => Number.isInteger(t.id) && !t.pinned && (!hasLiveMetadata || t.liveInWindow || Boolean(t.diaId)),
  );
  const fileableUnpinnedIds = fileable.map((t) => t.id);
  const priorityUnpinnedIds = fileable
    .filter((t) => {
      const grp = t.groupPath || groupById.get(t.groupId) || "";
      if (t.isLoose === true) return true;
      if (!grp && !axScanned && !(Array.isArray(t.collapsedGroupRange) && t.collapsedGroupRange.length > 0)) return true;
      return AUTO_GROUP_RE.test(grp);
    })
    .map((t) => t.id);
  const filesystemSkeleton =
    aiTabs.length > 0 || groups.length > 0
      ? buildFilesystemSkeleton(aiTabs, groups)
      : typeof opts.treeSkeleton === "string"
        ? opts.treeSkeleton
        : "";

  const compactForAi = {
    filesystemSkeleton,
    pinnedGroups,
    unpinnedGroups,
    liveUnpinnedIds,
    priorityLiveUnpinnedIds,
    fileableUnpinnedIds,
    priorityUnpinnedIds,
    ...(genericGroups.length > 0 ? { genericGroups } : {}),
    groups: groups.map((g) => ({
      id: g.id,
      title: (g.title || "Untitled").trim() || "Untitled",
      ...(g.pinned ? { pinned: true } : {}),
    })),
    tabs: aiTabs.map((t) => {
      const info = authByTab.get(t);
      const groupName = t.groupPath || groupById.get(t.groupId) || "";
      return {
        id: t.id,
        title: String(t.title || "").slice(0, 60),
        url: compactUrlForAi(t.url),
        host: hostOf(t.url) || "(internal)",
        pinned: Boolean(t.pinned),
        ...(groupName ? { group: groupName } : {}),
        ...(t.isLoose === true ? { loose: true } : {}),
        ...(Array.isArray(t.collapsedGroupRange) && t.collapsedGroupRange.length > 1
          ? { inCollapsed: t.collapsedGroupRange.slice(0, 4) }
          : {}),
        ...(t.liveInWindow ? { live: true } : {}),
        ...(info?.authBounce ? { authBounce: true } : {}),
        ...(info?.intendedUrl ? { intendedUrl: compactUrlForAi(info.intendedUrl) } : {}),
        ...(typeof t.lastVisitDaysAgo === "number" ? { daysAgo: t.lastVisitDaysAgo } : {}),
        ...(typeof t.visitCount === "number" ? { visits: t.visitCount } : {}),
        ...(t.discarded && t.liveInWindow ? { discarded: true } : {}),
      };
    }),
    ...(tabs.length > maxAiTabs ? { omittedTabs: tabs.length - maxAiTabs } : {}),
  };

  return {
    stats: {
      total: tabs.length,
      live: liveCount,
      liveUnpinned: liveUnpinnedIds.length,
      pinned: pinnedCount,
      unpinned: tabs.length - pinnedCount,
      discarded: discardedCount,
      groups: groups.length,
      duplicateTabs,
      clusters: clusters.length,
      stale: stale.length,
    },
    duplicates,
    clusters,
    stale,
    compactForAi,
  };
}

function validIdList(arr) {
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.filter((id) => Number.isInteger(id) && id > 0))];
}

export const MAX_GROUP_DEPTH = 5;

/** Normalizes a top-level `"Folder"` or nested `"Parent > Subfolder"` title (max 5 levels). */
export function normalizeGroupTitle(raw) {
  const parts = String(raw || "")
    .split(">")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_GROUP_DEPTH);
  return parts.join(" > ");
}

/** Validates and normalizes an organize plan object into safe, deduplicated lists. */
export function normalizeOrganizePlan(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const hasKnownAction =
    Array.isArray(parsed.groups) ||
    Array.isArray(parsed.pin) ||
    Array.isArray(parsed.unpin) ||
    Array.isArray(parsed.close) ||
    Array.isArray(parsed.rename) ||
    Array.isArray(parsed.ungroup);
  if (!hasKnownAction) return null;

  const groups = Array.isArray(parsed.groups)
    ? parsed.groups
        .filter((g) => g && typeof g === "object" && typeof g.title === "string")
        .map((g) => ({
          title: normalizeGroupTitle(g.title),
          tabIds: validIdList(g.tabIds),
        }))
        .filter((g) => g.title.length > 0 && g.tabIds.length > 0)
    : [];

  const pin = validIdList(parsed.pin);
  const unpin = validIdList(parsed.unpin);
  const ungroup = validIdList(parsed.ungroup);

  const rename = [];
  const seenRename = new Set();
  if (Array.isArray(parsed.rename)) {
    for (const r of parsed.rename) {
      if (!r || typeof r !== "object") continue;
      const tabId = r.tabId;
      const title = typeof r.title === "string" ? r.title.trim().slice(0, 80) : "";
      if (!Number.isInteger(tabId) || tabId <= 0 || !title || seenRename.has(tabId)) continue;
      seenRename.add(tabId);
      rename.push({ tabId, title });
    }
  }

  const close = Array.isArray(parsed.close)
    ? parsed.close
        .filter((c) => c && typeof c === "object" && Number.isInteger(c.tabId) && c.tabId > 0)
        .map((c) => ({
          tabId: c.tabId,
          reason: typeof c.reason === "string" ? c.reason.trim() : "",
        }))
    : [];

  return {
    summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
    groups,
    pin,
    unpin,
    close,
    ...(rename.length > 0 ? { rename } : {}),
    ...(ungroup.length > 0 ? { ungroup } : {}),
  };
}

/** Extracts and validates an AI sidebar organize plan JSON block from model output. */
export function parseOrganizePlan(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let candidate = null;

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    candidate = fenceMatch[1];
  } else {
    const trimmed = text.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      candidate = trimmed;
    }
  }

  if (!candidate) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }

  return normalizeOrganizePlan(parsed);
}
