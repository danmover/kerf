// The values a person or a design may change that Kerf builds and checks by (core/options.ts): hole sizes per screw,
// thread play and print gaps, screw preferences, process tolerances and check margins. Built in, they are what Kerf
// used before; a design's options block wins over the person's own, which win over the built-in ones.

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { parse } from "../src/lang/parser";
import { cleanOptionValues, holeSizes, optNum, optionDefs, optionProblem, optionsForFinding, resolveOptions, setUserOptions, threadPlay } from "../src/core/options";
import { optionChangeText, setDesignOption, writtenOptions } from "../src/core/optionsEdit";
import { THREADS } from "../src/library/standards";
import { PROCESSES, PROCESS_IDS, generalToleranceFor, resolveRules, ruleFields } from "../src/mfg/profiles";
import { overlapLimits } from "../src/core/overlapLimits";
import { chooseFastener } from "../src/library/fasteners";
import { machineChecks } from "../src/machine/checks";
import { fastenerChecks } from "../src/core/fastenerChecks";
import type { EvalPart, Model } from "../src/core/model";
import { optionsText, planSetOption } from "../src/ai/optionsTool";

/** Every hole() a part cuts: its diameter, fit and (for a threaded hole) the thread's play. */
function holesOf(m: Model, part: string): { d: number; fit?: string; play?: number }[] {
  const out: { d: number; fit?: string; play?: number }[] = [];
  const walk = (x: unknown) => {
    if (!x || typeof x !== "object") return;
    const o = x as Record<string, unknown>;
    if (o.t === "hole") out.push({ d: o.d as number, fit: o.fit as string | undefined, play: (o.thread as { clearance?: number } | undefined)?.clearance });
    for (const v of Object.values(o)) walk(v);
  };
  walk(m.parts.find((p) => p.name === part)!.recipe);
  return out;
}

const plate = (opts = "") => `
design "holes"
${opts}
part plate {
  material: "PLA"
  body box(60, 20, 8)
  cut hole(M3, through: true, at: (-20, 0, 8))
  cut hole(M3, fit: "tap", depth: 6, at: (-10, 0, 8))
  cut hole(M3, fit: "insert", depth: 6, at: (0, 0, 8))
  cut hole(M8, fit: "thread", depth: 6, at: (15, 0, 8))
}
component s = lib.screw(M3, 10) { at: (-20, 0, 8) }
param c = M3.clearance
`;

const errors = (m: Model) => m.diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

describe("the built-in values", () => {
  it("are the ones Kerf used before there were options", () => {
    for (const [key, t] of Object.entries(THREADS)) {
      expect(optNum(undefined, `holes.${key}.clearance`)).toBe(t.clearance);
      expect(optNum(undefined, `holes.${key}.close`)).toBe(t.close);
      expect(optNum(undefined, `holes.${key}.tap`)).toBe(t.tap);
      if (t.insert_d) expect(optNum(undefined, `holes.${key}.insert`)).toBe(t.insert_d);
      else expect(optionProblem(`holes.${key}.insert`, 4)).toMatch(/not an option/);
    }
    for (const id of PROCESS_IDS) expect(optNum(undefined, `tol.${id}`)).toBe(PROCESSES[id].tolerance);
    expect(optNum(undefined, "limits.clash_depth")).toBe(0.12);
    expect(optNum(undefined, "screws.factor")).toBe(2);
  });

  it("each sit inside their own range, with help and what reads them", () => {
    const ids = new Set<string>();
    for (const d of optionDefs()) {
      expect(ids.has(d.id)).toBe(false);
      ids.add(d.id);
      expect(d.help.length).toBeGreaterThan(20);
      expect(d.usedBy.length).toBeGreaterThan(0);
      expect(optionProblem(d.id, d.default)).toBeNull();
    }
  });

  it("leave a design that sets none exactly as it was", () => {
    const m = evaluate(plate());
    expect(m.options).toBeUndefined();
    expect(holesOf(m, "plate")).toEqual([
      { d: 3.4, fit: "clearance", play: undefined },
      { d: 2.5, fit: "tap", play: undefined },
      { d: 4.2, fit: "insert", play: undefined },
      { d: 8, fit: "thread", play: 0.1 },
    ]);
  });
});

