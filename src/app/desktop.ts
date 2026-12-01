// What the desktop app (desktop/preload.ts) adds to the page. In a browser
// none of this exists and desktop() returns null.

export type GraphicsBackend = "auto" | "d3d11" | "vulkan" | "gl";

export interface DesktopInfo {
  version: string;
  platform: string;
  electron: string;
  chrome: string;
  /** the backend chosen in Settings, used from the next start */
  graphics: GraphicsBackend;
  /** the backend this launch is using */
  running: GraphicsBackend;
  backends: GraphicsBackend[];
  /** the backend Kerf switched back to Auto from at this launch because it couldn't start 3D, or "" */
  resetFrom?: string;
  /** the window's own material behind the chrome now (Windows 11's Mica, a Mac's vibrancy), or null; missing from older desktop apps */
  material?: WindowMaterial | null;
  /** this computer has a material to offer */
  materials?: boolean;
  /** the interface size (the whole window scaled) and the sizes on offer; missing from older desktop apps */
  zoom?: number;
  zooms?: number[];
}

export type WindowMaterial = "mica" | "vibrancy";

/** Kerf's tools served to the person's own Claude Code (desktop/mcp.ts). */
export interface ClaudeCodeInfo {
  enabled: boolean;
  running: boolean;
  url: string;
  token: string;
  /** why the server could not start, e.g. every port taken */
  error: string;
  /** the last program that connected since Kerf started, e.g. "claude-code 2.1.323" */
  lastConnect?: { at: number; client: string } | null;
  /** the last time a program was turned away for a missing or old token */
  lastRefused?: { at: number; why: "no-token" | "wrong-token" } | null;
  /** the local pipe Kerf's bridge connects to, or "" */
  pipe?: string;
  /** Kerf added its bridge to Claude Code with Connect */
  registered?: boolean;
  /** the terminal command that does what Connect does */
  bridgeCommand?: string;
  /** the Claude desktop app: on this computer, and with Kerf's bridge in its settings as it is now */
  app?: { installed: boolean; added: boolean };
}

/** One line of what Connect did or what Check found: ok true passes, false is what's wrong, null is worth knowing. */
export interface ClaudeCodeStep {
  ok: boolean | null;
  t: string;
  d?: string;
}

export interface ClaudeCodeReport {
  ok: boolean;
  steps: ClaudeCodeStep[];
  info: ClaudeCodeInfo;
}

export interface ClaudeCodeBridge {
  info(): Promise<ClaudeCodeInfo>;
  setEnabled(on: boolean): Promise<ClaudeCodeInfo>;
  newToken(): Promise<ClaudeCodeInfo>;
  /** turn Kerf's tools on and add Kerf to Claude Code, replacing any old connection */
  connect(): Promise<ClaudeCodeReport>;
  /** check every link between Claude Code and Kerf */
  check(): Promise<ClaudeCodeReport>;
  /** turn Kerf's tools on and add Kerf to the Claude desktop app too (missing from desktop apps built before it) */
  connectApp?(): Promise<ClaudeCodeReport>;
  /** `client`: the program that asked, as it named itself ("claude-code 2.1.40"), when Kerf's bridge passed it on */
  serve(page: { run(id: number, method: string, params: unknown, client?: string): Promise<unknown>; cancel(id: number): void }): Promise<void>;
}

/** Who is signed in to the desktop app (desktop/access/), each account locked to one computer. */
export interface AccessInfo {
  user: string;
  role: string;
  /** this computer's code, XXXX-XXXX-XXXX-XXXX */
  computer: string;
  /** started on the saved sign-in because the sign-in server couldn't be reached */
  offline: boolean;
  /** when the saved sign-in runs out if the server stays out of reach */
  until: number;
  /** signed in as the owner on the PC with the owner key: can manage accounts */
  owner: boolean;
  stay: boolean;
  /** other accounts that have signed in on this computer */
  others: number;
}

/** An account, as the owner sees it. */
export interface AccessUser {
  user: string;
  role: string;
  /** the computers it is locked to: code, when it was locked, last sign-in, and what the app said it was */
  computers: { c: string; at: number; seen: number; app?: string }[];
  maxComputers: number;
  blocked: boolean;
  created: number;
  lastSignIn: number | null;
  note: string;
}

export type AccessOwnerOp =
  | { op: "list" }
  | { op: "create"; user: string; password?: string; maxComputers?: number; note?: string }
  | { op: "password"; user: string; password?: string }
  | { op: "reset"; user: string }
  | { op: "block"; user: string; blocked: boolean }
  | { op: "limit"; user: string; maxComputers: number }
  | { op: "delete"; user: string };

export type AccessOwnerResult = { ok: true; users?: AccessUser[]; user?: AccessUser; password?: string } | { ok: false; message: string };

export interface AccessBridge {
  /** null when nobody is signed in (the smoke test) */
  info(): Promise<AccessInfo | null>;
  signOut(): Promise<void>;
  setStay(on: boolean): Promise<AccessInfo | null>;
  owner(op: AccessOwnerOp): Promise<AccessOwnerResult>;
}

