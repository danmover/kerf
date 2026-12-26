// Messages between the UI thread and the geometry kernel worker.

import type { PartRecipe, Sel, V3, Xform } from "./recipe";
import type { MeshData, MeshQuality } from "./build";
import type { GeoQuery } from "../lang/values";
import type { ProcessProbe, ProcessResult } from "../mfg/types";
import type { PickMeasure, PickRef, ViewRequest, ViewResult } from "./drawing";
import type { PartInspection } from "./inspect";
import type { FaceCatalogue } from "../core/mates";
import type { ImportMeta } from "./imports";
import type { MeasureResult, SolidRecord } from "./core";
import type { StageRequest, StageResult } from "./stages";

export interface ExportItem {
  hash: string;
  xf: Xform[];
  name: string;
  color: string;
  /** lets the worker build the part if it has not yet */
  recipe?: PartRecipe;
  /** use the simple shape (its detailed build could not finish) */
  fast?: boolean;
}

export interface BuildItem {
  hash: string;
  recipe: PartRecipe;
  label: string;
}

export interface PlacedItem {
  id: string;
  name: string; // source block name (component or part)
  label: string;
  hash: string;
  xf: Xform[];
  removable: boolean;
  moving: boolean;
  density: number;
  /** excluded from pairwise solid booleans (gears: checked by tooth and envelope checks instead) */
  noInterference?: boolean;
  /** the part it is a piece of (split:): measured with its other pieces when the design names that part */
  of?: string;
}

export interface AccessProbe {
  id: string;
  headTop: V3;
  outward: V3;
  diameter: number;
  length: number;
}

export interface EnvelopeProbe {
  id: string;
  /** cylinder swept by a rotating part: start point, axis, diameter, length */
  at: V3;
  axis: V3;
  d: number;
  length: number;
  /** the hole through it: what passes through its bore (a still axle it turns on) is not in its way */
  bore?: number;
  /** ids that move with or mesh with this part (excluded) */
  exclude: string[];
}

export interface ChecksRequest {
  placed: PlacedItem[];
  queries: GeoQuery[];
  access: AccessProbe[];
  envelopes: EnvelopeProbe[];
  /** pairs that are intentionally in contact, e.g. meshing gears */
  ignorePairs: [string, string][];
}

/**
 * Two parts drawn no deeper into each other than this only touch, mm. It is less than any way of making a part can
 * hold, and it is how parts placed from rounded numbers (or sunk a hundredth into their seats to be sure they meet)
 * come out. How deep is the widest ball that fits in the overlap (overlapDepth.ts), not how much of it there is: a
 * film this thin over a large face is still a film, and a lug a millimetre into a wall is a clash however small.
 * (The geometry core proves films up to 0.012 mm, clash.rs FILM: those never reach the kernel.)
 */
export const TOUCH_DEPTH = 0.02;
export interface Interference {
  a: string;
  b: string;
  volume: number;
  /** how deep the two are into each other: the widest ball that fits in the overlap, mm (kernel/overlapDepth.ts) */
  depth: number;
  center: V3;
  mesh?: MeshData;
}

export interface ChecksResult {
  interferences: Interference[];
  geo: Record<string, number>;
  geoErrors: Record<string, string>;
  access: { id: string; blockedBy: string[] }[];
  envelopes: { id: string; hits: string[] }[];
  ms: number;
  /** what `ms` went on, ms each: placing the solids, overlaps, contacts, the requirements' queries, tool access, swept envelopes, loose pieces */
  steps?: Record<string, number>;
  pairsTested: number;
  /** parts (by geometry hash) made of more than one solid, with the smaller pieces in the part's own coordinates */
  pieces?: Record<string, { count: number; others: { volume: number; at: V3 }[] }>;
  /** pairs of parts whose surfaces touch (or cross), with which one holds the other up */
  contacts?: Contact[];
  /** each placed part's box in the assembly, by part id */
  boxes?: Record<string, [V3, V3]>;
  /**
   * How the overlap questions this check had to answer were settled: proved clear by the geometry core, proved to be
   * no more than a film, already known for the same two solids placed the same way, or put to the kernel's exact test.
   */
  settled?: { proved: number; film: number; reused: number; exact: number };
}

export interface Contact {
  a: string;
  b: string;
  /** a rests on b (b's surface faces up under it where they meet) */
  aOnB: boolean;
  bOnA: boolean;
}

export interface InspectRequest {
  hash: string;
  recipe: PartRecipe;
  label: string;
  /** an edge or face selection to list */
  sel?: Sel;
  selKind?: "edges" | "faces";
  /** a point in the part's own coordinates: report the face and edge there */
  at?: V3;
  /** with at: also list the edges round the face there, sampled, for projecting into a sketch */
  outline?: boolean;
  /** most items to list */
  limit?: number;
}

export interface InspectEdge {
  kind: string;
  length: number;
  mid: V3;
  radius?: number;
  convexity: string;
  features: string[];
}

