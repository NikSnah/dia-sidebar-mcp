# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Development setup

Requirements: macOS, [Dia](https://www.diabrowser.com/), Node.js 22.13+ (uses `node:sqlite`), and Xcode Command
Line Tools (`xcode-select --install`) for the Swift accessibility helper.

```bash
npm install
npm test          # builds TypeScript + dist/dia-ax-tree, then runs unit tests
npm run test:e2e  # extension end-to-end tests (needs a Playwright Chromium: npx playwright install chromium)
npm run eval -- --dry-run   # offline golden eval; drop --dry-run and set ANTHROPIC_API_KEY for a live run
```

The extension in `extension/` has no build step: load it unpacked from `dia://extensions` and click **Reload**
after changes. Native Companion changes need `npm run build`.

## Pull requests

- Keep changes focused, and add or update a test in `test/` for new logic.
- Run `npm test` before opening the PR; CI runs the same command on macOS.
- Follow the safety rules in [SECURITY.md](SECURITY.md) for anything that drives Dia or handles secrets.
- Don't commit personal data: real tab titles, URLs, profile names, logs, or snapshots. Use `example.com`-style
  fixtures.

## Testing against a live Dia

Menu automation needs Accessibility permission for your terminal. While a test drives Dia, keep Dia in front with
the full sidebar visible (not auto-hidden) and don't use the mouse during a full sidebar scan (`--expand-all`).
If Dia stops answering AppleScript (`-1712`), see Troubleshooting in the README.
