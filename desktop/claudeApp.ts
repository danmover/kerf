// Kerf in the Claude desktop app: its tools, slash commands (prompts) and @-mentions (resources), through the same
// stdio bridge Claude Code starts (desktop/bridge.ts), added to the app's claude_desktop_config.json. The app reads
// that file only as it starts, so it has to be quit and opened again once after.
//
// Kerf changes nothing in the file but its own "kerf" entry, keeps a copy of the file as it was before Kerf first
// changed it, and leaves a file it can't read alone.

import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, type BridgeSpec, type Step } from "./claudeCli.js";

export const APP_CONFIG = "claude_desktop_config.json";
/** The file as it was before Kerf first changed it, beside it. */
export const BEFORE_KERF = `${APP_CONFIG}.before-kerf`;

/**
 * The folders the Claude app keeps its config in on this computer: on Windows the usual one, and the one a Microsoft
 * Store install is given instead. Only those that exist, since the app makes its folder the first time it runs.
 */
export function appFolders(home: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const all: string[] = [];
  if (platform === "win32") {
    all.push(join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude"));
    const packages = join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "Packages");
    try {
      for (const p of readdirSync(packages)) if (/^(Anthropic[\w.]*\.)?Claude_/i.test(p)) all.push(join(packages, p, "LocalCache", "Roaming", "Claude"));
    } catch {
      /* no Store apps */
    }
  } else if (platform === "darwin") all.push(join(home, "Library", "Application Support", "Claude"));
  else all.push(join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude"));
  return all.filter((d) => existsSync(d));
}

type Config = { mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; type?: string; url?: string }> } & Record<string, unknown>;

/** The app's config, {} when it has none yet, or why Kerf won't touch it. */
function readConfig(file: string): { config: Config } | { error: string } {
  if (!existsSync(file)) return { config: {} };
  let config: unknown;
  try {
    const text = readFileSync(file, "utf8").replace(/^﻿/, "");
    config = text.trim() ? JSON.parse(text) : {};
  } catch (e) {
    return { error: `It isn't valid JSON (${(e as Error).message}), so Kerf left it alone. Fix or remove it in ${file}, then add Kerf again.` };
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) return { error: `It isn't a settings object, so Kerf left it alone: ${file}.` };
  const servers = (config as Config).mcpServers;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) return { error: `Its mcpServers isn't a list of servers, so Kerf left it alone: ${file}.` };
  return { config: config as Config };
}

const same = (e: { command?: string; args?: string[] } | undefined, spec: { command: string; args: string[] }) =>
  !!e && e.command === spec.command && JSON.stringify(e.args ?? []) === JSON.stringify(spec.args);

/** Whether the Claude app is on this computer, and has Kerf's bridge as it is now. */
export function appState(home: string, spec: BridgeSpec, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): { installed: boolean; added: boolean } {
  const folders = appFolders(home, platform, env);
  const added = folders.some((d) => {
    const r = readConfig(join(d, APP_CONFIG));
    return "config" in r && same(r.config.mcpServers?.kerf, spec);
  });
  return { installed: folders.length > 0, added };
}

/** Write the file whole or not at all, keeping a copy of it as it was before Kerf first changed it. */
function writeConfig(file: string, config: Config) {
  const before = join(dirname(file), BEFORE_KERF);
  if (existsSync(file) && !existsSync(before)) copyFileSync(file, before);
  const tmp = `${file}.kerf-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Add Kerf's bridge to the Claude app as its "kerf", in place of any other, keeping everything else in the file. */
export function addToApp(home: string, spec: BridgeSpec, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): { ok: boolean; steps: Step[] } {
  const folders = appFolders(home, platform, env);
  if (!folders.length)
    return {
      ok: false,
      steps: [{ ok: false, t: "The Claude app isn't on this computer", d: "Install it from claude.ai/download, open it once and sign in, then add Kerf to it again." }],
    };
  const steps: Step[] = [];
  let added = 0;
  for (const d of folders) {
    const file = join(d, APP_CONFIG);
    const r = readConfig(file);
    if ("error" in r) {
      steps.push({ ok: false, t: "Kerf couldn't add itself to the Claude app's settings", d: r.error });
      continue;
    }
    const old = r.config.mcpServers?.kerf;
    if (old && !same(old, spec)) steps.push({ ok: null, t: "Replaced the Claude app's old kerf", d: `It was ${describe(old)}.` });
    try {
      writeConfig(file, { ...r.config, mcpServers: { ...(r.config.mcpServers ?? {}), kerf: { command: spec.command, args: spec.args, env: spec.env } } });
      added++;
      steps.push({ ok: true, t: "Added Kerf to the Claude app", d: file });
    } catch (e) {
      steps.push({ ok: false, t: "Kerf couldn't write the Claude app's settings", d: `${(e as Error).message} (${file})` });
    }
  }
  if (added)
    steps.push({
      ok: null,
      t: "Quit the Claude app and open it again",
      d: "It reads its settings only as it starts. Quit it from its menu (on Windows, from its icon by the clock too), open it, and ask it to design something in Kerf.",
    });
  return { ok: added > 0 && steps.every((s) => s.ok !== false), steps };
}

/** Take Kerf's own bridge out of the Claude app, leaving any other kerf there alone. Says whether it did. */
export function removeFromApp(home: string, spec: BridgeSpec, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): boolean {
  let removed = false;
  for (const d of appFolders(home, platform, env)) {
    const file = join(d, APP_CONFIG);
    const r = readConfig(file);
    if ("error" in r || !r.config.mcpServers?.kerf || !same(r.config.mcpServers.kerf, spec)) continue;
    const { kerf: _gone, ...rest } = r.config.mcpServers;
    try {
      writeConfig(file, { ...r.config, mcpServers: rest });
      removed = true;
    } catch {
      /* left as it was */
    }
  }
  return removed;
}
