// The CAD viewport scene: shared geometry per solid hash, realistic
// materials, studio lighting, selection, ghosting, section cuts, exploded
// views, gear motion, interference highlights and the animations between
// states. Frames are built by RenderPipeline and only rendered on demand:
// while the view is still, the image refines and then the GPU rests.

import * as THREE from "three";
import { during, noteWork, watchGl } from "../../app/stalls";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { turns, type EvalPart, type Motion } from "../../core/model";
import { driveAngle, motionPose } from "../../core/kinematics";
import { explodeOffsets, stepProgress, type ExplodePlan } from "../../core/explode";
import { ChainLinks } from "./chainLinks";
import { RopeLine } from "./ropeLine";
import { ropeLineAt } from "../../machine/ropes";
import type { RopeNode } from "../../machine/types";
import type { MeshEntry } from "../../core/engine";
import { inputLately, viewDrew, workWaiting } from "../../core/slices";
import { shotTurn, type ShotWaiting } from "./shotTurn";
import { closeEnough, pickMesh, threadPitch } from "./threadLod";
import { onRay, prepareRay, treesAhead } from "./fastPick";
import type { MeshData } from "../../kernel/build";
import type { Interference } from "../../kernel/protocol";
import { hasDetail, xformMatrix } from "../../kernel/recipe";
import type { ViewPreset } from "../../app/view";
import type { FilmLayout, FilmShot, FilmView } from "../../app/viewportApi";
import { buildShare } from "../../film/timeline";
import { appearanceFor, Detail, makeFor, processFinish, type Appearance } from "./render/appearance";
import { applyAppearance, applyMake, capMaterial, cutsOf, FILL_ENV, FILL_ON, LAMP_GLOSS, LOOK_TEXELS, partUniforms, patchEdgeMaterial, patchPartMaterial, plyLayout, SCREEN_AO, setBevelPixel, setFillIrradiance, setSeeThrough, writeLook, type PartUniforms } from "./render/partShader";
import { BevelBuilder, bevelGeometry, type BevelBands } from "./render/bevel";
import { byShader, CopyBatch, lookRows, MergedDecor, MergedOutlines, setGeometry, soloMesh, walkWhenMoved, withBevel } from "./render/batches";
import { ARRIVE_MS, DROP_LAND, arrivalKind, dropHeight, fillAt, fillAxis, screwLeft, screwTravel, traceAt, traceOrder } from "./arrival";
import { edgeSweep, editSweep, type Sweep } from "./editSweep";
import { RenderPipeline, SAMPLES, type Quality } from "./render/pipeline";
import { ChangeDepth } from "./render/changeDepth";
import { readPixelsLater } from "./render/readback";
import { ContactShadow } from "./render/contactShadow";
import { SkyMap } from "./render/skyMap";
import { StillShadows, type ShadowPass } from "./render/stillShadows";
import { FloorMirror, Ground, mirrorPlane, shadowCatcher } from "./render/ground";
import { StudioEnvironments, concentricDisc, dirFrom, fitShadowMap, halton, lampShapes, lampsPastBoxes, lightSteps, lightingPreset, lookPreset, panelDirection, setIrradianceMap, type LampShape, type LightingPreset } from "./render/studio";
import { LOOK_DEFAULTS, luminance, type LookPrefs } from "../../app/lighting";
import type { PhotoRenderer, PhotoPart, PhotoQuality, PhotoStage } from "./render/photoreal";
import { MOUSE_SCHEMES, sketchButtons, type MouseAction, type MouseScheme } from "../../app/mouse";
import { HOLD_MS as RADIAL_HOLD_MS, STILL as RADIAL_STILL } from "../../app/radial";
import { TOUCHPAD_TURN, WheelReader, touchpadMove, type TouchpadMode, type WheelLike } from "../../app/trackpad";
import type { Drive } from "../../app/spaceMouse";
import { MeasureOverlay } from "./measure";

const ACCENT = new THREE.Color("#6d8bff");
/** how long a finger or pen is held still to open the spot chat, ms */
const HOLD_MS = 550;
const HOVER = new THREE.Color("#a9bcff");
/** how far a pixel of drag on the view cube turns the camera, radians */
const ORBIT_PER_PX = 0.012;

/** Layers used to draw subsets of the parts (selection mask). */
const L_OPAQUE = 1;
const L_SEL = 2;
const L_HOVER = 3;
/** process marks, drawn again over the photoreal image (which has none of its own) */
const L_MARKS = 4;
/**
 * Parts drawn into the selection's mask on their own for a moment, while their outline fades: coming into or going
 * out of the selection, or hovered just before (set only while the mask is drawn, see renderMask).
 */
const L_FADING = 5;
/** the layers on which a part draws itself into the mask, not with its copies (syncBatches) */
const ALONE_IN_MASK = (1 << L_HOVER) | (1 << L_FADING);
/** the layers of a part at rest: drawn, and solid (neither selected nor hovered) */
const PLAIN_LAYERS = (1 << 0) | (1 << L_OPAQUE);
/** the layers a part faded back is drawn on: only as itself, on no solid's pass (see applyMaterial) */
const SEE_LAYERS = 1 << 0;
/**
 * What marks a lot of faded parts' key, before the strength they are faded to (plainKey). They are drawn at their
 * first copy's strength as it is now: parts fading to the same strength fade in step, as they all start together (a
 * look switched on, a selection isolated), and a lot of them is one draw while they fade as well as after.
 */
const SEE_KEY = "see";

/** How long copies drawn together are kept ready once none of them is at rest, ms (a hover ends, an effect plays out) */
const BATCH_KEEP_MS = 5000;
/**
 * The most parts a pose may move for each to draw itself while posed (plainKey): a part dragged by its handles, posed
 * frame after frame, drawn with its copies had every part sorted into its copies again each frame, and the outlines
 * and decorations drawn together dropped for as long as it moved (each lot's then drawn on its own).
 */
const POSED_ALONE = 24;
/** an overlay's mesh with at least this many triangles gets a pick tree while the view rests (restAhead) */
const OVERLAY_TREE_MIN = 200;
/** how long a frame may spend putting solids and their rounded edges together (withBevel), ms */
const TOGETHER_MS = 2;
/**
 * how soon the copies are sorted again once rounded edges came or were put together, ms: they come a mesh at a time
 * for seconds in a large assembly, and each would sort every part again
 */
const SORT_SOON_MS = 250;
/** how long the copies stay sorted before their outlines are drawn together (MergedOutlines), and how long a frame copies them for, ms */
const OUTLINES_AFTER_MS = 300;
const OUTLINES_STEP_MS = 2;

/** The outlines of the lots at rest drawn together (MergedOutlines): as a lot's own are, with nothing playing on them. */
function outlineMaterial(): THREE.LineBasicMaterial {
  const m = new THREE.LineBasicMaterial({ transparent: true, depthWrite: false });
  patchEdgeMaterial(m, partUniforms());
  return m;
}

/**
 * Which lots can share a material (scene's lotMaterials): those drawn with the same shader, as far as a part's look
 * changes it. Null for a look whose shader is its own (see-through glass, iridescence): such a lot keeps a material of
 * its own, as each lot did before.
 */
function lotFamily(m: THREE.MeshPhysicalMaterial): string | null {
  if (m.transmission > 0 || m.iridescence > 0 || m.dispersion > 0) return null;
  return `${m.vertexColors ? 1 : 0}${m.clearcoat > 0 ? 1 : 0}${m.sheen > 0 ? 1 : 0}${m.anisotropy > 0 ? 1 : 0}`;
}

/** A lot's material for parts faded back: see-through as each part's own is then (applyOpacity), as far as they are. */
function seeThroughLot(mat: THREE.MeshPhysicalMaterial, opacity: number) {
  mat.opacity = opacity;
  setSeeThrough(mat, true);
  mat.depthWrite = false;
}

/** A part placed as a mirror image of its mesh (a mirror in its placement): drawn the other way out (CopyBatch.flip). */
function mirrored(o: { group: THREE.Object3D; mesh: THREE.Object3D }): boolean {
  return o.group.matrix.determinant() * o.mesh.matrix.determinant() < 0;
}
/**
 * Parts smaller than this share of the design's size are left out of the floor's mirror image, with the boards'
 * components: at half the view's size and blurred, they are a pixel or two there, and each is a draw.
 */
const MIRROR_SMALL = 0.015;
/**
 * While the view moves, its floor's mirror image (half the view's size, softened) also leaves out whatever it would
 * show smaller than this across, px: a smudge there at most, each a draw every frame. Once the view stands still the
 * image is drawn again with them.
 */
const MIRROR_MOVING_PX = 4;
/** How many removed parts' materials are kept so their shaders stay compiled (see retire()). */
const RETIRED_MAX = 48;
/** frames in a row that may throw before the view counts as broken (about a third of a second) */
const FRAME_FAILS = 20;
/** frames in a row with nothing to do before the view stops asking for frames (see SceneController.sleep) */
const IDLE_FRAMES = 6;
/** and how often, asleep, it looks for something to do that nobody woke it for, ms */
const IDLE_CHECK_MS = 250;
/** How long a rebuilt part's new surfaces glow, and how long its lost ones take to dissolve, ms */
const CHANGE_MS = 1100;
const CHANGE_FADE_MS = 620;
/** A change that sweeps through its part: how long it shows, and how long its front takes to cross, ms */
const SWEEP_MS = 1350;
const SWEEP_FRONT_MS = 720;
/** Most parts one edit works a sweep out for from their edges (the rest show their change without one) */
const EDGE_SWEEPS_MAX = 4;
/** How long a check's result pulses on its parts, ms */
const PULSE_MS = 950;
/** How strongly the soft glow round a selected part tints what is next to it (0: none) */
const SELECT_GLOW = 0.6;
/**
 * How long a hover outline and a selection take to come in and go, ms (the plan: 80 to 150), and a new selection's
 * glow swelling once.
 */
const HOVER_IN_MS = 90;
const HOVER_OUT_MS = 130;
const SEL_IN_MS = 120;
const SEL_OUT_MS = 150;
const SEL_PULSE_MS = 450;
/** A change the camera goes to see: how long it takes to get there, stays, and comes back, ms */
const VISIT_GO_MS = 650;
const VISIT_STAY_MS = 1100;
const VISIT_BACK_MS = 800;

/** How far apart two meshes of one surface can lie, by the mesh's quality (src/kernel/build.ts meshes preview at 0.25 mm, the rest at 0.03). */
const meshTolerance = (geoKey: string) => (geoKey.endsWith(":preview") ? 0.25 : 0.03);
/** How many material-ball materials are kept */
const SWATCH_MATS_MAX = 96;
/** The picture is held this long (ms) for shaders being built before the page says so: most builds are quicker. */
const SHADERS_TOLD_AFTER = 400;
/** How long a picture drawn between frames waits for the view to come to rest, unless told otherwise, ms. */
const SHOT_PATIENCE_MS = 500;
/** The longest the view's picture goes without a sample while work done a piece at a time is waiting for the page's turn, ms. */
const SAMPLE_WAIT_MS = 250;
/**
 * A sample that makes a still picture finer and takes longer than this to draw (ms) waits until the person has not
 * pressed, clicked or typed for INPUT_QUIET_MS (see draw), as does one of a picture drawn between frames (stepShots).
 */
const SAMPLE_SLOW_MS = 12;
const INPUT_QUIET_MS = 300;
/**
 * While the pointer moves over the view, a hover may change at any frame, and is shown in the frame that follows:
 * that frame draws no sample making the picture finer, nor starts the picture again for rounded edges that came,
 * unless none was drawn for this long (ms). Each held a hover up by as long as a sample takes (see draw and frame).
 */
const POINTING_WAIT_MS = 250;
/**
 * While the model changes frame after frame (a design coming in, meshes arriving a few at a time, a part dragged), the
 * sky map is drawn again at most this often (ms), and once more when it has stood still as long (see beforeSample).
 */
const SKY_EVERY_MS = 300;
/**
 * While posed parts move (a drag, a motion played), no sample makes the picture finer until the pose has stood still
 * this long (ms): each would be thrown away at the next pose, and drew the lamps' maps whole first (its lamps stand
 * elsewhere), a mirror image and the sky map's floor too, most of a dragged frame on dan's PC (round s43). The parts a
 * person drags also leave the sky map as it was until they have stood still SKY_EVERY_MS (see beforeSample).
 */
const POSE_REST_MS = 120;
/**
 * Finer meshes come in place of a part's quick coarse first one a few at a time (for half a minute while the robot
 * dog opens): the stage, the shadows, the contact shadow and the sky map stay as drawn with the coarse ones until the
 * finer ones have stopped coming this long (ms), or have kept coming for FINER_MAX_MS (see frame).
 */
const FINER_QUIET_MS = 1500;
const FINER_MAX_MS = 6000;
/**
 * How far a part's quick first mesh may stand off its true shape (mm): the kernel's tolerance for it (meshShape). The
 * shadows drawn with it serve the finer mesh only where they are pushed off the surface (their normal bias) as far.
 */
const PREVIEW_OFF_MM = 0.25;
/** what the freeze record calls drawing a material ball */
const SWATCH_WORK = "3D view: a material swatch";

interface GeoEntry {
  mesh: THREE.BufferGeometry;
  edges: THREE.BufferGeometry;
  /** (first point, point count, edge id) per B-rep edge, for the order the outline draws in (see traceOrder) */
  edgeGroups?: Int32Array;
  users: number;
  /** its rounded-edge bands (render/bevel.ts), once found; null when it has none */
  bevel?: THREE.BufferGeometry | null;
  /**
   * the solid and its bands in one geometry, for the parts at rest to be drawn with in one draw (withBevel): made a
   * few a frame once the bands are found; null when it cannot be
   */
  together?: THREE.BufferGeometry | null;
}

interface Spring {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  /** time before which the spring holds still (staggered starts) */
  hold: number;
}

interface PartObj {
  id: string;
  part: EvalPart;
  group: THREE.Group;
  mesh: THREE.Mesh;
  cap: THREE.Mesh;
  edges: THREE.LineSegments;
  mat: THREE.MeshPhysicalMaterial;
  /** the planes that cut it now (the section, the one it draws itself in by), null when none: its material always has two (see cutsOf) */
  cuts: THREE.Plane[] | null;
  u: PartUniforms;
  cap$: ReturnType<typeof capMaterial>;
  edgeMat: THREE.LineBasicMaterial;
  geoKey: string;
  hash: string;
  look: Appearance;
  placement: THREE.Matrix4;
  /** local-space centre, for the explode direction */
  center: THREE.Vector3;
  explode: Spring;
  /** a new part made in place: its outline traces, then it fills along dir (world) from sMin to sMax */
  reveal: { t0: number; dur: number; sMin: number; sMax: number; dir: THREE.Vector3; plane: THREE.Plane } | null;
  /** a bought part dropping in, or a screw spinning down its thread (in assembly coordinates) */
  arrive: { t0: number; dur: number; kind: "drop" | "screw"; travel: number; axis: THREE.Vector3; pivot: THREE.Vector3; turns: number; landed: boolean } | null;
  /** dissolve in after a rebuild, or out on removal */
  dissolve: { t0: number; dur: number; out: boolean } | null;
  flash: { t0: number; dur: number } | null;
  /** rebuilt: its new surfaces glowing, told apart from the old ones by ChangeDepth; swept through it when it has a sweep (part frame) */
  change: { t0: number; dur: number; sweep: Sweep | null; ghost: Ghost } | null;
  /** a check's result landing on it */
  pulse: { t0: number; dur: number } | null;
  /** a ring of light running out from where it was clicked */
  ripple: { t0: number; dur: number; reach: number } | null;
  removing: boolean;
  opacity: number;
  opacityTarget: number;
  /** last state that affects the rendered image (for resetting the accumulation) */
  sig: string;
  decor: Decor | null;
  /** its rounded edges, drawn with its own material (a child of mesh, so it shows and hides with it) */
  bevel: THREE.Mesh | null;
  /** a chain's links, drawn in place of its solid while the motion preview is turned */
  links?: ChainLinks | null;
  /** a rope's line, drawn in place of its solid while what it runs on is away from where it is drawn */
  line?: RopeLine | null;
  /** what it shares with its copies while it is at rest (see plainKey), and what that was worked out from */
  bk?: { geoKey: string; look: Appearance; mx: number; my: number; vc: boolean; an: number; ed: boolean; bv: boolean; fl: boolean; see: number; lm: number; key: string };
  /** drawn together with its copies (render/batches.ts): its own draws are hidden meanwhile */
  batched?: boolean;
  /** placed at this count of the scene's (quietStamp) and settled there: passed over by animate until it changes */
  quiet?: number;
}

/** A rope as the 3D view needs it to draw it moving: its nodes, and the part each is (or is tied to). */
export interface RopeDraw {
  nodes: RopeNode[];
  /** the rope's diameter and its length from end to end, mm */
  d: number;
  length: number;
  /** by node: the id of the drum or sheave, or of the part a tied end is on */
  on: (string | undefined)[];
}

/** Detail drawn with a part in its own frame: a bought circuit board's components, copper and silkscreen. */
export interface PartDecoration {
  readonly object: THREE.Object3D;
  /** parts it draws in full, hidden (but still pickable) while it is shown: a board's coarse component boxes */
  readonly hides?: readonly string[];
  /** free what belongs to this one decoration (shared geometry and textures stay with its maker) */
  dispose(): void;
}

/**
 * Makes decorations: `key` names the decoration a part gets (null for none), so
 * it is made again only when that changes. `make` may return null while it is
 * still building one; the part keeps its old decoration and is asked again on
 * the next redecorate().
 */
export interface Decorator {
  key(part: EvalPart, surface?: PartSurface): string | null;
  make(part: EvalPart, surface?: PartSurface): PartDecoration | null;
}

/** The part's mesh as drawn (in its own frame), for decorations laid on its surface; `key` changes with it. */
export interface PartSurface {
  key: string;
  geometry: THREE.BufferGeometry;
}

/** A picture on its way that the page is not held for: drawn a sample at a time between the view's frames (see SceneController.captureBetweenFrames). */
interface Shot extends ShotWaiting {
  view: ViewPreset | "current";
  width: number;
  height: number;
  /** what is framed (the whole model when none) and from which side (the view's own when none) */
  box?: THREE.Box3;
  dir?: THREE.Vector3;
  samples: number;
  mime: string;
  quality: number;
  /** a later picture with the same key takes this one's place */
  key?: string;
  /** false once nobody wants the picture any more */
  wanted?: () => boolean;
  /** where it is drawn from; null until its first sample */
  cam: THREE.PerspectiveCamera | null;
  done: (url: string | null) => void;
}

interface Decor {
  d: PartDecoration;
  key: string;
  meshes: THREE.Mesh[];
  mats: THREE.Material[];
}

/** The previous geometry of a rebuilt part, dissolving away. */
interface Ghost {
  group: THREE.Group;
  mesh: THREE.Mesh;
  mat: THREE.MeshPhysicalMaterial;
  u: PartUniforms;
  edgeMat: THREE.LineBasicMaterial;
  edgeAlpha: number;
  geoKey: string;
  t0: number;
  /** how long it is kept, and how long it takes to dissolve (kept longer for the new mesh to test against) */
  dur: number;
  fade: number;
  /** only the surfaces the new mesh doesn't cover dissolve (see startChange) */
  change: boolean;
  /** they go as the change's front passes instead (see the part shader's uSweep) */
  sweep: boolean;
}

/** What is under a point on screen: the part, and the spot on it in the part's own frame and in the assembly. */
export interface Hit {
  id: string;
  /** in the part's own frame, before its placement */
  local: [number, number, number];
  /** in assembly coordinates, without explode or motion */
  point: [number, number, number];
  /** outward face normal, in assembly coordinates */
  normal: [number, number, number];
  /** the same normal in the part's own frame */
  localNormal: [number, number, number];
}

const tuple = (v: THREE.Vector3): [number, number, number] => [v.x, v.y, v.z];

/** Something an overlay draws under the pointer, and how far along the ray it is. */
export interface OverlayHit {
  distance: number;
}

/**
 * Something drawn on top of the model by another module (analysis results,
 * for example). The scene owns the render loop; an overlay only adds its
 * objects, says which parts it draws in their place, and animates on tick.
 * Overlays are drawn after the accumulated image, lit by a simple rig, and
 * hidden where the remaining opaque parts are in front of them.
 */
export interface SceneOverlay {
  readonly object: THREE.Object3D;
  /** part ids the overlay draws instead of the normal solids */
  readonly replaces: ReadonlySet<string>;
  /**
   * Make what is new to draw, as work done a little each frame: early in the frame, before it is looked over for the
   * shaders it is drawn with. A draw the shader gate first meets in the frame's drawing is left out of the frame, and
   * the frame drawn again whole: the picture started again, the shadows and the floor's shades with it (ShaderGate).
   */
  prepare?(now: number): void;
  /** advance animations; return true while more frames are needed */
  tick?(now: number, dt: number): boolean;
  /** work it does a little each frame is waiting (the view keeps drawing frames while it is) */
  busy?(): boolean;
  /** the section planes in use, or null */
  setClipping?(planes: THREE.Plane[] | null): void;
  /** jump to the end state of any animation, for a still image (an arrival carries on from where it was next frame) */
  still?(): void;
  /** a result still arriving (sweeping in, growing) jumps to its end; true when one was (Esc) */
  finishArrival?(): boolean;
  /** parts shown faded while the overlay is on (covers over what it draws), with their opacity; they can't be picked */
  readonly ghosts?: ReadonlyMap<string, number>;
  /** what the overlay draws along a ray, so a click or hover there goes to it rather than to a part behind */
  hitTest?(ray: THREE.Raycaster): OverlayHit | null;
  /** meshes its hit test casts rays at, to be given trees while the view rests (fastPick.treesAhead) */
  pickables?(): Iterable<THREE.Mesh>;
  /** where its handles show, as a box in CSS pixels from the view's top left (what floats on the view keeps clear) */
  screenExtent?(): { x0: number; y0: number; x1: number; y1: number } | null;
  /**
   * What it draws with now and then (handles appear when a part is picked), to be built by the card while the view
   * rests: drawn first when wanted, each new shader held that picture up 30 to 40 ms on dan's PC (ShaderGate)
   */
  ahead?(): THREE.Object3D | null;
  /** a click on the overlay's hit, or null for a click anywhere else */
  pick?(hit: OverlayHit | null, additive: boolean): void;
  /** the pointer is over the overlay's hit, or null when it is not */
  hover?(hit: OverlayHit | null): void;
}

export interface DisplayState {
  hidden: Set<string>;
  selected: Set<string>;
  hovered: string | null;
  focus: Set<string>;
  isolate: boolean;
  xray: boolean;
  edges: boolean;
  grid: boolean;
  reduceMotion: boolean;
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a === b || (a.size === b.size && [...a].every((x) => b.has(x)));

/**
 * Whether two poses put every part in the same place (setPose). A map or matrix handed on again may have been changed
 * in place: that is a new pose.
 */
function samePose(a: Map<string, [number, number, number] | THREE.Matrix4>, b: Map<string, [number, number, number] | THREE.Matrix4>): boolean {
  if (a === b || a.size !== b.size) return false;
  for (const [id, x] of a) {
    const y = b.get(id);
    if (y === undefined || x === y) return false;
    if (x instanceof THREE.Matrix4) {
      if (!(y instanceof THREE.Matrix4) || !x.equals(y)) return false;
    } else if (y instanceof THREE.Matrix4 || x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2]) return false;
  }
  return true;
}

/** Whether two poses (setPose) move the same parts. */
function sameParts(a: Map<string, unknown> | null, b: Map<string, unknown> | null): boolean {
  if (!a || !b) return a === b;
  if (a.size !== b.size) return false;
  for (const id of a.keys()) if (!b.has(id)) return false;
  return true;
}

/** Two displays that differ in nothing but what is hovered. */
function sameButHover(a: DisplayState, b: DisplayState): boolean {
  const flags = a.isolate === b.isolate && a.xray === b.xray && a.edges === b.edges && a.grid === b.grid && a.reduceMotion === b.reduceMotion;
  return flags && sameSet(a.hidden, b.hidden) && sameSet(a.selected, b.selected) && sameSet(a.focus, b.focus);
}

export interface RenderSettings {
  lighting: string;
  /** degrees the lighting is turned about the vertical axis */
  lightAngle: number;
  /** the person's own lighting on top of the set (app/lighting.ts); none: the set as it is */
  look?: LookPrefs;
  quality: Quality;
  /** path trace the view while it is still */
  photoreal: boolean;
  /** the app theme: a dark lighting set swaps to a pale backdrop in the light theme */
  theme?: "dark" | "light";
  /** the floor mirrors the model as much as the set's floor would (on unless false) */
  floorGloss?: boolean;
  /** once the view is still, the parts in front of and behind the selection soften a little (on unless false) */
  focusBlur?: boolean;
}

/** What the photoreal view is doing, for the viewport's status line. */
export interface PhotoStatus {
  state: "off" | "paused" | "waiting" | "preparing" | "rendering" | "done";
  /** why it is paused, as a line to show */
  reason?: string;
  samples: number;
  max: number;
}

const PHOTO_QUALITY: Record<Quality, (pixelRatio: number) => PhotoQuality> = {
  draft: () => ({ maxSamples: 96, scale: 0.5, bounces: 3 }),
  // trace at CSS pixels on high-density screens
  balanced: (pr) => ({ maxSamples: 512, scale: Math.min(1, 1 / pr), bounces: 5 }),
  high: () => ({ maxSamples: 2048, scale: 1, bounces: 8 }),
};
/** interactive samples drawn under the photoreal view before path tracing starts */
const PHOTO_PREVIEW = 8;
/** stillness before path tracing starts, ms */
const PHOTO_DELAY = 250;
/** samples by which the path traced image has fully replaced the interactive one (denoised, it is clean early) */
const PHOTO_TAKEOVER = 2;
/** longest the trace waits for a model to finish building, ms: detail builds can take a while, but one that stalls must not hold it for good */
const PHOTO_SETTLE_MAX = 60_000;
/** how long a path tracer turned off is kept ready (its shader compiled, its scene built), ms: turning photoreal back on meanwhile starts tracing at once */
const PHOTO_KEEP = 60_000;
/** how long the view rests before the path tracer is made ahead of time (see warmPhoto), ms */
const PHOTO_WARM_MS = 2_000;
/** how long after someone last switched photoreal on the view still makes its scene ready at rest (preparePhoto), ms */
const PHOTO_USER_MS = 30 * 86_400_000;
/** while the scene is made ready at rest, how often the view looks whether its BVH has come back from the workers, ms */
const PHOTO_PREPARE_POLL = 250;

/** Someone switched photoreal on lately on this computer: the view keeps it ready to start at once (preparePhoto). */
function photoUser(): boolean {
  try {
    const t = Number(localStorage.getItem("kerf.photoreal.used"));
    return t > 0 && Date.now() - t < PHOTO_USER_MS;
  } catch {
    return false;
  }
}

function notePhotoUse() {
  try {
    localStorage.setItem("kerf.photoreal.used", String(Date.now()));
  } catch {
    /* storage blocked */
  }
}

/**
 * The parts' shader passes two values flat, not blended across a triangle: the part's look row and its thread's code,
 * each the same at all three corners. WebGL takes a flat value from a triangle's last corner and Direct3D from its
 * first, so on Windows ANGLE sends every triangle through a geometry shader of its own to carry the last corner's
 * value over, which made the parts' draws cost by the triangle whatever the pixels (on dan's card ~4 ns each: 4.4 ms
 * of a moved part's 5 ms frame on the robot dog, round s47). With the values the same at every corner, taking the
 * first corner's (WEBGL_provoking_vertex) draws the same picture without it. False where the extension is missing.
 */
function firstCornerFlat(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  const ext = gl.getExtension("WEBGL_provoking_vertex") as { provokingVertexWEBGL(mode: number): void; FIRST_VERTEX_CONVENTION_WEBGL: number } | null;
  if (!ext) return false;
  ext.provokingVertexWEBGL(ext.FIRST_VERTEX_CONVENTION_WEBGL);
  return true;
}

/** The GPU is emulated on the CPU: fine for the interactive view, far too slow to path trace. */
function softwareRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    // for testing in a headless browser: localStorage["kerf.photoreal.software"] = "allow"
    if (localStorage.getItem("kerf.photoreal.software") === "allow") return false;
  } catch {
    /* storage blocked */
  }
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "");
  return /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render/i.test(name);
}

/** Temporary look shown while hovering a material in the picker. */
export interface AppearanceOverride {
  material: string;
  finish?: string;
  color: string;
}

