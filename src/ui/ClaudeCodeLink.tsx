// Claude Code where the person is (desktop app): a light in the top bar that says whether it is working, connected,
// waiting to be started, or needs fixing, which a click on it does; and an offer to build with it in the empty chat
// and the first run, which connects it in one click and says how to start it.

import { useEffect } from "react";
import { useOutside, type OutsideState } from "../ai/outside";
import { START_COMMAND, checkLink, clearLinkReport, connectLink, lightOf, linkOffered, linked, refreshLink, refusedLast, useLink, type Light } from "../app/claudeCodeLink";
import type { ClaudeCodeInfo, ClaudeCodeReport } from "../app/desktop";
import { openSettings, toast } from "../app/ui";
import { Icon } from "./icons";
import { Menu, timeAgo, useTick } from "./common";
import { OutsideControls } from "./OutsideWork";
import "../styles/outside.css";

const SAYS: Record<Light, string> = { working: "working", connected: "connected", ready: "waiting for you to start it", fix: "needs fixing" };

const fmtElapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Connect, then say what it did: connected, or what is wrong. */
async function connect(then?: () => void) {
  const r = await connectLink();
  if (!r?.ok) return;
  toast({ kind: "success", title: "Claude Code is connected to Kerf", detail: "Start it in a terminal and ask it to design something here. If it is open already, start it again so it finds Kerf." });
  then?.();
}

/** In the top bar: Claude Code working, connected, waiting to be started, or needing a fix; a click says more. */
export function ClaudeCodeLight() {
  const info = useLink((s) => s.info);
  const fixedAt = useLink((s) => s.fixedAt);
  const busy = useLink((s) => s.busy);
  const working = useOutside((s) => !!s.client);
  const light = lightOf({ info, fixedAt }, working);
  if (!linkOffered() || !light) return null;
  return (
    <Menu
      align="right"
      width={360}
      trigger={(open, toggle) => (
        <button
          className={`icon-btn cc-light ${light} ${open ? "open" : ""}`}
          onClick={() => {
            if (!open) clearLinkReport();
            toggle();
          }}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`Claude Code: ${SAYS[light]}`}
          data-tip={open ? undefined : `Claude Code: ${SAYS[light]}`}
        >
          {busy === "connect" ? <span className="spinner" style={{ width: 12, height: 12, borderWidth: 1.5 }} /> : light === "fix" ? <Icon.Alert size={15} /> : <Icon.Code size={15} />}
          <span className={`cc-dot ${light}`} aria-hidden />
        </button>
      )}
    >
      {(close) => <LinkPanel light={light} close={close} />}
    </Menu>
  );
}

/** The panel's heading and what it says under it. */
function says(light: Light, info: ClaudeCodeInfo | null, fixedAt: number, st: OutsideState): [string, string] {
  if (light === "working") {
    const now = st.stopped ? "Stopping" : st.paused ? "Paused" : st.now || "Thinking";
    const steps = `${st.steps} step${st.steps === 1 ? "" : "s"}`;
    return [`${st.client} is working`, `${now} · ${fmtElapsed(Date.now() - st.since)} · ${steps}. What you write in the chat reaches it with its next step.`];
  }
  if (light === "connected") {
    const c = info?.lastConnect;
    return ["Claude Code is connected", `${c?.client ?? "Claude Code"} reached Kerf ${timeAgo(c?.at ?? Date.now())}. To start it again, with Kerf's tools allowed:`];
  }
  if (light === "ready")
    return [
      "Waiting for Claude Code",
      info?.registered
        ? "Kerf's tools are on and added to Claude Code. Start it in a terminal and ask it to design something here:"
        : "Kerf's tools are on, but Kerf hasn't added itself to Claude Code. Connect does that; if you set it up by hand, start it:",
    ];
  if (info?.error) return ["Kerf couldn't start its tools for Claude Code", `${info.error} Fix it tries again.`];
  if (!info?.running) return ["Kerf's tools for Claude Code aren't running", "Fix it starts them and adds Kerf to Claude Code again."];
  const bad = info.lastRefused;
  if (bad && refusedLast(info, fixedAt)) {
    const why = bad.why === "no-token" ? "It sent no token, so it was set up by hand without one." : "Its token is old or mistyped.";
    return [`A program was turned away ${timeAgo(bad.at)}`, `${why} Fix it adds Kerf to Claude Code again in place of the old connection.`];
  }
  return ["Claude Code needs fixing", "Fix it adds Kerf to Claude Code again."];
}

