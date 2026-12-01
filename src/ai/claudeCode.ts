// Kerf's design tools for the person's own Claude Code. The desktop app serves
// them as a local MCP server (desktop/mcp.ts) and passes each call here, where
// they run exactly as they do for Kerf's chat. Claude Code runs the
// conversation on the person's Claude plan, signed in through its own login;
// Kerf never sees those credentials.

import { z } from "zod";
import { TOOL_DEFS, briefSummary, modelSummary, numbered, reportSummary, runTool, type ToolOutcome, type ToolResultContent } from "./tools";
import { systemPrompt } from "./prompt";
import { lessonsPrompt } from "./lessons";
import { DEFERRED, REFERENCE_TOOL, ReferenceInput, headingsIn, leanReference, pieces, referenceText } from "./leanReference";
import { useSettings } from "../app/settings";
import { useChat } from "./chat";
import { beginAsks } from "./asks";
import { useDesign } from "../core/engine";
import { endPreview, useProject } from "../app/project";
import { appDeps, reviewMaterials } from "./review";
import { reviewerPrompt } from "./review/prompt";
import { desktop } from "../app/desktop";
import { toast } from "../app/ui";
import { forget, newShown, type Shown } from "./shown";
import { BUILD_TOOL, parseBuild } from "../agents/tool";
import { SUBAGENT_TOOLS } from "../agents/subagent";
import { claimSection, finishOutsideBuild, finishSection, isBuilding, outsideSection, startOutsideBuild } from "../agents/orchestrator";
import { callEnds, callStarts } from "./outside";
import { PROMPTS, RESOURCES, getPrompt, inKerf, readResource } from "./mcpExtras";

/**
 * Tools that need Kerf's own chat: questions and follow-up chips show there. review_design and build_subassemblies
 * are Claude Code's own here (REVIEW_MCP, BUILD_TOOLS): the reviewer's materials for it to review, and sections for
 * its own subagents to write.
 */
const CHAT_ONLY = new Set(["ask_user", "suggest_next_steps"]);

const GUIDE_TOOL = "kerf_instructions";
/** Tools that change the design, so the person sees a toast in Kerf's window when Claude Code makes one. */
const DESIGN_CHANGES = new Set(["edit_design", "write_design", "set_material", "place_fasteners", "group_parts", "set_option"]);

