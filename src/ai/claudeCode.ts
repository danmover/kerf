// Kerf's design tools for the person's own Claude Code. The desktop app serves
// them as a local MCP server (desktop/mcp.ts) and passes each call here, where
// they run exactly as they do for Kerf's chat. Claude Code runs the
// conversation on the person's Claude plan, signed in through its own login;
// Kerf never sees those credentials.

import { z } from "zod";
import { TOOL_DEFS, briefSummary, modelSummary, numbered, reportSummary, runTool, type ToolResultContent } from "./tools";
import { systemPrompt } from "./prompt";
import { lessonsPrompt } from "./lessons";
import { DEFERRED, REFERENCE_TOOL, ReferenceInput, headingsIn, pieces, referenceText } from "./leanReference";
import { useSettings } from "../app/settings";
import { useChat } from "./chat";
import { beginAsks } from "./asks";
import { useDesign } from "../core/engine";
import { useProject } from "../app/project";
import { useView } from "../app/view";
import { picksSummary } from "../app/picks";
import { drawingContext } from "../drawing/engine";
import { appDeps, reviewMaterials } from "./review";
import { reviewerPrompt } from "./review/prompt";
import { desktop } from "../app/desktop";
import { toast } from "../app/ui";
import { forget, newShown, type Shown } from "./shown";

/**
 * Tools that need Kerf's own chat: questions and follow-up chips show there, and parallel agents call the API with
 * Kerf's key. review_design is Claude Code's own here (REVIEW_MCP): what the reviewer is shown, for it to review.
 */
const CHAT_ONLY = new Set(["ask_user", "suggest_next_steps", "build_subassemblies"]);

const GUIDE_TOOL = "kerf_instructions";
/** Tools that change the design, so the person sees a toast in Kerf's window when Claude Code makes one. */
const DESIGN_CHANGES = new Set(["edit_design", "write_design", "set_material", "place_fasteners", "group_parts", "set_option"]);

const PREAMBLE = (clientName: string) => `You are working in Kerf through ${clientName}. Your tool calls run in Kerf, and the person watches the design change in Kerf's window. The guide below is written for Kerf's own chat, so read it with these differences:
- There is no context note. Call get_design at the start of each task: it also says what the person has selected or picked in Kerf's window and the drawing they have open, which "this", "these" and "here" in their messages mean. A large design comes in parts: read them all, in one response. A tool's answer says when the person changed the design in Kerf since you last read it: call get_design again before your next edit.
- ask_user, suggest_next_steps and build_subassemblies are not available here. Ask questions and offer follow-ups in your reply, and build subassemblies one after another yourself.
- review_design gives what Kerf's reviewer is shown instead of a review: the renders from 7 angles, the measurements of every custom part, the checks, the asks and what changed, with the reviewer's instructions. Where the guide says to call review_design, have a subagent call it and review what it returns, so that the review is independent; with no subagents, review it yourself as a separate pass, as strictly as its instructions say. Then fix what it finds, and review again with each finding and what you did about it in earlier.
- update_plan shows your plan in Kerf's plan panel beside the design.
- The specialist sections of the language reference are left out, each with a note: read one with read_reference before you write or change what it covers, as its note says. A long one comes in parts: read them all.`;

/**
 * The most text one answer carries. Claude Code keeps a text result over 50,000 characters out of the conversation
 * (saved to a file for the model to page through), and warns over 10,000 tokens: about 35,000 characters of the
 * guide's densest parts (the parts catalog).
 */
export const PART_CHARS = 30_000;

const PartInput = z.object({ part: z.number().int().min(1).optional() });
const ReviewMcpInput = z.object({
  asked: z.string().max(4000).optional(),
  focus: z.string().max(500).optional(),
  parts: z.array(z.string().min(1).max(80)).max(40).optional(),
  earlier: z.string().max(8000).optional(),
});

/** review_design in Claude Code: what Kerf's reviewer is shown, for Claude Code to review (a subagent of its own at best). */
const REVIEW_MCP = {
  name: "review_design",
  description:
    "What Kerf's design reviewer is shown, for a review before you report back: the model rendered from 7 angles, every custom part measured on the exact geometry (sharp edges, bare hole rims, sharp internal corners, wall thickness, print support, dimensions typed into the geometry), the checks, the asks as Kerf measured them and what changed since the last review, with the reviewer's instructions. Kerf does not review it here: have a subagent call this and review what it returns, so that the review is independent (it reads the source with get_design). Then fix what it finds and review again, with each finding and what you did about it in earlier.",
  inputSchema: {
    type: "object",
    properties: {
      asked: { type: "string", description: "What the person asked for in this conversation, in their own words: the review judges the design against it (and the project's brief)." },
      focus: { type: "string", description: "Anything to look at especially." },
      parts: { type: "array", items: { type: "string" }, maxItems: 40, description: "Review only these parts and components (a subassembly), by their names in the source; the rest is context." },
      earlier: { type: "string", description: "On a later round: each finding of the last review and what you did about it (fixed: what changed; kept: why)." },
    },
    additionalProperties: false,
  },
};

