// Motors, actuators and motion hardware: gearmotors, steppers, servos,
// linear actuators, profiles, rails, lead screws, pulleys, hotends, beds,
// fans and seals. Spec keys use Kerf base units: torque in N·mm, length in
// mm, current in A, voltage in V, mass in g.

import type { CatalogPart, ConnDef, PinDef } from "../types";
import { gnd, input, port, pwrIn } from "./pins";

export const kgcm = (x: number) => Math.round(x * 98.0665);

export function dcMotorPins(v: number, encoder?: { vmin: number; vmax: number; labels?: [string, string, string, string] }): PinDef[] {
  const pins: PinDef[] = [
    { id: "M_PLUS", label: "M+ (red)", type: "motor", v, channel: "M", required: true },
    { id: "M_MINUS", label: "M− (black)", type: "motor", v, channel: "M", required: true },
  ];
  if (encoder) {
    const [lv, lg, la, lb] = encoder.labels ?? ["Encoder VCC", "Encoder GND", "Encoder A", "Encoder B"];
    pins.push(
      pwrIn("ENC_VCC", encoder.vmin, encoder.vmax, { label: lv, draw: 0.01, required: false }),
      { id: "ENC_GND", type: "gnd", label: lg },
      { id: "ENC_A", type: "out", v: 5, vref: "ENC_VCC", label: la, needs: "irq", note: "Use an interrupt pin" },
      { id: "ENC_B", type: "out", v: 5, vref: "ENC_VCC", label: lb },
    );
  }
  return pins;
}

export const stepperPlug = (amps: number): PinDef[] => [port("PLUG", "stepper4", "sink", { label: "A+ A− B+ B−", need_a: amps, required: true })];

/** An RC servo's own lead: ground, power and signal in the order of its 3-way plug. */
export function servoLead(mm: number, colors: [string, string, string] = ["brown", "red", "orange"]): ConnDef {
  return { id: "LEAD", name: "lead", pins: ["GND", "V_PLUS", "SIG"], lead: { mm, gauge: 26, colors, end: "3-way servo plug" } };
}

export function servoPins(vmin: number, vmax: number, drawA: number): PinDef[] {
  return [
    pwrIn("V_PLUS", vmin, vmax, { label: "V+ (red)", draw: drawA, vabs: vmax + 0.4, note: "Power from a separate 5 to 6 V supply that can give the stall current, not the controller's 5 V pin" }),
    gnd("GND", "GND (brown)"),
    input("SIG", 7, 2.0, { label: "Signal (orange)", required: true, note: "RC servo pulse, 1000 to 2000 µs at 50 Hz. Any digital pin works with the Servo library." }),
  ];
}

const gobildaDims = (gearL: number) => ({ gear_d: 36, gear_l: gearL, motor_d: 36, motor_l: 55, enc_l: 20, shaft_d: 8, shaft_l: 24, boss_d: 14, boss_h: 2, hole_circle: 22.63, hole_n: 4, hole_start: 45, hole_d: 3.3 });

export function gobilda(ratio: string, ratioN: number, rpm: number, stallKgcm: number, cpr: number, gearL: number, price: number, mass: number): CatalogPart {
  const url = `https://www.gobilda.com/5203-series-yellow-jacket-planetary-gear-motor-${ratio.replace(".", "-")}-1-ratio-24mm-length-8mm-rex-shaft-${rpm}-rpm-3-3-5v-encoder/`;
  return {
    id: `gobilda_5203_${ratio.replace(".", "_")}`,
    kind: "gearmotor",
    name: `goBILDA 5203 Yellow Jacket ${ratio}:1 gearmotor (${rpm} rpm, 12 V)`,
    maker: "goBILDA",
    mpn: `5203-2402-${String(Math.round(ratioN)).padStart(4, "0")}`,
    summary: `12 V planetary gearmotor, ${rpm} rpm free, ${(kgcm(stallKgcm) / 1000).toFixed(1)} N·m stall at 9.2 A, built-in encoder (${cpr} counts per output turn), 8 mm REX shaft.`,
    specs: { v_rated: 12, ratio: ratioN, rpm_free: rpm, i_free: 0.25, i_stall: 9.2, t_stall: kgcm(stallKgcm), encoder_cpr: cpr, shaft: "8 mm REX (rounded hex)", mass_g: mass },
    pins: dcMotorPins(12, { vmin: 3.3, vmax: 5, labels: ["Encoder VCC (red)", "Encoder GND (black)", "Encoder A (yellow)", "Encoder B (white)"] }),
    geom: { g: "gearmotor", dims: gobildaDims(gearL), color: "#2b2f36", color2: "#e0b420" },
    price_usd: price,
    buy: [{ vendor: "goBILDA", url }, { vendor: "Marketplace", search: `goBILDA 5203 ${ratio}:1 Yellow Jacket` }],
    source: url,
    notes: ["Stall current is 9.2 A: the driver must handle it and the fuse should allow for it.", "Run it below about half the stall torque continuously or the motor overheats."],
    tests: ["Measure the motor current at the design load and check the can stays below about 60 °C after 10 minutes."],
  };
}

export function pololu37(ratio: number, item: number, rpm: number, stallKgcm: number, cprOut: number, gearboxL: number, mass: number): CatalogPart {
  return {
    id: `pololu_37d_${ratio}`,
    kind: "gearmotor",
    name: `Pololu ${ratio}:1 metal gearmotor 37D 12 V with 64 CPR encoder`,
    maker: "Pololu",
    mpn: String(item),
    summary: `12 V spur gearmotor, ${rpm} rpm free, ${(kgcm(stallKgcm) / 1000).toFixed(1)} N·m stall at 5.5 A, encoder ${cprOut} counts per output turn, 6 mm D shaft offset 7 mm from centre.`,
    specs: { v_rated: 12, ratio, rpm_free: rpm, i_free: 0.2, i_stall: 5.5, t_stall: kgcm(stallKgcm), encoder_cpr: cprOut, shaft: "6 mm D", mass_g: mass },
    pins: dcMotorPins(12, { vmin: 3.5, vmax: 20, labels: ["Encoder Vcc (blue)", "Encoder GND (green)", "Encoder A (yellow)", "Encoder B (white)"] }),
    geom: { g: "gearmotor", dims: { gear_d: 37, gear_l: gearboxL, motor_d: 34.5, motor_l: 30.5, enc_l: 15.5, shaft_d: 6, shaft_l: 16, shaft_flat: 0.5, shaft_offset: 7, boss_d: 12, boss_h: 4, hole_circle: 31, hole_n: 6, hole_start: 0, hole_d: 2.5, hole_depth: 3 }, color: "#9ea3aa", color2: "#c4c9d0" },
    price_usd: 50,
    buy: [{ vendor: "Pololu", url: `https://www.pololu.com/product/${item}` }, { vendor: "Marketplace", search: `Pololu 37D ${ratio}:1 gearmotor encoder` }],
    source: `https://www.pololu.com/product/${item}`,
    notes: ["The output shaft is offset 7 mm from the gearbox centre.", "Six M3 tapped holes on a 31 mm circle in the face: screw in no more than 3 mm."],
  };
}

