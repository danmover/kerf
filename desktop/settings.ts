// The desktop app's own settings, kept in a small JSON file next to Kerf's
// data. Graphics switches have to be in place before Chromium starts its GPU
// process, so they are read synchronously at launch and changed by restarting.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

/** How Chromium talks to the graphics card. `auto` is Chromium's own choice: Direct3D 11 on Windows. */
export type GraphicsBackend = "auto" | "d3d11" | "vulkan" | "gl";

/** The window's own material behind Kerf's bars and panels: the system's (Mica, vibrancy) where it has one, or none. */
export type WindowMaterial = "auto" | "none";

export interface DesktopSettings {
  graphics: GraphicsBackend;
  material: WindowMaterial;
  /** the interface size: the whole window scaled, one of ZOOMS */
  zoom: number;
  /** Kerf's tools for the person's own Claude Code (desktop/mcp.ts): off until they turn it on in Settings → AI */
  claudeCode: {
    enabled: boolean;
    port: number;
    token: string;
    /** how Kerf added its bridge to Claude Code with Connect, so a moved or updated Kerf can put it right; null when it hasn't */
    registered: { command: string; args: string[] } | null;
    /** the same for the Claude desktop app (desktop/claudeApp.ts) */
    app?: { command: string; args: string[] } | null;
  };
}

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

/** A saved command and its arguments, or null when the file has none or something else. */
function spec(x: unknown): { command: string; args: string[] } | null {
  const c = x as { command?: unknown; args?: unknown } | null | undefined;
  return c && typeof c.command === "string" && Array.isArray(c.args) && c.args.every((a) => typeof a === "string") ? { command: c.command, args: c.args as string[] } : null;
}

const DEFAULTS: DesktopSettings = { graphics: "auto", material: "auto", zoom: 1, claudeCode: { enabled: false, port: 47615, token: "", registered: null } };

/** Interface sizes on offer (Settings → Appearance, and Ctrl or ⌘ with + - 0): the whole window scaled, so text and lines stay sharp. */
export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5];

/** The offered size nearest a factor (an old file, or a size set elsewhere). */
export function nearestZoom(f: number): number {
  if (!Number.isFinite(f) || f <= 0) return 1;
  return ZOOMS.reduce((a, b) => (Math.abs(b - f) < Math.abs(a - f) ? b : a));
}

/** One size bigger (1) or smaller (-1), staying within the sizes on offer. */
export function stepZoom(f: number, dir: 1 | -1): number {
  const i = ZOOMS.indexOf(nearestZoom(f));
  return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))];
}

/** Backends worth offering: only Windows has a real choice between them. */
export function backendsFor(platform: NodeJS.Platform): GraphicsBackend[] {
  return platform === "win32" ? ["auto", "d3d11", "vulkan", "gl"] : ["auto"];
}

/**
 * The material the window gets: Mica on Windows 11 from 22H2 (build 22621, the first to give it to any window),
 * vibrancy on a Mac, none anywhere else or when turned off. `release` is os.release().
 */
export function materialFor(platform: NodeJS.Platform, release: string, want: WindowMaterial): "mica" | "vibrancy" | null {
  if (want === "none") return null;
  if (platform === "darwin") return "vibrancy";
  if (platform !== "win32") return null;
  const build = Number(release.split(".")[2]);
  return Number.isFinite(build) && build >= 22621 ? "mica" : null;
}

function readJson<T>(file: string): Partial<T> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function writeJson(file: string, v: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  // written whole and then swapped in, because Claude Code's bridge reads the settings while Kerf runs
  writeFileSync(`${file}.tmp`, JSON.stringify(v, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
}

export function loadSettings(dir: string, platform: NodeJS.Platform): DesktopSettings {
  const s = { ...DEFAULTS, ...readJson<DesktopSettings>(join(dir, "desktop-settings.json")) };
  if (!backendsFor(platform).includes(s.graphics)) s.graphics = "auto";
  if (s.material !== "none") s.material = "auto";
  s.zoom = nearestZoom(Number(s.zoom));
  const cc = (s.claudeCode ?? {}) as Partial<DesktopSettings["claudeCode"]>;
  s.claudeCode = {
    enabled: cc.enabled === true,
    port: Number.isInteger(cc.port) && cc.port! >= 1024 && cc.port! < 65536 ? cc.port! : DEFAULTS.claudeCode.port,
    token: typeof cc.token === "string" && cc.token.length >= 32 ? cc.token : "",
    registered: spec(cc.registered),
    app: spec(cc.app),
  };
  return s;
}

export function saveSettings(dir: string, s: DesktopSettings) {
  writeJson(join(dir, "desktop-settings.json"), s);
}

export function loadWindowState(dir: string): WindowState | null {
  const s = readJson<WindowState>(join(dir, "window-state.json"));
  if (!(Number(s.width) >= 400 && Number(s.height) >= 300)) return null;
  return { x: s.x, y: s.y, width: Number(s.width), height: Number(s.height), maximized: !!s.maximized };
}

export function saveWindowState(dir: string, s: WindowState) {
  try {
    writeJson(join(dir, "window-state.json"), s);
  } catch {
    /* a read-only profile: the window opens at its default size next time */
  }
}
