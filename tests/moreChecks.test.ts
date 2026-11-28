// The checks that catch what a quick model most often gets wrong, each with a
// fix it can apply in one go: moving parts that collide or rub through their
// motion, designs that fall over, overlaps with how far to move what, and
// wiring that resets the controller, reuses a pin or clashes on the I2C bus.

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { machineChecks } from "../src/machine/checks";
import { fullCheck } from "./helpers/fullcheck";
import type { CheckItem } from "../src/core/checks";

const pick = (items: CheckItem[], prefix: RegExp) => items.filter((i) => prefix.test(i.id)).map((i) => `${i.status} ${i.id}`);
const find = (items: CheckItem[], id: string) => items.find((i) => i.id === id)!;

// an arm turning about Z at the origin, 100 mm long, and a post beside it
const arm = (post: string) => `
design "arm"
part base { body box(240, 240, 10, at: (0, 0, -10)) }
part post { body box(10, 10, 60, at: ${post}) }
part arm { body box(100, 10, 8, at: (50, 0, 20))  spin: 1  axis: Z }
`;

describe("moving parts swept through their motion", () => {
  it("fails a turning arm that hits a post on the way round, saying how far out to move it", async () => {
    const { report } = await fullCheck(arm("(60, 40, 0)"));
    expect(pick(report.items, /^sweep:/)).toEqual(["fail sweep:hit:arm|post"]);
    const hit = find(report.items, "sweep:hit:arm|post");
    // the arm's leading face meets the post's corner at (65, 35) 24.4° into the turn; from 29.7° on its top face
    // covers the middle of the post, 5 mm in from the post's sides, as deep as the two go
    expect(hit.detail).toMatch(/At 2[45]° into arm's turn, arm runs into post, and by (29|3[0-4])° it is (4\.[89]|5) mm in, near \((5\d|6\d)\.?\d*, (3\d|4\d)/);
    expect(hit.detail).toMatch(/clear where they are drawn/);
    // the arm reaches 100.1 mm from the axis, the post's nearest corner is 65.2 mm from it
    expect(hit.fix).toMatch(/sweeps out to 100\.1 mm.*comes in to 65\.2 mm.*at least 101\.1 mm from the axis/);
  }, 60_000);

  it("warns when the arm only grazes a post it is well clear of at rest", async () => {
    const { report } = await fullCheck(arm("(0, 105.05, 0)"));
    expect(pick(report.items, /^sweep:/)).toEqual(["warn sweep:rub:arm|post"]);
    // the arm's leading corner reaches 100.125 mm from the axis and meets the post from about 85° on, before the arm
    // points at it (the sweep looks between its positions, 7.5° apart, where parts pass close)
    expect(find(report.items, "sweep:rub:arm|post").detail).toMatch(/well clear of post as drawn but comes into contact with it at 8[5-9]° into arm's turn/);
  }, 60_000);

  it("passes a post the arm clears", async () => {
    const { report } = await fullCheck(arm("(0, 120, 0)"));
    expect(pick(report.items, /^sweep:/)).toEqual(["pass sweep:ok"]);
  }, 60_000);

  it("knows a round shaft turning in its bore changes nothing", async () => {
    const { report } = await fullCheck(`
design "shaft"
part frame { body box(60, 60, 10)  cut cylinder(d: 10.4, h: 20, at: (0, 0, -5)) }
part shaft { body cylinder(d: 10, h: 40, at: (0, 0, -15))  spin: 1  axis: Z }
`);
    expect(pick(report.items, /^sweep:/)).toEqual(["pass sweep:ok"]);
  }, 60_000);

  it("fails a piston that runs into a part below it at the bottom of its stroke", async () => {
    const { report } = await fullCheck(`
design "piston"
part crank { body cylinder(d: 50, h: 10, at: (0, -5, 0), dir: Y)  spin: 1  axis: Y }
part piston { body cylinder(d: 30, h: 20, at: (0, 0, 90))  slides: Z }
part rod { body box(8, 6, 80, at: (0, 0, 20))  links: [crank, piston]  pins: [(0, 0, 20), (0, 0, 100)] }
part stop { body box(15, 10, 5, at: (17.5, 0, 55)) }
`);
    const hit = find(report.items, "sweep:hit:piston|stop");
    expect(hit.status).toBe("fail");
    // bottom dead centre is half a turn of the crank from where it is drawn, but the piston's edge already comes down
    // onto the stop at 113°; from about 133° the stop is 5 mm under it, as far in as the stop reaches
    expect(hit.detail).toMatch(/At 11[34]° into crank's turn, piston runs into stop, and by 1[34]\d° it is 5 mm in/);
    expect(hit.fix).toMatch(/Move stop at least \d+(\.\d)? mm clear of piston's path/);
  }, 60_000);
});

describe("standing up", () => {
  const tower = (extra = "", brief = "") => `
design "tower"
${brief}
part base { body box(40, 40, 10)${extra} }
part tower { body box(20, 20, 300, at: (0, 0, 10)) }
part weight { body box(200, 40, 40, at: (90, 0, 310))  material: "Steel" }
part fan { body box(10, 10, 10, at: (0, 0, 350))  spin: 1  axis: Z }
`;

  it("fails a design whose centre of mass is outside its feet, saying which way and how much wider", async () => {
    const { report } = await fullCheck(tower());
    const tip = find(report.items, "tip:falls");
    expect(tip.status).toBe("fail");
    expect(tip.detail).toMatch(/318 mm up and 64 mm outside the footprint.*falls toward \+X/);
    expect(tip.fix).toMatch(/Widen the footprint toward \+X by at least 120 mm.*weight \(2\.51 kg, 330 mm up\)/);
    expect(tip.fix).not.toMatch(/fan/);
  }, 60_000);

  it("leaves a design that is bolted down, or whose brief says it is fixed in place", async () => {
    expect(pick((await fullCheck(tower(`  held: "bolted to the bench"`))).report.items, /^tip:/)).toEqual([]);
    expect(pick((await fullCheck(tower("", `brief {\n  setting: "Screwed to the wall above the bench"\n}`))).report.items, /^tip:/)).toEqual([]);
  }, 120_000);
});

describe("overlaps", () => {
  it("says how far to move which part, or that one is a copy or sunk in the other", async () => {
    const { report } = await fullCheck(`
design "overlap"
part a { body box(40, 40, 10) }
part b { body box(40, 40, 10, at: (0, 0, 8)) }
part c { body box(40, 40, 10, at: (100, 0, 0)) }
part d { body box(40, 40, 10, at: (100, 0, 0)) }
part e { body box(100, 100, 20, at: (0, 200, 0)) }
part f { body cylinder(d: 10, h: 10, at: (0, 200, 5)) }
`);
    expect(find(report.items, "int:a|b").fix).toMatch(/40 × 40 × 2 mm region.*2 mm thick along Z\. Move a 2\.1 mm along -Z \(or b along \+Z\)/);
    expect(find(report.items, "int:c|d").fix).toMatch(/the same shape in the same place: one is a copy/);
    expect(find(report.items, "int:e|f").fix).toMatch(/f sits wholly inside e.*cut f from e/);
  }, 60_000);
});

describe("overlaps by how deep they are", () => {
  it("fails a deep one with its depth, warns of a slight one, and passes a film and squeezed rubber", async () => {
    const { report } = await fullCheck(`
design "depths"
part a { body box(40, 40, 10) }
part deep { body box(40, 40, 10, at: (0, 0, 9)) }
part b { body box(40, 40, 10, at: (100, 0, 0)) }
part slight { body box(40, 40, 10, at: (100, 0, 9.94)) }
part c { body box(40, 40, 10, at: (200, 0, 0)) }
part film { body box(40, 40, 10, at: (200, 0, 9.99)) }
part board { body box(40, 40, 2, at: (300, 0, 0)) }
part pad {
  material: "Silicone"
  body box(10, 10, 3, at: (300, 0, 1.5))
}
`);
    const deep = find(report.items, "int:a|deep");
    expect(deep.status).toBe("fail");
    expect(deep.detail).toMatch(/1600 mm³ of solid overlap, 1 mm deep at its thickest/);
    const slight = find(report.items, "int:b|slight");
    expect(slight.status).toBe("warn");
    expect(slight.title).toBe("b is drawn 0.06 mm into slight");
    expect(slight.fix).toMatch(/Move b 0\.16 mm along -Z/);
    expect(report.items.find((i) => i.id === "int:c|film")).toBeUndefined();
    const pad = find(report.items, "int:board|pad");
    expect(pad.status).toBe("pass");
    expect(pad.title).toBe("pad is squeezed by board");
  }, 60_000);

  it("says a screw longer than its hole is deep bottoms out, and by how much", async () => {
    // a 15 mm male-female standoff is tapped 5.55 mm deep: a 10 mm screw through a 2 mm lid wants 8, an 8 mm one
    // through a 2.35 mm lid wants 5.65, and an 8 mm one through a 3 mm lid has room to spare
    const post = (x: number, lid: number, screw: number, n: number) => `
component post${n} = lib.standoff(M3, 15, type: "MF") { at: (${x}, 0, 0), axis: Z }
part lid${n} {
  body box(20, 20, ${lid}, at: (${x}, 0, 15))
  cut hole(M3, through: true, at: (${x}, 0, ${15 + lid}), dir: -Z)
}
component screw${n} = lib.screw(M3, ${screw}) { at: (${x}, 0, ${15 + lid}), axis: -Z }
`;
    const { report } = await fullCheck(`design "bottoming"\n${post(0, 2, 10, 1)}${post(40, 2.35, 8, 2)}${post(80, 3, 8, 3)}`);
    const of = (n: number) => report.items.find((i) => i.category === "interference" && i.parts?.includes(`screw${n}`));
    const long = of(1)!;
    expect(long.status).toBe("fail");
    expect(long.title).toBe("M3×10 bottoms out in M3×15 standoff");
    expect(long.detail).toMatch(/It is 2\.45 mm longer than its hole is deep/);
    // the longest sold length that fits, not just a number
    expect(long.fix).toBe("Use an M3×6 here (this one is 10 mm long, and 7 mm is the most that fits), or put more under its head: the thread in M3×15 standoff is as deep as it comes.");
    const just = of(2)!;
    expect(just.status).toBe("warn");
    expect(just.detail).toMatch(/It is 0\.1 mm longer than its hole is deep/);
    expect(of(3)).toBeUndefined();
  }, 60_000);

  it("says the same overlap at every copy of a part once", async () => {
    // four posts, a lid over them and a screw too long for each; and a fifth post, shorter, on its own
    const at = [0, 40, 80, 120].map((x) => `(${x}, 0, 0)`).join(", ");
    const top = [0, 40, 80, 120].map((x) => `(${x}, 0, 17)`).join(", ");
    const { report } = await fullCheck(`design "four alike"
component posts = lib.standoff(M3, 15, type: "MF") { at: [${at}], axis: Z }
part lid {
  body box(160, 20, 2, at: (60, 0, 15))
  cut hole(M3, through: true, at: [${top}], dir: -Z)
}
component screws = lib.screw(M3, 10) { at: [${top}], axis: -Z }
component odd_post = lib.standoff(M3, 12, type: "MF") { at: (200, 0, 0), axis: Z }
part odd_lid {
  body box(20, 20, 2, at: (200, 0, 12))
  cut hole(M3, through: true, at: (200, 0, 14), dir: -Z)
}
component odd_screw = lib.screw(M3, 10) { at: (200, 0, 14), axis: -Z }
`);
    const bottoms = report.items.filter((i) => i.category === "interference" && /bottoms out/.test(i.title));
    // (the shorter one is another finding: it is said on its own)
    expect(bottoms.map((i) => i.title).sort()).toEqual(["M3×10 bottoms out in M3×12 standoff", "M3×10 bottoms out in M3×15 standoff (4 places)"]);
    const four = bottoms.find((i) => i.parts!.length > 2)!;
    expect(four.parts!.sort()).toEqual(["posts#1", "posts#2", "posts#3", "posts#4", "screws#1", "screws#2", "screws#3", "screws#4"]);
    expect(four.id).toBe("int:posts#1|screws#1");
    expect(four.also!.sort()).toEqual(["int:posts#2|screws#2", "int:posts#3|screws#3", "int:posts#4|screws#4"]);
    expect(four.detail).toMatch(/ The same at each of the 4 copies\.$/);
    expect(`${four.detail} ${four.fix}`).not.toMatch(/#\d/);
  }, 60_000);
});

describe("wiring that only fails once it runs", () => {
  const base = `
design "x"
component ctrl = lib.controller("arduino_nano") { at: (0, 0, 0) }
`;
  const erc = (src: string) => {
    const m = evaluate(base + src);
    expect(m.diagnostics.filter((d) => d.severity === "error").map((d) => d.message)).toEqual([]);
    return machineChecks(m.machine!);
  };

  it("fails two I2C devices at the same address on one bus", () => {
    const items = erc(`
component imu1 = lib.sensor("mpu6050") { at: (0, 50, 0) }
component imu2 = lib.sensor("mpu6050") { at: (0, 80, 0) }
net SDA: ctrl.A4, imu1.SDA, imu2.SDA
net SCL: ctrl.A5, imu1.SCL, imu2.SCL
net V5: ctrl.V5, imu1.VCC, imu2.VCC
net GND: ctrl.GND, imu1.GND, imu2.GND
`);
    const clash = items.find((i) => /^erc:i2c-addr:/.test(i.id))!;
    expect(clash.title).toBe("Two I2C devices at address 0x68");
    expect(clash.fix).toMatch(/second I2C bus.*address pin or jumper.*multiplexer/);
  });

  it("fails a servo on the controller's own 5 V pin: it resets the board each time it starts", () => {
    const items = erc(`
component s = lib.servo("mg996r") { at: (0, 50, 0) }
wire ctrl.V5 -> s.V_PLUS
wire ctrl.GND -> s.GND
wire ctrl.D9 -> s.SIG
`);
    const surge = items.find((i) => /^erc:surge:/.test(i.id))!;
    expect(surge.status).toBe("fail");
    expect(surge.detail).toMatch(/s draws about 2\.5 A from ctrl\.V5.*resets every time it starts/);
    expect(surge.fix).toMatch(/BEC or buck converter rated for 3 A.*join its ground/);
    expect(items.find((i) => /^erc:budget:/.test(i.id))?.fix).toMatch(/supply of their own/);
  });

  it("sizes a fuse by a bus servo's stated load, not its catalog draw", () => {
    const chain = (load: string) => `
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
    const fuse = (load: string) => erc(chain(load)).find((i) => /^erc:fuse-load:/.test(i.id));
    // 0.5 A from the catalog with no load given; 2.5 N·m of its 2.9 N·m stall is 2.3 A of its 2.7 A
    expect(fuse("")).toBeUndefined();
    expect(fuse(", load: 0.5Nm")).toBeUndefined();
    expect(fuse(", load: 2.5Nm")?.status).toBe("fail");
    expect(fuse(", load: 2.5Nm")?.detail).toMatch(/About 2\.3 A flows through the 2 A fuse/);
  });

  it("fails a fuse bigger than its holder takes, and passes one it is rated for", () => {
    const chain = (amps: number) => `
component psu = lib.part("psu_12v_10a") { at: (0, 200, 0) }
component f = lib.fuse("fuse_holder_blade_screw") { at: (0, 120, 0), rating: ${amps}A }
component j = lib.connector("terminal_strip_30a_way") { at: (40, 120, 0) }
component drv = lib.part("waveshare_bus_servo_adapter_a") { at: (0, 80, 0) }
wire psu.VPOS -> f.IN { gauge: 12 }
wire f.OUT -> drv.VIN { gauge: 12 }
wire psu.VNEG -> j.A { gauge: 12 }
wire j.B -> drv.GND { gauge: 12 }
`;
    const holder = (amps: number) => erc(chain(amps)).find((i) => /^erc:fuse-holder:/.test(i.id));
    expect(holder(30)).toBeUndefined();
    expect(holder(40)?.status).toBe("fail");
    expect(holder(40)?.detail).toMatch(/takes fuses up to 30 A/);
  });

  it("fails a pin used for two signals, naming free pins to move one to", () => {
    const items = erc(`
component s = lib.servo("mg996r") { at: (0, 50, 0) }
component imu1 = lib.sensor("mpu6050") { at: (0, 80, 0) }
wire ctrl.D9 -> s.SIG
wire ctrl.D9 -> imu1.INT
net GND: ctrl.GND, s.GND, imu1.GND
`);
    const twice = items.find((i) => /^erc:twice:/.test(i.id))!;
    expect(twice.status).toBe("fail");
    expect(twice.title).toBe("ctrl.D9 is used for two signals");
    expect(twice.fix).toMatch(/Give s\.SIG a pin of its own on ctrl \(free pins: D2, D3/);
  });
});
