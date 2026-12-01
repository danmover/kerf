// Kerf's slash commands and @-mentions for the person's own Claude Code, and for the Claude desktop app: MCP prompts
// that start Kerf's common jobs in a line (/mcp__kerf__build in Claude Code), and resources for what is open in Kerf
// (the design's source, its checks, parts list and brief, the plan, and what the person has chosen in Kerf's window),
// to mention with @kerf: in a message (@kerf:kerf://checks in Claude Code).

import { useDesign } from "../core/engine";
import { useProject } from "../app/project";
import { useView } from "../app/view";
import { picksSummary } from "../app/picks";
import { drawingContext } from "../drawing/engine";
import { bomRows, bomTotal } from "../persist/files";
import { briefSummary, reportSummary } from "./tools";
import { usePlan } from "./plan";
import { planOutline } from "./compact";

export interface McpPrompt {
  name: string;
  title: string;
  description: string;
  arguments?: { name: string; description: string; required?: boolean }[];
}

export interface McpResource {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

export interface McpPromptMessage {
  role: "user";
  content: { type: "text"; text: string };
}

/** The parts, faces and edges the person has chosen in Kerf's window, and the drawing they have open. */
function chosen(): string[] {
  const { model } = useDesign.getState();
  const { selected } = useView.getState();
  const more = selected.length > 20 ? ` and ${selected.length - 20} more` : "";
  return [selected.length ? `Selected: ${selected.slice(0, 20).join(", ")}${more}.` : "", picksSummary(model), drawingContext()].filter(Boolean);
}

/** What the person has chosen in Kerf's window, with get_design: the chat has it in its context note each turn. */
export function inKerf(): string {
  const lines = chosen();
  return lines.length ? `<in_kerf note="what the person has chosen in Kerf's window now: “this”, “these” and “here” in their messages mean these">\n${lines.join("\n")}\n</in_kerf>` : "";
}

const GUIDE = "Read kerf_instructions first, every part, if you haven't in this session.";

export const PROMPTS: McpPrompt[] = [
  {
    name: "build",
    title: "Build a design in Kerf",
    description: "Design something in Kerf from a brief: planned, built part by part, checked and reviewed. Put the brief in quotes.",
    arguments: [{ name: "brief", description: "What to build: what it is for, the sizes that matter, what it must fit, hold or survive" }],
  },
  {
    name: "fix_checks",
    title: "Fix the failing checks",
    description: "Fix what fails in the open design's checks at its cause, without changing what the design is for.",
  },
  {
    name: "review",
    title: "Review the design",
    description: "A strict engineer's review of the open design, worst findings first, before anything is changed.",
    arguments: [{ name: "focus", description: "What to look at hardest, for example strength, printing or assembly" }],
  },
  {
    name: "continue_plan",
    title: "Continue the plan",
    description: "Carry on with the plan in Kerf's plan panel from the step where it stopped.",
  },
];

/** The open design's name, as its heading says, for the prompts. */
function designName() {
  const name = useDesign.getState().model?.name || useProject.getState().current?.name;
  return name ? ` (“${name}”)` : "";
}

const arg = (args: unknown, k: string) => {
  const v = (args as Record<string, unknown> | undefined)?.[k];
  return typeof v === "string" ? v.trim() : "";
};

function failing(): string {
  const r = useDesign.getState().report;
  if (!r) return "Kerf hasn't checked the design yet: call run_checks to see what fails.";
  const fails = r.items.filter((i) => i.status === "fail");
  if (!fails.length) {
    const warns = r.counts.warn ? `, with ${r.counts.warn} warning${r.counts.warn === 1 ? "" : "s"}` : "";
    return `Kerf shows nothing failing right now${warns}. Call run_checks to be sure; if nothing fails, look at the warnings, fix the ones that matter, and tell me which you left and why.`;
  }
  const shown = fails.slice(0, 30).map((i) => `- ${i.title}: ${i.detail}`);
  if (fails.length > 30) shown.push(`- … and ${fails.length - 30} more (run_checks lists them all)`);
  return `${fails.length === 1 ? "1 check fails" : `${fails.length} checks fail`} now:\n${shown.join("\n")}`;
}

/** prompts/get: the message a slash command puts in the conversation, with what Kerf knows now. */
export function getPrompt(params: unknown): { description: string; messages: McpPromptMessage[] } {
  const name = arg(params, "name");
  const args = (params as { arguments?: unknown } | undefined)?.arguments;
  const p = PROMPTS.find((x) => x.name === name);
  if (!p) throw new Error(`Kerf has no prompt ${name || "(no name)"}. Its prompts: ${PROMPTS.map((x) => x.name).join(", ")}.`);
  const say = (text: string) => ({ description: p.description, messages: [{ role: "user" as const, content: { type: "text" as const, text } }] });
  if (name === "build") {
    const brief = arg(args, "brief");
    const what = brief ? `Build this in Kerf: ${brief}` : "Build a design in Kerf. First ask me what to build: what it is for, the sizes that matter, and what it must fit, hold or survive.";
    return say(
      `${what}\n\n${GUIDE} Call get_design: if the design open in Kerf is something else, ask me before you replace it. Put what I asked for into the design's brief, plan the work with update_plan, and build it, checking as you go. For a design of several subassemblies, use build_subassemblies, with your own subagents writing the sections in parallel. When it is built and its checks pass, have a subagent call review_design and review it, and fix what it finds. Then tell me what you built, what the checks say, and what to look at in Kerf.`,
    );
  }
  if (name === "fix_checks")
    return say(
      `Fix the failing checks of the design open in Kerf${designName()}.\n\n${failing()}\n\n${GUIDE} Call get_design, then fix each failure at its cause, without changing what the design is for or anything locked. Run run_checks after each fix. If a failure can only be fixed by changing what I asked for, stop and ask me. Then tell me what you changed and what still fails.`,
    );
  if (name === "review") {
    const focus = arg(args, "focus");
    return say(
      `Review the design open in Kerf${designName()} as a strict engineer would${focus ? `, looking hardest at ${focus}` : ""}. ${GUIDE} Have a subagent call review_design and review what it returns as its instructions say; with no subagent, review it yourself as a separate pass, as strictly. Tell me the findings, worst first, each with what to do about it, and offer to fix them. Don't change the design until I say.`,
    );
  }
  const plan = planOutline(usePlan.getState());
  if (!plan) return say("Carry on with the plan in Kerf. There is no plan in Kerf's plan panel yet, so ask me what to work on.");
  return say(
    `Carry on with the plan in Kerf from where it stopped.\n\n<plan note="the plan as it is in Kerf's plan panel now, with my changes">\n${plan}\n</plan>\n\n${GUIDE} Call get_design first, since I may have changed the design since. Continue from the step in progress, keep the plan's step ids when you call update_plan, and tell me when it is done or when you need me.`,
  );
}

export const RESOURCES: McpResource[] = [
  { uri: "kerf://design", name: "design", title: "The open design", description: "The design open in Kerf, as its .kerf source", mimeType: "text/plain" },
  { uri: "kerf://checks", name: "checks", title: "Its checks", description: "What passes and fails in the open design's checks, and why", mimeType: "text/plain" },
  { uri: "kerf://parts", name: "parts", title: "Its parts list", description: "What to make and what to buy for the open design, with quantities, prices and links", mimeType: "text/plain" },
  { uri: "kerf://brief", name: "brief", title: "Its brief", description: "What the open design is for and must do: its uses and requirements, and how each checks out", mimeType: "text/plain" },
  { uri: "kerf://plan", name: "plan", title: "The plan", description: "The plan in Kerf's plan panel, with its step ids and the person's notes", mimeType: "text/plain" },
  {
    uri: "kerf://selection",
    name: "selection",
    title: "What's chosen in Kerf",
    description: "The parts, faces and edges the person has selected or picked in Kerf's window now",
    mimeType: "text/plain",
  },
];

function partsText(): string {
  const { model } = useDesign.getState();
  if (!model) return "No design is open in Kerf.";
  const rows = bomRows(model);
  if (!rows.length) return "The design has no parts yet.";
  const money = (n: number) => `$${n.toFixed(2)}`;
  const lines = rows.map((r) => {
    const price = r.price !== undefined ? ` · ${money(r.price)} each` : "";
    const link = r.link ?? r.links[0]?.url;
    const what = [r.description, r.material, r.standard].filter(Boolean).join(" · ");
    return `- ${r.qty} × ${r.item} (${r.kind})${what ? `: ${what}` : ""}${price}${r.onHand ? " · on hand" : ""}${link ? ` · ${link}` : ""}`;
  });
  const t = bomTotal(rows);
  const unpriced = t.unpriced ? `, ${t.unpriced} part${t.unpriced === 1 ? "" : "s"} without a price` : "";
  return `Parts list of “${model.name}”: ${rows.length} line${rows.length === 1 ? "" : "s"}\n${lines.join("\n")}\nTo buy: about ${money(t.total)}${unpriced}.`;
}

/** resources/read: the text of one of Kerf's resources, as it is now. */
export function readResource(params: unknown): { contents: { uri: string; mimeType: string; text: string }[] } {
  const uri = arg(params, "uri");
  const r = RESOURCES.find((x) => x.uri === uri);
  if (!r) throw new Error(`Kerf has no resource ${uri || "(no uri)"}. Its resources: ${RESOURCES.map((x) => x.uri).join(", ")}.`);
  const { source, model, report } = useDesign.getState();
  const text =
    r.name === "design"
      ? source || "No design is open in Kerf."
      : r.name === "checks"
        ? reportSummary(report)
        : r.name === "parts"
          ? partsText()
          : r.name === "brief"
            ? (model && briefSummary()) || "The open design has no brief yet."
            : r.name === "plan"
              ? planOutline(usePlan.getState()) || "There is no plan in Kerf's plan panel."
              : chosen().join("\n") || "Nothing is selected or picked in Kerf's window, and no drawing is open.";
  return { contents: [{ uri: r.uri, mimeType: r.mimeType, text }] };
}
