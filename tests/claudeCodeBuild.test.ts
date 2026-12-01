// Claude Code builds subassemblies side by side, as Kerf's chat does, with its own subagents: build_subassemblies
// sets the sections up and returns at once, each subagent claims its section and writes it through Kerf's tools, and
// finish_subassemblies merges and checks the design. The geometry workers are stood in for; nothing here touches the
// network or spends on an API key.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluate } from "../src/lang/evaluator";

vi.mock("../src/agents/isolated", () => ({
  checkIsolated: async (src: string) => ({ model: evaluate(src), report: { items: [], counts: { pass: 3, fail: 0, warn: 0, pending: 0, info: 0 }, ms: 1 }, worker: 1, built: 1, ms: 5 }),
  measureIsolated: async () => ({}),
  pool: { size: 1, closeSoon: () => undefined },
  defaultWorkers: () => 1,
}));

import { callTool, mcpTools, type McpToolResult } from "../src/ai/claudeCode";
import { getAgentRun } from "../src/agents/progress";
import { isBuilding, stopAgent } from "../src/agents/orchestrator";
import { endOutsideNow } from "../src/ai/outside";
import { useDesign } from "../src/core/engine";
import { useProject } from "../src/app/project";
import { useChat } from "../src/ai/chat";
import type { CheckReport } from "../src/core/checks";

