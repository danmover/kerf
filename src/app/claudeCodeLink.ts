// Claude Code's link to Kerf as the page sees it, in the desktop app: Kerf's tools on or off, added to Claude Code
// or not, and whether Claude Code has reached them since Kerf started. The light in the top bar, the empty chat and
// the first run show it. Connect (Kerf adds itself to Claude Code again, in place of any old connection) fixes a
// broken link: at a click, or by itself once when a program was turned away from a link Kerf set up.

import { create } from "zustand";
import { desktop, type ClaudeCodeBridge, type ClaudeCodeInfo, type ClaudeCodeReport } from "./desktop";
import { useOutside } from "../ai/outside";

export interface Link {
  info: ClaudeCodeInfo | null;
  /** Connect or Check under way */
  busy: "" | "connect" | "check";
  /** what the last Connect or Check found */
  report: ClaudeCodeReport | null;
  /** when Connect last put the link right: a program turned away before then is no longer a fault */
  fixedAt: number;
}

export const useLink = create<Link>(() => ({ info: null, busy: "", report: null, fixedAt: 0 }));

/** Starts Claude Code with Kerf's tools allowed, so it doesn't ask before each one. */
export const START_COMMAND = "claude --allowedTools mcp__kerf";

const bridge = (): ClaudeCodeBridge | null => (typeof window === "undefined" ? null : (desktop()?.claudeCode ?? null));

/** Claude Code can be offered here: only the desktop app runs Kerf's tools for it. */
export const linkOffered = () => !!bridge();

/** What the light in the top bar shows; none while Claude Code is off in Kerf. */
export type Light = "working" | "connected" | "ready" | "fix";

export function lightOf(l: Pick<Link, "info" | "fixedAt">, working: boolean): Light | null {
  if (working) return "working";
  const i = l.info;
  if (!i?.enabled) return null;
  if (i.error || !i.running || refusedLast(i, l.fixedAt)) return "fix";
  return i.lastConnect ? "connected" : "ready";
}

/** A program was turned away since Claude Code last connected, and since Connect last put the link right. */
export function refusedLast(i: ClaudeCodeInfo, fixedAt: number) {
  const bad = i.lastRefused;
  return !!bad && bad.at > (i.lastConnect?.at ?? 0) && bad.at > fixedAt;
}

/** Claude Code is set up to reach Kerf: Kerf's tools are on, and Kerf added itself to it or it has reached them. */
export const linked = (i: ClaudeCodeInfo | null) => !!i?.enabled && !!i.running && (!!i.registered || !!i.lastConnect);

/** Settings, Connect or Check have the link as it is now (`fixed`: Connect just put it right): the light follows. */
export function noteLinkInfo(info: ClaudeCodeInfo, fixed?: boolean) {
  if (fixed) useLink.setState({ fixedAt: Date.now() });
  if (JSON.stringify(info) !== JSON.stringify(useLink.getState().info)) useLink.setState({ info });
}

let autoFixed = false;

export async function refreshLink() {
  const cc = bridge();
  if (!cc) return;
  const info = await cc.info().catch(() => null);
  if (!info) return;
  noteLinkInfo(info);
  // a link Kerf set up, that a program was turned away from (a folder's old connection, an old token): Connect
  // puts it right, once per start, so a program that keeps sending an old token can't set it going round
  const l = useLink.getState();
  if (!autoFixed && !l.busy && info.enabled && info.running && info.registered && refusedLast(info, l.fixedAt)) {
    autoFixed = true;
    await connectLink();
  }
}

async function run(kind: "connect" | "check", f: (cc: ClaudeCodeBridge) => Promise<ClaudeCodeReport>) {
  const cc = bridge();
  if (!cc || useLink.getState().busy) return null;
  useLink.setState({ busy: kind, report: null });
  try {
    const r = await f(cc);
    useLink.setState({ info: r.info, report: r, ...(kind === "connect" && r.ok ? { fixedAt: Date.now() } : {}) });
    return r;
  } catch (e) {
    const r = { ok: false, steps: [{ ok: false, t: "Kerf couldn't finish", d: (e as Error).message }], info: useLink.getState().info } as ClaudeCodeReport;
    useLink.setState({ report: r });
    return r;
  } finally {
    useLink.setState({ busy: "" });
  }
}

/** Connect: Kerf's tools on, and Kerf added to Claude Code in place of any old connection, then checked. */
export const connectLink = () => run("connect", (cc) => cc.connect());
/** Check every link between Claude Code and Kerf. */
export const checkLink = () => run("check", (cc) => cc.check());
export const clearLinkReport = () => useLink.setState({ report: null });

/**
 * Follow the link while Kerf runs (desktop app), and as soon as Claude Code starts or stops working, so the light
 * says it connected the moment it has. Returns the way to stop.
 */
export function watchLink(every = 15_000): () => void {
  if (!bridge()) return () => {};
  void refreshLink();
  const t = setInterval(() => {
    // off in Kerf, only Settings or Connect turn it on, and they say so
    if (useLink.getState().info?.enabled === false) return;
    if (typeof document === "undefined" || document.visibilityState !== "hidden") void refreshLink();
  }, every);
  const stop = useOutside.subscribe((s, p) => {
    if (!!s.client !== !!p.client) void refreshLink();
  });
  return () => {
    clearInterval(t);
    stop();
  };
}

/** For tests: forget the link and the fix made since start. */
export function resetLink() {
  autoFixed = false;
  useLink.setState({ info: null, busy: "", report: null, fixedAt: 0 });
}
