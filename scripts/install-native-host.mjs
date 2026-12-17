#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOST_NAME = "com.dia_sidebar_mcp.host";
const args = process.argv.slice(2);
const uninstall = args.includes("--uninstall");
const extId = args.find((a) => !a.startsWith("-"))?.trim();

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hostEntry = join(repoRoot, "dist", "native-host.js");
const stateDir = join(homedir(), ".dia-sidebar-mcp");
const wrapperPath = join(stateDir, "native-host.sh");

const appSupport = join(homedir(), "Library", "Application Support");
const manifestDirs = [
  join(appSupport, "Dia", "User Data", "NativeMessagingHosts"),
  join(appSupport, "Dia", "NativeMessagingHosts"),
  join(appSupport, "Google", "Chrome", "NativeMessagingHosts"),
  join(appSupport, "Chromium", "NativeMessagingHosts"),
];

if (uninstall) {
  const { rmSync } = await import("node:fs");
  rmSync(wrapperPath, { force: true });
  for (const dir of manifestDirs) {
    const target = join(dir, `${HOST_NAME}.json`);
    rmSync(target, { force: true });
    console.log(`Removed ${target}`);
  }
  process.exit(0);
}

if (!extId || !/^[a-p]{32}$/.test(extId)) {
  console.error("Usage: npm run install-native-host -- <32-char-extension-id>");
  console.error("Copy the extension ID from dia://extensions (Dia Agent Sidebar card).");
  process.exit(1);
}

if (!existsSync(hostEntry)) {
  console.error(`Missing ${hostEntry}. Run "npm run build" first.`);
  process.exit(1);
}

mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const shQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const wrapperScript = `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(hostEntry)}\n`;
writeFileSync(wrapperPath, wrapperScript, "utf8");
chmodSync(wrapperPath, 0o755);

const manifest = {
  name: HOST_NAME,
  description: "Dia Agent Sidebar Native Companion (macOS Keychain & Dia MCP bridge)",
  path: wrapperPath,
  type: "stdio",
  allowed_origins: [`chrome-extension://${extId}/`],
};

for (const dir of manifestDirs) {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${HOST_NAME}.json`);
  writeFileSync(target, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  console.log(`Installed ${target}`);
}

console.log(`Wrapper: ${wrapperPath}`);
console.log("Reload Dia Agent Sidebar in dia://extensions and check Settings -> Native Companion.");