describe("a design's options block", () => {
  it("sets the holes each screw size gets, and the thread constants carry them", () => {
    const m = evaluate(plate("options {\n  holes.M3.clearance: 3.6\n  holes.M3.tap: 2.6, holes.M3.insert: 4.0\n  fits.thread_play: 0.2\n}"));
    expect(errors(m)).toEqual([]);
    expect(holesOf(m, "plate").map((h) => h.d)).toEqual([3.6, 2.6, 4, 8]);
    expect(holesOf(m, "plate")[3].play).toBe(0.2);
    expect(m.params.find((p) => p.name === "c")!.value).toBe(3.6);
    expect(m.options!.design).toEqual({ "holes.M3.clearance": 3.6, "holes.M3.tap": 2.6, "holes.M3.insert": 4, "fits.thread_play": 0.2 });
  });

  it("does not change bought parts: a screw is made as it is sold", () => {
    const base = evaluate(plate());
    const set = evaluate(plate("options { holes.M3.tap: 2.7  holes.M3.clearance: 3.7 }"));
    expect(set.parts.find((p) => p.name === "s")!.hash).toBe(base.parts.find((p) => p.name === "s")!.hash);
  });

  it("names what is wrong with an entry and keeps the rest", () => {
    const m = evaluate(plate('options {\n  holes.M3.clearence: 3.6\n  holes.M3.tap: "big"\n  holes.M4.clearance: 9\n  screws.head: "torx"\n  holes.M3.close: 3.3\n}'));
    const msgs = errors(m).join("\n");
    expect(msgs).toMatch(/holes\.M3\.clearence is not an option Kerf has \(did you mean holes\.M3\.clearance\?\)/);
    expect(msgs).toMatch(/holes\.M3\.tap is a number in mm/);
    expect(msgs).toMatch(/holes\.M4\.clearance must be at most 7 mm/);
    expect(msgs).toMatch(/screws\.head is one of "any", "socket", "button"/);
    expect(m.options!.design).toEqual({ "holes.M3.close": 3.3 });
  });

  it("wants its values written out: the design's names are not defined yet", () => {
    const m = evaluate(`param gap = 0.2\noptions { fits.thread_play: gap }\npart p { body box(10, 10, 10) }`);
    expect(errors(m).join(" ")).toMatch(/the value for fits\.thread_play must be written out, like fits\.thread_play: 3\.5/);
  });

  it("reads after a bad statement above it, and a name called options elsewhere is still a name", () => {
    const { diagnostics } = parse(`part p { body box(10, 10, 10)\noptions {\n  holes.M3.clearance: 3.5\n}\npart q { body box(5, 5, 5) }`);
    expect(diagnostics.length).toBeGreaterThan(0);
    const m = evaluate(`let options = 3\npart p { body box(options, 10, 10) }`);
    expect(errors(m)).toEqual([]);
  });

  it("warns about a value set twice, and the last one counts", () => {
    const m = evaluate(plate("options { holes.M3.clearance: 3.5  holes.M3.clearance: 3.7 }"));
    expect(m.diagnostics.some((d) => d.severity === "warning" && /set twice/.test(d.message))).toBe(true);
    expect(holesOf(m, "plate")[0].d).toBe(3.7);
  });
});

