// The one line you ask on, and the bubble over it with what Claude is doing or has just said.

import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addMidRun, retryLast, sendMessage, stop, useChat } from "../ai/chat";
import { useOutside } from "../ai/outside";
import { useAgents, isLive } from "../agents/progress";
import { useDesign } from "../core/engine";
import { describeQuick } from "../core/quickCommands";
import { quickCommandOf } from "../app/quickRun";
import { select, useView } from "../app/view";
import { useSettings } from "../app/settings";
import { openSettings } from "../app/ui";
import { discardProposal, keepProposal, useProposal } from "../app/proposal";
import { useApiKey, useElapsed } from "../ui/ChatPanel";
import { useChatDraft } from "../ui/chatDraft";
import { AttachButton, PendingFiles, useAttachments } from "../ui/Attachments";
import { ChoiceCard } from "../ui/ChoiceCard";
import { QuickCard } from "../ui/QuickCard";
import { Markdown } from "../ui/Markdown";
import { toggleMarkup, useMarkup } from "../ui/Markup";
import { Li } from "./icons";
import { countThings, lineFor, lineOfAll, sizesInWords, type PartLine } from "./parts";
import { openSide, useLight } from "./state";
import { talkOf } from "./talk";
import { useWorking } from "./Top";

/** The parts picked, named as the parts list names them. */
export function pickedName(lines: PartLine[], ids: readonly string[]): string {
  if (!ids.length) return "";
  const all = lineOfAll(lines, ids);
  if (all) return all.name;
  const one = lineFor(lines, ids[0]);
  if (ids.length === 1 && one) return one.line.name;
  const n = countThings(ids);
  if (n === 1 && one) return one.line.name;
  return `${n} parts`;
}

