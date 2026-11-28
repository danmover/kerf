// Ways into the 3D view besides the mouse (src/app/spaceMouse.ts, trackpad.ts, pen.ts, viewKeyMap.ts, regions.ts): a
// SpaceMouse's reports and the motion they ask for, telling a touchpad from a mouse wheel, a pen's pressure and
// eraser, the keys of a focused 3D view, and F6 between the window's regions.

import { describe, expect, it } from "vitest";
import { CAP_DEFAULTS, REST, driveFrom, isSpaceMouse, pressed, readReport, shape, type CapState } from "../src/app/spaceMouse";
import { WheelReader, looksLikeNotch, touchpadMove, touchpadSign } from "../src/app/trackpad";
import { nearLine, penAction, pressureWidth } from "../src/app/pen";
import { cyclePart, viewKeyAction } from "../src/app/viewKeyMap";
import { nextRegion } from "../src/app/regions";

const report = (...v: number[]) => {
  const d = new DataView(new ArrayBuffer(v.length * 2));
  v.forEach((x, i) => d.setInt16(i * 2, x, true));
  return d;
};
const rest: CapState = { axes: { ...REST }, buttons: 0 };

describe("SpaceMouse", () => {
  it("knows 3Dconnexion's caps, old and new, and nothing else of Logitech's", () => {
    expect(isSpaceMouse({ vendorId: 0x256f, productId: 0xc635 })).toBe(true);
    expect(isSpaceMouse({ vendorId: 0x046d, productId: 0xc626 })).toBe(true);
    expect(isSpaceMouse({ vendorId: 0x046d, productId: 0xc52b })).toBe(false);
    expect(isSpaceMouse({ vendorId: 0x1234, productId: 0xc626 })).toBe(false);
  });

  it("reads the push, the twist and the buttons from their reports", () => {
    let s = readReport(1, report(350, -175, 0), rest);
    expect(s.axes).toMatchObject({ tx: 1, ty: -0.5, tz: 0, rz: 0 });
    s = readReport(2, report(0, 0, 700), s);
    expect(s.axes).toMatchObject({ tx: 1, rz: 1 });
    // the newer wireless caps send all six in report 1
    s = readReport(1, report(0, 0, 35, 70, 0, -350), rest);
    expect(s.axes).toMatchObject({ tz: 0.1, rx: 0.2, rz: -1 });
    const b = new DataView(new Uint8Array([0b10, 0]).buffer);
    s = readReport(3, b, s);
    expect(s.buttons).toBe(2);
    expect(pressed(0b01, 0b11)).toBe(0b10);
    expect(readReport(7, report(1, 2, 3), s)).toBe(s);
  });

  it("ignores a cap at rest, and is gentle near the middle", () => {
    expect(shape(0.03)).toBe(0);
    expect(shape(1)).toBe(1);
    expect(shape(-1)).toBe(-1);
    expect(shape(0.5)).toBeGreaterThan(0);
    expect(shape(0.5)).toBeLessThan(0.5);
    expect(driveFrom({ ...REST, tx: 0.02 })).toBeNull();
  });

  it("moves the model the way the cap goes", () => {
    const right = driveFrom({ ...REST, tx: 1 })!;
    expect(right.panX).toBeGreaterThan(0);
    const down = driveFrom({ ...REST, tz: 1 })!;
    expect(down.panY).toBeLessThan(0);
    const closer = driveFrom({ ...REST, ty: 1 })!;
    expect(closer.zoom).toBeGreaterThan(0);
    // a clockwise twist turns the model clockwise (a drag to the left); tipping it towards you tips the model's top towards you
    expect(driveFrom({ ...REST, rz: 1 })!.yaw).toBeLessThan(0);
    expect(driveFrom({ ...REST, rx: 1 })!.pitch).toBeGreaterThan(0);
    // turning only, the other way, and faster
    expect(driveFrom({ ...REST, tx: 1 }, { ...CAP_DEFAULTS, turnOnly: true })).toBeNull();
    expect(driveFrom({ ...REST, rz: 1 }, { ...CAP_DEFAULTS, flipTurn: true })!.yaw).toBeGreaterThan(0);
    expect(driveFrom({ ...REST, rz: 1 }, { ...CAP_DEFAULTS, speed: 2 })!.yaw).toBeCloseTo(2 * driveFrom({ ...REST, rz: 1 })!.yaw);
  });
});

