import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface AxFolderBox {
  relX: number;
  relY: number;
  w: number;
  h: number;
  depth: number;
}

export interface AxTabRow {
  relX: number;
  relY: number;
  w: number;
  h: number;
  depth: number;
  title: string;
  unpinAction?: boolean;
  focused?: boolean;
}

export interface AxSidebarSnapshot {
  ok: boolean;
  reason?: string;
  listHeight?: number;
  viewportHeight?: number;
  origScrollVal?: number;
  scrolledSteps?: number;
  fullSweep?: boolean;
  pinnedGroups?: string[];
  unpinnedGroups?: string[];
  folderBoxes?: AxFolderBox[];
  tabs?: AxTabRow[];
}

export interface SidebarInputTab {
  id: string;
  title: string;
  url: string;
  isPinned: boolean;
  isFocused?: boolean;
}

export interface TabTreeAnnotation {
  groupPath?: string;
  collapsedGroupRange?: string[];
  isLoose?: boolean;
}

export interface ReconstructedSidebarTree {
  annotationsByDiaId: Map<string, TabTreeAnnotation>;
  treeSkeleton: string;
  pinnedGroups: string[];
  unpinnedGroups: string[];
  matchedVisibleTabs: number;
  matchedFolderBoxes: number;
  fullSweep: boolean;
}

interface MenuTreeNode {
  path: string;
  name: string;
  depth: number;
  pinned: boolean;
  children: MenuTreeNode[];
  box?: AssignedBox;
  collapsed: boolean;
}

interface AssignedBox extends AxFolderBox {
  groupPath: string;
  expanded: boolean;
  allDescendantPaths: string[];
}

function buildMenuForest(pinnedGroups: string[], unpinnedGroups: string[]): MenuTreeNode[] {
  const roots: MenuTreeNode[] = [];
  const byPath = new Map<string, MenuTreeNode>();

  const insertPath = (rawPath: string, pinned: boolean) => {
    const segments = rawPath
      .split(">")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) return;

    let parent: MenuTreeNode | undefined;
    for (let i = 0; i < segments.length; i += 1) {
      const curPath = segments.slice(0, i + 1).join(" > ");
      const key = `${pinned ? "P:" : "U:"}${curPath.toLowerCase()}`;
      let node = byPath.get(key);
      if (!node) {
        node = {
          path: curPath,
          name: segments[i],
          depth: i,
          pinned,
          children: [],
          collapsed: true,
        };
        byPath.set(key, node);
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
      parent = node;
    }
  };

  for (const g of pinnedGroups) insertPath(g, true);
  for (const g of unpinnedGroups) insertPath(g, false);
  return roots;
}

function collectNodePaths(node: MenuTreeNode): string[] {
  const out = [node.path];
  for (const child of node.children) {
    out.push(...collectNodePaths(child));
  }
  return out;
}

function titlesMatch(axTitle: string, sdefTitle: string): boolean {
  const a = String(axTitle || "").trim();
  const b = String(sdefTitle || "").trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al === bl) return true;
  if (al.length >= 16 && (bl.startsWith(al) || al.startsWith(bl))) return true;
  return false;
}

function shortHostPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const p = u.pathname.replace(/\/+$/, "");
    const combined = `${host}${p}`;
    return combined.length > 48 ? `${combined.slice(0, 47)}…` : combined;
  } catch {
    return String(rawUrl || "").slice(0, 48);
  }
}

