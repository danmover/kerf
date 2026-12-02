// Settings: Claude connection, display preferences, local data and about.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { closeSettings, confirmDialog, go, openOptions, openSettings, toast, useUi, type LegalDoc, type SettingsTab } from "../app/ui";
import { useSettings, updateSettings, resetSettings, clearSettingsStorage, cleanOnHand, MODELS, KEEP_WARM_MINUTES, COMPACT_AT_TOKENS, MIN_STEPS, MAX_STEPS, SPEEDS, type ContrastPref, type Effort, type ThemePref } from "../app/settings";
import { setTheme } from "../app/theme";
import { clearAllData, exportAllProjects, importProject, openProject, useProject } from "../app/project";
import { forgetApiKey, getApiKey, isRemembered, keyHint, subscribeKey } from "../persist/vault";
import { storageEstimate } from "../persist/db";
import { priceFor } from "../agents/pricing";
import { resetChat } from "../ai/chat";
import { KeyForm } from "../screens/Onboarding";
import { Modal, Segmented, Toggle, timeAgo, useTick } from "./common";
import { Icon } from "./icons";
import { AUDIENCES } from "../demos/templates";
import { LogoMark } from "./Logo";
import { AccountKeySection, AccountSettings, CloudIcon, signOutForClear } from "./Account";
import { useAccount } from "../cloud/account";
import { VoiceSettings } from "./voice/VoiceSettings";
import { AgentSettings } from "./agents/AgentSettings";
import { BenchSection } from "./BenchSection";
import { VerifySection } from "./VerifySection";
import { LessonsSection } from "./LessonsSection";
import { ChatGPTSection, OpenAIKeySection } from "./ChatGPTSettings";
import { forgetOpenAIKey } from "../persist/openaiVault";
import { AccessEditor } from "./make/AccessEditor";
import { MachineEditor } from "./make/MachineEditor";
import "../styles/make.css";
import { onStall, stallReport, stallSummary, STALL_MS } from "../app/stalls";
import { noteLinkInfo, refusedLast, useLink } from "../app/claudeCodeLink";
import { desktop, graphicsCard, isSoftwareRenderer, showMaterial, type ClaudeCodeInfo, type ClaudeCodeReport, type DesktopInfo, type GraphicsBackend } from "../app/desktop";
import { MOUSE_SCHEMES, MOUSE_SCHEME_IDS, type MouseScheme } from "../app/mouse";
import { DRAG_STEPS, TURN_STEPS } from "../app/dragSteps";
import type { TouchpadMode } from "../app/trackpad";
import { spaceMouseSupported, type CapPrefs } from "../app/spaceMouse";
import { pickSpaceMouse, useSpaceMouse } from "./viewport/spaceMouseLink";

const TABS: { id: SettingsTab; label: string; icon: React.ReactNode }[] = [
  { id: "ai", label: "AI", icon: <Icon.Sparkle size={14} /> },
  { id: "account", label: "Account", icon: <CloudIcon size={14} /> },
  { id: "voice", label: "Voice", icon: <Icon.Mic size={14} /> },
  { id: "app", label: "Display", icon: <Icon.Eye size={14} /> },
  { id: "making", label: "Making", icon: <Icon.Factory size={14} /> },
  { id: "simulation", label: "Simulation", icon: <Icon.Stress size={14} /> },
  { id: "data", label: "Data", icon: <Icon.Layers size={14} /> },
  { id: "about", label: "About", icon: <Icon.Info size={14} /> },
];

export function SettingsModal() {
  const tab = useUi((s) => s.settingsOpen);
  // keep the last tab on screen while the modal animates out
  const last = useRef<SettingsTab>("ai");
  if (tab) last.current = tab;
  const shown = tab ?? last.current;
  return (
    <Modal open={!!tab} onClose={closeSettings} title="Settings" icon={<Icon.Settings size={16} />} width={800}>
      <div className="settings-grid">
        <nav className="settings-nav" aria-label="Settings sections">
          {TABS.map((t) => (
            <button key={t.id} className={shown === t.id ? "active" : ""} onClick={() => openSettings(t.id)}>
              <span className="row" style={{ gap: 8 }}>
                {t.icon} {t.label}
              </span>
            </button>
          ))}
        </nav>
        <div className="modal-body" style={{ maxHeight: "min(72vh, 720px)" }}>
          {shown === "ai" && <AiSettings />}
          {shown === "account" && <AccountSettings />}
          {shown === "voice" && <VoiceSettings />}
          {shown === "app" && <AppSettings />}
          {shown === "making" && <MakingSettings />}
          {shown === "simulation" && <VerifySection />}
          {shown === "data" && <DataSettings />}
          {shown === "about" && <About />}
        </div>
      </div>
    </Modal>
  );
}

function MakingSettings() {
  const labour = useSettings((s) => s.labourRate);
  const audience = useSettings((s) => s.audience);
  return (
    <>
      <Section title="What you make">
        <Row t="Mostly" d="Puts the examples and example briefs that suit you first on the projects page.">
          <select className="input" style={{ width: 240 }} value={audience} onChange={(e) => updateSettings({ audience: e.target.value })} aria-label="What you mostly make">
            <option value="">Not said</option>
            {AUDIENCES.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
              </option>
            ))}
          </select>
        </Row>
      </Section>
      <Section title="Processes you can use">
        <div className="d" style={{ marginBottom: 10, color: "var(--text-3)", fontSize: 12.5 }}>
          Kerf recommends ways to make each part from these, for every design. A design's brief can list its own instead (workshop: and can_order:). Processes you have cost your time and material, with no shipping or waiting on a shop.
        </div>
        <AccessEditor settingsOnly />
      </Section>
      <Section title="Your machines">
        <div className="d" style={{ marginBottom: 10, color: "var(--text-3)", fontSize: 12.5 }}>
          Every part is checked against the machine you pick for its process: build size, nozzle and temperature, soluble supports, a mill's axes, travel, tools and spindle, a press's tonnage, a furnace's pour, a brake's length, a cutter's bed and source. Pick a preset or make your own; with none, Kerf assumes a typical shop. A part can name another with process: mfg.fdm(machine: "…").
        </div>
        <MachineEditor />
      </Section>
      <Section title="Hole sizes, tolerances and limits">
        <Row t="Options" d="The hole each screw size gets, thread play and print-in-place gaps, which screws to prefer, how closely each process holds its sizes, and the margins the checks judge by. Set your own defaults here, or a design's own.">
          <button
            className="btn sm"
            onClick={() => {
              closeSettings();
              openOptions();
            }}
          >
            <Icon.Sliders size={12} /> Open options
          </button>
        </Row>
      </Section>
      <Section title="Parts you have">
        <div className="d" style={{ marginBottom: 10, color: "var(--text-3)", fontSize: 12.5 }}>
          One per line, the way you would say it: screws and nuts ("M3x10 socket", "M3x6-20 button stainless", "M3 nut", "M4 insert"), motors and boards by name or part number ("17HS4401", "Arduino Nano"). Claude prefers these when they fit, and the parts list marks them on hand and leaves them out of the cost.
        </div>
        <OnHandEditor />
      </Section>
      <Section title="Costs">
        <Row t="Your time" d="What an hour of your own work is worth, for parts made on your machines and for assembling a design.">
          <span className="mk-num">
            $
            <input type="number" min={0} max={500} step={1} value={labour} onChange={(e) => updateSettings({ labourRate: Math.min(500, Math.max(0, Number(e.target.value) || 0)) })} aria-label="Your hourly rate in dollars" />
            /h
          </span>
        </Row>
      </Section>
    </>
  );
}