/** The source when Claude Code's work under review began, by project: the first change since the last review (see `review`). */
const reviewFrom = new Map<string, string>();

/**
 * get_design in Claude Code: the design in parts it keeps whole. The robot dog's source alone is 172,000 characters,
 * which Claude Code would have saved to a file to page through. A part of code is about 3 characters a token: 24,000
 * keeps each under the 10,000 tokens Claude Code warns at.
 */
const DESIGN_MCP = {
  name: "get_design",
  description:
    "Read the current design: the evaluated parameters, parts and requirements, the latest check results, what the person has chosen in Kerf's window, and the full source with line numbers (the numbers are not part of the text). A large design comes in parts: the first is the summary and says how many there are; read them all, in one response, before you edit. Call it at the start of each task and whenever the person may have changed the design.",
  inputSchema: { type: "object", properties: { part: { type: "integer", minimum: 1, description: "Which part, from 1. Leave it out for the first, which says how many there are." } }, additionalProperties: false },
};
export const SOURCE_PART_CHARS = 24_000;
/** Where a numbered source is cut: before a line that starts a statement of its own (not indented, not a closing bracket), then at any line. */
const SOURCE_CUTS = [/\n(?= *\d+\| [^\s)\]}])/g, /\n/g];

function designPart(args: unknown): McpToolResult {
  const a = PartInput.safeParse(args ?? {});
  if (!a.success) return refuse("part is a whole number from 1.");
  const { source, model, report } = useDesign.getState();
  const head = [modelSummary(model), briefSummary(), reportSummary(report), inKerf()].filter(Boolean).join("\n\n");
  const body = numbered(source);
  const n = a.data.part ?? 1;
  if (head.length + body.length <= SOURCE_PART_CHARS) {
    if (n > 1) return refuse("The design comes in one part.");
    return { content: [{ type: "text", text: `<source>\n${body}\n</source>\n\n${head}` }] };
  }
  const src = pieces(body, SOURCE_PART_CHARS, 0, SOURCE_CUTS).map((p) => p.replace(/\n$/, ""));
  const total = src.length + 1;
  if (n > total) return refuse(`The design comes in ${total} parts.`);
  const lines = (p: string) => `lines ${/^ *(\d+)\|/.exec(p)?.[1]} to ${/(?:^|\n) *(\d+)\|[^\n]*$/.exec(p)?.[1]}`;
  if (n === 1) {
    const list = src.map((p, i) => `part ${i + 2}, ${lines(p)}`).join("; ");
    return { content: [{ type: "text", text: `The design is large, so it comes in ${total} parts: this summary, then its source (${list}). Read them all before you edit: call get_design for parts 2 to ${total} now, in one response.\n\n${head}` }] };
  }
  return { content: [{ type: "text", text: `The design's source, part ${n} of ${total}, ${lines(src[n - 2])}:\n<source>\n${src[n - 2]}\n</source>` }] };
}

/** The source as Claude Code last read or wrote it, by project: a change since was the person's (or Kerf's chat's). */
const seenSource = new Map<string, string>();

/**
 * What Claude Code was last shown of the design summary and the checks, by project: an edit's answer gives what
 * changed since. Its subagents call the same tools, so the answers are numbered for it to tell when it missed some;
 * reading the design or the guide (as a new conversation does first) starts again from a full answer.
 */
const shownTo = new Map<string, Shown>();
const shownFor = (project: string) => shownTo.get(project) ?? shownTo.set(project, newShown(true)).get(project)!;

/** What the person has chosen in Kerf's window, with get_design: the chat has it in its context note at every turn. */
function inKerf(): string {
  const { model } = useDesign.getState();
  const { selected } = useView.getState();
  const lines = [selected.length ? `Selected: ${selected.slice(0, 20).join(", ")}${selected.length > 20 ? ` and ${selected.length - 20} more` : ""}.` : "", picksSummary(model), drawingContext()].filter(Boolean);
  return lines.length ? `<in_kerf note="what the person has chosen in Kerf's window now: “this”, “these” and “here” in their messages mean these">\n${lines.join("\n")}\n</in_kerf>` : "";
}