export interface DesktopBridge {
  info(): Promise<DesktopInfo>;
  setGraphics(b: GraphicsBackend): Promise<void>;
  relaunch(): Promise<void>;
  /** tells the app this launch has no hardware WebGL 2; with a backend chosen in Settings it goes back to Auto and restarts */
  graphicsFailed?(): Promise<{ relaunching: boolean }>;
  /** turn the window's material on ("auto") or off; answers the material now on */
  setMaterial?(want: "auto" | "none"): Promise<WindowMaterial | null>;
  setTheme?(theme: "dark" | "light" | "system"): Promise<void>;
  /** the interface size, one of info().zooms; answers the size now in use */
  setZoom?(factor: number): Promise<number>;
  /** the interface size changed (Ctrl and + or -, or Settings); returns the way to stop listening */
  onZoom?(fn: (factor: number) => void): () => void;
  claudeCode: ClaudeCodeBridge;
  /** missing from desktop apps built before sign-in existed */
  access?: AccessBridge;
}

export function desktop(): DesktopBridge | null {
  return (window as unknown as { kerfDesktop?: DesktopBridge }).kerfDesktop ?? null;
}

/** Let the window's material show through Kerf's chrome (styles: html[data-material]), or stop it. */
export function showMaterial(m: WindowMaterial | null | undefined) {
  const root = document.documentElement;
  if (m) root.dataset.material = m;
  else delete root.dataset.material;
}

/** At desktop startup: the window's material, as the desktop app put it on. */
export async function startWindowMaterial() {
  const info = await desktop()?.info().catch(() => null);
  showMaterial(info?.material);
}

/** WebGL 2's renderer string ("ANGLE (AMD, …)"), or null when WebGL 2 can't start at all. */
export function webglRenderer(): string | null {
  try {
    const gl = document.createElement("canvas").getContext("webgl2");
    if (!gl) return null;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return name;
  } catch {
    return null;
  }
}

/** The renderer emulates a GPU on the CPU (Chromium's SwiftShader, Windows' Basic Render Driver, Mesa's llvmpipe). */
export function isSoftwareRenderer(name: string): boolean {
  return /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render/i.test(name);
}

/** The graphics card WebGL draws with, as the browser reports it. */
export function graphicsCard(): string {
  const name = webglRenderer();
  return name === null ? "No WebGL 2" : cardName(name);
}

const BACKEND_NAMES: Record<string, string> = { d3d11: "Direct3D 11", vulkan: "Vulkan", gl: "OpenGL" };

/**
 * Run once at desktop startup. With no hardware WebGL 2 and a backend picked in
 * Settings, the app goes back to Auto and restarts. Otherwise it says what
 * happened: a backend that was switched back, or 3D drawn in software.
 */
export async function checkDesktopGraphics(say: (t: { kind: "warn" | "info"; title: string; detail: string }) => void) {
  const app = desktop();
  if (!app) return;
  const name = webglRenderer();
  const hardware = name !== null && !isSoftwareRenderer(name);
  if (!hardware) {
    const r = await app.graphicsFailed?.().catch(() => null);
    if (r?.relaunching) return;
  }
  const info = await app.info().catch(() => null);
  if (info?.resetFrom) {
    say({
      kind: "info",
      title: "Graphics switched back to Auto",
      detail: `${BACKEND_NAMES[info.resetFrom] ?? info.resetFrom} couldn't start 3D on this PC, so Kerf is using Auto again. You can change it in Settings → Display → Graphics.`,
    });
  }
  if (name !== null && !hardware) {
    say({
      kind: "warn",
      title: "3D is drawing in software",
      detail: "Kerf can't use this PC's graphics card right now (Remote Desktop, a missing or old graphics driver, or a virtual machine), so the 3D view will be slow and photoreal is off. Updating the graphics driver usually fixes it.",
    });
  }
}

/**
 * The card's name from WebGL's renderer string, which Chromium wraps in ANGLE's
 * description of the backend: "ANGLE (AMD, AMD Radeon RX 7800 XT (0x0000747E)
 * Direct3D11 vs_5_0 ps_5_0, D3D11)" or "ANGLE (AMD, Vulkan 1.3.260 (AMD Radeon
 * RX 7800 XT (0x0000747E)), AMD proprietary driver)".
 */
export function cardName(renderer: string): string {
  const m = /^ANGLE \((.*)\)$/.exec(renderer.trim());
  if (!m) return renderer;
  // the fields are separated by ", " outside brackets: vendor, device, driver
  const fields: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < m[1].length; i++) {
    const c = m[1][i];
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (depth === 0 && m[1].startsWith(", ", i)) {
      fields.push(cur);
      cur = "";
      i++;
    } else cur += c;
  }
  fields.push(cur);
  let device = fields[1] ?? fields[0];
  const inner = /^(?:Vulkan|OpenGL|Metal)[^(]*\((.*)\)$/.exec(device);
  if (inner) device = inner[1];
  return device.replace(/ \(0x[0-9a-f]+\)/i, "").replace(/ (Direct3D|OpenGL|Vulkan|Metal).*$/, "").trim() || renderer;
}
