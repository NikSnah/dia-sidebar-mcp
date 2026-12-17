# dia-sidebar-mcp

An MCP server for reading, searching, tidying, and organizing the **Dia browser sidebar** on macOS (profiles, pinned/unpinned tabs, tab groups, bookmarks, auto-archive, and browsing history).

It also ships **Dia Agent Sidebar**, a Chrome side panel extension that uses Claude (or any OpenAI-compatible model) to understand pages and organize your sidebar, with an optional Native Companion that connects it to this server.

Built against **Dia 1.61.0** (`Dia.sdef`, Bookmarks schema `v1`, `StorableAutoArchive.json` schema `v2`).

> Unofficial project. Not affiliated with or endorsed by The Browser Company. Dia's menus and data formats can change between releases.

## Requirements

- macOS with [Dia](https://www.diabrowser.com/) installed
- Node.js 22.13+ (uses `node:sqlite`)
- Xcode Command Line Tools (`xcode-select --install`) to build the Swift accessibility helper
- macOS permissions for the app that runs the server: Automation (control Dia) and Accessibility (Dia's menus); Screen Recording only for `dia_screenshot`

## Quick start

```bash
git clone https://github.com/NikSnah/dia-sidebar-mcp.git
cd dia-sidebar-mcp
npm install
npm test            # builds dist/ (TypeScript + dist/dia-ax-tree) and runs the unit tests
```

Add it to **Claude Code**:

```bash
claude mcp add --scope user dia-sidebar -- node "$PWD/dist/index.js"
```

Or to **Claude Desktop** (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "dia-sidebar": { "command": "node", "args": ["/absolute/path/to/dia-sidebar-mcp/dist/index.js"] }
  }
}
```

Then ask your assistant something like *"Show my Dia tabs grouped by folder"* or *"Find duplicate tabs in my Personal profile"*. Set `DIA_MCP_READONLY=1` to try it without any changes to Dia.

---

## Capabilities & limits

| Operation | How | Sync-safe |
|---|---|---|
| List profiles, tabs, pinned state, layout | Live AppleScript (`Dia.sdef`) | Yes |
| Open tabs in a profile | Live AppleScript | Yes |
| Move tabs between profiles (no focus steal) | Live AppleScript (`move`) | Yes |
| Close tabs, focus tab/profile, switch layout | Live AppleScript | Yes |
| Run JavaScript in a tab (`DIA_MCP_ALLOW_JS=1`) | Live AppleScript | Yes |
| Pin / unpin a tab | `Tabs ▸ Pin/Unpin Tab` menu | Yes |
| Create a group / move tab to group / rename tab | `Tabs` menu (1–5 level `Parent > Subfolder` paths) | Yes |
| Read bookmarks, auto-archive, browsing history | Read-only local files | n/a |
| Reconstruct sidebar folder/tab tree skeleton | macOS `AXMainWindow` geometry + `Dia.sdef` DFS order | Read-only |
| Exact full tree (every folder opened, then restored) | `dia-ax-tree --expand-all`: clicks folder headers, scans, re-collapses | Yes |

Dia encrypts `tabs.db` (SQLCipher) and does not expose group membership in `Dia.sdef`. Because all mutations go through live AppleScript or Dia's own menus (never offline file edits), every change syncs normally without restarting Dia.

### Notes & gotchas

- **Duplicate group names**: `Tabs ▸ Move to Group` lists groups by name. If a name appears more than once (e.g. `Group 60`), `dia_organize_tabs` refuses to guess which one to target — rename duplicates in Dia first.
- **No tab reload command**: `Dia.sdef` does not implement a `reload` command on `tab`.
- **Pinned tabs cannot be closed directly**: Dia ignores AppleScript `close` on pinned tabs, so `dia_close_tabs` refuses pinned tabs until unpinned.
- **Lazy `Tabs` menu refresh**: Dia updates dynamic `Tabs` menu items (`Pin`/`Unpin`, `Move to Group`) when the menu opens. `Move to Group` is read through the Swift helper (~0.45s instead of up to ~7s via AppleScript); fresh reads first open and close `Tabs`, because a closed menu still lists folders Dia deleted after a move emptied them.
- **Menus close with `AXCancel`, never Escape**: Dia ignores Escape on menus opened by automation and stops answering AppleScript while any menu is open, which shows up as `AppleEvent timed out (-1712)` on every later call. All scripts close menus with `perform action "AXCancel"`.
- **Inline rename guard**: new group names and tab renames are typed only after `dia-ax-tree --focus-check` confirms Dia's inline rename field (a native text field, not page content) has focus. Keep the full sidebar visible (not auto-hidden/compact) while organizing.
- **`Recents` section**: new unpinned tabs and folders made from them appear under the sidebar `Recents` header; the scanner includes them.
- **Non-ASCII menu names**: `osascript` `system attribute` mangles non-ASCII characters such as `…`. Menu items are matched by ASCII prefix, and `Move to Group` items are clicked by their 1-based menu index resolved in Node.
- **Encrypted stores untouched**: `tabs.db`, `assistant.db`, `custom_skills_database.db`, `Cookies`, `Login Data`, `mcp_auth.db`, and `EncryptedBookmarks2` are never read or modified.

---

## Tools (16 core + 1 opt-in)

### Read & analyze
- `dia_status` — Dia running state, window layout (`sidebar` / `tabStrip`), profiles and tab counts, menu groups (flags duplicates), Automation/Accessibility health, and data file checks.
- `dia_list_tabs` — Bulk-read live tabs, optionally filtered by `profile`, `pinned`, `domain`, or `query`, with optional `withHistory: true` (`visitCount`, `lastVisit`).
- `dia_search` — Unified search across `tabs`, `bookmarks`, `archive`, and `history`.
- `dia_bookmarks` — Read `User Data/Default/Bookmarks` as a folder tree or flat list.
- `dia_tidy_report` — Finds exact duplicates, tracking-stripped duplicates (`utm_*`, `fbclid`, etc.), stale tabs (via `History`), unpinned domain clusters (4+ tabs on one host), auto-named `Group N` groups, duplicate group names, and optional dead links (`checkDeadLinks: true`).
- `dia_digest` — Summarizes recent `History` visits by host and cross-references open tabs across profiles.
- `dia_export_markdown` — Exports tabs (pinned/unpinned) and optional bookmarks to markdown.
- `dia_screenshot` — Captures the visible Dia browser window (`screencapture -l`) as JPEG/PNG so agents can inspect what is on screen (optionally focuses a profile or tab first).
- `dia_read_page` — Extracts title, URL, selected text, headings, and body text from a live Dia tab (defaults to active tab; requires launching Dia with `--enable-applescript-javascript`).

### Organize & act
- `dia_open_tabs` — Batch open 1..15 URLs in a profile; optionally pin or file into an existing or newly created group (supports nested `"Parent > Subfolder"` paths up to 5 levels).
- `dia_organize_tabs` — Batch move tabs across profiles, assign/create nested groups (`"Parent > Subfolder"` up to 5 levels), pin/unpin idempotently, or rename a single tab.
- `dia_close_tabs` — Close explicit bounded `tabIds` (1..200). Automatically takes a safety snapshot before closing >5 tabs (`snapshotFirst` default).
- `dia_focus` — Focus a profile or tab, and/or switch `layout` (`sidebar` | `tabStrip`).
- `dia_execute_js` — Run JavaScript in a tab (only registered when `DIA_MCP_ALLOW_JS=1`).

### Snapshots
- `dia_snapshot` — Save live profiles, tabs, pinned state, group names, and a copy of `Bookmarks` to `~/.dia-sidebar-mcp/snapshots/`.
- `dia_snapshot_diff` — List snapshots (when `name` is omitted) or diff a snapshot against live Dia.
- `dia_restore_snapshot` — Reopen missing tabs into their original profile and re-pin them (`dryRun` defaults to `true`).

---

## Install & register

See [Quick start](#quick-start).

### Permissions & environment

- **Automation**: macOS prompts once to let your terminal/client control `Dia`.
- **Accessibility**: Required for menu-driven tools (pin/unpin, create/move to group, rename, listing groups).
- **Screen Recording**: Required for `dia_screenshot` (`System Settings > Privacy & Security > Screen & System Audio Recording`).
- **AppleScript JavaScript**: `dia_read_page` and `dia_execute_js` require launching Dia with `--enable-applescript-javascript` (`open -a Dia --args --enable-applescript-javascript`); otherwise Dia returns error `-10006`. Without that flag, use `dia_screenshot` or the Dia Agent Sidebar extension.
- `DIA_MCP_READONLY=1` — Disables all mutating tools (`dia_open_tabs`, `dia_organize_tabs`, `dia_close_tabs`, `dia_restore_snapshot` with `dryRun: false`, `dia_execute_js`).
- `DIA_MCP_ALLOW_JS=1` — Registers `dia_execute_js` (off by default).

### Sidebar tree scanner (`dist/dia-ax-tree`)

Swift helper built by `npm run build` (macOS, needs Accessibility permission). Dia exposes folders to Accessibility only as unnamed boxes, so folder names come from `Tabs ▸ Move to Group` in the same order, and tabs come from `Dia.sdef`.

| Mode | What it does |
|---|---|
| *(none)* | Scrolls the sidebar and reports visible tab rows and folder boxes. Tabs inside collapsed folders are not visible. |
| `--expand-all` | Opens every collapsed folder (bottom-up, rechecking focus, hit target and folder state before each click), scans every tab row, then closes exactly the folders it opened and restores scroll and mouse. ~40s for ~50 folders; Dia must stay in front. Rows then pair with `Dia.sdef` tabs by position, so every tab gets its exact folder path. |
| `--restore-from <scan.json>` | Re-closes every folder that was collapsed in a saved scan (recovery if a run is interrupted). |
| `--menu` | Prints `Move to Group` entries without opening any menu. |
| `--focus-check` | Prints `ok` only when a native text field outside web content has focus. |

---

## Dia Agent Sidebar Extension (`extension/`)

A zero-build Manifest V3 Chrome Side Panel extension that embeds your own AI sidebar inside Dia for **understanding pages** and **organizing your sidebar**, powered by a native **Anthropic Claude API Agent Harness** (`agent.js`) or any OpenAI-compatible HTTP endpoint:

- **Claude API Agent Harness (`agent.js`)**: Direct `https://api.anthropic.com/v1/messages` streaming tool-use loop with zero-round-trip context prefetching (`tabId`-pinned), live tool pills (`get_active_page`, `read_tab`, `capture_page_screenshot` downscaled to `<=1568px`, `inspect_sidebar`, `propose_sidebar_plan`, `remember_fact`, plus `search_dia_history_bookmarks` and `snapshot_dia_sidebar` when Native Companion is installed), prompt caching, `429`/`503`/`529` backoff retry, and token + `~$` cost readout. Includes a quick **Haiku 4.5 / Sonnet 4.6** switcher in the composer and **Test connection** button in Settings.
- **Dia Agent features (`dia-features.js`)**: `@tab` / `@History` / `@Bookmarks` mention chips, built-in and custom `/skills`, opt-in live `Web` search (`web_search_20250305`) with clickable citation pills, right-click context menus (*Ask/Explain/Summarize*), `Cmd+Shift+E` shortcut, `ai` address-bar omnibox keyword, Personalization & Memory (`remember_fact`), persistent secret-redacted chat threads, and YouTube transcript reading.
- **Chat & Organize views**: Instant local sidebar audit, interactive checkbox **AI Organize Plan** cards (profile-scoped with nested subfolder groups), and **1-click Undo** (reopens closed HTTP(S) tabs, ungroups groups, and reverts pin changes).
- **Organize at scale**: `/organize` asks the Native Companion for the full expanded tree (one shared ~40s scan per run, reused for 2 minutes, dropped after an apply), so the plan sees every tab including sleeping ones inside collapsed folders. Sleeping tabs are filed by Dia id through the Native Companion. Plans and applies cover up to 120 tabs; run `/organize` again until no loose tabs or `Group N` folders remain.
- **Dedicated Settings & Encrypted Key Vault (`options.html`)**: Store your `sk-ant-…` or OpenAI-compatible key via **AES-256-GCM passphrase encryption** (`PBKDF2-SHA256`, 310k iterations, min 12-char passphrase), **macOS Keychain** (zero passphrase via Native Companion), or **Session-only** (memory only). Auto-locks after 30 minutes of inactivity or macOS screen lock.
- **Golden Eval (`npm run eval`)**: 9 realistic fixtures covering 40-tab sidebars, vague-title `read_tab`, sparse canvas screenshot fallback, and prompt-injection defense (`npm run eval -- --dry-run` offline, or `ANTHROPIC_API_KEY=... npm run eval` live).
- **Local Logger & Live Debugger (`debug.html`)**: Click **Settings -> Open Debugger** to inspect Dia MV3 capability checks, run zero-cost DOM/screenshot/sidebar/native probes, stream secret-redacted logs (`sk-*`, `Bearer`, passphrases, and image data URLs auto-redacted), and export diagnostic JSON. Run `npm run watch-logs` and toggle **Stream to local watcher (`127.0.0.1:47821`)** in Debugger to mirror extension logs into `~/.dia-sidebar-mcp/extension-live.log`; set `DIA_NATIVE_DEBUG=1` to trace Native Companion requests into `~/.dia-sidebar-mcp/native-host.log`.

### Install in Dia

1. Open `dia://extensions` in Dia and enable **Developer mode** (top right).
2. Click **Load unpacked** and select `dia-sidebar-mcp/extension/`. Copy the 32-char extension ID from the card.
3. Click the **Dia Agent Sidebar** icon in the toolbar (or Extensions menu) to open the side panel, click **Settings**, and configure your provider:
   - **Anthropic Claude API (Default)**: Provider `Anthropic Claude API (Agent Harness)`, base URL `https://api.anthropic.com/v1`, model `claude-sonnet-4-6` (or `claude-haiku-4-5`), and your `sk-ant-…` key. Click **Test connection** to verify key & CORS.
   - **OpenAI / OpenRouter / LiteLLM**: Provider `OpenAI-compatible`, base URL `https://api.openai.com/v1`, model `gpt-4o-mini`, and API key.
   - **Ollama (local)**: Provider `OpenAI-compatible`, `http://localhost:11434/v1`, model `llama3.2`, leave API key blank.
4. *(Optional — Native Companion for macOS Keychain & History/Snapshot tools)*:
   ```bash
   npm run build && npm run install-native-host -- <32-char-extension-id>
   ```
   Then click **Reload** on the extension in `dia://extensions` and check **Settings -> Native Companion**.

---

## Safety

- Never interpolates user or tab strings into AppleScript source — values travel exclusively via `DIA_ARG_*` environment variables read with `system attribute`.
- Destructive tools accept explicit bounded ID lists only (no close-by-pattern).
- Bulk closes (>5 tabs) auto-snapshot first unless `snapshotFirst: false`.
- Every mutation and snapshot logs to `~/.dia-sidebar-mcp/audit.log`.
- Mouse clicks happen only in `--expand-all` / `--restore-from`, only on a folder header that hit-testing confirms belongs to Dia (never a tab, button or text field), and only while Dia is the active app.
- Text is typed only into Dia's inline rename field (see *Inline rename guard*).
- `History` is always copied to a temp file before opening read-only with `node:sqlite`, and cleaned up immediately.

## Privacy

- Everything runs locally. The MCP server and Native Companion talk only to Dia and local files.
- The extension sends page text, screenshots and sidebar data only to the AI provider you configure, and only when you ask it something.
- Snapshots, audit and debug logs stay in `~/.dia-sidebar-mcp/` and are secret-redacted.

## Troubleshooting

- **Every Dia call fails with `AppleEvent timed out (-1712)`**: a Dia menu is stuck open. Close it with `osascript -e 'tell application "System Events" to tell process "Dia" to perform action "AXCancel" of menu 1 of menu bar item "Tabs" of menu bar 1'`; if that doesn't recover it, quit and reopen Dia.
- **Agent sidebar shows 0 tabs**: reload the extension in `dia://extensions` after updating, and check **Settings -> Native Companion**.
- **Folders left open after an interrupted full scan**: save a normal scan beforehand (`dist/dia-ax-tree > before.json`) and run `dist/dia-ax-tree --restore-from before.json`.

## Data read on disk

| Path | Used for |
|---|---|
| `~/Library/Application Support/Dia/User Data/Default/History` | Visit counts and recency (copied first) |
| `~/Library/Application Support/Dia/User Data/Default/Bookmarks` | Bookmark tree and search (schema `v1`) |
| `~/Library/Application Support/Dia/StorableAutoArchive.json` | Auto-archived tabs search (schema `v2`) |

## Project layout

| Path | What it is |
|---|---|
| `src/` | MCP server (`index.ts`), Dia AppleScript/menu automation (`live.ts`, `menu.ts`), Native Companion (`native-host.ts`), sidebar tree reconstruction (`sidebar-tree.ts`), Swift accessibility helper (`dia-ax-tree.swift`) |
| `extension/` | Dia Agent Sidebar (Manifest V3 side panel, no build step) |
| `scripts/` | Native Companion installer and local log watcher |
| `test/` | Unit tests (`npm test`) and extension end-to-end tests (`npm run test:e2e`) |
| `eval/` | Golden eval for the organize agent (`npm run eval`) |

## Contributing & security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
