// The picture tests' page (run.cjs opens it): a small scene of plain shapes in several materials, pictured under every
// lighting set, a ball of every material and finish, and copies faded back (x-ray, a focus's ghosts), each scored by
// FLIP against its reference picture in ./ref. Results go on window.__looks for the runner.
import * as THREE from "three";
import { SceneController, type DisplayState, type RenderSettings } from "../../src/ui/viewport/scene";
import { LIGHTING } from "../../src/ui/viewport/render/studio";
import { MATERIAL_LIST, FINISHES } from "../../src/library/materials";
import type { EvalPart } from "../../src/core/model";
import type { MeshEntry } from "../../src/core/engine";
import type { MeshData } from "../../src/kernel/build";
import { flip } from "./flip.mjs";

interface Result {
  name: string;
  /** FLIP mean against the reference; null with no reference yet */
  score: number | null;
  png: string;
  ms: number;
  /** what else the runner prints beside it */
  note?: string;
}

const out: { done: boolean; error?: string; results: Result[] } = { done: false, results: [] };
(window as unknown as { __looks: typeof out }).__looks = out;

/** A three.js shape as the kernel would hand it over: triangles, normals and its sharp edges. */
function meshData(g: THREE.BufferGeometry, at: THREE.Matrix4): MeshData {
  g.applyMatrix4(at);
  const pos = g.getAttribute("position").array as Float32Array;
  const nrm = g.getAttribute("normal").array as Float32Array;
  const idx = g.index ? Uint32Array.from(g.index.array) : Uint32Array.from({ length: pos.length / 3 }, (_, i) => i);
  const edges = new THREE.EdgesGeometry(g, 30).getAttribute("position").array as Float32Array;
  return { positions: Float32Array.from(pos), normals: Float32Array.from(nrm), indices: idx, edges: Float32Array.from(edges) };
}

const SHAPES: { id: string; material: string; finish?: string; color: string; geo: () => THREE.BufferGeometry; at: [number, number, number]; turn?: [number, number, number] }[] = [
  { id: "ball", material: "Stainless 304", finish: "polished", color: "#c8ccd0", geo: () => new THREE.SphereGeometry(12, 64, 32), at: [-32, 0, 12] },
  { id: "block", material: "PLA", finish: "printed", color: "#d23c2c", geo: () => new THREE.BoxGeometry(24, 24, 24), at: [0, 0, 12] },
  { id: "post", material: "Aluminum 6061", finish: "anodized", color: "#2a6fd0", geo: () => new THREE.CylinderGeometry(10, 10, 30, 64), at: [32, 0, 15], turn: [Math.PI / 2, 0, 0] },
  { id: "ring", material: "TPU", finish: "matte", color: "#222222", geo: () => new THREE.TorusGeometry(10, 3.5, 32, 96), at: [-50, 30, 3.5] },
  { id: "plank", material: "Wood", finish: "varnished", color: "#b07a45", geo: () => new THREE.BoxGeometry(56, 18, 5), at: [18, 34, 2.5] },
  { id: "lens", material: "Acrylic", finish: "clear", color: "#e8f0f4", geo: () => new THREE.CylinderGeometry(9, 9, 6, 64), at: [-2, -32, 3], turn: [Math.PI / 2, 0, 0] },
  { id: "board", material: "FR4", finish: "solder-mask", color: "#1d6b3a", geo: () => new THREE.BoxGeometry(30, 22, 1.6), at: [30, -32, 0.8] },
];

function scene(): { parts: EvalPart[]; meshes: Map<string, MeshEntry> } {
  const parts: EvalPart[] = [];
  const meshes = new Map<string, MeshEntry>();
  for (const s of SHAPES) {
    const m = new THREE.Matrix4().compose(new THREE.Vector3(...s.at), new THREE.Quaternion().setFromEuler(new THREE.Euler(...(s.turn ?? [0, 0, 0]))), new THREE.Vector3(1, 1, 1));
    const data = meshData(s.geo(), m);
    const box = new THREE.Box3().setFromArray(data.positions);
    const hash = `looks-${s.id}`;
    meshes.set(hash, { preview: data, display: data, volume: 1, bbox: [box.min.toArray(), box.max.toArray()], rev: 1 });
    const span = { start: 0, end: 0 };
    parts.push({ id: s.id, name: s.id, label: s.id, kind: "part", group: "", color: s.color, material: s.material, finish: s.finish, recipe: { ops: [] }, hash, xf: [], locked: false, hidden: false, removable: false, span, deps: [] } as unknown as EvalPart);
  }
  return { parts, meshes };
}

/** A PNG data URL as sRGB floats, with its size. */
async function pixels(url: string): Promise<{ w: number; h: number; rgb: Float32Array }> {
  const img = await createImageBitmap(await (await fetch(url)).blob());
  const c = document.createElement("canvas");
  c.width = img.width;
  c.height = img.height;
  const g = c.getContext("2d")!;
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const rgb = new Float32Array(c.width * c.height * 3);
  // the balls are drawn on nothing: score them over the page's own grey, as they are shown
  for (let i = 0, n = c.width * c.height; i < n; i++) {
    const a = d[i * 4 + 3] / 255;
    for (let k = 0; k < 3; k++) rgb[i * 3 + k] = (d[i * 4 + k] / 255) * a + 0.16 * (1 - a);
  }
  return { w: c.width, h: c.height, rgb };
}