describe("the person's own values", () => {
  it("apply under a design's own, and the design's win", () => {
    const user = { "holes.M3.clearance": 3.5, "holes.M3.tap": 2.55 };
    const mine = evaluate(plate(), { userOptions: user });
    expect(holesOf(mine, "plate").map((h) => h.d).slice(0, 2)).toEqual([3.5, 2.55]);
    const both = evaluate(plate("options { holes.M3.clearance: 3.7 }"), { userOptions: user });
    expect(holesOf(both, "plate").map((h) => h.d).slice(0, 2)).toEqual([3.7, 2.55]);
    expect(both.options!.user).toEqual({ "holes.M3.tap": 2.55 });
    expect(both.options!.key).toBe("holes.M3.clearance=3.7;holes.M3.tap=2.55");
  });

  it("come from the table the app sets when an evaluation is not handed its own", () => {
    setUserOptions({ "holes.M3.clearance": 3.45 });
    try {
      expect(holesOf(evaluate(plate()), "plate")[0].d).toBe(3.45);
    } finally {
      setUserOptions({});
    }
    expect(holesOf(evaluate(plate()), "plate")[0].d).toBe(3.4);
  });

  it("are cleaned as they are loaded: bad or unknown entries are dropped", () => {
    expect(cleanOptionValues({ "holes.M3.clearance": 3.5, "holes.M3.tap": 9, "nope.x": 1, "screws.head": "button", "screws.grade": 4 })).toEqual({ "holes.M3.clearance": 3.5, "screws.head": "button" });
    expect(cleanOptionValues("junk")).toEqual({});
  });
});

describe("hole sizes", () => {
  it("leave threads they do not name alone, inch threads included", () => {
    const o = resolveOptions({ "holes.M3.clearance": 3.6 });
    expect(holeSizes(THREADS.M4, o)).toBe(THREADS.M4);
    expect(holeSizes(THREADS.M3, o).clearance).toBe(3.6);
    expect(holeSizes(THREADS.M3, o).tap).toBe(THREADS.M3.tap);
    expect(THREADS.M3.clearance).toBe(3.4);
  });

  it("reach screw bosses", () => {
    const m = evaluate(`options { holes.M3.insert: 4.0 }\npart case {\n  material: "PLA"\n  body box(30, 30, 3)\n  add screw_boss(at: (0, 0, 3), size: M3, h: 8)\n}`);
    expect(errors(m)).toEqual([]);
    expect(JSON.stringify(m.parts[0].recipe)).toMatch(/"d":4[,}]/);
  });
});

describe("thread play", () => {
  it("is what a modelled thread gets when it gives none, held to a quarter of its pitch", () => {
    const threads = (src: string) => {
      const m = evaluate(src);
      expect(errors(m)).toEqual([]);
      const found: number[] = [];
      JSON.stringify(m.parts[0].recipe, (k, v) => {
        if (k === "spec" && v && typeof v.clearance === "number") found.push(v.clearance);
        return v;
      });
      return found;
    };
    const rod = (opts: string, call: string) => `${opts}\npart rod { material: "PLA"\n  body ${call} }`;
    expect(threads(rod("", "thread(M8, 12)"))).toEqual([0.1]);
    expect(threads(rod("options { fits.thread_play: 0.25 }", "thread(M8, 12)"))).toEqual([0.25]);
    expect(threads(rod("options { fits.thread_play: 0.25 }", "thread(M8, 12, clearance: 0)"))).toEqual([0]);
    // an M3's 0.5 mm pitch takes no more than 0.125
    expect(threads(rod("options { fits.thread_play: 0.25 }", "thread(M3, 8)"))).toEqual([0.125]);
    expect(threadPlay(resolveOptions({ "fits.thread_play": 0.3 }), 0.5)).toBe(0.125);
  });
});

