import ApplicationServices
import AppKit
import Foundation

func attrValue(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
  var v: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, key as CFString, &v)
  return err == .success ? v : nil
}

func attrStr(_ el: AXUIElement, _ key: String) -> String {
  guard let v = attrValue(el, key) else { return "" }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return "\(n)" }
  return ""
}

func attrDouble(_ el: AXUIElement, _ key: String) -> Double? {
  guard let v = attrValue(el, key) else { return nil }
  if let n = v as? NSNumber { return n.doubleValue }
  if let s = v as? String, let d = Double(s) { return d }
  return nil
}

func children(_ el: AXUIElement) -> [AXUIElement] {
  return (attrValue(el, "AXChildren") as? [AXUIElement]) ?? []
}

func pos(_ el: AXUIElement) -> CGPoint {
  guard let v = attrValue(el, "AXPosition") else { return .zero }
  var pt = CGPoint.zero
  AXValueGetValue(v as! AXValue, .cgPoint, &pt)
  return pt
}

func size(_ el: AXUIElement) -> CGSize {
  guard let v = attrValue(el, "AXSize") else { return .zero }
  var sz = CGSize.zero
  AXValueGetValue(v as! AXValue, .cgSize, &sz)
  return sz
}

func actionNames(_ el: AXUIElement) -> [String] {
  var ref: CFArray?
  guard AXUIElementCopyActionNames(el, &ref) == .success else { return [] }
  return (ref as? [String]) ?? []
}

func emitJson(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
     let s = String(data: data, encoding: .utf8) {
    print(s)
  } else {
    print("{\"ok\":false,\"reason\":\"json_encode_failed\"}")
  }
}

guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == "Dia" }) else {
  emitJson(["ok": false, "reason": "dia_not_running"])
  exit(0)
}

let axApp = AXUIElementCreateApplication(app.processIdentifier)

let cliArgs = CommandLine.arguments
if cliArgs.contains("--menu") {
  // Reads the closed menu through AX: never opens a menu, so it cannot leave Dia's scripting blocked.
  if let raw = readMoveToGroupRaw(axApp) { emitJson(["ok": true, "raw": raw]) } else { emitJson(["ok": false, "reason": "menu_unavailable"]) }
  exit(0)
}
if cliArgs.contains("--focus-check") {
  // Safe to type only into a native text field (sidebar inline rename), never into web page content.
  guard let feRef = attrValue(axApp, "AXFocusedUIElement") else { print("bad:none"); exit(0) }
  let fe = feRef as! AXUIElement
  let role = attrStr(fe, "AXRole")
  var cur: AXUIElement? = fe
  var hops = 0
  while let c = cur, hops < 60 {
    if attrStr(c, "AXRole") == "AXWebArea" { print("bad:web:\(role)"); exit(0) }
    cur = attrValue(c, "AXParent").map { $0 as! AXUIElement }
    hops += 1
  }
  print(role == "AXTextField" ? "ok" : "bad:\(role)")
  exit(0)
}
var winOpt: AXUIElement? = nil
if let mw = attrValue(axApp, "AXMainWindow") {
  winOpt = (mw as! AXUIElement)
} else if let fw = attrValue(axApp, "AXFocusedWindow") {
  winOpt = (fw as! AXUIElement)
} else if let wins = attrValue(axApp, "AXWindows") as? [AXUIElement], let first = wins.first {
  winOpt = first
}

guard let win = winOpt else {
  emitJson(["ok": false, "reason": "no_window"])
  exit(0)
}

var foundScrollArea: AXUIElement? = nil
var foundList: AXUIElement? = nil
var foundScrollBar: AXUIElement? = nil

for c in children(win) {
  if attrStr(c, "AXRole") != "AXScrollArea" { continue }
  let saCh = children(c)
  var candidateList: AXUIElement? = nil
  var candidateSb: AXUIElement? = nil
  for sc in saCh {
    let r = attrStr(sc, "AXRole")
    if r == "AXList" && attrStr(sc, "AXSubrole") == "AXCollectionList" {
      candidateList = sc
    } else if r == "AXScrollBar" {
      candidateSb = sc
    }
  }
  if let l = candidateList {
    foundScrollArea = c
    foundList = l
    foundScrollBar = candidateSb
    break
  }
}

