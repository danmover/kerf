// Claude Code's link to Kerf as the page sees it (src/app/claudeCodeLink.ts): the light in the top bar says whether
// it is working, connected, waiting to be started or needs fixing, Connect fixes it (by itself, once, when a program
// was turned away from a link Kerf set up), and the light follows Claude Code as it starts and stops working.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkLink, connectLink, lightOf, linked, refreshLink, resetLink, useLink, watchLink } from "../src/app/claudeCodeLink";
import type { ClaudeCodeInfo, ClaudeCodeReport } from "../src/app/desktop";
import { useOutside } from "../src/ai/outside";

const base: ClaudeCodeInfo = { enabled: true, running: true, url: "http://127.0.0.1:7811/mcp", token: "t", error: "", lastConnect: null, lastRefused: null, pipe: "p", registered: true };

/** Stands in for the desktop app's side of the link. */
function fakeDesktop(info: ClaudeCodeInfo) {
  const cc = {
    now: { ...info },
    calls: { info: 0, connect: 0, check: 0 },
    ok: true,
    async info() {
      cc.calls.info++;
      return { ...cc.now };
    },
    async connect(): Promise<ClaudeCodeReport> {
      cc.calls.connect++;
      if (cc.ok) cc.now = { ...cc.now, enabled: true, registered: true };
      return { ok: cc.ok, steps: [{ ok: cc.ok, t: cc.ok ? "Added Kerf to Claude Code" : "Claude Code isn't installed on this computer" }], info: { ...cc.now } };
    },
    async check(): Promise<ClaudeCodeReport> {
      cc.calls.check++;
      return { ok: true, steps: [{ ok: true, t: "Claude Code reaches Kerf" }], info: { ...cc.now } };
    },
  };
  (globalThis as unknown as { window: unknown }).window = { kerfDesktop: { claudeCode: cc } };
  return cc;
}

describe("Claude Code's light in the top bar", () => {
  beforeEach(() => resetLink());
  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
    useOutside.setState({ client: null });
  });

  it("says working, connected, waiting or needs fixing, and nothing while Claude Code is off in Kerf", () => {
    const at = 1_000_000;
    const l = (i: Partial<ClaudeCodeInfo>, fixedAt = 0) => lightOf({ info: { ...base, ...i }, fixedAt }, false);
    expect(lightOf({ info: null, fixedAt: 0 }, false)).toBeNull();
    expect(l({ enabled: false })).toBeNull();
    expect(lightOf({ info: { ...base, error: "every port taken" }, fixedAt: 0 }, true)).toBe("working");
    expect(l({})).toBe("ready");
    expect(l({ lastConnect: { at, client: "claude-code 2.1" } })).toBe("connected");
    expect(l({ error: "every port taken" })).toBe("fix");
    expect(l({ running: false })).toBe("fix");
    // a program turned away since Claude Code last connected, and since Connect last put the link right
    expect(l({ lastConnect: { at, client: "c" }, lastRefused: { at: at + 1, why: "wrong-token" } })).toBe("fix");
    expect(l({ lastConnect: { at: at + 2, client: "c" }, lastRefused: { at: at + 1, why: "wrong-token" } })).toBe("connected");
    expect(l({ lastRefused: { at, why: "no-token" } }, at + 5)).toBe("ready");
    expect(linked({ ...base, registered: false })).toBe(false);
    expect(linked({ ...base, registered: false, lastConnect: { at, client: "c" } })).toBe(true);
  });

  it("fixes the link with Connect, saying what it did, and counts a refusal before the fix as fixed", async () => {
    const cc = fakeDesktop({ ...base, registered: false, lastRefused: { at: Date.now() - 1000, why: "wrong-token" } });
    await refreshLink();
    // not set up by Kerf: Kerf doesn't replace a connection made by hand by itself
    expect(cc.calls.connect).toBe(0);
    expect(lightOf(useLink.getState(), false)).toBe("fix");
    const pending = connectLink();
    expect(useLink.getState().busy).toBe("connect");
    // one at a time
    expect(await checkLink()).toBeNull();
    const r = await pending;
    expect(r?.ok).toBe(true);
    expect(useLink.getState()).toMatchObject({ busy: "", report: { ok: true } });
    expect(useLink.getState().info?.registered).toBe(true);
    expect(lightOf(useLink.getState(), false)).toBe("ready");
    cc.ok = false;
    await connectLink();
    expect(useLink.getState().report?.steps[0].t).toContain("isn't installed");
    expect((await checkLink())?.ok).toBe(true);
    expect(cc.calls.check).toBe(1);
  });

  it("puts a link Kerf set up right by itself once, when a program was turned away from it", async () => {
    const cc = fakeDesktop({ ...base, lastRefused: { at: Date.now() - 1000, why: "wrong-token" } });
    await refreshLink();
    expect(cc.calls.connect).toBe(1);
    expect(lightOf(useLink.getState(), false)).toBe("ready");
    // turned away again: once per start, so a program that keeps an old token can't set it going round
    cc.now = { ...cc.now, lastRefused: { at: Date.now() + 1000, why: "wrong-token" } };
    await refreshLink();
    expect(cc.calls.connect).toBe(1);
    expect(lightOf(useLink.getState(), false)).toBe("fix");
  });

  it("follows Claude Code as it starts and stops working, so the light turns as it connects", async () => {
    const cc = fakeDesktop(base);
    const stop = watchLink(3_600_000);
    await Promise.resolve();
    const first = cc.calls.info;
    expect(first).toBe(1);
    cc.now = { ...cc.now, lastConnect: { at: Date.now(), client: "claude-code 2.1" } };
    useOutside.setState({ client: "Claude Code" });
    expect(lightOf(useLink.getState(), !!useOutside.getState().client)).toBe("working");
    await new Promise((r) => setTimeout(r, 0));
    expect(cc.calls.info).toBe(2);
    useOutside.setState({ client: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(cc.calls.info).toBe(3);
    expect(lightOf(useLink.getState(), false)).toBe("connected");
    stop();
    useOutside.setState({ client: "Claude Code" });
    await new Promise((r) => setTimeout(r, 0));
    expect(cc.calls.info).toBe(3);
  });
});