const wheel = (deltaX: number, deltaY: number, timeStamp: number, more: Partial<{ deltaMode: number; ctrlKey: boolean; wheelDeltaY: number; shiftKey: boolean }> = {}) => ({
  deltaX,
  deltaY,
  deltaMode: 0,
  ctrlKey: false,
  shiftKey: false,
  timeStamp,
  ...more,
});

describe("touchpads", () => {
  it("tells a touchpad by what only a touchpad does", () => {
    expect(touchpadSign(wheel(1.5, 3, 0))).toBe(true);
    expect(touchpadSign(wheel(0, 2, 0, { wheelDeltaY: -6 }))).toBe(true);
    expect(touchpadSign(wheel(0, 100, 0, { wheelDeltaY: -120 }))).toBe(false);
    expect(touchpadSign(wheel(0, 4.000244140625, 0, { wheelDeltaY: -12 }))).toBe(false);
    expect(touchpadSign(wheel(1, 1, 0, { ctrlKey: true }))).toBe(false);
  });

  it("knows a wheel's notch", () => {
    expect(looksLikeNotch(wheel(0, 100, 0))).toBe(true);
    expect(looksLikeNotch(wheel(0, -120, 0))).toBe(true);
    expect(looksLikeNotch(wheel(0, 8.00048828125, 0))).toBe(true);
    expect(looksLikeNotch(wheel(0, 3, 0, { deltaMode: 1 }))).toBe(true);
    expect(looksLikeNotch(wheel(0, 7.5, 0))).toBe(false);
    expect(looksLikeNotch(wheel(2, 7, 0))).toBe(false);
  });

  it("reads a gesture as a whole, and remembers a touchpad once it has shown itself", () => {
    const r = new WheelReader();
    // a mouse: notches stay the wheel
    expect(r.read(wheel(0, 100, 0))).toBe("mouse");
    expect(r.read(wheel(0, 100, 50))).toBe("mouse");
    // a touchpad gesture, starting straight then drifting sideways
    expect(r.read(wheel(0, 6, 1000))).toBe("mouse");
    expect(r.read(wheel(0.5, 6, 1010))).toBe("touchpad");
    expect(r.read(wheel(0, 6, 1020))).toBe("touchpad");
    // later: a straight touchpad swipe is the touchpad from the start, a wheel notch still the wheel
    expect(r.read(wheel(0, 5, 2000))).toBe("touchpad");
    expect(r.read(wheel(0, 100, 3000))).toBe("mouse");
    // a pinch is left to the zoom
    expect(r.read(wheel(0, 1.2, 4000, { ctrlKey: true }))).toBe("mouse");
  });

  it("turns or slides as set, following the fingers, and leaves pinches and wheels to the zoom", () => {
    expect(touchpadMove(wheel(4, -10, 0), "touchpad", "turn")).toEqual({ turn: true, dx: -4, dy: 10 });
    expect(touchpadMove(wheel(4, -10, 0, { shiftKey: true }), "touchpad", "turn")).toMatchObject({ turn: false });
    expect(touchpadMove(wheel(4, -10, 0), "touchpad", "pan")).toMatchObject({ turn: false });
    expect(touchpadMove(wheel(0, 0, 0, { shiftKey: true }) && wheel(9, 0, 0, { shiftKey: true }), "touchpad", "pan")).toEqual({ turn: true, dx: -0, dy: -9 });
    expect(touchpadMove(wheel(4, -10, 0), "mouse", "turn")).toBeNull();
    expect(touchpadMove(wheel(4, -10, 0), "touchpad", "off")).toBeNull();
    expect(touchpadMove(wheel(0, -1, 0, { ctrlKey: true }), "touchpad", "turn")).toBeNull();
  });
});