/** What the light says, at length, with what can be done about it. */
function LinkPanel({ light, close }: { light: Light; close: () => void }) {
  const info = useLink((s) => s.info);
  const fixedAt = useLink((s) => s.fixedAt);
  const busy = useLink((s) => s.busy);
  const report = useLink((s) => s.report);
  const st = useOutside();
  useTick(light === "working" ? 1000 : 15_000);
  const [title, detail] = says(light, info, fixedAt, st);
  return (
    <div className="cc-panel" role="none">
      <div className="cc-panel-head">
        <span className={`cc-dot ${light}`} aria-hidden />
        <b>{title}</b>
      </div>
      <div className="cc-panel-d">{detail}</div>
      {(light === "connected" || light === "ready") && (
        <>
          <StartCommand />
          <SlashTips />
        </>
      )}
      {busy && (
        <div className="cc-panel-d cc-busy" aria-live="polite">
          <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} />
          {busy === "connect" ? "Adding Kerf to Claude Code and checking that it reaches Kerf…" : "Checking each link between Claude Code and Kerf…"}
        </div>
      )}
      {report && !busy && <Report report={report} />}
      <div className="cc-panel-actions">
        {light === "working" ? (
          <>
            <OutsideControls />
            <button
              className="btn sm ghost"
              role="menuitem"
              onClick={() => {
                close();
                document.getElementById("chat-input")?.focus();
              }}
            >
              <Icon.Chat size={12} /> Write to it
            </button>
          </>
        ) : light === "fix" ? (
          <button className="btn sm primary" role="menuitem" disabled={!!busy} onClick={() => void connect()}>
            <Icon.Plug size={12} /> Fix it
          </button>
        ) : (
          <>
            {light === "ready" && !info?.registered && (
              <button className="btn sm primary" role="menuitem" disabled={!!busy} onClick={() => void connect()}>
                <Icon.Plug size={12} /> Connect
              </button>
            )}
            <button className="btn sm ghost" role="menuitem" disabled={!!busy} onClick={() => void checkLink()}>
              Check connection
            </button>
          </>
        )}
        <span className="grow" />
        <button
          className="btn sm ghost"
          role="menuitem"
          onClick={() => {
            close();
            openSettings("ai");
          }}
        >
          <Icon.Settings size={12} /> Settings
        </button>
      </div>
    </div>
  );
}