describe("screws", () => {
  const joint = { grip: 5, into: "insert" as const, material: "PLA", clamped: "PLA" };

  it("prefer the person's head and grade in the size the joint gets anyway", () => {
    const plain = chooseFastener(joint).ranked[0];
    const o = resolveOptions({}, { "screws.head": "button", "screws.grade": "A2-70" });
    const best = chooseFastener({ ...joint, options: o }).ranked[0];
    expect(best.head).toBe("button");
    expect(best.grade).toBe("A2-70");
    expect(best.thread).toBe(plain.thread);
    // a joint that names its head keeps it
    expect(chooseFastener({ ...joint, head: "socket", options: o }).ranked[0].head).toBe("socket");
    // what is on hand still wins
    const have = chooseFastener({ ...joint, have: [`${plain.thread.name}x${plain.length} ${plain.head}`, `${plain.thread.name} insert`], options: o }).ranked[0];
    expect(have.onHand).toBe(true);
  });

  it("take the safety factor and the thread a tapped hole needs from the options", () => {
    const tapped = { grip: 4, into: "tapped" as const, material: "Aluminum 6061", load: 2000, size: "M4" };
    const base = chooseFastener(tapped).ranked[0];
    expect(base.need).toBeCloseTo(4000, 6);
    const o = resolveOptions({ "screws.factor": 3, "screws.engage_soft": 2.5 });
    const more = chooseFastener({ ...tapped, options: o }).ranked[0];
    expect(more.need).toBeCloseTo(6000, 6);
    expect(more.engageMin).toBeGreaterThan(base.engageMin);
    expect(more.engage).toBeGreaterThanOrEqual(0.8 * 2.5 * 4 - 1e-6);
  });

  it("ask for the holes the options give", () => {
    const o = resolveOptions({ "holes.M3.clearance": 3.6, "holes.M3.insert": 4.1 });
    const c = chooseFastener({ ...joint, size: "M3", options: o }).ranked[0];
    expect(c.clearance).toBe(3.6);
    expect(c.pilot).toBe(4.1);
  });

  it("follow a design's options through calc.fastener()", () => {
    const m = evaluate(`options { screws.head: "button" }\nlet j = calc.fastener(grip: 5, into: "insert", material: "PLA")\nparam head_is_button = j.head == "button"\npart p { body box(5, 5, 5) }`);
    expect(errors(m)).toEqual([]);
    expect(m.params.find((p) => p.name === "head_is_button")!.value).toBe(true);
  });
});

describe("tolerances and overlap limits", () => {
  const made = (id: string): EvalPart => ({ kind: "part", process: { id, settings: {} } }) as unknown as EvalPart;
  const bought = { kind: "component" } as unknown as EvalPart;

  it("decide how deep two parts may be drawn into each other", () => {
    expect(overlapLimits(made("fdm"), made("fdm")).touch).toBeCloseTo(0.12, 9);
    const o = resolveOptions({ "tol.fdm": 0.5, "limits.touch_share": 50, "limits.clash_depth": 0.3 });
    expect(overlapLimits(made("fdm"), bought, o)).toEqual({ touch: 0.25, clash: 0.3 });
    expect(overlapLimits(bought, bought, resolveOptions({ "tol.bought": 0.1 })).touch).toBeCloseTo(0.04, 9);
  });

  it("are a drawing's general tolerance and a process's .tolerance", () => {
    const o = resolveOptions({ "tol.fdm": 0.2, "tol.cnc_mill": 0.02 });
    expect(generalToleranceFor({ id: "fdm", settings: {} })).toBe("±0.3 UNLESS STATED");
    expect(generalToleranceFor({ id: "fdm", settings: {} }, o)).toBe("±0.2 UNLESS STATED");
    expect(generalToleranceFor({ id: "cnc_mill", settings: {} }, o)).toBe("±0.02 UNLESS STATED");
    expect(ruleFields(resolveRules({ id: "fdm", settings: {} }, "PLA"), o).tolerance).toBe(0.2);
    const m = evaluate(`options { tol.fdm: 0.15 }\nlet printed = mfg.fdm()\nparam t = printed.tolerance\npart p { body box(5, 5, 5) }`);
    expect(m.params.find((p) => p.name === "t")!.value).toBe(0.15);
  });
});