const signal = new AbortController().signal;
const textOf = (r: McpToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
const call = (name: string, args: object = {}) => callTool({ name, arguments: args }, signal);
const LAYOUT = 'design "Two-part arm"\nparam w = 40\n';
const PLAN = {
  title: "Arm, first build",
  goal: "A small arm on a base plate.",
  subassemblies: [
    { id: "base", name: "Base", brief: "A plate w wide and 5 mm thick." },
    { id: "arm", name: "Arm", brief: "An arm standing on the base plate.", after: ["base"] },
  ],
};

describe("a parallel build Claude Code leads", () => {
  let stop: () => void;
  beforeEach(() => {
    useProject.setState({ current: { id: "build-p" } as never });
    useChat.setState({ busy: false });
    useDesign.setState({ source: LAYOUT, model: evaluate(LAYOUT), report: null });
    // stands in for the kernel: every new revision gets its checks straight away
    const report = { items: [], counts: { pass: 5, fail: 0, warn: 0, pending: 0, info: 0 }, ms: 1 } as unknown as CheckReport;
    stop = useDesign.subscribe((s) => {
      if (s.rev > s.reportRev) useDesign.setState({ report, reportRev: s.rev, stage: "done" });
    });
  });
  afterEach(async () => {
    // a test that failed part way leaves no build behind for the next
    if (isBuilding()) await call("finish_subassemblies");
    endOutsideNow();
    stop();
    useProject.setState({ current: null });
  });

  it("offers the lead's tools and its subagents' tools", () => {
    const names = mcpTools().map((t) => t.name);
    const lead = ["build_subassemblies", "finish_subassemblies"];
    const subagent = ["start_subassembly", "write_section", "edit_section", "check_section", "look_subassembly", "read_subassembly", "request_change", "update_subassembly_plan", "finish_subassembly"];
    for (const n of [...lead, ...subagent]) expect(names).toContain(n);
    const write = mcpTools().find((t) => t.name === "write_section")!.inputSchema as { required: string[] };
    expect(write.required).toEqual(["id", "summary", "source"]);
  });

  it("sets the sections up, lets each subagent build its own in turn, and merges them", async () => {
    const started = textOf(await call("build_subassemblies", PLAN));
    expect(started).toContain("Start one subagent for each of these now, all in one response: base.");
    expect(started).toContain("Waiting: arm (after base)");
    expect(isBuilding()).toBe(true);
    expect(getAgentRun()?.outside).toBe("Claude Code");

    // the arm waits for the base
    const early = await call("start_subassembly", { id: "arm" });
    expect(early.isError).toBe(true);
    expect(textOf(early)).toContain("builds on Base, not finished yet");

    const kickoff = textOf(await call("start_subassembly", { id: "base" }));
    expect(kickoff).toContain('write_section (id "base")');
    expect(kickoff).toContain('<your_subassembly id="base" name="Base">');
    expect(kickoff).toContain("kerf_instructions with subassembly: true");
    expect(getAgentRun()?.branches.find((b) => b.id === "base")?.status).toBe("running");

    // two calls at once both run: a subagent's calls do not wait for the others'
    const [wrote, plan] = await Promise.all([
      call("write_section", { id: "base", summary: "Base plate", source: 'part base_plate { body box(w, 20, 5) group: "Base" }\n' }),
      call("update_subassembly_plan", { id: "base", steps: [{ id: "s1", title: "Base plate", status: "doing", parts: ["base_plate"] }] }),
    ]);
    expect(textOf(wrote)).toContain("Saved your section");
    expect(textOf(wrote)).toContain("Built and checked:");
    expect(textOf(plan)).toContain("Steps shown to the user: 0 done, 1 doing");
    // Kerf shows the section as it is written (the preview gathers writes for a moment)
    await vi.waitFor(() => expect(useDesign.getState().source).toContain("base_plate"), { timeout: 3000 });

    const done = textOf(await call("finish_subassembly", { id: "base", report: "Base plate, 40 × 20 × 5 mm, 3 checks pass." }));
    expect(done).toContain("tell it that these can start now: arm");

    const armKickoff = textOf(await call("start_subassembly", { id: "arm" }));
    expect(armKickoff).toContain('<dependency id="base" name="Base"');
    expect(armKickoff).toContain("base_plate");
    expect(textOf(await call("read_subassembly", { id: "arm", other: "base" }))).toContain("box(w, 20, 5)");
    await call("write_section", { id: "arm", summary: "Arm", source: 'part arm_post { body box(5, 5, 60) at: (0, 0, 5) group: "Arm" }\n' });
    await call("finish_subassembly", { id: "arm", report: "Arm post 60 mm tall." });

    const merged = textOf(await call("finish_subassemblies"));
    expect(merged).toContain("Parallel build finished: 2 of 2 subassemblies done");
    expect(merged).toContain("Built by Claude Code's subagents.");
    expect(merged).toContain("Base plate, 40 × 20 × 5 mm");
    expect(merged).toContain("Read the merged design with get_design before you edit it.");
    expect(isBuilding()).toBe(false);
    const src = useDesign.getState().source;
    expect(src).toContain("base_plate");
    expect(src).toContain("arm_post");
    expect(evaluate(src).diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });

  it("tells a subagent the person stopped it, and leaves what no subagent finished as far as it got", async () => {
    await call("build_subassemblies", { ...PLAN, subassemblies: [PLAN.subassemblies[0], { id: "lid", name: "Lid", brief: "A lid." }] });
    await call("start_subassembly", { id: "base" });
    await call("write_section", { id: "base", summary: "Base plate", source: 'part base_plate { body box(w, 20, 5) group: "Base" }\n' });
    stopAgent("base");
    expect(getAgentRun()?.branches.find((b) => b.id === "base")?.status).toBe("stopped");
    const after = await call("edit_section", { id: "base", summary: "Thicker", edits: [{ old_text: "5)", new_text: "6)" }] });
    expect(after.isError).toBe(true);
    expect(textOf(after)).toContain("The user stopped this subassembly");

    const merged = textOf(await call("finish_subassemblies"));
    expect(merged).toContain("0 of 2 subassemblies done");
    expect(getAgentRun()?.branches.find((b) => b.id === "lid")?.status).toBe("skipped");
    // the base got as far as its plate
    expect(useDesign.getState().source).toContain("base_plate");
    expect(isBuilding()).toBe(false);
    // asked again after the build ended, the lead gets its result
    expect(textOf(await call("finish_subassemblies"))).toContain("0 of 2 subassemblies done");
  });
});
