// A plain block that stands in for a bought motor, board or battery fails the report: the wiring, power and mounting
// checks cannot see it. The check reads what a part's label and name say it is, so a battery strap, a motor mount and a
// servo horn (named after the part they go with) must not be taken for the part itself, and a real stand-in must not
// slip through because its label goes on to say what comes with it.
import { describe, expect, it } from "vitest";
import { namedKind, standInKind } from "../src/core/completeChecks";
import { evaluate } from "../src/lang/evaluator";
import { readFileSync } from "node:fs";

const kind = (label: string) => namedKind(label)?.what;

describe("what a label says a part is", () => {
  // labels of the jet-vane rig's stand-in blocks, as its author wrote them
  it.each([
    ["XFLY-Model 64 mm 12-blade EDF with 2840-KV3200 motor (bought)", "brushless motor or ducted fan"],
    ["Servo 1: Savox SH-0264MG (bought)", "servo"],
    ["Adafruit ESP32 Feather V2 (bought)", "controller board"],
    ["Adafruit LSM6DSOX IMU, STEMMA QT (bought)", "sensor"],
    ["SparkFun HX711 load cell amplifier (bought)", "sensor"],
    ["SparkFun TAL221 500 g load cell (bought)", "sensor"],
    ["Hobbywing Skywalker 60A V2 ESC (bought)", "ESC"],
    ["Inline MAXI blade fuse holder with 50 A fuse (bought)", "fuse"],
    ["4S 5000 mAh 50C LiPo, XT90 (bought)", "battery"],
    ["Jaycar SP0786 latching e-stop, 1 NC + 1 NO (bought)", "switch"],
  ])("%s is a %s", (label, what) => expect(kind(label)).toBe(what));

  it.each([
    ["Tattu R-Line: 1550 mAh LiPo", "battery"],
    ["3S LiPo XT60", "battery"],
    ["18650 cell holder", "battery"],
    ["Battery pack with strap", "battery"],
    ["MG996R metal gear servo", "servo"],
    ["Servo MG996R metal gear", "servo"],
    ["Servo motor", "servo"],
    ["Stepper motor", "stepper motor"],
    ["NEMA 17 stepper 5 mm shaft", "stepper motor"],
    ["Brushless DC motor", "brushless motor or ducted fan"],
    ["Ducted fan", "brushless motor or ducted fan"],
    ["Motor 12 V 300 rpm long shaft", "motor"],
    ["Pololu 37D gearmotor with bracket", "motor"],
    ["Encoder motor", "motor"],
    ["Motor encoder", "sensor"],
    ["Limit switch", "sensor"],
    ["On/off switch", "switch"],
    ["Emergency stop", "switch"],
    ["SpeedyBee 4-in-1 ESC", "ESC"],
    ["Brushless ESC", "ESC"],
    ["Speed controller", "ESC"],
    ["Stepper motor driver", "motor driver"],
    ["DC motor driver", "motor driver"],
    ["TMC2209 driver", "motor driver"],
    ["Flight controller", "controller board"],
    ["PCB with ESP32", "controller board"],
    ["Arduino with motor shield", "controller board"],
    ["Battery connector", "connector"],
    ["Battery XT60 connector", "connector"],
    ["Motor fuse", "fuse"],
    ["Battery fan", "fan"],
    ["Buck converter", "power supply or regulator"],
    ["Drive unit: 12 V gearmotor with wheel", "motor"],
  ])("%s is a %s", (label, what) => expect(kind(label)).toBe(what));

  // things made to go with a bought part and named after it
  it.each([
    "Battery strap: 25 mm hook-and-loop",
    "Battery strap 25 mm",
    "Battery retention strap",
    "Strap for the battery",
    "Hook-and-loop strap, battery side",
    "Battery tray",
    "Battery door",
    "Motor mount",
    "Motor mounting plate",
    "Stepper motor NEMA 17 mount",
    "NEMA 17 bracket",
    "Motor shaft",
    "Motor pinion",
    "Servo horn",
    "Servo saver",
    "Servo holder",
    "Sensor bracket",
    "Encoder disc",
    "Fan guard",
    "Fan duct",
    "Switch plate",
    "Display bezel",
    "LCD cover",
    "ESC heatsink",
    "XT60 mount",
    "Servo extension lead",
    "Bracket that holds the motor",
    "Cover over the Arduino",
    "Top plate, sensor side",
    "Limit stop",
  ])("%s is not a bought part", (label) => expect(kind(label)).toBeUndefined());

  it("says nothing of a label that names no bought part", () => {
    for (const label of ["Base plate", "M3 standoff", "608 bearing", "GT2 belt 6 mm", "Carbon tube 16 mm", ""]) expect(kind(label)).toBeUndefined();
  });
});

describe("a plain part that stands in for a bought one", () => {
  const part = (name: string, label: string, material = "ABS") =>
    evaluate(`part ${name} {\n  label: "${label}"\n  material: "${material}"\n  process: false\n  body box(20, 20, 5)\n}\n`).parts[0];

  it("reads the label before the name", () => {
    expect(standInKind(part("strap_1", "Battery strap: 25 mm hook-and-loop", "Nylon"))).toBeUndefined();
    expect(standInKind(part("edf", "XFLY-Model 64 mm 12-blade unit (bought)"))?.what).toBe("brushless motor or ducted fan");
    expect(standInKind(part("battery", "Hook-and-loop strap"))).toBeUndefined();
  });

  it("falls back on the name when the label names nothing", () => {
    expect(standInKind(part("feather", "Adafruit board with headers (bought)"))?.what).toBe("controller board");
    expect(standInKind(part("motor_mount_l", "Left side, 3 mm"))).toBeUndefined();
    expect(standInKind(part("imu_plate", "Laser cut"))).toBeUndefined();
  });

  it("takes a bare circuit board for a controller, but not one named as something else", () => {
    expect(standInKind(part("board_1", "Main board (bought)", "FR4"))?.what).toBe("controller board");
    expect(standInKind(part("fan_guard", "Fan guard, 1.6 mm", "FR4"))).toBeUndefined();
  });

  it("leaves made parts alone", () => {
    const made = evaluate(`part motor {\n  label: "Motor"\n  material: "ABS"\n  body box(20, 20, 5)\n}\n`).parts[0];
    expect(standInKind(made)).toBeUndefined();
  });
});

describe("the robot dog", () => {
  it("has no stand-in blocks: its battery straps are straps", () => {
    const model = evaluate(readFileSync("bench/designs/robot-dog.kerf", "utf8"));
    const straps = model.parts.filter((p) => /^strap_/.test(p.name));
    expect(straps.length).toBe(2);
    expect(model.parts.filter((p) => standInKind(p)).map((p) => p.name)).toEqual([]);
  });
});
