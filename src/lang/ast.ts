// AST for the Kerf design language.

export interface Span {
  start: number;
  end: number;
}

export type Expr =
  | { k: "num"; v: number; unit?: string; span: Span }
  | { k: "str"; v: string; span: Span }
  | { k: "color"; v: string; span: Span }
  | { k: "bool"; v: boolean; span: Span }
  | { k: "ident"; name: string; span: Span }
  | { k: "vec"; items: Expr[]; span: Span }
  | { k: "list"; items: Expr[]; span: Span }
  | { k: "unary"; op: string; arg: Expr; span: Span }
  | { k: "binary"; op: string; left: Expr; right: Expr; span: Span }
  | { k: "ternary"; cond: Expr; a: Expr; b: Expr; span: Span }
  | { k: "member"; obj: Expr; name: string; span: Span }
  | { k: "index"; obj: Expr; index: Expr; span: Span }
  | { k: "call"; callee: Expr; args: Arg[]; span: Span };

export interface Arg {
  name?: string;
  value: Expr;
  span: Span;
}

/** Statements allowed inside part / component blocks. */
export type Item =
  | { k: "prop"; name: string; value: Expr; span: Span }
  | { k: "flag"; name: string; span: Span }
  /** `add <shape> as name` names the feature so its edges and faces can be picked later */
  | { k: "op"; op: "body" | "add" | "cut" | "intersect"; shape: Expr; name?: string; nameSpan?: Span; span: Span }
  /** detail that only builds in the full-quality pass */
  | { k: "cosmetic"; body: Item[]; span: Span }
  /** a modifier (shell(2), fillet(1, edges: ...)) or a use of the design's own feature, which `as name` can name */
  | { k: "modifier"; call: Expr & { k: "call" }; name?: string; nameSpan?: Span; span: Span }
  | { k: "for"; varName: string; iter: Expr; body: Item[]; span: Span }
  | { k: "if"; cond: Expr; then: Item[]; else?: Item[]; span: Span }
  | { k: "let"; name: string; value: Expr; span: Span };

/** A `name: value` pair inside a brief entry's braces, e.g. `{ load: 30N, dir: -Z }`. */
export interface BriefProp {
  name: string;
  value: Expr;
  span: Span;
}

/** Entries of the `brief { ... }` block: what the design is for and what it must survive. */
export type BriefItem =
  | { k: "field"; name: string; value: Expr; to?: Expr; assumed: boolean; span: Span; nameSpan: Span }
  | { k: "use"; id: string; text: string; props: BriefProp[]; assumed: boolean; span: Span; idSpan: Span }
  | { k: "given"; name: string; value: Expr; desc?: string; assumed: boolean; span: Span; nameSpan: Span; valueSpan: Span }
  | { k: "reference"; id: string; title: string; props: BriefProp[]; span: Span; idSpan: Span }
  | { k: "assume"; text: string; confirmed: boolean; span: Span };

/** A parameter of the design's own function or feature: `d` or `d: 8` (a default, worked out when it is used). */
export interface DefParam {
  name: string;
  default?: Expr;
  span: Span;
}

/** One entry of an options block: `holes.M3.clearance: 3.5` (core/options.ts lists the names). */
export interface OptionEntry {
  id: string;
  idSpan: Span;
  value: Expr;
  span: Span;
}

