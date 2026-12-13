import { useShallow } from "zustand/react/shallow";
import { useDesign } from "../../core/engine";
import { checkSummary } from "../../app/checkSummary";
import { useView } from "../../app/view";
import { showPhonePane } from "../../app/ui";
import { attention } from "../../app/designStats";
import { Icon } from "../icons";
import { showLab } from "./session";

function openTab(dockTab: string) {
  useView.setState({ dockTab, dockOpen: true });
  showPhonePane("panel");
}

/** Useful work in the empty conversation, including a live link to the first issue. */
export function ProjectTools() {
  const model = useDesign((s) => s.model);
  const summary = useDesign(useShallow(checkSummary));
  const issue = useDesign((s) =>
    !s.checksError && s.reportRev >= s.rev && (s.stage === "done" || s.stage === "refining") ? attention(s.report, 1)[0] : undefined,
  );
  const parts = model?.parts.filter((p) => !p.hidden).length ?? 0;
  const machine = model?.machine;
  const wires = !!(machine?.wires.length || machine?.nets.length);
  const sim = !!machine || !!model?.scenarios?.length;
  const structural = !!model?.analyses.some((a) => a.kind === "structural");
  const actions = [
    { title: "Build planner", text: "Choose parts and compare iterations", glyph: Icon.Layers, run: () => showLab("planner") },
    ...(wires
      ? [{ title: "3D connections", text: "Follow each cable from pin to pin", glyph: Icon.Plug, run: () => showLab("connections") }]
      : []),
    ...(sim ? [{ title: "Simulate", text: "Inspect motion and run scenarios", glyph: Icon.Flask, run: () => openTab("sim") }] : []),
    ...(structural
      ? [{ title: "Load sweep", text: "Compare loads on a structural study", glyph: Icon.Stress, run: () => showLab("sweep") }]
      : []),
    ...(parts
      ? [{ title: "Build guide", text: "Step through the assembly", glyph: Icon.Tools, run: () => showLab("guide") }]
      : [{ title: "Design file", text: "Start modelling in the editor", glyph: Icon.Code, run: () => openTab("code") }]),
  ];
  return (
    <section className="kw-project" aria-label="Project tools">
      <button
        className="kw-report"
        data-tone={summary.tone}
        onClick={() => {
          if (summary.source) return openTab("code");
          if (issue) useView.setState({ focusCheck: issue.id, focusParts: issue.parts ?? [] });
          openTab("checks");
        }}
      >
        <span>
          {summary.tone === "warn" || summary.tone === "fail" ? <Icon.Alert size={15} /> : <Icon.Shield size={15} />}
          <b>{summary.label}</b>
          <span className="grow" />
          <small>
            {parts} visible part{parts === 1 ? "" : "s"}
          </small>
        </span>
        {issue && !summary.source && <small>{issue.title}</small>}
      </button>
      {actions.map(({ title, text, glyph: Glyph, run }) => (
        <button key={title} onClick={run} className="kw-action">
          <Glyph size={16} />
          <span>
            <b>{title}</b>
            <small>{text}</small>
          </span>
          <Icon.Chevron size={13} />
        </button>
      ))}
    </section>
  );
}