const easeInOut = (k: number) => (k <= 0 ? 0 : k >= 1 ? 1 : k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

/** What of the view the panels over it cover, px from each side (setInsets). */
export interface Insets {
  l: number;
  r: number;
  t: number;
  b: number;
}
/** a view with nothing over it, framed as it always was */
const NO_INSETS: Insets = { l: 0, r: 0, t: 0, b: 0 };
/** how much of the room the panels leave a framed model fills */
const FREE_FILL = 0.88;

export class SceneController {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly controls: OrbitControls;
  private pipe: RenderPipeline;
  private envs: StudioEnvironments;
  private preset: LightingPreset = lightingPreset("studio");
  private render$: RenderSettings = { lighting: "studio", lightAngle: 0, quality: "balanced", photoreal: false };
  private photo: PhotoRenderer | null = null;
  /** how much of the frame is the path traced image (fades in) */
  private photoMix = 0;
  /** each part's look row for the photoreal view (photoParts), kept to be written over */
  private photoRows = new Map<string, Float32Array>();
  /** samples by which the path traced image has taken over (see PHOTO_TAKEOVER; open for comparing) */
  photoTakeover = PHOTO_TAKEOVER;
  private photoStatusKey = "";
  private photoStatusAt = 0;
  /** the photoreal view's state as of the last frame */
  private photoNow: PhotoStatus = { state: "off", samples: 0, max: 0 };
  /** an export needs at least this photoreal quality while it runs */
  private photoFloor: PhotoQuality | null = null;
  /** photoreal status changed (throttled) */
  onPhotoStatus: (s: PhotoStatus) => void = () => undefined;
  private photoLookOn = false;
  /** the path tracer's code is loading (it is only fetched when first used) */
  private photoLoading = false;
  private photoError = "";
  /** when photoreal was last turned off (ms): the path tracer is freed a while later */
  private photoOffAt = 0;
  /** the timer that makes the path tracer ahead of time at rest (warmPhoto), and then its scene (preparePhoto) */
  private photoWarm = 0;
  /** photoreal was switched on lately here: its scene is kept ready at rest (preparePhoto) */
  private photoUsed = photoUser();
  /** a scene made ready at rest waits while the view draws: it is built a slice at a time between frames otherwise */
  private photoHold = () => !this.asleep;
  /** the GPU is emulated in software (SwiftShader, llvmpipe): far too slow to path trace */
  private softwareGL = false;
  /** flat values come from a triangle's first corner (firstCornerFlat) */
  flatFirst = false;
  private sketching = false;
  /** process issues are marked on the parts; the traced image has no marks of its own */
  private processMarks = false;
  /** the view's camera seeing the process marks alone (see marksAhead) */
  private marksCam: THREE.PerspectiveCamera | null = null;
  /** when the model started building again (ms), or null once it has settled */
  private settlingSince: number | null = null;
  private photoHeld = false;
  private root = new THREE.Group();
  private overlay = new THREE.Scene();
  private interGroup = new THREE.Group();
  private parts = new Map<string, PartObj>();
  private ghosts: Ghost[] = [];
  /** copies of a part at rest, drawn together (render/batches.ts), by what they share */
  /**
   * Lots of copies drawn together, by what they share (plainKey). `row` is the lot's row of the looks' table when it
   * draws with a material it shares with other lots (`own` false, see lotMaterials).
   */
  private batches = new Map<string, { b: CopyBatch; mat: THREE.MeshPhysicalMaterial; edgeMat: THREE.LineBasicMaterial; edgePlanes: THREE.Plane[]; idle: number; row: number; own: boolean; see: number }>();
  /**
   * The materials lots share, one for each shader they are drawn with (lotFamily): a lot's look is its row of the
   * looks' table (LOOK_ROWS), and three.js sends a material's uniforms once for all the lots drawn with it.
   */
  private lotMaterials = new Map<string, { mat: THREE.MeshPhysicalMaterial; u: PartUniforms }>();
  private batchGroup = new THREE.Group();
  /** the parts at rest by what they share, gathered afresh each time (the lists are kept) */
  private batchWant = new Map<string, PartObj[]>();
  /** each part's key as last sorted, in the parts' order (kept to save making it) */
  private restKeys: (string | null)[] = [];
  /** something that decides which parts are drawn together has changed since they were last sorted (anything moving or playing sets it) */
  private batchesDirty = true;
  /** the parts drawn with their copies, as last sorted */
  private members: PartObj[] = [];
  /** what is hidden for the draw of the scene going on, and whether each was shown before (see syncBatches) */
  private hiddenNow: THREE.Object3D[] = [];
  private hiddenWas: boolean[] = [];
  /** the floor's mirror image is being drawn (it leaves the smallest things out) */
  private mirroring = false;
  /**
   * The scene's matrices were worked out for a draw of this sample a moment ago (the floor's mirror image), and
   * nothing has moved since: the sample's own draw takes them as they are instead of walking them all again.
   */
  private walkFresh = false;
  /**
   * Parts are placed again (animate) only when something they are placed by may have changed since: the count goes
   * up then, and a part placed at the count with nothing playing on it is passed over until it does.
   */
  private quietStamp = 0;
  private quietAngle = 0;
  /** meshes whose rounded edges were found, to be put together with them for the parts at rest (a few a frame) */
  private togetherDue: string[] = [];
  /** every lot's outlines in one draw, once the copies have been sorted a moment (outlinesAt) */
  private outlines = new MergedOutlines(this.batchGroup, outlineMaterial());
  /** the decorations of the parts at rest drawn together, once the copies have been sorted a moment (outlinesAt) */
  private decorTogether = new MergedDecor(this.batchGroup);
  /** the parts drawn with their copies whose decoration is all drawn with the others' (decorTogether), once it is whole */
  private decorAllTogether = new Set<PartObj>();
  private outlinesAt = 0;
  /** the selection's mask is being drawn: a hovered part draws itself, not with its copies (syncBatches) */
  private masking = false;
  /** the scene's lights, and for a pass of the selection's mask what it draws, placed already (see maskList) */
  private maskScene = Object.assign(new THREE.Scene(), { matrixAutoUpdate: false, matrixWorldAutoUpdate: false });
  /** the scene's lights, and while the dragged parts are drawn alone over a kept image of the rest, those parts
   * (placed already; see mirrorMoving) */
  private movingScene = Object.assign(new THREE.Scene(), { matrixAutoUpdate: false, matrixWorldAutoUpdate: false });
  /** counts each sky map drawn: what the parts are lit with changed (the floor's mirror image kept of them is old) */
  private skyDrawn = 0;
  private changeDepth: ChangeDepth | null = null;
  /** where the camera is drawing back to, to keep a design's arriving parts in view (see growView) */
  private growTo: { pos: THREE.Vector3; target: THREE.Vector3; at: number } | null = null;
  /** while Claude builds: the camera goes to see a change out of view and comes back (see visitChange) */
  private followChanges = false;
  private visit: { home: { pos: THREE.Vector3; target: THREE.Vector3 }; box: THREE.Box3; backAt: number; back: boolean } | null = null;
  /** depth of field on the selection (see focusLens), and the selection it was worked out for */
  private lens: { radius: number; focus: number } | null = null;
  private lensSel: ReadonlySet<string> | null = null;
  private geos = new Map<string, GeoEntry>();
  /** finds each refined mesh's rounded edges off the main thread */
  private bevels = new BevelBuilder((key, bands) => this.bevelReady(key, bands));
  private seenHashByPart = new Map<string, string>();
  /** the meshes the parts were last set from, for switching a part between its drawn and real threads */
  private lastMeshes: Map<string, MeshEntry> | null = null;
  /** parts the camera is close enough to that their real threads are shown */
  private closeUps = new Set<string>();
  /** when to look again at which parts are close (ms), once the camera has stopped; 0 when not due */
  private lodDue = 0;
  private grid: THREE.Mesh;
  private gridMat: THREE.ShaderMaterial;
  private ground: THREE.Mesh;
  /** soft darkening of the floor under the model, drawn again only when the model changes */
  private contact: ContactShadow;
  /** the sky the model hides from itself and the floor (skyMap.ts) */
  private sky: SkyMap;
  /**
   * Bumped whenever anything but the camera changes: each shadow-casting light redraws its map when the model changed
   * since it last drew it, or the light moved. While only the camera moves, the maps are reused.
   */
  private shadowStamp = 0;
  /**
   * Counts every change to how the parts that are not posed cast shadows (they moved, came or went, showed or hid,
   * a section moved): the lamps' maps of them kept while posed parts move are good while it stays (StillShadows).
   */
  private stillStamp = 0;
  private still!: StillShadows;
  /** the sample the scene is being drawn for (beforeSample) */
  private sampleNow = 0;
  /** the pointer moved over the view since the last frame (see POINTING_WAIT_MS) */
  private pointing = false;
  /** since when rounded edges that came wait for the pointer to rest (null: none waiting) */
  private edgesHeld: number | null = null;
  private groundMat: THREE.ShadowMaterial;
  /** each light's share of the light, for the shadow catcher (key first, then the casters) */
  private shadowWeights: { value: number[] };
  /** For each shadow-casting lamp (the key, then the casters), the share of its light at this sample that is its own, not its softbox's: partShader's LAMP_GLOSS. */
  private lampGloss = new THREE.Vector4(1, 1, 1, 1);
  /** Where each shadow-casting lamp's light comes from in the traced picture, the key's first (placeLight). */
  private lampShapes: LampShape[] = [];
  private key: THREE.DirectionalLight;
  private keyDir = new THREE.Vector3();
  /** the set's other shadow-casting lights (big softboxes, a window), and where each points from */
  private casters: THREE.DirectionalLight[] = [];
  private casterDirs: THREE.Vector3[] = [];
  /** a set's real ground (bench top, floor), and the model mirrored in a glossy floor */
  private groundLit: Ground;
  private mirror: FloorMirror;
  private mirrorPlane: { mesh: THREE.Mesh; fade: { value: THREE.Vector4 } };
  private floorZ = 0;
  private sectionFrame: THREE.LineLoop;
  private sectionFill: THREE.Mesh;
  private depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false });
  private maskMat = maskMaterial();
  /** the selection mask tested against the view's kept depth (see keptMask): no depth pass of every part each frame */
  private keptMaskU = { tViewDepth: { value: null as THREE.Texture | null }, uRes: { value: new THREE.Vector2(1, 1) }, uKind: { value: 0 }, uAmt: { value: 1 } };
  private keptMaskMat = keptMask(this.keptMaskU);
  private changedNow = true;
  /**
   * `changed` was set by anything but a new pose (setPose) since the last draw: a frame after a drag's move alone
   * places only the parts posed (animate) and looks over no parts for shaders (frame).
   */
  private changedElse = true;
  /** setPose is setting `changed` */
  private posing = false;
  /** something in the scene changed: restart the accumulation (and wake the view) */
  private get changed(): boolean {
    return this.changedNow;
  }
  private set changed(v: boolean) {
    this.changedNow = v;
    if (!v) this.changedElse = false;
    else if (!this.posing) this.changedElse = true;
    if (v) this.wake();
  }
  /** this frame, something in the scene moved or played (not the camera): set by animate */
  private sceneMoved = false;
  /** this frame, parts faded and nothing else of them changed: the picture starts again, the shadows as they are (animate) */
  private partsFading = false;
  /** this frame, only the camera moved: the picture so far is carried on into the new view (RenderPipeline.moved) */
  private viewOnly = false;
  /** a turning view carries its picture on (off: each frame of it starts afresh, as before) */
  taa = true;
  /** since when the picture has been held for shaders the card is building; null when it is not */
  private shadersHeld: number | null = null;
  /** a light set chosen and not in place yet, while the card builds what its maps are baked with: says true once it has */
  private lightingDue: (() => boolean) | null = null;
  /** a light set is in place: the first waits for the card like any other, and nothing is drawn before it */
  private lit = false;
  private shadersTold = false;
  private maskDirty = true;
  private composeNow = true;
  /**
   * The picture is to be composed again for a hover alone (setDisplay): the next frame draws nothing new, so it does
   * not look the scene over for shaders first, which on the robot dog is a walk of thousands of objects
   * (shadersBuilt).
   */
  private hoverOnly = false;
  /**
   * The parts' scene has been looked over for shaders since a part's material last changed (applyMaterial) or the
   * copies were sorted into new lots: a frame that only composes the picture again (an outline fading, an overlay's
   * handles or glow changing) looks over the overlays and the passes, not the parts, which on the robot dog is a
   * walk of thousands of objects, most frames while the pointer is over the parts. A draw met unbuilt all the same
   * is still left out of the frame and built (ShaderGate).
   */
  private partsLooked = false;
  /** the picture on screen is to be composed again (and the view woken) */
  private get needComposite(): boolean {
    return this.composeNow;
  }
  private set needComposite(v: boolean) {
    this.composeNow = v;
    if (v) this.wake();
  }
  private raf = 0;
  /** the frame loop, asleep when nothing is to be done (see sleep, wake) */
  private loop: (() => void) | null = null;
  private idleFrames = 0;
  private asleep = false;
  private nap = 0;
  /** the last frame's camera or scene moved */
  private frameMoving = true;
  private last = performance.now();
  private camAnim: { t0: number; dur: number; fromDir: THREE.Vector3; toDir: THREE.Vector3; fromDist: number; toDist: number; fromTarget: THREE.Vector3; toTarget: THREE.Vector3 } | null = null;
  /** a mouse wheel's notch still to zoom, in wheel pixels, and where the pointer was */
  private zoomGlide: { left: number; x: number; y: number } | null = null;
  /** the keys' turns (drag pixels) and slides (shares of the view's height) still to make, eased out over the next frames */
  private keyGlide: { yaw: number; pitch: number; x: number; y: number } | null = null;
  /** a SpaceMouse's motion per second while its cap is pushed (app/spaceMouse.ts) */
  private driving: Drive | null = null;
  /** what two fingers on a touchpad do (app/trackpad.ts), and what made each wheel event */
  private touchpad: TouchpadMode = "turn";
  private wheelReader = new WheelReader();
  /** the mouse scheme (see app/mouse) and which way the wheel zooms (-1: reversed) */
  private mouseScheme: MouseScheme = "kerf";
  /** holding the right button still opens the radial menu (Settings → Mouse and keys) */
  private radialHold = true;
  private wheelSign = 1;
  private display: DisplayState = { hidden: new Set(), selected: new Set(), hovered: null, focus: new Set(), isolate: false, xray: false, edges: true, grid: true, reduceMotion: false };
  private section = { on: false, axis: "x" as "x" | "y" | "z", t: 0.5, flip: false };
  /** animated section position: slides in from the edge when switched on */
  private sectionAnim = { t: 1, on: false, fade: 0 };
  private sectionPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
  private explodeAmt = 0;
  /** the explode amount on screen: eases to explodeAmt when the view is switched, so the parts come off step by step */
  private explodeShown = 0;
  private explodeTween: { from: number; to: number; t0: number; dur: number } | null = null;
  /** which way and in what order parts come off (core/explode.ts), made on first use after each model change */
  private explodePlanner: (() => ExplodePlan | null) | null = null;
  private plan: ExplodePlan | null = null;
  private planStale = true;
  /** parts to arrive when they are next shown (arriveWhenShown) */
  private coming = new Set<string>();
  private assembly: { t0: number; order: string[]; at: Map<string, number> } | null = null;
  private playing = false;
  private speed = 1;
  private angle = 0;
  private bounds = new THREE.Box3(new THREE.Vector3(-50, -50, 0), new THREE.Vector3(50, 50, 40));
  private hasFitted = false;
  private interferences: { obj: THREE.Mesh; id: string }[] = [];
  /** the focused check's ids (a finding grouped from several copies has one for each), or null */
  private focusCheck: Set<string> | null = null;
  private ro: ResizeObserver;
  /**
   * The view's size in CSS pixels as resize() last set it (the canvas is drawn at this size until the next): asking
   * the page for it (clientWidth) after the page has changed lays the whole page out again there and then, 7 ms of
   * letting go of a drag on the robot dog, where the selection's bar asks where the parts are.
   */
  private sizeSeen = { w: 1, h: 1 };
  private raycaster = new THREE.Raycaster();
  private swatchPipe: RenderPipeline | null = null;
  /** pictures being drawn a sample at a time between the view's frames, the first in the list first (see captureBetweenFrames) */
  private shots: Shot[] = [];
  private shotPipe: RenderPipeline | null = null;
  /** when the view's picture last got a sample, and a picture drawn between frames last got one */
  private sampledAt = 0;
  private shotAt = 0;
  /** how long the last sample of a picture drawn between frames took (ms): a slow one waits while the person clicks or types, as the view's own do */
  private shotMs = 0;
  /** how long the last sample that made the view's still picture finer took to draw (ms) */
  private finerMs = 0;
  /** when the model last changed (anything but the camera), whether that came hard on the heels of the change before */
  private modelChangedAt = -Infinity;
  private modelBurst = false;
  /** when the sky map's heights were last drawn, and whether they were left as they were for a model changing still */
  private skyAt = -Infinity;
  private skyOwed = false;
  /** when the pose last changed, and whether a person drags the posed parts (setPose) */
  private posedAt = -Infinity;
  private poseDragged = false;
  /** rounded edges arrived since the last frame (bevelReady) */
  private edgesCame = false;
  /** finer meshes came in place of coarser ones since the last frame, and nothing else changed (setParts) */
  private finerCame = false;
  /** since when the stage, the shadows, the contact shadow and the sky map were left as drawn with coarser meshes than the parts now have (null: they were not), and when finer ones last came */
  private coarseSince: number | null = null;
  private finerAt = 0;
  /** the camera the bevels' width and the floor's mirror were last set for (see beforeSample) */
  private viewOf: THREE.Camera | null = null;
  /** the floor's mirror image was drawn with shadows of the model as it was before: drawn again at the next sample */
  private mirrorOld = false;
  /** selection fill, faded out while materials are being chosen so parts show their true colour */
  private selFill = 1;
  private materialMode = false;
  private selKey = "";
  private hoverKey = "";
  /**
   * parts new to the selection, coming in, and parts taken out of it, going (drawn into the mask as strongly as they
   * show)
   */
  private selFresh = new Set<string>();
  private selIn = new Fade(1);
  private selOut = new Set<string>();
  private selGone = new Fade(0);
  /** the hovered part's outline coming in, and the part hovered before with its outline going */
  private hoverIn = new Fade(0);
  private hoverOut: string | null = null;
  private hoverGone = new Fade(0);
  /** when a new selection's glow swelled (ms), or -1 */
  private selPulseAt = -1;
  /**
   * Counts the changes to how parts are shown that the display does not hold (parts coming and going, overlays
   * standing in for parts, the photo look), and the count the whole display was last put on the parts at.
   */
  private lookEpoch = 0;
  private shownEpoch = -1;
  private overrides = new Map<string, AppearanceOverride>();
  private turntable = false;
  private lightDrag: { x: number; angle: number } | null = null;
  private swatchCache = new Map<string, string>();
  /** balls being drawn, by what they will be kept as, and the line they wait in */
  private swatchJobs = new Map<string, Promise<string>>();
  private swatchLine: Promise<unknown> = Promise.resolve();
  /** the material ball's scene, built once */
  private swatchStage: { scene: THREE.Scene; ball: THREE.Mesh; key: THREE.DirectionalLight; others: THREE.DirectionalLight[]; backdrop: THREE.Group; cam: THREE.PerspectiveCamera } | null = null;
  /** one ball material per look, kept so each look's shader compiles once */
  private swatchMats = new Map<string, THREE.MeshPhysicalMaterial>();
  /** materials of removed parts, kept unused so their compiled shaders stay ready */
  private retired: THREE.Material[] = [];
  private disposed = false;
  private measure = new MeasureOverlay();
  private overlays = new Set<SceneOverlay>();
  /** parts drawn by an overlay instead of as solids */
  private replaced = new Set<string>();
  private decorator: Decorator | null = null;
  private decorHiddenDirty = false;
  /** parts a decoration draws in full */
  private decorHidden = new Set<string>();
  /** parts an overlay shows faded */
  private ghosted = new Map<string, number>();
  /** lights for lit overlays: the studio lighting only reaches the accumulated scene */
  private overlayLights = new THREE.Group();
  private overlayKey = new THREE.DirectionalLight(0xffffff, 2.2);
  debugReason = "";
  onHover: (id: string | null) => void = () => undefined;
  onPick: (id: string | null, additive: boolean) => void = () => undefined;
  onDoublePick: (id: string | null) => void = () => undefined;
  /** a right-click without dragging: what is under the pointer, and where on screen */
  onContext: (hit: Hit | null, clientX: number, clientY: number) => void = () => undefined;
  /** the right button held still, or pressed with a mouse scheme whose right button does nothing else: the radial menu */
  onRadial: (hit: Hit | null, clientX: number, clientY: number) => void = () => undefined;
  /** a finger or pen held still on the view, in client pixels, and null when it lifts, moves or completes */
  onHold: (at: { x: number; y: number } | null) => void = () => undefined;
  onFirstFrame: () => void = () => undefined;
  /** the graphics card is building shaders the view needs, and the picture waits for them (true), or it has finished */
  onShaders: (building: boolean) => void = () => undefined;
  /** the graphics card reset and took the drawing context (true), or gave it back (false) */
  onContextChange: (lost: boolean) => void = () => undefined;
  /** frames keep failing to draw: the view is broken and needs replacing */
  onBroken: (e: Error) => void = () => undefined;
  /** the drawing context is gone until the browser gives it back */
  contextLost = false;
  /** frames that threw, in a row */
  private failedFrames = 0;
  /** the user turned the lighting by dragging with Alt held */
  onLightAngle: (deg: number) => void = () => undefined;
  /** the turntable stopped because the user took the camera */
  onTurntableStop: () => void = () => undefined;
  /** the camera turned (the view cube follows it) */
  onOrient: (q: THREE.Quaternion) => void = () => undefined;
  private orient = new THREE.Quaternion(NaN, NaN, NaN, NaN);
  private renderListeners = new Set<() => void>();
  /** until the user moves the camera, the first complete build re-frames the model */
  private autoFit = true;
  /** the camera is where the app put it (a fit, a preset), not where the person took it */
  private framedByApp = true;
  /** what the panels over the view cover, px from each side (setInsets), and their move from the sides before */
  private insets: Insets = NO_INSETS;
  private insetMove: { t0: number; dur: number; from: Insets; to: Insets } | null = null;

  constructor(private container: HTMLElement) {
    // (named for the list of shader builds, which says what each was asked for)
    this.scene.name = "the view";
    this.overlay.name = "the overlays";
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // tone mapping happens in the pipeline's composite pass
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.localClippingEnabled = true;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // while a few parts are dragged, the lamps' maps of the rest are kept and only the moving parts drawn into them
    this.still = new StillShadows(this.renderer);
    const shadows = this.renderer.shadowMap;
    // (three.js's pass walks the scene it is given as any object: the moving parts' own root, see StillShadows)
    const own = (shadows.render as unknown as ShadowPass).bind(shadows);
    shadows.render = (lights, scene, camera) => {
      const moving = scene === this.scene && camera === this.camera && shadows.enabled && (shadows.autoUpdate || shadows.needsUpdate) ? this.stillMoving() : null;
      if (moving) this.still.render(own, lights, scene, camera, moving, this.stillStamp);
      else own(lights, scene, camera);
    };
    this.renderer.autoClear = false;
    // opaque draws with one shader together (render/batches.ts)
    this.renderer.setOpaqueSort(byShader);
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.classList.add("vp-canvas");
    this.softwareGL = softwareRenderer(this.renderer.getContext());
    this.flatFirst = firstCornerFlat(this.renderer.getContext());
    // calls that wait for the graphics card (a shader compile, an image read back) are named in the freeze record
    watchGl(this.renderer.getContext());
    // a GPU that resets mid-trace must not be sent straight back into it
    this.renderer.domElement.addEventListener("webglcontextlost", () => {
      // dispose() gives the context back on purpose
      if (this.disposed) return;
      if (this.render$.photoreal && (this.photo || this.photoLoading)) this.photoError = "The graphics card reset during the photoreal render, so it stopped";
      // a path tracer kept ready while photoreal is off goes too
      if (this.photo) this.dropPhoto();
      this.contextLost = true;
      this.onContextChange(true);
    });
    // three.js gets the context back and uploads meshes and textures again, but
    // what was drawn into render targets is gone: draw the lighting again
    this.renderer.domElement.addEventListener("webglcontextrestored", () => {
      if (this.disposed) return;
      this.contextLost = false;
      // (a context given back starts with WebGL's own rule again)
      this.flatFirst = firstCornerFlat(this.renderer.getContext());
      this.contextRestored();
      this.onContextChange(false);
    });
    this.pipe = new RenderPipeline(this.renderer);
    this.pipe.look.selColor.copy(ACCENT);
    this.pipe.look.hoverColor.copy(HOVER);
    this.envs = new StudioEnvironments(this.renderer);

    this.camera = new THREE.PerspectiveCamera(32, 1, 0.5, 20000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(220, -260, 190);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.zoomToCursor = true;
    this.controls.screenSpacePanning = true;
    this.controls.autoRotateSpeed = 1.1;
    // a mouse wheel's notch zooms over a few frames instead of in one jump; a
    // trackpad's stream of small steps is smooth already and goes straight through
    container.addEventListener("wheel", (e) => this.glideWheel(e), { capture: true, passive: false });
    this.controls.addEventListener("start", () => this.takeCamera());

    this.key = this.shadowLight(2048);

    this.gridMat = gridMaterial();
    this.grid = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.gridMat);
    this.grid.renderOrder = -1;
    this.scene.add(this.grid);
    const catcher = shadowCatcher();
    this.groundMat = catcher.mat;
    this.shadowWeights = catcher.weights;
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.groundMat);
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);
    this.mirror = new FloorMirror(this.renderer);
    this.groundLit = new Ground(this.mirror);
    this.mirrorPlane = mirrorPlane(this.mirror);
    this.scene.add(this.groundLit.mesh, this.mirrorPlane.mesh);
    this.contact = new ContactShadow(this.renderer);
    this.scene.add(this.contact.mesh);
    this.sky = new SkyMap(this.renderer);

    this.scene.add(this.root);
    this.batchGroup.name = "copies drawn together";
    this.root.add(this.batchGroup);
    // Neither the scene nor the parts' root ever moves: the walk of matrices before each draw then works out again
    // only what moved (a part's group, flagged when it is placed) instead of every matrix in the scene, every draw.
    // A part's own pieces sit in its group as they are (see createPart).
    this.scene.matrixAutoUpdate = false;
    this.root.matrixAutoUpdate = false;
    this.batchGroup.matrixAutoUpdate = false;
    // the overlays' scene neither (the wiring's pieces, a thousand in a large design, are then left as they are)
    this.overlay.matrixAutoUpdate = false;
    // before every draw of the scene (the view, its mirror image, shadows, pictures between frames, films): which
    // parts are drawn with their copies, hidden from that draw; after it, shown again
    this.scene.onBeforeRender = () => {
      this.syncBatches();
      LAMP_GLOSS.value.copy(this.lampGloss);
    };
    this.scene.onAfterRender = () => {
      this.showHidden();
      LAMP_GLOSS.value.set(1, 1, 1, 1);
    };
    const walk = this.scene.updateMatrixWorld.bind(this.scene);
    this.scene.updateMatrixWorld = (force?: boolean) => {
      const fresh = this.walkFresh && !force;
      this.walkFresh = false;
      if (!fresh) walk(force);
    };
    this.overlay.add(this.interGroup);
    const frameGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-0.5, -0.5, 0), new THREE.Vector3(0.5, -0.5, 0), new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(-0.5, 0.5, 0)]);
    this.sectionFrame = new THREE.LineLoop(frameGeo, new THREE.LineBasicMaterial({ color: ACCENT, transparent: true, opacity: 0, depthTest: false }));
    this.sectionFill = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0, depthTest: false, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true }));
    this.sectionFrame.matrixAutoUpdate = false;
    this.sectionFill.matrixAutoUpdate = false;
    this.overlay.add(this.sectionFill, this.sectionFrame);
    this.overlay.add(this.measure.group);
    const hemi = new THREE.HemisphereLight(0xf2f5ff, 0x2a2f3a, 1.5);
    hemi.position.set(0, 0, 1);
    this.overlayLights.add(hemi, this.overlayKey);
    this.overlay.add(this.overlayLights);
    this.applyLighting();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.layoutStage();

    const el = this.renderer.domElement;
    let down: { x: number; y: number } | null = null;
    // Alt-drag turns the lighting; it must run before the orbit controls see the press
    el.addEventListener(
      "pointerdown",
      (e) => {
        if (e.altKey && e.button === 0) {
          this.controls.enabled = false;
          this.lightDrag = { x: e.clientX, angle: this.render$.lightAngle };
          el.setPointerCapture(e.pointerId);
        }
      },
      { capture: true },
    );
    // On a touch screen or with a pen, pressing and holding is the right click:
    // it opens the spot chat on what is under the finger. A second finger
    // (a pinch) or a move of more than a few pixels cancels it.
    let hold: { timer: number; x: number; y: number } | null = null;
    const endHold = () => {
      if (!hold) return;
      clearTimeout(hold.timer);
      hold = null;
      this.onHold(null);
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" || !e.isPrimary) return endHold();
      const { clientX: x, clientY: y } = e;
      hold = {
        x,
        y,
        timer: window.setTimeout(() => {
          endHold();
          down = null;
          // the finger lifts over the card that just opened: that is not a tap on
          // it. Swallow the click the lift makes, until the next press
          const swallow = (ev: Event) => (ev.stopPropagation(), ev.preventDefault(), done());
          const done = () => {
            window.removeEventListener("click", swallow, true);
            window.removeEventListener("pointerdown", done, true);
          };
          window.addEventListener("click", swallow, true);
          window.addEventListener("pointerdown", done, true);
          this.onContext(this.hitAt(x, y), x, y);
        }, HOLD_MS),
      };
      this.onHold({ x, y });
    });
    el.addEventListener("pointermove", (e) => {
      if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 8) endHold();
    });
    el.addEventListener("pointercancel", endHold);
    // Holding the right button still for a moment opens the radial menu (ui/RadialMenu.tsx) instead of panning or
    // turning the view; with a mouse scheme whose right button does nothing else (Fusion), a right press opens it at
    // once. Letting go picks in the menu, so that press ends there: no right-click menu after it.
    let radial: { timer: number; x: number; y: number; open: boolean } | null = null;
    const endRadial = () => {
      if (!radial) return false;
      clearTimeout(radial.timer);
      const open = radial.open;
      radial = null;
      if (open) this.controls.enabled = true;
      return open;
    };
    el.addEventListener("pointerdown", (e) => {
      endRadial();
      if (e.pointerType !== "mouse" || e.button !== 2 || !this.radialHold || this.sketching || e.altKey) return;
      const { clientX: x, clientY: y } = e;
      const r = { timer: 0, x, y, open: false };
      radial = r;
      const open = () => {
        if (radial !== r) return;
        r.open = true;
        // the pan or turn the press began stops here
        this.controls.enabled = false;
        this.onRadial(this.hitAt(x, y), x, y);
      };
      if (MOUSE_SCHEMES[this.mouseScheme].right === "none") open();
      else r.timer = window.setTimeout(open, RADIAL_HOLD_MS);
    });
    el.addEventListener("pointermove", (e) => {
      if (radial && !radial.open && Math.hypot(e.clientX - radial.x, e.clientY - radial.y) > RADIAL_STILL) endRadial();
    });
    el.addEventListener("pointercancel", () => void endRadial());
    el.addEventListener("pointerdown", (e) => {
      down = { x: e.clientX, y: e.clientY };
      // nothing is hovered while the view turns: that saves drawing the hover outline's passes every frame
      if (this.display.hovered) this.onHover(null);
    });
    el.addEventListener("pointerup", (e) => {
      endHold();
      if (endRadial()) {
        down = null;
        return;
      }
      if (this.lightDrag) {
        this.lightDrag = null;
        this.controls.enabled = true;
        down = null;
        return;
      }
      const still = down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5;
      if (still && e.button === 0) {
        const additive = e.shiftKey || e.metaKey || e.ctrlKey;
        const part = this.rayHit(e.clientX, e.clientY);
        const over = this.overlayHit(e.clientX, e.clientY, part?.distance);
        for (const o of this.overlays) o.pick?.(over?.o === o ? over.hit : null, additive);
        if (!over) {
          const id: string | null = part?.object.userData.partId ?? null;
          if (part && id) this.startRipple(id, part.point);
          this.onPick(id, additive);
        }
      }
      else if (still && e.button === 2) this.onContext(this.hitAt(e.clientX, e.clientY), e.clientX, e.clientY);
      down = null;
    });
    // What the pointer is over is worked out in the event itself, so the frame drawn next shows it: the browser hands
    // the pointer's moves over once a frame, just before the frame is drawn. A second move in one frame waits for the
    // next one, so a burst of them costs one hit test a frame.
    const hoverAt = (x: number, y: number) => {
      const part = this.rayHit(x, y);
      const over = this.overlayHit(x, y, part?.distance);
      for (const o of this.overlays) o.hover?.(over?.o === o ? over.hit : null);
      this.onHover(over ? null : (part?.object.userData.partId ?? null));
    };
    let pending: PointerEvent | null = null;
    let tested = false;
    el.addEventListener("pointermove", (e) => {
      if (this.lightDrag) {
        const deg = (((this.lightDrag.angle + (e.clientX - this.lightDrag.x) * 0.5) % 360) + 360) % 360;
        this.onLightAngle(Math.round(deg));
        return;
      }
      if (e.buttons) return;
      if (tested) {
        pending = e;
        return;
      }
      tested = true;
      hoverAt(e.clientX, e.clientY);
      requestAnimationFrame(() => {
        tested = false;
        const p = pending;
        pending = null;
        if (p && !this.lightDrag) hoverAt(p.clientX, p.clientY);
      });
    });
    el.addEventListener("pointerleave", () => {
      for (const o of this.overlays) o.hover?.(null);
      this.onHover(null);
    });
    el.addEventListener("dblclick", (e) => this.onDoublePick(this.pick(e)));

    // anything done to the view by hand wakes it (the controls move the camera from these at once)
    const wake = () => this.wake();
    for (const ev of ["pointerdown", "pointermove", "pointerup", "wheel", "keydown", "contextmenu", "dblclick", "touchstart"]) el.addEventListener(ev, wake, { passive: true });
    el.addEventListener("pointermove", () => (this.pointing = true), { passive: true });
    window.addEventListener("keydown", wake, { passive: true });
    this.unwake = () => window.removeEventListener("keydown", wake);
    this.controls.addEventListener("change", wake);
    this.controls.addEventListener("start", wake);

    const loop = () => {
      if (this.disposed) return;
      this.raf = requestAnimationFrame(loop);
      try {
        during("3D view: drawing a frame", () => this.frame());
        this.pointing = false;
        this.failedFrames = 0;
      } catch (e) {
        this.frameFailed(e);
      }
      // nothing to do for a few frames in a row: no more frames until something wakes the view
      if (this.idle()) {
        if (++this.idleFrames >= IDLE_FRAMES) this.sleep();
      } else this.idleFrames = 0;
    };
    this.loop = loop;
    this.raf = requestAnimationFrame(loop);
  }

  private unwake: (() => void) | null = null;

  /**
   * Whether the view has nothing to do: its picture is finished (the photoreal one too), nothing moves, plays, glides
   * or fades, no work waits between frames (copies to put together, rounded edges coming, pictures between frames, a
   * light set waiting for the card) and no overlay is busy.
   */
  private idle(): boolean {
    if (this.changed || this.needComposite || this.frameMoving || this.filming || !this.lit || this.shadersHeld !== null || this.lightingDue || this.skyOwed || this.coarseSince !== null || this.edgesCame) return false;
    if (this.controls.autoRotate || this.camAnim || this.zoomGlide || this.keyGlide || this.driving || this.growTo || this.visit) return false;
    if (this.explodeTween || this.assembly || this.playing || this.shots.length || this.maskDirty) return false;
    if (this.outlinesAt || this.batchSweepAt || this.sortSoonAt || this.lodDue || this.togetherDue.length || this.outlines.busy || this.decorTogether.busy || this.batchesDirty) return false;
    if (this.bevels.pending > 0) return false;
    for (const o of this.overlays) if (o.busy?.()) return false;
    if (this.render$.photoreal && !this.photoError && !this.photoBlocked()) {
      const p = this.photo;
      if (this.photoLoading || !p || p.busy || !(p.done || p.failed)) return false;
    }
    if (this.pipe.samples < this.rasterMax(!!this.photo && this.render$.photoreal)) return false;
    return !this.effectsRunning();
  }

  /** No frames until woken (see wake): only a look now and then for anything nobody woke it for. */
  private sleep() {
    cancelAnimationFrame(this.raf);
    this.asleep = true;
    this.nap = window.setTimeout(() => this.wake(true), IDLE_CHECK_MS);
    this.restAhead();
    if (this.photoWarm || this.photoLoading || this.render$.photoreal) return;
    if (!this.photo) this.photoWarm = window.setTimeout(() => this.warmPhoto(), PHOTO_WARM_MS);
    else if (this.photoUsed) this.photoWarm = window.setTimeout(() => this.preparePhoto(), PHOTO_WARM_MS);
  }

  /**
   * At rest, what the next hover or pick would otherwise make on the spot: the pick trees of the parts and of what
   * overlays hit test (built on a worker), and the shaders of what overlays draw now and then (built by the card).
   */
  private restAhead() {
    if (this.contextLost || !this.parts.size) return;
    const meshes: THREE.Mesh[] = [];
    for (const o of this.parts.values()) if (!o.removing) meshes.push(o.mesh);
    // every part's, small ones too: a drag tests the parts near the one moved for clashes tree against tree
    // (dragClash.ts), and built when the drag began, they held its first frames up; and the cables' and such, those
    // big enough to be picked through a tree (see WiringOverlay's hitTest)
    for (const o of this.overlays) for (const m of o.pickables?.() ?? []) if ((m.geometry.index?.count ?? 0) >= 3 * OVERLAY_TREE_MIN) meshes.push(m);
    treesAhead(meshes, 1, () => this.asleep && !this.disposed);
    for (const o of this.overlays) {
      if (!this.aheadDone.has(o)) {
        const a = o.ahead?.();
        if (a) this.pipe.readyOnScreen(a, this.camera);
        this.aheadDone.add(o);
      }
    }
  }
  /** overlays whose shaders went to the card ahead (restAhead) */
  private aheadDone = new WeakSet<SceneOverlay>();

  /**
   * At rest, with a model open, the path tracer is made ahead of time, so that switching photoreal on starts tracing
   * at once: its shader is very large (with Direct3D one compile takes many seconds). Only on a card that compiles
   * shaders alongside the page (KHR_parallel_shader_compile), where the compile costs the page nothing. Only the
   * shader: the scene is copied in when photoreal is switched on, or, for someone who uses photoreal, at rest next
   * (preparePhoto).
   */
  private warmPhoto() {
    this.photoWarm = 0;
    if (this.disposed || !this.asleep || this.photo || this.photoLoading || this.contextLost || this.render$.photoreal) return;
    if (this.photoBlocked() || !this.renderer.extensions.has("KHR_parallel_shader_compile")) return;
    this.photoLoading = true;
    import("./render/photoreal")
      .then((m) => {
        if (this.disposed || this.photo || this.photoError || this.contextLost) return;
        this.photo = new m.PhotoRenderer(this.renderer, this.camera);
        this.photo.quality = this.photoQuality();
        this.photo.holdAhead = this.photoHold;
        this.photoOffAt = performance.now();
        // switched on while it loaded
        if (this.render$.photoreal) this.changed = true;
        else {
          this.marksAhead();
          if (this.photoUsed && this.asleep && !this.photoWarm) this.photoWarm = window.setTimeout(() => this.preparePhoto(), PHOTO_PREPARE_POLL);
        }
      })
      // switching photoreal on tries again, and says what went wrong
      .catch(() => {})
      .finally(() => {
        this.photoLoading = false;
      });
  }

  /**
   * For someone who uses photoreal, the path tracer made ahead of time (warmPhoto) takes in the model as it stands
   * while the view rests, and its BVH is built on the workers: switching photoreal on then starts tracing at once,
   * where taking the model in then held the first sample up by over a second on a large design. Again at each rest,
   * which costs next to nothing while the model is unchanged. Not while the model is still building: its final
   * meshes come later. The tracer so made stays (see draw's PHOTO_KEEP).
   */
  private preparePhoto(poll = false) {
    this.photoWarm = 0;
    const p = this.photo;
    if (!p || this.disposed || !this.asleep || this.render$.photoreal || this.contextLost || !this.photoUsed) return;
    if (this.photoBlocked() || this.settlingSince !== null) return;
    // the model as it stands (once a rest: looking again while the BVH builds only waits for it)
    if (!poll) {
      const parts = this.photoParts();
      p.sync(parts, this.photoStage(parts), performance.now());
      this.marksAhead();
    }
    // the BVH comes back from the workers a while later: look again
    if (!p.prepare()) this.photoWarm = window.setTimeout(() => this.preparePhoto(true), PHOTO_PREPARE_POLL);
  }

  /**
   * What showing the traced picture draws besides it, built ahead with the tracer: the process marks, drawn again
   * over it onto the screen (see present). Built when the picture first showed, their shaders held the robot dog's
   * first traced frames up by 115 ms on dan's PC.
   */
  private marksAhead() {
    if (!this.processMarks) return;
    const cam = (this.marksCam ??= new THREE.PerspectiveCamera());
    cam.copy(this.camera);
    cam.layers.set(L_MARKS);
    this.pipe.readyOnScreen(this.scene, cam);
  }

  /** Frames again after a sleep. `look`: one frame to look for anything to do, and asleep again if there is none. */
  wake(look = false) {
    if (!this.asleep || this.disposed || !this.loop) return;
    this.asleep = false;
    clearTimeout(this.nap);
    this.idleFrames = look ? IDLE_FRAMES - 1 : 0;
    // the first frame's step is a frame's, not the whole sleep
    this.last = performance.now() - 1000 / 60;
    this.raf = requestAnimationFrame(this.loop);
  }

  /** The view is asleep: no frames are being drawn or asked for (tests and diagnostics). */
  get sleeping(): boolean {
    return this.asleep;
  }

  /**
   * A frame threw. One bad frame is logged and the next tries again; a view that throws on every frame shows a frozen
   * or empty picture and ignores the mouse, so after a run of them the view says it is broken (the viewport then starts
   * a new one in its place).
   */
  private frameFailed(e: unknown) {
    this.failedFrames++;
    const err = e instanceof Error ? e : new Error(String(e));
    if (this.failedFrames === 1) console.error("The 3D view failed to draw a frame", err);
    if (this.failedFrames === FRAME_FAILS) {
      console.error(`The 3D view failed to draw ${FRAME_FAILS} frames in a row`);
      this.onBroken(err);
    }
  }

  /** The camera has framed the model (or the user took it): a view started in this one's place should keep it. */
  get framed() {
    return this.hasFitted || !this.autoFit;
  }

  /** Carry on from an earlier view of the same design (the 3D view was started again): its camera, and no framing of the first build. */
  adoptCamera(s: { pos: [number, number, number]; target: [number, number, number] }) {
    this.camera.position.set(...s.pos);
    this.controls.target.set(...s.target);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this.hasFitted = true;
    this.autoFit = false;
    this.changed = true;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.still.dispose();
    clearTimeout(this.nap);
    clearTimeout(this.photoWarm);
    this.unwake?.();
    this.ro.disconnect();
    this.controls.dispose();
    for (const p of [...this.parts.values()]) this.disposePart(p);
    for (const g of [...this.ghosts]) this.disposeGhost(g);
    this.outlines.clear();
    this.outlines.mat.dispose();
    this.decorTogether.clear();
    this.decorAllTogether.clear();
    for (const k of [...this.batches.keys()]) this.dropBatch(k);
    for (const f of this.lotMaterials.values()) f.mat.dispose();
    this.lotMaterials.clear();
    this.changeDepth?.dispose();
    this.measure.clear();
    for (const g of this.geos.values()) {
      g.mesh.dispose();
      g.edges.dispose();
      g.bevel?.dispose();
    }
    this.bevels.dispose();
    this.groundLit.dispose();
    this.mirror.dispose();
    this.mirrorPlane.mesh.geometry.dispose();
    (this.mirrorPlane.mesh.material as THREE.Material).dispose();
    this.pipe.dispose();
    this.contact.dispose();
    this.sky.dispose();
    this.swatchPipe?.dispose();
    for (const t of [...this.shots]) t.done(null);
    this.shotPipe?.dispose();
    for (const m of [...this.retired, ...this.swatchMats.values()]) m.dispose();
    this.swatchStage?.ball.geometry.dispose();
    for (const l of this.swatchStage ? [this.swatchStage.key, ...this.swatchStage.others] : []) l.dispose();
    this.swatchStage?.backdrop.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
    this.photo?.dispose();
    this.envs.dispose();
    this.renderer.dispose();
    // give the drawing context back now: a page may only hold a few, and one left for the garbage collector counts
    // until then (when there are too many, the browser takes one from a view that is still on screen)
    if (!this.contextLost) this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }

  // ---------- lighting and quality ----------

  setRenderSettings(s: RenderSettings) {
    const prev = this.render$;
    this.render$ = { ...s };
    if (prev.lighting !== s.lighting || prev.lightAngle !== s.lightAngle || prev.theme !== s.theme || prev.floorGloss !== s.floorGloss || JSON.stringify(prev.look) !== JSON.stringify(s.look)) this.applyLighting();
    if (prev.photoreal !== s.photoreal) {
      if (s.photoreal) {
        // from now on its scene is kept ready while the view rests (preparePhoto)
        notePhotoUse();
        this.photoUsed = true;
        clearTimeout(this.photoWarm);
        this.photoWarm = 0;
      } else {
        // the image buffers go now; the compiled shader and scene copy are freed a minute later
        // (or kept, for someone who uses photoreal: see preparePhoto), so a quick off and on doesn't
        // compile and build it all again (on Windows a compile takes many seconds), and nothing is
        // freed while the GPU or the worker still uses it
        this.parkPhoto();
        this.photoError = "";
      }
    }
    if (this.photo && prev.quality !== s.quality) {
      this.photo.quality = this.photoQuality();
      this.photo.restart(performance.now());
    }
    if (prev.quality !== s.quality) {
      this.pipe.maxSamples = SAMPLES[s.quality];
      this.key.shadow.mapSize.setScalar(s.quality === "high" ? 4096 : 2048);
      this.key.shadow.map?.dispose();
      this.key.shadow.map = null;
    }
    this.changed = true;
  }

  /** The graphics card reset and three.js has a new context: the environment maps were drawn into the old one. */
  private contextRestored() {
    this.pipe.forgetShaders();
    this.envs.forget();
    this.applyLighting(false);
    this.maskDirty = true;
    // what was drawn of a picture between frames went with the context: each starts again
    for (const t of this.shots) t.cam = null;
  }

  /**
   * Puts the chosen light set in place. `wait`: a set whose maps are not baked yet is put in place a few frames on,
   * once the card has built the shaders they are baked with, instead of the page being held for those builds here
   * (frame() comes back when it has). Until then the set before stays, or at the start nothing is drawn.
   */
  private applyLighting(wait = true) {
    const p = lookPreset(lightingPreset(this.render$.lighting, this.render$.theme), this.render$.look ?? LOOK_DEFAULTS);
    if (wait && !this.envs.has(p)) {
      const before = this.lightingDue;
      // (nothing new for the card to build, and builds from a moment ago still going: those are waited for)
      this.lightingDue = this.pipe.rehearse(() => this.envs.rehearse(p)) ?? (before && !before() ? before : null);
      if (this.lightingDue) {
        this.wake();
        return;
      }
    }
    this.lightingDue = null;
    this.lit = true;
    this.preset = p;
    this.scene.environment = this.envs.get(p);
    this.scene.environmentIntensity = p.envIntensity;
    const rot = THREE.MathUtils.degToRad(this.render$.lightAngle);
    this.scene.environmentRotation.set(0, 0, rot);
    this.keyDir.copy(dirFrom(p.key.az + this.render$.lightAngle, p.key.el));
    this.key.color.set(p.key.color);
    this.key.intensity = p.key.i;
    this.overlayKey.position.copy(this.keyDir);
    // the set's other shadow-casting lights; the parts take their fill light from the set without those panels
    const casters = p.casters ?? [];
    while (this.casters.length > casters.length) {
      const l = this.casters.pop()!;
      this.scene.remove(l, l.target);
      l.shadow.dispose();
      l.dispose();
    }
    while (this.casters.length < casters.length) this.casters.push(this.shadowLight(1024));
    this.fitShadows();
    this.casterDirs = casters.map((c) => dirFrom(c.az + this.render$.lightAngle, c.el));
    casters.forEach((c, k) => {
      this.casters[k].color.set(c.color);
      this.casters[k].intensity = c.i;
    });
    // how dark every light's shadow falls, on the parts and the floor alike
    for (const l of [this.key, ...this.casters]) l.shadow.intensity = p.shadowStrength ?? 1;
    // the floor weighs each lamp's shadow by the light it gives the floor past its softbox in the set, as the traced
    // floor does (photoreal.ts SHADOW_CATCHER); the softboxes' own shade is the sky map's (skyMap.ts)
    const past = lampsPastBoxes(p);
    const down = (el: number) => Math.max(0, Math.sin(THREE.MathUtils.degToRad(el)));
    const floorLight = [past.key * luminance(p.key.color) * down(p.key.el), ...casters.map((c, k) => past.casters[k] * luminance(c.color) * down(c.el))];
    const total = floorLight.reduce((a, b) => a + b, 0) || 1;
    this.shadowWeights.value = [...floorLight, 0, 0, 0].slice(0, 4).map((i) => i / total);
    // each lamp stands for its own light and its softbox's in turn (placeLight)
    this.lampShapes = lampShapes(p);
    FILL_ENV.value = this.envs.fill(p);
    FILL_ON.value = p.panels.some((pn) => pn.cast) ? 1 : 0;
    // the parts' diffuse light from it, summed through the cosine (the map's blur gets it a few % out, a third in some sets)
    setFillIrradiance(setIrradianceMap(p, FILL_ON.value === 1));
    this.sky.setSet(p, FILL_ON.value === 1, rot);
    // the floor round the parts as the traced picture has it in the light it gives them: the backdrop's floor colour
    this.sky.setFloor(new THREE.Color(p.backdrop.bottom), FILL_ON.value === 1 ? FILL_ENV.value : null, p.envIntensity, this.scene.environmentRotation);
    // a set with a real ground stands the model on it; the others catch its shadows over their backdrop
    this.groundLit.set(p.ground ?? null);
    this.ground.visible = !p.ground;
    this.groundMat.opacity = p.shadow;
    // on the backdrop's floor the sky map's shade stands in for the contact shadow's (the traced floor has only that);
    // a real ground keeps it
    if (p.ground) this.contact.setStrength(p.contact?.near ?? 0.85, p.contact?.pool ?? 0.5);
    else this.contact.setStrength(0, 0, p.floorLight);
    this.shadowStamp++;
    const look = this.pipe.look;
    look.exposure = p.exposure;
    look.bloom = p.bloom;
    look.vignette = p.vignette;
    look.bgTop.set(p.backdrop.top);
    look.bgBottom.set(p.backdrop.bottom);
    look.bgGlow.set(p.backdrop.glow);
    look.glowAmt = p.backdrop.glowAmt;
    this.gridMat.uniforms.uMinor.value.set(p.grid.minor);
    this.gridMat.uniforms.uMajor.value.set(p.grid.major);
    this.gridMat.uniforms.uAlpha.value = p.grid.alpha;
    for (const o of this.parts.values()) {
      o.edgeMat.color.set(p.edge.color);
      this.applyMaterial(o);
    }
    this.batchesDirty = true;
    this.placeKey(0);
    this.swatchCache.clear();
    this.changed = true;
  }

  /** Before each accumulated sample: the key light where that sample has it, and the floor's contact shadow on the first sample when the model changed (or always, for a capture or film frame that posed the model its own way). */
  private beforeSample(i: number, fresh = false, cam: THREE.PerspectiveCamera = this.camera, heightPx = this.pipe.height) {
    this.walkFresh = false;
    this.sampleNow = i;
    // the parts and the floor read this view's sky map (a second view side by side, or a material's ball, had theirs)
    this.sky.bind();
    // a capture or film frame poses the model its own way: every shadow is drawn again for it
    if (i === 0 && fresh) this.shadowStamp++;
    // The bevels' width and the floor's mirror are of one camera: set at a picture's first sample, and again when a
    // sample of another camera's picture was drawn since (a small picture drawn between the view's frames).
    const anew = i === 0 || this.viewOf !== cam;
    this.viewOf = cam;
    if (anew) setBevelPixel(cam, heightPx);
    this.placeKey(i);
    this.prepareShadows();
    // (while a few parts are dragged, over the heights of the rest kept: see ContactShadow.render)
    if (i === 0 && (fresh || this.contact.dirty)) this.contact.render(this.scene, L_OPAQUE, this.sectionAnim.on ? [this.sectionPlane] : [], fresh ? null : this.stillMoving(), this.stillStamp);
    // The sky map, and the parts' light seen from above: drawn again once the lamps' shadows are of the model as it is.
    // While the model changes frame after frame, at most every SKY_EVERY_MS: it is four draws of every part and a fifth
    // with their own materials (the robot dog's about 25 ms on dan's PC), and drawn at each frame of a design coming
    // in a few meshes at a time, or of a part dragged, it held most of those frames up. Its soft shade on the floor
    // lags a moment meanwhile; once the model has stood still as long, it is drawn and the picture starts again (draw).
    // Parts a person drags leave it as it was until they stand still as long: drawn every SKY_EVERY_MS of a drag, it
    // held a frame in every 70 or so up for most of 25 ms (round s43).
    const t = performance.now();
    const skyLater = !fresh && this.sky.dirty && ((this.modelBurst && t - this.skyAt < SKY_EVERY_MS) || (this.poseDragged && t - this.posedAt < SKY_EVERY_MS));
    if (skyLater) this.skyOwed = true;
    else if ((i === 0 && (fresh || this.sky.stale)) || this.sky.groundOld) {
      const shadowsOld = [this.key, ...this.casters].some((l) => l.visible && (!l.shadow.map || l.userData.shadowStamp !== this.shadowStamp));
      const heights = this.sky.dirty;
      this.sky.render(this.scene, L_OPAQUE, this.sectionAnim.on ? [this.sectionPlane] : [], SCREEN_AO.amount, !shadowsOld);
      this.skyDrawn++;
      if (heights) {
        this.skyAt = performance.now();
        if (cam === this.camera) this.skyOwed = false;
      }
    }
    // The mirror image is lit as the parts are, shadows and all, and is drawn before the sample that draws the
    // shadows. After the model changed those are still of the model before: the image is then drawn once more at
    // the next sample, with the shadows this one leaves. It is drawn at half the view's size while the view moves;
    // once it stands still (from the picture's second sample on) once more at full size, on a set without a ground
    // (see drawMirror).
    // While the view moves its image leaves out the smallest things (MIRROR_MOVING_PX): drawn again with them once
    // the view stands still, on a set with a ground too.
    const still = i > 0 && !this.preset.ground;
    if (anew || this.mirrorOld || (still && this.mirror.ready && !this.mirror.full) || (i > 0 && this.mirrorCulled)) {
      this.mirrorOld = [this.key, ...this.casters].some((l) => l.visible && (!l.shadow.map || l.userData.shadowStamp !== this.shadowStamp));
      this.drawMirror(cam, heightPx, still, i === 0 && this.frameMoving && cam === this.camera);
    }
  }

  /** A light that casts shadows, its map `size` square, redrawn only when told (prepareShadows). */
  private shadowLight(size: number): THREE.DirectionalLight {
    const l = new THREE.DirectionalLight(0xffffff, 1);
    // Seen by every camera, also the ones that draw only some of the scene (the floor's mirror image, the contact
    // shadow, the selection's mask). A camera that does not see the lights has the renderer take another shader
    // for every lit material, the parts' large one among them, and work out again which shader each material gets
    // every time the lights it draws under change, which is twice a frame for every part.
    l.layers.enableAll();
    l.castShadow = true;
    l.shadow.mapSize.set(size, size);
    l.shadow.bias = -0.0002;
    l.shadow.autoUpdate = false;
    l.userData.shadowAt = new THREE.Vector3(NaN, NaN, NaN);
    l.userData.shadowStamp = -1;
    // note where and for which model the map was last drawn, whoever drew it
    const shadow = l.shadow;
    const updateMatrices = shadow.updateMatrices.bind(shadow);
    shadow.updateMatrices = (light: THREE.Light) => {
      l.userData.shadowAt.copy(l.position);
      l.userData.shadowStamp = this.shadowStamp;
      updateMatrices(light);
    };
    this.scene.add(l, l.target);
    return l;
  }

  /**
   * The posed parts' groups, while a few parts are posed, each drawn on its own, and this is a first sample of the
   * live view (its lamps stand where a still map's were drawn from): the lamps' maps are then drawn as the kept map of
   * the rest with these over it (StillShadows). Null: drawn whole.
   */
  private stillMoving(): THREE.Object3D[] | null {
    return this.stillMovingParts()?.map((o) => o.group) ?? null;
  }

  /** the parts whose groups stillMoving gives */
  private stillMovingParts(): PartObj[] | null {
    const pose = this.pose;
    if (!pose || pose.size > POSED_ALONE || this.sampleNow !== 0 || this.filming || this.ghosts.length || this.ropes) return null;
    const out: PartObj[] = [];
    for (const id of pose.keys()) {
      const o = this.parts.get(id);
      if (!o || o.removing || !o.group.visible) continue;
      // drawn with its copies, it would be in their map
      if (o.batched) return null;
      out.push(o);
    }
    return out.length ? out : null;
  }

  /** Ask for each shadow map that is not of the model as it is now, from where its light now is. */
  private prepareShadows() {
    for (const l of [this.key, ...this.casters]) {
      const fresh = !!l.shadow.map && l.userData.shadowStamp === this.shadowStamp && (l.userData.shadowAt as THREE.Vector3).equals(l.position);
      l.shadow.needsUpdate = !fresh;
    }
  }

  /**
   * The model mirrored in a glossy floor, for this view (none when the floor is matte, glossy floors are off, or the
   * camera is under the floor). `still`: the view stands still, and the set has no ground: the image is drawn at the
   * view's full size and as sharp as the traced floor shows it (its taps half a pixel and a pixel apart), where a
   * moving view's is drawn at half size and softened. `moving`: the live view is turning, so the half-size image
   * leaves out the parts it would show under MIRROR_MOVING_PX across (mirrorPx, hideFromMirror); the first still
   * sample draws it whole again (mirrorCulled).
   */
  private drawMirror(cam: THREE.PerspectiveCamera, heightPx: number, still = false, moving = false) {
    const p = this.preset;
    const gloss = this.render$.floorGloss === false ? 0 : (p.gloss ?? 0);
    const above = cam.position.z > this.floorZ;
    this.groundLit.mesh.visible = !!p.ground && above;
    this.mirrorPlane.mesh.visible = gloss > 0 && !p.ground && above;
    const on = gloss > 0 && above && (!!p.ground || this.mirrorPlane.mesh.visible);
    const full = still && !p.ground;
    const width = Math.round(heightPx * (cam.aspect || 1));
    this.mirror.uniforms.uMirror.value.set(on ? gloss : 0, full ? 1 / Math.max(1, width) : 0.004);
    this.pipe.mirror.tex = null;
    if (!on) {
      if (this.mirror.ready) this.mirror.release();
      this.mirrorCulled = false;
      return;
    }
    this.mirroring = true;
    // a moving view's image is half its size: how many of its pixels a unit of length at the model's mirror image is
    this.mirrorCulled = moving && !full && !this.bounds.isEmpty();
    if (this.mirrorCulled) {
      const c = this.bounds.getCenter(this.mirrorAt);
      c.z = 2 * this.floorZ - c.z;
      const d = Math.max(cam.position.distanceTo(c), cam.near);
      this.mirrorPx = (0.5 * heightPx) / (2 * d * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2));
    }
    try {
      // (a frame that moves a few dragged parts draws them over the image of the rest kept: see FloorMirror.render)
      const dragged = !full && cam === this.camera ? this.stillMovingParts() : null;
      this.mirror.render(this.scene, cam, this.floorZ, L_OPAQUE, width, heightPx, full, dragged && { groups: dragged.map((o) => o.group), stamp: this.stillStamp, lit: this.skyDrawn, draw: (c) => this.mirrorMoving(dragged, c) });
      // a turning view's frame takes no picture from before where the mirror shows a part (see the pipeline's TAA)
      this.pipe.mirror.tex = this.mirror.uniforms.tMirror.value;
      this.pipe.mirror.vp.copy(this.mirror.uniforms.uMirrorVP.value);
      // its walk of the matrices serves the sample's own draw, which comes next with nothing moved between
      this.walkFresh = true;
    } finally {
      this.mirroring = false;
      this.mirrorPx = 0;
    }
  }

  /**
   * The dragged parts (their groups) alone in the floor's mirror image, as the scene's own draw of it has them, over
   * the image of the rest kept (FloorMirror.render): under the scene's lights and surroundings, with the lamps' gloss
   * the scene's draws take, and without what the mirror image leaves out (hideFromMirror).
   */
  private mirrorMoving(parts: PartObj[], cam: THREE.Camera) {
    const ms = this.movingScene;
    const lights = this.scene.children.filter((c) => (c as THREE.Light).isLight);
    ms.environment = this.scene.environment;
    ms.fog = this.scene.fog;
    const limit = this.mirrorLimit();
    for (const o of parts) {
      if (o.decor) this.hideNow(o.decor.d.object);
      if ((o.mesh.geometry.boundingSphere?.radius ?? Infinity) < limit) this.hideNow(o.mesh);
    }
    ms.children = [...lights, ...parts.map((o) => o.group)];
    LAMP_GLOSS.value.copy(this.lampGloss);
    try {
      this.renderer.render(ms, cam);
    } finally {
      // (the lights stay: a draw met unbuilt has its shader built after the frame under the lights its scene has then)
      ms.children = lights;
      LAMP_GLOSS.value.set(1, 1, 1, 1);
      this.showHidden();
    }
  }

  /**
   * Position the shadow-casting lights for sample i: each at its centre for i = 0, then spread over its area. With
   * casters, the key moves on even samples and the casters take turns on odd ones (lightSteps), so each sample
   * redraws one shadow map: a light put where it already stands keeps its map (prepareShadows). Every light is
   * placed, not only the one whose turn it is: a picture drawn between the view's frames has its own samples, and
   * each of the two would otherwise be lit in part by where the other's last sample left the lights.
   */
  private placeKey(i: number) {
    const at = lightSteps(i, this.casters.length);
    const gloss = [1, 1, 1, 1];
    gloss[0] = this.placeLight(this.key, this.keyDir, this.preset.key.size, at[0], this.lampShapes[0]);
    const sizes = this.preset.casters ?? [];
    this.casters.forEach((l, k) => {
      const g = this.placeLight(l, this.casterDirs[k], sizes[k]?.size ?? 10, at[k + 1], this.lampShapes[k + 1]);
      if (k < 3) gloss[k + 1] = g;
    });
    this.lampGloss.fromArray(gloss);
  }

  /**
   * Put a light at sample `i` of where its light comes from (0: the middle of its disc of angular radius `sizeDeg`):
   * as often as `shape` has it, a point of the lamp's own disc, or else of its softbox. Returns the share of its light
   * there that is the lamp's own, not its softbox's (partShader's LAMP_GLOSS): all on its own disc, none on the
   * softbox; at the middle, which stands for the whole lamp, its own share.
   */
  private placeLight(l: THREE.DirectionalLight, dir: THREE.Vector3 | undefined, sizeDeg: number, i: number, shape?: LampShape): number {
    if (!dir) return 1;
    const size = Math.max(this.bounds.getSize(new THREE.Vector3()).length(), 20);
    const c = this.bounds.getCenter(new THREE.Vector3());
    const d = dir.clone();
    let gloss = shape?.own ?? 1;
    if (i > 0 && shape?.box && halton(i, 3) >= shape.own) {
      panelDirection(shape.box, halton(i, 5), halton(i, 7), d).applyAxisAngle(new THREE.Vector3(0, 0, 1), THREE.MathUtils.degToRad(this.render$.lightAngle));
      gloss = 0;
    } else if (i > 0) {
      const [x, y] = concentricDisc(halton(i, 5), halton(i, 7));
      const t1 = new THREE.Vector3().crossVectors(d, new THREE.Vector3(0, 0, 1));
      if (t1.lengthSq() < 1e-6) t1.set(1, 0, 0);
      t1.normalize();
      const t2 = new THREE.Vector3().crossVectors(d, t1).normalize();
      const k = Math.tan(THREE.MathUtils.degToRad(sizeDeg));
      d.addScaledVector(t1, x * k).addScaledVector(t2, y * k).normalize();
      gloss = 1;
    }
    l.position.copy(c).addScaledVector(d, size * 2);
    l.target.position.copy(c);
    l.updateMatrixWorld();
    l.target.updateMatrixWorld();
    return gloss;
  }

  /** Accumulated samples so far and the target (for tests and diagnostics). */
  get progress() {
    return { samples: this.pipe.samples, max: this.pipe.maxSamples };
  }

  setTurntable(on: boolean) {
    this.turntable = on;
    this.controls.autoRotate = on;
    if (on) this.autoFit = false;
    this.wake();
  }

  // ---------- hooks for 2D overlays (sketch editing) ----------

  /** Call fn after each frame drawn to the canvas, so 2D overlays can follow the camera. Returns the way to stop. */
  onRendered(fn: () => void): () => void {
    this.renderListeners.add(fn);
    // draw once more so a new overlay sees the camera as it is now, even if nothing moves again
    this.needComposite = true;
    return () => void this.renderListeners.delete(fn);
  }

  /** Whether holding the right button still opens the radial menu (Settings → Mouse and keys). */
  setRadialHold(on: boolean) {
    this.radialHold = on;
  }

  /** What two fingers on a touchpad do: turn the view, slide it, or zoom as a wheel does (Settings → Mouse and keys). */
  setTouchpad(mode: TouchpadMode) {
    this.touchpad = mode;
  }

  /** Turn the view as a drag would, in degrees (the keyboard): glides there, or jumps with reduced motion. */
  turnBy(yawDeg: number, pitchDeg: number) {
    const px = (deg: number) => THREE.MathUtils.degToRad(deg) / ORBIT_PER_PX;
    if (this.display.reduceMotion) return this.orbitBy(px(yawDeg), px(pitchDeg));
    this.takeCamera();
    const g = this.keyGlide ?? { yaw: 0, pitch: 0, x: 0, y: 0 };
    this.keyGlide = { ...g, yaw: g.yaw + px(yawDeg), pitch: g.pitch + px(pitchDeg) };
    this.wake();
  }

  /** Slide the view by shares of its height, the model moving that way (the keyboard): glides there, or jumps with reduced motion. */
  slideBy(fx: number, fy: number) {
    if (this.display.reduceMotion) return this.slideNow(fx, fy);
    this.takeCamera();
    const g = this.keyGlide ?? { yaw: 0, pitch: 0, x: 0, y: 0 };
    this.keyGlide = { ...g, x: g.x + fx, y: g.y + fy };
    this.wake();
  }

  /** Zoom by wheel notches at the middle of the view (the keyboard; in is positive), gliding as a notch does. */
  zoomStep(steps: number) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const px = -100 * steps;
    this.takeCamera();
    const c = this.controls as unknown as { _handleMouseWheel(e: { deltaY: number; clientX: number; clientY: number }): void };
    if (this.display.reduceMotion) {
      c._handleMouseWheel({ deltaY: px, clientX: x, clientY: y });
      this.wake();
      return;
    }
    const left = this.zoomGlide && Math.sign(this.zoomGlide.left) === Math.sign(px) ? this.zoomGlide.left : 0;
    this.zoomGlide = { left: left + px, x, y };
    this.wake();
  }

  /** A SpaceMouse's motion while its cap is pushed (null: let go). The view moves by it every frame until it stops. */
  drive(d: Drive | null) {
    if (d && !this.driving) this.takeCamera();
    this.driving = d;
    this.wake();
  }

  /** Slide the camera and its target by shares of the view's height, so the model moves right (x) and down (y) on screen. */
  private slideNow(fx: number, fy: number) {
    const cam = this.camera as THREE.Camera as THREE.PerspectiveCamera & THREE.OrthographicCamera;
    const dist = this.camera.position.distanceTo(this.controls.target);
    const h = cam.isOrthographicCamera ? (cam.top - cam.bottom) / cam.zoom : 2 * dist * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
    const d = right.multiplyScalar(-fx * h).add(up.multiplyScalar(fy * h));
    this.panBy([d.x, d.y, d.z]);
  }

  /** In sketch mode the left button belongs to the sketch tools; the others turn and pan the view as the mouse scheme has them. */
  setSketchMode(on: boolean) {
    this.sketching = on;
    this.applyMouse();
  }

  /** How the mouse moves the view (see app/mouse), and which way the wheel zooms. */
  setMouse(scheme: MouseScheme, reverseWheel: boolean) {
    this.mouseScheme = scheme;
    this.wheelSign = reverseWheel ? -1 : 1;
    this.applyMouse();
  }

  private applyMouse() {
    const b = this.sketching ? sketchButtons(this.mouseScheme) : MOUSE_SCHEMES[this.mouseScheme];
    const act = (a: MouseAction) => (a === "rotate" ? THREE.MOUSE.ROTATE : a === "pan" ? THREE.MOUSE.PAN : a === "zoom" ? THREE.MOUSE.DOLLY : (-1 as THREE.MOUSE));
    this.controls.mouseButtons = { LEFT: act(b.left), MIDDLE: act(b.middle), RIGHT: act(b.right) };
  }

  /** World point to pixels in the viewport; `front` is false behind the camera. */
  toScreen(p: [number, number, number]): { x: number; y: number; front: boolean } {
    const v = new THREE.Vector3(p[0], p[1], p[2]).project(this.camera);
    return { x: ((v.x + 1) / 2) * this.sizeSeen.w, y: ((1 - v.y) / 2) * this.sizeSeen.h, front: v.z < 1 };
  }

  /** The ray through a pixel of the viewport. */
  rayAt(x: number, y: number): { o: [number, number, number]; d: [number, number, number] } {
    const ndc = new THREE.Vector2((x / this.sizeSeen.w) * 2 - 1, -(y / this.sizeSeen.h) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const { origin: o, direction: d } = this.raycaster.ray;
    return { o: [o.x, o.y, o.z], d: [d.x, d.y, d.z] };
  }

  /** The part surface under a pixel: its point and outward normal, for sketching on a face. */
  surfaceAt(x: number, y: number): { partId: string; point: [number, number, number]; normal: [number, number, number] } | null {
    const ndc = new THREE.Vector2((x / this.sizeSeen.w) * 2 - 1, -(y / this.sizeSeen.h) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const meshes = [...this.parts.values()].filter((p) => p.group.visible && !p.removing).map((p) => p.mesh);
    prepareRay(this.raycaster.ray, meshes);
    for (const h of this.raycaster.intersectObjects(meshes, false)) {
      if (this.sectionAnim.on && this.sectionPlane.distanceToPoint(h.point) < 0) continue;
      if (!h.face) continue;
      const n = h.face.normal.clone().transformDirection(h.object.matrixWorld);
      return { partId: h.object.userData.partId as string, point: [h.point.x, h.point.y, h.point.z], normal: [n.x, n.y, n.z] };
    }
    return null;
  }

  /** Turn to look straight at a plane (normal n toward the viewer, v pointing up). */
  viewPlane(n: [number, number, number], v: [number, number, number], center: [number, number, number], radius: number) {
    const dir = new THREE.Vector3(...n).normalize().addScaledVector(new THREE.Vector3(...v), -1e-4).normalize();
    const fov = (this.camera.fov * Math.PI) / 180;
    const dist = Math.max(radius, 5) / Math.sin(Math.min(fov, fov * this.camera.aspect) / 2);
    const target = new THREE.Vector3(...center);
    this.autoFit = false;
    this.moveCamera(target.clone().addScaledVector(dir, dist * 1.1), target, 650);
  }

  /** Half the diagonal of the model's bounding box (for framing). */
  modelRadius() {
    return this.bounds.getSize(new THREE.Vector3()).length() / 2;
  }

  cameraState() {
    return { pos: this.camera.position.toArray() as [number, number, number], target: this.controls.target.toArray() as [number, number, number] };
  }

  restoreCamera(s: { pos: [number, number, number]; target: [number, number, number] }) {
    this.moveCamera(new THREE.Vector3(...s.pos), new THREE.Vector3(...s.target), 600);
  }

  /** Slide the camera and its target together (a camera that follows something). */
  panBy(d: [number, number, number]) {
    this.wake();
    const v = new THREE.Vector3(...d);
    if (this.camAnim) {
      // mid-swing: move where it is swinging from and to
      this.camAnim.fromTarget.add(v);
      this.camAnim.toTarget.add(v);
      return;
    }
    // (the next frame sees the camera moved: the picture goes on in the new view)
    this.camera.position.add(v);
    this.controls.target.add(v);
    this.controls.update();
  }

  /** Take a mouse wheel's notch to zoom smoothly over the next frames (see animate). */
  private glideWheel(e: WheelEvent) {
    const c = this.controls as OrbitControls & { state?: number; _handleMouseWheel(e: { deltaY: number; clientX: number; clientY: number }): void };
    // two fingers on a touchpad turn the view (or slide it) instead of zooming; a pinch and a mouse wheel still zoom
    if (e.target === this.renderer.domElement && c.enabled && (c.state === undefined || c.state === -1)) {
      const tp = touchpadMove(e, this.wheelReader.read(e as WheelEvent & WheelLike), this.touchpad);
      if (tp) {
        e.preventDefault();
        e.stopPropagation();
        this.zoomGlide = null;
        this.takeCamera();
        if (tp.turn) this.orbitBy(tp.dx * TOUCHPAD_TURN, tp.dy * TOUCHPAD_TURN);
        else {
          const h = this.sizeSeen.h;
          this.slideNow(tp.dx / h, tp.dy / h);
        }
        return;
      }
    }
    // a pinch on a trackpad comes as the wheel with Ctrl held: it zooms the way the fingers move, whatever the wheel does
    if (e.target !== this.renderer.domElement || !c.enabled || !c.enableZoom || e.ctrlKey || (c.state !== undefined && c.state !== -1)) return;
    // the same units the controls use: lines and pages as pixels; the other way round if the wheel is reversed
    const px = (e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY) * this.wheelSign;
    if (Math.abs(px) < 40 || this.display.reduceMotion) {
      if (this.wheelSign > 0) return;
      // reversed: hand the controls the step turned round, in place of the one the wheel gave
      e.preventDefault();
      e.stopPropagation();
      c.dispatchEvent({ type: "start" });
      c._handleMouseWheel({ deltaY: px, clientX: e.clientX, clientY: e.clientY });
      c.dispatchEvent({ type: "end" });
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    c.dispatchEvent({ type: "start" });
    // turning the wheel the other way stops what is left of the last notch
    const left = this.zoomGlide && Math.sign(this.zoomGlide.left) === Math.sign(px) ? this.zoomGlide.left : 0;
    this.zoomGlide = { left: left + px, x: e.clientX, y: e.clientY };
    this.changed = true;
  }

  /** Swing the camera to a position and target (at once with reduced motion). Ends a visit to a change, unless it is one. */
  private moveCamera(pos: THREE.Vector3, target: THREE.Vector3, dur: number, visiting = false) {
    this.zoomGlide = null;
    this.growTo = null;
    if (!visiting) this.visit = null;
    if (this.display.reduceMotion) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.camAnim = null;
    } else {
      const fromOff = this.camera.position.clone().sub(this.controls.target);
      const toOff = pos.clone().sub(target);
      this.camAnim = { t0: performance.now(), dur, fromDir: fromOff.clone().normalize(), toDir: toOff.clone().normalize(), fromDist: fromOff.length(), toDist: toOff.length(), fromTarget: this.controls.target.clone(), toTarget: target.clone() };
    }
    // (a swing carries the picture on, frame by frame)
    this.wake();
  }

  // ---------- parts ----------

  /**
   * Show these parts with these meshes. While `building`, a part whose new shape has no mesh yet keeps showing its
   * old one, so an edited part stays put until it can show what changed; once the build is over, one still without
   * a mesh (its build failed) goes. `quiet`: parts take their shapes at once, with no change transition (the view
   * going over to the design as it was while a change of Claude's waits, drawn over it as glass: ProposalLayer); the
   * next change from them plays as usual, so a change that is kept lands with its transition.
   */
  setParts(parts: EvalPart[], meshes: Map<string, MeshEntry>, opts: { building?: boolean; quiet?: boolean } = {}) {
    this.stillStamp++;
    this.lastMeshes = meshes;
    this.lookEpoch++;
    const want = new Set<string>();
    const now = performance.now();
    // a part's real threads may have just arrived while the camera is close to it
    if (!this.lodDue) this.lodDue = now + 200;
    const motion = !this.display.reduceMotion;
    const transitions = motion && !opts.quiet;
    // new parts arrive in turn: the made ones first, then what is bought, then the screws that hold them
    const fresh = { make: 0, drop: 0, screw: 0 };
    let edgeSweeps = 0;
    const seen = new THREE.Box3();
    // nothing but finer meshes in place of coarser ones, for parts already shown (see frame)
    let finer = 0;
    let other = false;
    for (const part of parts) {
      const pick = pickMesh(meshes.get(part.hash), this.realThreads(part.id));
      if (!pick) {
        if (opts.building && this.parts.get(part.id)?.removing === false) want.add(part.id);
        continue;
      }
      const { data, quality } = pick;
      want.add(part.id);
      const geoKey = `${part.hash}:${quality}`;
      let obj = this.parts.get(part.id);
      const prevHash = this.seenHashByPart.get(part.id);
      const isNewGeometry = prevHash !== part.hash;
      if (obj && obj.removing) {
        this.disposePart(obj);
        obj = undefined;
      }
      if (!obj) {
        other = true;
        obj = this.createPart(part, geoKey, data);
        this.parts.set(part.id, obj);
        obj.placement.fromArray(xformMatrix(part.xf));
        this.quietStamp++;
        if (transitions && isNewGeometry) {
          if (prevHash) this.startDissolveIn(obj, now);
          else {
            const kind = arrivalKind(part);
            const n = fresh[kind]++;
            const delay = kind === "make" ? Math.min(n * 45, 900) : kind === "drop" ? 220 + Math.min(n * 40, 700) : 480 + Math.min(n * 35, 600);
            this.startReveal(obj, now + delay);
          }
          if (this.followChanges) seen.union(this.worldBox(obj));
        }
      } else if (obj.geoKey !== geoKey) {
        // the same shape, only finer: a part's quick first mesh in place of its finished one (a detailed one, with real
        // threads or knurls, is another shape; the drawn threads' stand-in is not)
        if (!isNewGeometry && obj.geoKey.endsWith(":preview") && (quality === "display" || !hasDetail(part.recipe))) finer++;
        else other = true;
        const oldKey = obj.geoKey;
        const ghost = transitions && isNewGeometry ? this.spawnGhost(obj, now) : null;
        const oldEdges = ghost ? this.geos.get(oldKey)?.edges.getAttribute("position")?.array : undefined;
        const was = obj.part;
        this.swapGeometry(obj, geoKey, data);
        if (ghost) {
          // which way the change sweeps through it: from its recipe, else from where its edges moved
          let sweep = editSweep(was.recipe, part.recipe, this.localBox(ghost.mesh.geometry), this.localBox(obj.mesh.geometry));
          if (!sweep && oldEdges && edgeSweeps < EDGE_SWEEPS_MAX) {
            edgeSweeps++;
            sweep = edgeSweep(oldEdges, data.edges);
          }
          this.startChange(obj, ghost, oldKey, now, sweep);
          if (this.followChanges) seen.union(this.worldBox(obj));
        } else if (transitions && isNewGeometry) this.startDissolveIn(obj, now);
      }
      if (obj.part !== part) other = true;
      obj.part = part;
      obj.hash = part.hash;
      obj.placement.fromArray(xformMatrix(part.xf));
      this.quietStamp++;
      this.decorate(obj);
      this.applyMaterial(obj);
      if (isNewGeometry) this.seenHashByPart.set(part.id, part.hash);
    }
    if (this.decorHiddenDirty) this.syncOverlays();
    for (const [id, obj] of this.parts) {
      if (want.has(id) || obj.removing) continue;
      // gone quietly (a part the waiting change adds): if the change is kept, it arrives as a new part does
      if (opts.quiet) this.seenHashByPart.delete(id);
      other = true;
      if (!motion) this.disposePart(obj);
      else {
        obj.removing = true;
        this.endReveal(obj);
        obj.arrive = null;
        obj.change = null;
        obj.u.uChange.value.x = 0;
        obj.dissolve = { t0: now, dur: 420, out: true };
        obj.mesh.castShadow = false;
        if (obj.decor) obj.decor.d.object.visible = false;
      }
    }
    // Nothing but finer meshes in place of coarser ones, on a model large enough that its shadows cover the difference:
    // the picture starts again with them, and the stage stays laid out as it is until they stop coming (see frame).
    const finerOnly = finer > 0 && !other && this.key.shadow.normalBias >= PREVIEW_OFF_MM;
    if (!finerOnly) this.computeBounds();
    if (!this.hasFitted && this.parts.size) {
      this.hasFitted = true;
      // the first part pulled out of a sketch: the view stays where the person is sketching
      if (!this.sketching) this.fit("iso", false);
      this.onFirstFrame();
    } else if (this.autoFit && this.parts.size) this.growView();
    else if (!seen.isEmpty()) this.visitChange(seen);
    if (finerOnly) {
      this.finerCame = true;
      this.wake();
    } else this.changed = true;
  }

  /** A part's mesh box in its own frame. */
  private localBox(g: THREE.BufferGeometry): { min: [number, number, number]; max: [number, number, number] } {
    g.boundingBox ?? g.computeBoundingBox();
    const b = g.boundingBox!;
    return { min: [b.min.x, b.min.y, b.min.z], max: [b.max.x, b.max.y, b.max.z] };
  }

  /** Where a part sits in the assembly, as a box. */
  private worldBox(obj: PartObj): THREE.Box3 {
    obj.mesh.geometry.boundingBox ?? obj.mesh.geometry.computeBoundingBox();
    return obj.mesh.geometry.boundingBox!.clone().applyMatrix4(obj.placement);
  }

  /** Claude is building: changes out of view, or too small to see, are shown and the camera comes back. */
  setFollowChanges(on: boolean) {
    this.followChanges = on;
  }

  /**
   * Go and see a change (a box in the assembly) when it is out of view or too small to see from here: the camera
   * turns to it the way it already looks, stays a moment, and goes back (see animate). Moving the camera stops it
   * (takeCamera).
   */
  private visitChange(box: THREE.Box3) {
    if (this.display.reduceMotion || this.sketching || this.filming) return;
    const now = performance.now();
    if (this.visit) {
      // more while it is there (or on its way back): frame it all, and stay a while longer
      this.visit.box = this.visit.back ? box.clone() : this.visit.box.union(box);
    } else {
      if (this.camAnim || this.growTo || this.zoomGlide) return;
      this.camera.updateMatrixWorld();
      const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const dist = Math.max(1e-6, sphere.center.distanceTo(this.camera.position));
      const share = sphere.radius / (dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
      // in view and big enough to make out: nothing to go and see
      if (share > 0.05 && this.boxInView(box, frustum)) return;
      this.visit = { home: { pos: this.camera.position.clone(), target: this.controls.target.clone() }, box: box.clone(), backAt: 0, back: false };
    }
    const v = this.visit;
    v.back = false;
    v.backAt = now + VISIT_GO_MS + VISIT_STAY_MS;
    const sphere = v.box.getBoundingSphere(new THREE.Sphere());
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    const fitDist = (sphere.radius * 1.4) / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    // close enough to make it out, but never farther than the view was
    const homeDist = v.home.pos.distanceTo(v.home.target);
    const d = Math.min(homeDist, Math.max(fitDist, homeDist * 0.2, this.camera.near * 4));
    this.moveCamera(sphere.center.clone().addScaledVector(dir, d), sphere.center.clone(), VISIT_GO_MS, true);
  }

  /** Whether every corner of a box is in view. */
  private boxInView(box: THREE.Box3, frustum: THREE.Frustum): boolean {
    const c = new THREE.Vector3();
    for (let k = 0; k < 8; k++) {
      c.set(k & 1 ? box.max.x : box.min.x, k & 2 ? box.max.y : box.min.y, k & 4 ? box.max.z : box.min.z);
      if (!frustum.containsPoint(c)) return false;
    }
    return true;
  }



  /**
   * While a design opens and the camera is still the app's: the first parts are framed as they come, and the camera
   * draws back smoothly as more arrive, so none land out of view before the build finishes (settle() then frames it).
   */
  private growView() {
    if (this.camAnim) return;
    const { pos, target } = this.framing("current", this.camera.aspect, undefined, undefined, true);
    const off = this.camera.position.distanceTo(this.controls.target);
    const goal = this.growTo ?? { pos: this.camera.position, target: this.controls.target };
    // not for a nudge
    if (Math.abs(pos.distanceTo(target) - goal.pos.distanceTo(goal.target)) < off * 0.03 && target.distanceTo(goal.target) < off * 0.03) return;
    if (this.display.reduceMotion) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.growTo = null;
    } else this.growTo = { pos, target, at: this.growTo?.at ?? performance.now() };
  }

  private geometry(key: string, data: MeshData): GeoEntry {
    let g = this.geos.get(key);
    if (!g) {
      const mesh = new THREE.BufferGeometry();
      mesh.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
      mesh.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
      mesh.setIndex(new THREE.BufferAttribute(data.indices, 1));
      // imported bodies whose faces carry their own colours
      if (data.colors) mesh.setAttribute("color", new THREE.BufferAttribute(data.colors, 3, true));
      // threads the part shader draws on their stand-in cylinders
      if (data.thread) mesh.setAttribute("aThread", new THREE.BufferAttribute(data.thread, 4));
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
      const edges = new THREE.BufferGeometry();
      edges.setAttribute("position", new THREE.BufferAttribute(data.edges, 3));
      g = { mesh, edges, edgeGroups: data.edgeGroups, users: 0 };
      this.geos.set(key, g);
      // the coarse first mesh is soon replaced: only the refined ones get rounded edges
      if (!key.endsWith(":preview")) this.bevels.request(key, data);
    }
    g.users++;
    return g;
  }

  /** A mesh's rounded edges were found: every part showing it gets them. */
  private bevelReady(key: string, bands: BevelBands | null) {
    const g = this.geos.get(key);
    if (!g || this.disposed) return;
    g.together?.dispose();
    g.together = undefined;
    g.bevel = bands ? bevelGeometry(bands) : null;
    if (g.bevel) this.togetherDue.push(key);
    for (const obj of this.parts.values()) if (obj.geoKey === key) this.attachBevel(obj);
    this.edgesCame = true;
    // the copies drawing it show them once sorted again (soon)
    this.bevelsCame = true;
    this.sortSoon();
  }

  /** Give a part its mesh's rounded edges (hidden until they are found, and while the part is see-through). */
  private attachBevel(obj: PartObj) {
    const geo = this.geos.get(obj.geoKey)?.bevel;
    if (!geo) {
      if (obj.bevel) obj.bevel.visible = false;
      return;
    }
    if (!obj.bevel) {
      const m = soloMesh(geo, obj.mat);
      m.castShadow = false;
      m.receiveShadow = true;
      m.userData.bevel = true;
      // picking sees the part's own mesh; the colour passes (the view's and the floor's mirror image) draw it as
      // they draw the part, as a part drawn with its copies has its rounded edges in the mirror image too
      m.raycast = () => {};
      m.layers.mask = obj.mesh.layers.mask & PLAIN_LAYERS;
      m.matrixAutoUpdate = false;
      m.matrixWorldNeedsUpdate = true;
      obj.bevel = m;
      obj.mesh.add(m);
    } else setGeometry(obj.bevel, geo);
    obj.bevel.visible = !obj.mat.transparent;
  }

  private release(key: string) {
    const g = this.geos.get(key);
    if (!g) return;
    g.users--;
    if (g.users <= 0) {
      g.mesh.dispose();
      g.edges.dispose();
      g.bevel?.dispose();
      g.together?.dispose();
      this.bevels.drop(key);
      this.geos.delete(key);
    }
  }

  private lookFor(part: EvalPart): Appearance {
    const o = this.overrides.get(part.id);
    return o ? appearanceFor(o.material, o.finish, o.color) : appearanceFor(part.material, part.finish ?? processFinish(part.material, part.process?.id), part.color);
  }

  private newPartMaterial(look: Appearance) {
    const mat = new THREE.MeshPhysicalMaterial({ polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const u = partUniforms();
    patchPartMaterial(mat, u);
    applyAppearance(mat, u, look);
    // one shader whether it is solid or see-through, cut or not (see partShader.ts)
    setSeeThrough(mat, false);
    mat.clippingPlanes = cutsOf(null, null);
    return { mat, u };
  }

  private createPart(part: EvalPart, geoKey: string, data: MeshData): PartObj {
    const g = this.geometry(geoKey, data);
    const look = this.lookFor(part);
    const { mat, u } = this.newPartMaterial(look);
    const cap$ = capMaterial();
    const edgeMat = new THREE.LineBasicMaterial({ color: this.preset.edge.color, transparent: true, opacity: this.preset.edge.alpha, depthWrite: false });
    patchEdgeMaterial(edgeMat, u);
    const mesh = soloMesh(g.mesh, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.partId = part.id;
    const cap = new THREE.Mesh(g.mesh, cap$.mat);
    cap.visible = false;
    const edges = new THREE.LineSegments(g.edges, edgeMat);
    edges.renderOrder = 1;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    // they sit in the group as they are: worked out again only when the group moves
    for (const o of [mesh, cap, edges]) o.matrixAutoUpdate = false;
    group.add(mesh, cap, edges);
    this.root.add(group);
    const center = new THREE.Vector3();
    g.mesh.boundingBox!.getCenter(center);
    u.uNoiseScale.value = 7 / Math.max(g.mesh.boundingSphere!.radius * 2, 1);
    u.uThreads.value = g.mesh.getAttribute("aThread") ? 1 : 0;
    const obj: PartObj = {
      id: part.id,
      part,
      group,
      mesh,
      cap,
      edges,
      mat,
      cuts: null,
      u,
      cap$,
      edgeMat,
      geoKey,
      hash: part.hash,
      look,
      placement: new THREE.Matrix4(),
      center,
      explode: { pos: new THREE.Vector3(), vel: new THREE.Vector3(), hold: 0 },
      reveal: null,
      arrive: null,
      dissolve: null,
      flash: null,
      change: null,
      pulse: null,
      ripple: null,
      removing: false,
      opacity: 1,
      opacityTarget: 1,
      sig: "",
      decor: null,
      bevel: null,
    };
    walkWhenMoved(group, mesh, () => !!obj.links || !!obj.line);
    return obj;
  }

  private swapGeometry(obj: PartObj, geoKey: string, data: MeshData) {
    const g = this.geometry(geoKey, data);
    this.release(obj.geoKey);
    obj.geoKey = geoKey;
    setGeometry(obj.mesh, g.mesh);
    obj.cap.geometry = g.mesh;
    this.batchesDirty = true;
    obj.edges.geometry = g.edges;
    g.mesh.boundingBox!.getCenter(obj.center);
    obj.u.uNoiseScale.value = 7 / Math.max(g.mesh.boundingSphere!.radius * 2, 1);
    obj.u.uThreads.value = g.mesh.getAttribute("aThread") ? 1 : 0;
    // refined while it is still drawing itself in
    if (obj.u.uTrace.value.y > 0) this.traceOrderFor(geoKey);
    obj.u.uKBox0.value.copy(g.mesh.boundingBox!.min);
    obj.u.uKBox1.value.copy(g.mesh.boundingBox!.max);
    this.attachBevel(obj);
  }

  /**
   * Real threads for films and close-ups. The photoreal view draws the plain cylinders with the thread as a map
   * (render/photoreal.ts threadProjected): real ones are tens of thousands of triangles a screw, which its ray tracing
   * tree, its textures and every sample pay for, unseen at any normal zoom.
   */
  private realThreads(id: string): boolean {
    return this.filming || this.closeUps.has(id);
  }

  /** Show each part's drawn or real threads as realThreads() now says. True when any part changed. */
  private repickMeshes(only?: Iterable<PartObj>): boolean {
    if (!this.lastMeshes) return false;
    let changed = false;
    for (const obj of only ?? this.parts.values()) {
      if (obj.removing) continue;
      const pick = pickMesh(this.lastMeshes.get(obj.hash), this.realThreads(obj.id));
      if (!pick) continue;
      const key = `${obj.hash}:${pick.quality}`;
      if (key === obj.geoKey) continue;
      this.swapGeometry(obj, key, pick.data);
      changed = true;
    }
    if (changed) this.changed = true;
    return changed;
  }

  /** Once the camera stops: the parts it is close enough to for their threads' ridges to show get the real ones. */
  private updateCloseUps() {
    if (!this.lastMeshes) return;
    const h = this.sizeSeen.h;
    const c = new THREE.Vector3();
    const flipped: PartObj[] = [];
    for (const obj of this.parts.values()) {
      const entry = this.lastMeshes.get(obj.hash);
      const was = this.closeUps.has(obj.id);
      const pitch = entry?.final ? threadPitch(entry.display) : 0;
      let close = false;
      if (pitch && !obj.removing && obj.group.visible) {
        c.copy(obj.center).applyMatrix4(obj.group.matrixWorld);
        close = closeEnough(pitch, c.distanceTo(this.camera.position), this.camera.fov, h, was);
      }
      if (close === was) continue;
      if (close) this.closeUps.add(obj.id);
      else this.closeUps.delete(obj.id);
      flipped.push(obj);
    }
    if (flipped.length) this.repickMeshes(flipped);
  }

  /**
   * Dispose of a removed part's material later. three.js deletes a shader program as soon as no material uses it,
   * and the part shader is big: compiling it again can hold up the page for seconds (Direct3D on Windows is the
   * slowest). Keeping the last few materials, unused, keeps the variants they compiled (reveal clipping, x-ray,
   * glass) ready for the next part, rebuild or design.
   */
  private retire(mat: THREE.Material) {
    this.retired.push(mat);
    if (this.retired.length > RETIRED_MAX) this.retired.shift()!.dispose();
  }

  /**
   * A chain shows its solid at the start of the motion and its moving links
   * once the drive turns. True when what is drawn changed.
   */
  /** Degrees the design's drive runs before it turns back, when a part's travel ends (every motion carries the same figure). */
  private driveRange(): number | undefined {
    for (const o of this.parts.values()) if (o.part.motion?.range) return o.part.motion.range;
    return undefined;
  }

  private chainLinks(obj: PartObj): boolean {
    const info = obj.part.chain!;
    let changed = false;
    if (obj.links?.info !== info) {
      if (obj.links) {
        obj.group.remove(obj.links.object);
        obj.links.dispose();
      }
      obj.links = new ChainLinks(info, obj.mat);
      obj.group.add(obj.links.object);
      changed = true;
    }
    const on = Math.abs(this.angle) > 1e-9 && info.linkRate !== 0;
    if (obj.links.object.visible !== on) {
      obj.links.object.visible = on;
      obj.mesh.visible = !on;
      this.batchesDirty = true;
      const d = this.display;
      obj.edges.visible = !on && ((d.edges && !this.photoLookOn) || d.selected.has(obj.id) || d.hovered === obj.id);
      changed = true;
    }
    for (const m of obj.links.meshes) m.layers.mask = obj.mesh.layers.mask;
    // a design whose travel ends runs its drive out and back: the chain follows its sprockets
    if (on && obj.links.update(driveAngle(this.angle, this.driveRange()))) changed = true;
    return changed;
  }

  /**
   * A rope shows its solid while everything it runs on is where it is drawn, and a line laid from where they are
   * once any of them has moved (the motion preview, a drag, "let go"). True when what is drawn changed.
   */
  private ropeLines(): boolean {
    let changed = false;
    const d = this.display;
    for (const obj of this.parts.values()) {
      const info = this.ropes?.get(obj.part.id);
      if (!info && !obj.line) continue;
      let line: [number, number, number][] | null = null;
      if (info) {
        // where each thing it runs on has gone from where it is drawn, the exploded view's spread left out
        let moved = false;
        const poses = info.on.map((id) => {
          const o = id ? this.parts.get(id) : undefined;
          if (!o) return null;
          const m = this.ropeM.makeTranslation(-o.explode.pos.x, -o.explode.pos.y, -o.explode.pos.z).multiply(o.group.matrix).multiply(this.ropeI.copy(o.placement).invert());
          const e = m.elements;
          let off = 0;
          for (let k = 0; k < 16; k++) off = Math.max(off, Math.abs(e[k] - (k % 5 === 0 ? 1 : 0)) * (k >= 12 ? 1 : 100));
          if (off < 1e-3) return null;
          moved = true;
          return [...e];
        });
        if (moved) line = ropeLineAt(info.nodes, info.d, info.length, poses);
      }
      const on = !!line;
      if (on && !obj.line) {
        obj.line = new RopeLine(info!.d, obj.mat);
        obj.line.mesh.matrixWorldNeedsUpdate = true;
        obj.group.add(obj.line.mesh);
      }
      if (!obj.line) continue;
      if (obj.line.mesh.visible !== on) {
        obj.line.mesh.visible = on;
        obj.mesh.visible = !on;
        this.batchesDirty = true;
        obj.edges.visible = !on && ((d.edges && !this.photoLookOn) || d.selected.has(obj.id) || d.hovered === obj.id);
        changed = true;
      }
      if (on) {
        obj.line.mesh.layers.mask = obj.mesh.layers.mask;
        // the line is laid in the design's own frame: the rope's group carries it out with the exploded view only
        const m = this.ropeM.copy(obj.group.matrix).invert().multiply(this.ropeI.makeTranslation(obj.explode.pos.x, obj.explode.pos.y, obj.explode.pos.z));
        if (!m.equals(obj.line.mesh.matrix)) {
          obj.line.mesh.matrix.copy(m);
          obj.line.mesh.matrixWorldNeedsUpdate = true;
          changed = true;
        }
        if (obj.line.update(line!)) changed = true;
      }
      if (!info) {
        obj.group.remove(obj.line.mesh);
        obj.line.dispose();
        obj.line = null;
      }
    }
    return changed;
  }
  private readonly ropeM = new THREE.Matrix4();
  private readonly ropeI = new THREE.Matrix4();

  private disposePart(obj: PartObj) {
    this.stillStamp++;
    if (obj.links) {
      obj.group.remove(obj.links.object);
      obj.links.dispose();
      obj.links = null;
    }
    if (obj.line) {
      obj.group.remove(obj.line.mesh);
      obj.line.dispose();
      obj.line = null;
    }
    this.undecorate(obj);
    this.root.remove(obj.group);
    this.batchesDirty = true;
    this.retire(obj.mat);
    obj.cap$.mat.dispose();
    obj.edgeMat.dispose();
    this.release(obj.geoKey);
    this.parts.delete(obj.id);
    this.lookEpoch++;
  }

  /** Keep the old geometry of a rebuilt part on screen, dissolving away. */
  private spawnGhost(obj: PartObj, now: number): Ghost | null {
    const g = this.geos.get(obj.geoKey);
    if (!g) return null;
    g.users++;
    const { mat, u } = this.newPartMaterial(obj.look);
    u.uNoiseScale.value = obj.u.uNoiseScale.value;
    u.uDetail.value.copy(obj.u.uDetail.value);
    u.uPly.value.copy(obj.u.uPly.value);
    u.uThreads.value = obj.u.uThreads.value;
    u.uMake.value.copy(obj.u.uMake.value);
    u.uKBox0.value.copy(obj.u.uKBox0.value);
    u.uKBox1.value.copy(obj.u.uKBox1.value);
    mat.anisotropy = obj.mat.anisotropy;
    mat.clippingPlanes = obj.mat.clippingPlanes;
    const mesh = soloMesh(g.mesh, mat);
    mesh.castShadow = true;
    const edgeMat = obj.edgeMat.clone();
    const edges = new THREE.LineSegments(g.edges, edgeMat);
    edges.renderOrder = 1;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;
    group.matrix.copy(obj.group.matrix);
    group.matrixWorldNeedsUpdate = true;
    mesh.matrixAutoUpdate = false;
    edges.matrixAutoUpdate = false;
    group.add(mesh, edges);
    this.root.add(group);
    const ghost: Ghost = { group, mesh, mat, u, edgeMat, edgeAlpha: edgeMat.opacity, geoKey: obj.geoKey, t0: now, dur: 520, fade: 520, change: false, sweep: false };
    this.ghosts.push(ghost);
    return ghost;
  }

  /**
   * A rebuilt part shows what changed: its new surfaces light up, the surfaces it lost dissolve away, and what stayed
   * where it was stays still. Which is which is told per pixel, from the two meshes' depth (drawChangeDepth).
   */
  private startChange(obj: PartObj, ghost: Ghost, oldKey: string, now: number, sweep: Sweep | null = null) {
    const tol = (meshTolerance(oldKey) + meshTolerance(obj.geoKey)) * 1.3 + 0.02;
    this.endReveal(obj);
    this.endArrival(obj);
    obj.dissolve = null;
    obj.u.uDissolve.value = 0;
    obj.flash = null;
    obj.change = { t0: now, dur: sweep ? SWEEP_MS : CHANGE_MS, sweep, ghost };
    obj.u.uChange.value.set(1, tol, 0, 0);
    obj.u.uFlash.value = 0;
    ghost.change = true;
    ghost.sweep = !!sweep;
    ghost.dur = obj.change.dur;
    ghost.fade = CHANGE_FADE_MS;
    ghost.u.uChange.value.set(2, tol, 0, 0);
    for (const u of [obj.u, ghost.u]) {
      u.uSweep.value.w = 0;
      u.uSweepFront.value.set(0, 0.12);
    }
    if (sweep) this.placeSweep(obj);
  }

  /** The change's sweep where the part is now (world), for its shader and its old shape's. */
  private placeSweep(obj: PartObj) {
    const sw = obj.change?.sweep;
    if (!sw) return;
    const m = obj.group.matrix;
    const o = new THREE.Vector3(...sw.origin).applyMatrix4(m);
    const d = new THREE.Vector3(...sw.dir).transformDirection(m);
    const mode = sw.mode === "out" ? 2 : 1;
    for (const u of [obj.u, obj.change!.ghost.u]) {
      u.uSweep.value.set(o.x, o.y, o.z, mode);
      u.uSweepDir.value.set(d.x, d.y, d.z, sw.range);
    }
  }

  /**
   * What a part shares with its copies while it is at rest: they are drawn together (render/batches.ts). Null for a
   * part that is not at rest: hidden or replaced, selected, with any effect playing on it (arriving, changing, a
   * check's pulse, a ripple), drawn as chain links or a rope's line, or glass. Those are drawn on their own, as is a
   * part with no copy at rest. A hovered part stays with its copies (the hover's mask draws it alone, see
   * syncBatches): a hover coming and going sorts nothing anew.
   *
   * A part faded back (ghosted, x-rayed, the wiring view's looks) is drawn with its copies faded as far, and while
   * it fades, with those fading to the same strength (they fade in step: SEE_KEY). Each on its own, the wiring view
   * drew 511 of the robot dog's parts alone, 1,200 to 1,800 draws a frame (380 to 1,040 now), and its first faded
   * frame spent 155 ms in the view's draw in the cloud (41 now).
   */
  private plainKey(o: PartObj): string | null {
    if (o.removing || !o.group.visible || !o.mesh.visible) return null;
    if (this.pose && this.pose.size <= POSED_ALONE && this.pose.has(o.part.id)) return null;
    if (o.reveal || o.arrive || o.dissolve || o.flash || o.change || o.pulse || o.ripple) return null;
    if (o.look.transmission > 0) return null;
    const see = o.opacity < 0.999 || o.opacityTarget < 0.999 ? o.opacityTarget : 0;
    const lm = o.mesh.layers.mask & ~ALONE_IN_MASK;
    // (a solid one is on the solids' layers and casts its shadow; a faded one draws only as itself, see applyMaterial)
    if (see ? !o.mat.transparent || (lm !== PLAIN_LAYERS && lm !== SEE_LAYERS) : lm !== PLAIN_LAYERS || !o.mesh.castShadow || o.mat.transparent) return null;
    if (o.u.uTrace.value.y !== 0 || o.links?.object.visible || o.line?.mesh.visible) return null;
    const mk = o.u.uMake.value;
    const bv = !!o.bevel?.visible;
    const fl = mirrored(o);
    const k = o.bk;
    if (k && k.geoKey === o.geoKey && k.look === o.look && k.mx === mk.x && k.my === mk.y && k.vc === o.mat.vertexColors && k.an === o.mat.anisotropy && k.ed === o.edges.visible && k.bv === bv && k.fl === fl && k.see === see && k.lm === lm) return k.key;
    const key = `${o.geoKey}|${o.look.key}|${mk.x}|${mk.y}|${o.mat.vertexColors ? 1 : 0}|${o.mat.anisotropy}|${o.edges.visible ? 1 : 0}|${bv ? 1 : 0}|${fl ? 1 : 0}${see ? `|${SEE_KEY}${see}|${lm}` : ""}`;
    o.bk = { geoKey: o.geoKey, look: o.look, mx: mk.x, my: mk.y, vc: o.mat.vertexColors, an: o.mat.anisotropy, ed: o.edges.visible, bv, fl, see, lm, key };
    return key;
  }

  /**
   * Before each draw of the scene: the parts at rest sorted into their copies when anything that decides it has
   * changed (a part moved, came or went, began or ended an effect, changed its look), each lot drawn together, and
   * the parts drawn with their copies hidden from this draw. A part alone, or not at rest, draws itself.
   *
   * They are hidden only while the scene is drawn: three.js then passes over them at once (a hidden material would
   * still have each one culled and readied, every draw), while the pickers, measuring and every tool between draws
   * see them as they are. The floor's mirror image also leaves out the smallest things (MIRROR_SMALL).
   */
  private syncBatches() {
    // what a draw that failed part way left hidden
    this.showHidden();
    if (this.batchesDirty) {
      this.batchesDirty = false;
      this.sortCopies();
    }
    const together = this.decorAllTogether;
    // the selection's mask draws a hovered part alone, decoration and all (its lot is not on the hover's layer)
    const masking = this.masking;
    for (const o of this.members) {
      if (masking && o.mesh.layers.mask & ALONE_IN_MASK) continue;
      // drawn all by others: its solid, outline and rounded edges by its lot, its decoration with the others' (and
      // nothing else hangs from it, a finding's marks or a chain's links, and it shows no section's cap)
      if (!o.cap.visible && o.group.children.length === (o.decor ? 4 : 3) && (!o.decor || together.has(o))) this.hideNow(o.group);
      else {
        this.hideNow(o.mesh);
        this.hideNow(o.edges);
      }
    }
    // decorations drawn together: their own meshes draw nothing meanwhile
    for (const m of this.decorTogether.sources) if (!masking || !(m.layers.mask & ALONE_IN_MASK)) this.hideNow(m);
    if (this.mirroring) this.hideFromMirror();
  }

  private hideNow(o: THREE.Object3D) {
    this.hiddenNow.push(o);
    this.hiddenWas.push(o.visible);
    o.visible = false;
  }

  /** After each draw of the scene: what it hid, as it was. */
  private showHidden() {
    const h = this.hiddenNow;
    if (!h.length) return;
    const was = this.hiddenWas;
    for (let i = h.length - 1; i >= 0; i--) h[i].visible = was[i];
    h.length = 0;
    was.length = 0;
  }

  /**
   * Left out of the floor's mirror image: the boards' components, and parts (and lots of copies) too small to show
   * there; while the view moves, also what its half-size image would show under MIRROR_MOVING_PX across (mirrorPx).
   */
  private hideFromMirror() {
    const limit = this.mirrorLimit();
    const small = (g: THREE.BufferGeometry) => (g.boundingSphere?.radius ?? Infinity) < limit;
    for (const o of this.parts.values()) {
      if (o.decor) this.hideNow(o.decor.d.object);
      if (!o.batched && small(o.mesh.geometry)) this.hideNow(o.mesh);
    }
    for (const e of this.batches.values()) if (e.b.count && small(e.b.mesh.geometry)) this.hideNow(e.b.mesh);
    for (const m of this.decorTogether.meshes) this.hideNow(m);
  }
  /** the size under which a part is left out of the floor's mirror image (its bounding sphere's radius) */
  private mirrorLimit(): number {
    const limit = this.bounds.isEmpty() ? 0 : this.bounds.getSize(this.mirrorSize).length() * 0.5 * MIRROR_SMALL;
    return this.mirrorPx > 0 ? Math.max(limit, (0.5 * MIRROR_MOVING_PX) / this.mirrorPx) : limit;
  }
  private readonly mirrorSize = new THREE.Vector3();
  /** while a moving view's mirror image is drawn: its pixels to a unit of length at the model, else 0 (hideFromMirror) */
  private mirrorPx = 0;
  /** the mirror image as drawn last left out what a moving view's does (MIRROR_MOVING_PX) */
  private mirrorCulled = false;
  private readonly mirrorAt = new THREE.Vector3();

  /**
   * Sort the parts at rest into their copies and draw each lot together. The outlines and decorations drawn together
   * (mergeOutlines, mergeDecor) stay when nothing they hold changed: a hover, the display or a look set again, rounded
   * edges arriving. Anything else (a copy that moved, came or went, a lot new or let go, the outlines' look, a
   * decoration) has them drawn as they are again once all is still.
   */
  private sortCopies(): boolean {
    let changed = false;
    const want = this.batchWant;
    const keys = this.restKeys;
    keys.length = 0;
    for (const l of want.values()) l.length = 0;
    for (const o of this.parts.values()) {
      const key = this.plainKey(o);
      keys.push(key);
      if (key === null) continue;
      let l = want.get(key);
      if (!l) want.set(key, (l = []));
      l.push(o);
    }
    const section = this.sectionAnim.on ? this.sectionPlane : null;
    const now = performance.now();
    for (const [key, l] of want) {
      let e = this.batches.get(key);
      // A lot for every part at rest, one of a kind too: its solid and rounded edges are drawn in one draw there.
      // It is kept while none of its parts is at rest for a while (a hover ends).
      if (!l.length) {
        if (!e) want.delete(key);
        continue;
      }
      const first = l[0];
      if (!e) {
        // (as plainKey sorted it: faded to `see`, or solid)
        const see = first.bk?.see ?? 0;
        const look = this.batchLook(first, see);
        // (on the layers of a part at rest: a hovered part is drawn with its copies, and the hover's mask draws it alone)
        e = { ...look, b: new CopyBatch(key, this.batchGroup, look.mat, look.edgeMat, first, l.length, mirrored(first), look.row, see ? (first.bk?.lm ?? SEE_LAYERS) : PLAIN_LAYERS), edgePlanes: [this.sectionPlane], idle: 0, see };
        this.batches.set(key, e);
        changed = true;
      }
      // its look as its first part's is now (a colour shown by, a finish changed): the lot's row says it
      if (!e.own) lookRows.write(e.row, first.mat, first.u);
      // faded back: as far as its first part is now (fading, they fade in step)
      if (e.see) e.mat.opacity = first.opacity;
      e.idle = 0;
      // what all its parts have, as it may be now (a section, the set's outline colour)
      e.mat.clippingPlanes = cutsOf(section, null, e.mat.clippingPlanes);
      e.edgeMat.clippingPlanes = section ? e.edgePlanes : null;
      e.edgeMat.color.copy(first.edgeMat.color);
      e.edgeMat.opacity = first.edgeMat.opacity;
      if (e.b.set(l, first.edges.visible, !!first.bevel?.visible, this.geos.get(first.geoKey)?.together ?? null)) changed = true;
    }
    lookRows.flush();
    // a lot none of whose parts is at rest draws nothing, and goes after a while (they may well be back: a hover ends)
    let idle = false;
    for (const [key, e] of [...this.batches]) {
      if (want.get(key)?.length) continue;
      if (!e.idle) {
        e.idle = now;
        if (e.b.set([], false, false)) changed = true;
      } else if (now - e.idle > BATCH_KEEP_MS) this.dropBatch(key);
      if (this.batches.has(key)) idle = true;
    }
    // sorted again once it is time for an idle lot to go
    if (idle) this.batchSweepAt = now + BATCH_KEEP_MS;
    const members = this.members;
    members.length = 0;
    let i = 0;
    for (const o of this.parts.values()) {
      const key = keys[i++];
      o.batched = key !== null && this.batches.has(key);
      if (o.batched) members.push(o);
    }
    if (changed || !this.togetherHolds()) {
      // (the lots show their outlines as just set)
      this.outlines.clear(false);
      this.decorTogether.clear();
      this.decorAllTogether.clear();
      this.outlinesAt = now + OUTLINES_AFTER_MS;
    } else if (this.outlines.whole) for (const b of this.outlines.lots) b.edges.visible = false;
    return changed;
  }

  /**
   * Whether the outlines and decorations drawn together (or being put together) still hold for the lots as they are
   * now set: each lot whose outlines they draw still draws copies, with its outline shown, alike to the one they are
   * drawn with; and no decoration came or went since.
   */
  private togetherHolds(): boolean {
    const m = this.outlines.mat;
    for (const b of this.outlines.lots) {
      const e = this.batches.get(b.key);
      if (!e || e.b !== b || !b.count || !b.edges.visible) return false;
      const a = e.edgeMat.clippingPlanes ?? [];
      const c = m.clippingPlanes ?? [];
      if (!e.edgeMat.color.equals(m.color) || e.edgeMat.opacity !== m.opacity || a.length !== c.length || a.some((p, i) => p !== c[i])) return false;
    }
    return this.decorStamp === this.decorStampTogether;
  }
  /** counts each decoration put on a part or taken off (decorate, undecorate) */
  private decorStamp = 0;
  /** decorStamp when the decorations drawn together were begun */
  private decorStampTogether = 0;
  /** when lots none of whose parts is at rest are next looked at, to let them go */
  private batchSweepAt = 0;
  /** when the copies are next sorted for rounded edges that came (SORT_SOON_MS), and whether the picture then starts again */
  private sortSoonAt = 0;
  private bevelsCame = false;

  private sortSoon() {
    if (!this.sortSoonAt) this.sortSoonAt = performance.now() + SORT_SOON_MS;
    this.wake();
  }

  /** Begin drawing the outlines of the lots at rest in one draw: those drawn alike (colour, strength, cut), as the first is. */
  private mergeOutlines() {
    let ref: THREE.LineBasicMaterial | null = null;
    const lots: CopyBatch[] = [];
    for (const e of this.batches.values()) {
      if (!e.b.count || !e.b.edges.visible) continue;
      ref ??= e.edgeMat;
      const a = e.edgeMat.clippingPlanes ?? [];
      const b = ref.clippingPlanes ?? [];
      if (e.edgeMat.color.equals(ref.color) && e.edgeMat.opacity === ref.opacity && a.length === b.length && a.every((p, i) => p === b[i])) lots.push(e.b);
    }
    if (!ref || lots.length < 2) return;
    const m = this.outlines.mat;
    m.color.copy(ref.color);
    m.opacity = ref.opacity;
    m.clippingPlanes = ref.clippingPlanes ? [...ref.clippingPlanes] : null;
    this.outlines.start(lots);
  }

  /** Begin drawing the decorations of the parts drawn with their copies together, those drawn alike in one draw. */
  private mergeDecor() {
    const meshes: THREE.Mesh[] = [];
    this.decorStampTogether = this.decorStamp;
    for (const o of this.members) {
      // (a hovered part's decoration is on the hover's layer, as its solid is: it draws itself)
      if (!o.decor || !o.decor.d.object.visible || !o.group.visible || o.mesh.layers.isEnabled(L_HOVER)) continue;
      for (const m of o.decor.meshes) {
        // shown: it and everything it hangs from in the decoration
        let shown = true;
        for (let p: THREE.Object3D | null = m; p && p !== o.group; p = p.parent) if (!p.visible) shown = false;
        if (shown) meshes.push(m);
      }
    }
    this.decorTogether.start(meshes);
  }

  /** The parts whose decoration, all of it that shows, is now drawn with the others' (each of its meshes, lines too). */
  private noteDecorTogether() {
    const merged = new Set<THREE.Object3D>(this.decorTogether.sources);
    const all = this.decorAllTogether;
    all.clear();
    for (const o of this.members) {
      if (!o.decor) continue;
      let whole = true;
      o.decor.d.object.traverseVisible((x) => {
        const drawn = (x as THREE.Mesh).isMesh || (x as THREE.Line).isLine || (x as THREE.Points).isPoints || (x as THREE.Sprite).isSprite;
        if (drawn && !merged.has(x)) whole = false;
      });
      if (whole) all.add(o);
    }
  }

  /** Solids put together with their rounded edges (withBevel), for at most TOGETHER_MS: the lots drawing them then draw them so. */
  private putTogether(now: number) {
    const end = now + TOGETHER_MS;
    while (this.togetherDue.length && performance.now() < end) {
      const g = this.geos.get(this.togetherDue.shift()!);
      if (!g?.bevel || g.together !== undefined) continue;
      g.together = withBevel(g.mesh, g.bevel);
      if (g.together) this.sortSoon();
    }
  }

  /** The material copies at rest are drawn with together: theirs, as it is at rest. */
  /**
   * What a lot is drawn with: the material shared by the lots drawn with its shader (lotMaterials), its look in a row
   * of the looks' table; or, for a look with a shader of its own, a material of its own with its first part's look.
   */
  private batchLook(first: PartObj, see = 0): { mat: THREE.MeshPhysicalMaterial; edgeMat: THREE.LineBasicMaterial; row: number; own: boolean } {
    const family = lotFamily(first.mat);
    if (family !== null) {
      // (the lots faded to one strength share one: they are as far faded as each other, see SEE_KEY)
      const fk = see ? `${family}|${SEE_KEY}${see}` : family;
      let shared = this.lotMaterials.get(fk);
      if (!shared) {
        shared = this.newPartMaterial(first.look);
        // drawn with the shader the family is drawn with (its look is the lots' rows)
        const m = shared.mat;
        m.vertexColors = first.mat.vertexColors;
        m.clearcoat = first.mat.clearcoat;
        m.sheen = first.mat.sheen;
        m.anisotropy = first.mat.anisotropy;
        if (see) seeThroughLot(m, first.opacity);
        this.lotMaterials.set(fk, shared);
      }
      const edgeMat = new THREE.LineBasicMaterial({ color: first.edgeMat.color, transparent: true, opacity: first.edgeMat.opacity, depthWrite: false });
      patchEdgeMaterial(edgeMat, shared.u);
      const row = lookRows.take();
      lookRows.write(row, first.mat, first.u);
      return { mat: shared.mat, edgeMat, row, own: false };
    }
    const { mat, u } = this.newPartMaterial(first.look);
    const f = first.u;
    u.uDetail.value.copy(f.uDetail.value);
    u.uTint2.value.copy(f.uTint2.value);
    u.uTintAmt.value = f.uTintAmt.value;
    u.uNoiseScale.value = f.uNoiseScale.value;
    u.uEnvBoost.value = f.uEnvBoost.value;
    u.uPly.value.copy(f.uPly.value);
    u.uThreads.value = f.uThreads.value;
    u.uBevelR.value = f.uBevelR.value;
    u.uMake.value.copy(f.uMake.value);
    u.uKBox0.value.copy(f.uKBox0.value);
    u.uKBox1.value.copy(f.uKBox1.value);
    mat.anisotropy = first.mat.anisotropy;
    mat.vertexColors = first.mat.vertexColors;
    mat.color.copy(first.mat.color);
    if (see) seeThroughLot(mat, first.opacity);
    const edgeMat = new THREE.LineBasicMaterial({ color: first.edgeMat.color, transparent: true, opacity: first.edgeMat.opacity, depthWrite: false });
    patchEdgeMaterial(edgeMat, u);
    return { mat, edgeMat, row: 0, own: true };
  }

  private dropBatch(key: string) {
    const e = this.batches.get(key);
    if (!e) return;
    e.b.dispose();
    if (e.own) this.retire(e.mat);
    else lookRows.give(e.row);
    e.edgeMat.dispose();
    this.batches.delete(key);
  }

  /** Before a sample, while parts show what changed: the depth their shaders test against. */
  private drawChangeDepth() {
    const news: PartObj[] = [];
    for (const o of this.parts.values()) if (o.change) news.push(o);
    const olds = this.ghosts.filter((g) => g.change);
    if (!news.length && !olds.length) return;
    this.changeDepth ??= new ChangeDepth(this.renderer);
    const { width, height } = this.pipe;
    const depth = this.changeDepth.draw(
      this.camera,
      width,
      height,
      olds.filter((g) => g.group.visible).map((g) => g.mesh),
      news.filter((o) => o.group.visible && o.mesh.visible).map((o) => o.mesh),
    );
    const view = (u: PartUniforms, t: THREE.Texture) => {
      u.tChange.value = t;
      u.uChangeView.value.set(1 / width, 1 / height, this.camera.near, this.camera.far);
    };
    for (const o of news) view(o.u, depth.old);
    for (const g of olds) view(g.u, depth.new);
  }

  /**
   * End every effect now: parts arriving, changes sweeping, ripples and pulses (captures and films draw with buffers
   * of their own, and Esc skips them). A part fading out on its way out stays on its way.
   */
  private finishEffects() {
    for (const o of this.parts.values()) {
      if (o.change) {
        o.change = null;
        o.u.uChange.value.x = 0;
        o.u.uFlash.value = 0;
        o.u.uSweep.value.w = 0;
      }
      if (o.ripple) {
        o.ripple = null;
        o.u.uRippleAmt.value.x = 0;
      }
      this.endReveal(o);
      this.endArrival(o);
      if (o.pulse) {
        o.pulse = null;
        o.u.uPulse.value.w = 0;
      }
      if (o.dissolve && !o.removing) {
        o.dissolve = null;
        o.u.uDissolve.value = 0;
      }
      if (o.flash) {
        o.flash = null;
        o.u.uFlash.value = 0;
      }
    }
    for (const g of [...this.ghosts]) this.disposeGhost(g);
  }

  /** Whether any part is still arriving, changing, rippling or pulsing. */
  effectsRunning(): boolean {
    if (this.ghosts.length) return true;
    for (const o of this.parts.values()) if (o.reveal || o.arrive || o.change || o.ripple || o.pulse || o.flash || (o.dissolve && !o.removing)) return true;
    return false;
  }

  /** Skip what is playing (Esc): every effect jumps to its end, and a camera gone to see a change comes back at once. */
  skipEffects(): boolean {
    let arrived = false;
    for (const o of this.overlays) if (o.finishArrival?.()) arrived = true;
    if (arrived) this.needComposite = true;
    const any = this.effectsRunning() || !!this.visit;
    if (!any) return arrived;
    this.finishEffects();
    if (this.visit) {
      const v = this.visit;
      this.visit = null;
      this.camAnim = null;
      this.camera.position.copy(v.home.pos);
      this.controls.target.copy(v.home.target);
      this.controls.update();
    }
    this.changed = true;
    return true;
  }

  /** A check's result lands on these parts: one pulse, red for a new failure, green for one put right. */
  pulseParts(ids: Iterable<string>, kind: "fail" | "fixed") {
    if (this.display.reduceMotion) return;
    const c = kind === "fail" ? new THREE.Color(0xff4d5e).multiplyScalar(1.8) : new THREE.Color(0x3ddc97).multiplyScalar(1.4);
    const now = performance.now();
    let i = 0;
    for (const id of ids) {
      const o = this.parts.get(id);
      if (!o || o.removing) continue;
      o.pulse = { t0: now + Math.min(i++ * 30, 300), dur: PULSE_MS };
      this.wake();
      o.u.uPulse.value.set(c.r, c.g, c.b, 0);
    }
    this.changed = true;
  }

  /** A ring of light runs out over the part from the spot clicked. */
  private startRipple(id: string, at: THREE.Vector3) {
    const obj = this.parts.get(id);
    if (!obj || this.display.reduceMotion) return;
    // it runs out to the part's farthest corner
    const box = obj.mesh.geometry.boundingBox;
    if (!box) return;
    const c = new THREE.Vector3();
    let reach = 1;
    for (let k = 0; k < 8; k++) {
      c.set(k & 1 ? box.max.x : box.min.x, k & 2 ? box.max.y : box.min.y, k & 4 ? box.max.z : box.min.z).applyMatrix4(obj.group.matrixWorld);
      reach = Math.max(reach, c.distanceTo(at));
    }
    obj.ripple = { t0: performance.now(), dur: 900, reach };
    obj.u.uRipple.value.set(at.x, at.y, at.z, 0);
    obj.u.uRippleAmt.value.set(0, Math.max(0.5, reach * 0.07));
    this.changed = true;
  }

  private disposeGhost(g: Ghost) {
    this.root.remove(g.group);
    this.retire(g.mat);
    g.edgeMat.dispose();
    this.release(g.geoKey);
    this.ghosts = this.ghosts.filter((x) => x !== g);
  }

  /** Hidden parts that are to arrive as new ones do when they are next shown (the story strip: a design going together). */
  arriveWhenShown(ids: string[]) {
    this.coming = new Set(ids);
  }

  private bringOn(d: DisplayState) {
    if (!this.coming.size) return;
    const now = performance.now();
    let i = 0;
    for (const id of this.coming) {
      const o = this.parts.get(id);
      if (!o || d.reduceMotion || o.removing || !o.group.visible) continue;
      this.startReveal(o, now + Math.min(i++ * 14, 240));
    }
    this.coming.clear();
    if (i) this.wake();
  }

  /** A new part arrives: made in place (its outline traces, then it fills the way it is made), dropped in, or screwed in. */
  private startReveal(obj: PartObj, t0: number) {
    const kind = arrivalKind(obj.part);
    if (kind !== "make") return this.startArrival(obj, t0, kind);
    const geo = obj.mesh.geometry;
    const pos = geo.getAttribute("position") as THREE.BufferAttribute;
    geo.boundingBox ?? geo.computeBoundingBox();
    const bb = geo.boundingBox!;
    const fill = fillAxis(obj.part, geo.index ? { positions: pos.array, indices: geo.index.array } : null, { min: bb.min.toArray(), max: bb.max.toArray() });
    const dir = new THREE.Vector3(...fill.axis);
    if (fill.frame === "part") dir.transformDirection(obj.placement);
    // how far the part reaches along that way: D·(M p) = (Mᵀ D)·p + D·t
    const e = obj.placement.elements;
    const ax = dir.x * e[0] + dir.y * e[1] + dir.z * e[2];
    const ay = dir.x * e[4] + dir.y * e[5] + dir.z * e[6];
    const az = dir.x * e[8] + dir.y * e[9] + dir.z * e[10];
    const a0 = dir.x * e[12] + dir.y * e[13] + dir.z * e[14];
    const P = pos.array;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i + 2 < P.length; i += 3) {
      const v = ax * P[i] + ay * P[i + 1] + az * P[i + 2];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!Number.isFinite(lo)) return;
    lo += a0;
    hi += a0;
    const pad = Math.max(0.5, (hi - lo) * 0.02);
    obj.reveal = { t0, dur: ARRIVE_MS.make, sMin: lo - pad, sMax: hi + pad, dir, plane: new THREE.Plane(dir.clone().negate(), lo - pad) };
    obj.u.uScan.value.set(1, lo - pad, Math.max(0.6, (hi - lo) * 0.06));
    // a printed part's band shows its layers, coarser than they are when they would be too fine to make out
    obj.u.uScanDir.value.set(dir.x, dir.y, dir.z, fill.layer > 0 ? Math.max(fill.layer, (hi - lo) / 36) : 0);
    // the outline draws itself in first
    this.traceOrderFor(obj.geoKey);
    obj.u.uTrace.value.set(-0.01, 1, lo - pad, hi - lo + 2 * pad);
    this.applyMaterial(obj);
  }

  /** A bought part drops into place; a screw spins down its thread. Both fade in as they come. */
  private startArrival(obj: PartObj, t0: number, kind: "drop" | "screw") {
    const box = this.worldBox(obj);
    const f = obj.part.fastener;
    if (kind === "screw" && f) {
      const { travel, turns } = screwTravel(f.length, f.headD);
      obj.arrive = { t0, dur: ARRIVE_MS.screw, kind, travel, axis: new THREE.Vector3(...f.outward).normalize(), pivot: new THREE.Vector3(...f.headTop), turns, landed: false };
    } else {
      const size = box.getSize(new THREE.Vector3()).length();
      obj.arrive = { t0, dur: ARRIVE_MS.drop, kind: "drop", travel: Math.min(120, Math.max(10, size * 0.9)), axis: new THREE.Vector3(0, 0, 1), pivot: new THREE.Vector3(), turns: 0, landed: false };
    }
    obj.dissolve = { t0, dur: kind === "screw" ? 220 : 280, out: false };
    obj.u.uDissolve.value = 1;
    obj.edgeMat.opacity = 0;
  }

  /** The order a mesh's outline draws in, worked out the first time one of its parts arrives. */
  private traceOrderFor(key: string) {
    const g = this.geos.get(key);
    if (!g || g.edges.getAttribute("aOrder")) return;
    const E = g.edges.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (E) g.edges.setAttribute("aOrder", new THREE.BufferAttribute(traceOrder(E.array, g.edgeGroups), 1));
  }

  private endReveal(obj: PartObj) {
    if (!obj.reveal && obj.u.uTrace.value.y === 0) return;
    obj.reveal = null;
    obj.u.uScan.value.x = 0;
    obj.u.uTrace.value.y = 0;
    this.applyMaterial(obj);
  }

  private endArrival(obj: PartObj) {
    if (!obj.arrive) return;
    obj.arrive = null;
    this.applyMaterial(obj);
  }

  private startDissolveIn(obj: PartObj, now: number) {
    this.endReveal(obj);
    obj.dissolve = { t0: now + 90, dur: 620, out: false };
    obj.u.uDissolve.value = 1;
    obj.flash = { t0: now + 300, dur: 1100 };
  }

  /** While the material picker is open the selection keeps its outline but drops its tint. */
  setMaterialMode(on: boolean) {
    this.materialMode = on;
    this.needComposite = true;
  }

  /** Show a material on parts without changing the design (material picker hover). */
  setOverride(ids: string[], o: AppearanceOverride | null) {
    this.overrides.clear();
    if (o) for (const id of ids) this.overrides.set(id, o);
    // applyMaterial flags a redraw only for parts whose look actually changed
    for (const obj of this.parts.values()) this.applyMaterial(obj);
  }

  private applyMaterial(obj: PartObj) {
    this.batchesDirty = true;
    this.partsLooked = false;
    const d = this.display;
    const p = obj.part;
    const look = this.lookFor(p);
    // imported bodies whose faces carry their own colours keep them, except while a material is previewed
    const faceColors = !!p.imported?.faceColors && !!obj.mesh.geometry.getAttribute("color") && !this.overrides.has(p.id);
    if (look !== obj.look || obj.mat.vertexColors !== faceColors) {
      const recompile = (look.transmission > 0) !== (obj.look.transmission > 0) || obj.mat.vertexColors !== faceColors;
      obj.look = look;
      applyAppearance(obj.mat, obj.u, look);
      obj.mat.vertexColors = faceColors;
      if (faceColors) obj.mat.color.set(0xffffff);
      if (recompile) obj.mat.needsUpdate = true;
      this.changed = true;
    }
    // plywood's plies run through the sheet's thickness, which its box tells
    const bb = look.detail === Detail.Plywood ? obj.mesh.geometry.boundingBox : null;
    if (bb) obj.u.uPly.value.fromArray(plyLayout(bb.min.toArray(), bb.max.toArray()));
    // the marks of how it was made: a print's seam, a mill's arcs, a lathe's rings, a moulding's parting line
    const [make, makeValue] = makeFor(p.process);
    applyMake(obj.mat, obj.u, look, make, makeValue, obj.mesh.geometry.boundingBox);
    const selected = d.selected.has(obj.id);
    const hovered = d.hovered === obj.id;
    const focusSet = d.focus.size ? d.focus : d.isolate && d.selected.size ? d.selected : null;
    const ghost = (focusSet && !focusSet.has(obj.id)) || (d.xray && !selected);
    obj.opacityTarget = ghost ? (d.xray ? 0.2 : 0.08) : (this.ghosted.get(obj.id) ?? 1);
    if (d.reduceMotion) obj.opacity = obj.opacityTarget;
    const visible = !d.hidden.has(obj.id) && !p.hidden && !this.replaced.has(obj.id);
    obj.group.visible = visible;
    // the outline of a part being made shows whatever the edges setting is: it draws the part in
    obj.edges.visible = ((d.edges && !this.photoLookOn) || selected || hovered || obj.u.uTrace.value.y > 0) && !obj.links?.object.visible && !obj.line?.mesh.visible;
    obj.mesh.layers.set(0);
    if (visible && obj.opacityTarget >= 1 && !obj.removing) {
      // a part still arriving leaves no contact shadow where it hasn't got to yet
      if (!obj.reveal && !obj.arrive) obj.mesh.layers.enable(L_OPAQUE);
      if (selected) obj.mesh.layers.enable(L_SEL);
      if (hovered && !selected) obj.mesh.layers.enable(L_HOVER);
    }
    if (obj.decor) for (const m of obj.decor.meshes) m.layers.mask = obj.mesh.layers.mask;
    if (obj.bevel) obj.bevel.layers.mask = obj.mesh.layers.mask & PLAIN_LAYERS;
    this.applyOpacity(obj);
    this.updateClipping(obj);
    const sig = `${visible}|${obj.opacityTarget}|${obj.edges.visible}`;
    if (sig !== obj.sig) {
      obj.sig = sig;
      this.changed = true;
      this.stillStamp++;
    }
  }

  private applyOpacity(obj: PartObj) {
    this.batchesDirty = true;
    const o = obj.opacity;
    const transparent = o < 0.999;
    // (its shader is the same either way: nothing for the card to build)
    obj.mat.opacity = o;
    setSeeThrough(obj.mat, transparent);
    obj.mat.depthWrite = !transparent;
    const cast = !transparent && !obj.removing && !obj.arrive;
    if (obj.mesh.castShadow !== cast) this.stillStamp++;
    obj.mesh.castShadow = cast;
    // a see-through part's bands would show as lines over its faces
    if (obj.bevel) obj.bevel.visible = !transparent && !!this.geos.get(obj.geoKey)?.bevel;
    if (obj.decor) {
      for (const mat of obj.decor.mats) {
        const t = transparent || !!mat.userData.decal;
        mat.opacity = o;
        setSeeThrough(mat, t);
        mat.depthWrite = !t;
      }
      for (const m of obj.decor.meshes) m.castShadow = !transparent && !obj.removing && m.userData.shadow !== false;
    }
    obj.edgeMat.opacity = this.preset.edge.alpha * (transparent ? Math.min(1, o * 1.4) : 1);
  }

  private updateClipping(obj: PartObj) {
    this.batchesDirty = true;
    const planes: THREE.Plane[] = [];
    if (this.sectionAnim.on) planes.push(this.sectionPlane);
    if (obj.reveal) planes.push(obj.reveal.plane);
    obj.cuts = planes.length ? planes : null;
    // the shadow of a part filling in fills in with it
    const clipShadows = !!obj.reveal;
    // The part itself always has two planes, one standing for nothing where it is not cut: its shader is then the
    // same cut or whole, and the card has nothing to build at the first section (see partShader.ts).
    const two = cutsOf(this.sectionAnim.on ? this.sectionPlane : null, obj.reveal?.plane ?? null, obj.mat.clippingPlanes);
    const changed = obj.mat.clippingPlanes !== two || obj.mat.clipShadows !== clipShadows;
    const capChanged = (obj.cap$.mat.clippingPlanes?.length ?? 0) !== planes.length;
    obj.mat.clippingPlanes = two;
    obj.mat.clipShadows = clipShadows;
    // the outline shows above the fill: only the section cuts it
    const edgePlanes = this.sectionAnim.on ? [this.sectionPlane] : null;
    const edgesChanged = (obj.edgeMat.clippingPlanes?.length ?? 0) !== (edgePlanes?.length ?? 0);
    obj.edgeMat.clippingPlanes = edgePlanes;
    if (obj.decor) for (const mat of obj.decor.mats) mat.clippingPlanes = cutsOf(two[0], two[1], mat.clippingPlanes);
    obj.cap$.mat.clippingPlanes = planes.length ? planes : null;
    obj.cap.visible = (this.sectionAnim.on || !!obj.reveal) && obj.opacity >= 0.999;
    obj.cap$.uGlowAmt.value = obj.reveal ? 1 : 0;
    obj.cap$.mat.color.set(obj.look.color).multiplyScalar(0.85);
    if (changed) obj.mat.needsUpdate = true;
    if (capChanged) obj.cap$.mat.needsUpdate = true;
    if (edgesChanged) obj.edgeMat.needsUpdate = true;
  }

  setDisplay(d: DisplayState) {
    const was = this.display;
    this.display = d;
    // Only the hovered part changed, or nothing did (the view handing on a hover already shown): the parts it touches
    // are looked at again, not all of them, which for a design of a few hundred parts is most of a frame.
    const hoverOnly = this.shownEpoch === this.lookEpoch && sameButHover(was, d);
    if (hoverOnly) {
      if (was.hovered !== d.hovered) {
        // and the copies are sorted again only when the hover changed how one of them is drawn with the others (its
        // outline, shown while hovered with outlines off): sorting them goes through every part
        const dirty = this.batchesDirty;
        // (nor is there anything new to look over for shaders: see hoverOnly)
        const looked = this.partsLooked;
        let regroup = false;
        for (const id of [was.hovered, d.hovered]) {
          const o = id ? this.parts.get(id) : undefined;
          if (!o) continue;
          const before = this.plainKey(o);
          this.applyMaterial(o);
          if (this.plainKey(o) !== before) regroup = true;
        }
        if (!regroup) this.batchesDirty = dirty;
        this.partsLooked = looked && !regroup;
      }
    } else {
      for (const obj of this.parts.values()) this.applyMaterial(obj);
      this.shownEpoch = this.lookEpoch;
      this.bringOn(d);
    }
    const grid = d.grid && !this.photoLookOn;
    if (this.grid.visible !== grid) this.changed = true;
    this.grid.visible = grid;
    this.updateInterferenceLook();
    const now = performance.now();
    const still = d.reduceMotion;
    const sk = [...d.selected].sort().join(",");
    if (sk !== this.selKey) {
      // parts new to the selection come in (those already in it stay as they are) and its glow swells once; parts
      // taken out of it go, from as strongly as they showed
      const gone = [...was.selected].filter((id) => !d.selected.has(id));
      const added = [...d.selected].filter((id) => !was.selected.has(id));
      if (gone.length && !still) {
        this.selGone.set(now, gone.every((id) => this.selFresh.has(id)) ? this.selIn.at(now) : 1, 0, SEL_OUT_MS);
        for (const id of gone) this.selOut.add(id);
      }
      for (const id of d.selected) this.selOut.delete(id);
      for (const id of this.selFresh) if (!d.selected.has(id)) this.selFresh.delete(id);
      if (added.length && !still) {
        for (const id of added) this.selFresh.add(id);
        this.selIn.set(now, 0, 1, SEL_IN_MS);
        this.selPulseAt = now;
      }
      this.selKey = sk;
      this.maskDirty = true;
    }
    // the hover outline, on a part not selected: a new one comes in, the one before goes (or comes back)
    const hk = d.hovered && !d.selected.has(d.hovered) ? d.hovered : "";
    if (hk !== this.hoverKey) {
      const back = hk && hk === this.hoverOut ? this.hoverGone.at(now) : 0;
      if (this.hoverKey && !still) {
        this.hoverOut = this.hoverKey;
        this.hoverGone.set(now, this.hoverIn.at(now), 0, HOVER_OUT_MS);
      } else if (hk === this.hoverOut) this.hoverOut = null;
      this.hoverIn.set(now, back, 1, still ? 0 : HOVER_IN_MS);
      this.hoverKey = hk;
      this.maskDirty = true;
    }
    if (hoverOnly && !this.composeNow && !this.changed) this.hoverOnly = true;
    this.needComposite = true;
  }

  /**
   * A step on with the selection's and the hover's outlines coming and going: parts coming into or going out of the
   * selection are drawn into the mask as strongly as they show, so it is drawn again meanwhile; the hover's strengths
   * are the composite's. Whether any is still going.
   */
  private stepFades(now: number, dt: number): boolean {
    let busy = false;
    if (this.selFresh.size) {
      if (this.selIn.done(now)) this.selFresh.clear();
      this.maskDirty = true;
      busy = true;
    }
    if (this.selOut.size) {
      if (this.selGone.done(now)) this.selOut.clear();
      this.maskDirty = true;
      busy = true;
    }
    if (this.hoverKey && !this.hoverIn.done(now)) busy = true;
    if (this.hoverOut) {
      if (this.hoverGone.done(now)) this.hoverOut = null;
      busy = true;
    }
    if (this.selPulseAt >= 0) {
      if (now - this.selPulseAt >= SEL_PULSE_MS || this.display.reduceMotion) this.selPulseAt = -1;
      busy = true;
    }
    // the selection's tint while materials are being chosen
    const fillTarget = this.materialMode ? 0 : 1;
    if (Math.abs(this.selFill - fillTarget) > 0.004) {
      this.selFill += (fillTarget - this.selFill) * (this.display.reduceMotion ? 1 : Math.min(1, dt * 14));
      busy = true;
    }
    return busy;
  }

  /** Show a part as hovered at once, in the frame drawn next (the view's own state follows, from onHover). */
  showHover(id: string | null) {
    if (this.display.hovered !== id) this.setDisplay({ ...this.display, hovered: id });
  }

  setSection(s: { on: boolean; axis: "x" | "y" | "z"; t: number; flip: boolean }) {
    const wasOn = this.section.on;
    const axisChanged = s.axis !== this.section.axis || s.flip !== this.section.flip;
    this.section = { ...s };
    if (s.on && (!wasOn || axisChanged)) {
      // slide in from the uncut side
      this.sectionAnim.t = s.flip ? 0 : 1;
      if (this.display.reduceMotion) this.sectionAnim.t = s.t;
    }
    if (s.on) this.sectionAnim.on = true;
    if (!s.on && this.display.reduceMotion) this.sectionAnim.on = false;
    this.placeSection();
    for (const obj of this.parts.values()) this.updateClipping(obj);
    this.clipOverlays();
    this.changed = true;
  }

  // ---------- overlays ----------

  addOverlay(o: SceneOverlay) {
    this.overlays.add(o);
    this.overlay.add(o.object);
    this.syncOverlays();
  }

  removeOverlay(o: SceneOverlay) {
    if (!this.overlays.delete(o)) return;
    this.overlay.remove(o.object);
    this.syncOverlays();
  }

  /** An overlay changed which parts it replaces or fades. */
  overlaysChanged() {
    this.syncOverlays();
  }

  // ---------- machine pose ----------

  private pose: Map<string, [number, number, number] | THREE.Matrix4> | null = null;

  /**
   * Move parts from where the design shows them, e.g. a printer's axes through their travel, or a part carried on one
   * that bends under load (an offset, or a motion in world space; null: as designed). `dragged`: a person drags them
   * (by a handle, or the parts themselves), and the sky map waits for them to stand still (see beforeSample).
   */
  setPose(offsets: Map<string, [number, number, number] | THREE.Matrix4> | null, dragged = false) {
    if (!offsets && !this.pose) return;
    // the same pose again (a drag's pointer moved less than its step): the picture goes on as it is
    const same = !!offsets && !!this.pose && samePose(offsets, this.pose);
    // parts posed now, or no longer, draw themselves or with their copies again (see plainKey), and the lamps' maps
    // kept of the others are of other parts than move now
    if (!sameParts(offsets, this.pose)) {
      this.batchesDirty = true;
      this.still.forget();
      this.contact.forget();
      this.mirror.forget();
    }
    const was = this.pose;
    this.pose = offsets;
    this.poseDragged = !!offsets && dragged;
    if (!same) {
      this.posing = true;
      this.changed = true;
      this.posing = false;
      this.posedAt = performance.now();
      // the parts posed before and now are placed again: with nothing else changed, animate passes over the rest
      // (placing all of the robot dog's 560 parts at each move of a drag was a millisecond of its frame on dan's PC)
      for (const m of [was, offsets]) if (m) for (const id of m.keys()) {
        const o = this.parts.get(id);
        if (o) o.quiet = -1;
      }
    }
  }

  private fallen: Map<string, THREE.Matrix4> | null = null;

  /**
   * Where "let go" has taken parts from where they are drawn (a motion in world space, by part id; null: as
   * designed). Kept apart from setPose, so a drag or an overlay that poses the machine does not put them back.
   */
  setLetGo(poses: Map<string, THREE.Matrix4> | null) {
    if (!poses && !this.fallen) return;
    this.fallen = poses;
    this.changed = true;
  }

  // ---------- fastenings ----------

  private carried: Map<string, { motion: Motion }> | null = null;
  private loose: Map<string, { axis: [number, number, number]; play: number }> | null = null;

  /** Motions carried through fastenings (a screw and its nut turn with the part they hold) and loose fasteners that rattle; null for none. */
  setHolds(h: { carried: Map<string, { motion: Motion }>; loose: Map<string, { axis: [number, number, number]; play: number }> } | null) {
    if (!h && !this.carried && !this.loose) return;
    this.carried = h?.carried ?? null;
    this.loose = h?.loose?.size ? h.loose : null;
    this.changed = true;
  }

  private ropes: Map<string, RopeDraw> | null = null;
  /** ropes were drawn as lines last frame: one more pass puts their solids back when the ropes go */
  private hasRopeLines = false;

  /** The design's ropes, by the id of the part each is drawn as, so they can be drawn moving with what they run on; null for none. */
  setRopes(r: Map<string, RopeDraw> | null) {
    if (!r?.size && !this.ropes) return;
    this.ropes = r?.size ? r : null;
    this.changed = true;
  }

  // ---------- decorations ----------

  /** Draw extra detail with the parts the decorator knows (null for none). */
  setDecorator(d: Decorator | null) {
    this.decorator = d;
    this.redecorate();
  }

  /** Ask the decorator again for every part, after what it draws from has changed. */
  redecorate() {
    for (const obj of this.parts.values()) if (!obj.removing) this.decorate(obj);
    this.syncOverlays();
    this.changed = true;
  }

  private decorate(obj: PartObj) {
    const surface: PartSurface = { key: obj.geoKey, geometry: obj.mesh.geometry };
    const key = this.decorator?.key(obj.part, surface) ?? null;
    if ((obj.decor?.key ?? null) === key) return;
    if (key === null) return this.undecorate(obj);
    // not ready yet: keep showing the one it has until the new one is
    const d = this.decorator!.make(obj.part, surface);
    if (!d) return;
    this.undecorate(obj);
    const meshes: THREE.Mesh[] = [];
    const mats = new Set<THREE.Material>();
    d.object.traverse((o) => {
      if (!(o as THREE.Mesh).isMesh) return;
      const m = o as THREE.Mesh;
      m.userData.partId = obj.id;
      meshes.push(m);
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        mat.userData.decal ??= mat.transparent;
        mats.add(mat);
      }
    });
    obj.group.add(d.object);
    obj.decor = { d, key, meshes, mats: [...mats] };
    this.batchesDirty = true;
    this.decorStamp++;
    this.stillStamp++;
    // drawn as the part is from the first: see-through or solid, and cut as it is (one shader for each, see partShader.ts)
    this.applyOpacity(obj);
    this.updateClipping(obj);
    for (const id of d.hides ?? []) this.decorHidden.add(id);
    this.decorHiddenDirty ||= !!d.hides?.length;
  }

  private undecorate(obj: PartObj) {
    const dc = obj.decor;
    if (!dc) return;
    this.batchesDirty = true;
    this.decorStamp++;
    this.stillStamp++;
    obj.group.remove(dc.d.object);
    dc.d.dispose();
    obj.decor = null;
    if (dc.d.hides?.length) {
      this.decorHidden = new Set([...this.parts.values()].flatMap((p) => [...(p.decor?.d.hides ?? [])]));
      this.decorHiddenDirty = true;
    }
    this.changed = true;
  }

  private syncOverlays() {
    this.decorHiddenDirty = false;
    this.replaced = new Set([...[...this.overlays].flatMap((o) => [...o.replaces]), ...this.decorHidden]);
    this.lookEpoch++;
    this.ghosted = new Map([...this.overlays].flatMap((o) => [...(o.ghosts ?? [])]));
    this.lookEpoch++;
    // applyMaterial restarts the accumulation for parts that appear or disappear
    for (const obj of this.parts.values()) this.applyMaterial(obj);
    this.clipOverlays();
    this.needComposite = true;
  }

  private clipOverlays() {
    for (const o of this.overlays) o.setClipping?.(this.sectionAnim.on ? [this.sectionPlane] : null);
  }

  /** Redraw the overlays (the accumulated image of the model stays as it is). */
  invalidate() {
    this.needComposite = true;
  }

  /** A raycaster from the camera through a point on screen, in client coordinates. */
  raycasterAt(clientX: number, clientY: number): THREE.Raycaster {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const r = new THREE.Raycaster();
    r.setFromCamera(ndc, this.camera);
    return r;
  }

  /** The section plane while a section is on, so overlays can skip what it cuts away. */
  activeSection(): THREE.Plane | null {
    return this.sectionAnim.on ? this.sectionPlane : null;
  }

  /** Fill the depth buffer of the current target with the visible opaque parts, so overlays hide behind them. */
  private overlayDepth(cam: THREE.PerspectiveCamera = this.camera) {
    const r = this.renderer;
    // the view's own depth, kept from its first sample: no pass over every part each frame an analysis shows
    if (cam === this.camera && this.pipe.writeViewDepth(r.getRenderTarget(), cam)) return;
    const prevMask = cam.layers.mask;
    const prevClip = r.clippingPlanes;
    const saveShadow = r.shadowMap.autoUpdate;
    r.shadowMap.autoUpdate = false;
    r.clearDepth();
    r.clippingPlanes = this.sectionAnim.on ? [this.sectionPlane] : [];
    this.scene.overrideMaterial = this.depthOnly;
    cam.layers.set(L_OPAQUE);
    r.render(this.scene, cam);
    this.scene.overrideMaterial = null;
    cam.layers.mask = prevMask;
    r.clippingPlanes = prevClip;
    r.shadowMap.autoUpdate = saveShadow;
  }

  /** The section's axis, and the span it slides along (from a little before the model to a little past it), mm. */
  private sectionSpan(): { axis: 0 | 1 | 2; from: number; span: number } {
    const axis = this.section.axis === "x" ? 0 : this.section.axis === "y" ? 1 : 2;
    const lo = this.bounds.min.getComponent(axis);
    const hi = this.bounds.max.getComponent(axis);
    const pad = (hi - lo) * 0.002 + 0.01;
    return { axis, from: lo - pad, span: hi - lo + 2 * pad };
  }

  /** Puts the section's plane at `t` at once, so it keeps up with the arrow dragging it rather than sliding after. */
  sectionAt(t: number) {
    if (!this.section.on) return;
    this.sectionAnim.t = t;
    this.placeSection();
    this.sceneMoved = true;
    this.invalidate();
  }

  /**
   * Where the section's plane is drawn (it slides to where it is set), for the arrow that drags it; null when off.
   */
  sectionGrip(): { at: THREE.Vector3; axis: 0 | 1 | 2; xOf: (t: number) => number; tOf: (x: number) => number } | null {
    if (!this.section.on) return null;
    const { axis, from, span } = this.sectionSpan();
    const xOf = (t: number) => from + span * t;
    return { at: this.bounds.getCenter(new THREE.Vector3()).setComponent(axis, xOf(this.sectionAnim.t)), axis, xOf, tOf: (x) => (x - from) / span };
  }

  private placeSection() {
    this.stillStamp++;
    const { axis: ax, from, span } = this.sectionSpan();
    const c = from + span * this.sectionAnim.t;
    const n = new THREE.Vector3();
    n.setComponent(ax, this.section.flip ? 1 : -1);
    this.sectionPlane.set(n, this.section.flip ? -c : c);
    // the outline drawn where the plane cuts the model's bounds
    const size = this.bounds.getSize(new THREE.Vector3()).multiplyScalar(1.12);
    const center = this.bounds.getCenter(new THREE.Vector3());
    center.setComponent(ax, c);
    const m = new THREE.Matrix4();
    if (ax === 0) m.makeBasis(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(1, 0, 0)).scale(new THREE.Vector3(size.y, size.z, 1));
    else if (ax === 1) m.makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0)).scale(new THREE.Vector3(size.x, size.z, 1));
    else m.scale(new THREE.Vector3(size.x, size.y, 1));
    m.setPosition(center);
    this.sectionFrame.matrix.copy(m);
    this.sectionFill.matrix.copy(m);
    this.sectionFrame.matrixWorldNeedsUpdate = true;
    this.sectionFill.matrixWorldNeedsUpdate = true;
  }

  setExplode(f: number) {
    const big = Math.abs(f - this.explodeAmt) > 0.15;
    this.explodeAmt = f;
    this.assembly = null;
    const plan = f > 0 || this.explodeShown > 0 ? this.explodePlan() : null;
    if (big) this.frameExploded(f, plan);
    if (big && !this.display.reduceMotion && plan?.stages) {
      // switched on or off: play the steps in turn (fasteners first going out, last coming back)
      this.explodeTween = { from: this.explodeShown, to: f, t0: performance.now(), dur: 1000 * Math.min(2.4, 0.5 + 0.22 * plan.stages) * Math.abs(f - this.explodeShown) };
    } else {
      this.explodeTween = null;
      this.explodeShown = f;
      if (big && !this.display.reduceMotion) this.staggerExplode(f > 0);
    }
    this.changed = true;
  }

  /** the camera backed off to show an exploded view; it comes back in when the view closes */
  private explodeFitted = false;

  /** Back the camera off when the parts would come apart off screen, and in again when they go back together. */
  private frameExploded(f: number, plan: ExplodePlan | null) {
    if (f <= 0) {
      if (this.explodeFitted) this.fit("current", true);
      this.explodeFitted = false;
      return;
    }
    if (!plan) return;
    const at = explodeOffsets(plan, f);
    const box = new THREE.Box3();
    const b = new THREE.Box3();
    for (const [id, o] of this.parts) {
      if (o.removing || this.display.hidden.has(id)) continue;
      b.setFromObject(o.group).translate(o.explode.pos.clone().negate());
      const v = at.get(o.part.id);
      if (v) b.translate(new THREE.Vector3(v[0], v[1], v[2]));
      box.union(b);
    }
    if (box.isEmpty()) return;
    this.camera.updateMatrixWorld();
    const p = new THREE.Vector3();
    let off = false;
    for (let i = 0; i < 8 && !off; i++) {
      p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(this.camera);
      off = p.z > 1 || Math.abs(p.x) > 0.96 || Math.abs(p.y) > 0.9;
    }
    if (!off) return;
    this.fit("current", true, box.union(this.bounds));
    this.explodeFitted = true;
  }

  /** How to work out the exploded view of what is shown; called when it is first needed after each change. */
  setExplodePlanner(fn: (() => ExplodePlan | null) | null) {
    this.explodePlanner = fn;
    this.planStale = true;
    if (this.explodeAmt > 0 || this.assembly) this.changed = true;
  }

  /** The exploded view's plan, worked out now if the design changed since. */
  explodePlan(): ExplodePlan | null {
    if (this.planStale) {
      this.planStale = false;
      try {
        this.plan = this.explodePlanner?.() ?? null;
      } catch (e) {
        console.warn("exploded view plan failed", e);
        this.plan = null;
      }
    }
    return this.plan;
  }

  /** Parts start moving one after another: outermost first when opening, innermost first when closing. */
  private staggerExplode(opening: boolean) {
    const c = this.bounds.getCenter(new THREE.Vector3());
    const list = [...this.parts.values()].map((o) => ({ o, d: o.center.clone().applyMatrix4(o.placement).distanceTo(c) }));
    list.sort((a, b) => (opening ? b.d - a.d : a.d - b.d));
    const now = performance.now();
    const step = Math.min(28, 420 / Math.max(1, list.length));
    list.forEach((x, i) => (x.o.explode.hold = now + i * step));
  }

  /** Animate the assembly: start exploded, then bring the parts home one by one in design order. */
  playAssembly() {
    const here = [...this.parts.values()].filter((o) => !o.removing);
    if (!here.length) return;
    // in the order it goes together: each part after what it sits on, its screws once both sides are on
    const plan = this.explodePlan();
    const ids = new Set(here.map((o) => o.id));
    const planned = plan ? plan.order.filter((id) => ids.has(id)) : [];
    const order = [...planned, ...here.map((o) => o.id).filter((id) => !planned.includes(id))];
    const now = performance.now();
    for (const o of this.parts.values()) o.explode.hold = 0;
    this.explodeTween = null;
    this.explodeShown = this.explodeAmt;
    this.assembly = { t0: now + 450, order, at: new Map(order.map((id, i) => [id, i])) };
    this.changed = true;
  }

  setMotion(playing: boolean, speed: number) {
    this.playing = playing;
    this.speed = speed;
    this.changed = true;
  }

  /** The mechanism's driver angle (degrees) the view shows. */
  get motionAngle() {
    return this.angle;
  }

  /** Show the mechanism at a driver angle (degrees): a part the mechanism moves, dragged by hand. */
  setMotionAngle(deg: number) {
    if (!Number.isFinite(deg) || deg === this.angle) return;
    this.angle = deg;
    this.changed = true;
  }

  /** The group carrying a part's placement, explode offset and motion, for overlays that should move with it. */
  partGroup(id: string): THREE.Group | undefined {
    const obj = this.parts.get(id);
    return obj && !obj.removing ? obj.group : undefined;
  }

  /** A part's clipping planes and opacity, so overlays cut and ghost with it. */
  partLook(id: string): { planes: THREE.Plane[] | null; opacity: number } | undefined {
    const obj = this.parts.get(id);
    return obj ? { planes: obj.cuts, opacity: obj.mat.opacity } : undefined;
  }

  /**
   * Redraw on the next frame (after an overlay changes): the picture laid on the canvas again, the overlays over it.
   * They are drawn over the view's picture, not into it, so the picture goes on as it is (a change in which parts an
   * overlay hides or fades is overlaysChanged). Started again, it drew its shadows, the floor's shades and its mirror
   * image anew: the robot dog's cables, built a few a frame for seconds, held each such frame up for about 0.1 s on
   * dan's PC, photoreal or not.
   */
  requestRender() {
    this.needComposite = true;
    this.wake();
  }

  setInterferences(list: Interference[], focus: string[] | null) {
    for (const i of this.interferences) {
      this.interGroup.remove(i.obj);
      i.obj.geometry.dispose();
      (i.obj.material as THREE.Material).dispose();
    }
    this.interferences = [];
    this.focusCheck = focus ? new Set(focus) : null;
    for (const it of list) {
      if (!it.mesh) continue;
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.BufferAttribute(it.mesh.positions, 3));
      g.setAttribute("normal", new THREE.BufferAttribute(it.mesh.normals, 3));
      g.setIndex(new THREE.BufferAttribute(it.mesh.indices, 1));
      const m = new THREE.MeshBasicMaterial({ color: 0xff3b5c, transparent: true, opacity: 0.85, depthTest: false, depthWrite: false });
      const obj = new THREE.Mesh(g, m);
      obj.renderOrder = 10;
      this.interGroup.add(obj);
      this.interferences.push({ obj, id: `int:${it.a}|${it.b}` });
    }
    this.updateInterferenceLook();
    this.needComposite = true;
  }

  /** Show the closest points between two parts (null hides the line). */
  setMeasure(m: { a: [number, number, number]; b: [number, number, number] } | null) {
    const size = new THREE.Vector3();
    this.bounds.getSize(size);
    this.measure.set(m, Math.max(size.x, size.y, size.z, 20));
    this.needComposite = true;
  }

  private updateInterferenceLook() {
    for (const i of this.interferences) {
      const m = i.obj.material as THREE.MeshBasicMaterial;
      m.opacity = !this.focusCheck || this.focusCheck.has(i.id) ? 0.85 : 0.25;
    }
  }

  // ---------- camera ----------

  private computeBounds() {
    const box = new THREE.Box3();
    for (const obj of this.parts.values()) {
      if (obj.removing || (!obj.group.visible && !this.replaced.has(obj.id))) continue;
      const g = obj.mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      box.union(g.boundingBox!.clone().applyMatrix4(obj.placement));
    }
    if (!box.isEmpty()) this.bounds.copy(box);
    this.layoutStage();
    this.placeSection();
  }

  /**
   * Sizes every shadow-casting light's map to the model. Also when a light set is put in place: a light it brings is
   * new, and one made after the model was laid out (a set changed, or one that waited for the graphics card) would
   * keep the 10 units its map starts with, so that its shadows fell only on the middle of the model.
   */
  private fitShadows() {
    const size = this.bounds.getSize(new THREE.Vector3());
    // a low light throws its shadow far along the floor: each map reaches as far as its light's shadow does
    fitShadowMap(this.key.shadow, size, this.preset.key.el);
    this.casters.forEach((l, k) => fitShadowMap(l.shadow, size, this.preset.casters?.[k]?.el));
  }

  private layoutStage() {
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    this.bounds.getSize(size);
    this.bounds.getCenter(center);
    const r = Math.max(size.x, size.y, size.z, 20);
    const zFloor = this.bounds.min.z - Math.max(0.5, r * 0.004);
    const span = r * 14;
    this.grid.scale.set(span, span, 1);
    this.grid.position.set(center.x, center.y, zFloor);
    this.ground.scale.set(r * 8, r * 8, 1);
    this.ground.position.set(center.x, center.y, zFloor + 0.01);
    this.floorZ = zFloor;
    this.pipe.floorZ = zFloor;
    this.groundLit.layout(center, zFloor - Math.max(0.01, r * 0.0002), r * 1.6, r * 5);
    this.mirrorPlane.mesh.scale.set(r * 8, r * 8, 1);
    this.mirrorPlane.mesh.position.set(center.x, center.y, zFloor + 0.005);
    this.mirrorPlane.fade.value.set(center.x, center.y, r * 0.4, r * 2.2);
    const cell = Math.pow(10, Math.floor(Math.log10(r / 4)));
    this.gridMat.uniforms.uCell.value = Math.max(cell, 1);
    this.gridMat.uniforms.uFade.value = r * 3.5;
    this.gridMat.uniforms.uCenter.value.set(center.x, center.y, zFloor);
    this.fitShadows();
    this.placeKey(0);
    this.pipe.look.aoRadius = THREE.MathUtils.clamp(r * 0.06, 0.8, 60);
    // contact shadow: surfaces up to a third of the model's size above the floor darken it, the closest the most
    const reach = r * 0.3;
    this.contact.layout(center, zFloor, Math.max(size.x, size.y) * 0.5 + reach * 1.2, reach, new THREE.Vector2(size.x * 0.5, size.y * 0.5));
    // the sky map reaches further out: a tall model shades the floor about as far out as it is high
    this.sky.layout(center, zFloor, Math.max(size.x, size.y) * 0.5 + Math.max(size.z, reach) * 1.5, this.bounds.max.z);
    this.shadowStamp++;
    this.camera.near = Math.max(0.1, r / 400);
    this.camera.far = r * 60;
    this.camera.updateProjectionMatrix();
  }

  private presetDir(p: ViewPreset): THREE.Vector3 {
    switch (p) {
      case "front":
        return new THREE.Vector3(0, -1, 0.0001);
      case "back":
        return new THREE.Vector3(0, 1, 0.0001);
      case "left":
        return new THREE.Vector3(-1, 0, 0.0001);
      case "right":
        return new THREE.Vector3(1, 0, 0.0001);
      case "top":
        return new THREE.Vector3(0, -0.0001, 1);
      case "bottom":
        return new THREE.Vector3(0, -0.0001, -1);
      default:
        return new THREE.Vector3(0.9, -1.25, 0.85).normalize();
    }
  }

  /**
   * Depth of field on the selection while the view is still: the parts nearer and farther soften a little as the
   * image refines, which reads as the camera pulling focus. The lens is sized so the selection itself stays sharp
   * (its far side blurs by under a pixel). None in draft quality, under the photoreal view, or when turned off.
   */
  private focusLens(): { radius: number; focus: number } | null {
    if (this.render$.focusBlur === false || this.render$.quality === "draft" || this.photoLookOn) return null;
    const sel = this.display.selected;
    if (!sel.size) return null;
    const box = new THREE.Box3();
    for (const id of sel) {
      const o = this.parts.get(id);
      if (o && !o.removing && o.group.visible) box.expandByObject(o.mesh);
    }
    if (box.isEmpty()) return null;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const ahead = this.camera.getWorldDirection(new THREE.Vector3());
    const focus = sphere.center.clone().sub(this.camera.position).dot(ahead);
    if (focus <= this.camera.near * 4) return null;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2);
    const d = Math.max(sphere.radius, 1e-3);
    const sharp = (0.75 * 2 * focus * tanHalf * (focus + d)) / (d * Math.max(1, this.pipe.height));
    const radius = Math.min(focus * 0.007, sharp);
    return radius > focus * 1e-4 ? { radius, focus } : null;
  }

  /** Called when a build completes: frames the whole model once, unless the user already moved the camera. */
  settle() {
    if (!this.autoFit || !this.parts.size) return;
    this.autoFit = false;
    this.fit("iso", true);
  }

  /**
   * The section that best shows the inside at a spot on a face: through the spot, across the axis the view looks
   * along most (other than the face's own, which would only skim the surface), cutting away the side nearest the camera.
   */
  sectionThrough(point: [number, number, number], normal: [number, number, number]): { axis: "x" | "y" | "z"; t: number; flip: boolean } {
    const view = this.camera.position.clone().sub(this.controls.target);
    const own = [0, 1, 2].reduce((a, b) => (Math.abs(normal[b]) > Math.abs(normal[a]) ? b : a), 0);
    const ax = [0, 1, 2].filter((k) => k !== own).reduce((a, b) => (Math.abs(view.getComponent(b)) > Math.abs(view.getComponent(a)) ? b : a));
    const lo = this.bounds.min.getComponent(ax);
    const hi = this.bounds.max.getComponent(ax);
    // as placeSection() maps t to a position
    const pad = (hi - lo) * 0.002 + 0.01;
    const t = THREE.MathUtils.clamp((point[ax] - lo + pad) / (hi - lo + 2 * pad), 0, 1);
    return { axis: (["x", "y", "z"] as const)[ax], t, flip: this.camera.position.getComponent(ax) < point[ax] };
  }

  /**
   * Frame the given parts from the current viewing direction. With a point (a finding's place), the smallest of them
   * and some room round the point: the place is not lost in a large part (a pod a propeller's tip hits, not the whole
   * propeller).
   */
  focusOn(ids: string[], also?: [number, number, number]) {
    const boxes: THREE.Box3[] = [];
    for (const id of ids) {
      const p = this.parts.get(id);
      if (p && !p.removing) boxes.push(new THREE.Box3().expandByObject(p.group));
    }
    const size = (b: THREE.Box3) => (b.isEmpty() ? Infinity : b.getSize(new THREE.Vector3()).length());
    const box = new THREE.Box3();
    if (also) {
      const smallest = boxes.reduce<THREE.Box3 | null>((s, b) => (size(b) < (s ? size(s) : Infinity) ? b : s), null);
      if (smallest) box.copy(smallest);
      const p = new THREE.Vector3(...also);
      box.union(new THREE.Box3(p.clone().subScalar(8), p.clone().addScalar(8)));
    } else for (const b of boxes) box.union(b);
    if (box.isEmpty()) return;
    this.fit("current", true, box);
  }

  /**
   * What the panels over the view cover, px from each side. The model is framed in what is left and drawn centred on
   * it (the picture itself fills the view, behind the panels), and glides there when the panels change. A view the
   * person has not moved is framed again for the room it now has.
   */
  setInsets(to: Insets, animate = true) {
    const now = this.insetMove?.to ?? this.insets;
    if (now.l === to.l && now.r === to.r && now.t === to.t && now.b === to.b) return;
    if (!animate || this.display.reduceMotion || !this.hasFitted) {
      this.insetMove = null;
      this.insets = to;
      this.offCentre();
    } else this.insetMove = { t0: performance.now(), dur: 620, from: this.insets, to };
    if (this.framedByApp && this.hasFitted) this.fit("current", animate);
    this.changed = true;
    this.wake();
  }

  /** Puts the middle of what the panels leave free at the camera's axis, by skewing the picture (nothing is drawn twice, and rays and projections follow). */
  private offCentre() {
    const { l, r, t, b } = this.insets;
    const { w, h } = this.sizeSeen;
    if (l === r && t === b) {
      if (this.camera.view) this.camera.clearViewOffset();
    } else this.camera.setViewOffset(w, h, (r - l) / 2, (b - t) / 2, w, h);
  }

  /**
   * Where to look, and from how far back, so that a box fills what the panels leave free of the view, looking along
   * `dir` (from the target toward the camera). The whole model is measured by its parts' own boxes: the one box round
   * all of them has corners with nothing in them, and framed by those a flat, wide model came out small.
   */
  private freeFrame(box: THREE.Box3, dir: THREE.Vector3): { target: THREE.Vector3; dist: number } {
    const { l, r, t, b } = this.insetMove?.to ?? this.insets;
    const { w, h } = this.sizeSeen;
    const half = Math.tan((this.camera.fov * Math.PI) / 360);
    const kx = ((half * Math.max(w - l - r, w * 0.2)) / h) * FREE_FILL;
    const ky = ((half * Math.max(h - t - b, h * 0.2)) / h) * FREE_FILL;
    const right = new THREE.Vector3().crossVectors(this.camera.up, dir);
    if (right.lengthSq() < 1e-9) right.set(1, 0, 0);
    right.normalize();
    const up = new THREE.Vector3().crossVectors(dir, right);
    const target = box.getCenter(new THREE.Vector3());
    // each corner as (across, up, toward the camera) of the target
    const pts: number[] = [];
    const c = new THREE.Vector3();
    const add = (bx: THREE.Box3, m?: THREE.Matrix4) => {
      for (let i = 0; i < 8; i++) {
        c.set(i & 1 ? bx.max.x : bx.min.x, i & 2 ? bx.max.y : bx.min.y, i & 4 ? bx.max.z : bx.min.z);
        if (m) c.applyMatrix4(m);
        c.sub(target);
        pts.push(c.dot(right), c.dot(up), c.dot(dir));
      }
    };
    if (box === this.bounds)
      for (const o of this.parts.values()) {
        const g = o.mesh.geometry.boundingBox;
        if (g && !o.removing && (o.group.visible || this.replaced.has(o.id))) add(g, o.placement);
      }
    if (!pts.length) add(box);
    // The sides of the picture are planes through the camera: each says how far back it has to be for a given place
    // across (and up). The two sides that need the most meet where the camera goes, a little closer in for the other pair.
    const side = (k: number, i: number) => {
      let lo = -Infinity;
      let hi = -Infinity;
      for (let j = 0; j < pts.length; j += 3) {
        const z = pts[j + 2];
        lo = Math.max(lo, z - pts[j + i] / k);
        hi = Math.max(hi, z + pts[j + i] / k);
      }
      return { dist: (lo + hi) / 2, off: ((hi - lo) / 2) * k };
    };
    const x = side(kx, 0);
    const y = side(ky, 1);
    target.addScaledVector(right, x.off).addScaledVector(up, y.off);
    return { target, dist: Math.max(x.dist, y.dist) };
  }

  private framing(p: ViewPreset | "current", aspect: number, box: THREE.Box3 = this.bounds, viewDir?: THREE.Vector3, free = false) {
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, box === this.bounds ? 5 : 2);
    const dir = viewDir ? viewDir.clone().normalize() : p === "current" ? this.camera.position.clone().sub(this.controls.target).normalize() : this.presetDir(p);
    // under panels: in the room they leave, filled by the model as it looks from there
    if (free && (this.insetMove?.to ?? this.insets) !== NO_INSETS && !box.isEmpty()) {
      const { target, dist } = this.freeFrame(box, dir);
      return { pos: target.clone().add(dir.multiplyScalar(Math.max(dist, r * 1.15))), target };
    }
    const fov = (this.camera.fov * Math.PI) / 180;
    const fit = r / Math.sin(Math.min(fov, fov * aspect) / 2);
    return { pos: sphere.center.clone().add(dir.multiplyScalar(fit * 1.08)), target: sphere.center.clone() };
  }

  fit(p: ViewPreset | "current" = "current", animate = true, box?: THREE.Box3, dir?: THREE.Vector3) {
    this.growTo = null;
    this.framedByApp = !box;
    const { pos, target } = this.framing(p, this.camera.aspect, box, dir, true);
    if (!animate || this.display.reduceMotion) {
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      this.camAnim = null;
      // a jump: the picture starts afresh (a swing carries it on, frame by frame)
      this.changed = true;
    } else {
      // swing around the target along an arc rather than cutting through the model
      const fromOff = this.camera.position.clone().sub(this.controls.target);
      const toOff = pos.clone().sub(target);
      const angle = fromOff.angleTo(toOff);
      this.camAnim = {
        t0: performance.now(),
        dur: 520 + Math.min(1, angle / Math.PI) * 420,
        fromDir: fromOff.clone().normalize(),
        toDir: toOff.clone().normalize(),
        fromDist: fromOff.length(),
        toDist: toOff.length(),
        fromTarget: this.controls.target.clone(),
        toTarget: target,
      };
      this.wake();
    }
  }

  /**
   * Bring parts picked from a list (the parts tree, the checks, find) into view: when they are off screen, mostly
   * outside it or too small to make out, the camera flies to them the way it looks now and stays there, with some of
   * what is round them in view; when they are well in view it stays where it is.
   */
  showPicked(ids: string[]) {
    if (this.filming || this.sketching || !ids.length) return;
    const box = new THREE.Box3();
    for (const id of ids) {
      const p = this.parts.get(id);
      if (p && !p.removing && p.group.visible) box.union(new THREE.Box3().expandByObject(p.group));
    }
    if (box.isEmpty()) return;
    this.camera.updateMatrixWorld();
    const v = new THREE.Vector3();
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity,
      behind = false;
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      // a corner behind the camera: not in view
      if (v.clone().applyMatrix4(this.camera.matrixWorldInverse).z > -this.camera.near) behind = true;
      v.project(this.camera);
      x0 = Math.min(x0, v.x);
      x1 = Math.max(x1, v.x);
      y0 = Math.min(y0, v.y);
      y1 = Math.max(y1, v.y);
    }
    const area = Math.max(1e-6, (x1 - x0) * (y1 - y0));
    const shown = (Math.max(0, Math.min(x1, 0.94) - Math.max(x0, -0.94)) * Math.max(0, Math.min(y1, 0.94) - Math.max(y0, -0.94))) / area;
    const big = Math.max(x1 - x0, y1 - y0) / 2;
    if (!behind && shown > 0.85 && big > 0.07) return;
    // frame it with some of what is round it: at least a fifth of the model across
    const size = box.getSize(new THREE.Vector3()).length();
    const whole = this.bounds.isEmpty() ? size : this.bounds.getSize(new THREE.Vector3()).length();
    const across = Math.min(Math.max(size * 2.2, whole * 0.2), Math.max(size, whole));
    const c = box.getCenter(new THREE.Vector3());
    const half = (across / Math.sqrt(3)) * 0.5;
    this.takeCamera();
    this.fit("current", true, new THREE.Box3(c.clone().subScalar(half), c.clone().addScalar(half)));
  }

  /** The user has taken the camera: stop any move towards a view, the first framing and the turntable. */
  takeCamera() {
    this.wake();
    this.camAnim = null;
    this.growTo = null;
    this.visit = null;
    this.autoFit = false;
    this.framedByApp = false;
    if (this.turntable) {
      this.turntable = false;
      this.controls.autoRotate = false;
      this.onTurntableStop();
    }
  }

  /** Look at the model from a direction (an edge or corner of the view cube), framing it. */
  lookFrom(dir: [number, number, number]) {
    const d = new THREE.Vector3(...dir);
    if (d.lengthSq() < 1e-12) return;
    d.normalize();
    // straight down or up: lean a hair towards the front so up stays defined, as the top and bottom views do
    if (Math.abs(d.z) > 0.99999) d.set(0, -0.0001, Math.sign(d.z)).normalize();
    this.fit("current", true, undefined, d);
  }

  /** Turn the camera round its target as dragging the view cube does: across turns about Z, up and down tips it over the top. */
  orbitBy(dx: number, dy: number) {
    this.takeCamera();
    const t = this.controls.target;
    const off = this.camera.position.clone().sub(t);
    const r = off.length();
    if (r < 1e-9) return;
    const theta = Math.atan2(off.y, off.x) - dx * ORBIT_PER_PX;
    const phi = THREE.MathUtils.clamp(Math.acos(THREE.MathUtils.clamp(off.z / r, -1, 1)) - dy * ORBIT_PER_PX, 1e-4, Math.PI - 1e-4);
    this.camera.position.set(t.x + r * Math.sin(phi) * Math.cos(theta), t.y + r * Math.sin(phi) * Math.sin(theta), t.z + r * Math.cos(phi));
    this.camera.lookAt(t);
    // (the next frame sees the camera moved: the picture goes on in the new view)
    this.controls.update();
  }

  // ---------- picking ----------

  private pick(e: MouseEvent): string | null {
    return this.rayHit(e.clientX, e.clientY)?.object.userData.partId ?? null;
  }

  private rayHit(clientX: number, clientY: number, ghosts = false): THREE.Intersection | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    // parts drawn by an overlay (analysis results) are hidden but still pickable; see-through parts only when asked
    const pickable = (p: PartObj) => p.group.visible || (this.replaced.has(p.id) && !this.display.hidden.has(p.id) && !p.part.hidden);
    const meshes: THREE.Mesh[] = [];
    for (const p of this.parts.values()) if (pickable(p) && !p.removing && (ghosts || p.opacityTarget > 0.5)) meshes.push(p.mesh);
    // (only those whose bounds the ray crosses, and of each the nearest hit, unless a section cuts some away)
    const near = onRay(this.raycaster.ray, meshes);
    prepareRay(this.raycaster.ray, near);
    const rc = this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean };
    rc.firstHitOnly = !this.sectionAnim.on;
    let hits: THREE.Intersection[];
    try {
      hits = rc.intersectObjects(near, false);
    } finally {
      rc.firstHitOnly = false;
    }
    for (const h of hits) {
      if (this.sectionAnim.on && this.sectionPlane.distanceToPoint(h.point) < 0) continue;
      if (h.object.userData.partId) return h;
    }
    return null;
  }

  /** The nearest overlay hit in front of a part hit `before` mm along the ray, if any. */
  private overlayHit(clientX: number, clientY: number, before = Infinity): { o: SceneOverlay; hit: OverlayHit } | null {
    let best: { o: SceneOverlay; hit: OverlayHit } | null = null;
    for (const o of this.overlays) {
      if (!o.hitTest || !o.object.visible) continue;
      const hit = o.hitTest(this.raycasterAt(clientX, clientY));
      if (hit && hit.distance < before && (!best || hit.distance < best.hit.distance)) best = { o, hit };
    }
    return best;
  }

  /** The part and spot under a screen position. With ghosts, parts shown see-through (x-ray, sketching) count too. */
  hitAt(clientX: number, clientY: number, opts: { ghosts?: boolean } = {}): Hit | null {
    const h = this.rayHit(clientX, clientY, opts.ghosts);
    const obj = h && this.parts.get(h.object.userData.partId as string);
    if (!h || !obj) return null;
    const local = h.point.clone().applyMatrix4(h.object.matrixWorld.clone().invert());
    const n = (h.face?.normal ?? new THREE.Vector3(0, 0, 1)).clone();
    const localNormal = tuple(n);
    return { id: obj.id, local: tuple(local), point: tuple(local.clone().applyMatrix4(obj.placement)), normal: tuple(n.transformDirection(obj.placement)), localNormal };
  }

  /**
   * Where a spot on a part shows in the viewport, in CSS pixels from its top
   * left, following the camera, explode and motion. Without a spot, the part's
   * centre. Null when the part is not on screen.
   */
  anchor(id: string, local?: [number, number, number]): { x: number; y: number; front: boolean } | null {
    const obj = this.parts.get(id);
    if (!obj || obj.removing) return null;
    const v = (local ? new THREE.Vector3(...local) : obj.center.clone()).applyMatrix4(obj.mesh.matrixWorld);
    const front = v.clone().sub(this.camera.position).dot(this.camera.getWorldDirection(new THREE.Vector3())) > 0;
    v.project(this.camera);
    return { x: ((v.x + 1) / 2) * this.sizeSeen.w, y: ((1 - v.y) / 2) * this.sizeSeen.h, front };
  }

  /** The line of sight through a point on the page, in a part's own frame as it is shown, or in the view's. */
  sight(clientX: number, clientY: number, id?: string): { from: [number, number, number]; dir: [number, number, number] } | null {
    const obj = id === undefined ? undefined : this.parts.get(id);
    if (id !== undefined && (!obj || obj.removing)) return null;
    const ray = this.raycasterAt(clientX, clientY).ray.clone();
    if (obj) ray.applyMatrix4(obj.mesh.matrixWorld.clone().invert());
    return { from: tuple(ray.origin), dir: tuple(ray.direction) };
  }

  /** Where points show on the page, in CSS pixels, given in a part's own frame or the view's: null for one behind the camera. */
  onPage(points: readonly (readonly [number, number, number])[], id?: string): ([number, number] | null)[] {
    const obj = id === undefined ? undefined : this.parts.get(id);
    if (id !== undefined && (!obj || obj.removing)) return points.map(() => null);
    const r = this.renderer.domElement.getBoundingClientRect();
    const look = this.camera.getWorldDirection(new THREE.Vector3());
    const v = new THREE.Vector3();
    return points.map((p) => {
      v.set(p[0], p[1], p[2]);
      if (obj) v.applyMatrix4(obj.mesh.matrixWorld);
      if ((v.x - this.camera.position.x) * look.x + (v.y - this.camera.position.y) * look.y + (v.z - this.camera.position.z) * look.z <= this.camera.near) return null;
      v.project(this.camera);
      return [r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height];
    });
  }

  /** Where the overlays' handles show, as a box in CSS pixels from the view's top left; null when none do. */
  handlesBox(): { x0: number; y0: number; x1: number; y1: number } | null {
    let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
    for (const o of this.overlays) {
      const b = o.screenExtent?.();
      if (b) box = box ? { x0: Math.min(box.x0, b.x0), y0: Math.min(box.y0, b.y0), x1: Math.max(box.x1, b.x1), y1: Math.max(box.y1, b.y1) } : b;
    }
    return box;
  }

  /**
   * Where parts show in the viewport, as a box in CSS pixels from its top left, following the camera, explode and
   * motion: the corners of their boxes that are in front of the camera. Null when none of them shows.
   */
  screenBox(ids: string[]): { x0: number; y0: number; x1: number; y1: number } | null {
    const { w, h } = this.sizeSeen;
    const look = this.camera.getWorldDirection(new THREE.Vector3());
    const eye = this.camera.position;
    const v = new THREE.Vector3();
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    // a big selection is judged by its first few hundred parts
    for (const id of ids.slice(0, 400)) {
      const obj = this.parts.get(id);
      if (!obj || obj.removing || !obj.group.visible) continue;
      const g = obj.mesh.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      const b = g.boundingBox!;
      if (b.isEmpty()) continue;
      for (let i = 0; i < 8; i++) {
        v.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(obj.mesh.matrixWorld);
        // a corner behind the camera would project mirrored
        if ((v.x - eye.x) * look.x + (v.y - eye.y) * look.y + (v.z - eye.z) * look.z <= this.camera.near) continue;
        v.project(this.camera);
        const x = ((v.x + 1) / 2) * w;
        const y = ((1 - v.y) / 2) * h;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    return x0 <= x1 ? { x0, y0, x1, y1 } : null;
  }

  /** The view exactly as it is on screen, as a PNG data URL. */
  snapshot(): string {
    // draw the current accumulated image and read it back in the same task, before the browser clears the canvas
    this.present(performance.now());
    return this.renderer.domElement.toDataURL("image/png");
  }

  /** The model's bounds in assembly coordinates. */
  modelBounds(): [[number, number, number], [number, number, number]] {
    return [tuple(this.bounds.min), tuple(this.bounds.max)];
  }

  /** The direction from the view's target toward the camera. */
  viewDir(): [number, number, number] {
    return tuple(this.camera.position.clone().sub(this.controls.target).normalize());
  }

  // ---------- frame ----------

  private resize() {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.sizeSeen = { w, h };
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = w + "px";
    this.renderer.domElement.style.height = h + "px";
    this.pipe.setSize(w, h, this.renderer.getPixelRatio());
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.offCentre();
    // under panels the room left for the model changes shape with the window: framed again, if nobody has moved the view
    if (this.framedByApp && this.hasFitted && this.insets !== NO_INSETS && !this.filming) this.fit("current", false);
    this.changed = true;
  }

  /** Advance every animation by one frame. Returns true while anything is still moving. */
  /** where each part is going and where it is put, worked out in turn for each part each frame (kept, not made each time) */
  private readonly animTarget = new THREE.Vector3();
  private readonly animM = new THREE.Matrix4();

  private animate(now: number, dt: number): boolean {
    let moving = false;
    this.sceneMoved = false;
    const rm = this.display.reduceMotion;

    // a wheel notch, a fraction each frame, towards the pointer: zoom is
    // multiplicative, so the pieces add up to exactly the notch's zoom
    if (this.zoomGlide && !this.camAnim) {
      const g = this.zoomGlide;
      const part = Math.abs(g.left) < 3 ? g.left : g.left * Math.min(1, dt * 16);
      g.left -= part;
      (this.controls as unknown as { _handleMouseWheel(e: { deltaY: number; clientX: number; clientY: number }): void })._handleMouseWheel({ deltaY: part, clientX: g.x, clientY: g.y });
      if (Math.abs(g.left) < 0.01) this.zoomGlide = null;
      moving = true;
    } else this.zoomGlide = null;

    // the keys' turns and slides, a fraction each frame (they add up to exactly what was asked)
    if (this.keyGlide && !this.camAnim) {
      const g = this.keyGlide;
      const k = Math.min(1, dt * 14);
      const take = (v: number, tiny: number) => (Math.abs(v) < tiny ? v : v * k);
      const yaw = take(g.yaw, 0.5);
      const pitch = take(g.pitch, 0.5);
      const x = take(g.x, 1e-4);
      const y = take(g.y, 1e-4);
      g.yaw -= yaw;
      g.pitch -= pitch;
      g.x -= x;
      g.y -= y;
      if (yaw || pitch) this.orbitBy(yaw, pitch);
      if (x || y) this.slideNow(x, y);
      if (!g.yaw && !g.pitch && !g.x && !g.y) this.keyGlide = null;
      moving = true;
    } else this.keyGlide = null;

    // a SpaceMouse's cap: turns, slides and zoom by the time passed (a long frame is not allowed to throw the view)
    if (this.driving) {
      const d = this.driving;
      const t = Math.min(dt, 0.05);
      if (d.yaw || d.pitch) this.orbitBy((d.yaw * t) / ORBIT_PER_PX, (d.pitch * t) / ORBIT_PER_PX);
      if (d.panX || d.panY) this.slideNow(d.panX * t, d.panY * t);
      if (d.zoom) {
        const r = this.renderer.domElement.getBoundingClientRect();
        // the controls zoom 0.95 times for each 100 wheel pixels (at zoom speed 1): the pixels for e^(zoom·t)
        const px = (d.zoom * t * 100) / (-Math.log(0.95) * (this.controls.zoomSpeed || 1));
        (this.controls as unknown as { _handleMouseWheel(e: { deltaY: number; clientX: number; clientY: number }): void })._handleMouseWheel({ deltaY: -px, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
      }
      moving = true;
    }

    // the panels over the view came, went or changed size: the model glides to the middle of what they leave
    if (this.insetMove) {
      const a = this.insetMove;
      const k = Math.min(1, (now - a.t0) / a.dur);
      const e = easeInOut(k);
      const at = (key: keyof Insets) => THREE.MathUtils.lerp(a.from[key], a.to[key], e);
      this.insets = k >= 1 ? a.to : { l: at("l"), r: at("r"), t: at("t"), b: at("b") };
      if (k >= 1) this.insetMove = null;
      this.offCentre();
      moving = true;
    }

    if (this.camAnim) {
      const a = this.camAnim;
      const k = Math.min(1, (now - a.t0) / a.dur);
      const e = easeInOut(k);
      const dir = slerpDir(a.fromDir, a.toDir, e);
      const dist = Math.exp(THREE.MathUtils.lerp(Math.log(a.fromDist), Math.log(a.toDist), e));
      this.controls.target.lerpVectors(a.fromTarget, a.toTarget, e);
      this.camera.position.copy(this.controls.target).addScaledVector(dir, dist);
      this.controls.update();
      if (k >= 1) this.camAnim = null;
      moving = true;
    } else if (this.growTo) {
      const g = this.growTo;
      // by the time passed, not the capped frame step: a design still building can hold frames up for a while
      const k = rm ? 1 : 1 - Math.exp(-Math.min(1, (now - g.at) / 1000) * 3.2);
      g.at = now;
      this.camera.position.lerp(g.pos, k);
      this.controls.target.lerp(g.target, k);
      this.controls.update();
      if (this.camera.position.distanceTo(g.pos) < 1e-3 * g.pos.distanceTo(g.target)) this.growTo = null;
      moving = true;
    }

    // a visit to a change: back where the camera was once it has stayed a moment
    if (this.visit && !this.camAnim) {
      const v = this.visit;
      if (v.back) this.visit = null;
      else if (now >= v.backAt) {
        v.back = true;
        this.moveCamera(v.home.pos, v.home.target, VISIT_BACK_MS, true);
        moving = true;
      }
    }

    if (this.playing) {
      this.angle += dt * 90 * this.speed;
      moving = true;
      this.sceneMoved = true;
    }

    // section plane slides in and out
    const sa = this.sectionAnim;
    const tTarget = this.section.on ? this.section.t : this.section.flip ? 0 : 1;
    if (Math.abs(sa.t - tTarget) > 1e-4) {
      sa.t = rm ? tTarget : sa.t + (tTarget - sa.t) * Math.min(1, dt * 9);
      if (Math.abs(sa.t - tTarget) < 1e-3) sa.t = tTarget;
      this.placeSection();
      moving = true;
      this.sceneMoved = true;
    } else if (!this.section.on && sa.on) {
      sa.on = false;
      for (const obj of this.parts.values()) this.updateClipping(obj);
      this.clipOverlays();
      moving = true;
      this.sceneMoved = true;
    }
    const fadeTarget = this.section.on ? 1 : 0;
    if (Math.abs(sa.fade - fadeTarget) > 1e-3) {
      sa.fade += (fadeTarget - sa.fade) * Math.min(1, dt * 8);
      this.needComposite = true;
    }
    (this.sectionFrame.material as THREE.LineBasicMaterial).opacity = sa.fade * 0.85;
    (this.sectionFill.material as THREE.MeshBasicMaterial).opacity = sa.fade * 0.05;
    // (faded right out, they are not drawn: two draws of nothing in every frame of the overlays)
    this.sectionFrame.visible = this.sectionFill.visible = sa.fade > 1e-3;

    // assembly playback: each part springs home in turn
    let assemblyDone = true;
    const asm = this.assembly;

    const bc = this.bounds.getCenter(new THREE.Vector3());
    const size = this.bounds.getSize(new THREE.Vector3()).length();
    // exploded view: where each part sits along the plan, carried by what it comes off
    const tw = this.explodeTween;
    if (tw) {
      const k = (now - tw.t0) / Math.max(1, tw.dur);
      this.explodeShown = k >= 1 ? tw.to : tw.from + (tw.to - tw.from) * k;
      if (k >= 1) this.explodeTween = null;
      moving = true;
      this.sceneMoved = true;
    }
    const shown = this.explodeShown;
    const plan = shown > 0 || asm ? this.explodePlan() : null;
    const asmStep = asm ? Math.min(160, 2600 / Math.max(1, asm.order.length)) : 0;
    const homeAt = (id: string) => asm!.t0 + Math.max(0, asm!.at.get(id) ?? 0) * asmStep;
    const planned = plan ? (asm ? explodeOffsets(plan, shown, (m) => (now < homeAt(m.id) ? 1 : stepProgress(m.stage, plan.stages, shown))) : explodeOffsets(plan, shown)) : null;
    // Where the parts are placed from: while nothing of it moves (no explode, assembly or playback, the same angle,
    // nothing changed since the last draw: a let-go, the design), a part placed since with nothing playing on it is
    // where it was, and is passed over. A new pose alone places again only the parts posed before or now (setPose).
    const quiet = shown === 0 && !asm && !tw && !this.playing && !this.changedElse && this.angle === this.quietAngle;
    if (!quiet) this.quietStamp++;
    this.quietAngle = this.angle;
    const stamp = this.quietStamp;
    const wasMoving = moving;
    let partsMoved = false;
    // parts fading and nothing else (see the ghosting fades below)
    let fading = false;
    moving = false;
    for (const obj of [...this.parts.values()]) {
      // a part with anything playing on it draws itself, and goes back to its copies once it is done
      const fx = !!(obj.reveal || obj.arrive || obj.dissolve || obj.flash || obj.change || obj.pulse || obj.ripple) || obj.u.uTrace.value.y !== 0;
      if (fx) this.batchesDirty = true;
      else if (obj.quiet === stamp) continue;
      let faded = false;
      if (moving) partsMoved = true;
      moving = false;
      // a part made in place: its outline traces, then it fills the way it is made
      if (obj.reveal) {
        const r = obj.reveal;
        const k = (now - r.t0) / r.dur;
        if (k >= 1) this.endReveal(obj);
        else {
          obj.u.uTrace.value.x = k <= 0 ? -0.01 : traceAt(k) * 1.02;
          const at = r.sMin + (r.sMax - r.sMin) * fillAt(k);
          r.plane.constant = at;
          obj.u.uScan.value.y = at;
        }
        moving = true;
      }
      // dissolve in or out
      if (obj.dissolve) {
        const k = (now - obj.dissolve.t0) / obj.dissolve.dur;
        if (k >= 1) {
          obj.dissolve = null;
          obj.u.uDissolve.value = 0;
          if (obj.removing) {
            this.disposePart(obj);
            moving = true;
            continue;
          }
        } else {
          const e = easeInOut(Math.max(0, k));
          obj.u.uDissolve.value = obj.dissolve.out ? e : 1 - e;
          // its outline comes and goes with it
          obj.edgeMat.opacity = this.preset.edge.alpha * (1 - obj.u.uDissolve.value);
        }
        if (!obj.dissolve) this.applyOpacity(obj);
        moving = true;
      }
      if (obj.flash) {
        const k = (now - obj.flash.t0) / obj.flash.dur;
        obj.u.uFlash.value = k < 0 ? 0 : k >= 1 ? 0 : Math.sin(Math.PI * Math.min(1, k * 1.6)) * (1 - k);
        if (k >= 1) obj.flash = null;
        moving = true;
      }
      // new surfaces glow at once and cool off; a sweeping change brings them in behind its front
      if (obj.change) {
        const c = obj.change;
        const k = (now - c.t0) / c.dur;
        if (k >= 1) {
          obj.change = null;
          obj.u.uChange.value.x = 0;
          obj.u.uFlash.value = 0;
          obj.u.uSweep.value.w = 0;
        } else if (c.sweep) {
          const f = easeInOut(Math.min(1, (now - c.t0) / SWEEP_FRONT_MS));
          const front = f * (1 + obj.u.uSweepFront.value.y);
          obj.u.uSweepFront.value.x = front;
          c.ghost.u.uSweepFront.value.x = front;
          obj.u.uFlash.value = Math.min(1, k * 6) * Math.pow(1 - k, 1.4) * 0.85;
          this.placeSweep(obj);
        } else obj.u.uFlash.value = Math.min(1, k * 8) * (1 - k) * (1 - k);
        moving = true;
      }
      // a check's result lands: one pulse, quick up and slow down
      if (obj.pulse) {
        const k = (now - obj.pulse.t0) / obj.pulse.dur;
        if (k >= 1) {
          obj.pulse = null;
          obj.u.uPulse.value.w = 0;
        } else obj.u.uPulse.value.w = k < 0 ? 0 : k < 0.16 ? Math.sin((Math.PI / 2) * (k / 0.16)) : Math.pow((1 - k) / 0.84, 2.2);
        moving = true;
      }
      if (obj.ripple) {
        const k = (now - obj.ripple.t0) / obj.ripple.dur;
        if (k >= 1) {
          obj.ripple = null;
          obj.u.uRippleAmt.value.x = 0;
        } else {
          obj.u.uRipple.value.w = obj.ripple.reach * (1 - (1 - k) ** 2);
          obj.u.uRippleAmt.value.x = 1.6 * Math.min(1, k * 10) * (1 - k) ** 1.5;
        }
        moving = true;
      }
      // Ghosting fades. A fading part is drawn afresh each frame, but it casts a shadow only while it is solid (and the
      // contact shadow and the sky map leave it out from when it is to fade: applyMaterial), so they are drawn again
      // only at the step where it stops or starts casting one, not at every step (the robot dog faded back as the
      // wiring view opens: frames of up to 0.19 s on dan's PC, each drawing every shadow, while it faded).
      if (Math.abs(obj.opacity - obj.opacityTarget) > 1e-3) {
        const cast = obj.mesh.castShadow;
        obj.opacity = rm ? obj.opacityTarget : obj.opacity + (obj.opacityTarget - obj.opacity) * Math.min(1, dt * 12);
        if (Math.abs(obj.opacity - obj.opacityTarget) < 0.01) obj.opacity = obj.opacityTarget;
        this.applyOpacity(obj);
        this.updateClipping(obj);
        if (obj.mesh.castShadow !== cast) moving = true;
        else faded = fading = true;
      }

      // explode target
      let amount = shown;
      if (asm) {
        const home = homeAt(obj.id);
        amount = now < home ? Math.max(shown, 0.6) : shown;
        if (now < home) assemblyDone = false;
      }
      const target = this.animTarget.set(0, 0, 0);
      const at = planned?.get(obj.part.id);
      if (at) target.set(at[0], at[1], at[2]);
      else if (amount > 0) {
        const worldC = obj.center.clone().applyMatrix4(obj.placement);
        target.copy(worldC).sub(bc);
        if (target.lengthSq() < 1e-6) target.set(0, 0, 1);
        target.normalize().multiplyScalar(amount * size * 0.45 * (0.4 + worldC.distanceTo(bc) / (size || 1)));
      }
      const sp = obj.explode;
      if (rm) {
        sp.pos.copy(target);
        sp.vel.set(0, 0, 0);
      } else if (now >= sp.hold && (sp.pos.distanceToSquared(target) > 1e-6 || sp.vel.lengthSq() > 1e-6)) {
        // slightly underdamped spring: parts settle with a hint of overshoot
        const kStiff = 170;
        const damp = 2 * Math.sqrt(kStiff) * 0.78;
        const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
        const h = dt / steps;
        for (let s = 0; s < steps; s++) {
          const acc = target.clone().sub(sp.pos).multiplyScalar(kStiff).addScaledVector(sp.vel, -damp);
          sp.vel.addScaledVector(acc, h);
          sp.pos.addScaledVector(sp.vel, h);
        }
        if (sp.pos.distanceToSquared(target) < 1e-4 * Math.max(1, size) && sp.vel.lengthSq() < 1e-3) {
          sp.pos.copy(target);
          sp.vel.set(0, 0, 0);
        }
        moving = true;
      } else if (now < sp.hold) moving = true;

      // motion about the part's axis, after the machine's pose
      const po = this.pose?.get(obj.part.id);
      const m = po instanceof THREE.Matrix4 ? this.animM.makeTranslation(sp.pos.x, sp.pos.y, sp.pos.z).multiply(po) : this.animM.makeTranslation(sp.pos.x + (po?.[0] ?? 0), sp.pos.y + (po?.[1] ?? 0), sp.pos.z + (po?.[2] ?? 0));
      // its own motion or the one it is fastened to (a screw turns with the part it holds), riding on its carrier
      const mo = turns(obj.part.motion) ? obj.part.motion : this.carried?.get(obj.part.id)?.motion;
      // let go, gravity has it: where the run put it, not where the drive would
      const fell = this.fallen?.get(obj.part.id);
      if (fell) m.multiply(fell);
      else if (mo && Math.abs(this.angle) > 1e-9 && turns(mo)) m.multiply(new THREE.Matrix4().fromArray(motionPose(mo, this.angle)));
      // a loose screw, nut or washer rattles along its axis as the parts move
      const lo = this.loose?.get(obj.part.id);
      if (lo && Math.abs(this.angle) > 1e-9) {
        const k = (lo.play / 2) * Math.sin(THREE.MathUtils.degToRad(this.angle * 8));
        m.multiply(new THREE.Matrix4().makeTranslation(lo.axis[0] * k, lo.axis[1] * k, lo.axis[2] * k));
      }
      // dropping in, or spinning down its thread
      if (obj.arrive) {
        const a = obj.arrive;
        const k = (now - a.t0) / a.dur;
        if (k >= 1) {
          obj.arrive = null;
          this.applyMaterial(obj);
        } else if (a.kind === "drop") {
          m.multiply(new THREE.Matrix4().makeTranslation(0, 0, a.travel * dropHeight(k)));
          // it lands with a little light
          if (!a.landed && k >= DROP_LAND) {
            a.landed = true;
            obj.flash = { t0: now, dur: 520 };
          }
        } else {
          const left = screwLeft(k);
          const d = a.axis.clone().multiplyScalar(a.travel * left);
          m.multiply(new THREE.Matrix4().makeTranslation(d.x + a.pivot.x, d.y + a.pivot.y, d.z + a.pivot.z));
          m.multiply(new THREE.Matrix4().makeRotationAxis(a.axis, a.turns * Math.PI * 2 * left));
          m.multiply(new THREE.Matrix4().makeTranslation(-a.pivot.x, -a.pivot.y, -a.pivot.z));
          if (!a.landed && k >= 0.86) {
            a.landed = true;
            obj.flash = { t0: now, dur: 420 };
          }
        }
        moving = true;
      }
      m.multiply(obj.placement);
      if (obj.part.chain && this.chainLinks(obj)) moving = true;
      if (!m.equals(obj.group.matrix)) {
        obj.group.matrix.copy(m);
        obj.group.matrixWorldNeedsUpdate = true;
        // drawn with its copies: where it is goes into theirs
        if (obj.batched) this.batchesDirty = true;
        moving = true;
      }
      // settled where it is: passed over until something it is placed by changes
      obj.quiet = !moving && !faded && !fx && !obj.part.chain ? stamp : -1;
      if ((moving || fx) && !this.pose?.has(obj.part.id)) this.stillStamp++;
    }
    if (moving) partsMoved = true;
    // (a fade alone starts the picture again each frame, the shadows as they are: see frame)
    moving = wasMoving || partsMoved || fading;
    this.partsFading = fading;
    if (partsMoved) this.sceneMoved = true;
    if (asm && assemblyDone) this.assembly = null;
    if ((this.ropes || this.hasRopeLines) && this.ropeLines()) {
      moving = true;
      this.sceneMoved = true;
    }
    this.hasRopeLines = !!this.ropes;
    if (this.ghosts.length) this.sceneMoved = true;

    for (const g of [...this.ghosts]) {
      const age = now - g.t0;
      if (age >= g.dur) this.disposeGhost(g);
      else {
        const f = Math.min(1, age / g.fade);
        // a swept change takes the old shape away with its front, not by dissolving
        g.u.uDissolve.value = g.sweep ? 0 : easeInOut(f);
        g.edgeMat.opacity = g.edgeAlpha * (1 - f);
        // gone, but still drawn into the depth the new mesh tests against
        if (f >= 1) g.mesh.castShadow = false;
      }
      moving = true;
    }
    return moving;
  }

  private frame() {
    // the film maker has the renderer: it draws its own frames
    if (this.filming) return;
    const now = performance.now();
    this.walkFresh = false;
    if (this.batchSweepAt && now >= this.batchSweepAt) {
      this.batchSweepAt = 0;
      this.batchesDirty = true;
    }
    if (this.togetherDue.length) this.putTogether(now);
    if (this.outlinesAt && now >= this.outlinesAt) {
      this.outlinesAt = 0;
      this.mergeOutlines();
      this.mergeDecor();
    }
    if (this.outlines.busy) this.outlines.step(OUTLINES_STEP_MS);
    else if (this.decorTogether.busy && this.decorTogether.step(OUTLINES_STEP_MS)) this.noteDecorTogether();
    if (this.sortSoonAt && now >= this.sortSoonAt) {
      this.sortSoonAt = 0;
      this.batchesDirty = true;
      // parts drawn with their copies show their rounded edges from now: the picture starts again with them
      if (this.bevelsCame) this.edgesCame = true;
      this.bevelsCame = false;
    }
    const frameMs = now - this.last;
    const dt = Math.min(0.05, frameMs / 1000);
    this.last = now;
    const controlsMoved = this.controls.update();
    // (nothing but a new pose changed since the last frame: see posedOnly)
    const posed = this.changed && !this.changedElse;
    const stillWas = this.stillStamp;
    const animating = this.animate(now, dt);
    // what overlays make new this frame, before it is looked over (see SceneOverlay.prepare)
    for (const o of this.overlays) o.prepare?.(now);
    const moving = animating || controlsMoved;
    this.frameMoving = moving;
    // Finer meshes came in place of coarser ones since the last frame (setParts): the picture starts again with them
    // (below), and the stage, the shadows, the contact shadow and the sky map stay as drawn with the coarse ones until
    // the finer ones have stopped coming for a moment (FINER_QUIET_MS). Drawing those is most of a new picture's first
    // sample on a large design (the sky map alone about half of the robot dog's 70 to 80 ms on dan's PC), and its finer
    // meshes come a few at a time for half a minute after it opens. The shapes differ by less than the shadows' bias.
    const finer = this.finerCame;
    if (finer) {
      this.finerCame = false;
      this.finerAt = now;
      this.coarseSince ??= now;
    }
    if (this.coarseSince !== null && (now - this.finerAt >= FINER_QUIET_MS || now - this.coarseSince >= FINER_MAX_MS)) this.changed = true;
    // anything but the camera changed the scene: the contact shadow and the key light's shadow map are drawn again
    // (a camera moving alone, a turn, a wheel's zoom or a fly to a part, changes neither)
    if (this.changed || this.sceneMoved) {
      // (and the stage laid out again for the finer meshes, if it was left as it was for them)
      if (this.coarseSince !== null) {
        this.coarseSince = null;
        this.computeBounds();
      }
      this.contact.dirty = true;
      this.sky.dirty = true;
      this.shadowStamp++;
      // (a change hard on the heels of another leaves the sky map for a moment: see beforeSample)
      this.modelBurst = now - this.modelChangedAt < SKY_EVERY_MS;
      this.modelChangedAt = now;
    }
    // Rounded edges found since the last frame: the view's picture starts again with them. They cast no shadow, so
    // the shadows stay as drawn, and so does a picture being drawn between frames (the edges of a large assembly
    // arrive a mesh at a time for seconds, and it would start again at each).
    // (while the pointer moves over the view, the edges wait a moment: see POINTING_WAIT_MS)
    let edges = this.edgesCame;
    if (edges && this.pointing && !this.changed && !this.sceneMoved) {
      this.edgesHeld ??= now;
      if (now - this.edgesHeld < POINTING_WAIT_MS) edges = false;
    }
    if (edges || finer) {
      this.edgesCame = false;
      this.edgesHeld = null;
      this.changed = true;
    }
    // Nothing changed since the last frame but where the camera is (a turn, a zoom, a glide): nothing new is drawn, so
    // the shaders it is drawn with need no looking over first, which on a large design is a walk of the whole scene
    // twice a frame (shadersBuilt). A draw the card turns out not to be ready for is still left out (ShaderGate).
    let cameraOnly = moving && !this.changed && !this.sceneMoved && !this.partsFading && !this.needComposite && this.shadersHeld === null;
    // nothing changed so far but where the camera is: the picture goes on in the new view instead of starting afresh
    let viewOnly = this.taa && !this.changed && !this.sceneMoved && !this.partsFading;
    if (import.meta.env.DEV && (moving || this.changed)) this.debugReason = `${moving ? "moving " : ""}${controlsMoved ? "controls " : ""}${this.changed ? "changed" : ""}`;
    // Nothing but posed parts moved, and nothing else changed since the last frame (a drag's move): nothing is drawn
    // anew but where they are, so the parts' shaders need no looking over (below), on the robot dog a walk of its
    // thousands of objects at each move. A draw met unbuilt all the same is still left out and built (ShaderGate).
    const posedOnly = posed && !this.changedElse && this.stillStamp === stillWas && !this.partsFading;
    if (moving) {
      this.posing = posedOnly;
      this.changed = true;
      this.posing = false;
    }
    this.camera.updateMatrixWorld();
    if (!this.orient.equals(this.camera.quaternion)) {
      this.orient.copy(this.camera.quaternion);
      this.onOrient(this.orient);
    }
    // the photoreal look hides CAD edges and the grid, but only while it can run
    const look = this.render$.photoreal && !this.photoBlocked();
    if (look !== this.photoLookOn) {
      this.photoLookOn = look;
      this.lookEpoch++;
      for (const o of this.parts.values()) this.applyMaterial(o);
      this.grid.visible = this.display.grid && !look;
      this.changed = true;
      viewOnly = false;
      cameraOnly = false;
      this.repickMeshes();
    }
    if (this.pipe.cameraMoved(this.camera)) {
      if (import.meta.env.DEV) this.debugReason += " camera";
      this.changed = true;
      this.lodDue = now + 200;
    }
    this.viewOnly = viewOnly;
    if (this.lodDue && now >= this.lodDue) {
      this.lodDue = 0;
      this.updateCloseUps();
      cameraOnly = false;
    }
    // a light set that waited for the card goes in place once the card is done; before the first there is nothing to show
    if (this.lightingDue?.()) {
      this.applyLighting(false);
      cameraOnly = false;
    }
    if (!this.lit) {
      this.shadersHeld ??= now;
      if (!this.shadersTold && now - this.shadersHeld > SHADERS_TOLD_AFTER) this.onShaders((this.shadersTold = true));
      return;
    }
    // The parts at rest sorted into their copies now, when that is due, rather than in the frame's drawing
    // (syncBatches), and what a new lot is drawn with handed to the card: a lot first met in the drawing has materials
    // of its own the shader gate has not been handed, and is left out of the frame, which is then drawn again whole,
    // the picture started again with its shadows and the floor's shades (as a design's parts fade back for the wiring
    // view, and as its rounded edges come in after it is built).
    if (this.batchesDirty) {
      this.batchesDirty = false;
      if (this.sortCopies()) {
        this.partsLooked = false;
        if (cameraOnly || !(this.changed || this.needComposite || this.shadersHeld !== null)) this.pipe.ready(this.scene, this.camera, this.overlay);
      }
    }
    // What is new in the scene is built by the graphics card before it is drawn, and the picture stays as it is
    // until the card has finished: a draw with a shader it is still building stops the whole page until it is built,
    // which is seconds for the parts' shader with Direct3D (see ShaderGate).
    const hoverOnly = this.hoverOnly && !this.changed;
    this.hoverOnly = false;
    // (a picture composed again with nothing changed in the parts' scene: only the overlays are looked over)
    const overOnly = (!this.changed || (posedOnly && !this.changedElse)) && this.shadersHeld === null && this.partsLooked;
    if ((this.changed || (this.needComposite && !hoverOnly) || this.shadersHeld !== null) && !cameraOnly && !this.shadersBuilt(now, overOnly)) return;
    // and a draw the card turns out not to be ready for is left out of the frame: such a frame is not shown
    let whole = this.drawWatched(now, dt, cameraOnly);
    // When the card had the shader for what was left out all along (a new part, drawn with shaders other parts are
    // drawn with), there is nothing to wait for: the frame is drawn again here, whole, instead of the picture
    // missing a turn. While a design is built, a part arrives at most frames.
    if (!whole && this.pipe.ready(this.scene, this.camera, this.overlay)) {
      this.changed = true;
      // (what was left out is not to linger in a picture carried on)
      this.viewOnly = false;
      this.contact.dirty = true;
      this.sky.dirty = true;
      this.shadowStamp++;
      whole = this.drawWatched(now, 0);
    }
    if (!whole) this.shadersHeld ??= now;
    // (work waiting for the picture of an edit goes on: see afterFrame)
    else viewDrew();
    // Copies to sort again and the scene not drawn (the picture was finished): sorted now. Only a draw of the scene
    // sorts them (syncBatches), so a sort asked for with the picture finished (a lot left idle that is now to go, the
    // rounded edges of parts drawn alone) waited for a draw that never came, and the view never went to rest. What a
    // new lot is drawn with goes to the card now, with nothing waiting on it.
    if (this.batchesDirty && whole) {
      this.batchesDirty = false;
      if (this.sortCopies()) {
        this.partsLooked = false;
        this.pipe.ready(this.scene, this.camera, this.overlay);
      }
    }
    // the view has had its turn: a picture waiting to be drawn between frames gets a sample
    if (this.shots.length) during("3D view: a picture drawn between frames (the thumbnail, a change's before and after)", () => this.stepShots(now));
  }

  /**
   * Draws a frame of the live view with every draw the card is not ready for left out. False when any was: the frame
   * was not shown. `cameraOnly`: nothing but the camera changed since the last frame (see ShaderGate.begin).
   */
  private drawWatched(now: number, dt: number, cameraOnly = false): boolean {
    let partial = true;
    this.pipe.frameBegins(cameraOnly);
    try {
      this.draw(now, dt);
    } finally {
      partial = this.pipe.frameDrawn();
      // the images kept of the still parts drawn in it (their shadows, their heights for the floor, their mirror
      // image) may lack what it left out: none is drawn over again (see StillShadows.render)
      if (partial) {
        this.still.forget();
        this.contact.forget();
        this.mirror.forget();
      }
    }
    return !partial;
  }

  /**
   * How many samples the live view draws. Under the photoreal view it is only a preview; and once the traced picture
   * has wholly taken over, only its first sample is drawn, for the depth the traced picture is denoised by and the
   * selection is masked against. (Each sample of a large design holds the page up: the robot dog's about 0.1 s on
   * dan's PC, and its cables coming in started them again under a picture that hid them, 17 stops in 1.8 s.)
   */
  private rasterMax(photo: boolean) {
    if (!photo) return this.pipe.maxSamples;
    return Math.min(this.pipe.maxSamples, this.photoMix >= 0.999 ? 1 : PHOTO_PREVIEW);
  }

  /** Draw what is due of the live view: the next sample of the image, the selection's mask, the picture on screen. */
  private draw(now: number, dt: number) {
    let restarted = false;
    if (this.changed) {
      this.changed = false;
      if (this.viewOnly) this.pipe.moved();
      else this.pipe.reset();
      this.maskDirty = true;
      restarted = true;
    } else if (this.skyOwed && now - this.modelChangedAt >= SKY_EVERY_MS) {
      // the sky map left as it was while the model kept changing (beforeSample): drawn now it has stood still a
      // moment, and the picture started again with it
      this.skyOwed = false;
      this.pipe.reset();
    }
    // the selection in focus: worked out for each new view and each new selection; a change starts the image again
    if (restarted || this.display.selected !== this.lensSel) {
      this.lensSel = this.display.selected;
      const lens = this.focusLens();
      if (!sameLens(lens, this.lens)) {
        this.lens = lens;
        this.pipe.reset();
      }
    }
    // (one made ahead of time and never used holds only its shader: it stays; so does one kept ready for someone who
    // uses photoreal, see preparePhoto)
    if (this.photo && !this.render$.photoreal && this.photo.holdsScene && now - this.photoOffAt > PHOTO_KEEP && !this.photo.busy && !this.photoUsed) this.dropPhoto();
    let photo = this.photoActive();
    // while the model builds, the trace waits for its final meshes instead of restarting on each
    const held = !!photo && this.settlingSince !== null && now - this.settlingSince < PHOTO_SETTLE_MAX;
    if (photo && !held && (restarted || !photo.samples || this.photoHeld)) {
      const parts = this.photoParts();
      photo.sync(parts, this.photoStage(parts), now);
    }
    this.photoHeld = held;
    // the selection's and hover's outlines come and go in 80 to 150 ms, and a new selection's glow swells once
    if (this.stepFades(now, dt)) this.needComposite = true;
    if (this.interferences.length) this.needComposite = true;
    // overlays animate on top of the accumulated image without restarting it
    for (const o of this.overlays) if (o.tick?.(now, dt)) this.needComposite = true;

    const rasterMax = this.rasterMax(!!photo);
    // Every sample makes the picture finer. With a picture on screen, the next one waits a moment while work done a
    // piece at a time is waiting for the page's turn (the checks after an edit): each sample drawn then holds that
    // work up for as long as a frame takes, which on a large design is most of the time. Never for long: the
    // picture gets a sample a few times a second whatever is waiting. And where a sample is slow to draw, it waits
    // while the person is clicking or typing: drawn, it holds up what they asked for until it is done, and the frame
    // that would show it too (the robot dog's samples after a change: about 0.1 s each on dan's PC, for seconds).
    const finer = this.pipe.samples >= 1;
    // (and none while the sky map waits for the model to stand still: the picture starts again with it; nor while
    // posed parts move, see POSE_REST_MS)
    const pointing = this.pointing && now - this.sampledAt < POINTING_WAIT_MS;
    const later = finer && (this.skyOwed || pointing || (this.pose !== null && now - this.posedAt < POSE_REST_MS) || (workWaiting() && now - this.sampledAt < SAMPLE_WAIT_MS) || (this.finerMs > SAMPLE_SLOW_MS && inputLately(INPUT_QUIET_MS)));
    if (this.pipe.samples < rasterMax && !later) {
      this.sampledAt = now;
      const t = performance.now();
      this.pipe.lens = this.lens;
      this.pipe.renderSample(this.scene, this.camera, (i) => {
        this.beforeSample(i);
        this.drawChangeDepth();
      });
      this.pipe.lens = null;
      this.needComposite = true;
      const end = performance.now();
      noteWork(finer ? "3D view: a sample making its picture finer" : "3D view: a new picture's first sample", t, end);
      if (finer) this.finerMs = end - t;
    }
    // after the sample: a new view's first sample keeps the depth the mask tests against
    if (this.maskDirty) {
      this.renderMask();
      this.maskDirty = false;
      this.needComposite = true;
    }
    // anything that moves restarts the photo image, so waiting on the restart covers motion too
    if (photo && !held && (photo.startNow || now - photo.changedAt > PHOTO_DELAY) && this.pipe.samples >= 1) {
      // (its tiles sized and sent at the card's own pace, this frame's own work before it left out: see
      // PhotoRenderer.render)
      const tracer = photo;
      if (during("photoreal: tracing", () => tracer.render(performance.now() - now))) this.needComposite = true;
      if (photo.failed) {
        console.warn("Photoreal: the path tracing shader did not compile on this GPU");
        this.photoError = "The photoreal view doesn't run on this graphics card";
        this.dropPhoto();
        photo = null;
        this.needComposite = true;
      }
    }
    // the path traced image takes over as its noise clears, and leaves at once when anything moves
    const mixTarget = photo && !held && photo.samples >= 1 ? Math.min(1, Math.floor(photo.samples) / this.photoTakeover) : 0;
    if (!mixTarget) {
      if (this.photoMix) this.needComposite = true;
      this.photoMix = 0;
    } else if (this.photoMix < mixTarget - 1e-3) {
      this.photoMix = this.display.reduceMotion ? mixTarget : Math.min(mixTarget, this.photoMix + dt * 7);
      this.needComposite = true;
    }
    this.reportPhoto(photo, held, now);
    if (!this.needComposite) return;
    // a frame with a draw left out (its shader is not built yet) is not a picture to show: it is drawn again, whole.
    // What showing it draws with is gone through undrawn, so the card builds that too meanwhile.
    if (this.pipe.framePartial) {
      this.pipe.frameUnshown(() => this.present(now));
      return;
    }
    this.needComposite = false;
    if (photo && this.photoMix > 0) this.pipe.photo(photo.texture, { mix: this.photoMix, samples: photo.samples, near: this.camera.near, far: this.camera.far });
    else this.pipe.photo(null);
    this.present(now);
    for (const fn of this.renderListeners) fn();
  }

  /**
   * Whether the next frame is drawn. While the card is building shaders the frame needs, it is not (but for one
   * frame that goes through to meet what else needs building, and is not shown): the picture stays as it is, and
   * after a moment the page is told, so it can say what the view is waiting for.
   */
  private shadersBuilt(now: number, overOnly = false): boolean {
    const ready = this.pipe.ready(this.scene, this.camera, this.overlay, !overOnly);
    if (!overOnly) this.partsLooked = true;
    if (ready) {
      if (this.shadersHeld !== null) {
        this.shadersHeld = null;
        // what moved while the picture was held is drawn now, and what a frame with draws left out got wrong
        // (shadows without all that casts them) is drawn again
        this.changed = true;
        this.contact.dirty = true;
        this.sky.dirty = true;
        this.shadowStamp++;
        if (this.shadersTold) this.onShaders((this.shadersTold = false));
      }
      return true;
    }
    this.shadersHeld ??= now;
    if (!this.shadersTold && now - this.shadersHeld > SHADERS_TOLD_AFTER) this.onShaders((this.shadersTold = true));
    return this.pipe.scoutFrame();
  }

  // ---------- photoreal ----------

  /** the layer ProcessOverlay puts its marks on as well */
  readonly markLayer = L_MARKS;

  /** Process issues are marked on the model: they are drawn over the photoreal image too. */
  setProcessMarks(on: boolean) {
    if (on !== this.processMarks) this.needComposite = true;
    this.processMarks = on;
  }

  /** The model is being built, checked or refined. Photoreal waits for the final meshes rather than restarting on each. */
  setModelSettling(on: boolean) {
    if (on === (this.settlingSince !== null)) return;
    this.settlingSince = on ? performance.now() : null;
    if (!on) this.changed = true;
  }

  /** Why the photoreal view can't run right now, as a line for the status pill. */
  private photoBlocked(): string | null {
    const d = this.display;
    if (this.photoError) return this.photoError;
    if (this.softwareGL) return "Photoreal needs hardware graphics, and this browser draws in software";
    if (this.sketching) return "Photoreal pauses while you sketch";
    if (this.section.on) return "Photoreal pauses in section view";
    if (d.xray) return "Photoreal pauses in x-ray";
    if (d.focus.size || (d.isolate && d.selected.size)) return "Photoreal pauses while parts are isolated";
    if (!this.parts.size) return "Nothing to render yet";
    return null;
  }

  /** The quality setting's photoreal quality, raised to an export's floor while one runs. */
  private photoQuality(): PhotoQuality {
    const q = PHOTO_QUALITY[this.render$.quality](this.renderer.getPixelRatio());
    const f = this.photoFloor;
    return f ? { maxSamples: Math.max(q.maxSamples, f.maxSamples), scale: Math.max(q.scale, f.scale), bounces: Math.max(q.bounces, f.bounces) } : q;
  }

  /** What the photoreal view is doing now. */
  get photoStatus(): PhotoStatus {
    return this.photoNow;
  }

  /** Why the photoreal view couldn't run now, or null when it could. */
  photoBlocker(): string | null {
    return this.photoBlocked();
  }

  /** An export needs at least this quality until it ends (null); the image starts again at the new quality. */
  setPhotoFloor(q: PhotoQuality | null) {
    this.photoFloor = q;
    if (!this.photo) return;
    this.photo.quality = this.photoQuality();
    this.photo.restart(performance.now());
  }

  /** The finished photoreal image on screen, without the selection outline, as a PNG data URL; null until it has converged and fully shows. */
  photoSnapshot(): string | null {
    const photo = this.photo;
    if (!photo || !photo.done || this.photoMix < 0.999) return null;
    const r = this.renderer;
    this.pipe.photo(photo.texture, { mix: this.photoMix, samples: photo.samples, near: this.camera.near, far: this.camera.far });
    this.pipe.composite(null, { time: performance.now() / 1000 });
    r.setRenderTarget(null);
    if (this.overlays.size) {
      this.overlayDepth();
      r.render(this.overlay, this.camera);
    }
    // read back in the same task, before the browser clears the canvas; the next frame puts the outline back
    const url = r.domElement.toDataURL("image/png");
    this.needComposite = true;
    return url;
  }

  /** Photoreal is off: free the image buffers, and keep the path tracer ready for a while (see PHOTO_KEEP). */
  private parkPhoto() {
    this.photoMix = 0;
    this.photoOffAt = performance.now();
    this.photo?.releaseImage();
    this.pipe.releasePhoto();
  }

  /** Free the path tracer and its buffers. */
  private dropPhoto() {
    this.photoMix = 0;
    try {
      this.photo?.dispose();
    } catch (e) {
      console.warn("Photoreal: freeing the path tracer failed", e);
    }
    this.photo = null;
    this.pipe.releasePhoto();
    this.envs.releaseCubes();
  }

  private photoActive(): PhotoRenderer | null {
    if (!this.render$.photoreal || this.photoBlocked()) return null;
    if (!this.photo && !this.photoLoading) {
      this.photoLoading = true;
      import("./render/photoreal")
        .then((m) => {
          if (this.disposed || !this.render$.photoreal || this.photo || this.photoError) return;
          this.photo = new m.PhotoRenderer(this.renderer, this.camera);
          this.photo.quality = this.photoQuality();
          this.photo.holdAhead = this.photoHold;
          this.changed = true;
        })
        .catch((e) => {
          console.warn("Photoreal view unavailable", e);
          this.photoError = "This device can't run the photoreal view";
        })
        .finally(() => {
          this.photoLoading = false;
        });
    }
    return this.photo;
  }

  private photoParts(): PhotoPart[] {
    this.root.updateMatrixWorld(true);
    const out: PhotoPart[] = [];
    for (const id of this.photoRows.keys()) if (!this.parts.has(id)) this.photoRows.delete(id);
    for (const o of this.parts.values()) {
      if (o.removing || !o.group.visible || o.opacityTarget < 1) continue;
      // its look as this view draws it: the path tracer draws its surface's marks from the same numbers
      let row = this.photoRows.get(o.id);
      if (!row) this.photoRows.set(o.id, (row = new Float32Array(LOOK_TEXELS * 4)));
      writeLook(row, 0, o.mat, o.u);
      out.push({ id: o.id, geoKey: o.geoKey, geometry: o.mesh.geometry, matrix: o.mesh.matrixWorld, look: o.look, row });
      o.decor?.meshes.forEach((m, i) => {
        if (!m.visible) return;
        const mat = Array.isArray(m.material) ? m.material[0] : m.material;
        out.push({ id: `${o.id}~${i}`, geoKey: m.geometry.uuid, geometry: m.geometry, matrix: m.matrixWorld, look: o.look, material: mat });
      });
    }
    return out;
  }

  private photoStage(parts: PhotoPart[]): PhotoStage {
    const p = this.preset;
    const size = this.bounds.getSize(new THREE.Vector3());
    // the floor is solid in the photo: drop it under parts exploded below the grid
    let floorZ = this.grid.position.z;
    const box = new THREE.Box3();
    for (const q of parts) {
      if (!q.geometry.boundingBox) q.geometry.computeBoundingBox();
      box.copy(q.geometry.boundingBox!).applyMatrix4(q.matrix);
      floorZ = Math.min(floorZ, box.min.z - 0.01);
    }
    // the floor as the interactive view lays it: its spot of light and, on a set without a ground, its gloss
    const spot = this.contact.lightSpot;
    const fade = this.mirrorPlane.fade.value;
    const gloss = p.ground || this.render$.floorGloss === false ? 0 : (p.gloss ?? 0);
    // the lamps, past the light their softboxes in the set already give the traced picture
    const lamps = lampsPastBoxes(p);
    return {
      floorZ,
      center: this.bounds.getCenter(new THREE.Vector3()),
      radius: Math.max(size.x, size.y, size.z, 20),
      floor: new THREE.Color(p.backdrop.bottom),
      shadow: p.shadow,
      env: this.envs.cube(p),
      envIntensity: p.envIntensity,
      envRotation: THREE.MathUtils.degToRad(this.render$.lightAngle),
      key: { dir: this.keyDir.clone(), color: this.key.color.clone(), intensity: lamps.key, size: p.key.size },
      casters: (p.casters ?? []).map((c, k) => ({ dir: (this.casterDirs[k] ?? this.keyDir).clone(), color: new THREE.Color(c.color), intensity: lamps.casters[k], size: c.size })),
      below: this.camera.position.z < floorZ,
      pool: { center: spot.center.clone(), half: spot.half.clone(), color: spot.color.clone(), amount: spot.amount },
      gloss: { amount: gloss, near: fade.z, far: fade.w },
    };
  }

  private reportPhoto(photo: PhotoRenderer | null, held: boolean, now: number) {
    let s: PhotoStatus;
    if (!this.render$.photoreal) s = { state: "off", samples: 0, max: 0 };
    else if (!photo) {
      const reason = this.photoBlocked();
      s = reason ? { state: "paused", reason, samples: 0, max: 0 } : { state: "preparing", samples: 0, max: 0 };
    } else if (held) {
      s = { state: "waiting", reason: "Photoreal starts when the model finishes building", samples: 0, max: photo.quality.maxSamples };
    } else {
      const max = photo.quality.maxSamples;
      const samples = Math.floor(photo.samples);
      // "preparing" goes out before the first trace, so it is on screen while the shader compiles
      const state = photo.done ? "done" : photo.preparing ? "preparing" : !photo.startNow && now - photo.changedAt <= PHOTO_DELAY ? "waiting" : "rendering";
      s = { state, samples, max };
    }
    this.photoNow = s;
    const key = `${s.state}|${s.reason ?? ""}`;
    // state changes go out at once; sample counts at most a few times a second
    if (key === this.photoStatusKey && (now - this.photoStatusAt < 250 || s.state !== "rendering")) return;
    this.photoStatusKey = key;
    this.photoStatusAt = now;
    this.onPhotoStatus(s);
  }

  /** Composite the accumulated image to the canvas, then the overlays. */
  private present(now: number) {
    const r = this.renderer;
    if (this.interferences.length) {
      const pulse = 0.55 + 0.35 * Math.sin(now / 220);
      for (const i of this.interferences) {
        const mm = i.obj.material as THREE.MeshBasicMaterial;
        if (!this.focusCheck || this.focusCheck.has(i.id)) mm.opacity = pulse;
      }
    }
    // (the selection's strengths are in the mask; a new one's glow swells and settles)
    const swell = this.selPulseAt >= 0 ? Math.sin(Math.PI * Math.min(1, Math.max(0, (now - this.selPulseAt) / SEL_PULSE_MS))) ** 2 : 0;
    this.pipe.composite(null, {
      mask: true,
      selAmt: 1,
      selFill: this.selFill * (1 + 0.5 * swell),
      hoverAmt: smooth(this.hoverIn.at(now)),
      hoverOutAmt: this.hoverOut ? smooth(this.hoverGone.at(now)) : 0,
      halo: SELECT_GLOW * this.selFill * (1 + 1.2 * swell),
      time: now / 1000,
    });
    r.setRenderTarget(null);
    const marks = this.processMarks && this.photoMix > 0;
    if (this.overlays.size || marks) this.overlayDepth();
    if (marks) {
      // the path traced image covers the process marks drawn in the interactive pass: draw them over it
      const cam = this.camera;
      const prevMask = cam.layers.mask;
      const saveShadow = r.shadowMap.autoUpdate;
      r.shadowMap.autoUpdate = false;
      cam.layers.set(L_MARKS);
      r.render(this.scene, cam);
      cam.layers.mask = prevMask;
      r.shadowMap.autoUpdate = saveShadow;
    }
    r.render(this.overlay, this.camera);
  }

  /**
   * Selection mask: red = selected and visible, blue = selected but hidden behind others, each as strongly as it
   * shows (parts coming into or going out of the selection fade); green = hovered; alpha = the part hovered before,
   * its outline going (the composite fades the two hovers).
   */
  private renderMask() {
    const r = this.renderer;
    const cam = this.camera;
    const prevMask = cam.layers.mask;
    const prevClip = r.clippingPlanes;
    r.setRenderTarget(this.pipe.maskRT);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    const now = performance.now();
    const shown = (id: string) => {
      const o = this.parts.get(id);
      return o && o.group.visible && !o.removing ? o : null;
    };
    const fresh = [...this.selFresh].map(shown).filter((o): o is PartObj => !!o);
    const going = [...this.selOut].map(shown).filter((o): o is PartObj => !!o);
    const before = this.hoverOut ? shown(this.hoverOut) : null;
    if (this.display.selected.size || this.display.hovered || going.length || before) {
      const saveShadow = r.shadowMap.autoUpdate;
      r.shadowMap.autoUpdate = false;
      r.clippingPlanes = this.sectionAnim.on ? [this.sectionPlane] : [];
      this.masking = true;
      const kept = this.pipe.hasViewDepth(cam);
      // the scene's lights go into each pass's scene as they are in its own draws: the same shaders serve
      const ms = this.maskScene;
      const lights = this.scene.children.filter((c) => (c as THREE.Light).isLight);
      ms.environment = this.scene.environment;
      // The lights stay in it between passes: a draw met unbuilt has its shader built after the frame under the lights
      // the scene has then (ShaderGate.handMet). Left empty, it built one for no lights, and the draw after it stopped
      // to build the right one (round s45: the first selection and hover passes of a drag, on dan's PC).
      ms.children = lights;
      // one pass of the mask over these parts, what they have on its layer: the selection (red in front, blue
      // behind), the hover (green) or the hover before (alpha)
      const pass = (objs: PartObj[], layer: number, kind: "sel" | "hover" | "before", amt = 1) => {
        if (amt <= 0.002) return;
        const list = this.maskList(objs, layer, lights);
        if (list.length === lights.length) return;
        cam.layers.set(layer);
        ms.children = list;
        try {
          if (kept) {
            const u = this.keptMaskU;
            u.uKind.value = kind === "sel" ? 0 : kind === "hover" ? 1 : 2;
            u.uAmt.value = amt;
            r.render(ms, cam);
            return;
          }
          const m = this.maskMat;
          m.depthFunc = THREE.LessEqualDepth;
          m.opacity = kind === "before" ? 1 : 0;
          m.color.setRGB(kind === "sel" ? amt : 0, kind === "hover" ? 1 : 0, 0);
          r.render(ms, cam);
          if (kind !== "sel") return;
          m.color.setRGB(0, 0, amt);
          m.depthFunc = THREE.GreaterDepth;
          r.render(ms, cam);
        } finally {
          ms.children = lights;
        }
      };
      // parts on their own in a pass: each on the fading layer for it
      const alone = (objs: PartObj[], draw: () => void) => {
        if (!objs.length) return;
        const on = (o: PartObj, yes: boolean) => {
          for (const m of [o.mesh, ...(o.decor?.meshes ?? [])]) if (yes) m.layers.enable(L_FADING);
          else m.layers.disable(L_FADING);
        };
        for (const o of objs) on(o, true);
        try {
          draw();
        } finally {
          for (const o of objs) on(o, false);
        }
      };
      try {
        if (kept) {
          // the parts alone, each fragment tested against the depth this view's first sample kept
          const u = this.keptMaskU;
          u.tViewDepth.value = this.pipe.viewDepthRT.texture;
          u.uRes.value.set(this.pipe.width, this.pipe.height);
          ms.overrideMaterial = this.keptMaskMat;
        } else {
          this.scene.overrideMaterial = this.depthOnly;
          cam.layers.set(L_OPAQUE);
          r.render(this.scene, cam);
          this.scene.overrideMaterial = null;
          ms.overrideMaterial = this.maskMat;
        }
        // the selection: what was in it already, then the parts coming in, then those going
        const coming = fresh.filter((o) => o.mesh.layers.isEnabled(L_SEL));
        const steady: PartObj[] = [];
        for (const id of this.display.selected) {
          const o = shown(id);
          if (o && o.mesh.layers.isEnabled(L_SEL) && !coming.includes(o)) steady.push(o);
        }
        pass(steady, L_SEL, "sel");
        alone(coming, () => pass(coming, L_FADING, "sel", smooth(this.selIn.at(now))));
        alone(going, () => pass(going, L_FADING, "sel", smooth(this.selGone.at(now))));
        const hovered = this.display.hovered ? shown(this.display.hovered) : null;
        if (hovered?.mesh.layers.isEnabled(L_HOVER)) pass([hovered], L_HOVER, "hover");
        if (before) alone([before], () => pass([before], L_FADING, "before"));
      } finally {
        this.masking = false;
        this.scene.overrideMaterial = null;
        ms.overrideMaterial = null;
      }
      r.shadowMap.autoUpdate = saveShadow;
    }
    cam.layers.mask = prevMask;
    r.clippingPlanes = prevClip;
    r.setRenderTarget(null);
  }

  /**
   * What a pass of the selection's mask draws (renderMask): the scene's lights, then what the parts have on the
   * pass's layer, each placed where it is now. A pass was a draw of the whole scene, the copies sorted and every
   * object of it gone through for the few on the pass's layer (on the robot dog, thousands, twice for each pass, at
   * every hover and every move of a drag).
   */
  private maskList(objs: PartObj[], layer: number, lights: THREE.Object3D[]): THREE.Object3D[] {
    const list = [...lights];
    const bit = 1 << layer;
    // (what is on the layer is drawn with whatever of its own it holds: a pass of the whole scene goes on into those)
    const visit = (c: THREE.Object3D) => {
      if (!c.visible) return;
      if (c.layers.mask & bit) list.push(c);
      else for (const k of c.children) visit(k);
    };
    for (const o of objs) {
      if (!o.group.visible) continue;
      o.group.updateWorldMatrix(false, true);
      for (const c of o.group.children) visit(c);
    }
    return list;
  }

  // ---------- capture ----------

  /** Render a finished, converged image of the model at any size, without touching the on-screen view. */
  async capture(opts: { view: ViewPreset | "current"; width: number; height: number; focus?: string[]; frame?: "model" | "focus"; section?: "x" | "y" | "z"; mime?: string; quality?: number; samples?: number; box?: [[number, number, number], [number, number, number]]; dir?: [number, number, number]; overlays?: boolean; explode?: number; only?: string[] }): Promise<string> {
    await this.whenLit();
    // parts still arriving or showing a change get a moment to finish, so the capture doesn't cut them short
    for (let t = 0; t < 1200 && this.effectsRunning() && !this.disposed; t += 50) await new Promise((r) => setTimeout(r, 50));
    const prev = { pos: this.camera.position.clone(), target: this.controls.target.clone(), aspect: this.camera.aspect, display: this.display, section: this.section, sectionAnim: { ...this.sectionAnim }, replaced: this.replaced };
    // overlays (analysis results) are drawn unless the caller asks for the plain model
    const showOverlays = opts.overlays !== false && this.overlays.size > 0;
    const hideOverlays = !showOverlays && this.overlays.size > 0;
    if (hideOverlays) {
      for (const o of this.overlays) o.object.visible = false;
      this.replaced = new Set();
      this.lookEpoch++;
      for (const obj of this.parts.values()) this.applyMaterial(obj);
    }
    for (const o of this.overlays) o.still?.();
    // captures are the interactive view, CAD edges and grid included (the next frame puts the photoreal look back)
    if (this.photoLookOn) {
      this.photoLookOn = false;
      this.lookEpoch++;
      for (const obj of this.parts.values()) this.applyMaterial(obj);
      this.grid.visible = this.display.grid;
    }
    const pipe = new RenderPipeline(this.renderer);
    Object.assign(pipe.look, this.pipe.look);
    pipe.setSize(opts.width, opts.height, 1);
    // lit overlays need depth to hide behind the parts in front of them
    const out = new THREE.WebGLRenderTarget(opts.width, opts.height, { type: THREE.UnsignedByteType, depthBuffer: showOverlays });
    out.texture.colorSpace = THREE.SRGBColorSpace;
    // what is still arriving or changing ends first
    this.finishEffects();
    // an exploded capture: every part where the plan puts it at that amount, framed to fit
    const unexploded = opts.explode !== undefined ? this.poseExploded(opts.explode) : null;
    const px = new Uint8Array(opts.width * opts.height * 4);
    // the image is read back after the view is put back as it was: the page is not held while the card draws it
    let read: Promise<void>;
    const offCentre = !!this.camera.view?.enabled;
    try {
      this.camera.aspect = opts.width / opts.height;
      // a picture is of the model alone, centred, whatever covers the view
      if (offCentre) this.camera.clearViewOffset();
      let box: THREE.Box3 | undefined = opts.box ? new THREE.Box3(new THREE.Vector3(...opts.box[0]), new THREE.Vector3(...opts.box[1])) : undefined;
      // only some parts drawn (a group on its own): the rest hidden, those framed
      if (opts.only?.length) {
        const only = new Set(opts.only);
        this.setDisplay({ ...this.display, hidden: new Set([...this.display.hidden, ...[...this.parts.keys()].filter((id) => !only.has(id))]) });
        if (!box && !(opts.frame === "focus" && opts.focus?.length)) {
          box = new THREE.Box3();
          for (const id of only) {
            const p = this.parts.get(id);
            if (p && !p.removing) box.expandByObject(p.group);
          }
          if (box.isEmpty()) box = undefined;
        }
      }
      if (!box && unexploded && !(opts.frame === "focus" && opts.focus?.length)) {
        box = new THREE.Box3();
        for (const [id, p] of this.parts) if (!p.removing && !this.display.hidden.has(id)) box.expandByObject(p.group);
        if (box.isEmpty()) box = undefined;
      }
      if (!box && opts.frame === "focus" && opts.focus?.length) {
        box = new THREE.Box3();
        for (const id of opts.focus) {
          const p = this.parts.get(id);
          if (p && !p.removing) box.expandByObject(p.group);
        }
        if (box.isEmpty()) box = undefined;
      }
      const { pos, target } = this.framing(opts.view, this.camera.aspect, box, opts.dir && new THREE.Vector3(...opts.dir));
      this.camera.position.copy(this.tighten(pos, target, box ?? this.bounds));
      this.controls.target.copy(target);
      this.camera.lookAt(target);
      this.camera.updateProjectionMatrix();
      this.camera.updateMatrixWorld();
      if (opts.focus?.length) {
        this.setDisplay({ ...this.display, focus: new Set(opts.focus), hovered: null });
        for (const o of this.parts.values()) {
          o.opacity = o.opacityTarget;
          this.applyOpacity(o);
          this.updateClipping(o);
        }
      }
      if (opts.section) {
        // cut away the half nearer the camera, so the cut face looks at it
        const ax = opts.section === "x" ? 0 : opts.section === "y" ? 1 : 2;
        const mid = (this.bounds.min.getComponent(ax) + this.bounds.max.getComponent(ax)) / 2;
        this.section = { on: true, axis: opts.section, t: 0.5, flip: this.camera.position.getComponent(ax) < mid };
        this.sectionAnim = { t: 0.5, on: true, fade: 0 };
        this.placeSection();
        for (const o of this.parts.values()) this.updateClipping(o);
        this.clipOverlays();
      }
      this.frameMatricesOnly();
      const n = opts.samples ?? Math.max(16, Math.min(96, this.pipe.maxSamples));
      for (let i = 0; i < n; i++) pipe.renderSample(this.scene, this.camera, (k) => this.beforeSample(k, true, this.camera, pipe.height));
      pipe.composite(out, { time: 0 });
      this.renderer.setRenderTarget(out);
      if (showOverlays) this.overlayDepth();
      this.renderer.render(this.overlay, this.camera);
      read = readPixelsLater(this.renderer, opts.width, opts.height, px);
    } finally {
      pipe.dispose();
      out.dispose();
      if (unexploded) for (const [o, pos] of unexploded) o.explode.pos.copy(pos);
      this.renderer.setRenderTarget(null);
      this.placeKey(0);
      this.camera.position.copy(prev.pos);
      this.controls.target.copy(prev.target);
      this.camera.aspect = prev.aspect;
      this.camera.updateProjectionMatrix();
      if (offCentre) this.offCentre();
      this.section = prev.section;
      this.sectionAnim = prev.sectionAnim;
      this.placeSection();
      if (hideOverlays) {
        for (const o of this.overlays) o.object.visible = true;
        this.replaced = prev.replaced;
        this.lookEpoch++;
      }
      this.clipOverlays();
      this.setDisplay(prev.display);
      for (const o of this.parts.values()) {
        o.opacity = o.opacityTarget;
        this.applyOpacity(o);
        this.updateClipping(o);
      }
      this.controls.update();
      this.changed = true;
    }
    await read;
    return toDataUrl(px, opts.width, opts.height, opts.mime ?? "image/png", opts.quality ?? 0.9);
  }

  /**
   * A picture of the plain model that the page is not held for: what capture() draws for the same view, size, box
   * and direction with { overlays: false }. capture() draws all its samples in one go, which for a large assembly
   * is half a second or more in which nothing else moves, and the view starts its own picture again after. This
   * draws one sample a frame, after the view's own, from a camera of its own; the view and its camera are left as
   * they are. The view goes first: for `patience` ms the picture waits until the view has finished its own and
   * nothing in it moves, and after that it is drawn alongside (a view being turned stays live, at a lower frame
   * rate for as long as the picture takes). When anything but the camera changes on the way, it starts again from
   * the scene as it then is (rounded edges arriving do not count: they cast no shadow and it carries on), and when
   * that has gone on for two seconds (a mechanism playing) it is drawn at once of the scene as it is. Several are
   * drawn in the order they were asked for, one that has begun before the next, and one with the `key` of another
   * still waiting takes its place. Null when its place was taken, it is no longer `wanted`, or the view went.
   * Where it cannot be drawn this way (the photoreal look is on, or results are drawn in place of parts), it is
   * drawn at once as capture() does.
   */
  async captureBetweenFrames(opts: { view: ViewPreset | "current"; width: number; height: number; box?: [[number, number, number], [number, number, number]]; dir?: [number, number, number]; mime?: string; quality?: number; samples?: number; key?: string; wanted?: () => boolean; patience?: number }): Promise<string | null> {
    await this.whenLit();
    if (this.disposed || this.contextLost) return null;
    if (opts.wanted && !opts.wanted()) return null;
    if (opts.key !== undefined) for (const t of this.shots.filter((t) => t.key === opts.key)) t.done(null);
    return new Promise((resolve) => {
      const t: Shot = {
        view: opts.view,
        width: opts.width,
        height: opts.height,
        box: opts.box && new THREE.Box3(new THREE.Vector3(...opts.box[0]), new THREE.Vector3(...opts.box[1])),
        dir: opts.dir && new THREE.Vector3(...opts.dir),
        samples: opts.samples ?? Math.max(16, Math.min(96, this.pipe.maxSamples)),
        mime: opts.mime ?? "image/png",
        quality: opts.quality ?? 0.9,
        key: opts.key,
        wanted: opts.wanted,
        patience: opts.patience ?? SHOT_PATIENCE_MS,
        asked: performance.now(),
        begun: 0,
        cam: null,
        stamp: -1,
        done: (url) => {
          const i = this.shots.indexOf(t);
          if (i >= 0) this.shots.splice(i, 1);
          resolve(url);
        },
      };
      this.shots.push(t);
      this.wake();
      // a film has the renderer and no frames are drawn; the picture is drawn at once, as before
      if (this.filming) this.shotAtOnce(t);
    });
  }

  /** Whether anything drawn over the parts stands in for some of them: a picture of the plain model then needs them put back, which capture() does. */
  private overlaysReplace(): boolean {
    for (const o of this.overlays) if (o.replaces.size) return true;
    return false;
  }

  /** A picture that cannot be drawn between frames, drawn in one go as capture() does. */
  private shotAtOnce(t: Shot) {
    const i = this.shots.indexOf(t);
    if (i >= 0) this.shots.splice(i, 1);
    const box = t.box && ([t.box.min.toArray(), t.box.max.toArray()] as [[number, number, number], [number, number, number]]);
    this.capture({ view: t.view, width: t.width, height: t.height, box, dir: t.dir?.toArray(), mime: t.mime, quality: t.quality, samples: t.samples, overlays: false }).then(t.done, () => t.done(null));
  }

  /** One sample of a picture being drawn between frames: of the first in line whose turn it is. After its last, the picture is read back. */
  private stepShots(now: number) {
    for (const t of [...this.shots]) if (t.wanted && !t.wanted()) t.done(null);
    if (!this.shots.length) return;
    // none can be drawn this way now: each is drawn in one go, as it used to be
    if (this.photoLookOn || this.overlaysReplace()) {
      for (const t of [...this.shots]) this.shotAtOnce(t);
      return;
    }
    // nothing is drawn while the card builds what the view needs
    if (this.shadersHeld !== null) return;
    // The view first: its own picture finished, nothing moving or arriving. Each picture gives it so long
    // (shotTurn).
    const moving = this.effectsRunning();
    const busy = moving || this.changed || this.pipe.samples < this.pipe.maxSamples;
    const turn = shotTurn(this.shots, busy, now, this.shadowStamp);
    if (!turn) return;
    const t = turn.shot;
    if (moving) {
      // as capture() does: what is still arriving or changing ends, and the picture starts from the scene after
      this.finishEffects();
      this.changed = true;
      return;
    }
    // and work waiting for the page's turn goes first too, as it does before the view's own samples, and so does
    // the person clicking or typing where a sample is slow to draw
    if (workWaiting() && now - this.shotAt < SAMPLE_WAIT_MS) return;
    if (this.shotMs > SAMPLE_SLOW_MS && inputLately(INPUT_QUIET_MS)) return;
    this.shotAt = now;
    const r = this.renderer;
    const pipe = (this.shotPipe ??= new RenderPipeline(r));
    // the scene keeps changing under it (a mechanism playing): in one go of the scene as it is now, as it used to be
    if (turn.atOnce) {
      this.shotAtOnce(t);
      return;
    }
    t.begun ||= now;
    if (!t.cam || t.stamp !== this.shadowStamp) {
      // the first sample, or the scene changed since the last one: from the start, framed on the model as it is now
      t.stamp = this.shadowStamp;
      t.cam = this.cameraFor(t.view, t.width / t.height, t.box, t.dir);
      pipe.setSize(t.width, t.height, 1);
      Object.assign(pipe.look, this.pipe.look);
      pipe.reset();
      // (they share the one set of buffers: another that had begun begins again when its turn comes)
      for (const o of this.shots) if (o !== t) o.cam = null;
    }
    const cam = t.cam;
    try {
      const t0 = performance.now();
      pipe.renderSample(this.scene, cam, (k) => this.beforeSample(k, false, cam, pipe.height));
      this.shotMs = performance.now() - t0;
      if (pipe.samples < t.samples) return;
      const px = new Uint8Array(t.width * t.height * 4);
      const out = new THREE.WebGLRenderTarget(t.width, t.height, { type: THREE.UnsignedByteType, depthBuffer: false });
      out.texture.colorSpace = THREE.SRGBColorSpace;
      try {
        pipe.composite(out, { time: 0 });
        r.setRenderTarget(out);
        // the view's own marks, without what is drawn over the parts (cables, results)
        const over = [...this.overlays].filter((o) => o.object.visible);
        for (const o of over) o.object.visible = false;
        try {
          r.render(this.overlay, cam);
        } finally {
          for (const o of over) o.object.visible = true;
        }
        // read back in the card's own time, and encoded off the page's turn; the next in line is drawn meanwhile
        this.shots.splice(this.shots.indexOf(t), 1);
        readPixelsLater(r, t.width, t.height, px)
          .then(() => toDataUrlSoon(px, t.width, t.height, t.mime, t.quality))
          .then(
            (url) => t.done(url),
            () => t.done(null),
          );
      } finally {
        out.dispose();
      }
      // the bevels' width, the floor's mirror and the lights are the view's own again
      r.setRenderTarget(null);
      this.beforeSample(0);
    } catch {
      t.done(null);
    } finally {
      r.setRenderTarget(null);
    }
  }

  /** A camera of its own that frames `box` (the whole model when none) as capture() frames it for that view. The view's camera is left as it was. */
  private cameraFor(view: ViewPreset | "current", aspect: number, box?: THREE.Box3, dir?: THREE.Vector3): THREE.PerspectiveCamera {
    const live = this.camera;
    const was = { pos: live.position.clone(), quat: live.quaternion.clone(), aspect: live.aspect, offCentre: !!live.view?.enabled };
    try {
      live.aspect = aspect;
      if (was.offCentre) live.clearViewOffset();
      const { pos, target } = this.framing(view, aspect, box, dir);
      live.position.copy(this.tighten(pos, target, box ?? this.bounds));
      live.lookAt(target);
      live.updateProjectionMatrix();
      live.updateMatrixWorld();
      return live.clone(false);
    } finally {
      live.position.copy(was.pos);
      live.quaternion.copy(was.quat);
      live.aspect = was.aspect;
      live.updateProjectionMatrix();
      if (was.offCentre) this.offCentre();
      live.updateMatrixWorld();
    }
  }

  /** Move the camera along its line of sight until the box's corners fill the frame (captures only). */
  private tighten(pos: THREE.Vector3, target: THREE.Vector3, box: THREE.Box3): THREE.Vector3 {
    if (box.isEmpty()) return pos;
    const cam = this.camera;
    const corners = Array.from({ length: 8 }, (_, i) => new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
    const offset = pos.clone().sub(target);
    const p = new THREE.Vector3();
    for (let k = 0; k < 3; k++) {
      cam.position.copy(target).add(offset);
      cam.lookAt(target);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();
      let m = 0;
      for (const c of corners) {
        p.copy(c).project(cam);
        // a corner behind the camera: back off
        m = p.z > 1 ? 2 : Math.max(m, Math.abs(p.x), Math.abs(p.y));
        if (m >= 2) break;
      }
      if (m <= 0 || Math.abs(m - 0.88) < 0.02) break;
      offset.multiplyScalar(Math.min(2, Math.max(0.3, m / 0.88)));
    }
    return target.clone().add(offset);
  }

  /** Put every part where the exploded view has it at amount f, for a capture; returns where they were. */
  private poseExploded(f: number): Map<PartObj, THREE.Vector3> {
    const was = new Map<PartObj, THREE.Vector3>();
    const plan = f > 0 ? this.explodePlan() : null;
    const at = plan ? explodeOffsets(plan, f) : null;
    const bc = this.bounds.getCenter(new THREE.Vector3());
    const size = this.bounds.getSize(new THREE.Vector3()).length();
    for (const o of this.parts.values()) {
      was.set(o, o.explode.pos.clone());
      const v = at?.get(o.part.id);
      if (v) o.explode.pos.set(v[0], v[1], v[2]);
      else if (f > 0) {
        const c = o.center.clone().applyMatrix4(o.placement);
        const d = c.clone().sub(bc);
        if (d.lengthSq() < 1e-6) d.set(0, 0, 1);
        o.explode.pos.copy(d.normalize().multiplyScalar(f * size * 0.45 * (0.4 + c.distanceTo(bc) / (size || 1))));
      } else o.explode.pos.set(0, 0, 0);
    }
    this.frameMatricesOnly();
    return was;
  }

  /** update part matrices without advancing animations (for captures) */
  private frameMatricesOnly() {
    for (const obj of this.parts.values()) {
      const p = obj.explode.pos;
      const m = new THREE.Matrix4().makeTranslation(p.x, p.y, p.z);
      obj.group.matrix.copy(m.multiply(obj.placement));
      obj.group.matrixWorldNeedsUpdate = true;
    }
    this.batchesDirty = true;
    this.stillStamp++;
  }

  // ---------- films ----------

  private filming = false;

  /**
   * Hand the renderer to the film maker (src/film/render.ts). The interactive
   * view stops drawing until end(); each picture is drawn from the film's own
   * camera at the film's size, in the photoreal look (no CAD edges or grid),
   * with the design posed as the shot asks: exploded, assembling, turning,
   * cut or focused. Everything is put back as it was by end().
   */
  beginFilm(opts: { width: number; height: number; look?: string; fine?: boolean }): FilmView {
    if (this.filming) throw new Error("A film is already being made");
    this.filming = true;
    // a light set still waiting for the card goes in place now
    if (this.lightingDue) this.applyLighting(false);
    // films show the real threads
    this.repickMeshes();
    const saved = {
      photoLookOn: this.photoLookOn,
      grid: this.grid.visible,
      render: this.render$,
      section: { ...this.section },
      sectionAnim: { ...this.sectionAnim },
      display: this.display,
      angle: this.angle,
      springs: new Map([...this.parts.values()].map((o) => [o, { pos: o.explode.pos.clone(), vel: o.explode.vel.clone() }])),
      shadowSize: this.key.shadow.mapSize.x,
      inter: this.interGroup.visible,
      measure: this.measure.group.visible,
      frameOpacity: (this.sectionFrame.material as THREE.LineBasicMaterial).opacity,
      fillOpacity: (this.sectionFill.material as THREE.MeshBasicMaterial).opacity,
    };
    // finish what was animating: a part still arriving, or fading
    this.finishEffects();
    this.interGroup.visible = false;
    this.measure.group.visible = false;
    // a film's look is the lighting set as it is, whatever the app's theme and the person's own lighting
    const look = opts.look ?? this.render$.lighting;
    if (look !== this.render$.lighting || this.render$.theme === "light" || this.render$.look) {
      this.render$ = { ...this.render$, lighting: look, theme: "dark", look: undefined };
      this.applyLighting(false);
    }
    this.photoLookOn = true;
    this.lookEpoch++;
    this.display = { ...this.display, selected: new Set(), hovered: null, focus: new Set(), isolate: false, xray: false };
    for (const o of this.parts.values()) this.applyMaterial(o);
    this.grid.visible = false;
    // sharper shadows for a film rendered clean (the preview and drafts keep the view's own)
    if (opts.fine && this.key.shadow.mapSize.x < 4096) {
      this.key.shadow.mapSize.setScalar(4096);
      this.key.shadow.map?.dispose();
      this.key.shadow.map = null;
    }

    const cam = new THREE.PerspectiveCamera(32, opts.width / opts.height, 1, 1000);
    cam.up.set(0, 0, 1);
    const pipe = new RenderPipeline(this.renderer);
    Object.assign(pipe.look, this.pipe.look);
    pipe.maxSamples = 4096;
    let out: THREE.WebGLRenderTarget | null = null;
    let width = 0;
    let height = 0;
    let px = new Uint8Array(0);
    const resize = (w: number, h: number) => {
      if (w === width && h === height) return;
      width = w;
      height = h;
      pipe.setSize(w, h, 1);
      out?.dispose();
      out = new THREE.WebGLRenderTarget(w, h, { type: THREE.UnsignedByteType, depthBuffer: true });
      out.texture.colorSpace = THREE.SRGBColorSpace;
      px = new Uint8Array(w * h * 4);
    };
    resize(opts.width, opts.height);

    const plan = this.explodePlan();
    const orderIdx = new Map((plan?.order ?? []).map((id, i) => [id, i]));
    const bc = this.bounds.getCenter(new THREE.Vector3());
    const size = this.bounds.getSize(new THREE.Vector3()).length();
    const radius = Math.max(size / 2, 10);
    // the shadow's box covers the design exploded too
    const lay = (() => {
      const parts = new Map<string, [[number, number, number], [number, number, number]]>();
      const exploded = new Map<string, [number, number, number]>();
      const at = plan ? explodeOffsets(plan, 1) : null;
      const ebox = new THREE.Box3();
      for (const [id, o] of this.parts) {
        if (o.removing || !o.group.visible) continue;
        const g = o.mesh.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const b = g.boundingBox!.clone().applyMatrix4(o.placement);
        parts.set(id, [b.min.toArray() as [number, number, number], b.max.toArray() as [number, number, number]]);
        const v = at?.get(o.part.id);
        const c = b.getCenter(new THREE.Vector3());
        if (v) {
          exploded.set(id, [c.x + v[0], c.y + v[1], c.z + v[2]]);
          ebox.union(b.clone().translate(new THREE.Vector3(v[0], v[1], v[2])));
        } else ebox.union(b);
      }
      return { parts, exploded, ebox: at && exploded.size ? ebox : null };
    })();
    {
      const sc = this.key.shadow.camera as THREE.OrthographicCamera;
      const all = this.bounds.clone();
      if (lay.ebox) all.union(lay.ebox);
      const ext = Math.max(all.getSize(new THREE.Vector3()).length(), 20) * 0.85;
      sc.left = -ext;
      sc.right = ext;
      sc.top = ext;
      sc.bottom = -ext;
      sc.far = Math.max(ext * 5, sc.far);
      sc.updateProjectionMatrix();
    }

    let focusKey = "";
    let overlaysOn = true;
    let clock0 = performance.now();
    let lastTick = -1;
    const ghost = 0.14;
    const T = new THREE.Matrix4();
    const pose = (s: FilmShot) => {
      // camera
      cam.position.set(...s.camera.pos);
      cam.lookAt(new THREE.Vector3(...s.camera.target));
      cam.fov = s.camera.fov;
      cam.aspect = width / height;
      const dist = cam.position.distanceTo(new THREE.Vector3(...s.camera.target));
      cam.near = Math.max(0.05, Math.min(dist * 0.05, Math.max(0.5, dist - radius * 3)));
      cam.far = dist + radius * 40;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      // where each part is: exploded or on its way home, turned by its motion
      let offsets: Map<string, [number, number, number]> | null = null;
      if (plan && s.build !== null) {
        const n = Math.max(1, plan.order.length);
        offsets = explodeOffsets(plan, 1, (m) => 1 - buildShare(orderIdx.get(m.id) ?? n - 1, n, s.build!));
      } else if (plan && s.explode > 0) offsets = explodeOffsets(plan, s.explode);
      this.angle = s.angle;
      for (const o of this.parts.values()) {
        const v = offsets?.get(o.part.id);
        const p = o.explode.pos;
        if (v) p.set(v[0], v[1], v[2]);
        else if (!plan && (s.explode > 0 || (s.build !== null && s.build < 1))) {
          const f = s.build !== null ? 1 - s.build : s.explode;
          const c = o.center.clone().applyMatrix4(o.placement);
          const d = c.clone().sub(bc);
          if (d.lengthSq() < 1e-6) d.set(0, 0, 1);
          p.copy(d.normalize().multiplyScalar(f * size * 0.45 * (0.4 + c.distanceTo(bc) / (size || 1))));
        } else p.set(0, 0, 0);
        const po = this.pose?.get(o.part.id);
        const m = po instanceof THREE.Matrix4 ? new THREE.Matrix4().makeTranslation(p.x, p.y, p.z).multiply(po) : new THREE.Matrix4().makeTranslation(p.x + (po?.[0] ?? 0), p.y + (po?.[1] ?? 0), p.z + (po?.[2] ?? 0));
        const mo = turns(o.part.motion) ? o.part.motion : this.carried?.get(o.part.id)?.motion;
        const fell = this.fallen?.get(o.part.id);
        if (fell) m.multiply(fell);
        else if (mo && Math.abs(s.angle) > 1e-9 && turns(mo)) m.multiply(T.fromArray(motionPose(mo, s.angle)));
        const lo = this.loose?.get(o.part.id);
        if (lo && Math.abs(s.angle) > 1e-9) {
          const k = (lo.play / 2) * Math.sin(THREE.MathUtils.degToRad(s.angle * 8));
          m.multiply(T.makeTranslation(lo.axis[0] * k, lo.axis[1] * k, lo.axis[2] * k));
        }
        m.multiply(o.placement);
        if (o.part.chain) this.chainLinks(o);
        o.group.matrix.copy(m);
        o.group.matrixWorldNeedsUpdate = true;
      }
      this.batchesDirty = true;
      this.stillStamp++;
      if (this.ropes) this.ropeLines();
      // the section plane
      if (s.section) {
        const was = this.sectionAnim.on;
        this.section = { on: true, axis: s.section.axis, t: s.section.t, flip: s.section.flip };
        this.sectionAnim = { t: s.section.t, on: true, fade: 1 };
        this.placeSection();
        if (!was) {
          for (const o of this.parts.values()) this.updateClipping(o);
          this.clipOverlays();
        }
        (this.sectionFrame.material as THREE.LineBasicMaterial).opacity = 0.5;
        (this.sectionFill.material as THREE.MeshBasicMaterial).opacity = 0.03;
        this.sectionFrame.visible = this.sectionFill.visible = true;
      } else if (this.sectionAnim.on) {
        this.section = { ...this.section, on: false };
        this.sectionAnim = { ...this.sectionAnim, on: false, fade: 0 };
        for (const o of this.parts.values()) this.updateClipping(o);
        this.clipOverlays();
        (this.sectionFrame.material as THREE.LineBasicMaterial).opacity = 0;
        (this.sectionFill.material as THREE.MeshBasicMaterial).opacity = 0;
        this.sectionFrame.visible = this.sectionFill.visible = false;
      }
    };
    const showOverlays = (on: boolean) => {
      if (on === overlaysOn || !this.overlays.size) {
        overlaysOn = on;
        return;
      }
      overlaysOn = on;
      for (const o of this.overlays) o.object.visible = on;
      if (on) this.syncOverlays();
      else {
        this.replaced = new Set(this.decorHidden);
        this.lookEpoch++;
        this.ghosted = new Map();
        this.lookEpoch++;
        for (const o of this.parts.values()) this.applyMaterial(o);
      }
      focusKey = "\u0000";
    };
    const focus = (ids: string[] | null) => {
      const key = ids?.join("|") ?? "";
      if (key === focusKey) return;
      focusKey = key;
      this.display = { ...this.display, focus: new Set(ids ?? []) };
      const keep = ids ? new Set(ids) : null;
      for (const o of this.parts.values()) {
        this.applyMaterial(o);
        if (keep && !keep.has(o.id)) o.opacityTarget = ghost;
        o.opacity = o.opacityTarget;
        this.applyOpacity(o);
        this.updateClipping(o);
      }
    };
    const lerp3 = (a: [number, number, number], b: [number, number, number], k: number): [number, number, number] => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    const mix = (a: FilmShot, b: FilmShot, k: number): FilmShot => ({
      ...a,
      camera: { pos: lerp3(a.camera.pos, b.camera.pos, k), target: lerp3(a.camera.target, b.camera.target, k), fov: a.camera.fov + (b.camera.fov - a.camera.fov) * k },
      explode: a.explode + (b.explode - a.explode) * k,
      build: a.build !== null && b.build !== null ? a.build + (b.build - a.build) * k : a.build,
      angle: a.angle + (b.angle - a.angle) * k,
      section: a.section && b.section && a.section.axis === b.section.axis ? { ...a.section, t: a.section.t + (b.section.t - a.section.t) * k } : a.section,
    });

    const view: FilmView = {
      get width() {
        return width;
      },
      get height() {
        return height;
      },
      layout: (): FilmLayout => {
        const b = this.bounds;
        let simBox: FilmLayout["simBox"] = null;
        for (const o of this.overlays) {
          const fb = (o as unknown as { frameBox?: (whole?: boolean) => THREE.Box3 }).frameBox?.(true);
          if (fb && !fb.isEmpty()) simBox = [fb.min.toArray() as [number, number, number], fb.max.toArray() as [number, number, number]];
        }
        return {
          box: [b.min.toArray() as [number, number, number], b.max.toArray() as [number, number, number]],
          parts: lay.parts,
          exploded: lay.exploded,
          explodedBox: lay.ebox ? [lay.ebox.min.toArray() as [number, number, number], lay.ebox.max.toArray() as [number, number, number]] : null,
          order: plan?.order ?? [],
          simBox,
        };
      },
      render: (shot, samples, to) => {
        if (!this.filming || !out) throw new Error("The film has ended");
        showOverlays(shot.overlays);
        focus(shot.focus);
        // the overlays' own animations, on the film's clock
        const now = clock0 + shot.clock * 1000;
        const dt = lastTick < 0 ? 0 : Math.min(0.1, Math.max(0, (now - lastTick) / 1000));
        lastTick = now;
        if (shot.overlays) for (const o of this.overlays) o.tick?.(now, dt);
        pipe.reset();
        const n = Math.max(1, Math.round(samples));
        for (let i = 0; i < n; i++) {
          // with a shutter, each sample is a moment a little later: what moves smears
          pose(to ? mix(shot, to, n > 1 ? i / (n - 1) : 0) : shot);
          pipe.renderSample(this.scene, cam, (k) => this.beforeSample(k, i === 0, cam, pipe.height));
        }
        if (to) pose(shot);
        pipe.composite(out, { time: shot.clock });
        this.renderer.setRenderTarget(out);
        if (shot.overlays && this.overlays.size) {
          this.overlayDepth(cam);
          this.renderer.render(this.overlay, cam);
        }
        this.renderer.readRenderTargetPixels(out, 0, 0, width, height, px);
        this.renderer.setRenderTarget(null);
        // rows come bottom first
        const img = new ImageData(width, height);
        const row = width * 4;
        for (let y = 0; y < height; y++) img.data.set(px.subarray((height - 1 - y) * row, (height - y) * row), y * row);
        return img;
      },
      resize,
      simTime: (t) => {
        for (const o of this.overlays) (o as unknown as { setTime?: (t: number) => void }).setTime?.(t);
      },
      restartOverlays: () => {
        clock0 = performance.now();
        lastTick = -1;
      },
      end: () => {
        if (!this.filming) return;
        pipe.dispose();
        out?.dispose();
        out = null;
        this.renderer.setRenderTarget(null);
        if (!overlaysOn) {
          for (const o of this.overlays) o.object.visible = true;
        }
        this.interGroup.visible = saved.inter;
        this.measure.group.visible = saved.measure;
        for (const [o, sp] of saved.springs) {
          o.explode.pos.copy(sp.pos);
          o.explode.vel.copy(sp.vel);
        }
        this.angle = saved.angle;
        this.section = saved.section;
        this.sectionAnim = saved.sectionAnim;
        (this.sectionFrame.material as THREE.LineBasicMaterial).opacity = saved.frameOpacity;
        (this.sectionFill.material as THREE.MeshBasicMaterial).opacity = saved.fillOpacity;
        this.placeSection();
        if (this.key.shadow.mapSize.x !== saved.shadowSize) {
          this.key.shadow.mapSize.setScalar(saved.shadowSize);
          this.key.shadow.map?.dispose();
          this.key.shadow.map = null;
        }
        if (this.render$.lighting !== saved.render.lighting || this.render$.theme !== saved.render.theme || this.render$.look !== saved.render.look) {
          this.render$ = { ...this.render$, lighting: saved.render.lighting, theme: saved.render.theme, look: saved.render.look };
          this.applyLighting(false);
        }
        this.photoLookOn = saved.photoLookOn;
        this.lookEpoch++;
        this.filming = false;
        this.repickMeshes();
        this.layoutStage();
        this.syncOverlays();
        this.setDisplay(saved.display);
        for (const o of this.parts.values()) {
          o.opacity = o.opacityTarget;
          this.applyOpacity(o);
          this.updateClipping(o);
        }
        this.clipOverlays();
        this.grid.visible = saved.grid;
        this.changed = true;
        this.needComposite = true;
      },
    };
    return view;
  }

  // ---------- material swatches ----------

  /** The material ball's scene, built on first use and kept like its pipeline and materials. */
  private stageSwatch() {
    if (this.swatchStage) return this.swatchStage;
    const scene = new THREE.Scene();
    scene.name = "the material ball";
    const ball = new THREE.Mesh(new THREE.SphereGeometry(10, 64, 48));
    // turn the ball so printed layers and brushing run across the view
    ball.rotation.set(0.35, 0, 0.6);
    const key = stageLight(1);
    // something behind a clear material to see through it
    const backdrop = new THREE.Group();
    const back = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshBasicMaterial({ color: 0x8a93a6 }));
    back.position.set(0, 30, 0);
    back.rotation.x = Math.PI / 2;
    const checker = new THREE.Mesh(new THREE.PlaneGeometry(8, 60), new THREE.MeshBasicMaterial({ color: 0x2a2f3a }));
    checker.position.set(0, 29.9, 0);
    checker.rotation.x = Math.PI / 2;
    backdrop.add(back, checker);
    scene.add(ball, key, backdrop);
    const cam = new THREE.PerspectiveCamera(24, 1, 1, 400);
    cam.up.set(0, 0, 1);
    cam.position.set(0, -52, 14);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    return (this.swatchStage = { scene, ball, key, others: [], backdrop, cam });
  }

  /** The ball's material for a look. Kept, newest last, so a look seen before doesn't compile its shader again. */
  private swatchMaterial(look: Appearance) {
    let mat = this.swatchMats.get(look.key);
    if (mat) this.swatchMats.delete(look.key);
    else {
      const m = this.newPartMaterial(look);
      m.u.uNoiseScale.value = 0.3;
      mat = m.mat;
      if (this.swatchMats.size >= SWATCH_MATS_MAX) {
        const [oldest, m0] = this.swatchMats.entries().next().value!;
        this.swatchMats.delete(oldest);
        this.retire(m0);
      }
    }
    this.swatchMats.set(look.key, mat);
    return mat;
  }

  /**
   * A rendered ball of a material under the current lighting, as a data URL with a transparent background. The page
   * is not held for the graphics card: the ball's shader is built and the image read back in the card's own time.
   * Balls are drawn one at a time, since they share a stage, and a card handed a dozen at once holds up the view.
   */
  swatch(material: string, finish: string | undefined, color: string, size = 96): Promise<string> {
    const look = appearanceFor(material, finish, color);
    const key = `${look.key}|${this.preset.id}|${size}`;
    const hit = this.swatchCache.get(key);
    if (hit) return Promise.resolve(hit);
    let job = this.swatchJobs.get(key);
    if (!job) {
      const mine = this.swatchLine.then(() => this.drawSwatch(look, size));
      const over = () => {
        if (this.swatchJobs.get(key) === mine) this.swatchJobs.delete(key);
      };
      this.swatchLine = mine.then(over, over);
      this.swatchJobs.set(key, (job = mine));
    }
    return job;
  }

  /** The ball on its stage, lit as the view is now. */
  private poseSwatch(look: Appearance) {
    const st = this.stageSwatch();
    const { scene, ball } = st;
    scene.environment = this.scene.environment;
    scene.environmentIntensity = this.scene.environmentIntensity;
    scene.environmentRotation.copy(this.scene.environmentRotation);
    ball.material = this.swatchMaterial(look);
    // The stage has as many lights as the view, each casting a shadow as there, so the renderer draws the ball with
    // the shader a part of that material has in the view, which the card has built already more often than not.
    // Only the key lights the ball, as it always did, and nothing on the stage casts or takes a shadow.
    while (st.others.length > this.casters.length) {
      const l = st.others.pop()!;
      scene.remove(l);
      l.dispose();
    }
    while (st.others.length < this.casters.length) {
      const l = stageLight(0);
      st.others.push(l);
      scene.add(l);
    }
    st.key.color.copy(this.key.color);
    st.key.intensity = this.key.intensity;
    // same angle to the camera as the key light has to the default view
    st.key.position.copy(dirFrom(this.preset.key.az - 36, this.preset.key.el)).multiplyScalar(50);
    st.backdrop.visible = look.transmission > 0;
    return st;
  }

  private async drawSwatch(look: Appearance, size: number): Promise<string> {
    const gone = () => {
      if (this.disposed || this.contextLost) throw new Error("The 3D view is not there to draw a material in");
    };
    await this.whenLit();
    gone();
    const r = this.renderer;
    // one small pipeline reused for every swatch, and kept: its shaders compile once
    const pipe = (this.swatchPipe ??= new RenderPipeline(r));
    pipe.setSize(size, size, 1);
    await this.untilBuilt(
      during(SWATCH_WORK, () => {
        const { scene, cam } = this.poseSwatch(look);
        return pipe.compile(scene, cam);
      }),
    );
    gone();
    // the lighting may have changed while the shader was built: the ball is lit, and kept, as the view is now
    const key = `${look.key}|${this.preset.id}|${size}`;
    const hit = this.swatchCache.get(key);
    if (hit) return hit;
    const { scene, cam } = this.poseSwatch(look);
    const px = new Uint8Array(size * size * 4);
    await during(SWATCH_WORK, () => {
      Object.assign(pipe.look, this.pipe.look);
      pipe.look.ao = 0;
      pipe.look.bloom = 0;
      pipe.reset();
      const out = new THREE.WebGLRenderTarget(size, size, { type: THREE.UnsignedByteType, depthBuffer: false });
      // the ball stands on a stage of its own: none of the model's shade (the sky map) or its light from below is on it
      this.sky.off();
      try {
        for (let i = 0; i < 12; i++) pipe.renderSample(scene, cam);
        pipe.composite(out, { transparent: !look.transmission });
        r.setRenderTarget(out);
        return readPixelsLater(r, size, size, px);
      } finally {
        this.sky.bind();
        out.dispose();
        r.setRenderTarget(null);
        this.needComposite = true;
      }
    });
    if (look.transmission > 0) {
      // clear materials render over a backdrop to show refraction; cut that back to the ball
      const rad = (Math.tan(Math.asin(10 / cam.position.length())) / Math.tan(THREE.MathUtils.degToRad(cam.fov / 2))) * (size / 2);
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
          const i = (y * size + x) * 4 + 3;
          px[i] = Math.round(px[i] * Math.min(1, Math.max(0, rad - d + 0.5)));
        }
    }
    const url = toDataUrl(px, size, size, "image/png", 1);
    this.swatchCache.set(key, url);
    return url;
  }

  /** Resolves once the chosen light set is in place: a picture for a file, or a material's ball, is lit by it. */
  private async whenLit(): Promise<void> {
    while (this.lightingDue && !this.disposed && !this.contextLost && !this.filming) {
      if (this.lightingDue()) this.applyLighting(false);
      else await new Promise((r) => setTimeout(r, 30));
    }
  }

  /** Waits for the card to say shaders are built, but not for a view that has gone: a lost card never says so. */
  private untilBuilt(built: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearInterval(watch);
        resolve();
      };
      const watch = setInterval(() => (this.disposed || this.contextLost) && end(), 200);
      built.then(end, end);
    });
  }
}