export function reconstructSidebarTree({
  axSnapshot,
  pinnedGroups = [],
  unpinnedGroups = [],
  tabs = [],
}: {
  axSnapshot: AxSidebarSnapshot | null | undefined;
  pinnedGroups?: string[];
  unpinnedGroups?: string[];
  tabs?: SidebarInputTab[];
}): ReconstructedSidebarTree | null {
  if (!axSnapshot?.ok) return null;
  const rawBoxes = Array.isArray(axSnapshot.folderBoxes) ? axSnapshot.folderBoxes : [];
  const rawAxTabs = Array.isArray(axSnapshot.tabs) ? axSnapshot.tabs : [];
  if (rawBoxes.length === 0 && rawAxTabs.length === 0) return null;

  const boxes = [...rawBoxes].sort((a, b) => (a.relY === b.relY ? a.depth - b.depth : a.relY - b.relY));
  const axTabs = [...rawAxTabs].sort((a, b) => (a.relY === b.relY ? a.depth - b.depth : a.relY - b.relY));
  const fullSweep = Boolean(axSnapshot.fullSweep);
  const nearBottom = !fullSweep && (axSnapshot.origScrollVal ?? 0) > 0.5;

  const effPinnedGroups =
    pinnedGroups.length > 0 ? pinnedGroups : (axSnapshot.pinnedGroups ?? []);
  const effUnpinnedGroups =
    unpinnedGroups.length > 0 ? unpinnedGroups : (axSnapshot.unpinnedGroups ?? []);
  const roots = buildMenuForest(effPinnedGroups, effUnpinnedGroups);
  const assignedBoxes: AssignedBox[] = [];

  const isBoxExpanded = (box: AxFolderBox): boolean => {
    if (box.h > 60) return true;
    const endY = box.relY + box.h + 4;
    if (boxes.some((c) => c !== box && c.depth > box.depth && c.relY >= box.relY && c.relY < endY)) {
      return true;
    }
    return axTabs.some((t) => {
      const cy = t.relY + t.h / 2;
      return t.depth > box.depth && cy >= box.relY && cy <= endY;
    });
  };

  const assignChildren = (parentNode: MenuTreeNode, parentBox: AxFolderBox) => {
    const endY = parentBox.relY + parentBox.h + 8;
    const childBoxes = boxes.filter(
      (b) => b.depth === parentBox.depth + 1 && b.relY >= parentBox.relY && b.relY + b.h <= endY,
    );
    for (let i = 0; i < childBoxes.length; i += 1) {
      const cBox = childBoxes[i];
      const cNode = parentNode.children[i];
      const groupPath = cNode ? cNode.path : `${parentNode.path} > (Unnamed Subfolder ${i + 1})`;
      const expanded = isBoxExpanded(cBox);
      const assigned: AssignedBox = {
        ...cBox,
        groupPath,
        expanded,
        allDescendantPaths: cNode ? collectNodePaths(cNode) : [groupPath],
      };
      assignedBoxes.push(assigned);
      if (cNode) {
        cNode.box = assigned;
        cNode.collapsed = !expanded;
        if (expanded) assignChildren(cNode, cBox);
      }
    }
  };

  const topBoxes = boxes.filter((b) => b.depth === 0);
  const menuOffset =
    nearBottom && topBoxes.length < roots.length ? roots.length - topBoxes.length : 0;

  for (let i = 0; i < topBoxes.length; i += 1) {
    const tBox = topBoxes[i];
    const rNode = roots[menuOffset + i];
    const groupPath = rNode ? rNode.path : `(Unnamed Group ${i + 1})`;
    const expanded = isBoxExpanded(tBox);
    const assigned: AssignedBox = {
      ...tBox,
      groupPath,
      expanded,
      allDescendantPaths: rNode ? collectNodePaths(rNode) : [groupPath],
    };
    assignedBoxes.push(assigned);
    if (rNode) {
      rNode.box = assigned;
      rNode.collapsed = !expanded;
      if (expanded) assignChildren(rNode, tBox);
    }
  }

  // Pair visible axTabs with unpinned sdef tabs in monotonic DFS order.
  const unpinnedSdefIndices: number[] = [];
  for (let i = 0; i < tabs.length; i += 1) {
    if (!tabs[i].isPinned) unpinnedSdefIndices.push(i);
  }

  const matchedPairs: Array<{ axIdx: number; sdefPos: number }> = [];
  // Fully expanded scan: every unpinned tab is a visible row in Dia's own order, so pair by position.
  // (Title matching misfires on renamed tabs, whose sidebar label differs from the page title.)
  const exactOrder =
    fullSweep && boxes.every((b) => b.h >= 60) && axTabs.length === unpinnedSdefIndices.length && axTabs.length > 0;
  if (exactOrder) {
    for (let i = 0; i < axTabs.length; i += 1) matchedPairs.push({ axIdx: i, sdefPos: i });
  } else if (nearBottom) {
    let cursor = unpinnedSdefIndices.length - 1;
    for (let ai = axTabs.length - 1; ai >= 0 && cursor >= 0; ai -= 1) {
      const axT = axTabs[ai];
      let hit = -1;
      const minPos = Math.max(0, cursor - 80);
      for (let p = cursor; p >= minPos; p -= 1) {
        if (titlesMatch(axT.title, tabs[unpinnedSdefIndices[p]].title)) {
          hit = p;
          break;
        }
      }
      if (hit >= 0) {
        matchedPairs.push({ axIdx: ai, sdefPos: hit });
        cursor = hit - 1;
      }
    }
    matchedPairs.reverse();
  } else {
    let cursor = 0;
    for (let ai = 0; ai < axTabs.length && cursor < unpinnedSdefIndices.length; ai += 1) {
      const axT = axTabs[ai];
      let hit = -1;
      // Near scan (up to 15 slots ahead) accepts any title match immediately.
      const nearEnd = Math.min(unpinnedSdefIndices.length - 1, cursor + 15);
      for (let p = cursor; p <= nearEnd; p += 1) {
        if (titlesMatch(axT.title, tabs[unpinnedSdefIndices[p]].title)) {
          hit = p;
          break;
        }
      }
      // Far scan (across big collapsed folder gaps) requires either a specific multi-word title (>=12 chars)
      // or confirmation from the very next visible axTab so a generic "Dashboard" never jumps over 300 tabs.
      if (hit < 0) {
        const nextAx = axTabs[ai + 1];
        const isSpecific = axT.title.trim().length >= 14;
        for (let p = nearEnd + 1; p < unpinnedSdefIndices.length; p += 1) {
          if (!titlesMatch(axT.title, tabs[unpinnedSdefIndices[p]].title)) continue;
          const nextConfirmed =
            nextAx &&
            p + 1 < unpinnedSdefIndices.length &&
            (titlesMatch(nextAx.title, tabs[unpinnedSdefIndices[p + 1]].title) ||
              (p + 2 < unpinnedSdefIndices.length &&
                titlesMatch(nextAx.title, tabs[unpinnedSdefIndices[p + 2]].title)));
          if (nextConfirmed || (isSpecific && !nextAx)) {
            hit = p;
            break;
          }
          // Also accept specific >=20-char unique title if it only appears once from cursor onward.
          if (axT.title.trim().length >= 20) {
            let otherHits = 0;
            for (let q = p + 1; q < unpinnedSdefIndices.length; q += 1) {
              if (titlesMatch(axT.title, tabs[unpinnedSdefIndices[q]].title)) {
                otherHits += 1;
                break;
              }
            }
            if (otherHits === 0) {
              hit = p;
              break;
            }
          }
        }
      }
      if (hit >= 0) {
        matchedPairs.push({ axIdx: ai, sdefPos: hit });
        cursor = hit + 1;
      }
    }
  }

  const annotationsByDiaId = new Map<string, TabTreeAnnotation>();

  // 1) Annotate matched visible tabs using deepest enclosing folderBox.
  for (const pair of matchedPairs) {
    const axT = axTabs[pair.axIdx];
    const sdefTab = tabs[unpinnedSdefIndices[pair.sdefPos]];
    const centerY = axT.relY + axT.h / 2;
    let deepest: AssignedBox | undefined;
    for (const b of assignedBoxes) {
      if (centerY >= b.relY && centerY <= b.relY + b.h + 2) {
        if (!deepest || b.depth >= deepest.depth) {
          deepest = b;
        }
      }
    }
    if (deepest) {
      annotationsByDiaId.set(sdefTab.id, { groupPath: deepest.groupPath, isLoose: false });
    } else if (axT.depth === 0) {
      annotationsByDiaId.set(sdefTab.id, { isLoose: true });
    }
  }

  // 2) Attribute hidden/unmatched sdef tabs between visible anchors to folders in that gap.
  const assignGap = (startPos: number, endPosExclusive: number, minRelY: number, maxRelY: number, sameGroupPath?: string) => {
    if (endPosExclusive <= startPos) return;
    if (sameGroupPath) {
      for (let p = startPos; p < endPosExclusive; p += 1) {
        const sdefTab = tabs[unpinnedSdefIndices[p]];
        if (!annotationsByDiaId.has(sdefTab.id)) {
          annotationsByDiaId.set(sdefTab.id, { groupPath: sameGroupPath, isLoose: false });
        }
      }
      return;
    }
    const gapBoxes = assignedBoxes.filter(
      (b) => b.depth === 0 && !b.expanded && b.relY + b.h / 2 >= minRelY - 8 && b.relY <= maxRelY + 8,
    );
    if (gapBoxes.length === 0) return;
    const candidatePaths = gapBoxes.flatMap((b) => b.allDescendantPaths);
    for (let p = startPos; p < endPosExclusive; p += 1) {
      const sdefTab = tabs[unpinnedSdefIndices[p]];
      if (annotationsByDiaId.has(sdefTab.id)) continue;
      if (candidatePaths.length === 1) {
        annotationsByDiaId.set(sdefTab.id, { groupPath: candidatePaths[0], isLoose: false });
      } else {
        annotationsByDiaId.set(sdefTab.id, { collapsedGroupRange: candidatePaths, isLoose: false });
      }
    }
  };

  if (matchedPairs.length > 0) {
    if (fullSweep) {
      const firstAx = axTabs[matchedPairs[0].axIdx];
      assignGap(0, matchedPairs[0].sdefPos, -10_000, firstAx.relY);
    }
    for (let i = 0; i < matchedPairs.length - 1; i += 1) {
      const cur = matchedPairs[i];
      const nxt = matchedPairs[i + 1];
      const curAx = axTabs[cur.axIdx];
      const nxtAx = axTabs[nxt.axIdx];
      const curAnn = annotationsByDiaId.get(tabs[unpinnedSdefIndices[cur.sdefPos]].id);
      const nxtAnn = annotationsByDiaId.get(tabs[unpinnedSdefIndices[nxt.sdefPos]].id);
      const sharedFolder =
        curAnn?.groupPath && curAnn.groupPath === nxtAnn?.groupPath ? curAnn.groupPath : undefined;
      assignGap(cur.sdefPos + 1, nxt.sdefPos, curAx.relY, nxtAx.relY, sharedFolder);
    }
    if (fullSweep) {
      const last = matchedPairs[matchedPairs.length - 1];
      const lastAx = axTabs[last.axIdx];
      assignGap(last.sdefPos + 1, unpinnedSdefIndices.length, lastAx.relY, Number.MAX_SAFE_INTEGER);
    }
  } else if (fullSweep && unpinnedSdefIndices.length > 0 && assignedBoxes.length > 0) {
    assignGap(0, unpinnedSdefIndices.length, -10_000, Number.MAX_SAFE_INTEGER);
  }

  // 3) Render compact ASCII filesystem skeleton.
  const tabsByGroup = new Map<string, SidebarInputTab[]>();
  const looseTabs: SidebarInputTab[] = [];
  const pinnedTabs = tabs.filter((t) => t.isPinned);
  let collapsedSpanCount = 0;

  for (const t of tabs) {
    if (t.isPinned) continue;
    const ann = annotationsByDiaId.get(t.id);
    if (ann?.groupPath) {
      const arr = tabsByGroup.get(ann.groupPath) ?? [];
      arr.push(t);
      tabsByGroup.set(ann.groupPath, arr);
    } else if (ann?.isLoose) {
      looseTabs.push(t);
    } else if (ann?.collapsedGroupRange?.length) {
      collapsedSpanCount += 1;
    }
  }

  const lines: string[] = [];
  lines.push(
    `Sidebar Tree (${tabs.length} tabs · ${effPinnedGroups.length + effUnpinnedGroups.length} folders · ${fullSweep ? "full scan" : "viewport scan"}):`,
  );

  if (pinnedTabs.length > 0) {
    lines.push(`├── [Favorites / Pinned] (${pinnedTabs.length})`);
    for (const pt of pinnedTabs.slice(0, 8)) {
      lines.push(`│   ├── ${pt.title.slice(0, 44)} (${shortHostPath(pt.url)})`);
    }
  }

  const renderMenuNode = (node: MenuTreeNode, indent: string, isLast: boolean) => {
    const branch = isLast ? "└── " : "├── ";
    const nextIndent = indent + (isLast ? "    " : "│   ");
    const directTabs = tabsByGroup.get(node.path) ?? [];
    const isAutoNamed = /(?:^| > )Group \d+$/i.test(node.path) || node.path.includes("(Unnamed");
    const tag = isAutoNamed ? " [AUTO-NAMED SHELL — rescue live tabs]" : node.collapsed ? " [collapsed]" : "";
    lines.push(
      `${indent}${branch}${node.name}/${directTabs.length > 0 ? ` (${directTabs.length} tabs)` : ""}${tag}`,
    );
    const hasChildren = node.children.length > 0;
    const previewTabs = directTabs.slice(0, isAutoNamed ? 8 : 4);
    previewTabs.forEach((t, idx) => {
      const lastItem = !hasChildren && idx === previewTabs.length - 1 && directTabs.length <= previewTabs.length;
      lines.push(
        `${nextIndent}${lastItem ? "└── " : "├── "}${t.title.slice(0, 42)} (${shortHostPath(t.url)})`,
      );
    });
    if (directTabs.length > previewTabs.length) {
      lines.push(
        `${nextIndent}${hasChildren ? "├── " : "└── "}… +${directTabs.length - previewTabs.length} more tab(s)`,
      );
    }
    node.children.forEach((child, idx) => {
      renderMenuNode(child, nextIndent, idx === node.children.length - 1);
    });
  };

  if (roots.length > 0) {
    lines.push(`├── [Folders] (${roots.length} top-level)`);
    roots.forEach((r, idx) => renderMenuNode(r, "│   ", idx === roots.length - 1));
  }

  for (const [gPath, gTabs] of tabsByGroup.entries()) {
    if (!gPath.includes("(Unnamed")) continue;
    lines.push(`├── ${gPath}/ (${gTabs.length} tabs) [AUTO-NAMED SHELL — rescue live tabs]`);
    for (const t of gTabs.slice(0, 6)) {
      lines.push(`│   ├── ${t.title.slice(0, 42)} (${shortHostPath(t.url)})`);
    }
  }

  if (collapsedSpanCount > 0) {
    lines.push(`├── [Collapsed-Folder Sleeping Tabs] (${collapsedSpanCount} tabs already inside collapsed folders)`);
  }

  lines.push(`└── [Loose Unfiled Root Tabs] (${looseTabs.length} tabs — PRIORITY TO FILE)`);
  for (const lt of looseTabs.slice(0, 25)) {
    lines.push(`    ├── ${lt.title.slice(0, 44)} (${shortHostPath(lt.url)})`);
  }
  if (looseTabs.length > 25) {
    lines.push(`    └── … +${looseTabs.length - 25} more loose tab(s)`);
  }

  return {
    annotationsByDiaId,
    treeSkeleton: lines.join("\n"),
    pinnedGroups: effPinnedGroups,
    unpinnedGroups: effUnpinnedGroups,
    matchedVisibleTabs: matchedPairs.length,
    matchedFolderBoxes: assignedBoxes.length,
    fullSweep,
  };
}

/** Runs the bundled Swift AX helper; null when unavailable (non-macOS, not built, crashed, or timed out). */
export async function runDiaAxTree(args: string[] = [], timeoutMs = 5000): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const bin = join(dirname(fileURLToPath(import.meta.url)), "dia-ax-tree");
  if (!existsSync(bin)) return null;
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function scanDiaSidebarTree({
  pinnedGroups = [],
  unpinnedGroups = [],
  tabs = [],
  expandAll = false,
}: {
  pinnedGroups?: string[];
  unpinnedGroups?: string[];
  tabs?: SidebarInputTab[];
  /** Opens every collapsed folder (moves the mouse, ~40s), scans, then closes exactly those again. */
  expandAll?: boolean;
}): Promise<ReconstructedSidebarTree | null> {
  const out = await runDiaAxTree(expandAll ? ["--expand-all"] : [], expandAll ? 180_000 : 5000);
  if (!out) return null;
  try {
    const parsed = JSON.parse(out) as AxSidebarSnapshot;
    return reconstructSidebarTree({ axSnapshot: parsed, pinnedGroups, unpinnedGroups, tabs });
  } catch {
    return null;
  }
}
