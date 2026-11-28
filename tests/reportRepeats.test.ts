// The same finding on matching parts (each arm's cap with the same thin wall) is one finding in the report, with
// every part it is about: one thing to read and to fix, not one for each copy.

import { describe, expect, it } from "vitest";
import { groupSame } from "../src/core/reportPasses";
import type { CheckItem } from "../src/core/checks";
import type { Model } from "../src/core/model";
import { fullCheck } from "./helpers/fullcheck";

const item = (id: string, parts: string[], over: Partial<CheckItem> = {}): CheckItem => ({
  id,
  category: "process",
  status: "warn",
  title: "Cap: Walls under 1.2 mm",
  detail: "3.2 mm² of wall is 1.01 mm thick.",
  basis: "geometry",
  parts,
  ...over,
});
const model = (groups: Record<string, string>) => ({ parts: Object.entries(groups).map(([id, group]) => ({ id, group })) }) as unknown as Model;

describe("the same finding on matching parts", () => {
  it("is one finding, told apart by the groups its parts are in", () => {
    const items = [item("mfg:l_cap:wall-thin", ["l_cap"]), item("other", ["l_cap"], { title: "Something else" }), item("mfg:r_cap:wall-thin", ["r_cap"])];
    const out = groupSame(items, model({ l_cap: "Arm L", r_cap: "Arm R" }));
    expect(out.map((i) => i.id)).toEqual(["mfg:l_cap:wall-thin", "other"]);
    expect(out[0]).toMatchObject({
      title: "Cap: Walls under 1.2 mm (2 parts)",
      detail: "3.2 mm² of wall is 1.01 mm thick. The same in Arm L and Arm R.",
      parts: ["l_cap", "r_cap"],
      also: ["mfg:r_cap:wall-thin"],
    });
    // what the passes made is left as it was, for the next time the report is composed
    expect(items[0].title).toBe("Cap: Walls under 1.2 mm");
    expect(items[0].also).toBeUndefined();
  });

  it("names the parts when their groups do not tell them apart, and counts places for findings about pairs", () => {
    const pair = (id: string, parts: string[]) => item(id, parts, { category: "assembly", title: "Pedestal and Cap could be one part", detail: "Both are PETG." });
    const out = groupSame([pair("dfa:merge:l_cap:l_ped", ["l_ped", "l_cap"]), pair("dfa:merge:r_cap:r_ped", ["r_ped", "r_cap"]), pair("dfa:merge:x_cap:x_ped", ["x_ped", "x_cap"])], model({ l_ped: "Arms", l_cap: "Arms", r_ped: "Arms", r_cap: "Arms" }));
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("Pedestal and Cap could be one part (3 places)");
    expect(out[0].detail).toBe("Both are PETG. The same on l_ped with l_cap, r_ped with r_cap and x_ped with x_cap.");
    expect(out[0].also).toEqual(["dfa:merge:r_cap:r_ped", "dfa:merge:x_cap:x_ped"]);
  });

  it("is one finding for the copies of a part in each of two groups, and leaves the copies' numbers out", () => {
    const tip = (arm: string, n: number) =>
      item(`int:${arm}_screws#${n}|${arm}_servo`, [`${arm}_screws#${n}`, `${arm}_servo`], { category: "interference", title: `M3 x 6 screw #${n} bottoms out in Servo`, detail: "It is 0.1 mm longer than its hole is deep.", fix: `Use a shorter screw #${n}.` });
    const out = groupSame([tip("l", 3), tip("l", 4), tip("r", 3), tip("r", 4)], model({ "l_screws#3": "Arm L", "l_screws#4": "Arm L", l_servo: "Arm L", "r_screws#3": "Arm R", "r_screws#4": "Arm R", r_servo: "Arm R" }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      id: "int:l_screws#3|l_servo",
      title: "M3 x 6 screw bottoms out in Servo (4 places)",
      detail: "It is 0.1 mm longer than its hole is deep. The same in Arm L (2) and Arm R (2).",
      fix: "Use a shorter screw.",
      also: ["int:l_screws#4|l_servo", "int:r_screws#3|r_servo", "int:r_screws#4|r_servo"],
    });
    expect(out[0].parts).toHaveLength(6);
  });

  it("leaves passes, findings that differ, findings with a one-click fix and findings about no part as they are", () => {
    const fix = { kind: "process-setting" as const, label: "Print it the other way up", part: "l_cap", setting: "build", value: "+Z" };
    const items = [
      item("a", ["l_cap"], { status: "pass" }),
      item("b", ["r_cap"], { status: "pass" }),
      item("c", ["l_cap"], { detail: "1.0 mm thick." }),
      item("d", ["r_cap"], { detail: "1.1 mm thick." }),
      item("e", ["l_cap"], { title: "Overhangs", action: fix }),
      item("f", ["r_cap"], { title: "Overhangs", action: { ...fix, part: "r_cap" } }),
      item("g", [], { title: "Both arms move at once" }),
      item("h", [], { title: "Both arms move at once" }),
    ];
    expect(groupSame(items, model({ l_cap: "Arm L", r_cap: "Arm R" }))).toBe(items);
  });

  it("is said once when it is the very same finding twice", () => {
    const out = groupSame([item("x", ["l_cap"]), item("y", ["l_cap"])], model({ l_cap: "Arm L" }));
    expect(out).toEqual([{ ...item("x", ["l_cap"]), also: ["y"] }]);
  });

  it("puts each arm's thin-walled cap in the full report once", async () => {
    const cap = (name: string, group: string, y: number) => `
part ${name} {
  label: "Cap"
  material: "PETG"
  group: "${group}"
  process: mfg.fdm()
  at: (0, ${y}, 0)
  body box(40, 30, 10)
  cut box(38, 28, 9, at: (0, 0, 2))
}`;
    const { report } = await fullCheck(`${cap("l_cap", "Arm L", 60)}\n${cap("r_cap", "Arm R", -60)}\n`);
    const walls = report.items.filter((i) => /^Cap: Walls/.test(i.title));
    expect(walls.map((i) => [i.status, i.title, i.parts])).toEqual([["warn", "Cap: Walls under 1.2 mm (2 parts)", ["l_cap", "r_cap"]]]);
    expect(walls[0].detail).toMatch(/ The same in Arm L and Arm R\.$/);
    expect(walls[0].also).toEqual(["mfg:r_cap:wall-thin"]);
  }, 60_000);
});
