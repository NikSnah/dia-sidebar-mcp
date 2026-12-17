import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import * as live from "./live.js";
import { TMP_DIR } from "./paths.js";

const execFileAsync = promisify(execFile);

export interface WindowCandidate {
  id: number;
  width: number;
  height: number;
  onScreen?: boolean;
}

/** Picks the main Dia window ID (ignoring 30px titlebar strips and 0x0 helpers). */
export function pickDiaWindow(windows: WindowCandidate[]): number | null {
  const real = windows.filter((w) => w.width >= 200 && w.height >= 200);
  if (real.length === 0) return null;
  const onScreen = real.filter((w) => w.onScreen === true);
  const pool = onScreen.length > 0 ? onScreen : real;
  pool.sort((a, b) => b.width * b.height - a.width * a.height);
  return pool[0].id;
}

export async function findDiaWindowId(): Promise<number> {
  const script = `
ObjC.import("CoreGraphics");
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionAll | $.kCGWindowListExcludeDesktopElements, 0)));
const dia = (list || [])
  .filter(w => w.kCGWindowOwnerName === "Dia" && w.kCGWindowLayer === 0)
  .map(w => ({
    id: Number(w.kCGWindowNumber),
    width: Number(w.kCGWindowBounds && w.kCGWindowBounds.Width || 0),
    height: Number(w.kCGWindowBounds && w.kCGWindowBounds.Height || 0),
    onScreen: Boolean(w.kCGWindowIsOnscreen)
  }));
JSON.stringify(dia);`;

  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], {
    timeout: 10_000,
  });
  const candidates = JSON.parse(stdout.trim() || "[]") as WindowCandidate[];
  const chosen = pickDiaWindow(candidates);
  if (chosen === null) {
    throw new Error("No visible Dia browser window found to capture.");
  }
  return chosen;
}

async function getPixelWidth(imagePath: string): Promise<number> {
  const { stdout } = await execFileAsync("sips", ["-g", "pixelWidth", imagePath], {
    timeout: 10_000,
  });
  const match = stdout.match(/pixelWidth:\s*(\d+)/);
  return match ? Number(match[1]) : 0;
}

export interface CaptureResult {
  base64: string;
  mimeType: "image/jpeg" | "image/png";
  bytes: number;
  windowId: number;
}

export async function captureDiaWindow(
  opts: { maxWidth?: number; format?: "png" | "jpeg" } = {},
): Promise<CaptureResult> {
  const format = opts.format ?? "jpeg";
  const maxWidth = opts.maxWidth ?? 1600;
  const windowId = await findDiaWindowId();
  const ext = format === "jpeg" ? "jpg" : "png";
  const tmpPath = join(TMP_DIR, `dia-shot-${process.pid}-${randomUUID()}.${ext}`);

  try {
    await execFileAsync(
      "screencapture",
      ["-x", "-o", "-l", String(windowId), "-t", ext, tmpPath],
      { timeout: 15_000 },
    );

    if (!existsSync(tmpPath) || statSync(tmpPath).size === 0) {
      throw new Error(
        "Screen capture produced no output. Grant Screen Recording permission for the app " +
          "running this MCP server in System Settings > Privacy & Security > Screen & System Audio Recording.",
      );
    }

    const width = await getPixelWidth(tmpPath).catch(() => 0);
    if (width > maxWidth) {
      await execFileAsync("sips", ["-Z", String(maxWidth), tmpPath], { timeout: 15_000 });
    }

    const buf = readFileSync(tmpPath);

    return {
      base64: buf.toString("base64"),
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      bytes: buf.length,
      windowId,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/screencapture|could not create image|not permitted/i.test(msg)) {
      throw new Error(
        `Failed to capture Dia window ${windowId}. Check System Settings > Privacy & Security > ` +
          `Screen & System Audio Recording permission. (${msg})`,
      );
    }
    throw error;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

export function buildExtractJs(maxChars = 12000): string {
  const safe = Number.isFinite(maxChars) ? Math.trunc(maxChars) : 12000;
  const clamped = Math.min(Math.max(safe, 500), 100_000);
  return `(() => {
  const limit = ${clamped};
  const sel = String(window.getSelection ? window.getSelection() : "").trim();
  const headings = Array.from(document.querySelectorAll("h1,h2,h3"))
    .slice(0, 20)
    .map(el => (el.innerText || "").trim())
    .filter(Boolean);
  const raw = (document.body && (document.body.innerText || document.body.textContent)) || "";
  const clean = raw.replace(/\\n{3,}/g, "\\n\\n").trim();
  return JSON.stringify({
    title: document.title || "",
    url: location.href || "",
    selection: sel.slice(0, 2000),
    headings,
    text: clean.slice(0, limit),
    truncated: clean.length > limit
  });
})()`;
}

export interface PageContent {
  title: string;
  url: string;
  selection: string;
  headings: string[];
  text: string;
  truncated: boolean;
}

export async function readPageContent(tabId: string, maxChars = 12000): Promise<PageContent> {
  try {
    const raw = await live.executeJs(tabId, buildExtractJs(maxChars));
    return JSON.parse(raw) as PageContent;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not read page DOM via AppleScript (${msg}). ` +
        `If Dia blocks AppleScript JavaScript execution in release builds, use dia_screenshot for visual access or the Dia Agent Sidebar extension.`,
    );
  }
}
