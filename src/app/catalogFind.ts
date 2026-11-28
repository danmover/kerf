// How the find palette knows a catalogue part: "Add" and its name, the kind of
// part and about what it costs, its id, maker and part number, and what people
// call that kind of part ("stepper motor", "power supply", "microcontroller"),
// so typing what a part is finds it as well as typing what it is called.

import type { CatalogKind, CatalogPart } from "../machine/types";
import type { Findable } from "./find";

/** What people call each kind of part, as whole names. */
const KIND_NAMES: Record<CatalogKind, string[]> = {
  controller: ["controller", "microcontroller", "mcu", "dev board", "development board"],
  host: ["computer", "single board computer", "sbc"],
  motor_driver: ["motor driver", "h bridge", "dc motor driver", "motor controller"],
  esc: ["esc", "speed controller", "electronic speed controller"],
  stepper_driver: ["stepper driver", "stepper motor driver", "stepstick"],
  gearmotor: ["gearmotor", "gear motor", "geared motor", "dc motor", "motor"],
  stepper: ["stepper", "stepper motor", "motor"],
  servo: ["servo", "servo motor", "rc servo", "motor"],
  bldc: ["brushless motor", "bldc", "motor"],
  actuator: ["actuator", "linear actuator"],
  battery: ["battery", "battery pack"],
  psu: ["power supply", "psu", "mains supply"],
  regulator: ["regulator", "voltage regulator", "buck converter", "step down converter", "dc dc converter", "bec"],
  switch: ["switch", "button", "push button"],
  fuse: ["fuse", "fuse holder"],
  connector: ["connector", "plug"],
  sensor: ["sensor"],
  hotend: ["hotend", "hot end"],
  extruder: ["extruder", "filament feeder"],
  heated_bed: ["heated bed", "heatbed", "print bed"],
  fan: ["fan", "blower", "cooling fan"],
  extrusion: ["extrusion", "aluminium extrusion", "aluminium profile", "t slot", "v slot"],
  rail: ["linear rail", "rail", "linear guide"],
  rod: ["rod", "linear rod", "smooth rod"],
  linear_bearing: ["linear bearing", "bushing"],
  lead_screw: ["lead screw", "leadscrew", "trapezoidal screw"],
  pulley: ["pulley", "idler"],
  belt: ["belt", "timing belt"],
  rope: ["rope", "wire rope", "cord"],
  coupler: ["coupler", "shaft coupler", "coupling"],
  seal: ["seal", "oil seal", "shaft seal"],
  led: ["led", "leds"],
  magnet: ["magnet"],
  coil: ["coil"],
  resistor: ["resistor"],
  capacitor: ["capacitor", "cap"],
  potentiometer: ["potentiometer", "pot"],
  diode: ["diode"],
  opamp: ["op amp", "opamp", "operational amplifier"],
  terminal: ["terminal block", "screw terminal"],
  header: ["header", "pin header"],
  jack: ["jack", "socket"],
  speaker: ["speaker"],
  amplifier: ["amplifier", "amp"],
  display: ["display", "screen"],
  knob: ["knob"],
  circuit_board: ["circuit board", "pcb"],
  propeller: ["propeller", "prop"],
  vtx: ["video transmitter", "vtx"],
  camera: ["camera"],
  antenna: ["antenna"],
  receiver: ["receiver", "radio receiver", "rx"],
  buzzer: ["buzzer", "beeper"],
};

const spaced = (s: string) => s.replace(/_/g, " ");

/** What a part is called as a kind of thing: a solar panel that powers a satellite is not a "power supply" to a person searching. */
function namesFor(p: CatalogPart): string[] {
  const text = `${p.name} ${p.summary}`;
  if (p.kind === "psu" && (/solar/i.test(text) || /\bpanel\b/i.test(p.name))) return ["solar panel", "solar cell", "solar array"];
  // the sensors hold other modules too (a radio, an imager): only a part that says it senses is called a sensor
  if (p.kind === "sensor" && !/\bsens(ors?|ing|es)\b/i.test(text)) return [];
  return KIND_NAMES[p.kind] ?? [spaced(p.kind)];
}

/** A catalogue part's title, detail line, other words and names in the find palette. */
export function catalogFindable(p: CatalogPart): Required<Omit<Findable, "group" | "boost">> {
  const kind = spaced(p.kind);
  const names = namesFor(p);
  const price = p.price_usd ? ` · about $${p.price_usd}${p.price_per === "m" ? " a metre" : ""}` : "";
  return {
    title: `Add ${p.name}`,
    detail: `${kind}${price} · ${firstSentence(p.summary)}`,
    keywords: `${spaced(p.id)} ${kind} ${names.join(" ")} ${p.maker ?? ""} ${p.mpn ?? ""} catalogue catalog buy add insert part`,
    names,
  };
}

/** The first sentence of a catalogue summary, for the line under a part's name. */
export function firstSentence(text: string): string {
  const m = /^(.{20,160}?[.;])(\s|$)/.exec(text);
  return m ? m[1].slice(0, -1) : text.length > 160 ? `${text.slice(0, 157)}…` : text;
}