async function review(args: unknown, signal: AbortSignal): Promise<McpToolResult> {
  const a = ReviewMcpInput.safeParse(args ?? {});
  if (!a.success) return refuse("asked, focus and earlier are text; parts is a list of names.");
  const project = useProject.getState().current?.id ?? "";
  const brief = [briefSummary(), a.data.asked ? `What the user asked for in this conversation:\n${a.data.asked}` : ""].filter(Boolean).join("\n\n");
  const blocks = await reviewMaterials(
    { brief: { text: brief, from: briefSummary() ? "project" : "conversation" }, scope: a.data.parts, focus: a.data.focus, since: reviewFrom.get(project), earlier: a.data.earlier, signal },
    appDeps(() => null),
  );
  // the next round sees what changed from here
  reviewFrom.set(project, useDesign.getState().source);
  const round = a.data.earlier ? "a later review round" : "the first review round";
  return {
    content: [
      { type: "text", text: `${reviewerPrompt({ claudeCode: true })}\n\nThis is ${round}. What you are shown follows.` },
      ...toMcp(blocks as ToolResultContent),
      { type: "text", text: "Review the design against the brief, and report as the instructions say." },
    ],
  };
}
const SectionInput = ReferenceInput.extend({ part: z.number().int().min(1).optional() });
const PART = { type: "integer", minimum: 1, description: "Which part, from 1. Leave it out for the first, which says how many there are." };

/** Kerf's guide for Claude Code in parts: the slimmer prompt, whose specialist sections come with read_reference. */
function guideText(clientName: string): string {
  // the lessons the user taught Kerf's chat hold here too
  const s = useSettings.getState();
  return `${PREAMBLE(clientName)}${lessonsPrompt(s.useLessons ? s.lessons : [])}\n\n${systemPrompt({ lean: true })}`;
}

/** `text` in parts that Claude Code keeps whole, each with where it starts. */
function partsOf(text: string): { text: string; at: number }[] {
  let at = 0;
  return pieces(text, PART_CHARS).map((p) => {
    const part = { text: p, at };
    at += p.length;
    return part;
  });
}

function guidePart(args: unknown, clientName: string): McpToolResult {
  const a = PartInput.safeParse(args ?? {});
  if (!a.success) return refuse("part is a whole number from 1.");
  const text = guideText(clientName);
  const parts = partsOf(text);
  const n = a.data.part ?? 1;
  if (n > parts.length) return refuse(`Kerf's guide has ${parts.length} parts.`);
  const p = parts[n - 1];
  const holds = (q: { text: string; at: number }) => headingsIn(text, q.text, q.at).join(", ") || "how to work here";
  const head =
    n === 1 && parts.length > 1
      ? `Kerf's guide comes in ${parts.length} parts. Read them all before you change a design: call kerf_instructions for parts 2 to ${parts.length} now, in one response. ${parts.map((q, i) => `Part ${i + 1}: ${holds(q)}.`).join(" ")}`
      : `Kerf's guide, part ${n} of ${parts.length}: ${holds(p)}.`;
  return { content: [{ type: "text", text: `${head}\n\n${p.text}` }] };
}

function referencePart(args: unknown): McpToolResult {
  const a = SectionInput.safeParse(args ?? {});
  if (!a.success) return refuse(`section is one of ${DEFERRED.map((d) => d.id).join(", ")}; part is a whole number from 1.`);
  const { section, part: n = 1 } = a.data;
  const parts = partsOf(referenceText(section));
  if (n > parts.length) return refuse(`The ${section} section has ${parts.length} part${parts.length === 1 ? "" : "s"}.`);
  const head =
    parts.length === 1
      ? `The reference's ${section} section.`
      : n === 1
        ? `The reference's ${section} section comes in ${parts.length} parts: call read_reference with section "${section}" for parts 2 to ${parts.length} now, in one response. Part 1:`
        : `The reference's ${section} section, part ${n} of ${parts.length}.`;
  return { content: [{ type: "text", text: `${head}\n\n${parts[n - 1].text}` }] };
}

type McpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