guard let scrollArea = foundScrollArea, let list = foundList else {
  emitJson(["ok": false, "reason": "sidebar_list_unavailable"])
  exit(0)
}

struct FolderBox {
  var relX: Int
  var relY: Int
  var w: Int
  var h: Int
  var depth: Int
}

struct TabRow {
  var relX: Int
  var relY: Int
  var w: Int
  var h: Int
  var depth: Int
  var title: String
  var focused: Bool
}

/// Raw Move to Group list in the AppleScript reader's shape: names, nested "A > B" paths, "missing value" separators.
func readMoveToGroupRaw(_ axApp: AXUIElement, maxDepth: Int = 5) -> [String]? {
  guard let mbRef = attrValue(axApp, "AXMenuBar") else { return nil }
  let mb = mbRef as! AXUIElement
  guard let tabsMbi = children(mb).first(where: { attrStr($0, "AXTitle") == "Tabs" }),
        let tabsMenu = children(tabsMbi).first else { return nil }
  guard let moveItem = children(tabsMenu).first(where: { attrStr($0, "AXTitle") == "Move to Group" }),
        let moveMenu = children(moveItem).first else { return nil }

  func walkMenu(_ menuEl: AXUIElement, prefix: String, depth: Int) -> [String] {
    let items = children(menuEl)
    var startIdx = 0
    if depth > 1 {
      startIdx = items.count
      for (i, it) in items.enumerated() {
        if attrStr(it, "AXTitle").isEmpty {
          startIdx = i + 1
          break
        }
      }
    }
    if startIdx >= items.count { return [] }
    var out: [String] = []
    for i in startIdx..<items.count {
      let it = items[i]
      let title = attrStr(it, "AXTitle").trimmingCharacters(in: .whitespacesAndNewlines)
      if title.isEmpty {
        if depth == 1 { out.append("missing value") }
        continue
      }
      let fullPath = prefix.isEmpty ? title : "\(prefix) > \(title)"
      out.append(fullPath)
      if depth < maxDepth {
        let subMenus = children(it)
        if let sub = subMenus.first {
          out.append(contentsOf: walkMenu(sub, prefix: fullPath, depth: depth + 1))
        }
      }
    }
    return out
  }

  return walkMenu(moveMenu, prefix: "", depth: 1)
}

func readMoveToGroupMenus(_ axApp: AXUIElement, maxDepth: Int = 5) -> (pinned: [String], unpinned: [String])? {
  guard let raw = readMoveToGroupRaw(axApp, maxDepth: maxDepth), !raw.isEmpty else { return nil }
  if let sepIdx = raw.firstIndex(of: "missing value") {
    let pinned = Array(raw[0..<sepIdx]).filter { $0 != "missing value" }
    let unpinned = Array(raw[(sepIdx + 1)...]).filter { $0 != "missing value" }
    return (pinned, unpinned)
  }
  return ([], raw)
}

var folderBoxes: [FolderBox] = []
var tabRows: [TabRow] = []
var recentsRelY: Int = Int.max