describe("pens", () => {
  const ev = (pointerType: string, button: number, buttons: number, pressure = 0.5, timeStamp = 1000) => ({ pointerType, button, buttons, pressure, timeStamp });

  it("draws with the tip, rubs out with the eraser or the barrel button, and ignores a resting palm", () => {
    expect(penAction(ev("pen", 0, 1), 0)).toBe("draw");
    expect(penAction(ev("pen", 5, 32), 0)).toBe("erase");
    expect(penAction(ev("pen", 2, 2), 0)).toBe("erase");
    expect(penAction(ev("mouse", 0, 1), 0)).toBe("draw");
    expect(penAction(ev("mouse", 2, 2), 0)).toBe("ignore");
    expect(penAction(ev("touch", 0, 1, 0.5, 1000), 800)).toBe("ignore");
    expect(penAction(ev("touch", 0, 1, 0.5, 3000), 800)).toBe("draw");
  });

  it("draws thin with a light touch and wider with a firm one", () => {
    expect(pressureWidth({ pointerType: "mouse", pressure: 0.5 })).toBe(1);
    expect(pressureWidth({ pointerType: "pen", pressure: 0.1 })).toBeLessThan(pressureWidth({ pointerType: "pen", pressure: 0.9 }));
    expect(pressureWidth({ pointerType: "pen", pressure: 0 })).toBe(1);
  });

  it("finds a mark under the eraser", () => {
    const line: [number, number][] = [
      [0, 0],
      [100, 0],
    ];
    expect(nearLine(line, 50, 4, 6)).toBe(true);
    expect(nearLine(line, 50, 9, 6)).toBe(false);
    expect(nearLine([[10, 10]], 13, 13, 6)).toBe(true);
  });
});

describe("the 3D view from the keyboard", () => {
  const key = (k: string, more: Partial<{ shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean; repeat: boolean }> = {}) => ({ key: k, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, repeat: false, ...more });

  it("turns with the arrows, slides with Shift, zooms with + and -", () => {
    expect(viewKeyAction(key("ArrowLeft"))).toEqual({ kind: "turn", yaw: -15, pitch: 0 });
    expect(viewKeyAction(key("ArrowDown", { repeat: true }))).toEqual({ kind: "turn", yaw: 0, pitch: 5 });
    expect(viewKeyAction(key("ArrowUp", { shiftKey: true }))).toEqual({ kind: "slide", x: 0, y: -0.1 });
    expect(viewKeyAction(key("+"))).toEqual({ kind: "zoom", steps: 1 });
    expect(viewKeyAction(key("="))).toEqual({ kind: "zoom", steps: 1 });
    expect(viewKeyAction(key("-"))).toEqual({ kind: "zoom", steps: -1 });
  });

  it("steps through parts, reaches the toolbar and the menu, and leaves Kerf's other keys alone", () => {
    expect(viewKeyAction(key("]"))).toEqual({ kind: "cycle", dir: 1 });
    expect(viewKeyAction(key("Enter"))).toEqual({ kind: "toolbar" });
    expect(viewKeyAction(key("F10", { shiftKey: true }))).toEqual({ kind: "menu" });
    expect(viewKeyAction(key("ContextMenu"))).toEqual({ kind: "menu" });
    expect(viewKeyAction(key("f"))).toBeNull();
    expect(viewKeyAction(key("ArrowLeft", { ctrlKey: true }))).toBeNull();
    expect(viewKeyAction(key("-", { ctrlKey: true }))).toBeNull();
  });

  it("goes round the parts showing", () => {
    expect(cyclePart(["a", "b", "c"], [], 1)).toBe("a");
    expect(cyclePart(["a", "b", "c"], [], -1)).toBe("c");
    expect(cyclePart(["a", "b", "c"], ["c"], 1)).toBe("a");
    expect(cyclePart(["a", "b", "c"], ["a"], -1)).toBe("c");
    expect(cyclePart(["a", "b", "c"], ["gone"], 1)).toBe("a");
    expect(cyclePart([], ["a"], 1)).toBeNull();
  });

  it("goes round the window's regions with F6", () => {
    expect(nextRegion(4, -1, 1)).toBe(0);
    expect(nextRegion(4, -1, -1)).toBe(3);
    expect(nextRegion(4, 3, 1)).toBe(0);
    expect(nextRegion(4, 0, -1)).toBe(3);
    expect(nextRegion(0, 0, 1)).toBe(-1);
  });
});
