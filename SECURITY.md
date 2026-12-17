# Security Policy

## Reporting a vulnerability

Please report security issues privately through
[GitHub Security Advisories](https://github.com/NikSnah/dia-sidebar-mcp/security/advisories/new)
instead of opening a public issue. Include steps to reproduce and the version or commit you tested.
You can expect an acknowledgement within a few days.

## What this project can touch

- **MCP server and Native Companion** run locally with your user's macOS permissions. They drive Dia through
  AppleScript (`Dia.sdef`), Dia's own menus (Accessibility), and, during a full sidebar scan, mouse clicks on
  verified folder headers. They read Dia's `Bookmarks`, `StorableAutoArchive.json`, and a temporary copy of
  `History`. Encrypted Dia stores (`tabs.db`, cookies, login data) are never read.
- **Browser extension** sends page text, screenshots, and sidebar data only to the AI provider you configure
  (Anthropic or an OpenAI-compatible endpoint). API keys are stored encrypted (AES-256-GCM, PBKDF2), in the macOS
  Keychain via the Native Companion, or in session memory only.
- Nothing is sent to the project authors.

## Design rules contributors must keep

- Never interpolate user, tab, or page strings into AppleScript source; pass them through `DIA_ARG_*`
  environment variables.
- Destructive actions take explicit, bounded ID lists; bulk closes snapshot first.
- Never type into Dia unless its inline rename field has focus (`dia-ax-tree --focus-check`).
- Logs must stay secret-redacted (`sk-*`, `Bearer`, passphrases, image data URLs).