func collectPass() -> CGFloat {
  let listPt = pos(list)
  for item in children(list) {
    let role = attrStr(item, "AXRole")
    let itemPt = pos(item)
    let itemSz = size(item)
    let relX = Int(round(itemPt.x - listPt.x))
    let relY = Int(round(itemPt.y - listPt.y))
    let w = Int(round(itemSz.width))
    let h = Int(round(itemSz.height))
    let depth = max(0, Int(round(Double(relX + 1) / 16.0)))

    if role == "AXRadioButton" && attrStr(item, "AXIdentifier") == "tab" {
      if tabRows.contains(where: { $0.depth == depth && abs($0.relY - relY) <= 6 && !$0.title.isEmpty }) {
        continue
      }
      var title = ""
      for ic in children(item) {
        if attrStr(ic, "AXRole") == "AXStaticText" {
          let v = attrStr(ic, "AXValue")
          if !v.isEmpty { title = v; break }
        }
      }
      if title.isEmpty { title = attrStr(item, "AXTitle") }
      let focused = attrStr(item, "AXValue") == "1"

      if let idx = tabRows.firstIndex(where: { $0.depth == depth && abs($0.relY - relY) <= 6 }) {
        if title.count > tabRows[idx].title.count {
          tabRows[idx].title = title
        }
      } else {
        tabRows.append(TabRow(relX: relX, relY: relY, w: w, h: h, depth: depth, title: title, focused: focused))
      }
    } else if role == "AXUnknown" {
      let ich = children(item)
      if ich.isEmpty {
        if h >= 36 {
          if let idx = folderBoxes.firstIndex(where: { $0.depth == depth && abs($0.relY - relY) <= 6 }) {
            if h > folderBoxes[idx].h { folderBoxes[idx].h = h }
          } else {
            folderBoxes.append(FolderBox(relX: relX, relY: relY, w: w, h: h, depth: depth))
          }
        }
      } else {
        var isRecents = false
        for ic in ich {
          let ir = attrStr(ic, "AXRole")
          if ir == "AXDisclosureTriangle" && attrStr(ic, "AXDescription") == "Recents" {
            isRecents = true
          } else if ir == "AXStaticText" && attrStr(ic, "AXValue") == "Recents" {
            isRecents = true
          }
        }
        if isRecents && relY < recentsRelY {
          recentsRelY = relY
        }
      }
    }
  }
  return listPt.y
}

let viewportH = size(scrollArea).height
var listH = size(list).height
var origScrollVal: Double? = nil
var scrollSettable = false

if let sb = foundScrollBar {
  var settable: DarwinBoolean = false
  if AXUIElementIsAttributeSettable(sb, "AXValue" as CFString, &settable) == .success && settable.boolValue {
    origScrollVal = attrDouble(sb, "AXValue")
    scrollSettable = origScrollVal != nil
  }
}

func setScroll(_ v: Double) {
  guard scrollSettable, let sb = foundScrollBar else { return }
  AXUIElementSetAttributeValue(sb, "AXValue" as CFString, NSNumber(value: max(0.0, min(1.0, v))))
}

var scrolledSteps = 0

/// One top-to-bottom pass that rebuilds folderBoxes/tabRows. Returns true when the whole list was covered.
func sweep() -> Bool {
  folderBoxes = []
  tabRows = []
  recentsRelY = Int.max
  listH = size(list).height
  guard scrollSettable && listH > viewportH + 20 && viewportH > 40 else {
    _ = collectPass()
    scrolledSteps += 1
    return listH <= viewportH + 20
  }
  // Dia's reported list height doesn't match its real scroll range, so size each step from how far
  // the previous step actually moved: every pass overlaps the last by ~28% of the viewport.
  var t = 0.0
  var inc = min(0.5, (Double(viewportH) * 0.72) / max(1.0, Double(listH - viewportH)))
  var i = 0
  var prevListY: CGFloat? = nil
  var movedAtLeastOnce = false
  while i < 600 {
    setScroll(t)
    // The first step usually jumps across the whole list; give it time to render before reading.
    usleep(i == 0 ? 200_000 : 14_000)
    let curY = collectPass()
    scrolledSteps += 1
    if let py = prevListY {
      let moved = Double(abs(curY - py))
      if moved >= 1.0 {
        movedAtLeastOnce = true
        inc = min(0.5, max(0.002, inc * (Double(viewportH) * 0.72) / moved))
      } else if i >= 2 && !movedAtLeastOnce {
        break
      }
    }
    prevListY = curY
    if t >= 1.0 { break }
    t = min(1.0, t + inc)
    i += 1
  }
  listH = size(list).height
  return movedAtLeastOnce
}