const PREAMBLE = (clientName: string) => `You are working in Kerf through ${clientName}. Your tool calls run in Kerf, and the person watches the design change in Kerf's window. The guide below is written for Kerf's own chat, so read it with these differences:
- There is no context note. Call get_design at the start of each task: it also says what the person has selected or picked in Kerf's window and the drawing they have open, which "this", "these" and "here" in their messages mean. A large design comes in parts: read them all, in one response. A tool's answer says when the person changed the design in Kerf since you last read it: call get_design again before your next edit.
- ask_user and suggest_next_steps are not available here: ask questions and offer follow-ups in your reply.
- build_subassemblies sets up the sections and returns at once: your own subagents build them, one per subassembly, all started in one response, each calling start_subassembly with its id first (with no subagents, build each yourself the same way, one after another). When all have finished, finish_subassemblies merges and checks the design.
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
const GuideInput = PartInput.extend({ subassembly: z.boolean().optional() });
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

const ID = { type: "string", description: "Your subassembly's id, as the lead engineer gave it." };
const agentTool = (name: string) => SUBAGENT_TOOLS.find((t) => t.name === name)!.input_schema;
const withId = (schema: { properties: object; required?: readonly string[] }) => ({
  type: "object",
  properties: { id: ID, ...schema.properties },
  required: ["id", ...(schema.required ?? [])],
  additionalProperties: false,
});

/**
 * build_subassemblies in Claude Code: its own subagents write the sections, through these tools, on the person's
 * Claude plan (agents/orchestrator.ts keeps the run: sections, live preview, plan branches, merge and checks).
 */
const BUILD_TOOLS = [
  {
    name: "build_subassemblies",
    description:
      "Have your own subagents build several subassemblies at the same time, each in its own marked section of the design file. Write the layout first with write_design or edit_design (params, skeleton lets, an interface for every connection) and check it. This sets the sections up, shows them in Kerf's plan, and returns at once saying which can start: start one subagent per subassembly, all in one response, each told only its id and to call start_subassembly with it first. Start one that waits for another once that one's subagent has finished. When every subagent has finished, call finish_subassemblies for the merged design and its checks. Listing an id that already has a section revises it; sections you do not list stay as they are. For a small change or a single part, edit yourself.",
    inputSchema: BUILD_TOOL.input_schema,
  },
  {
    name: "finish_subassemblies",
    description:
      "Once every subagent of a build has finished: merge the sections they wrote into the design as one change (keeping edits the person made meanwhile), check it, and return each subagent's report, their change requests and the integrated design's checks. A subassembly not finished by then stays as far as it got.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "start_subassembly",
    description: "For a subagent the lead engineer started to build one subassembly: call it first, with that id. It claims the subassembly and returns how to work, the brief, the layout and the sections it builds on.",
    inputSchema: withId({ properties: {} }),
  },
  {
    name: "write_section",
    description: "Replace your subassembly's whole section with new Kerf source (statements only, no section markers). Kerf builds it with the layout and the sections it builds on in a geometry worker of its own, and the answer comes back with the checks. Use for the first draft or a rewrite.",
    inputSchema: withId(agentTool("write_section")),
  },
  {
    name: "edit_section",
    description: "Exact text replacements inside your section, in order; each old_text must appear exactly once in it. The answer comes back with the checks, as write_section's does.",
    inputSchema: withId(agentTool("edit_section")),
  },
  {
    name: "check_section",
    description: "Build your section again with the layout and the sections it builds on, and run every check: build errors, requirements, interference, tool access, gear meshing and motion. Your writes and edits already return these: call it only to check again.",
    inputSchema: withId(agentTool("check_section")),
  },
  {
    name: "look_subassembly",
    description: "Render the assembled design as it stands, with your parts highlighted and the others ghosted, and return the image. Other subassemblies may still be in progress.",
    inputSchema: withId(agentTool("look")),
  },
  {
    name: "read_subassembly",
    description: "Read another subassembly's current section (it may still be in progress).",
    inputSchema: withId({ properties: { other: { type: "string", description: "The id of the subassembly to read." } }, required: ["other"] }),
  },
  {
    name: "request_change",
    description: SUBAGENT_TOOLS.find((t) => t.name === "request_change")!.description,
    inputSchema: withId(agentTool("request_change")),
  },
  {
    name: "update_subassembly_plan",
    description:
      "Show the person your subassembly's to-do list as a branch of Kerf's plan, and keep it current: every step at the start (the parts and features you will build, then checking), in the same response as your first write_section, then again as steps start and finish. Send the whole list each time, keep one step doing, and name the parts each step works on. The person's changes to it reach you as a <plan-changes> note in a tool's answer.",
    inputSchema: withId(agentTool("update_plan")),
  },
  {
    name: "finish_subassembly",
    description:
      "Report your subassembly finished, once it is complete and checked, or failed: true when it cannot be: the lead engineer reads the report, and the subassemblies that build on yours can start. Under 120 words: what you built with the key numbers, your last check's result, the assumptions you made and anything unresolved.",
    inputSchema: withId({
      properties: { report: { type: "string", description: "Your report for the lead engineer." }, failed: { type: "boolean", description: "True when the subassembly could not be built." } },
      required: ["report"],
    }),
  },
];
/** The tools a subagent calls on its own section: these run side by side, not one after another. */
const SECTION_CALLS = new Set([
  "start_subassembly",
  "write_section",
  "edit_section",
  "check_section",
  "look_subassembly",
  "read_subassembly",
  "request_change",
  "update_subassembly_plan",
  "finish_subassembly",
]);
const IdInput = z.object({ id: z.string().min(1).max(60) }).passthrough();

/** A subagent's call on its section (see BUILD_TOOLS), under the name Kerf's own agents use. */
async function sectionTool(name: string, args: unknown): Promise<McpToolResult> {
  const a = IdInput.safeParse(args ?? {});
  if (!a.success) return refuse("id is your subassembly's id, as the lead engineer gave it.");
  const { id, ...rest } = a.data;
  const answer = (r: { content: unknown; isError?: boolean }): McpToolResult => ({ content: toMcp((r.content ?? "") as ToolResultContent), ...(r.isError ? { isError: true } : {}) });
  if (name === "start_subassembly") return answer(claimSection(id));
  if (name === "finish_subassembly") {
    const f = z.object({ report: z.string().max(4000), failed: z.boolean().optional() }).safeParse(rest);
    if (!f.success) return refuse("report is your report for the lead engineer; failed is true or false.");
    return answer(finishSection(id, f.data.report, !!f.data.failed));
  }
  if (name === "read_subassembly") return answer(await outsideSection(id, "read_subassembly", { id: (rest as { other?: unknown }).other }));
  const own: Record<string, string> = { look_subassembly: "look", update_subassembly_plan: "update_plan" };
  return answer(await outsideSection(id, own[name] ?? name, rest));
}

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

/** Kerf's design language for a subassembly's subagent, with the lessons the person taught Kerf. */
function subagentReference(): string {
  const s = useSettings.getState();
  return `${lessonsPrompt(s.useLessons ? s.lessons : [])}\n\n${leanReference()}`.trim();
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
  const a = GuideInput.safeParse(args ?? {});
  if (!a.success) return refuse("part is a whole number from 1; subassembly is true or false.");
  // a subassembly's subagent has how to work from start_subassembly, and needs only the language
  const text = a.data.subassembly ? subagentReference() : guideText(clientName);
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
  const own = new Map<string, { name: string; description: string; inputSchema: object }>([REVIEW_MCP, DESIGN_MCP, BUILD_TOOLS[0]].map((t) => [t.name, t]));
  const tools = TOOL_DEFS.filter((t) => "input_schema" in t && !CHAT_ONLY.has(t.name)).map((t) => own.get(t.name) ?? { name: t.name, description: t.description, inputSchema: t.input_schema });
  return [
    {
      name: GUIDE_TOOL,
      description: "Kerf's design guide and the core of the reference for its design language, in parts. Read every part before working on a design, and follow it.",
      inputSchema: {
        type: "object",
        properties: { part: PART, subassembly: { type: "boolean", description: "True for a subassembly's subagent: the design language only, without the guide's part on working with the person." } },
        additionalProperties: false,
      },
    },
    {
      name: REFERENCE_TOOL.name,
      description: `${REFERENCE_TOOL.description} A long section comes in parts.`,
      inputSchema: { ...REFERENCE_TOOL.input_schema, properties: { ...REFERENCE_TOOL.input_schema.properties, part: PART } },
    },
    ...tools,
    ...BUILD_TOOLS.slice(1),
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

/** Calls that change the design: a step of the film, and part of the change shown to keep or discard. */
const CHANGES = new Set([...DESIGN_CHANGES, "build_subassemblies", "finish_subassemblies"]);
/** Calls not shown as steps in Kerf's chat: reading the guide, the reference or the rest of a large design. */
const unlisted = (name: string, args: unknown) =>
  name === GUIDE_TOOL || name === REFERENCE_TOOL.name || SECTION_CALLS.has(name) || (name === DESIGN_MCP.name && Number((args as { part?: unknown } | undefined)?.part ?? 1) > 1);
const TITLES: Record<string, string> = { [GUIDE_TOOL]: "Reading Kerf's guide", finish_subassemblies: "Merging the subassemblies" };

/** What goes back to Claude Code, and the card its step shows in Kerf's chat. */
type Answer = { result: McpToolResult; card?: ToolOutcome["card"] };

/**
 * One of Claude Code's calls. The person watches its work in Kerf as it goes, and can pause or stop it; the lead's
 * calls carry what the person wrote to it in Kerf since its last (ai/outside.ts).
 */
export async function callTool(params: { name?: unknown; arguments?: unknown }, signal: AbortSignal, clientName = "Claude Code"): Promise<McpToolResult> {
  const name = String(params.name ?? "");
  const args = params.arguments;
  const known = name === GUIDE_TOOL || name === REFERENCE_TOOL.name || mcpTools().some((t) => t.name === name);
  if (!known || signal.aborted || !useProject.getState().current || useChat.getState().busy) return (await answer(name, args, signal, clientName)).result;
  const section = SECTION_CALLS.has(name);
  const call = await callStarts(clientName, name, { item: !unlisted(name, args), change: CHANGES.has(name), title: section ? "Subagents building the subassemblies" : TITLES[name] });
  if ("refuse" in call) return refuse(call.refuse);
  let a: Answer;
  try {
    a = await answer(name, args, signal, clientName, call.toolUseId);
  } catch (e) {
    callEnds(call, { isError: true }, { steer: false, change: false });
    throw e;
  }
  // a subagent (a subassembly's, or the one reviewing) has its own notes: the lead reads the person's, and during a
  // build only when it starts or finishes it
  const sub = name === GUIDE_TOOL && !!(args as { subassembly?: unknown } | undefined)?.subassembly;
  const lead = !section && !sub && name !== REVIEW_MCP.name && (!isBuilding() || name === "build_subassemblies" || name === "finish_subassemblies");
  const told = callEnds(call, { isError: a.result.isError, card: a.card }, { steer: lead, change: CHANGES.has(name) });
  return told ? { ...a.result, content: [...a.result.content, { type: "text", text: told }] } : a.result;
}

async function answer(name: string, args: unknown, signal: AbortSignal, clientName: string, toolUseId?: string): Promise<Answer> {
  if (name === GUIDE_TOOL) {
    // a new conversation reads the guide first (a subassembly's subagent reads only the language, and no design)
    if (!(args as { subassembly?: unknown } | undefined)?.subassembly) for (const s of shownTo.values()) forget(s);
    return { result: guidePart(args, clientName) };
  }
  if (name === REFERENCE_TOOL.name) return { result: referencePart(args) };
  if (!mcpTools().some((t) => t.name === name)) return { result: refuse(`Kerf has no tool called ${name}.`) };
  if (SECTION_CALLS.has(name)) {
    if (signal.aborted) return { result: refuse("Cancelled.") };
    if (!useProject.getState().current) return { result: refuse("No project is open in Kerf.") };
    if (useChat.getState().busy) return { result: refuse("Kerf's own chat is working on this design right now. Ask the person to wait for it or stop it, so the two don't edit at once.") };
    return { result: await sectionTool(name, args) };
  }
  const run = async (): Promise<Answer> => {
    if (signal.aborted) return { result: refuse("Cancelled.") };
    if (!useProject.getState().current) return { result: refuse("No project is open in Kerf. Ask the person to open or create one in Kerf's window, then call get_design.") };
    if (useChat.getState().busy) return { result: refuse("Kerf's own chat is working on this design right now. Ask the person to wait for it or stop it, so the two don't edit at once.") };
    // Claude Code reads and edits the real design, never one the person is previewing
    endPreview();
    // Kerf never sees Claude Code's messages, so its asks are measured against the design as it is when it notes them
    if (name === "record_asks") beginAsks(useDesign.getState().model, false);
    const project = useProject.getState().current!.id;
    if (name === REVIEW_MCP.name) {
      try {
        return { result: await review(args, signal), card: { title: "Gathered what the reviewer is shown", detail: "renders, measurements, checks and asks" } };
      } catch (e) {
        return { result: refuse(e instanceof Error ? e.message : String(e)) };
      }
    }
    if (name === "build_subassemblies" || name === "finish_subassemblies") {
      if (name === "build_subassemblies" && !reviewFrom.has(project)) reviewFrom.set(project, useDesign.getState().source);
      const p = name === "build_subassemblies" ? parseBuild(args ?? {}) : null;
      const out = p && "error" in p ? p.error : p ? startOutsideBuild(p.input, clientName, toolUseId) : await finishOutsideBuild();
      if (!out.isError) toast({ kind: "info", title: `${clientName} ${p ? "started a parallel build" : "merged its subagents' work"}`, detail: out.card.title });
      // the lead reads the merged design before it edits: no note that the person changed it
      if (!p && !out.isError) seenSource.set(project, useDesign.getState().source);
      const more = !p && !out.isError ? "\nRead the merged design with get_design before you edit it." : "";
      return { result: { content: [...toMcp(out.content), ...(more ? [{ type: "text" as const, text: more.trim() }] : [])], ...(out.isError ? { isError: true } : {}) }, card: out.card };
    }
    if (name === DESIGN_MCP.name) {
      const r = designPart(args);
      if (!r.isError) seenSource.set(project, useDesign.getState().source);
      forget(shownFor(project));
      return { result: r, card: r.isError ? undefined : { title: "Read the design" } };
    }
    // the work a review looks at starts with its first change
    const before = useDesign.getState().source;
    if (DESIGN_CHANGES.has(name) && !reviewFrom.has(project)) reviewFrom.set(project, before);
    const seen = seenSource.get(project);
    const out = await runTool(name, args ?? {}, { signal, check: true, shown: shownFor(project), toolUseId });
    if (!out.isError && DESIGN_CHANGES.has(name)) toast({ kind: "info", title: `${clientName} changed the design`, detail: out.card.title });
    const content = toMcp(out.content);
    // (while subagents build, it is their sections that change it)
    if (seen !== undefined && seen !== before && !isBuilding())
      content.push({ type: "text", text: "The person changed the design in Kerf's window since you last read it: call get_design before your next edit." });
    // (what this call changed it to, when Claude Code knew the design as it was; until get_design, once the person changed it)
    if (!out.isError && (seen === before || (seen === undefined && DESIGN_CHANGES.has(name)))) seenSource.set(project, useDesign.getState().source);
    return { result: { content, ...(out.isError ? { isError: true } : {}) }, card: out.card };
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

let serving = false;

/** What the person knows the program as, from the name it gave Kerf: "claude-code 2.1.40" is Claude Code. */
export function clientTitle(client: string | undefined): string {
  const c = (client ?? "").trim();
  const name = c.split(/\s+/)[0];
  if (!name || c.startsWith("A program") || /^claude[-_ ]?code$/i.test(name)) return "Claude Code";
  if (/^claude([-_ ]?(ai|desktop))?$/i.test(name)) return "Claude Desktop";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The MCP requests the page answers: the tools, and the slash commands and @-mentions (mcpExtras.ts). Those two
 * only read what is open in Kerf, so they answer at once, without waiting for a call under way.
 */
export async function answerMcp(method: string, params: unknown, signal: AbortSignal, client?: string): Promise<unknown> {
  if (method === "tools/list") return { tools: mcpTools() };
  if (method === "prompts/list") return { prompts: PROMPTS };
  if (method === "prompts/get") return getPrompt(params);
  if (method === "resources/list") return { resources: RESOURCES };
  if (method === "resources/templates/list") return { resourceTemplates: [] };
  if (method === "resources/read") return readResource(params);
  if (method !== "tools/call") throw new Error(`Kerf has no method ${method}`);
  return callTool((params ?? {}) as { name?: unknown; arguments?: unknown }, signal, clientTitle(client));
}

/** In the desktop app, answer Claude Code's calls whenever Settings → AI has them switched on. */
export function serveClaudeCode() {
  const cc = desktop()?.claudeCode;
  if (!cc || serving) return;
  serving = true;
  const running = new Map<number, AbortController>();
  void cc.serve({
    run: async (id, method, params, client) => {
      const ac = new AbortController();
      running.set(id, ac);
      try {
        return await answerMcp(method, params, ac.signal, client);
      } finally {
        running.delete(id);
      }
    },
    cancel: (id) => running.get(id)?.abort(),
  });
}