export function nema17(id: string, name: string, maker: string | undefined, generic: boolean, s: { i: number; r: number; l: number; hold: number; len: number; inertia: number; mass: number; price: number; url?: string; search: string }): CatalogPart {
  return {
    id,
    kind: "stepper",
    name,
    maker,
    generic,
    summary: `NEMA 17 bipolar stepper, ${s.len} mm body, ${s.i} A per phase, ${(s.hold / 1000).toFixed(2)} N·m holding, ${s.r} Ω, ${s.l} mH, 5 mm shaft.`,
    // radial_n: the radial load the front bearing is rated for, radial_at mm out from the face (typical NEMA 17 datasheets)
    specs: { frame: 17, step_deg: 1.8, i_rated: s.i, r_phase: s.r, l_phase: s.l, t_hold: s.hold, rotor_inertia_gcm2: s.inertia, mass_g: s.mass, shaft_d: 5, radial_n: s.len <= 25 ? 20 : 28, radial_at: 20 },
    pins: stepperPlug(s.i),
    geom: { g: "stepper", dims: { size: 42.3, l: s.len, pilot_d: 22, pilot_h: 2, shaft_d: 5, shaft_l: s.len <= 25 ? 20 : 24, hole_spacing: 31, hole_d: 2.5 } },
    price_usd: s.price,
    buy: [...(s.url ? [{ vendor: "StepperOnline", url: s.url }] : []), { vendor: "Marketplace", search: s.search }],
    source: s.url,
    notes: ["Run it at 70 to 85 % of the rated current. Check the phase pairs with a multimeter before plugging in: cable colours vary."],
  };
}

/**
 * A rope bought by the metre (lib.rope lays it from a drum over sheaves to where it is tied). mbl: minimum breaking
 * load, N; gm: grams per metre; bend: the smallest pulley its makers recommend, as tread diameter over rope diameter.
 */
function ropeEntry(o: { id: string; name: string; summary: string; d: number; rope: "wire" | "fibre"; construction: string; mbl: number; gm: number; bend: number; color: string; material: string; search: string; source: string; maker?: string; notes: string[]; buy?: CatalogPart["buy"] }): CatalogPart {
  return {
    id: o.id,
    kind: "rope",
    name: o.name,
    ...(o.maker ? { maker: o.maker } : { generic: true }),
    summary: o.summary,
    // below half the recommended pulley a rope is bent sharply enough to take a set; working load is a fifth of the breaking load
    specs: { d: o.d, rope: o.rope, construction: o.construction, mbl_n: o.mbl, mass_g_m: o.gm, bend_ratio: o.bend, bend_min: o.bend / 2, factor: 5 },
    pins: [],
    geom: { g: "rope", dims: {}, color: o.color, material: o.material },
    price_per: "m",
    cut_to_length: true,
    buy: o.buy ?? [{ vendor: "Marketplace", search: o.search }],
    source: o.source,
    notes: o.notes,
  };
}

const WIRE_NOTES = (kind: string, bend: number) => [
  `Run it on pulleys and drums at least ${bend} times its diameter at the bottom of the groove (Loos & Co's minimum for ${kind}); smaller ones break its wires early.`,
  "End it with an eye round a thimble and a crimped ferrule, or a swaged terminal. Its working load is a fifth of its breaking load; a tenth for anything overhead or safety-critical.",
];
const S3I_7X7 = "https://www.s3i.co.uk/image/s3i/stainless-steel-wire-rope-7x7-data.pdf";
const S3I_7X19 = "https://www.s3i.co.uk/7x19.php";
const D12 = "https://jimmygreen.com/marlow-excel-d12-max78-rigging/49354-marlow-excel-d12-max-78-50m-hank-deal";
const FIBRE_NOTES = [
  "Run it on sheaves 8 to 10 times its diameter (Marlow's figure for most fibre ropes), in a round groove about a tenth wider than the rope; V grooves pinch it.",
  "End it with a spliced eye: a good splice keeps about 90 % of its strength, a knot can lose up to 60 %. Dyneema creeps under a steady load and loses strength for good above 80 °C.",
];

// ---- ropes (lib.rope: the path from the drum over the sheaves sets the length) ----
// Breaking loads and weights are sellers' published tables: S3i for stainless wire rope (their 7x19 figures are
// about a tenth lower than GS Products' for the same sizes, and are the ones used), Marlow's D12 MAX 78 as listed
// by Jimmy Green, and Binks Marine's 2 mm SK78. Pulley sizes are Loos & Co's minimum recommended pulley tables
// (24 times the diameter for 7x19, 42 for 7x7) and Marlow's rope care advisory for fibre rope.
const ROPES: CatalogPart[] = [
  ...([
    [1, 560, 3.8],
    [1.5, 1260, 8.6],
    [2, 2240, 15.4],
    [3, 5030, 34.6],
  ] as const).map(([d, mbl, gm]) =>
    ropeEntry({
      id: `wire_rope_7x7_${String(d).replace(".", "_")}mm`,
      name: `Stainless wire rope 7x7, ${d} mm`,
      summary: `Seven strands of seven wires: the stiffer small cable, for stays, pull cables and runs over large pulleys. Breaks at ${(mbl / 1000).toFixed(2)} kN, ${gm} g/m. Needs pulleys of ${42 * d} mm or more.`,
      d,
      rope: "wire",
      construction: "7x7 stainless",
      mbl,
      gm,
      bend: 42,
      color: "#b9bfc7",
      material: "Stainless 316",
      search: `7x7 stainless steel wire rope ${d}mm`,
      source: S3I_7X7,
      notes: WIRE_NOTES("7x7", 42),
    }),
  ),
  ...([
    [2, 2080, 14.9],
    [3, 4690, 33.5],
    [4, 8340, 59.5],
    [5, 13000, 93],
    [6, 18800, 134],
  ] as const).map(([d, mbl, gm]) =>
    ropeEntry({
      id: `wire_rope_7x19_${d}mm`,
      name: `Stainless wire rope 7x19, ${d} mm`,
      summary: `Seven strands of nineteen wires: the flexible cable for winches, hoists and anything that runs over pulleys. Breaks at ${(mbl / 1000).toFixed(2)} kN, ${gm} g/m. Needs pulleys of ${24 * d} mm or more.`,
      d,
      rope: "wire",
      construction: "7x19 stainless",
      mbl,
      gm,
      bend: 24,
      color: "#b9bfc7",
      material: "Stainless 316",
      search: `7x19 stainless steel wire rope ${d}mm`,
      source: S3I_7X19,
      notes: WIRE_NOTES("7x19", 24),
    }),
  ),
  ropeEntry({
    id: "dyneema_2mm",
    name: "Dyneema SK78 cord, 2 mm",
    summary: "Twelve-strand Dyneema: about twice the breaking load of stainless cable its size at an eighth of the weight, and happy on small sheaves. Breaks at 4.02 kN (410 kg), 1.8 g/m, under 1 % working stretch.",
    d: 2,
    rope: "fibre",
    construction: "12-strand Dyneema SK78",
    mbl: 4021,
    gm: 1.8,
    bend: 8,
    color: "#8d9399",
    material: "Nylon",
    search: "Dyneema SK78 2mm 12 strand",
    source: "https://binksmarine.com.au/products/hrl-2",
    notes: FIBRE_NOTES,
    buy: [{ vendor: "Binks Marine", url: "https://binksmarine.com.au/products/hrl-2" }, { vendor: "Marketplace", search: "Dyneema SK78 2mm 12 strand" }],
  }),
  ...([
    [3, 13729, 6.8],
    [4, 22555, 11.1],
    [5, 29224, 15.6],
    [6, 41678, 22.3],
  ] as const).map(([d, mbl, gm]) =>
    ropeEntry({
      id: `dyneema_${d}mm`,
      name: `Marlow D12 MAX 78 Dyneema, ${d} mm`,
      maker: "Marlow",
      summary: `Twelve-strand Dyneema SK78: two to three times the breaking load of stainless cable its size at a fifth of the weight. Breaks at ${(mbl / 1000).toFixed(1)} kN (${Math.round(mbl / 9.80665)} kg), ${gm} g/m.`,
      d,
      rope: "fibre",
      construction: "12-strand Dyneema SK78",
      mbl,
      gm,
      bend: 8,
      color: "#8d9399",
      material: "Nylon",
      search: `Marlow D12 MAX 78 ${d}mm`,
      source: D12,
      notes: FIBRE_NOTES,
    }),
  ),
];