func sortedBoxes() -> [FolderBox] {
  folderBoxes.sorted { $0.relY == $1.relY ? $0.depth < $1.depth : $0.relY < $1.relY }
}

// MARK: --expand-all: open every collapsed folder so every tab row is visible, then close exactly those again.

let collapsedMaxH = 60
var expandAborted: String? = nil

/// Live height of the folder box at this list position right now (nil when it is not rendered).
func liveBoxHeight(_ box: FolderBox) -> Int? {
  let listPt = pos(list)
  for item in children(list) where attrStr(item, "AXRole") == "AXUnknown" && children(item).isEmpty {
    let p = pos(item)
    let relX = Int(round(p.x - listPt.x))
    let relY = Int(round(p.y - listPt.y))
    if abs(relY - box.relY) <= 4 && max(0, Int(round(Double(relX + 1) / 16.0))) == box.depth {
      return Int(round(size(item).height))
    }
  }
  return nil
}

/// Scrolls until list-relative `relY` sits ~30% down the viewport, correcting from the real on-screen position.
func scrollIntoView(relY: Int) {
  guard scrollSettable, let sb = foundScrollBar else { return }
  var t = attrDouble(sb, "AXValue") ?? 0
  for _ in 0..<4 {
    let screenY = Double(pos(list).y) + Double(relY)
    let desired = Double(pos(scrollArea).y) + Double(viewportH) * 0.3
    let err = screenY - desired
    if abs(err) < Double(viewportH) * 0.25 { return }
    listH = size(list).height
    t += err / max(1.0, Double(listH - viewportH))
    setScroll(t)
    usleep(50_000)
  }
}

/// Clicks a folder header to toggle it, only after re-checking focus, hit target and current state.
func toggleFolder(_ box: FolderBox, expectExpanded: Bool) -> Bool {
  guard app.isActive else {
    expandAborted = "Dia is no longer the active app"
    return false
  }
  scrollIntoView(relY: box.relY)
  guard let h = liveBoxHeight(box), (h >= collapsedMaxH) == expectExpanded else { return false }
  let listPt = pos(list)
  let saPt = pos(scrollArea)
  let pt = CGPoint(x: listPt.x + CGFloat(box.relX) + 60, y: listPt.y + CGFloat(box.relY) + 21)
  guard pt.y > saPt.y + 8 && pt.y < saPt.y + viewportH - 8 else { return false }
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(pt.x), Float(pt.y), &hit) == .success,
        let hitEl = hit else { return false }
  var hitPid: pid_t = 0
  AXUIElementGetPid(hitEl, &hitPid)
  let hitRole = attrStr(hitEl, "AXRole")
  guard hitPid == app.processIdentifier,
        !["AXRadioButton", "AXButton", "AXTextField", "AXTextArea", "AXMenuItem"].contains(hitRole) else { return false }
  for t: CGEventType in [.mouseMoved, .leftMouseDown, .leftMouseUp] {
    CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(25_000)
  }
  usleep(150_000)
  return true
}

/// Maps box ordinals from one pass to the next: boxes opened in between gained a contiguous run of deeper boxes.
func remapOrdinals(prev: [FolderBox], cur: [FolderBox], justOpened: Set<Int>) -> [Int: Int]? {
  var m: [Int: Int] = [:]
  var q = 0
  for i in 0..<prev.count {
    guard q < cur.count, cur[q].depth == prev[i].depth else { return nil }
    m[i] = q
    q += 1
    if justOpened.contains(i) {
      while q < cur.count && cur[q].depth > prev[i].depth { q += 1 }
    }
  }
  // Every current box must be accounted for; a partial scan must not be guessed into alignment.
  return q == cur.count ? m : nil
}