async function score(name: string, png: string): Promise<number | null> {
  const res = await fetch(`./ref/${encodeURIComponent(name)}.png`, { cache: "no-store" });
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("image")) return null;
  const ref = await pixels(URL.createObjectURL(await res.blob()));
  const now = await pixels(png);
  if (ref.w !== now.w || ref.h !== now.h) return 1;
  return flip(ref.rgb, now.rgb, now.w, now.h).mean;
}

/** Rows of copies, spaced apart: four blocks, four posts, each row one shape. */
function copies(): { parts: EvalPart[]; meshes: Map<string, MeshEntry> } {
  const parts: EvalPart[] = [];
  const meshes = new Map<string, MeshEntry>();
  [SHAPES[1], SHAPES[2]].forEach((s, r) => {
    const hash = `copies-${s.id}`;
    const m = new THREE.Matrix4().compose(new THREE.Vector3(0, 0, s.at[2]), new THREE.Quaternion().setFromEuler(new THREE.Euler(...(s.turn ?? [0, 0, 0]))), new THREE.Vector3(1, 1, 1));
    const data = meshData(s.geo(), m);
    const box = new THREE.Box3().setFromArray(data.positions);
    meshes.set(hash, { preview: data, display: data, volume: 1, bbox: [box.min.toArray(), box.max.toArray()], rev: 1 });
    for (let i = 0; i < 4; i++) {
      const id = `${s.id}${i}`;
      const xf = [{ op: "translate", v: [-60 + i * 40, r * 45 - 20, 0] }];
      parts.push({ id, name: id, label: id, kind: "part", group: "", color: s.color, material: s.material, finish: s.finish, recipe: { ops: [] }, hash, xf, locked: false, hidden: false, removable: false, span: { start: 0, end: 0 }, deps: [] } as unknown as EvalPart);
    }
  });
  return { parts, meshes };
}

/**
 * Copies faded back (x-ray; a focus, whose other parts are ghosts; the wiring view fades parts so too): drawn with
 * each other, a lot to a draw, they look as they did when each was drawn on its own, as their references were.
 */
async function faded(view: HTMLElement, base: RenderSettings, add: (name: string, make: () => Promise<string>, note?: () => string) => Promise<void>) {
  const looks: [string, Partial<DisplayState>][] = [
    ["xray", { xray: true, selected: new Set(["block0"]) }],
    ["ghosts", { focus: new Set(["block0", "post3"]) }],
  ];
  const c = new SceneController(view);
  c.setRenderSettings(base);
  const plain: DisplayState = { hidden: new Set(), selected: new Set(), hovered: null, focus: new Set(), isolate: false, xray: false, edges: true, grid: true, reduceMotion: true };
  c.setDisplay(plain);
  const { parts, meshes } = copies();
  c.setParts(parts, meshes, { quiet: true });
  // the lots drawn, by how many parts each draws
  const lots = () => {
    const b = (c as unknown as { batches: Map<string, { b: { count: number } }> }).batches;
    const n = [...b.values()].map((e) => e.b.count).filter((x) => x > 0);
    return `drawn in lots of ${n.sort((x, y) => y - x).join(", ") || "none"}`;
  };
  try {
    for (const [name, d] of looks) {
      await add(
        `faded-${name}`,
        () => {
          c.setDisplay({ ...plain, ...d });
          return c.capture({ view: "iso", width: 320, height: 240, samples: 24 });
        },
        lots,
      );
    }
  } finally {
    c.dispose();
  }
}

async function run() {
  const view = document.getElementById("view")!;
  const c = new SceneController(view);
  const base = { lighting: "studio", lightAngle: 0, quality: "balanced" as const, photoreal: false, theme: "dark" as const, floorGloss: true, focusBlur: false };
  c.setRenderSettings(base);
  const { parts, meshes } = scene();
  c.setParts(parts, meshes, { quiet: true });
  const only = new URLSearchParams(location.search).get("only");
  const want = (name: string) => !only || name.includes(only);
  const add = async (name: string, make: () => Promise<string>, note?: () => string) => {
    if (!want(name)) return;
    const t0 = performance.now();
    const png = await make();
    out.results.push({ name, png, score: await score(name, png), ms: Math.round(performance.now() - t0), note: note?.() });
  };
  // every lighting set, the scene from the usual corner
  for (const l of LIGHTING) {
    c.setRenderSettings({ ...base, lighting: l.id });
    await add(`light-${l.id}`, () => c.capture({ view: "iso", width: 320, height: 240, samples: 24 }));
  }
  c.setRenderSettings(base);
  // every material in its usual finish, then every finish once
  const seen = new Set<string>();
  for (const m of MATERIAL_LIST) {
    const f = m.finishes[0];
    seen.add(f);
    await add(`material-${m.name}`, () => c.swatch(m.name, f, m.color, 96));
  }
  for (const f of Object.keys(FINISHES)) {
    if (seen.has(f)) continue;
    const m = MATERIAL_LIST.find((x) => x.finishes.includes(f));
    if (m) await add(`finish-${f}`, () => c.swatch(m.name, f, m.color, 96));
  }
  c.dispose();
  if (want("faded-")) await faded(view, base, add);
}

run()
  .catch((e) => {
    out.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  })
  .finally(() => {
    out.done = true;
  });