describe("print-in-place gaps", () => {
  it("follow the nozzle until set, and are what the making checks hold prints to", () => {
    const fdm = (o?: ReturnType<typeof resolveOptions>, nozzle = 0.4) => resolveRules({ id: "fdm", settings: { nozzle } }, "PLA", o).fuse!.min;
    expect(fdm()).toBe(0.3);
    expect(fdm(undefined, 0.6)).toBeCloseTo(0.45, 9);
    expect(fdm(resolveOptions({ "fits.gap.fdm": 0.2 }), 0.6)).toBe(0.2);
    expect(resolveRules({ id: "sla", settings: {} }, "Resin", resolveOptions({ "fits.gap.sla": 0.25 })).fuse!.min).toBe(0.25);
    expect(resolveRules({ id: "sls", settings: {} }, "PA12").fuse!.min).toBe(0.5);
  });
});

describe("check limits", () => {
  const chain = (load: string, opts = "") => `${opts}
component psu = lib.part("psu_12v_10a") { at: (0, 200, 0) }
component f = lib.part("fuse_holder_atc") { at: (0, 120, 0), rating: 2A }
component drv = lib.part("waveshare_bus_servo_adapter_a") { at: (0, 80, 0) }
component s = lib.servo("waveshare_st3215") { at: (0, 50, 0)${load} }
wire psu.VPOS -> f.IN { gauge: 18 }
wire f.OUT -> drv.VIN { gauge: 18 }
net PGND: psu.VNEG, drv.GND { gauge: 18 }
wire drv.SERVO_V -> s.V_PLUS { gauge: 22 }
wire drv.SERVO_G -> s.GND { gauge: 22 }
wire drv.SERVO_S -> s.SIG { gauge: 22 }
`;
  const checks = (src: string) => {
    const m = evaluate(src);
    expect(errors(m)).toEqual([]);
    return machineChecks(m.machine!, m.options);
  };

  it("set how close to its rating a fuse may run, and how hard a supply may be drawn", () => {
    const fuse = (opts: string) => checks(chain(", load: 2Nm", opts)).find((i) => /fuse-load:/.test(i.id));
    expect(fuse("")?.status).toBe("warn");
    expect(fuse("options { limits.fuse_load: 95 }")).toBeUndefined();
    // about 1.8 A of a 2 A supply's rating is 92 %: past the 80 % a supply is held to, under 95 %
    const small = (opts: string) => chain(", load: 2Nm", opts).replace("psu_12v_10a", "psu_12v_2a").replace("rating: 2A", "rating: 3A");
    const budget = (opts: string) => checks(small(opts)).find((i) => /budget:/.test(i.id))!;
    expect(budget("").status).toBe("warn");
    expect(budget("options { limits.supply_draw: 95 }").status).toBe("pass");
  });

  it("set the margin a screw given a load should keep", () => {
    const src = (load: number, opts = "") => `design "hang"
${opts}
part a { material: "PLA" body box(20, 20, 4) cut hole(M3, fit: "insert", depth: 6, at: (0, 0, 4)) }
part b { material: "PLA" body box(20, 20, 3, at: (0, 0, 4)) cut hole(M3, through: true, at: (0, 0, 7)) }
component i = lib.insert(M3) { at: (0, 0, 4), axis: -Z }
component s = lib.screw(M3, 8, load: ${load}) { at: (0, 0, 7), axis: -Z }
`;
    const loadCheck = (s: string) => fastenerChecks(evaluate(s)).find((x) => /carries its load/.test(x.title))!;
    // a load the screw holds 2.5 times over: enough for the built-in 2, not for 3
    const cap = loadCheck(src(100)).margin! * 100;
    const load = Math.round(cap / 2.5);
    expect(loadCheck(src(load)).status).toBe("pass");
    const strict = loadCheck(src(load, "options { screws.factor: 3 }"));
    expect(strict.status).toBe("warn");
    expect(strict.fix).toMatch(/keep 3 × for joints that cycle/);
    expect(optionsForFinding(strict.id).map((d) => d.id)).toEqual(["screws.factor"]);
  });

  it("set the safety and buckling factors an analysis wants when it gives none", () => {
    const src = (opts: string, extra = "") => `${opts}
part beam { material: "Aluminum 6061"  body box(100, 10, 10) }
analysis "Beam holds" {
  fix: face(beam, -X)
  load: force(face(beam, +X), (0, 0, -50))${extra}
}`;
    const spec = (s: string) => {
      const m = evaluate(s);
      expect(errors(m)).toEqual([]);
      return m.analyses[0] as { safety: number; buckling?: { safety: number } };
    };
    expect(spec(src("")).safety).toBe(2);
    expect(spec(src("options { limits.safety: 3 }")).safety).toBe(3);
    expect(spec(src("options { limits.safety: 3 }", "\n  safety: 1.5")).safety).toBe(1.5);
    expect(spec(src("", "\n  buckling")).buckling!.safety).toBe(3);
    expect(spec(src("options { limits.buckling_safety: 5 }", "\n  buckling")).buckling!.safety).toBe(5);
  });
});