/// Repeats restoreCollapsed until nothing that started collapsed is still open (layout settles between passes).
/// Returns folders closed and how many are still open (-1 when the layouts could not be aligned).
func restoreUntilSettled(orig: [FolderBox]) -> (closed: Int, stillOpen: Int) {
  var closed = 0
  for attempt in 0..<4 {
    usleep(UInt32(300_000 + attempt * 300_000))
    guard let r = restoreCollapsed(orig: orig) else { return (closed, -1) }
    closed += r.closed
    if r.stillOpen == 0 { return (closed, 0) }
  }
  usleep(400_000)
  _ = sweep()
  let cur = sortedBoxes()
  let origCollapsed = Set(orig.indices.filter { orig[$0].h < collapsedMaxH })
  guard let m = remapOrdinals(prev: orig, cur: cur, justOpened: origCollapsed) else { return (closed, -1) }
  return (closed, origCollapsed.compactMap { m[$0] }.filter { cur[$0].h >= collapsedMaxH }.count)
}

/// Closes every folder that was collapsed in `orig` but is open now; nil if the layouts don't align.
func restoreCollapsed(orig: [FolderBox]) -> (closed: Int, stillOpen: Int)? {
  _ = sweep()
  let cur = sortedBoxes()
  let origCollapsed = Set(orig.indices.filter { orig[$0].h < collapsedMaxH })
  guard let m = remapOrdinals(prev: orig, cur: cur, justOpened: origCollapsed) else { return nil }
  var closed = 0
  let targets = origCollapsed.compactMap { m[$0] }.filter { cur[$0].h >= collapsedMaxH }
  for idx in targets.sorted(by: { cur[$0].relY > cur[$1].relY }) {
    if toggleFolder(cur[idx], expectExpanded: true) { closed += 1 }
    if expandAborted != nil { break }
  }
  return (closed, targets.count - closed)
}

func loadBoxes(_ path: String) -> [FolderBox]? {
  guard let data = FileManager.default.contents(atPath: path),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let raw = obj["folderBoxes"] as? [[String: Any]] else { return nil }
  return raw.compactMap { d in
    guard let x = d["relX"] as? Int, let y = d["relY"] as? Int, let w = d["w"] as? Int,
          let h = d["h"] as? Int, let dp = d["depth"] as? Int else { return nil }
    return FolderBox(relX: x, relY: y, w: w, h: h, depth: dp)
  }.sorted { $0.relY == $1.relY ? $0.depth < $1.depth : $0.relY < $1.relY }
}

var fullSweep = false
var expandedCount = 0
var restoredCount = 0
let savedMouse = CGEvent(source: nil)?.location

if let rIdx = cliArgs.firstIndex(of: "--restore-from"), rIdx + 1 < cliArgs.count {
  guard let orig = loadBoxes(cliArgs[rIdx + 1]) else {
    emitJson(["ok": false, "reason": "bad_layout_file"])
    exit(0)
  }
  if !app.isActive {
    app.activate(options: [])
    usleep(500_000)
  }
  let r = restoreUntilSettled(orig: orig)
  if let saved = origScrollVal { setScroll(saved) }
  if let mPos = savedMouse { CGWarpMouseCursorPosition(mPos) }
  var out: [String: Any] = ["ok": r.stillOpen == 0, "restoredFolders": r.closed, "stillOpen": r.stillOpen]
  if r.stillOpen < 0 { out["reason"] = "layout_mismatch" }
  if let r = expandAborted { out["expandAborted"] = r }
  emitJson(out)
  exit(0)
}