export type Stmt =
  | { k: "design"; name: string; span: Span }
  /** `options { holes.M3.clearance: 3.5  screws.head: "button" }`: the design's own hole sizes, tolerances and check limits */
  | { k: "options"; items: OptionEntry[]; span: Span; bodyStart: number }
  /** `fn name(a, b: 2) = expr` or `fn name(a) { let t = ...  expr }`: the design's own function, callable after it */
  | { k: "fn"; name: string; params: DefParam[]; doc?: string; lets: { name: string; value: Expr; span: Span }[]; body: Expr; span: Span; nameSpan: Span }
  /** `feature name(at, d: 8) { add ... cut ... fillet ... }`: the design's own feature, used in parts as name(...) [as label] */
  | { k: "feature"; name: string; params: DefParam[]; doc?: string; items: Item[]; span: Span; nameSpan: Span }
  | { k: "brief"; items: BriefItem[]; span: Span }
  | { k: "note"; text: string; span: Span }
  | {
      k: "param";
      name: string;
      value: Expr;
      min?: Expr;
      max?: Expr;
      desc?: string;
      locked: boolean;
      span: Span;
      nameSpan: Span;
      valueSpan: Span;
    }
  | { k: "let"; name: string; value: Expr; span: Span; nameSpan: Span }
  | {
      k: "component";
      name: string;
      call: Expr & { k: "call" };
      items: Item[];
      span: Span;
      nameSpan: Span;
    }
  | {
      k: "interface";
      name: string;
      fields: { name: string; value: Expr; span: Span }[];
      span: Span;
      nameSpan: Span;
    }
  | { k: "part"; name: string; items: Item[]; span: Span; nameSpan: Span }
  | { k: "drawing"; name: string; items: Item[]; span: Span; nameSpan: Span }
  /** `frame name { profile:, box:, path: ... }`: structural members along lines, trimmed where they meet */
  | { k: "frame"; name: string; items: Item[]; span: Span; nameSpan: Span }
  /** `mate [name =] against(face(lid, -Z), face(box, +Z))`: how two parts meet; the first moves to meet the second */
  | { k: "mate"; name?: string; call: Expr; span: Span; nameSpan?: Span }
  | {
      k: "require";
      label: string;
      level: "hard" | "soft";
      /** brief uses this requirement checks (`require "..." for hold_tube: ...`) */
      uses: { name: string; span: Span }[];
      expr: Expr;
      span: Span;
    }
  // machine statements: wiring, firmware and physical tests
  | { k: "wire"; path: Expr[]; items: Item[]; span: Span }
  | { k: "net"; name: string; pins: Expr[]; items: Item[]; span: Span; nameSpan: Span }
  | { k: "firmware"; name: string; items: Item[]; span: Span; nameSpan: Span }
  | { k: "test"; label: string; procedure: Expr; span: Span }
  | { k: "buy"; label: string; items: Item[]; span: Span }
  // a simulated test: a world, the machine in it, its firmware and what has to come true
  | { k: "scenario"; label: string; uses: { name: string; span: Span }[]; items: ScenarioItem[]; span: Span; labelSpan: Span }
  | {
      k: "decision";
      name: string;
      title: string;
      props: { name: string; value: Expr; span: Span }[];
      options: DecisionOptionNode[];
      span: Span;
      nameSpan: Span;
      /** offset just after the opening brace */
      bodyStart: number;
    }
  | {
      k: "sketch";
      name: string;
      items: SketchItem[];
      span: Span;
      nameSpan: Span;
      /** offset of the closing brace, where new items are inserted */
      bodyEnd: number;
    }
  | { k: "analysis"; label: string; items: Item[]; span: Span; labelSpan: Span }
  // a control room or live view for the machine: panels that read its signals, controls that send it commands
  | { k: "app"; label: string; items: Item[]; span: Span; labelSpan: Span }
  /** configurations: variants of the design in one file (S/M/L), each a row of parameter values; show: picks one */
  /** where each part's symbol sits on the schematic sheet: schematic { ctrl: (40, 60)  drv: (160, 60, 90) } */
  | { k: "schematic"; places: { name: string; value: Expr; span: Span }[]; span: Span; bodyStart: number }
  | {
      k: "configs";
      title: string;
      props: { name: string; value: Expr; span: Span }[];
      rows: ConfigRowNode[];
      span: Span;
      /** offset just after the opening brace */
      bodyStart: number;
    };

/** One configuration: `config "Large" { width: 80, wall: 3 } "for the big drill set"`. */
export interface ConfigRowNode {
  label: string;
  note?: string;
  sets: { param: string; value: Expr; span: Span }[];
  span: Span;
  /** offset just after the row's opening brace, where new values go */
  setsStart: number;
}

/** Geometry declared in a sketch: points, lines, circles, arcs, splines, ellipses and text. */
export type SketchEntityKind = "point" | "line" | "circle" | "arc" | "spline" | "ellipse" | "text";

/** Statements inside a sketch block. */
export type SketchItem =
  | { k: "prop"; name: string; value: Expr; span: Span }
  | { k: "let"; name: string; value: Expr; span: Span }
  | { k: "flag"; name: string; span: Span }
  | {
      k: "entity";
      kind: SketchEntityKind;
      name: string;
      construction: boolean;
      /**
       * point: [position]; line: [start, end]; circle: [center]; arc: [start, end, center]; spline: its points in
       * order; ellipse: [center]; text: [at, the text]
       */
      args: Expr[];
      /** circle size as written: r: or d: */
      size?: { which: "r" | "d"; value: Expr };
      /**
       * named options after the points: spline closed:, ellipse rx:, ry:, angle:, text size:, font:, align:, angle:
       */
      opts?: { name: string; value: Expr; span: Span; nameSpan: Span }[];
      span: Span;
      nameSpan: Span;
    }
  | {
      k: "constraint";
      name: string;
      refs: Expr[];
      value?: Expr;
      /** named options after the geometry, for mirror, pattern and offset: about: l5, count: 4 */
      opts?: { name: string; value: Expr; span: Span; nameSpan: Span }[];
      span: Span;
      nameSpan: Span;
    };

/** Entries of a `scenario "label" { ... }` block: what to simulate and what has to come true. */
export type ScenarioItem =
  | { k: "prop"; name: string; value: Expr; span: Span }
  | { k: "let"; name: string; value: Expr; span: Span }
  | { k: "expect"; label: string; level: "hard" | "soft"; expr: Expr; span: Span };

/** One alternative of a decision: a label, an optional consequence and the parameter values it means. */
export interface DecisionOptionNode {
  label: string;
  note?: string;
  sets: { param: string; value: Expr; span: Span }[];
  span: Span;
}

export interface Program {
  stmts: Stmt[];
}

/** Name of a top-level block, used for block-level edits and locking. */
export function stmtName(s: Stmt): string | undefined {
  switch (s.k) {
    case "param":
    case "let":
    case "component":
    case "interface":
    case "part":
    case "sketch":
    case "drawing":
    case "frame":
    case "fn":
    case "feature":
      return s.name;
    case "mate":
      return s.name;
    case "require":
    case "scenario":
    case "analysis":
    case "app":
      return s.label;
    case "net":
    case "firmware":
    case "decision":
      return s.name;
    default:
      return undefined;
  }
}
