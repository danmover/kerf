// Parts taken from their kept records (another session's, or another kernel's) answer every check as the ones built do,
// without the kernel building them again.

import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { evaluate } from "../src/lang/evaluator";
import { KernelCore, type SolidRecord } from "../src/kernel/core";
import { buildChecksRequest } from "../src/core/checks";
import { processProbes } from "../src/mfg/report";
import { userMachines } from "../src/mfg/userMachines";
import { hasDetail } from "../src/kernel/recipe";
import { measure } from "../src/kernel/drawing";
import { bytesOf } from "../src/kernel/solidStore";
import type { EvalPart, Model } from "../src/core/model";
import { initKernel } from "./helpers/kernel";

const unique = (m: Model): EvalPart[] => [...new Map(m.parts.map((p) => [p.hash, p])).values()];
const item = (p: EvalPart) => ({ hash: p.hash, recipe: p.recipe, label: p.label });

/** A design built by one kernel, and taken by another from the first one's records as a database hands them back. */
function twice(file: string) {
  const model = evaluate(readFileSync(file, "utf8"));
  const parts = unique(model);
  const built = new KernelCore();
  built.keepText = true;
  for (const p of parts) built.build(item(p), "preview");
  const records = new Map<string, SolidRecord>();
  for (const p of parts) {
    const rec = built.record(p.hash);
    expect(rec, p.label).not.toBeNull();
    records.set(p.hash, structuredClone(rec!));
  }
  const taken = new KernelCore();
  for (const p of parts) taken.adopt(item(p), records.get(p.hash)!);
  return { model, parts, built, taken, records };
}

const answers = (c: ReturnType<KernelCore["checks"]>) => {
  const { ms: _ms, steps: _steps, settled: _settled, ...rest } = c;
  return { ...rest, interferences: rest.interferences.map(({ mesh, ...i }) => ({ ...i, volume: +i.volume.toPrecision(9), depth: +i.depth.toPrecision(6), triangles: (mesh?.indices.length ?? 0) > 0 })) };
};