export interface InspectFace {
  kind: string;
  center: V3;
  normal?: V3;
  features: string[];
}

/** An edge of a face, in the part's own coordinates: a line's two ends, five points along a circle or arc, or samples along anything else. */
export interface OutlineEdge {
  kind: "line" | "circle" | "other";
  pts: V3[];
}

export interface InspectResult {
  bbox: [V3, V3];
  volume: number;
  faces: number;
  edges: number;
  features: { name: string; kind: string; faces: number; root: number; tip: number }[];
  edgeStats: { convex: number; concave: number; smooth: number };
  selection?: { kind: "edges" | "faces"; count: number; edges?: InspectEdge[]; faces?: InspectFace[] };
  pick?: { edge?: InspectEdge & { distance: number }; face?: InspectFace & { distance: number }; selectors: string[]; outline?: OutlineEdge[] };
  ms: number;
}

export type ToWorker =
  | { type: "init" }
  /**
   * `record`: each part comes with its record, for another kernel to go on from. `keptOnly`: only the parts this worker
   * has, or can read back from an earlier session, are answered; the others are named in the answer's `missing`
   */
  | { type: "build"; jobId: number; items: BuildItem[]; quality: MeshQuality; record?: boolean; keptOnly?: boolean }
  /** a part another kernel has built, to be taken as if this one had */
  | { type: "adopt"; item: BuildItem; record: SolidRecord }
  | { type: "cancel"; jobId: number }
  | { type: "checks"; jobId: number; req: ChecksRequest }
  | { type: "export-step"; jobId: number; items: ExportItem[] }
  // `parts`: the parts the probes are of, built first where this worker does not have them (the detail worker, asked ahead of the kernel's own build)
  | { type: "process"; jobId: number; probes: ProcessProbe[]; parts?: BuildItem[] }
  | { type: "evict"; keep: string[] }
  | { type: "project"; jobId: number; req: ViewRequest }
  | { type: "pick-measure"; jobId: number; req: { a: PickRef; b?: PickRef } }
  | { type: "inspect"; jobId: number; hashes: string[] }
  /** built parts' flat and round faces, for mates */
  | { type: "faces"; jobId: number; hashes: string[] }
  /** named features, sharp edges and a selection of one part (for inspect_part) */
  | { type: "inspect-part"; jobId: number; req: InspectRequest }
  /** read a STEP file or a mesh (by the file's extension) and keep its bodies for "import" recipes; `analyse` false skips the hole search for a file analysed before */
  | { type: "import-step"; jobId: number; hash: string; file: string; data: ArrayBuffer; analyse: boolean }
  | { type: "drop-import"; hash: string }
  | { type: "measure"; jobId: number; a: { hash: string; xf: Xform[] }[]; b: { hash: string; xf: Xform[] }[] }
  /** one stage of a part built a step at a time, for the feature tree's pictures (stages.ts); waits behind other work */
  | { type: "stage"; jobId: number; req: StageRequest };

export type FromWorker =
  | { type: "ready"; ms: number }
  | { type: "init-error"; message: string }
  | { type: "part"; jobId: number; hash: string; quality: MeshQuality; mesh: MeshData; volume: number; bbox: [V3, V3]; ms: number; warnings?: string[]; record?: SolidRecord }
  | { type: "part-error"; jobId: number; hash: string; message: string }
  | { type: "built"; jobId: number; ms: number; built: number; cached: number; missing?: string[] }
  | { type: "checks"; jobId: number; result: ChecksResult }
  | { type: "checks-error"; jobId: number; message: string }
  | { type: "exported"; jobId: number; data: ArrayBuffer }
  | { type: "export-error"; jobId: number; message: string }
  | { type: "process"; jobId: number; results: ProcessResult[] }
  | { type: "process-error"; jobId: number; message: string }
  | { type: "projected"; jobId: number; result: ViewResult }
  | { type: "pick-measured"; jobId: number; result: PickMeasure }
  | { type: "job-error"; jobId: number; message: string }
  | { type: "inspected"; jobId: number; result: Record<string, PartInspection | { error: string }> }
  | { type: "faces"; jobId: number; result: Record<string, FaceCatalogue | { error: string }> }
  | { type: "imported"; jobId: number; hash: string; meta: ImportMeta }
  | { type: "import-error"; jobId: number; hash: string; message: string }
  | { type: "measured"; jobId: number; result: MeasureResult }
  | { type: "staged"; jobId: number; result: StageResult }
  | { type: "measure-error"; jobId: number; message: string }
  | { type: "part-inspected"; jobId: number; result: InspectResult }
  | { type: "inspect-part-error"; jobId: number; message: string }
  /** the worker started this job (jobs can run out of order: drawing projections wait behind urgent work) */
  | { type: "started"; jobId: number }
  /** WebAssembly trapped (out of memory, an abort): the worker must be replaced; hash is the part being built */
  | { type: "fatal"; jobId: number; hash?: string; message: string };