function OnHandEditor() {
  const saved = useSettings((s) => s.onHand);
  const [text, setText] = useState(() => saved.join("\n"));
  // pick up changes made elsewhere (the parts list's "I have this") while not typing here
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(saved.join("\n"));
  }, [saved]);
  const save = () => updateSettings({ onHand: cleanOnHand(text.split("\n")) });
  return (
    <textarea
      className="mk-onhand"
      rows={6}
      value={text}
      placeholder={"M3x8-20 socket\nM3 nut\nM3 insert\n17HS4401\nArduino Nano"}
      onFocus={() => (focused.current = true)}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        focused.current = false;
        save();
      }}
      aria-label="Parts you have, one per line"
      spellCheck={false}
      style={{ width: "100%", boxSizing: "border-box", fontFamily: "var(--mono)", fontSize: 12.5, resize: "vertical" }}
    />
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginBottom: 18 }}>
      <div className="section-label" style={{ marginTop: 0 }}>
        {title}
      </div>
      {children}
    </section>
  );
}

function Row({ t, d, children }: { t: string; d?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="setting">
      <div className="grow">
        <div className="t">{t}</div>
        {d && <div className="d">{d}</div>}
      </div>
      {children}
    </div>
  );
}

const EFFORTS: { value: Effort; label: string; d: string }[] = [
  { value: "low", label: "low", d: "Quick answers and small edits. Cheapest." },
  { value: "medium", label: "med", d: "Balanced speed and care." },
  { value: "high", label: "high", d: "Careful modelling. Recommended for most work." },
  { value: "xhigh", label: "xhigh", d: "Extra checking for large revisions." },
  { value: "max", label: "max", d: "The most thorough. Slowest and most expensive." },
];

/** The key kept in this browser: in memory, or encrypted on this device if remembered. */
function BrowserKey() {
  const key = useSyncExternalStore(subscribeKey, getApiKey);
  const [replacing, setReplacing] = useState(false);
  useEffect(() => setReplacing(false), [key]);
  return key && !replacing ? (
    <div className="setting" style={{ alignItems: "center" }}>
      <span className="dot pass" />
      <div className="grow">
        <div className="t">
          Connected <span className="mono dim">{keyHint()}</span>
        </div>
        <div className="d">{isRemembered() ? "Remembered on this device, encrypted with a browser key that cannot be exported." : "Kept in memory only. You will be asked again after closing this tab."}</div>
      </div>
      <button className="btn" onClick={() => setReplacing(true)}>
        Replace
      </button>
      <button
        className="btn danger"
        onClick={async () => {
          if (await confirmDialog({ title: "Forget the API key?", body: "Kerf removes the key from memory and from this device. Chat stops working until you add a key again. Your designs are not affected.", confirm: "Forget key", danger: true })) {
            await forgetApiKey();
            toast({ kind: "success", title: "API key forgotten" });
          }
        }}
      >
        Forget
      </button>
    </div>
  ) : (
    <>
      <KeyForm onSaved={() => toast({ kind: "success", title: "Claude connected", detail: "You can chat with Claude in the right panel of any project." })} compact={!!key} />
      {replacing && (
        <button className="btn ghost sm" style={{ marginTop: 8 }} onClick={() => setReplacing(false)}>
          Keep the current key
        </button>
      )}
    </>
  );
}

/** A command to copy, on one line. */
function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="row" style={{ gap: 8, alignItems: "stretch", marginTop: 6 }}>
      <code className="mono grow" style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--bg-0)", fontSize: 11.5, color: "var(--text-2)", overflowX: "auto", whiteSpace: "nowrap" }}>
        {text}
      </code>
      <button
        className="btn sm"
        aria-label={label}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(
            () => toast({ kind: "success", title: "Copied" }),
            () => toast({ kind: "warn", title: "Could not copy", detail: "Select the text and copy it yourself." }),
          )
        }
      >
        Copy
      </button>
    </div>
  );
}

const REMOVE_KERF = "claude mcp remove kerf -s user";

/** Whether Claude Code has reached Kerf's tools since Kerf started, or was turned away. */
function ClaudeCodeStatus({ info }: { info: ClaudeCodeInfo }) {
  useTick(15000);
  const ok = info.lastConnect;
  const bad = info.lastRefused;
  // a refusal Connect has put right since is no longer news, as the light in the top bar says
  const fixedAt = useLink((s) => s.fixedAt);
  const [dot, t, d] =
    bad && refusedLast(info, fixedAt)
      ? [
          "fail",
          `A program was turned away ${timeAgo(bad.at)}`,
          bad.why === "no-token"
            ? "It sent no token, so it was set up by hand without one. Press Connect Claude Code to replace it."
            : "Its token is old or mistyped. Press Connect Claude Code to replace it, or copy the HTTP command under Set up by hand again.",
        ]
      : ok
        ? ["pass", `Connected ${timeAgo(ok.at)}`, `${ok.client} reached Kerf's tools.`]
        : ["", "Waiting for Claude Code", info.registered ? "Claude Code hasn't used Kerf since Kerf started. Start it in a terminal (below) and ask it to design something." : "Nothing has connected since Kerf started."];
  return (
    <div className="setting" aria-live="polite">
      <span className={`dot ${dot}`} style={{ marginTop: 6 }} />
      <div className="grow">
        <div className="t">{t}</div>
        <div className="d">{d}</div>
      </div>
    </div>
  );
}