export function Ask({ lines, empty }: { lines: PartLine[]; empty: boolean }) {
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const busy = useChat((s) => s.busy);
  const building = useAgents((s) => isLive(s.run));
  const outside = useOutside((s) => s.client);
  const working = busy || building || !!outside;
  const pending = useChat((s) => s.pendingChoice);
  const hasKey = !!useApiKey();
  const att = useAttachments();
  const picked = useView((s) => s.selected);
  const model = useDesign((s) => s.model);
  const quickOn = useSettings((s) => s.quickCommands);
  const optionsFirst = useSettings((s) => s.optionsFirst);
  const marking = useMarkup((s) => s.on);
  const draft = useChatDraft();
  const room = useLight((s) => s.room);
  const name = pickedName(lines, picked);
  const command = useMemo(() => (quickOn && !optionsFirst && !att.files.length && !pending && text.trim() ? quickCommandOf(text) : null), [quickOn, optionsFirst, att.files.length, pending, text, model]); // eslint-disable-line react-hooks/exhaustive-deps

  // another part of Kerf puts a request here to send or add to
  useEffect(() => {
    if (!draft.nonce) return;
    setText(draft.text);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(draft.text.length, draft.text.length);
    });
  }, [draft.nonce, draft.text]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(132, el.scrollHeight)}px`;
  }, [text]);

  const can = (!!text.trim() || att.files.length > 0) && !att.loading && !(working && att.files.length > 0);
  const send = () => {
    if (!can) return;
    if (working) {
      if (addMidRun(text, { files: att.files })) setText("");
      return;
    }
    if (!hasKey && !command) return openSettings("ai");
    useLight.setState({ quiet: null });
    void sendMessage(text, { files: att.files, optionsFirst: optionsFirst && !pending });
    setText("");
    att.clear();
  };

  const hint = pending
    ? "Pick one, or say it your own way"
    : working
      ? "Say something while it works"
      : name
        ? countThings(picked) > 1
          ? "Change these"
          : "Change this part"
        : empty
          ? "Describe what you want to make"
          : room === "test"
            ? "Ask your own question"
            : hasKey
              ? "Ask for a change, or type a size"
              : "Type a command, like fillet 2 or wall 3";

  return (
    <div className={`kl-ask ${working ? "busy" : ""}`}>
      <div className="kl-over">
        <Talking />
        <div className="kl-hints" aria-hidden={!!text}>
          <AnimatePresence>
            {command && (
              <motion.span key="cmd" className="kl-cmd" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
                <Li n="zap" size={13} /> {sizesInWords(model?.params ?? [])(describeQuick(command))}, straight away
              </motion.span>
            )}
          </AnimatePresence>
          {!hasKey && !text && (
            <button className="kl-hint" onClick={() => openSettings("ai")}>
              Add your Claude key to ask in words
            </button>
          )}
        </div>
      </div>
      <PendingFiles att={att} />
      <div className={`kl-askbox kl-glass ${att.over ? "over" : ""}`} {...att.bind}>
        {name && (
          <span key={name} className="kl-chip">
            {name}
            <button onClick={() => select([])} aria-label={`Let go of ${name}`}>
              <Li n="x" size={14} />
            </button>
          </span>
        )}
        <textarea
          ref={input}
          id="chat-input"
          rows={1}
          value={text}
          maxLength={20000}
          placeholder={hint}
          aria-label="Ask Claude"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
            if (e.key === "Escape") input.current?.blur();
          }}
        />
        <AttachButton att={att} disabled={!hasKey} />
        <button className={`kl-sq ${marking ? "on" : ""}`} onClick={() => toggleMarkup()} disabled={empty} aria-pressed={marking} aria-label="Draw on the model" data-tip="Draw on the model: circle a problem, or show a change" data-tip-pos="top">
          <Li n="pencil" />
        </button>
        {working && !text.trim() ? (
          <button className="kl-send stop" onClick={stop} disabled={!busy} aria-label="Stop" data-tip="Stop" data-tip-pos="top">
            <i />
          </button>
        ) : (
          <button className="kl-send" onClick={send} disabled={!can} aria-label={working ? "Add to what Claude is doing" : command ? "Do it" : "Send"}>
            <Li n={command ? "zap" : "arrow-up"} />
          </button>
        )}
      </div>
    </div>
  );
}

const NONE: never[] = [];

/** What Claude is doing, then what it said, with the change to keep or undo and what to do next. */
function Talking() {
  const items = useChat((s) => s.items);
  const params = useDesign((s) => s.model?.params) ?? NONE;
  const busy = useWorking();
  const quiet = useLight((s) => s.quiet);
  const side = useLight((s) => s.side);
  const outside = useOutside((s) => s.client);
  const outsideNow = useOutside((s) => (s.paused ? "Paused" : s.now));
  const talk = useMemo(() => talkOf(items, busy), [items, busy]);
  const started = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "user") return it.ts;
    }
    return undefined;
  }, [items]);
  const secs = useElapsed(started, busy);
  const waiting = useProposal((s) => !!s.p && s.p.turn === talk?.turn?.id);
  const body = useRef<HTMLDivElement>(null);
  const text = talk?.text ?? "";
  useLayoutEffect(() => {
    if (busy && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [text, busy]);
  // a conversation from last time is not news: it waits in the panel
  const opened = useRef<{ project: string | null; id: string } | null>(null);
  const project = useChat((s) => s.projectId);
  if (opened.current?.project !== project) opened.current = { project, id: busy ? "" : (talk?.id ?? "") };
  const old = !busy && talk?.id === opened.current.id && !talk.choice;
  const show = !!talk && side !== "chat" && !old && (busy || talk.id !== quiet) && (busy || !!talk.text || !!talk.notice || !!talk.quick || !!talk.choice);
  return (
    <>
      <AnimatePresence mode="popLayout">
        {show && talk && (
          <motion.section key="talk" className="kl-talk kl-glass" aria-live="polite" initial={{ opacity: 0, y: 18, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10, scale: 0.98 }} transition={{ type: "spring", stiffness: 420, damping: 30 }}>
            {busy && (
              <div className="kl-doing">
                <span>{outside ? `${outside}${outsideNow ? `: ${outsideNow}` : " is working"}` : talk.doing}</span>
                <small>{secs} s</small>
              </div>
            )}
            {talk.text && (
              <div className="kl-said" ref={body}>
                <Markdown text={talk.text} />
                {talk.streaming && <span className="kl-caret" />}
              </div>
            )}
            {talk.quick && <QuickCard it={{ ...talk.quick, title: sizesInWords(params)(talk.quick.title) }} />}
            {talk.notice && !busy && (
              <div className={`kl-notice ${talk.notice.level}`}>
                <b>{talk.notice.title}</b>
                {talk.notice.detail && <p>{talk.notice.detail}</p>}
                {talk.notice.action === "settings" && (
                  <button className="kl-b" onClick={() => openSettings("ai")}>
                    Open settings
                  </button>
                )}
                {talk.notice.action === "retry" && (
                  <button className="kl-b" onClick={() => void retryLast()}>
                    Try again
                  </button>
                )}
                {talk.notice.action === "continue" && (
                  <button className="kl-b" onClick={() => void sendMessage("Continue.")}>
                    Carry on
                  </button>
                )}
              </div>
            )}
            {talk.choice && <ChoiceCard it={talk.choice} />}
            {!busy && (
              <div className="kl-row">
                {waiting && (
                  <>
                    <button className="kl-b pri" onClick={keepProposal}>
                      Keep it
                    </button>
                    <button className="kl-b" onClick={discardProposal}>
                      Put it back
                    </button>
                  </>
                )}
                {talk.next.slice(0, 3).map((o) => (
                  <button key={o.label} className="kl-b" onClick={() => void sendMessage(o.prompt)} data-tip={o.prompt} data-tip-pos="top">
                    {o.label}
                  </button>
                ))}
                {!(talk.quick && !talk.text) && (
                  <button className="kl-link" onClick={() => openSide("chat")}>
                    Whole conversation
                  </button>
                )}
              </div>
            )}
            {!busy && !talk.choice && (
              <button className="kl-sq kl-x" onClick={() => useLight.setState({ quiet: talk.id })} aria-label="Put this away">
                <Li n="x" size={15} />
              </button>
            )}
          </motion.section>
        )}
      </AnimatePresence>
    </>
  );
}