/** What Connect did or Check found: what is wrong first, then what is worth knowing. */
function Report({ report }: { report: ClaudeCodeReport }) {
  const steps = [...report.steps].sort((a, b) => rank(a.ok) - rank(b.ok));
  return (
    <div className="cc-report" aria-live="polite">
      <div className="cc-report-t">{report.ok ? "Everything checks out" : "Something needs fixing"}</div>
      {steps.map((s, i) => (
        <div key={i} className="cc-report-step">
          <span className={`dot ${s.ok === true ? "pass" : s.ok === false ? "fail" : "warn"}`} />
          <div>
            <div>{s.t}</div>
            {s.d && <div className="cc-panel-d">{s.d}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}
const rank = (ok: boolean | null) => (ok === false ? 0 : ok === null ? 1 : 2);

/** Kerf's slash commands and @-mentions in Claude Code (src/ai/mcpExtras.ts), in a line. */
function SlashTips() {
  return (
    <div className="cc-panel-d cc-tips">
      In Claude Code, <code>/mcp__kerf__build "a brief"</code> starts a design, <code>/mcp__kerf__fix_checks</code>,{" "}
      <code>/mcp__kerf__review</code> and <code>/mcp__kerf__continue_plan</code> do what they say, and <code>@kerf:</code> gives it
      the design, its checks, parts list, brief, plan or what you've selected.
    </div>
  );
}

/** The command that starts Claude Code with Kerf's tools allowed, to copy into a terminal. */
export function StartCommand() {
  return (
    <div className="cc-cmd">
      <code className="mono">{START_COMMAND}</code>
      <button
        className="btn sm"
        role="menuitem"
        aria-label="Copy the start command"
        onClick={() =>
          void navigator.clipboard.writeText(START_COMMAND).then(
            () => toast({ kind: "success", title: "Copied", detail: "Paste it in a terminal, in the folder you want Claude Code to work in." }),
            () => toast({ kind: "warn", title: "Could not copy", detail: "Select the command and copy it yourself." }),
          )
        }
      >
        Copy
      </button>
    </div>
  );
}

/**
 * Build with Claude Code, offered where the person starts (the empty chat, the first run): one click connects it,
 * then how to start it. `compact`: one line under the chat's suggestions.
 */
export function ClaudeCodeOffer({ compact, onConnected }: { compact?: boolean; onConnected?: () => void }) {
  const info = useLink((s) => s.info);
  const busy = useLink((s) => s.busy);
  const report = useLink((s) => s.report);
  useEffect(() => void refreshLink(), []);
  if (!linkOffered() || !info) return null;
  const on = linked(info);
  const failed = report && !report.ok && !busy ? report.steps.find((s) => s.ok === false) : undefined;
  if (compact)
    return (
      <div className="cc-offer compact">
        <Icon.Code size={13} />
        <span className="grow">{on ? "Claude Code is connected too: start it in a terminal and its work shows here." : "Or build with your own Claude Code, on your Claude plan."}</span>
        {on ? (
          <StartCopy />
        ) : (
          <button className="btn sm ghost" disabled={!!busy} onClick={() => void connect(onConnected)}>
            {busy === "connect" ? "Connecting…" : "Connect"}
          </button>
        )}
        {failed && <div className="cc-offer-fail">{failed.t}. {failed.d}</div>}
      </div>
    );
  return (
    <div className="card cc-offer">
      <div className="cc-offer-head">
        <Icon.Code size={17} />
        <b>Build with Claude Code</b>
      </div>
      <div className="cc-offer-d">
        {on
          ? "Claude Code is connected. Start it in a terminal and ask it to design something here: you watch each step, write to it in this chat, and keep or discard what it changed."
          : "On a Claude Pro or Max plan, your own Claude Code can design here with no API key. Kerf adds itself to Claude Code for you; you watch each step and steer it from Kerf's chat."}
      </div>
      {on ? (
        <>
          <StartCommand />
          <SlashTips />
        </>
      ) : (
        <button className="btn" style={{ marginTop: 12 }} disabled={!!busy} onClick={() => void connect(onConnected)}>
          {busy === "connect" ? <span className="spinner" style={{ width: 12, height: 12, borderWidth: 1.5 }} /> : <Icon.Plug size={14} />}
          {busy === "connect" ? " Connecting…" : " Connect Claude Code"}
        </button>
      )}
      {failed && (
        <div className="cc-offer-fail">
          {failed.t}. {failed.d}
        </div>
      )}
    </div>
  );
}

/** Copy the start command, as a small button. */
function StartCopy() {
  return (
    <button
      className="btn sm ghost"
      data-tip={START_COMMAND}
      onClick={() =>
        void navigator.clipboard.writeText(START_COMMAND).then(
          () => toast({ kind: "success", title: "Start command copied", detail: `${START_COMMAND}: paste it in a terminal, in the folder you want Claude Code to work in.` }),
          () => toast({ kind: "warn", title: "Could not copy", detail: `Type it in a terminal: ${START_COMMAND}` }),
        )
      }
    >
      Copy start command
    </button>
  );
}