/** What Connect did, or what Check found, one line per link. */
function ClaudeCodeSteps({ report, onClose }: { report: ClaudeCodeReport; onClose: () => void }) {
  return (
    <div className="setting" style={{ display: "block" }} aria-live="polite">
      <div className="row" style={{ gap: 8 }}>
        <div className="t grow">{report.ok ? "Everything checks out" : "Something needs fixing"}</div>
        <button className="btn ghost sm" onClick={onClose}>
          Hide
        </button>
      </div>
      {report.steps.map((s, i) => (
        <div key={i} className="row" style={{ gap: 10, alignItems: "flex-start", marginTop: 8 }}>
          <span className={`dot ${s.ok === true ? "pass" : s.ok === false ? "fail" : "warn"}`} style={{ marginTop: 6 }} />
          <div className="grow" style={{ minWidth: 0 }}>
            <div>{s.t}</div>
            {s.d && (
              <div className="d" style={{ overflowWrap: "anywhere" }}>
                {s.d}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The person's own Claude Code, on their Claude plan, working through Kerf's tools (desktop app only). */
function ClaudeCodeSection() {
  const cc = desktop()?.claudeCode;
  const [info, setInfo] = useState<ClaudeCodeInfo | null>(null);
  const [report, setReport] = useState<ClaudeCodeReport | null>(null);
  // the light in the top bar follows what this finds
  useEffect(() => void (info && noteLinkInfo(info)), [info]);
  const [busy, setBusy] = useState<"" | "connect" | "check" | "app" | "other">("");
  useEffect(() => {
    void cc?.info().then(setInfo);
  }, [cc]);
  // follow connections as they happen, so the status shows the moment Claude Code reaches Kerf
  const running = !!info?.running;
  useEffect(() => {
    if (!cc || !running) return;
    const t = setInterval(() => void cc.info().then((n) => setInfo((o) => (JSON.stringify(o) === JSON.stringify(n) ? o : n))), 3000);
    return () => clearInterval(t);
  }, [cc, running]);
  const act = async (kind: "other", f: () => Promise<ClaudeCodeInfo>) => {
    setBusy(kind);
    try {
      setInfo(await f());
    } finally {
      setBusy("");
    }
  };
  const report_ = async (kind: "connect" | "check" | "app", f: () => Promise<ClaudeCodeReport>) => {
    setBusy(kind);
    setReport(null);
    try {
      const r = await f();
      setInfo(r.info);
      setReport(r);
      if (kind === "connect" && r.ok) noteLinkInfo(r.info, true);
      if (kind === "connect" && r.ok) toast({ kind: "success", title: "Claude Code is connected to Kerf", detail: "Start Claude Code in a terminal and ask it to design something here." });
      if (kind === "app" && r.ok) toast({ kind: "success", title: "Kerf is in the Claude app", detail: "Quit the Claude app and open it again, then ask it to design something in Kerf." });
    } catch (e) {
      setReport({ ok: false, steps: [{ ok: false, t: "Kerf couldn't finish", d: (e as Error).message }], info: info! });
    } finally {
      setBusy("");
    }
  };
  const newToken = async () => {
    if (await confirmDialog({ title: "Make a new token?", body: "Connections set up by hand with the HTTP command stop working until you run the new one. Kerf's own connection keeps working.", confirm: "New token" }))
      await act("other", () => cc!.newToken());
  };
  if (!cc)
    return (
      <Section title="Claude Code">
        <Row t="Use your Claude plan" d="In the Kerf desktop app, your own Claude Code can design in Kerf on your Claude Pro or Max plan, without an API key." />
      </Section>
    );
  const on = !!info?.enabled;
  const connected = on && !!info?.registered;
  const http = info ? `claude mcp add --transport http --scope user kerf ${info.url} --header "Authorization: Bearer ${info.token}"` : "";
  return (
    <Section title="Claude Code">
      <Row
        t="Let Claude Code use Kerf"
        d="Your own Claude Code, signed in with your Claude account, reads and changes the open design with Kerf's tools while you watch it here. It runs on your Claude plan's usage, not an API key. Turning this on adds Kerf to Claude Code for you; turning it off takes it out again. Kerf's own chat panel still uses the API key above."
      >
        <Toggle on={on} onChange={(v) => void (v ? report_("connect", () => cc.connect()) : act("other", () => cc.setEnabled(false)))} label="Let Claude Code use Kerf" />
      </Row>
      {on && info?.error && (
        <div className="setting">
          <span className="dot fail" style={{ marginTop: 6 }} />
          <div className="grow">
            <div className="t">Kerf could not start its tools for Claude Code</div>
            <div className="d">{info.error}</div>
          </div>
        </div>
      )}
      {!connected && (
        <div className="setting">
          <div className="grow">
            <div className="t">Connect Claude Code</div>
            <div className="d">
              {on
                ? "Kerf's tools are on, but Kerf hasn't added itself to Claude Code. Connect does that, and replaces any connection set up by hand, which breaks when Kerf's port or token changes."
                : "One click: Kerf finds Claude Code on this computer and adds itself, for every folder. There's nothing to copy into a terminal. Install Claude Code and sign in first (run claude once)."}
            </div>
          </div>
          <button className="btn primary sm" disabled={!!busy} onClick={() => void report_("connect", () => cc.connect())}>
            {busy === "connect" ? "Connecting…" : "Connect Claude Code"}
          </button>
        </div>
      )}
      {busy === "connect" && (
        <div className="setting">
          <span className="dot pending" style={{ marginTop: 6 }} />
          <div className="grow d">Finding Claude Code, adding Kerf to it and checking that it reaches Kerf. This takes a few seconds.</div>
        </div>
      )}
      {report && <ClaudeCodeSteps report={report} onClose={() => setReport(null)} />}
      {info?.running && <ClaudeCodeStatus info={info} />}
      {connected && info?.running && (
        <div className="setting" style={{ display: "block" }}>
          <div className="t">Design with Claude Code</div>
          <div className="d">
            Open a project here, then start Claude Code in a terminal with Kerf's tools allowed and ask it, for example "Design a wall bracket for a 30 mm tube in Kerf". Kerf can be closed when you start: Claude Code opens it when it needs it.
          </div>
          <CopyLine text="claude --allowedTools mcp__kerf" label="Copy the start command" />
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <span className="d grow">Changes land in the version history like any other.</span>
            <button className="btn ghost sm" disabled={!!busy} onClick={() => void report_("check", () => cc.check())}>
              {busy === "check" ? "Checking…" : "Check connection"}
            </button>
            <button className="btn ghost sm" disabled={!!busy} onClick={() => void report_("connect", () => cc.connect())}>
              Connect again
            </button>
          </div>
        </div>
      )}
      {cc.connectApp && (
        <div className="setting">
          <div className="grow">
            <div className="t">Kerf in the Claude app</div>
            <div className="d">
              {info?.app?.added
                ? "The Claude desktop app has Kerf's tools, slash commands and @-mentions too. Ask it to design something in Kerf, and watch and steer it here as you would Claude Code."
                : info?.app?.installed === false
                  ? "The Claude desktop app isn't on this computer. Install it from claude.ai/download and open it once to design in Kerf from the app too, on your Claude plan."
                  : "Add Kerf to the Claude desktop app too: ask it to design something in Kerf, on your Claude plan, and watch and steer it here. Quit the app and open it again after."}
            </div>
          </div>
          <button className="btn sm" disabled={!!busy || info?.app?.installed === false} onClick={() => void report_("app", () => cc.connectApp!())}>
            {busy === "app" ? "Adding…" : info?.app?.added ? "Add again" : "Add to the Claude app"}
          </button>
        </div>
      )}
      {on && info?.running && (
        <details className="setting" style={{ display: "block" }}>
          <summary className="t" style={{ cursor: "pointer" }}>
            Set up by hand
          </summary>
          <div className="d" style={{ marginTop: 10 }}>
            If Connect can't find Claude Code (it's installed somewhere unusual), this terminal command does the same. Run <span className="mono">{REMOVE_KERF}</span> first if Claude Code has an old kerf.
          </div>
          {info.bridgeCommand && <CopyLine text={info.bridgeCommand} label="Copy the connect command" />}
          <div className="d" style={{ marginTop: 12 }}>
            For other programs that talk MCP over HTTP: Kerf also answers on <span className="mono">{info.url}</span> with this token. A proxy, VPN or antivirus web filter can get in the way of this one, and it stops working when the token or port changes.
          </div>
          <CopyLine text={http} label="Copy the HTTP connect command" />
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <span className="d grow">Only programs on this computer can connect.</span>
            {!connected && (
              <button className="btn ghost sm" disabled={!!busy} onClick={() => void report_("check", () => cc.check())}>
                {busy === "check" ? "Checking…" : "Check connection"}
              </button>
            )}
            <button className="btn ghost sm" disabled={!!busy} onClick={() => void newToken()}>
              New token
            </button>
          </div>
        </details>
      )}
    </Section>
  );
}

function AiSettings() {
  const s = useSettings();
  const effort = EFFORTS.find((e) => e.value === s.effort)!;
  const server = useAccount((a) => a.status !== "none" && a.status !== "checking");
  const viaAccount = useAccount((a) => a.status === "signed-in" && a.info?.claude?.source === "account");
  const designLabel = MODELS.find((m) => m.id === s.model)?.label ?? s.model;
  return (
    <>
      <Section title="API key">
        <AccountKeySection browserForm={<BrowserKey />} />
        {!server && <BrowserKey />}
      </Section>

      <ClaudeCodeSection />
      <OpenAIKeySection />
      <ChatGPTSection />

      <Section title="Model for design work">
        <div role="radiogroup" aria-label="Model" style={{ display: "grid", gap: 6 }}>
          {MODELS.map((m) => (
            <button key={m.id} role="radio" aria-checked={s.model === m.id} className={`template-opt ${s.model === m.id ? "active" : ""}`} onClick={() => updateSettings({ model: m.id })}>
              <div>
                <div style={{ fontWeight: 500 }}>{m.label}</div>
                <div className="dim" style={{ fontSize: 12 }}>
                  {m.note}
                </div>
              </div>
              <span className="mono dim" style={{ fontSize: 11 }}>
                {m.id}
              </span>
            </button>
          ))}
        </div>
      </Section>

      {!s.model.startsWith("gpt-") && <Section title="Cost">
        <Row
          t="Use the cheapest model that can do each turn"
          d={
            <>
              Quick questions, thanks and look-ups (a dimension, a material, which checks fail) go to Claude Haiku 5.5, about 40 times cheaper per token, whenever that costs less overall. Anything that changes the design, the brief or the plan, any engineering judgment, the self-review and parallel agents stay on {designLabel}. If Haiku reaches for a change, Kerf hands the turn to {designLabel} before anything runs, and any quick answer can be asked again on {designLabel}.
            </>
          }
        >
          <Toggle on={s.routeQuick} onChange={(v) => updateSettings({ routeQuick: v })} label="Use the cheapest model that can do each turn" />
        </Row>
        <Row
          t="Keep the conversation cached while you look"
          d={
            <>
              Claude reads the conversation back from a cache that forgets it 5 minutes after the last request. While you look at the design, Kerf refreshes it for a small fraction of what sending it again costs, so your next message is cheaper. Refreshing pauses while Kerf is hidden, and stops after this long without you typing, using the view or sending a message, or once more refreshes would cost more than sending the conversation again. After a quick answer from Haiku, {designLabel}'s cache is refreshed once either way, as answering on {designLabel} would have done.
            </>
          }
        >
          <Segmented
            id="keep-warm"
            value={String(s.keepWarm)}
            options={KEEP_WARM_MINUTES.map((m) => ({ value: String(m), label: m === 0 ? "Off" : m < 60 ? `${m} min` : `${m / 60} h` }))}
            onChange={(v) => updateSettings({ keepWarm: Number(v) })}
          />
        </Row>
        <Row
          t="Summarise long chats at"
          d={
            <>
              Every step of a reply reads the whole conversation again, so a long chat costs more per step: on {designLabel}, about ${stepCost(s.model, s.compactAt)} a step at this size, read from the cache. Past it, Claude summarises the older turns (about ${stepCost(s.model, s.compactAt, true)} once) and Kerf keeps the newest fifth word for word, with every message you wrote, the plan and the design. A larger size keeps more of the conversation exactly; a smaller one makes each step cheaper.
            </>
          }
        >
          <Segmented
            id="compact-at"
            value={String(s.compactAt)}
            options={COMPACT_AT_TOKENS.map((n) => ({ value: String(n), label: `${n / 1000}K` }))}
            onChange={(v) => updateSettings({ compactAt: Number(v) })}
          />
        </Row>
        <Row t="Show cost per reply" d="A line under each reply with the model that answered, what the turn cost and what Kerf saved. Click it for the breakdown.">
          <Toggle on={s.showCost} onChange={(v) => updateSettings({ showCost: v })} label="Show cost per reply" />
        </Row>
      </Section>

      }
      <Section title="Behaviour">
        <Row t="Speed" d={`${SPEEDS.find((x) => x.value === s.speed)?.d ?? ""} Also beside Send in the chat.`}>
          <Segmented id="speed" value={s.speed} options={SPEEDS.map((x) => ({ value: x.value, label: x.label }))} onChange={(v) => updateSettings({ speed: v })} />
        </Row>
        <Row t="Effort" d={effort.d}>
          <Segmented id="effort" value={s.effort} options={EFFORTS.map((e) => ({ value: e.value, label: e.label }))} onChange={(v) => updateSettings({ effort: v })} />
        </Row>
        <Row t="Faster follow-up steps" d="Claude plans each reply at the effort above, then thinks at medium for the steps after it: reading the checks an edit returned, small fixes, the reply itself. Replies finish sooner and cost less, with slightly less careful thinking on those steps.">
          <Toggle on={s.fasterFollowUps} onChange={(v) => updateSettings({ fasterFollowUps: v })} label="Faster follow-up steps" />
        </Row>
        <Row t="Do plain commands at once" d="A plain command typed in the chat changes the design straight away, without asking Claude: no wait and no cost. For example “fillet 2”, “chamfer 1 top”, “shell 2”, “move 10 up”, “rotate 90”, “wall 3” (any parameter), “PETG”, “red”, “copy”, “delete”, “box 40x20x10”, and after right-clicking a spot, “hole M3” or “fillet 1” on the edge there. Anything more than a plain command goes to Claude as usual.">
          <Toggle on={s.quickCommands} onChange={(v) => updateSettings({ quickCommands: v })} label="Do plain commands at once" />
        </Row>
        <Row t="Quick small changes" d="A short request for one plain change (“make the wall 3 mm thicker”, “round these edges”, “move the lid up 5”) has Claude think briefly and skips the self-review, so it comes back in seconds. If it turns out to need more, Claude carries on as usual.">
          <Toggle on={s.fastChanges} onChange={(v) => updateSettings({ fastChanges: v })} label="Quick small changes" />
        </Row>
        <Row t="Slimmer prompt (trial)" d="Claude starts each chat without the reference for machines, simulations, analyses, drawings and imported STEP files, about 40% of what it rereads at every step, and reads a section when a design needs it. Steps start sooner and cost a little less; the bench below shows whether the designs are as good. Applies from your next chat.">
          <Toggle on={s.leanPrompt} onChange={(v) => updateSettings({ leanPrompt: v })} label="Slimmer prompt" />
        </Row>
        <Row t="Show reasoning" d="Shows a summary of the assistant's thinking above each answer, collapsed by default.">
          <Toggle on={s.showThinking} onChange={(v) => updateSettings({ showThinking: v })} label="Show Claude's reasoning" />
        </Row>
        <Row t="Steps per message" d="The most rounds of tool calls (edits, checks, views, part lookups) Claude can make for one message before it stops and reports. Designing and reviewing a whole machine takes about 20 to 50; each step costs tokens.">
          <div className="row" style={{ gap: 8, minWidth: 170 }}>
            <input type="range" min={MIN_STEPS} max={MAX_STEPS} step={1} value={s.maxSteps} onChange={(e) => updateSettings({ maxSteps: Number(e.target.value) })} aria-label="Steps per message" style={{ flex: 1 }} />
            <span className="mono" style={{ width: 22, textAlign: "right" }}>
              {s.maxSteps}
            </span>
          </div>
        </Row>
        <Row
          t="Search the web for parts"
          d="When the catalog has nothing suitable, your selected provider can search the web for real parts. The provider bills searches and page content to your API account. Check product details before buying. Shared Claude keys use the catalog only."
        >
          <Toggle on={s.webSearch} onChange={(v) => updateSettings({ webSearch: v, webNotice: false })} label="Search the web for parts" />
        </Row>
      </Section>

      <Section title="Self-review">
        <Row t="Review Claude's work" d="Before Claude reports back, a separate reviewer looks at the design from every side, measures its details (sharp edges, hole lead-ins, inside corners, walls, overhangs) and checks it against what you asked for. Claude fixes what it finds. Each review is one more request, with images.">
          <Segmented
            id="self-review"
            value={s.selfReview}
            options={[
              { value: "off", label: "Off" },
              { value: "auto", label: "Big changes" },
              { value: "always", label: "Every change" },
            ]}
            onChange={(v) => updateSettings({ selfReview: v })}
          />
        </Row>
        <Row t="Review rounds per reply" d="The first review plus re-checks after Claude fixes findings.">
          <Segmented id="review-rounds" value={String(s.reviewRounds)} options={["1", "2", "3"].map((v) => ({ value: v, label: v }))} onChange={(v) => updateSettings({ reviewRounds: Number(v) })} />
        </Row>
        <Row
          t="Show Claude's changes first"
          d="When Claude finishes a change that reshapes, adds, moves or takes away parts, the 3D view shows it as glass over your design as it was, with the checks it fixes or breaks. Keep lands it; Discard puts the design back. Off: changes land as Claude makes them, and each can still be reverted from the chat."
        >
          <Toggle on={s.changesFirst} onChange={(v) => updateSettings({ changesFirst: v })} label="Show Claude's changes first" />
        </Row>
      </Section>
      <AgentSettings />
      <LessonsSection />
      <BenchSection />
      <div className="help">{s.model.startsWith("gpt-") ? "Usage is billed to your OpenAI API account, separately from ChatGPT. Requests go directly from this device to api.openai.com. Cost figures are estimates; your provider's billing is authoritative." : viaAccount ? "Usage is billed to the Anthropic account that owns the key, at its normal API rates. Requests go from this browser to your Kerf server, which adds the key and passes them to api.anthropic.com." : "Usage is billed to your Anthropic account at its normal API rates. Requests go straight from this browser to api.anthropic.com."}</div>
    </>
  );
}

const THEMES: { value: ThemePref; label: string; d: string }[] = [
  { value: "dark", label: "Dark", d: "Kerf's default: a dark workspace that keeps the model the brightest thing on screen." },
  { value: "light", label: "Light", d: "Light panels and a pale backdrop behind the model, for bright rooms and printing screenshots." },
  { value: "system", label: "Match device", d: "Follows your device's light or dark setting, and changes when it does." },
];

const CONTRASTS: { value: ContrastPref; label: string; d: string }[] = [
  { value: "auto", label: "Match device", d: "On when your device asks for more contrast (Windows' contrast themes, or Increase contrast on a Mac): stronger text and lines, solid panels, focus rings that always show." },
  { value: "on", label: "On", d: "Stronger text and lines, solid panels with nothing showing through, and a wide ring round whatever has the keyboard's focus." },
  { value: "off", label: "Off", d: "Kerf's usual look, whatever the device asks for." },
];

const TOUCHPADS: { value: TouchpadMode; label: string; d: string }[] = [
  { value: "turn", label: "Turn", d: "Two fingers turn the view and a pinch zooms; Shift and two fingers slide it. A mouse wheel still zooms." },
  { value: "pan", label: "Slide", d: "Two fingers slide the view and a pinch zooms; Shift and two fingers turn it. A mouse wheel still zooms." },
  { value: "off", label: "Scroll zooms", d: "Two fingers zoom, as a mouse wheel does. A pinch zooms too." },
];

/** The interface size: the desktop app scales its whole window; in a browser, the browser's own zoom does it. */
function InterfaceSize() {
  const app = desktop();
  const [zoom, setZoom] = useState<number | null>(null);
  const [zooms, setZooms] = useState<number[]>([]);
  useEffect(() => {
    if (!app) return;
    void app.info().then((i) => {
      setZoom(i.zoom ?? null);
      setZooms(i.zooms ?? []);
    });
    return app.onZoom?.(setZoom);
  }, [app]);
  const pct = (f: number) => `${Math.round(f * 100)}%`;
  if (!app?.setZoom || zoom === null || !zooms.length)
    return <Row t="Interface size" d="Your browser's zoom sizes Kerf: Ctrl (⌘ on a Mac) with + or − makes everything bigger or smaller, and with 0 puts it back." />;
  return (
    <Row t="Interface size" d={`Everything in the window at ${pct(zoom)}: text, panels and the 3D view alike, still sharp. Ctrl (⌘ on a Mac) with + or − changes it from anywhere, and with 0 puts it back.`}>
      <Segmented id="ui-size" value={String(zoom)} options={zooms.map((z) => ({ value: String(z), label: pct(z) }))} onChange={(v) => void app.setZoom!(Number(v)).then(setZoom)} />
    </Row>
  );
}

/** A SpaceMouse: connect it once (the desktop app finds it again at each start), then its speed and directions. */
function SpaceMouseSettings() {
  const cap = useSettings((x) => x.spaceMouse);
  const name = useSpaceMouse((x) => x.name);
  const [busy, setBusy] = useState(false);
  if (!spaceMouseSupported()) return null;
  const set = (p: Partial<CapPrefs>) => updateSettings({ spaceMouse: { ...cap, ...p } });
  const connect = async () => {
    setBusy(true);
    try {
      if (!(await pickSpaceMouse())) toast({ kind: "info", title: "No SpaceMouse found", detail: "Plug it in (or switch on its receiver) and try again." });
    } catch (e) {
      toast({ kind: "warn", title: "Couldn't connect the SpaceMouse", detail: (e as Error)?.message ?? String(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Row
        t="SpaceMouse"
        d={
          name
            ? `${name} is connected. Push, pull, twist and tip the cap and the model moves the same way; its left button opens the radial menu and its right one fits the model in view.`
            : "Fly the 3D view with a 3Dconnexion SpaceMouse, no driver needed. Connect it once and Kerf finds it again each time it starts."
        }
      >
        {name ? (
          <span className="chip pass">connected</span>
        ) : (
          <button className="btn" disabled={busy} onClick={() => void connect()}>
            Connect
          </button>
        )}
      </Row>
      {name && (
        <>
          <Row t="SpaceMouse speed" d="How fast a full push moves the view.">
            <Segmented
              id="cap-speed"
              value={String(cap.speed)}
              options={[
                { value: "0.5", label: "Slow" },
                { value: "1", label: "Normal" },
                { value: "2", label: "Fast" },
              ]}
              onChange={(v) => set({ speed: Number(v) })}
            />
          </Row>
          <Row t="Turn only" d="The cap only turns the model; slides and zoom are left out. Handy for looking all round a part.">
            <Toggle on={cap.turnOnly} onChange={(v) => set({ turnOnly: v })} label="SpaceMouse turns only" />
          </Row>
          <Row t="Turn the other way" d="For flying the camera round the model instead of turning the model.">
            <Toggle on={cap.flipTurn} onChange={(v) => set({ flipTurn: v })} label="SpaceMouse turns the other way" />
          </Row>
          <Row t="Slide and zoom the other way" d="Pushing the cap moves the camera that way instead of the model.">
            <Toggle on={cap.flipMove} onChange={(v) => set({ flipMove: v })} label="SpaceMouse slides and zooms the other way" />
          </Row>
        </>
      )}
    </>
  );
}

function AppSettings() {
  const s = useSettings();
  const theme = THEMES.find((t) => t.value === s.theme) ?? THEMES[0];
  const contrast = CONTRASTS.find((c) => c.value === s.contrast) ?? CONTRASTS[0];
  const touchpad = TOUCHPADS.find((t) => t.value === s.touchpad) ?? TOUCHPADS[0];
  return (
    <>
      <Section title="Appearance">
        <Row t="Theme" d={theme.d}>
          <Segmented id="theme" value={s.theme} options={THEMES.map((t) => ({ value: t.value, label: t.label }))} onChange={(v) => setTheme(v)} />
        </Row>
        <Row t="High contrast" d={contrast.d}>
          <Segmented id="contrast" value={s.contrast} options={CONTRASTS.map((c) => ({ value: c.value, label: c.label }))} onChange={(v) => updateSettings({ contrast: v })} />
        </Row>
        <InterfaceSize />
      </Section>
      <Section title="Viewport">
        <Row t="Ground grid" d="A millimetre grid under the model.">
          <Toggle on={s.grid} onChange={(v) => updateSettings({ grid: v })} label="Ground grid" />
        </Row>
        <Row t="Edge lines" d="Outlines the sharp edges of every part.">
          <Toggle on={s.edges} onChange={(v) => updateSettings({ edges: v })} label="Edge lines" />
        </Row>
        <Row t="Focus on the selection" d="Once the view is still, the parts in front of and behind what you selected soften a little, as a camera's focus would.">
          <Toggle on={s.focusBlur} onChange={(v) => updateSettings({ focusBlur: v })} label="Focus on the selection" />
        </Row>
        <Row t="Cables in the model" d="A machine's routed cables are drawn in the 3D view as part of it. Click one to see where each end plugs in.">
          <Toggle on={s.cablesInModel} onChange={(v) => updateSettings({ cablesInModel: v })} label="Cables in the model" />
        </Row>
      </Section>
      <Section title="Mouse and keys">
        <Row t="Mouse" d={MOUSE_SCHEMES[s.mouseScheme].d}>
          <Segmented id="mouse" value={s.mouseScheme} options={MOUSE_SCHEME_IDS.map((id) => ({ value: id, label: MOUSE_SCHEMES[id].label }))} onChange={(v) => updateSettings({ mouseScheme: v as MouseScheme })} />
        </Row>
        <Row t="Reverse wheel zoom" d="Rolling the wheel towards you zooms in instead of out.">
          <Toggle on={s.wheelReverse} onChange={(v) => updateSettings({ wheelReverse: v })} label="Reverse wheel zoom" />
        </Row>
        <Row t="Touchpad" d={touchpad.d}>
          <Segmented id="touchpad" value={s.touchpad} options={TOUCHPADS.map((t) => ({ value: t.value, label: t.label }))} onChange={(v) => updateSettings({ touchpad: v })} />
        </Row>
        <SpaceMouseSettings />
        <Row t="Drag steps" d={s.dragStep ? `A drag of a handle moves ${s.dragStep} mm at a time, from where it started (a hole, from its face's edges). Shift steps a tenth as far, Ctrl moves freely, and [ and ] change the step while you drag.` : "A drag of a handle moves in steps that suit the zoom: finer as you come closer. Shift steps a tenth as far, Ctrl moves freely, and [ and ] pick a fixed step while you drag."}>
          <Segmented id="drag-step" value={String(s.dragStep)} options={[{ value: "0", label: "By zoom" }, ...DRAG_STEPS.map((x) => ({ value: String(x), label: x === DRAG_STEPS[DRAG_STEPS.length - 1] ? `${x} mm` : String(x) }))]} onChange={(v) => updateSettings({ dragStep: Number(v) })} />
        </Row>
        <Row t="Turn steps" d={`A turn by a handle's ring goes ${s.turnStep}° at a time. Shift turns by single degrees (tenths with 1° steps), Ctrl turns freely, and [ and ] change the step while you turn.`}>
          <Segmented id="turn-step" value={String(s.turnStep)} options={TURN_STEPS.map((x) => ({ value: String(x), label: `${x}°` }))} onChange={(v) => updateSettings({ turnStep: Number(v) })} />
        </Row>
        <Row t="Toolbar beside the selection" d="A small bar over what you select in the 3D view, with only what applies to it: ask Claude, zoom, show only, hide, move, mirror or copy, pattern, material and lock. It steps aside while the view moves.">
          <Toggle on={s.selectionBar} onChange={(v) => updateSettings({ selectionBar: v })} label="Toolbar beside the selection" />
        </Row>
        <Row t="Radial menu on a held right button" d="Hold the right button still for a moment over the 3D view (or hold Z) and the likely next actions ring the pointer: flick toward one and let go, or let go first and click one. A quick right-click still opens the full menu. With the Fusion mouse, a right press opens the radial at once.">
          <Toggle on={s.radialHold} onChange={(v) => updateSettings({ radialHold: v })} label="Radial menu on a held right button" />
        </Row>
        <Row t="Keyboard shortcuts" d={Object.keys(s.keys).length ? `You moved ${Object.keys(s.keys).length === 1 ? "one key" : `${Object.keys(s.keys).length} keys`}. The sheet puts any key, or all of them, back.` : "Move any single-key shortcut to the key you are used to, or take the standard view keys of SolidWorks or Onshape. Everything works from the keyboard too: F6 moves between the window's parts, and in the 3D view the arrow keys turn the model."}>
          <button className="btn" onClick={() => (closeSettings(), useUi.setState({ shortcutsOpen: true }))}>
            <Icon.Keyboard size={14} /> Change keys
          </button>
        </Row>
      </Section>
      <GraphicsSettings />
      <Section title="Motion">
        <Row t="Reduce motion" d="Turns off interface animations and the build-in reveal of new parts. Mechanism playback still works when you press play.">
          <Toggle on={s.reduceMotion} onChange={(v) => updateSettings({ reduceMotion: v })} label="Reduce motion" />
        </Row>
      </Section>
      <button className="btn" onClick={() => (resetSettings(), toast({ kind: "success", title: "Preferences reset" }))}>
        <Icon.Refresh size={14} /> Reset preferences
      </button>
    </>
  );
}

const BACKENDS: Record<GraphicsBackend, { label: string; d: string }> = {
  auto: { label: "Auto", d: "Chromium's choice, which is Direct3D 11 on Windows. The safest option." },
  d3d11: { label: "Direct3D 11", d: "The same as Auto on Windows." },
  vulkan: { label: "Vulkan", d: "Another route to the card, which may get the photoreal view started faster. Switch back if anything looks wrong." },
  gl: { label: "OpenGL", d: "An older route to the graphics card, for drivers that misbehave with the others." },
};

/** The graphics card in use, and in the desktop app, how Kerf talks to it. */
function GraphicsSettings() {
  const app = desktop();
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [card] = useState(graphicsCard);
  useEffect(() => {
    void app?.info().then(setInfo);
  }, [app]);
  const choose = async (b: GraphicsBackend) => {
    await app?.setGraphics(b);
    setInfo((i) => i && { ...i, graphics: b });
  };
  const seeThrough = async (on: boolean) => {
    const m = (await app?.setMaterial?.(on ? "auto" : "none").catch(() => null)) ?? null;
    showMaterial(m);
    setInfo((i) => i && { ...i, material: m });
  };
  return (
    <Section title="Graphics">
      <Row
        t="Graphics card"
        d={
          isSoftwareRenderer(card)
            ? "Kerf is drawing 3D in software because it can't use the graphics card here (Remote Desktop, a missing or old driver, or a virtual machine). Updating the graphics driver usually fixes it."
            : app
              ? "The card Kerf draws with."
              : "The card this browser draws with. If it isn't your fastest one, the Kerf desktop app always uses the fast card."
        }
      >
        <span className={`chip mono${isSoftwareRenderer(card) || card === "No WebGL 2" ? " warn" : ""}`}>{card}</span>
      </Row>
      {info && info.backends.length > 1 && (
        <Row t="Graphics backend" d={BACKENDS[info.graphics].d}>
          <Segmented id="graphics-backend" value={info.graphics} options={info.backends.map((b) => ({ value: b, label: BACKENDS[b].label }))} onChange={(v) => void choose(v)} />
        </Row>
      )}
      {info?.materials && app?.setMaterial && (
        <Row
          t="See-through window"
          d={`Your desktop shows faintly through Kerf's bars and panels (${info.platform === "darwin" ? "vibrancy" : "Mica"}), as in the system's own apps. Off: solid colours.`}
        >
          <Toggle on={!!info.material} onChange={(v) => void seeThrough(v)} label="See-through window" />
        </Row>
      )}
      {info && info.graphics !== info.running && (
        <Row t="Restart to switch" d={`Kerf is using ${BACKENDS[info.running].label} until it restarts. Your work is saved.`}>
          <button className="btn primary sm" onClick={() => void app?.relaunch()}>
            <Icon.Refresh size={13} /> Restart Kerf
          </button>
        </Row>
      )}
      {info && <Row t="Desktop app" d={`Kerf ${info.version} · Electron ${info.electron} · Chromium ${info.chrome}`} />}
      <FreezeRecord about={[`Graphics card: ${card}`, info ? `Kerf ${info.version}, Electron ${info.electron}, Chromium ${info.chrome}, graphics ${info.running}` : "In a browser"]} />
    </Section>
  );
}

/** Every freeze of the page since Kerf opened, with what it was doing, to copy into a message. */
function FreezeRecord({ about }: { about: string[] }) {
  const [, tick] = useState(0);
  useEffect(() => onStall(() => tick((n) => n + 1)), []);
  const s = stallSummary();
  const top = s.causes.slice(0, 3);
  return (
    <Row
      t="Freezes"
      d={
        s.count
          ? `Kerf stopped answering ${s.count} time${s.count === 1 ? "" : "s"} since it opened, for ${fmtMs(s.longestMs)} at the longest${top.length ? `. Mostly: ${top.map((c) => `${c.name} (${c.count === 1 ? "" : `${c.count} times, `}${fmtMs(c.ms)})`).join("; ")}` : ""}. The record says what each one was doing.`
          : `Kerf notes every time it stops answering for ${STALL_MS} ms or more and what it was doing. None since it opened.`
      }
    >
      <button
        className="btn sm"
        onClick={() =>
          void navigator.clipboard.writeText(stallReport(about)).then(
            () => toast({ kind: "success", title: "Freeze record copied", detail: "Paste it into a message to Claude or a bug report." }),
            () => toast({ kind: "warn", title: "Could not copy", detail: "The clipboard is not available here." }),
          )
        }
      >
        <Icon.Copy size={13} /> Copy the record
      </button>
    </Row>
  );
}

function fmtMs(ms: number) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

/** What one step reading a conversation of `tokens` from the cache costs on `model`, or the summary of all but its newest fifth (sent uncached, with a summary of about 4K tokens). */
function stepCost(model: string, tokens: number, summary = false) {
  const p = priceFor(model, tokens);
  const usd = summary ? (tokens * 0.8 * p.input + 4000 * p.output) / 1e6 : (tokens * p.cacheRead) / 1e6;
  return usd < 1 ? usd.toFixed(2) : usd.toFixed(1);
}

function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

function DataSettings() {
  const projects = useProject((s) => s.projects);
  const save = useProject((s) => s.save);
  const [est, setEst] = useState<{ usage: number; quota: number } | null>(null);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    void storageEstimate().then(setEst);
    navigator.storage?.persisted?.().then(setPersisted, () => setPersisted(null));
  }, [projects.length]);

  const requestPersist = async () => {
    const ok = await navigator.storage?.persist?.().catch(() => false);
    setPersisted(!!ok);
    toast(ok ? { kind: "success", title: "Storage is now persistent", detail: "The browser will not clear Kerf's data to free space." } : { kind: "warn", title: "The browser declined", detail: "Some browsers only allow this for installed or frequently used sites. Keep a backup to be safe." });
  };

  const clearAll = async () => {
    const ok = await confirmDialog({
      title: "Clear all Kerf data?",
      body: `This deletes ${projects.length} project${projects.length === 1 ? "" : "s"}, their history and chats, your saved API key and your preferences from this browser. It cannot be undone. Download a backup first if you may need anything.`,
      confirm: "Delete everything",
      danger: true,
    });
    if (!ok) return;
    await signOutForClear();
    resetChat();
    await forgetApiKey();
    await forgetOpenAIKey();
    await clearAllData();
    clearSettingsStorage();
    location.reload();
  };

  return (
    <>
      <Section title="Storage">
        <Row
          t={save === "memory" ? "Not saving" : "Saved in this browser"}
          d={save === "memory" ? "This browser is blocking storage (private mode or a site setting), so projects last only until the tab closes." : "Projects, history and chats are kept in this browser only. Nothing is uploaded. Another browser or device will not see them unless you move a backup file."}
        >
          <span className={`chip ${save === "memory" ? "warn" : "pass"}`}>{save === "memory" ? "memory only" : `${projects.length} project${projects.length === 1 ? "" : "s"}`}</span>
        </Row>
        {est && est.quota > 0 && (
          <Row t="Space used" d={`${fmtBytes(est.usage)} of the ${fmtBytes(est.quota)} this browser allows for Kerf.`}>
            <div style={{ width: 120, height: 6, borderRadius: 3, background: "var(--bg-4)", overflow: "hidden" }} aria-hidden="true">
              <div style={{ width: `${Math.max(2, Math.min(100, (est.usage / est.quota) * 100))}%`, height: "100%", background: "var(--accent)" }} />
            </div>
          </Row>
        )}
        {persisted !== null && save !== "memory" && (
          <Row t="Protect from automatic clean-up" d={persisted ? "The browser has agreed not to clear Kerf's data when the disk is low." : "Browsers may clear site data when disk space runs low. Ask the browser to keep it."}>
            {persisted ? (
              <span className="chip pass">protected</span>
            ) : (
              <button className="btn sm" onClick={() => void requestPersist()}>
                Keep data
              </button>
            )}
          </Row>
        )}
      </Section>
      <Section title="Backup">
        <Row t="Download a backup" d="One .kerfbackup file with every project and its version history. Chats are not included.">
          <button className="btn" onClick={() => void exportAllProjects()} disabled={!projects.length}>
            <Icon.Download size={14} /> Download
          </button>
        </Row>
        <Row t="Import" d="Adds projects from a .kerfbackup, .kerfproj or .kerf file. Existing projects are kept.">
          <button className="btn" onClick={() => fileRef.current?.click()}>
            <Icon.Upload size={14} /> Import
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".kerf,.kerfproj,.kerfbackup,.json,.txt"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              const p = await importProject(f);
              if (p) {
                closeSettings();
                await openProject(p.id);
              }
            }}
          />
        </Row>
      </Section>
      <Section title="Danger zone">
        <Row t="Clear all data" d="Deletes every project, chat, your saved API key and preferences from this browser, then restarts Kerf.">
          <button className="btn danger" onClick={() => void clearAll()}>
            <Icon.Trash size={14} /> Clear all
          </button>
        </Row>
      </Section>
    </>
  );
}

function About() {
  const screen = useUi((s) => s.screen);
  const server = useAccount((a) => a.status !== "none" && a.status !== "checking");
  const back = screen.name === "workspace" ? "workspace" : screen.name === "onboarding" ? "onboarding" : "home";
  const open = (doc: LegalDoc) => {
    closeSettings();
    go({ name: "legal", doc, back });
  };
  return (
    <>
      <div className="row" style={{ gap: 12, marginBottom: 14 }}>
        <LogoMark size={36} />
        <div>
          <div style={{ fontSize: 16, fontWeight: 600 }}>Kerf {__APP_VERSION__}</div>
          <div className="muted">AI-directed mechanical CAD · prototype</div>
        </div>
      </div>
      <Section title="How Kerf handles your data">
        <ul className="muted" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7, fontSize: 12.5 }}>
          {server ? (
            <>
              <li>This Kerf is served by a Kerf server. Without an account, designs, history and chats stay in this browser.</li>
              <li>When you sign in, projects in your account, their history and chats are also stored on that server so they sync between devices. Your password is stored only as a salted hash.</li>
              <li>A Claude key saved to your account is encrypted on the server and never sent back to a browser. Chat then goes through the server, which adds the key.</li>
            </>
          ) : (
            <li>There is no Kerf server or account. Designs, history and chats stay in this browser.</li>
          )}
          <li>Chat messages, the design file and requested screenshots go to api.anthropic.com only when you send a message.</li>
          <li>Voice input is turned into text on this device when the browser can. Otherwise the browser's own speech service hears your audio, only if you allow it. Kerf never records or uploads audio.</li>
          <li>A key kept in this browser is held in memory unless you choose to remember it, in which case it is encrypted with a browser key that cannot be exported.</li>
          <li>A strict Content Security Policy allows network connections only to Kerf itself{server ? " (and its server)" : ""} and api.anthropic.com. AI output is never rendered as HTML.</li>
          <li>When web search is on, Anthropic's servers do the searching and page reading, not this browser. Links to sources open in a new tab only when you click them.</li>
          <li>Imported files are size-limited and validated before use.</li>
        </ul>
      </Section>
      <Section title="Legal (drafts)">
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <button className="btn sm" onClick={() => open("terms")}>
            Terms of Service
          </button>
          <button className="btn sm" onClick={() => open("privacy")}>
            Privacy notice
          </button>
          <button className="btn sm" onClick={() => open("acceptable-use")}>
            Acceptable use
          </button>
          <button className="btn sm" onClick={() => open("licenses")}>
            Open-source licences
          </button>
        </div>
      </Section>
      <Section title="Help">
        <button className="btn sm" onClick={() => (closeSettings(), useUi.setState({ shortcutsOpen: true }))}>
          <Icon.Keyboard size={14} /> Keyboard shortcuts
        </button>
      </Section>
    </>
  );
}