if cliArgs.contains("--expand-all") && scrollSettable {
  if !app.isActive {
    app.activate(options: [])
    usleep(500_000)
  }
  var opened: [Int] = []
  var prev: [FolderBox] = []
  var origBoxes: [FolderBox] = []
  var trackingLost = false
  var justOpened = Set<Int>()
  for round in 0..<8 {
    if round > 0 { usleep(250_000) }
    fullSweep = sweep()
    let cur = sortedBoxes()
    if round == 0 { origBoxes = cur }
    if !prev.isEmpty {
      guard let m = remapOrdinals(prev: prev, cur: cur, justOpened: justOpened) else {
        trackingLost = true
        break
      }
      opened = opened.compactMap { m[$0] }.filter { cur[$0].h >= collapsedMaxH }
    }
    let collapsed = cur.indices.filter { cur[$0].h < collapsedMaxH }
    if collapsed.isEmpty || round == 7 || expandAborted != nil || (round > 0 && justOpened.isEmpty) { break }
    justOpened = []
    // Bottom-up: opening a folder only moves rows below it, so the remaining targets stay put.
    for idx in collapsed.sorted(by: { cur[$0].relY > cur[$1].relY }) {
      if toggleFolder(cur[idx], expectExpanded: false) { justOpened.insert(idx) }
      if expandAborted != nil { break }
    }
    opened.append(contentsOf: justOpened)
    prev = cur
  }
  expandedCount = opened.count
  let snapshotBoxes = folderBoxes
  let snapshotTabs = tabRows
  let snapshotRecents = recentsRelY
  // Restore bottom-up (closing a folder only moves rows below it): tracked folders first, nested ones included,
  // then a pass against the starting layout so any folder still open that started collapsed gets closed.
  if !trackingLost {
    let final = sortedBoxes()
    for idx in opened.sorted(by: { final[$0].relY > final[$1].relY }) {
      if !app.isActive { break }
      if toggleFolder(final[idx], expectExpanded: true) { restoredCount += 1 }
    }
  }
  if app.isActive, !origBoxes.isEmpty {
    let r = restoreUntilSettled(orig: origBoxes)
    restoredCount += r.closed
    if r.stillOpen < 0 {
      expandAborted = "could not re-align with starting layout; some folders may still be open"
    } else if r.stillOpen > 0 {
      expandAborted = "\(r.stillOpen) folder(s) that started collapsed are still open"
    }
  }
  if trackingLost && expandAborted == nil { expandAborted = "lost track while expanding; restored from starting layout" }
  folderBoxes = snapshotBoxes
  tabRows = snapshotTabs
  recentsRelY = snapshotRecents
} else {
  fullSweep = sweep()
}

if let saved = origScrollVal { setScroll(saved) }
if let m = savedMouse, cliArgs.contains("--expand-all") { CGWarpMouseCursorPosition(m) }

let filteredBoxes = folderBoxes
  .sorted { $0.relY == $1.relY ? $0.depth < $1.depth : $0.relY < $1.relY }

let filteredTabs = tabRows
  .sorted { $0.relY == $1.relY ? $0.depth < $1.depth : $0.relY < $1.relY }

let boxDicts: [[String: Any]] = filteredBoxes.map {
  ["relX": $0.relX, "relY": $0.relY, "w": $0.w, "h": $0.h, "depth": $0.depth]
}
let tabDicts: [[String: Any]] = filteredTabs.map {
  [
    "relX": $0.relX,
    "relY": $0.relY,
    "w": $0.w,
    "h": $0.h,
    "depth": $0.depth,
    "title": $0.title,
    "focused": $0.focused,
  ]
}

let menuSections = readMoveToGroupMenus(axApp, maxDepth: 5)
var payload: [String: Any] = [
  "ok": true,
  "listHeight": Int(round(listH)),
  "viewportHeight": Int(round(viewportH)),
  "origScrollVal": origScrollVal ?? 0.0,
  "scrolledSteps": scrolledSteps,
  "fullSweep": fullSweep,
  "expandedFolders": expandedCount,
  "restoredFolders": restoredCount,
  // Dia lists unpinned tabs and their folders under the "Recents" header; keep them and mark where it starts.
  "recentsRelY": recentsRelY == Int.max ? -1 : recentsRelY,
  "folderBoxes": boxDicts,
  "tabs": tabDicts,
]
if let reason = expandAborted { payload["expandAborted"] = reason }
if let ms = menuSections {
  payload["pinnedGroups"] = ms.pinned
  payload["unpinnedGroups"] = ms.unpinned
}
emitJson(payload)