/** A light for the material ball's stage: it counts as one that casts a shadow, with the smallest shadow there is. */
function stageLight(intensity: number): THREE.DirectionalLight {
  const l = new THREE.DirectionalLight(0xffffff, intensity);
  l.castShadow = true;
  l.shadow.mapSize.set(1, 1);
  return l;
}

function slerpDir(a: THREE.Vector3, b: THREE.Vector3, t: number): THREE.Vector3 {
  const dot = THREE.MathUtils.clamp(a.dot(b), -1, 1);
  const theta = Math.acos(dot);
  if (theta < 1e-4) return a.clone().lerp(b, t).normalize();
  if (Math.PI - theta < 1e-3) {
    // opposite directions: go over the top
    const mid = new THREE.Vector3(0, 0, 1);
    return t < 0.5 ? slerpDir(a, mid, t * 2) : slerpDir(mid, b, t * 2 - 1);
  }
  const s = Math.sin(theta);
  return a
    .clone()
    .multiplyScalar(Math.sin((1 - t) * theta) / s)
    .addScaledVector(b, Math.sin(t * theta) / s)
    .normalize();
}

/** Pixels read back from WebGL are bottom-up; flip them into a canvas and encode. */
function toDataUrl(px: Uint8Array, w: number, h: number, mime: string, quality: number): string {
  return pictureCanvas(px, w, h).toDataURL(mime, quality);
}