describe("writing a design's options", () => {
  const src = `design "bracket"\n\npart p { body box(10, 10, 10) }\n`;

  it("makes the block under the design's name, adds to it, changes and takes out entries", () => {
    const one = setDesignOption(src, "holes.M3.clearance", 3.6);
    expect(one).toBe(`design "bracket"\n\noptions {\n  holes.M3.clearance: 3.6\n}\n\npart p { body box(10, 10, 10) }\n`);
    const two = setDesignOption(one, "screws.head", "button");
    expect(two).toContain(`options {\n  holes.M3.clearance: 3.6\n  screws.head: "button"\n}`);
    expect(evaluate(two).options!.design).toEqual({ "holes.M3.clearance": 3.6, "screws.head": "button" });
    const changed = setDesignOption(two, "holes.M3.clearance", 3.55);
    expect(writtenOptions(changed).get("holes.M3.clearance")).toBe("3.55");
    const back = setDesignOption(setDesignOption(changed, "holes.M3.clearance", null), "screws.head", null);
    expect(back).toBe(src);
  });

  it("keeps a block written on one line on one line, and starts a design with no name at the top", () => {
    const line = `options { tol.fdm: 0.2 }\npart p { body box(10, 10, 10) }\n`;
    expect(setDesignOption(line, "limits.clash_depth", 0.2)).toBe(`options { tol.fdm: 0.2  limits.clash_depth: 0.2 }\npart p { body box(10, 10, 10) }\n`);
    expect(setDesignOption(line, "tol.fdm", null)).toBe(`part p { body box(10, 10, 10) }\n`);
    expect(setDesignOption(`part p { body box(10, 10, 10) }\n`, "tol.fdm", 0.25)).toBe(`options {\n  tol.fdm: 0.25\n}\n\npart p { body box(10, 10, 10) }\n`);
  });

  it("says what changed in words", () => {
    expect(optionChangeText("holes.M3.clearance", 3.6)).toBe("M3 clearance 3.6 mm");
    expect(optionChangeText("tol.fdm", 0.2)).toBe("3D printing (FDM) ±0.2 mm");
    expect(optionChangeText("screws.head", "button")).toBe("Head: Button head");
    expect(optionChangeText("fits.gap.fdm", null)).toBe("3D printing (FDM) back to ¾ of the nozzle, at least 0.3");
    expect(optionChangeText("limits.supply_draw", 70)).toBe("Supply or regulator 70 %");
  });
});

describe("a finding", () => {
  it("knows which options decide it", () => {
    expect(optionsForFinding("int:a|b").map((d) => d.id)).toContain("limits.clash_depth");
    expect(optionsForFinding("mfg:hinge:clearance").map((d) => d.id)).toEqual(["fits.gap.fdm", "fits.gap.sla", "fits.gap.sls", "fits.gap.metal_print"]);
    expect(optionsForFinding("mfg:hinge:wall")).toEqual([]);
    expect(optionsForFinding("erc:budget:psu.VPOS").map((d) => d.id)).toEqual(["limits.supply_draw", "limits.battery_draw"]);
  });
});

