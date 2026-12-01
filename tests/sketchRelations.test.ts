// What the symbols and the clash list say a relation or dimension holds (ui/sketch/dims.ts describeRelation).

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { describeRelation } from "../src/ui/sketch/dims";

describe("saying what a relation holds", () => {
  it("puts each kind in a few plain words", () => {
    const m = evaluate(`design "t"
sketch s1 {
  plane: XY
  line l1 = (0, 0) -> (40, 0)
  line l2 = l1.end -> (40, 25)
  line l3 = l2.end -> (0, 25)
  line l4 = l3.end -> l1.start
  circle c1 = (20, 12), d: 8
  circle c2 = (20, 12), d: 4
  horizontal l1, l3
  vertical l2
  parallel l2, l4
  perpendicular l1, l2
  equal l1, l3
  concentric c1, c2
  length l1 = 40
  distance l1, l3 = 25
  diameter c1 = 8
  angle l1, l2 = 90
  fillet l1.end, l2.end = 3
  fix l1.start
}
`);
    const sk = m.sketches[0];
    const say = (kind: string) => describeRelation(sk.constraints.find((c) => c.kind === kind)!);
    expect(say("horizontal")).toBe("l1 and l3 stay level");
    expect(say("vertical")).toBe("l2 stays upright");
    expect(say("parallel")).toBe("l2 and l4 stay parallel");
    expect(say("perpendicular")).toBe("l1 and l2 stay square to each other");
    expect(say("equal")).toBe("l1 and l3 stay the same size");
    expect(say("concentric")).toBe("c1 and c2 share a centre");
    expect(say("length")).toBe("l1 is 40 mm long");
    expect(say("distance")).toBe("l1 and l3 are 25 mm apart");
    expect(say("diameter")).toBe("c1 is 8 mm across");
    expect(say("angle")).toBe("l2 is 90° round from l1");
    expect(say("fillet")).toBe("the corners at l1.end and l2.end rounded to 3 mm");
    expect(say("fix")).toBe("l1.start is fixed where it is");
  });
});