/**
 * As toDataUrl, encoded off the page's turn (a canvas's toBlob encodes in pieces, or on a thread of its own): encoded
 * at once, the picture a drag's edit takes for its version held the page up for tens of milliseconds after letting go.
 */
async function toDataUrlSoon(px: Uint8Array, w: number, h: number, mime: string, quality: number): Promise<string> {
  const canvas = pictureCanvas(px, w, h);
  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, mime, quality));
  if (!blob) return canvas.toDataURL(mime, quality);
  return await new Promise<string>((ok, no) => {
    const read = new FileReader();
    read.onload = () => ok(read.result as string);
    read.onerror = () => no(read.error);
    read.readAsDataURL(blob);
  });
}

/** A canvas with pixels read back from the card (rows bottom up) on it. */
function pictureCanvas(px: Uint8Array, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const row = w * 4;
  for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
  ctx.putImageData(img, 0, 0);
  return canvas;
}

function gridMaterial() {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uCell: { value: 10 },
      uFade: { value: 400 },
      uCenter: { value: new THREE.Vector3() },
      uMinor: { value: new THREE.Color("#2a3142") },
      uMajor: { value: new THREE.Color("#3d4a66") },
      uAlpha: { value: 0.9 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vWorld;
      uniform float uCell;
      uniform float uFade;
      uniform vec3 uCenter;
      uniform vec3 uMinor;
      uniform vec3 uMajor;
      uniform float uAlpha;
      // a line of the grid, about a pixel wide, faded out where its cells
      // shrink to a few pixels (far away or seen edge-on), where it would only
      // shimmer as moire
      float line(vec2 p, float cell) {
        vec2 q = p / cell;
        vec2 w = fwidth(q);
        vec2 g = abs(fract(q - 0.5) - 0.5) / w;
        float l = 1.0 - min(min(g.x, g.y), 1.0);
        return l * (1.0 - smoothstep(0.18, 0.45, max(w.x, w.y)));
      }
      void main() {
        vec2 p = vWorld.xy;
        float minor = line(p, uCell);
        float major = line(p, uCell * 10.0);
        float d = length(p - uCenter.xy);
        float fade = 1.0 - smoothstep(uFade * 0.25, uFade, d);
        vec3 col = mix(uMinor, uMajor, major);
        float a = max(minor * 0.5, major * 0.85);
        // the X and Y axes: softer than pure red and green, and gone well before the
        // horizon so they do not slice the backdrop in two
        float ax = 1.0 - min(abs(p.y) / fwidth(p.y) / 1.3, 1.0);
        float ay = 1.0 - min(abs(p.x) / fwidth(p.x) / 1.3, 1.0);
        float axFade = 1.0 - smoothstep(uFade * 0.12, uFade * 0.75, d);
        col = mix(col, vec3(0.86, 0.3, 0.33), ax);
        col = mix(col, vec3(0.32, 0.72, 0.45), ay);
        a = max(a, max(ax, ay) * 0.6 * axFade);
        gl_FragColor = vec4(col, a * fade * uAlpha);
      }`,
  });
}

/** Adds what it draws into the mask: colour and alpha as they are, so a pass can write one without the other. */
function addInto<M extends THREE.Material>(m: M): M {
  m.blending = THREE.CustomBlending;
  m.blendEquation = THREE.AddEquation;
  m.blendSrc = THREE.OneFactor;
  m.blendDst = THREE.OneFactor;
  m.blendSrcAlpha = THREE.OneFactor;
  m.blendDstAlpha = THREE.OneFactor;
  m.transparent = true;
  m.depthWrite = false;
  return m;
}

/** The selection mask drawn after a depth pass: its colour and alpha set for each pass (renderMask). */
const maskMaterial = () => addInto(new THREE.MeshBasicMaterial());

/**
 * The selection mask drawn without a depth pass: each fragment of a selected part is compared with the depth the
 * view's first sample kept (packed RGBA). Selected (uKind 0): red where it is in front, blue where something hides
 * it, as strong as uAmt; hovered (1): green where it is in front; hovered before (2): alpha where it is in front.
 */
function keptMask(u: Record<string, THREE.IUniform>) {
  const m = addInto(new THREE.MeshBasicMaterial({ depthTest: false }));
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
#include <packing>
uniform sampler2D tViewDepth;
uniform vec2 uRes;
uniform float uKind;
uniform float uAmt;`,
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        `float kept = unpackRGBAToDepth(texture2D(tViewDepth, gl_FragCoord.xy / uRes));
  // the kept depth may be another MSAA sample's of this pixel: allow the surface's slope across it, and a few steps
  float front = gl_FragCoord.z <= kept + fwidth(gl_FragCoord.z) + 2e-7 ? 1.0 : 0.0;
  if (uKind > 0.5 && front < 0.5) discard;
  vec4 diffuseColor = uKind > 1.5 ? vec4(0.0, 0.0, 0.0, 1.0) : uKind > 0.5 ? vec4(0.0, 1.0, 0.0, 0.0) : vec4(vec3(front, 0.0, 1.0 - front) * uAmt, 0.0);`,
      );
  };
  m.customProgramCacheKey = () => "kerf-kept-mask-2";
  return m;
}

/** A strength going from one value to another over a time, from when it was set (performance.now(), ms). */
class Fade {
  private from: number;
  private to: number;
  private t0 = 0;
  private ms = 0;

  constructor(v: number) {
    this.from = this.to = v;
  }

  /** Go from `from` to `to`, over `ms` for the whole way (less for part of it). */
  set(now: number, from: number, to: number, ms: number) {
    this.from = from;
    this.to = to;
    this.t0 = now;
    this.ms = ms * Math.abs(to - from);
  }

  at(now: number): number {
    if (this.ms <= 0) return this.to;
    const k = Math.min(1, Math.max(0, (now - this.t0) / this.ms));
    return this.from + (this.to - this.from) * k;
  }

  done(now: number): boolean {
    return this.ms <= 0 || now - this.t0 >= this.ms;
  }
}

/** Eased in and out (0 to 1). */
const smooth = (k: number) => k * k * (3 - 2 * k);

function sameLens(a: { radius: number; focus: number } | null, b: { radius: number; focus: number } | null): boolean {
  if (!a || !b) return a === b;
  return Math.abs(a.focus - b.focus) <= a.focus * 1e-3 && Math.abs(a.radius - b.radius) <= a.radius * 1e-2;
}