describe("the AI's options tools", () => {
  it("list what is in force and where it comes from, and narrow by group or words", () => {
    const m = evaluate(plate(`options { holes.M3.clearance: 3.6  tol.fdm: 0.25 }`), { userOptions: { "screws.head": "button" } });
    const all = optionsText(m.options);
    expect(all).toMatch(/^Options for the open design: 2 set in its options block, 1 of the person's own defaults in force/);
    expect(all).toContain("- M3 (holes.M3.*): clearance 3.6 (this design), close 3.2, tap 2.5, insert 4");
    expect(all).toContain("- screws.head = Button head (your default): Head");
    expect(all).toContain("- tol.fdm = ±0.25 mm (this design)");
    // narrowed, each one says what it means and what it may be
    const fuse = optionsText(m.options, undefined, "fuse");
    expect(fuse).toContain("- limits.fuse_load = 90 % (built in) [50–100]: ");
    expect(fuse).not.toContain("holes.M3");
    const holes = optionsText(undefined, "holes", "M3 tap");
    expect(holes).toContain("- holes.M3.tap = 2.5 mm (built in) [1.8–2.95]: M3 tap drill.");
    expect(holes.split("\n").filter((l) => l.startsWith("- ")).length).toBe(1);
    expect(optionsText(undefined, undefined, "flux capacitor")).toMatch(/^No option matches "flux capacitor"/);
  });

  it("set one in the design's block or as the person's default, and refuse a bad one", () => {
    const src = plate();
    const set = planSetOption({ id: "holes.M3.clearance", value: 3.6 }, src, {}, true);
    expect(set).toMatchObject({ scope: "design", summary: "Options: M3 clearance 3.6 mm" });
    expect(writtenOptions((set as { next: string }).next).get("holes.M3.clearance")).toBe("3.6");
    const back = planSetOption({ id: "holes.M3.clearance", value: null }, (set as { next: string }).next, {}, true);
    expect((back as { next: string }).next).toBe(src);
    expect(planSetOption({ id: "holes.M3.clearance", value: null }, src, {}, true)).toEqual({ error: "The design does not set holes.M3.clearance: nothing to put back." });
    expect(planSetOption({ id: "holes.M3.clearance", value: 3.6 }, (set as { next: string }).next, {}, true)).toEqual({ error: "The design's options block already sets holes.M3.clearance to that." });
    // the built-in value written out still counts: it holds the design to it whatever the person's default
    expect(writtenOptions((planSetOption({ id: "screws.head", value: "any" }, src, {}, true) as { next: string }).next).get("screws.head")).toBe('"any"');
    const mine = planSetOption({ id: "screws.head", value: "button", scope: "default" }, src, { "tol.fdm": 0.2 }, false);
    expect(mine).toEqual({ scope: "default", table: { "tol.fdm": 0.2, "screws.head": "button" }, summary: "Options: Head: Button head (your default)" });
    expect(planSetOption({ id: "tol.fdm", value: null, scope: "default" }, src, { "tol.fdm": 0.2 }, false)).toMatchObject({ table: {} });
    expect(planSetOption({ id: "holes.M3.clearance", value: 3.6 }, "", {}, false)).toMatchObject({ error: expect.stringMatching(/^No design is open/) });
    expect(planSetOption({ id: "holes.M3.clearence", value: 3.6 }, src, {}, true)).toMatchObject({ error: expect.stringMatching(/did you mean holes\.M3\.clearance\?.*get_options/) });
    expect(planSetOption({ id: "holes.M3.clearance", value: 30 }, src, {}, true)).toMatchObject({ error: expect.stringMatching(/at most/) });
    expect(planSetOption({ id: "nope", value: null }, src, {}, true)).toMatchObject({ error: expect.stringMatching(/get_options/) });
  });
});