export const MOTION: CatalogPart[] = [
  // ---- DC gearmotors ----
  gobilda("188", 188, 30, 250, 5281.1, 59, 45, 524),
  gobilda("139", 139, 43, 185, 3895.9, 50.1, 45, 485),
  gobilda("71.2", 71.2, 84, 93.6, 1993.6, 50.1, 42, 486),
  gobilda("19.2", 19.2, 312, 24.3, 537.7, 41.4, 40, 437),
  pololu37(131, 4756, 76, 45, 8400, 26.5, 210),
  pololu37(50, 4753, 200, 21, 3200, 24, 205),

  // ---- steppers ----
  nema17("nema17_17hs4401", "NEMA 17 stepper 17HS4401 (40 mm, 1.7 A)", undefined, true, { i: 1.7, r: 1.5, l: 2.8, hold: 400, len: 40, inertia: 54, mass: 280, price: 10, search: "17HS4401 NEMA 17 stepper motor 1.7A" }),
  nema17("nema17_17hs19_2004s1", "StepperOnline 17HS19-2004S1 NEMA 17 (48 mm, 2 A)", "StepperOnline", false, { i: 2.0, r: 1.6, l: 3.0, hold: 590, len: 48, inertia: 82, mass: 390, price: 14, url: "https://www.omc-stepperonline.com/nema-17-bipolar-59ncm-84oz-in-2a-42x48mm-4-wires-w-1m-cable-connector-17hs19-2004s1", search: "17HS19-2004S1" }),
  nema17("nema17_17hs08_1004s", "StepperOnline 17HS08-1004S NEMA 17 pancake (21.5 mm, 1 A)", "StepperOnline", false, { i: 1.0, r: 3.7, l: 4.5, hold: 160, len: 21.5, inertia: 20, mass: 140, price: 11, url: "https://www.omc-stepperonline.com/nema-17-bipolar-1-8deg-16ncm-22-6oz-in-1a-3-7v-42x42x20mm-4-wires-17hs08-1004s", search: "17HS08-1004S pancake stepper" }),
  {
    id: "nema23_23hs22_2804s",
    kind: "stepper",
    name: "StepperOnline 23HS22-2804S NEMA 23 (56 mm, 2.8 A)",
    maker: "StepperOnline",
    summary: "NEMA 23 bipolar stepper, 1.24 N·m holding, 2.8 A per phase, 0.92 Ω, 2.68 mH, 6.35 mm shaft.",
    specs: { frame: 23, step_deg: 1.8, i_rated: 2.8, r_phase: 0.92, l_phase: 2.68, t_hold: 1240, rotor_inertia_gcm2: 300, mass_g: 700, shaft_d: 6.35, radial_n: 75, radial_at: 20 },
    pins: stepperPlug(2.8),
    geom: { g: "stepper", dims: { size: 56.4, l: 56, pilot_d: 38.1, pilot_h: 1.6, shaft_d: 6.35, shaft_l: 21, hole_spacing: 47.14, hole_d: 5.2, flange_t: 5 } },
    price_usd: 22,
    buy: [{ vendor: "StepperOnline", url: "https://www.omc-stepperonline.com/nema-23-bipolar-1-8deg-1-26nm-178-4oz-in-2-8a-2-5v-57x57x56mm-4-wires-23hs22-2804s" }, { vendor: "Marketplace", search: "23HS22-2804S" }],
    source: "https://www.omc-stepperonline.com/nema-23-bipolar-1-8deg-1-26nm-178-4oz-in-2-8a-2-5v-57x57x56mm-4-wires-23hs22-2804s",
  },

  // ---- servos and linear actuators ----
  {
    id: "savox_sh0264mg",
    kind: "servo",
    name: "Savox SH-0264MG super-speed digital micro servo",
    maker: "Savox",
    mpn: "SH-0264MG",
    summary: "Micro digital servo with metal gears and two ball bearings: 0.08 s/60° and 0.8 kg·cm at 4.8 V (0.06 s and 1.2 kg·cm at 6 V), 21-tooth spline, 22.8 x 12 x 25.4 mm, 13 g. Digital: takes up to 333 Hz frames.",
    specs: { t_stall: kgcm(0.9), v_min: 4.8, v_max: 6, speed_s_per_60: 0.08, i_stall: 0.9, i_run: 0.15, mass_g: 13, range_deg: 180, frame_hz_max: 333, spline: "21T" },
    pins: servoPins(4.8, 6, 0.15),
    // spline 5.9 mm off the case centre; tabs 6 mm below the top face, holes 27.5 mm apart (assumed: measure yours)
    geom: { g: "servo", dims: { w: 22.8, d: 12, h: 25.4, flange_w: 32.5, flange_t: 1.8, flange_z: 6, shaft_x: 5.9, spline_d: 4.8 }, holes: [[-19.65, 0], [7.85, 0]], hole_d: 2.2, color: "#1b1f25", servo: { spline: "#c9ced6", spline_material: "Aluminum 6061" } },
    price_usd: 24,
    buy: [{ vendor: "Metro Hobbies (Box Hill VIC)", url: "https://metrohobbies.com.au/collections/rc-servo-remote-control-servo-motor-for-sale-metro-hobbies/products/savox-super-speed-metal-gear-micro-digital-ser" }],
    source: "https://servodatabase.com/servo/savox/sh-0264mg",
    notes: ["Mounting tab height, hole spacing and the spline offset are not published: measure one before printing the mounts.", "Screw it down through the tabs with the M2 screws in its bag, or M2 x 10 pan heads and nuts."],
  },
  {
    id: "mg90d",
    kind: "servo",
    name: "MG90D high-torque metal-gear micro servo (Adafruit 1143)",
    maker: "Tower Pro",
    mpn: "MG90D",
    summary: "Digital micro servo with metal gears, an alloy middle case and two ball bearings on the output: 2.1 kg·cm and 0.1 s/60° at 4.8 V (2.4 kg·cm and 0.08 s at 6 V), 20-tooth spline, 22.8 x 12.2 x 28.5 mm over the spline, 13.4 g, a 250 mm brown, red and orange lead to a black 3-way servo plug. 1 to 2 ms pulses move it about 90°.",
    specs: { t_stall: kgcm(2.1), v_min: 4.8, v_max: 6, speed_s_per_60: 0.1, i_stall: 0.75, i_run: 0.15, mass_g: 13.4, range_deg: 180, frame_hz_max: 333, spline: "20T", bearings: 2 },
    pins: servoPins(4.8, 6, 0.15),
    // a 250 mm lead (Tower Pro, through HobbyKing's listing): brown, red and orange into a black 3-way servo plug
    conns: [servoLead(250)],
    // MG90-size case: spline 5.9 mm off the case centre, tabs 4.5 mm below the top face, holes 27.8 mm apart (assumed: measure yours)
    // The case as sold (Tower Pro's own, as in a buyer's photos): smoked glossy black top and bottom covers, the alloy
    // middle case anodised dark gunmetal (it is the motor's heat sink) with the tabs, Tower Pro's metallic pink sticker
    // on each side (MG90D in white on a black band, "Digi Servo" under it) and the bright 6061 output spline
    geom: { g: "servo", dims: { w: 22.8, d: 12.2, h: 22.7, flange_w: 32.3, flange_t: 2.5, flange_z: 4.5, shaft_x: 5.9, spline_d: 4.8 }, holes: [[-19.8, 0], [8, 0]], hole_d: 2.2, color: "#18191d", servo: { mid: "#2c2e33", mid_material: "Aluminum 6061", label: "#c2367f", text: "#f4f4f6", band: "#0f1012", sticker: "towerpro", sub: "Digi Servo", glossy: true, spline: "#d3d6db", spline_material: "Aluminum 6061" } },
    price_usd: 12.5,
    buy: [{ vendor: "Core Electronics (AU)", url: "https://core-electronics.com.au/micro-servo-high-torque-metal-gear.html" }, { vendor: "Adafruit", url: "https://www.adafruit.com/product/1143" }],
    source: "https://www.adafruit.com/product/1143",
    notes: [
      "Its two output ball bearings carry a side load on the spline, so a light arm or vane can sit straight on its horn with no bearings of its own.",
      "Tab height, hole spacing and the spline offset are the usual MG90 sizes, not published for this one: measure one before printing a mount.",
      "Screw it down through the tabs with the two screws in its bag. Digital: it takes up to about 333 Hz frames; drop to 50 Hz if one buzzes or runs warm.",
    ],
  },
  {
    id: "mg996r",
    kind: "servo",
    name: "MG996R metal-gear servo",
    generic: true,
    summary: "Standard-size servo, about 1.1 N·m stall at 6 V, 4.8 to 7.2 V, draws up to 2.5 A at stall.",
    specs: { t_stall: kgcm(11), v_min: 4.8, v_max: 7.2, speed_s_per_60: 0.14, i_stall: 2.5, i_run: 0.5, mass_g: 55, range_deg: 180 },
    pins: servoPins(4.8, 7.2, 0.5),
    geom: { g: "servo", dims: { w: 40.7, d: 19.7, h: 37, flange_w: 54, flange_t: 2.5, flange_z: 10, shaft_x: 10, spline_d: 5.8 }, holes: [[-34.75, 5], [-34.75, -5], [14.75, 5], [14.75, -5]], hole_d: 4.5, servo: { spline: "#c9ced6", spline_material: "Aluminum 6061" } },
    price_usd: 8,
    buy: [{ vendor: "Marketplace", search: "MG996R servo" }],
    notes: ["Clones vary a lot: test the torque before relying on it."],
  },
  {
    id: "ds3218",
    kind: "servo",
    name: "DSSERVO DS3218 20 kg digital servo",
    maker: "DSSERVO",
    summary: "Standard-size digital servo, about 2 N·m stall at 6.8 V, 4.8 to 6.8 V, metal gears, waterproof case.",
    specs: { t_stall: kgcm(21.5), v_min: 4.8, v_max: 6.8, speed_s_per_60: 0.14, i_stall: 2.7, i_run: 0.6, mass_g: 60, range_deg: 270 },
    pins: servoPins(4.8, 6.8, 0.6),
    geom: { g: "servo", dims: { w: 40, d: 20, h: 40.5, flange_w: 54.5, flange_t: 2.5, flange_z: 11, shaft_x: 10, spline_d: 5.9 }, holes: [[-34.75, 5], [-34.75, -5], [14.75, 5], [14.75, -5]], hole_d: 4.5, servo: { spline: "#c9ced6", spline_material: "Aluminum 6061" } },
    price_usd: 18,
    buy: [{ vendor: "Marketplace", search: "DS3218 20kg servo" }],
  },
  // DFRobot's standard-size digital servos, sold in Australia by Little Bird. The case is the usual
  // 40 x 20 x 40.5 mm DS3218 size with 25-tooth splines; tab holes and spline offset are the DS3218's
  // (not published for these: measure one before printing a mount).
  {
    id: "dfrobot_ser0063",
    kind: "servo",
    name: "DFRobot 20 kg·cm waterproof metal-gear digital servo, 180° (DF-SER0063)",
    maker: "DFRobot",
    mpn: "SER0063",
    summary: "Standard-size digital servo, 16.5 kg·cm stall at 6 V (20 at 7.4 V), 0.185 s/60° at 6 V, copper gears, ball bearings, 25-tooth spline, IP54, 5 to 8.4 V. 500 to 2500 µs pulses turn it 180°.",
    specs: { t_stall: kgcm(16.5), t_rated: kgcm(5.5), v_min: 5, v_max: 8.4, speed_s_per_60: 0.185, i_stall: 2.5, i_run: 0.3, mass_g: 62, range_deg: 180, spline: "25T", bearings: 2 },
    pins: servoPins(5, 8.4, 0.3),
    geom: { g: "servo", dims: { w: 40, d: 20, h: 40.5, flange_w: 54.5, flange_t: 2.5, flange_z: 11, shaft_x: 10, spline_d: 5.9 }, holes: [[-34.75, 5], [-34.75, -5], [14.75, 5], [14.75, -5]], hole_d: 4.5, color: "#16181c", servo: { spline: "#c9ced6", spline_material: "Aluminum 6061" } },
    price_usd: 18,
    buy: [{ vendor: "Little Bird Electronics (AU)", url: "https://littlebirdelectronics.com.au/products/high-torque-waterproof-metal-gear-digital-servo-20kg-180-ip54" }],
    source: "https://littlebirdelectronics.com.au/products/high-torque-waterproof-metal-gear-digital-servo-20kg-180-ip54",
    notes: ["Rated (continuous) torque is 5.5 kg·cm at 6 V: plan the holding load near that, and the stall torque only for short peaks.", "Case, tab holes and spline offset are taken as the DS3218's: measure one before printing a mount."],
  },
  {
    id: "dfrobot_ser0064",
    kind: "servo",
    name: "DFRobot 35 kg·cm waterproof metal-gear digital servo, 180° (DF-SER0064)",
    maker: "DFRobot",
    mpn: "SER0064",
    summary: "Standard-size digital servo, 28.8 kg·cm stall at 6 V (35.5 at 7.4 V), 0.238 s/60° at 6 V, 3.2 A stall at 6 V, metal gears, ball bearings, 25-tooth spline, IP54, 5 to 8.4 V. 500 to 2500 µs pulses turn it 180°.",
    specs: { t_stall: kgcm(28.8), t_rated: kgcm(9.5), v_min: 5, v_max: 8.4, speed_s_per_60: 0.238, i_stall: 3.2, i_run: 0.4, mass_g: 66, range_deg: 180, spline: "25T", bearings: 2 },
    pins: servoPins(5, 8.4, 0.4),
    geom: { g: "servo", dims: { w: 40, d: 20, h: 40.5, flange_w: 54.5, flange_t: 2.5, flange_z: 11, shaft_x: 10, spline_d: 5.9 }, holes: [[-34.75, 5], [-34.75, -5], [14.75, 5], [14.75, -5]], hole_d: 4.5, color: "#16181c", servo: { spline: "#c9ced6", spline_material: "Aluminum 6061" } },
    price_usd: 24,
    buy: [{ vendor: "Little Bird Electronics (AU)", url: "https://littlebirdelectronics.com.au/products/high-torque-waterproof-metal-gear-digital-servo-35kg-180-ip54" }],
    source: "https://littlebirdelectronics.com.au/products/high-torque-waterproof-metal-gear-digital-servo-35kg-180-ip54",
    notes: ["Rated (continuous) torque is 9.5 kg·cm at 6 V; stall draws 3.2 A, so its supply wires want 20 AWG.", "Case, tab holes and spline offset are taken as the DS3218's: measure one before printing a mount."],
  },
  {
    id: "actuonix_p16p_50_256",
    kind: "actuator",
    name: "Actuonix P16-P linear actuator, 50 mm stroke, 256:1, 12 V, with position feedback",
    maker: "Actuonix",
    mpn: "P16-50-256-12-P",
    summary: "Lead-screw linear actuator, 250 N at 2.5 mm/s (peak power), 300 N maximum, 4.8 mm/s unloaded, 12 V, 1 A stall, potentiometer feedback. Holds over 500 N unpowered.",
    specs: { v_rated: 12, f_max: 300, f_backdrive: 500, speed_mm_s: 2.5, speed_free_mm_s: 4.8, stroke: 50, i_stall: 1.0, i_free: 0.06, mass_g: 95, feedback: "potentiometer", ret_l: 97 },
    pins: [
      { id: "M_PLUS", label: "Motor V+ (pin 3, red)", type: "motor", v: 12, channel: "M", required: true },
      { id: "M_MINUS", label: "Motor V− (pin 4, black)", type: "motor", v: 12, channel: "M", required: true },
      pwrIn("FB_VCC", 0, 15, { label: "Feedback + (pin 5, yellow)", draw: 0.0005, required: false, note: "Connect to the controller's analog reference (5 V or 3.3 V)" }),
      { id: "FB_GND", type: "gnd", label: "Feedback − (pin 1, orange)" },
      { id: "FB", type: "analog_out", v: 5, vref: "FB_VCC", label: "Feedback wiper (pin 2, purple)" },
    ],
    geom: { g: "actuator", dims: { body_w: 20.6, body_d: 15.6, body_l: 80, rod_d: 6, stroke: 50, ret_l: 97 } },
    price_usd: 95,
    buy: [{ vendor: "Actuonix", url: "https://www.actuonix.com/p16-p" }, { vendor: "Marketplace", search: "Actuonix P16-P 50mm 256:1 12V" }],
    source: "https://www.actuonix.com/p16-p",
    notes: ["Needs a small DC motor driver and an analog pin: the firmware closes the position loop."],
  },
  {
    id: "actuonix_l16r_50_150",
    kind: "actuator",
    name: "Actuonix L16-R linear servo, 50 mm stroke, 150:1, 6 V",
    maker: "Actuonix",
    mpn: "L16-50-150-6-R",
    summary: "Miniature linear servo that takes an RC servo signal, 175 N at 4 mm/s, 200 N maximum, 6 V. Holds about 100 N unpowered.",
    specs: { v_rated: 6, f_max: 200, f_backdrive: 102, speed_mm_s: 4, stroke: 50, i_stall: 0.65, i_free: 0.08, mass_g: 56, ret_l: 118 },
    pins: [pwrIn("V_PLUS", 5, 7.4, { label: "Power (red)", draw: 0.3, vabs: 7.4 }), gnd("GND", "Ground (black)"), input("SIG", 6, 2.0, { label: "RC signal (white)", required: true })],
    geom: { g: "actuator", dims: { body_w: 18, body_d: 15, body_l: 96, rod_d: 4, stroke: 50, ret_l: 118 } },
    price_usd: 80,
    buy: [{ vendor: "Actuonix", url: "https://www.actuonix.com/l16-r" }, { vendor: "Marketplace", search: "Actuonix L16-R 50mm 150:1" }],
    source: "https://www.actuonix.com/l16-r",
  },

  // ---- frame, rails and screws ----
  {
    id: "vslot_2020",
    kind: "extrusion",
    name: "2020 V-slot aluminium extrusion",
    generic: true,
    summary: "20 × 20 mm aluminium profile with 6 mm slots and M5-tappable ends. Cut to length.",
    specs: { w: 20, h: 20, slot: 6, mass_g_per_m: 500, iyy_mm4: 7000, e_mpa: 69000 },
    pins: [],
    geom: { g: "extrusion", dims: { w: 20, h: 20, slot_w: 6.2, slot_d: 6, bore: 4.2 } },
    price_usd: 8,
    cut_to_length: true,
    price_per: "m",
    buy: [{ vendor: "OpenBuilds", url: "https://openbuildspartstore.com/v-slot-20x20-linear-rail/" }, { vendor: "Marketplace", search: "2020 V-slot aluminum extrusion" }],
    notes: ["Price is per metre. Most shops cut to length for a small fee: order the cut list lengths."],
  },
  {
    id: "vslot_2040",
    kind: "extrusion",
    name: "2040 V-slot aluminium extrusion",
    generic: true,
    summary: "20 × 40 mm aluminium profile with 6 mm slots. Cut to length.",
    specs: { w: 20, h: 40, slot: 6, mass_g_per_m: 900, iyy_mm4: 45000, e_mpa: 69000 },
    pins: [],
    geom: { g: "extrusion", dims: { w: 20, h: 40, slot_w: 6.2, slot_d: 6, bore: 4.2 } },
    price_usd: 12,
    cut_to_length: true,
    price_per: "m",
    buy: [{ vendor: "OpenBuilds", url: "https://openbuildspartstore.com/v-slot-20x40-linear-rail/" }, { vendor: "Marketplace", search: "2040 V-slot aluminum extrusion" }],
    notes: ["Price is per metre."],
  },
  {
    id: "mgn12h",
    kind: "rail",
    name: "MGN12H linear rail and carriage",
    generic: true,
    summary: "12 mm miniature linear guide with the long H carriage (M3 holes on 20 × 20 mm), about 3.7 kN dynamic load. Cut to length.",
    specs: { rail_w: 12, block_h: 13, block_w: 27, block_l: 45.4, c_dyn_n: 3720, c0_n: 5880, block_holes: "M3, 20 x 20", rail_holes: "M3, 25 mm pitch" },
    pins: [],
    geom: { g: "rail", dims: { rail_w: 12, rail_h: 8, block_w: 27, block_l: 45.4, block_h: 13, pitch: 25, block_hx: 20, block_hz: 20, rail_hole_d: 3.5 } },
    price_usd: 15,
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "MGN12H linear rail carriage" }],
    source: "https://damencnc.com/userdata/file/3455-3_HIWIN_MGN_and_MGW_Product_Catalog_2023.pdf",
    notes: ["Cheap rails ship dry or with packing grease: clean and grease the carriage before fitting."],
  },
  {
    id: "rod_8mm",
    kind: "rod",
    name: "8 mm hardened chrome linear rod",
    generic: true,
    summary: "8 mm h6 hardened rod for LM8UU bearings, or plain shafting. Cut to length.",
    specs: { d: 8 },
    pins: [],
    geom: { g: "rod", dims: { d: 8 } },
    price_usd: 6,
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "8mm hardened linear rod" }],
  },
  {
    id: "lm8uu",
    kind: "linear_bearing",
    name: "LM8UU linear ball bearing",
    generic: true,
    summary: "8 mm bore, 15 mm OD, 24 mm long linear bearing for 8 mm rods.",
    specs: { id: 8, od: 15, l: 24, c_dyn_n: 274 },
    pins: [],
    geom: { g: "linear_bearing", dims: { od: 15, id: 8, l: 24 } },
    price_usd: 1,
    buy: [{ vendor: "Marketplace", search: "LM8UU linear bearing" }],
  },
  {
    id: "lead_screw_t8x8",
    kind: "lead_screw",
    name: "T8 lead screw, 8 mm lead, with brass flange nut",
    generic: true,
    summary: "8 mm trapezoidal screw, 4 starts, 2 mm pitch, 8 mm travel per turn, brass nut with a 22 mm flange. Cut to length.",
    specs: { d: 8, lead: 8, starts: 4, pitch: 2, efficiency: 0.4, nut_flange_d: 22, nut_holes: "4 × 3.5 mm on 16 mm" },
    pins: [],
    geom: { g: "lead_screw", dims: { d: 8, nut_d: 10.2, nut_l: 15, flange_d: 22, flange_t: 3.5 }, holes: [[8, 0], [0, 8], [-8, 0], [0, -8]], hole_d: 3.5, color2: "#c9a24b" },
    price_usd: 8,
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "T8 lead screw 8mm lead brass nut" }],
  },
  {
    id: "coupler_5x8",
    kind: "coupler",
    name: "Flexible shaft coupler 5 mm to 8 mm (D19 L25)",
    generic: true,
    summary: "Aluminium beam coupler joining a 5 mm motor shaft to an 8 mm lead screw.",
    specs: { bore1: 5, bore2: 8, d: 19, l: 25 },
    pins: [],
    geom: { g: "coupler", dims: { d: 19, l: 25, bore1: 5, bore2: 8 } },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "flexible coupler 5mm 8mm D19 L25" }],
  },
  {
    id: "gt2_pulley_20t_5mm",
    kind: "pulley",
    name: "GT2 20-tooth pulley, 5 mm bore, 6 mm belt",
    generic: true,
    summary: "Timing pulley, 12.73 mm pitch diameter (40 mm of belt per turn), two grub screws.",
    specs: { teeth: 20, pitch: 2, pd: 12.73, bore: 5, belt_w: 6, mm_per_rev: 40 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 12.73, od: 16, w: 7, hub_d: 13, hub_l: 7, bore: 5 } },
    price_usd: 2,
    buy: [{ vendor: "Adafruit", url: "https://www.adafruit.com/product/1251" }, { vendor: "Marketplace", search: "GT2 20 tooth pulley 5mm bore 6mm belt" }],
  },
  {
    id: "gt2_idler_20t_5mm",
    kind: "pulley",
    name: "GT2 20-tooth idler, 5 mm bore, 6 mm belt",
    generic: true,
    summary: "Toothed idler pulley with bearings for a 5 mm axle.",
    specs: { teeth: 20, pd: 12.73, bore: 5, belt_w: 6 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 12.73, od: 18, w: 7, hub_d: 12, hub_l: 0.5, bore: 5 } },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "GT2 20 tooth idler 5mm bore toothed" }],
  },
  {
    id: "gt2_idler_smooth_5mm",
    kind: "pulley",
    name: "GT2 smooth idler, 5 mm bore, 6 mm belt",
    generic: true,
    summary: "Toothless idler with bearings for a 5 mm axle: a 12 mm running surface between 18 mm flanges. Runs on either face of the belt.",
    specs: { smooth: true, contact_d: 12, bore: 5, belt_w: 6 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 12, contact_d: 12, od: 18, w: 7, hub_d: 12, hub_l: 0.5, bore: 5 } },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "GT2 smooth idler pulley 5mm bore toothless 6mm" }],
  },
  {
    id: "gt2_pulley_20t_5mm_9mm",
    kind: "pulley",
    name: "GT2 20-tooth pulley, 5 mm bore, 9 mm belt",
    generic: true,
    summary: "Timing pulley for 9 mm GT2 belt, 12.73 mm pitch diameter (40 mm of belt per turn), two grub screws.",
    specs: { teeth: 20, pitch: 2, pd: 12.73, bore: 5, belt_w: 9, mm_per_rev: 40 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 12.73, od: 16, w: 10, hub_d: 13, hub_l: 7, bore: 5 } },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "GT2 20 tooth pulley 5mm bore 9mm belt" }],
  },
  {
    id: "gt2_idler_20t_5mm_9mm",
    kind: "pulley",
    name: "GT2 20-tooth idler, 5 mm bore, 9 mm belt",
    generic: true,
    summary: "Toothed idler for 9 mm GT2 belt, with bearings for a 5 mm axle.",
    specs: { teeth: 20, pd: 12.73, bore: 5, belt_w: 9 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 12.73, od: 18, w: 10, hub_d: 12, hub_l: 0.5, bore: 5 } },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "GT2 20 tooth idler 5mm bore 9mm belt" }],
  },
  {
    id: "gt2_pulley_60t_8mm",
    kind: "pulley",
    name: "GT2 60-tooth pulley, 8 mm bore, 6 mm belt",
    generic: true,
    summary: "Large timing pulley, 38.2 mm pitch diameter (120 mm of belt per turn): 3:1 with a 20-tooth pulley in a closed-loop reduction.",
    specs: { teeth: 60, pitch: 2, pd: 38.2, bore: 8, belt_w: 6, mm_per_rev: 120 },
    pins: [],
    geom: { g: "pulley", dims: { pd: 38.2, od: 42, w: 7, hub_d: 20, hub_l: 7, bore: 8 } },
    price_usd: 5,
    buy: [{ vendor: "Marketplace", search: "GT2 60 tooth pulley 8mm bore 6mm belt" }],
  },

  // ---- timing belts (lib.belt: the path round the pulleys sets the length) ----
  // Figures are typical for generic belts: mass from Gates' belt unit weights
  // (1.4 g/m per mm of width), stiffness from RepRap compliance measurements
  // on 6 mm belts, scaled by width, tooth rating from Gates' 2MGT tables
  // halved for generic belts, tension ranges from common printer practice.
  {
    id: "gt2_6mm",
    kind: "belt",
    name: "GT2 timing belt, 6 mm, glass fibre",
    generic: true,
    summary: "2 mm pitch neoprene belt with glass fibre cords, bought by the metre and clamped at both ends. The usual printer belt: 8.4 g/m, about 15 kN stiffness, 8 to 25 N installation tension.",
    specs: { pitch: 2, width: 6, thickness: 1.38, tooth_h: 0.75, pld: 0.254, mass_g_m: 8.4, ea_n: 15000, te_max_n: 90, t_min_n: 8, t_max_n: 25, t_nominal_n: 15, min_teeth: 12, core: "glass fibre" },
    pins: [],
    geom: { g: "belt", dims: {}, color: "#1b1d21", material: "Neoprene" },
    price_usd: 2,
    price_per: "m",
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "GT2 6mm timing belt glass fiber 5m" }],
    source: "https://reprap.org/wiki/Belt_Compliance_Measurement",
    notes: ["Clamp each end with the teeth meshed in a toothed slot or folded back on itself; zip ties alone slip.", "Keep it away from the hotend: neoprene softens above about 85 °C."],
  },
  {
    id: "gt2_9mm",
    kind: "belt",
    name: "GT2 timing belt, 9 mm, glass fibre",
    generic: true,
    summary: "Wider 2 mm pitch belt for stiffer, heavier axes: 12.6 g/m, about 22 kN stiffness, 12 to 38 N installation tension. Needs 9 mm pulleys.",
    specs: { pitch: 2, width: 9, thickness: 1.38, tooth_h: 0.75, pld: 0.254, mass_g_m: 12.6, ea_n: 22500, te_max_n: 150, t_min_n: 12, t_max_n: 38, t_nominal_n: 22, min_teeth: 12, core: "glass fibre" },
    pins: [],
    geom: { g: "belt", dims: {}, color: "#1b1d21", material: "Neoprene" },
    price_usd: 3,
    price_per: "m",
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "GT2 9mm timing belt glass fiber" }],
    source: "https://reprap.org/wiki/Belt_Compliance_Measurement",
  },
  {
    id: "gt2_6mm_steel",
    kind: "belt",
    name: "GT2 timing belt, 6 mm, steel core",
    generic: true,
    summary: "2 mm pitch polyurethane belt with steel cords: nearly three times as stiff as glass fibre (about 42 kN) but wants pulleys of 20 teeth or more.",
    specs: { pitch: 2, width: 6, thickness: 1.38, tooth_h: 0.75, pld: 0.254, mass_g_m: 10.5, ea_n: 42000, te_max_n: 90, t_min_n: 10, t_max_n: 30, t_nominal_n: 18, min_teeth: 20, core: "steel core" },
    pins: [],
    geom: { g: "belt", dims: {}, color: "#1e2024", material: "Neoprene" },
    price_usd: 3,
    price_per: "m",
    cut_to_length: true,
    buy: [{ vendor: "Marketplace", search: "GT2 6mm steel core PU timing belt" }],
    source: "https://reprap.org/wiki/Belt_Compliance_Measurement",
    notes: ["Steel cords crack on small pulleys and sharp bends: no folding the ends back, use toothed clamps."],
  },
  {
    id: "gt2_6mm_loop",
    kind: "belt",
    name: "GT2 closed-loop belt, 6 mm, glass fibre",
    generic: true,
    summary: "Endless 2 mm pitch belt for drives between pulleys (reductions, linked lead screws), sold in stock lengths from 100 to 1524 mm.",
    specs: { pitch: 2, width: 6, thickness: 1.38, tooth_h: 0.75, pld: 0.254, mass_g_m: 8.4, ea_n: 15000, te_max_n: 90, t_min_n: 8, t_max_n: 25, t_nominal_n: 15, min_teeth: 12, core: "glass fibre", closed: true },
    pins: [],
    geom: { g: "belt", dims: {}, color: "#1b1d21", material: "Neoprene" },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "GT2 closed loop timing belt 6mm" }],
    source: "https://reprap.org/wiki/Belt_Compliance_Measurement",
  },

  ...ROPES,

  // ---- printer heads, beds and fans ----
  {
    id: "e3d_v6_24v",
    kind: "hotend",
    name: "E3D V6 all-metal hotend, 24 V, 1.75 mm",
    maker: "E3D",
    summary: "All-metal hotend with a 16 mm groove mount, 24 V cartridge heater, 100k thermistor, up to about 285 °C. Needs a 30 mm heatsink fan.",
    specs: { v_heater: 24, heater_w: 30, max_temp_c: 285, filament: 1.75, nozzle: 0.4, max_flow_mm3_s: 15, thermistor: "100k NTC (Semitec 104NT-4-R025H42G)", klipper_sensor: "ATC Semitec 104NT-4-R025H42G" },
    pins: [port("HEATER", "heater2", "sink", { label: "Heater cartridge", v: 24, need_w: 30, required: true }), port("THERM", "therm2", "sink", { label: "Thermistor", required: true })],
    geom: { g: "hotend", dims: { nozzle_l: 5, block_w: 23, block_d: 16, block_h: 11.5, block_x: 4, break_l: 2.5, sink_d: 22.3, sink_l: 30.3, mount_d: 16, mount_l: 12.7, groove_d: 12, groove_h: 6, collar_top: 3.7 } },
    price_usd: 75,
    buy: [{ vendor: "E3D", url: "https://e3d-online.com/products/v6-all-metal-hotend" }, { vendor: "Marketplace", search: "E3D V6 all metal hotend 24V 1.75mm" }],
    source: "https://e3d-online.com/products/v6-all-metal-hotend",
    notes: ["Hot-tighten the nozzle at 285 °C before the first print.", "The heatsink fan must run whenever the hotend is above 50 °C."],
    tests: ["Run a PID tune at 220 °C (PID_CALIBRATE HEATER=extruder TARGET=220) and save it."],
  },
  {
    id: "bmg_clone",
    kind: "extruder",
    name: "Dual-drive BMG-style extruder (3:1)",
    generic: true,
    summary: "Geared dual-drive filament extruder, sold as 3:1 but really 50:17, about 415 steps/mm (Klipper: rotation_distance 22.68 with gear_ratio 50:17). Mounts on a NEMA 17 face.",
    specs: { ratio: 50 / 17, gear_ratio: "50:17", drive_gear_d: 7.22, rotation_distance: 22.68, filament: 1.75 },
    pins: [],
    geom: { g: "extruder", dims: { w: 42, d: 33, h: 46, fil_x: 6.2 } },
    price_usd: 18,
    buy: [{ vendor: "Bondtech (genuine)", url: "https://www.bondtech.se/product/bmg-extruder/" }, { vendor: "Marketplace", search: "BMG extruder dual drive 3:1" }],
    notes: ["Use a short NEMA 17 pancake motor to keep the toolhead light."],
    tests: ["Calibrate rotation_distance: mark 120 mm of filament, extrude 100 mm, measure what is left."],
  },
  {
    id: "heated_bed_235_24v",
    kind: "heated_bed",
    name: "235 × 235 mm aluminium heated bed, 24 V",
    generic: true,
    summary: "24 V heated bed with a 100k thermistor, about 220 W, 4 corner levelling holes. Fits Ender-3 style carriages.",
    specs: { w: 235, d: 235, t: 3, v: 24, power_w: 220, mass_g: 900, thermistor: "100k NTC (EPCOS 100K B57560G104F)", klipper_sensor: "EPCOS 100K B57560G104F", max_temp_c: 110 },
    pins: [port("HEATER", "heater2", "sink", { label: "Bed heater", v: 24, need_w: 220, required: true }), port("THERM", "therm2", "sink", { label: "Bed thermistor", required: true })],
    geom: { g: "plate", dims: { w: 235, d: 235, t: 3 }, holes: [[-85, -85], [-85, 85], [85, -85], [85, 85]], hole_d: 4.2, color: "#2a2d33" },
    price_usd: 30,
    buy: [{ vendor: "Marketplace", search: "235x235 24V heated bed aluminum Ender 3" }],
    notes: ["Measure the heater resistance before wiring: 24 V² ÷ R is the real power. Above 240 W the board's bed MOSFET is overloaded."],
    tests: ["Heat to 60 °C and check the time and the MOSFET temperature.", "Run PID_CALIBRATE HEATER=heater_bed TARGET=60."],
  },
  {
    id: "fan_3010_24v",
    kind: "fan",
    name: "30 × 30 × 10 mm axial fan, 24 V",
    generic: true,
    summary: "Hotend heatsink fan, 24 V, about 0.08 A.",
    specs: { size: 30, v: 24, i: 0.08 },
    pins: [port("PLUG", "fan2", "sink", { v: 24, need_a: 0.08, required: true })],
    geom: { g: "fan", dims: { size: 30, t: 10, hole_spacing: 24, hole_d: 3.2 } },
    price_usd: 4,
    buy: [{ vendor: "Marketplace", search: "3010 fan 24V" }],
  },
  {
    id: "fan_4010_24v",
    kind: "fan",
    name: "40 × 40 × 10 mm axial fan, 24 V",
    generic: true,
    summary: "Electronics or hotend fan, 24 V, about 0.1 A.",
    specs: { size: 40, v: 24, i: 0.1 },
    pins: [port("PLUG", "fan2", "sink", { v: 24, need_a: 0.1, required: true })],
    geom: { g: "fan", dims: { size: 40, t: 10, hole_spacing: 32, hole_d: 3.4 } },
    price_usd: 4,
    buy: [{ vendor: "Marketplace", search: "4010 fan 24V" }],
  },
  {
    id: "blower_5015_24v",
    kind: "fan",
    name: "5015 radial blower fan, 24 V",
    generic: true,
    summary: "Part-cooling blower, 50 × 50 × 15 mm, 24 V, about 0.15 A.",
    specs: { size: 50, v: 24, i: 0.15 },
    pins: [port("PLUG", "fan2", "sink", { v: 24, need_a: 0.15, required: true })],
    // its two mounting ears' holes, through the housing at opposite corners
    geom: { g: "box", dims: { w: 51, d: 51, h: 15, r: 6, hole_depth: 15.2 }, holes: [[20, -18], [-20, 18]], hole_d: 4.3, color: "#16191e" },
    price_usd: 5,
    buy: [{ vendor: "Marketplace", search: "5015 blower fan 24V" }],
  },

  // ---- seals ----
  {
    id: "seal_tc_50x65x8",
    kind: "seal",
    name: "TC double-lip oil seal 50 × 65 × 8 mm (NBR)",
    generic: true,
    summary: "Rotary shaft seal with a dust lip, 50 mm shaft, 65 mm housing bore, 8 mm wide.",
    specs: { id: 50, od: 65, w: 8, material: "NBR", max_speed_m_s: 10 },
    pins: [],
    geom: { g: "ring", dims: { od: 65, id: 50, l: 8 }, color: "#1b1d21", material: "ABS" },
    price_usd: 2,
    buy: [{ vendor: "Marketplace", search: "TC oil seal 50x65x8" }],
    notes: ["Fit the dust lip facing the sand. Grease the lips on assembly."],
  },
  {
    id: "seal_tc_60x80x8",
    kind: "seal",
    name: "TC double-lip oil seal 60 × 80 × 8 mm (NBR)",
    generic: true,
    summary: "Rotary shaft seal with a dust lip, 60 mm shaft, 80 mm housing bore, 8 mm wide.",
    specs: { id: 60, od: 80, w: 8, material: "NBR", max_speed_m_s: 10 },
    pins: [],
    geom: { g: "ring", dims: { od: 80, id: 60, l: 8 }, color: "#1b1d21", material: "ABS" },
    price_usd: 3,
    buy: [{ vendor: "Marketplace", search: "TC oil seal 60x80x8" }],
    notes: ["Fit the dust lip facing the sand. Grease the lips on assembly."],
  },
];