describe("parts taken from their records", () => {
  beforeAll(() => initKernel(), 60_000);

  for (const file of ["src/demos/reducer.kerf", "src/demos/shelf.kerf"])
    it(`gives ${file} the same checks as building it`, () => {
      const { model, parts, built, taken } = twice(file);
      const req = buildChecksRequest(model, new Set(parts.map((p) => p.hash)));
      const a = built.checks(req);
      // what the first kernel worked out exactly is kept too (checkMemory.ts)
      taken.recall(built.learnt());
      expect(answers(taken.checks(req))).toEqual(answers(a));
      // only the pairs that really overlap need the kernel's own solids
      expect(taken.remade).toBeLessThanOrEqual(2 * a.interferences.length + 2);
      const probes = processProbes(model, new Set(parts.map((p) => p.hash)), userMachines());
      const plain = (r: ReturnType<KernelCore["process"]>) => r.map(({ ms: _ms, ...x }) => x);
      // (the triangles a finding lights up can come in another order: a solid read back was never meshed coarsely)
      const said = (r: ReturnType<KernelCore["process"]>) => r.map((x) => [x.key, x.error, x.findings.map((f) => JSON.stringify(f, (_k, v) => (ArrayBuffer.isView(v) ? v.byteLength : typeof v === "number" ? +v.toPrecision(4) : v)))]);
      const pa = built.process(probes);
      expect(said(taken.process(probes))).toEqual(said(pa));
      // and with the answers kept, nothing is meshed for them either
      const third = new KernelCore();
      third.knowProcess(structuredClone(pa));
      expect(plain(third.process(probes, parts.map(item)))).toEqual(plain(pa));
      expect(parts.some((p) => third.has(p.hash))).toBe(false);
    }, 120_000);

  it("still knows a part's named features and meshes it finely", () => {
    const { parts, built, taken, records } = twice("src/demos/shelf.kerf");
    for (const p of parts) {
      const req = { ...item(p) };
      const strip = (r: ReturnType<KernelCore["inspectPart"]>) => JSON.stringify(r, (k, v) => (k === "ms" ? undefined : typeof v === "number" ? +v.toPrecision(8) : v));
      expect(strip(taken.inspectPart(req))).toBe(strip(built.inspectPart(req)));
      expect(taken.mesh(p.hash, "solve").indices.length).toBe(built.mesh(p.hash, "solve").indices.length);
      expect(bytesOf(records.get(p.hash)!)).toBeGreaterThan(1000);
    }
  }, 60_000);

  it("measures the face under the cursor, whatever face the kept mesh's id names here", () => {
    const { parts, built, taken, records } = twice("src/demos/bracket.kerf");
    for (const p of parts) {
      const { faceGroups, indices, positions } = records.get(p.hash)!.mesh;
      const groups = Array.from({ length: faceGroups!.length / 3 }, (_, i) => ({ start: faceGroups![3 * i], count: faceGroups![3 * i + 1], faceId: faceGroups![3 * i + 2] }));
      const ask = (core: KernelCore, id: number, point: [number, number, number]) => {
        const { a } = measure({ a: { hash: p.hash, xf: [], kind: "face", id, point } }, (h) => core.get(h)?.shape);
        return { type: a.type, area: +a.area!.toPrecision(8) };
      };
      groups.forEach((g, i) => {
        const tri = Math.floor(g.start / 3 + g.count / 6) * 3;
        const point = [0, 1, 2].map((k) => (positions[indices[tri] * 3 + k] + positions[indices[tri + 1] * 3 + k] + positions[indices[tri + 2] * 3 + k]) / 3) as [number, number, number];
        const right = ask(built, g.faceId, point);
        expect(ask(taken, g.faceId, point)).toEqual(right);
        // an address that names another face of this solid
        expect(ask(built, groups[(i + 1) % groups.length].faceId, point)).toEqual(right);
      });
    }
  }, 60_000);

  it("builds the part again when its text cannot be read", () => {
    const { parts, built, records } = twice("src/demos/shelf.kerf");
    const p = parts[0];
    const other = new KernelCore();
    const e = other.adopt(item(p), { ...records.get(p.hash)!, text: "not a solid" });
    expect(e.made).toBe(false);
    expect(e.shape.faces.length).toBe(built.get(p.hash)!.shape.faces.length);
    expect(e.made).toBe(true);
  }, 60_000);

  it("writes STEP from detailed solids that another kernel built", async () => {
    const src = `design "Studs"
part stud { body cylinder(d: 6, h: 12)
  add thread("M6", length: 10, at: (0, 0, 12)) }
part plate { body box(20, 20, 3) }`;
    const model = evaluate(src);
    expect(model.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const parts = unique(model);
    const items = parts.map((p) => ({ hash: p.hash, xf: p.xf, name: p.id, color: "#888888", recipe: p.recipe }));
    const own = new KernelCore();
    const other = new KernelCore();
    other.keepText = true;
    const taken = new KernelCore();
    for (const p of parts) {
      const detailed = other.build(item(p), "final");
      const rec = hasDetail(p.recipe) ? other.recordDetail(p.hash) : null;
      expect(!!rec).toBe(hasDetail(p.recipe));
      if (!rec) continue;
      expect(rec.volume).toBe(detailed.volume);
      expect(taken.adoptDetail(item(p), structuredClone(rec)).made).toBe(false);
      expect(taken.hasDetailed(p.hash)).toBe(true);
    }
    expect(parts.some((p) => hasDetail(p.recipe))).toBe(true);
    // (the date and the kernel's own counters aside, the same file)
    const step = async (c: KernelCore) => (await c.exportStep(items).text()).replace(/FILE_NAME\([^;]*;/, "");
    const [a, b] = [await step(own), await step(taken)];
    expect(b.length).toBeGreaterThan(20_000);
    const faces = (t: string) => t.match(/ADVANCED_FACE/g)!.length;
    expect(faces(b)).toBe(faces(a));
    expect(Math.abs(b.length - a.length) / a.length).toBeLessThan(0.01);
    // only the detailed solid was read back, and no solid was built again for it
    expect(taken.remade).toBe(1);
  }, 60_000);

  it("gives a record once, and only of what it built", () => {
    const { parts, built, taken } = twice("src/demos/shelf.kerf");
    expect(built.record(parts[0].hash)).toBeNull();
    expect(taken.record(parts[0].hash)).toBeNull();
    expect(new KernelCore().record("none")).toBeNull();
  }, 60_000);
});
