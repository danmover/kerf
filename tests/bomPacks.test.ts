// The parts list counts what is really bought once: drawn hardware the design buys by the pack on a line of its own
// is in that pack, and a catalogue part priced 0 comes in another part's box. Neither is "no price".

import { describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { bomRows, bomTotal, packCovers } from "../src/persist/files";

describe("what a buy line for packs covers", () => {
  it("reads screw sizes, nut and washer kinds and inserts from the line", () => {
    const c = packCovers("Screws from Core Electronics: M3 x 16 and M3 x 12 low-head sets, M3 x 8 and M2.5 x 6 pan packs, goBILDA M4 x 12 socket screws")!;
    expect(c("screw|M3|16|low|A2-70")).toBe(true);
    expect(c("screw|M2.5|6|pan|A2-70")).toBe(true);
    expect(c("screw|M4|12|socket|12.9")).toBe(true);
    expect(c("screw|M3|10|socket|12.9")).toBe(false);
    expect(c("screw|M2|8|pan|A2-70")).toBe(false);
    const m8 = packCovers("M8 hardware from Bunnings: Pinnacle M8 x 35 black socket screws (4-packs), two 6-packs of M8 nyloc nuts, Zenith M8 flat washers (22-pack)")!;
    expect(m8("screw|M8|35|socket|12.9")).toBe(true);
    expect(m8("nut|M8|nyloc|8.8")).toBe(true);
    expect(m8("nut|M8|hex|8.8")).toBe(false);
    expect(m8("washer|M8|flat|8.8")).toBe(true);
    expect(m8("washer|M8|large|A2-70")).toBe(false);
    expect(packCovers("Zenith 8G x 20 mm countersunk timber screws, 35 pack")!("screw|8G|20|wood|4.8")).toBe(true);
    expect(packCovers("M5 T-nuts")!("nut|M5|tslot20|8.8")).toBe(true);
    expect(packCovers("M3 heat-set inserts, pack of 100")!("insert|M3|5.7|brass")).toBe(true);
    expect(packCovers("PTFE tube 1 m")).toBeUndefined();
    expect(packCovers("M8 large washers, ISO 7093 (8.4 x 24 x 2)")!("screw|M8|24|socket|8.8")).toBe(false);
  });
});

describe("the parts list", () => {
  it("counts drawn screws bought by the pack once, as the pack", () => {
    const src = `
design "packs"
part plate { material: "Aluminum 6061"  process: mfg.cnc_mill(tool_d: 6)  body box(60, 20, 5)  cut hole(M3, through: true, at: [(-20, 0, 5), (0, 0, 5), (20, 0, 5)]) }
part base { material: "Aluminum 6061"  process: mfg.cnc_mill(tool_d: 6)  body box(60, 20, 10, at: (0, 0, -10))  cut hole(M3, fit: "tap", depth: 8, at: [(-20, 0, 0), (0, 0, 0), (20, 0, 0)]) }
component screws = lib.screw(M3, 10) { at: [(-20, 0, 5), (0, 0, 5), (20, 0, 5)], axis: -Z }
buy "M3 x 10 socket screws, pack of 50" { qty: 1, price: 6 }
`;
    const rows = bomRows(evaluate(src));
    const screw = rows.find((r) => r.description.includes("M3 × 10"))!;
    expect(screw.qty).toBe(3);
    expect(screw.included).toEqual({ how: "pack", text: "M3 x 10 socket screws, pack of 50" });
    expect(screw.price).toBeUndefined();
    const { total, unpriced } = bomTotal(rows);
    expect(total).toBe(6);
    expect(unpriced).toBe(0);
  });

  it("lists a part that comes in another part's box without a price, and does not count it as unpriced", () => {
    const src = `
design "box"
component esc = lib.part("holybro_tekko32_f4_metal_65a") { at: (0, 0, 6) }
component cap = lib.part("esc_cap_1000u_35v") { at: (40, 0, 0) }
`;
    const rows = bomRows(evaluate(src));
    const cap = rows.find((r) => r.catalogId === "esc_cap_1000u_35v")!;
    expect(cap.included).toEqual({ how: "box", text: "in the ESC's box" });
    expect(cap.price).toBeUndefined();
    expect(bomTotal(rows).unpriced).toBe(0);
  });
});