export function mcpTools() {
  const own = new Map<string, { name: string; description: string; inputSchema: object }>([REVIEW_MCP, DESIGN_MCP].map((t) => [t.name, t]));
  const tools = TOOL_DEFS.filter((t) => "input_schema" in t && !CHAT_ONLY.has(t.name)).map((t) => own.get(t.name) ?? { name: t.name, description: t.description, inputSchema: t.input_schema });
  return [
    {
      name: GUIDE_TOOL,
      description: "Kerf's design guide and the core of the reference for its design language, in parts. Read every part before working on a design, and follow it.",
      inputSchema: { type: "object", properties: { part: PART }, additionalProperties: false },
    },
    {
      name: REFERENCE_TOOL.name,
      description: `${REFERENCE_TOOL.description} A long section comes in parts.`,
      inputSchema: { ...REFERENCE_TOOL.input_schema, properties: { ...REFERENCE_TOOL.input_schema.properties, part: PART } },
    },
    ...tools,
  ];
}

export function toMcp(c: ToolResultContent): McpContent[] {
  if (typeof c === "string") return [{ type: "text", text: c || "Done." }];
  return c.map((b, i): McpContent => {
    if (b.type === "text") return { type: "text", text: b.text };
    if (b.type === "image") return { type: "image", data: b.source.data, mimeType: b.source.media_type };
    return { type: "resource", resource: { uri: `kerf://document/${i + 1}.pdf`, mimeType: b.source.media_type, blob: b.source.data } };
  });
}

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

const refuse = (text: string): McpToolResult => ({ isError: true, content: [{ type: "text", text }] });

// one call at a time, as in Kerf's chat: each edit starts from the last one's result
let queue: Promise<unknown> = Promise.resolve();

export async function callTool(params: { name?: unknown; arguments?: unknown }, signal: AbortSignal, clientName = "Claude Code"): Promise<McpToolResult> {
  const name = String(params.name ?? "");
  if (name === GUIDE_TOOL) {
    for (const s of shownTo.values()) forget(s);
    return guidePart(params.arguments, clientName);
  }
  if (name === REFERENCE_TOOL.name) return referencePart(params.arguments);
  if (!mcpTools().some((t) => t.name === name)) return refuse(`Kerf has no tool called ${name}.`);
  const run = async (): Promise<McpToolResult> => {
    if (signal.aborted) return refuse("Cancelled.");
    if (!useProject.getState().current) return refuse("No project is open in Kerf. Ask the person to open or create one in Kerf's window, then call get_design.");
    if (useChat.getState().busy) return refuse("Kerf's own chat is working on this design right now. Ask the person to wait for it or stop it, so the two don't edit at once.");
    // Kerf never sees Claude Code's messages, so its asks are measured against the design as it is when it notes them
    if (name === "record_asks") beginAsks(useDesign.getState().model, false);
    const project = useProject.getState().current!.id;
    if (name === REVIEW_MCP.name) {
      try {
        return await review(params.arguments, signal);
      } catch (e) {
        return refuse(e instanceof Error ? e.message : String(e));
      }
    }
    if (name === DESIGN_MCP.name) {
      const r = designPart(params.arguments);
      if (!r.isError) seenSource.set(project, useDesign.getState().source);
      forget(shownFor(project));
      return r;
    }
    // the work a review looks at starts with its first change
    const before = useDesign.getState().source;
    if (DESIGN_CHANGES.has(name) && !reviewFrom.has(project)) reviewFrom.set(project, before);
    const seen = seenSource.get(project);
    const out = await runTool(name, params.arguments ?? {}, { signal, check: true, shown: shownFor(project) });
    if (!out.isError && DESIGN_CHANGES.has(name)) toast({ kind: "info", title: `${clientName} changed the design`, detail: out.card.title });
    const content = toMcp(out.content);
    if (seen !== undefined && seen !== before) content.push({ type: "text", text: "The person changed the design in Kerf's window since you last read it: call get_design before your next edit." });
    // (what this call changed it to, when Claude Code knew the design as it was; until get_design, once the person changed it)
    if (!out.isError && (seen === before || (seen === undefined && DESIGN_CHANGES.has(name)))) seenSource.set(project, useDesign.getState().source);
    return { content, ...(out.isError ? { isError: true } : {}) };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

let serving = false;

/** In the desktop app, answer Claude Code's calls whenever Settings → AI has them switched on. */
export function serveClaudeCode() {
  const cc = desktop()?.claudeCode;
  if (!cc || serving) return;
  serving = true;
  const running = new Map<number, AbortController>();
  void cc.serve({
    run: async (id, method, params) => {
      const ac = new AbortController();
      running.set(id, ac);
      try {
        return method === "tools/list" ? { tools: mcpTools() } : await callTool((params ?? {}) as { name?: unknown; arguments?: unknown }, ac.signal);
      } finally {
        running.delete(id);
      }
    },
    cancel: (id) => running.get(id)?.abort(),
  });
}
