// The cable router's runtime in the page: the worker is given one request at a time, a design that comes while it
// works waits (only the newest of those goes once it is free), and inputs routed a moment ago (an undo, a change
// tried and taken back) have their routes and checks at once.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluate } from "../src/lang/evaluator";
import { meshes } from "../src/core/engine";
import type { Model } from "../src/core/model";
import { updateHarness, useHarness, whenWiringChecked } from "../src/machine/harness/runtime";
import type { HarnessRouteRequest } from "../src/machine/harness/cables.worker";
import type { RouteInput } from "../src/machine/harness/route";

const design = (motorX: number) => `design "Motor through a driver"
component usb = lib.psu("usb_c_power_5v") { at: (-120, 0, 0) }
component ctrl = lib.controller("arduino_nano") { at: (0, 0, 0) }
component drv = lib.motor_driver("tb6612fng") { at: (100, 0, 0) }
component m = lib.gearmotor("tt_motor_48_6v") { at: (${motorX}, 0, 0) }
net V5: usb.VBUS, ctrl.V5, drv.VM, drv.VCC, drv.STBY { gauge: 22 }
net GND: usb.GND, ctrl.GND, drv.GND { gauge: 22 }
wire ctrl.D5 -> drv.PWMA { gauge: 24 }
wire drv.AO1 -> m.M_PLUS { gauge: 22 }
wire drv.AO2 -> m.M_MINUS { gauge: 22 }
`;

/** a worker that answers when told to, with a straight run for each cable, as the cable worker answers */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  sent: (HarnessRouteRequest & { input: RouteInput })[] = [];
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: HarnessRouteRequest & { input: RouteInput }) {
    this.sent.push(m);
  }
  answer() {
    const m = this.sent.shift()!;
    const wires = m.input.wires.map((w) => ({ id: w.id, points: [w.a.p, w.b.p], length: 1, through: 0, straight: false, r: w.d / 2 }));
    this.onmessage?.({ data: { id: m.id, ok: true, result: { wires, cell: 3, ms: 1, stages: {} }, plan: null, findings: null, mounts: [], splices: [] } });
  }
  terminate() {}
}

/** the design read, with a little box for each part as its built mesh */
function built(motorX: number): Model {
  const model = evaluate(design(motorX));
  const box = { positions: new Float32Array([-5, -5, -5, 5, -5, -5, 5, 5, -5, -5, 5, -5, -5, -5, 5, 5, -5, 5, 5, 5, 5, -5, 5, 5]), indices: new Uint32Array([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6]), normals: new Float32Array(24) };
  for (const p of model.parts) if (!meshes.has(p.hash)) meshes.set(p.hash, { preview: box, volume: 1000, bbox: [[-5, -5, -5], [5, 5, 5]] } as never);
  return model;
}

/** where the motor's leads were routed to, by the routes shown now */
const motorEnd = () => [...(useHarness.getState().routes?.values() ?? [])].map((r) => r.points[r.points.length - 1][0]).sort((a, b) => b - a)[0];

describe("cable runtime", () => {
  const was = (globalThis as { Worker?: unknown }).Worker;
  beforeAll(() => {
    (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  });
  afterAll(() => {
    (globalThis as { Worker?: unknown }).Worker = was;
  });

  it("sends only the newest design while the worker is busy, and an undo has its routes at once", async () => {
    const first = built(200);
    updateHarness(first);
    const w = FakeWorker.all[0];
    expect(w.sent).toHaveLength(1);
    expect(useHarness.getState().status).toBe("routing");

    // two edits while it routes the first: neither is sent yet
    updateHarness(built(210));
    const third = built(220);
    updateHarness(third);
    expect(w.sent).toHaveLength(1);

    // its answer is kept but not shown (the design moved on), and the newest design goes, not the one between
    w.answer();
    expect(useHarness.getState().status).toBe("routing");
    expect(w.sent).toHaveLength(1);
    w.answer();
    await whenWiringChecked(third, 2000);
    const st = useHarness.getState();
    expect(st.status).toBe("done");
    expect(st.checked).toBe(st.key);
    const at220 = motorEnd();

    // undone to the first design: its routes and checks without asking the worker
    const back = built(200);
    updateHarness(back);
    expect(w.sent).toHaveLength(0);
    expect(useHarness.getState().status).toBe("done");
    expect(motorEnd()).toBeLessThan(at220);
    await whenWiringChecked(back, 2000);
    expect(useHarness.getState().checked).toBe(useHarness.getState().key);
  });

  it("takes the answer in flight when the design comes back to its inputs before it is in", async () => {
    const a = built(230);
    updateHarness(a);
    const w = FakeWorker.all[0];
    expect(w.sent).toHaveLength(1);
    updateHarness(built(240));
    // back before the answer for 230 came: nothing more is sent, and that answer is the one shown
    const again = built(230);
    updateHarness(again);
    expect(w.sent).toHaveLength(1);
    w.answer();
    expect(w.sent).toHaveLength(0);
    await whenWiringChecked(again, 2000);
    expect(useHarness.getState().status).toBe("done");
    expect(useHarness.getState().checked).toBe(useHarness.getState().key);
  });
});
