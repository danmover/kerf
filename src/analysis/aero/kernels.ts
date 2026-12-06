// WGSL for the airflow solver on the GPU. The step kernel is the CPU
// reference (cpu.ts) line for line: pull streaming, Bouzidi bounce-back with
// moving walls, the log-law wall model, regularised BGK with a Smagorinsky
// eddy viscosity, the sponge, sub-grid drag and momentum-exchange forces.
//
// Populations are stored shifted (f − w) in one of two formats:
// - half: two cells' values of one direction packed into a u32 as 16-bit
//   floats (rounded to nearest even by hand, since pack2x16float's rounding
//   is not pinned down), so each thread updates a pair of cells along x;
// - full: one f32 per cell and direction.
// Directions 0..9 live in one buffer and 10..18 in another, so no single
// binding has to hold the whole lattice.

import { CX, CY, CZ, OPP, W, COVERED, FARFIELD, FLUID, KAPPA, MOMENTS, SGS_FLOOR, SGS_STRAIN, SLIP_GAIN, SLIP_RATE, SOLID, SUBGRID_CD, VAN_DRIEST, WW_A, WW_B, WW_YPLUS } from "./lattice";

/** most parts (bodies, wheels, the road) one case can hold */
export const MAX_PARTS = 255;
/** u32 words per boundary record: q (9), normal xy (1), normal z + distance (1), part + sub-grid fill (1) */
export const REC_WORDS = 12;
/** floats per record in the output: instantaneous force (3), spare (1), the REC_AVG sums (8), the wall model's slip (3), spare (1) */
export const REC_OUT = 16;
export const WORKGROUP = 128;

/** a record's last word: its part, whether another level reads its moments (levels.ts), laminar wall; sub-grid fill */
export const REC_PART = 0x3fff;
export const REC_MOMENTS = 0x4000;
export const REC_LAMINAR = 0x8000;
/** u32 words per block of a finer level on the GPU: its 27 neighbours' slots (or NONE) and its place, xyz */
export const BLOCK_WORDS = 32;

// mode bits in the uniform block
export const MODE_PX = 1;
export const MODE_PY = 2;
export const MODE_PZ = 4;
export const MODE_WALL = 8;
export const MODE_AVERAGE = 16;

/** A finer level's neighbour lookup through its blocks (binding blk). */
const SPARSE_WGSL = /* wgsl */ `
const NONE = 0xffffffffu;
// the cell dx, dy, dz (each −1, 0 or 1) from cell n, NONE where no block is stored
fn nbr(n: u32, dx: i32, dy: i32, dz: i32) -> u32 {
  let s = n >> 6u;
  let x = i32(n & 3u) + dx;
  let y = i32((n >> 2u) & 3u) + dy;
  let z = i32((n >> 4u) & 3u) + dz;
  let k = select(select(1, 2, x > 3), 0, x < 0) + 3 * select(select(1, 2, y > 3), 0, y < 0) + 9 * select(select(1, 2, z > 3), 0, z < 0);
  let t = blk[s * ${BLOCK_WORDS}u + u32(k)];
  if (t == NONE) { return NONE; }
  return t * 64u + u32(x & 3) + 4u * u32(y & 3) + 16u * u32(z & 3);
}
`;

const arr = (t: string, v: readonly number[]) => `array<${t}, ${v.length}>(${v.map((x) => (t === "f32" ? x.toPrecision(9) : String(x))).join(", ")})`;

export const PARAMS_WGSL = /* wgsl */ `
struct Params {
  nx: u32, ny: u32, nz: u32, NP: u32,
  mode: u32, nParts: u32, nRec: u32, coarse: u32,
  tau0: f32, cs18: f32, spongeX: f32, spongeTau: f32,
  u: vec4<f32>,
  cdims: vec4<u32>,
  motion: array<vec4<f32>, ${3 * MAX_PARTS + 3}>,
  partStart: array<vec4<u32>, ${Math.ceil((MAX_PARTS + 2) / 4)}>,
}
`;

/** Byte size of the uniform block (Params above). */
export const PARAMS_BYTES = 16 * 5 + 16 * (3 * MAX_PARTS + 3) + 16 * Math.ceil((MAX_PARTS + 2) / 4);

const COMMON = (half: boolean) => /* wgsl */ `
${PARAMS_WGSL}
const CX = ${arr("i32", CX)};
const CY = ${arr("i32", CY)};
const CZ = ${arr("i32", CZ)};
const WQ = ${arr("f32", W)};
const OPP = ${arr("u32", OPP)};
const SOLID = ${SOLID}u;
const FARFIELD = ${FARFIELD}u;

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> fA0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(2) var<storage, read> fA1: array<${half ? "u32" : "f32"}>;

fn ld(i: u32, s: u32) -> f32 {
${
  half
    ? `  let p = s >> 1u;
  var w: u32;
  if (i < 10u) { w = fA0[i * P.NP + p]; } else { w = fA1[(i - 10u) * P.NP + p]; }
  let v = unpack2x16float(w);
  return select(v.x, v.y, (s & 1u) == 1u);`
    : `  if (i < 10u) { return fA0[i * P.NP + s]; }
  return fA1[(i - 10u) * P.NP + s];`
}
}

fn ci(i: u32) -> vec3<f32> { return vec3<f32>(f32(CX[i]), f32(CY[i]), f32(CZ[i])); }
`;

const F2H = /* wgsl */ `
// f32 to IEEE half, rounded to nearest even, without branches. Below the smallest normal half the float add
// x + 0.5 rounds the bits into place (WGSL's f32 add is correctly rounded); above it the exponent is rebiased and
// rounded in the integer bits. Too big gives infinity, NaN stays NaN.
fn f2h(x: f32) -> u32 {
  let b = bitcast<u32>(x);
  let a = b & 0x7fffffffu;
  let sub = bitcast<u32>(bitcast<f32>(a) + 0.5) - 0x3f000000u;
  let nrm = (a + 0xc8000fffu + ((a >> 13u) & 1u)) >> 13u;
  var h = select(nrm, sub, a < 0x38800000u);
  h = select(h, select(0x7c00u, 0x7e00u, a > 0x7f800000u), a >= 0x47800000u);
  return ((b >> 16u) & 0x8000u) | h;
}
`;

/**
 * The step kernel: lattice A (bindings 1, 2) into lattice B (3, 4). sparse: a finer level's cells (levels.ts), stored
 * in blocks of 4×4×4 with each block's 27 neighbours and place in binding 8 (BLOCK_WORDS each) instead of the far
 * field; only its fluid cells are stepped. Records flagged for it (REC_MOMENTS) write their moments after the
 * record outputs, in the half V.mslot says (another level reads them). list: only the storage units (pairs, or cells
 * in full precision) listed after the records in binding 6 (their count first, then the units: wallUnits), the ones
 * bulkKernel leaves (a binding of their own would pass the eight storage buffers every adapter allows).
 */
export function stepKernel(half: boolean, sparse = false, list = false): string {
  return /* wgsl */ `
${COMMON(half)}
${F2H}
struct Step { mslot: u32, p0: u32, p1: u32, p2: u32 }
@group(0) @binding(3) var<storage, read_write> fB0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(4) var<storage, read_write> fB1: array<${half ? "u32" : "f32"}>;
@group(0) @binding(5) var<storage, read> flags: array<u32>;
@group(0) @binding(6) var<storage, read> recs: array<u32>;
@group(0) @binding(7) var<storage, read_write> recOut: array<f32>;
${sparse ? "@group(0) @binding(8) var<storage, read> blk: array<u32>;" : "@group(0) @binding(8) var<storage, read> farTab: array<vec4<f32>>;"}
@group(0) @binding(9) var<uniform> V: Step;
${sparse ? SPARSE_WGSL : ""}

fn src(x: i32, y: i32, z: i32) -> u32 {
  let nx = i32(P.nx);
  let ny = i32(P.ny);
  let nz = i32(P.nz);
  var X = x;
  var Y = y;
  var Z = z;
  if ((P.mode & ${MODE_PX}u) != 0u) { X = (X + nx) % nx; } else { X = clamp(X, 0, nx - 1); }
  if ((P.mode & ${MODE_PY}u) != 0u) { Y = (Y + ny) % ny; } else { Y = clamp(Y, 0, ny - 1); }
  if ((P.mode & ${MODE_PZ}u) != 0u) { Z = (Z + nz) % nz; } else { Z = clamp(Z, 0, nz - 1); }
  return u32(X + nx * (Y + ny * Z));
}

fn motionAt(part: u32, p: vec3<f32>) -> vec3<f32> {
  let c = P.motion[3u * part].xyz;
  let w = P.motion[3u * part + 1u].xyz;
  let v = P.motion[3u * part + 2u].xyz;
  return v + cross(w, p - c);
}

fn recQ(rb: u32, i: u32) -> f32 {
  let v = unpack2x16float(recs[rb + (i - 1u) / 2u]);
  return select(v.x, v.y, ((i - 1u) & 1u) == 1u);
}

fn bounce(n: u32, i: u32, q: f32, x: i32, y: i32, z: i32, uw: vec3<f32>) -> f32 {
  let io = OPP[i];
  let a = ld(io, n);
  let du = 6.0 * WQ[i] * dot(ci(i), uw);
  if (q < 0.5) {
${
  sparse
    ? `    let s = nbr(n, CX[i], CY[i], CZ[i]);
    if (s == NONE || (flags[s] & 15u) == SOLID) { return a + du; }`
    : `    let s = src(x + CX[i], y + CY[i], z + CZ[i]);
    if ((flags[s] & 15u) == SOLID) { return a + du; }`
}
    return 2.0 * q * a + (1.0 - 2.0 * q) * ld(io, s) + du;
  }
  return (a + (2.0 * q - 1.0) * ld(i, n) + du) / (2.0 * q);
}

fn equilibrium(drho: f32, rho: f32, u: vec3<f32>, fe: ptr<function, array<f32, 19>>) {
  let base = drho - rho * 1.5 * dot(u, u);
  (*fe)[0] = WQ[0] * base;
  for (var i = 1u; i < 19u; i++) {
    let cu = dot(ci(i), u);
    (*fe)[i] = WQ[i] * (base + rho * (3.0 * cu + 4.5 * cu * cu));
  }
}

// equilibrium into fe, regularised non-equilibrium into fn, its stress into pi, and the relaxation time with the
// eddy viscosity
fn relaxation(f: ptr<function, array<f32, 19>>, fe: ptr<function, array<f32, 19>>, fq: ptr<function, array<f32, 19>>, pi: ptr<function, array<f32, 6>>,
              drho: f32, rho: f32, u: vec3<f32>, t0: f32, sensed: bool) -> f32 {
  let base = drho - rho * 1.5 * dot(u, u);
  let r45 = 4.5 * rho;
  let r3 = 3.0 * rho;
  (*fe)[0] = base / 3.0;
  var s: array<f32, 9>;
  var a = array<f32, 9>(u.x, u.y, u.z, u.x + u.y, u.x + u.z, u.y + u.z, u.x - u.y, u.x - u.z, u.y - u.z);
  for (var k = 0u; k < 9u; k++) {
    let i = 2u * k + 1u;
    let w = WQ[i];
    let sym = w * (base + r45 * a[k] * a[k]);
    let asym = w * r3 * a[k];
    (*fe)[i] = sym + asym;
    (*fe)[i + 1u] = sym - asym;
    s[k] = (*f)[i] - (*fe)[i] + (*f)[i + 1u] - (*fe)[i + 1u];
  }
  let pxx = s[0] + s[3] + s[4] + s[6] + s[7];
  let pyy = s[1] + s[3] + s[5] + s[6] + s[8];
  let pzz = s[2] + s[4] + s[5] + s[7] + s[8];
  let pxy = s[3] - s[6];
  let pxz = s[4] - s[7];
  let pyz = s[5] - s[8];
  *pi = array<f32, 6>(pxx, pyy, pzz, pxy, pxz, pyz);
  let tr = (pxx + pyy + pzz) / 3.0;
  let a1 = 4.5 / 18.0;
  let a2 = 4.5 / 36.0;
  (*fq)[0] = -1.5 * tr;
  (*fq)[1] = a1 * (pxx - tr); (*fq)[2] = (*fq)[1];
  (*fq)[3] = a1 * (pyy - tr); (*fq)[4] = (*fq)[3];
  (*fq)[5] = a1 * (pzz - tr); (*fq)[6] = (*fq)[5];
  (*fq)[7] = a2 * (pxx + pyy + 2.0 * pxy - tr); (*fq)[8] = (*fq)[7];
  (*fq)[9] = a2 * (pxx + pzz + 2.0 * pxz - tr); (*fq)[10] = (*fq)[9];
  (*fq)[11] = a2 * (pyy + pzz + 2.0 * pyz - tr); (*fq)[12] = (*fq)[11];
  (*fq)[13] = a2 * (pxx + pyy - 2.0 * pxy - tr); (*fq)[14] = (*fq)[13];
  (*fq)[15] = a2 * (pxx + pzz - 2.0 * pxz - tr); (*fq)[16] = (*fq)[15];
  (*fq)[17] = a2 * (pyy + pzz - 2.0 * pyz - tr); (*fq)[18] = (*fq)[17];
  let PP = sqrt(2.0 * (pxx * pxx + pyy * pyy + pzz * pzz + 2.0 * (pxy * pxy + pxz * pxz + pyz * pyz)));
  // away from walls: how three-dimensional the strain is, none in a laminar shear
  let dx = pxx - tr;
  let dy = pyy - tr;
  let dz = pzz - tr;
  let q = 0.5 * (dx * dx + dy * dy + dz * dz + 2.0 * (pxy * pxy + pxz * pxz + pyz * pyz));
  var sgs = P.cs18;
  if (sensed && q > 1e-30) {
    let det = dx * (dy * dz - pyz * pyz) - pxy * (pxy * dz - pyz * pxz) + pxz * (pxy * pyz - dy * pxz);
    sgs *= clamp(det / (q * sqrt(q)) / ${SGS_STRAIN}, ${SGS_FLOOR}, 1.0);
  }
  return 0.5 * (t0 + sqrt(t0 * t0 + sgs * PP / rho));
}

fn frictionVelocity(ut: f32, d: f32, nu: f32) -> f32 {
  let lin = sqrt(nu * ut / d);
  if (d * lin / nu <= ${WW_YPLUS}) { return lin; }
  return pow(ut / (${WW_A} * pow(d / nu, ${WW_B.toPrecision(9)})), ${(1 / (1 + WW_B)).toPrecision(9)});
}

fn moments(f: ptr<function, array<f32, 19>>) -> vec4<f32> {
  var d = 0.0;
  var j = vec3<f32>(0.0);
  for (var i = 0u; i < 19u; i++) {
    d += (*f)[i];
    j += ci(i) * (*f)[i];
  }
  return vec4<f32>(j / (1.0 + d), d);
}

${
  sparse
    ? ""
    : `fn farfield(fl: u32) -> array<f32, 19> {
  var fe: array<f32, 19>;
  let e = fl >> 8u;
  if (e > 0u) {
    let v = farTab[e - 1u];
    equilibrium(v.w, 1.0 + v.w, v.xyz, &fe);
  } else {
    equilibrium(0.0, 1.0, P.u.xyz, &fe);
  }
  return fe;
}`
}

fn cell(n: u32) -> array<f32, 19> {
  var out: array<f32, 19>;
  let fl = flags[n];
  let ty = fl & 15u;
${
  sparse
    ? `  // ghosts are set from the level above, covered cells read by nothing: only fluid cells step
  if (ty != ${FLUID}u) { return out; }
  let sl = n >> 6u;
  let x = i32(4u * blk[sl * ${BLOCK_WORDS}u + 27u] + (n & 3u));
  let y = i32(4u * blk[sl * ${BLOCK_WORDS}u + 28u] + ((n >> 2u) & 3u));
  let z = i32(4u * blk[sl * ${BLOCK_WORDS}u + 29u] + ((n >> 4u) & 3u));`
    : `  if (ty == SOLID || ty == ${COVERED}u) { return out; }
  if (ty == FARFIELD) { return farfield(fl); }
  let nx = P.nx;
  let ny = P.ny;
  let x = i32(n % nx);
  let y = i32((n / nx) % ny);
  let z = i32(n / (nx * ny));
  let inside = x > 0 && x < i32(nx) - 1 && y > 0 && y < i32(ny) - 1 && z > 0 && z < i32(P.nz) - 1;`
}
  let r = i32(fl >> 8u) - 1;
  var f: array<f32, 19>;
  var wallMask = 0u;
  var wsolid: array<u32, 19>;
  for (var i = 0u; i < 19u; i++) {
    var s: u32;
${
  sparse
    ? `    s = nbr(n, -CX[i], -CY[i], -CZ[i]);
    if (s == NONE) {
      // past the stored blocks (a level on its own): the free stream
      let cu = dot(ci(i), P.u.xyz);
      f[i] = WQ[i] * (3.0 * cu + 4.5 * cu * cu - 1.5 * dot(P.u.xyz, P.u.xyz));
      continue;
    }`
    : `    if (inside) { s = u32(i32(n) - (CX[i] + i32(nx) * (CY[i] + i32(ny) * CZ[i]))); }
    else { s = src(x - CX[i], y - CY[i], z - CZ[i]); }`
}
    if (r >= 0) {
      let sf = flags[s];
      if ((sf & 15u) == SOLID) {
        wallMask |= 1u << i;
        wsolid[i] = sf >> 8u;
        continue;
      }
    }
    f[i] = ld(i, s);
  }
  let rb = u32(max(r, 0)) * ${REC_WORDS}u;
  var wq: array<f32, 19>;
  var uw: array<vec3<f32>, 19>;
  let pos = vec3<f32>(f32(x), f32(y), f32(z));
  if (wallMask != 0u) {
    for (var i = 1u; i < 19u; i++) {
      if ((wallMask & (1u << i)) == 0u) { continue; }
      var q = recQ(rb, i);
      if (!(q > 0.0)) { q = 0.5; }
      wq[i] = q;
      let u = motionAt(wsolid[i], pos - q * ci(i));
      uw[i] = u;
      f[i] = bounce(n, i, q, x, y, z, u);
    }
  }
  var m = moments(&f);
  var drho = m.w;
  var rho = 1.0 + drho;
  var u = m.xyz;
  var t0 = P.tau0;
${
  sparse
    ? ""
    : `  if ((P.mode & ${MODE_PX}u) == 0u && f32(x) > P.spongeX) {
    let sp = (f32(x) - P.spongeX) / max(1.0, f32(nx) - 1.0 - P.spongeX);
    t0 = P.tau0 + (P.spongeTau - P.tau0) * sp * sp;
  }`
}
  var fe: array<f32, 19>;
  var fq: array<f32, 19>;
  var pi: array<f32, 6>;
  var part = 0u;
  var phi = 0.0;
  var laminar = false;
  var mom = false;
  if (r >= 0) {
    let pw = recs[rb + 11u];
    part = pw & ${REC_PART}u;
    mom = (pw & ${REC_MOMENTS}u) != 0u;
    laminar = (pw & ${REC_LAMINAR}u) != 0u;
    phi = unpack2x16float(pw).y;
  }
  // the strain sensor keeps the eddy viscosity out of a laminar boundary layer's wall cells too (a plain shear)
  var tau = relaxation(&f, &fe, &fq, &pi, drho, rho, u, t0, wallMask == 0u || laminar);
  // wall model: slip the wall so it passes on the log-law shear stress (not where the boundary layer is laminar)
  if (wallMask != 0u && (P.mode & ${MODE_WALL}u) != 0u && !laminar) {
    let nxy = unpack2x16float(recs[rb + 9u]);
    let nzd = unpack2x16float(recs[rb + 10u]);
    let d = nzd.y;
    if (d > 0.0) {
      let nw = vec3<f32>(nxy.x, nxy.y, nzd.x);
      let b = motionAt(part, pos - d * nw);
      let v = u - b;
      let t = v - dot(v, nw) * nw;
      let ut = length(t);
      if (ut > 1e-9) {
        let nu0 = (P.tau0 - 0.5) / 3.0;
        let utau = frictionVelocity(ut, d, nu0);
        let dv = 1.0 - exp(-d * utau / nu0 / ${VAN_DRIEST.toFixed(1)});
        let tw = 0.5 + 3.0 * (nu0 + ${KAPPA} * utau * d * dv * dv);
        t0 = max(t0, tw);
        let nue = (max(tau, t0) - 0.5) / 3.0;
        let slip = max(0.0, ut - utau * utau * d / nue) / ut;
        // the slip follows its target over a few steps (see cpu.ts)
        let so = u32(r) * ${REC_OUT}u + 12u;
        var sv = vec3<f32>(recOut[so], recOut[so + 1u], recOut[so + 2u]);
        sv += ${SLIP_RATE} * (t * slip - sv);
        recOut[so] = sv.x;
        recOut[so + 1u] = sv.y;
        recOut[so + 2u] = sv.z;
        // scaled back to a flat wall's push where many wall links would let it outrun the flow (see SLIP_GAIN)
        let s2 = dot(sv, sv);
        var gain = 0.0;
        for (var i = 1u; i < 19u; i++) {
          if ((wallMask & (1u << i)) == 0u) { continue; }
          let cs = dot(ci(i), sv);
          gain += 6.0 * WQ[i] * cs * cs / select(2.0 * wq[i], 1.0, wq[i] < 0.5);
        }
        let back = select(1.0, ${SLIP_GAIN} * s2 / gain, s2 > 0.0 && gain > ${SLIP_GAIN} * s2);
        for (var i = 1u; i < 19u; i++) {
          if ((wallMask & (1u << i)) == 0u) { continue; }
          let k = select(1.0 / (2.0 * wq[i]), 1.0, wq[i] < 0.5) * back;
          f[i] += 6.0 * WQ[i] * dot(ci(i), sv) * k;
        }
        m = moments(&f);
        drho = m.w;
        rho = 1.0 + drho;
        u = m.xyz;
        tau = relaxation(&f, &fe, &fq, &pi, drho, rho, u, t0, false);
      }
    }
  }
  // moments another level reads: density change, velocity and strain rate S = −3Π/(2ρτ)
  if (mom) {
    let mo = P.nRec * ${REC_OUT}u + (V.mslot * P.nRec + u32(r)) * ${MOMENTS}u;
    let ks = -1.5 / (rho * tau);
    recOut[mo] = drho;
    recOut[mo + 1u] = u.x;
    recOut[mo + 2u] = u.y;
    recOut[mo + 3u] = u.z;
    for (var j = 0u; j < 6u; j++) { recOut[mo + 4u + j] = ks * pi[j]; }
  }
  // force on the body: momentum exchange over the wall links
  var F = vec3<f32>(0.0);
  if (wallMask != 0u) {
    for (var i = 1u; i < 19u; i++) {
      if ((wallMask & (1u << i)) == 0u) { continue; }
      let a = ld(OPP[i], n);
      F -= ci(i) * (a + f[i]) + uw[i] * (a - f[i]);
    }
  }
  let keep = 1.0 - 1.0 / tau;
  // geometry thinner than a cell: quadratic drag, solved implicitly
  var g = u;
  if (r >= 0 && wallMask == 0u && phi > 0.0) {
    let b = motionAt(part, pos);
    let K = ${SUBGRID_CD.toPrecision(6)} * sqrt(phi / 3.14159265);
    let v = u - b;
    g = b + v / (1.0 + K * length(v));
    F += rho * (u - g);
    equilibrium(drho, rho, g, &fe);
  }
  for (var i = 0u; i < 19u; i++) { out[i] = fe[i] + keep * fq[i]; }
  if (r >= 0) {
    let o = u32(r) * ${REC_OUT}u;
    recOut[o] = F.x;
    recOut[o + 1u] = F.y;
    recOut[o + 2u] = F.z;
    if ((P.mode & ${MODE_AVERAGE}u) != 0u) {
      recOut[o + 4u] += F.x;
      recOut[o + 5u] += F.y;
      recOut[o + 6u] += F.z;
      recOut[o + 7u] += drho;
      recOut[o + 8u] += u.x;
      recOut[o + 9u] += u.y;
      recOut[o + 10u] += u.z;
    }
  }
  return out;
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
${
  list
    ? `  let g = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  let wl = P.nRec * ${REC_WORDS}u;
  if (g >= recs[wl]) { return; }
  let t = recs[wl + 1u + g];`
    : `  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= P.NP) { return; }`
}
${
  half
    ? `  let a = cell(2u * t);
  let b = cell(2u * t + 1u);
  for (var i = 0u; i < 19u; i++) {
    let w = f2h(a[i]) | (f2h(b[i]) << 16u);
    if (i < 10u) { fB0[i * P.NP + t] = w; } else { fB1[(i - 10u) * P.NP + t] = w; }
  }`
    : `  let a = cell(t);
  for (var i = 0u; i < 19u; i++) {
    if (i < 10u) { fB0[i * P.NP + t] = a[i]; } else { fB1[(i - 10u) * P.NP + t] = a[i]; }
  }`
}
}
`;
}

// ---- the lean step of plain cells: WGSL written out direction by direction, so every index is fixed ----

const range19 = Array.from({ length: 19 }, (_, i) => i);
const wq = (i: number) => W[i].toPrecision(9);
/** c_i · (x, y, z) written out ("0.0" for the rest direction) */
function dotc(i: number, x: string, y: string, z: string): string {
  let s = "";
  for (const [c, v] of [[CX[i], x], [CY[i], y], [CZ[i], z]] as const) if (c) s += s ? ` ${c > 0 ? "+" : "-"} ${v}` : `${c > 0 ? "" : "-"}${v}`;
  return s || "0.0";
}
/** Σ c_i f_i over the directions for one axis' c (f named p + "f" + i) */
const jsum = (c: readonly number[], p: string) => range19.filter((i) => c[i]).map((i, k) => `${k ? (c[i] > 0 ? " + " : " - ") : c[i] > 0 ? "" : "-"}${p}f${i}`).join("");
/** the velocity sums a of the direction pairs (1, 2), (3, 4) … (17, 18) */
const PAIR_U = ["ux", "uy", "uz", "ux + p_uy", "ux + p_uz", "uy + p_uz", "ux - p_uy", "ux - p_uz", "uy - p_uz"];

/**
 * One plain fluid cell's collision, as stepKernel's relaxation() with the strain sensor on: from populations p + "f" + i
 * and relaxation time p + "t0" into the variables dst + i (declared before).
 */
function leanCollide(p: string, dst: string): string {
  const L: string[] = [];
  L.push(`let ${p}d = ${range19.map((i) => `${p}f${i}`).join(" + ")};`);
  L.push(`let ${p}rho = 1.0 + ${p}d;`);
  L.push(`let ${p}ux = (${jsum(CX, p)}) / ${p}rho;`);
  L.push(`let ${p}uy = (${jsum(CY, p)}) / ${p}rho;`);
  L.push(`let ${p}uz = (${jsum(CZ, p)}) / ${p}rho;`);
  L.push(`let ${p}base = ${p}d - ${p}rho * 1.5 * (${p}ux * ${p}ux + ${p}uy * ${p}uy + ${p}uz * ${p}uz);`);
  L.push(`let ${p}r45 = 4.5 * ${p}rho;`);
  L.push(`let ${p}r3 = 3.0 * ${p}rho;`);
  for (let k = 0; k < 9; k++) {
    const i = 2 * k + 1;
    L.push(`let ${p}a${k} = ${p}${PAIR_U[k].replace(/p_/g, p)};`);
    L.push(`let ${p}y${k} = ${wq(i)} * (${p}base + ${p}r45 * ${p}a${k} * ${p}a${k});`);
    L.push(`let ${p}z${k} = ${wq(i)} * ${p}r3 * ${p}a${k};`);
    L.push(`let ${p}s${k} = ${p}f${i} - (${p}y${k} + ${p}z${k}) + ${p}f${i + 1} - (${p}y${k} - ${p}z${k});`);
  }
  const s = (k: number) => `${p}s${k}`;
  L.push(`let ${p}pxx = ${s(0)} + ${s(3)} + ${s(4)} + ${s(6)} + ${s(7)};`);
  L.push(`let ${p}pyy = ${s(1)} + ${s(3)} + ${s(5)} + ${s(6)} + ${s(8)};`);
  L.push(`let ${p}pzz = ${s(2)} + ${s(4)} + ${s(5)} + ${s(7)} + ${s(8)};`);
  L.push(`let ${p}pxy = ${s(3)} - ${s(6)};`);
  L.push(`let ${p}pxz = ${s(4)} - ${s(7)};`);
  L.push(`let ${p}pyz = ${s(5)} - ${s(8)};`);
  L.push(`let ${p}tr = (${p}pxx + ${p}pyy + ${p}pzz) / 3.0;`);
  // the regularised non-equilibrium part of each direction pair
  const q = [`-1.5 * ${p}tr`, `0.25 * (${p}pxx - ${p}tr)`, `0.25 * (${p}pyy - ${p}tr)`, `0.25 * (${p}pzz - ${p}tr)`];
  for (const [a, b, o, sg] of [["xx", "yy", "xy", "+"], ["xx", "zz", "xz", "+"], ["yy", "zz", "yz", "+"], ["xx", "yy", "xy", "-"], ["xx", "zz", "xz", "-"], ["yy", "zz", "yz", "-"]])
    q.push(`0.125 * (${p}p${a} + ${p}p${b} ${sg} 2.0 * ${p}p${o} - ${p}tr)`);
  for (let k = 0; k < 10; k++) L.push(`let ${p}q${k} = ${q[k]};`);
  const off = `${p}pxy * ${p}pxy + ${p}pxz * ${p}pxz + ${p}pyz * ${p}pyz`;
  L.push(`let ${p}PP = sqrt(2.0 * (${p}pxx * ${p}pxx + ${p}pyy * ${p}pyy + ${p}pzz * ${p}pzz + 2.0 * (${off})));`);
  L.push(`let ${p}ex = ${p}pxx - ${p}tr;`);
  L.push(`let ${p}ey = ${p}pyy - ${p}tr;`);
  L.push(`let ${p}ez = ${p}pzz - ${p}tr;`);
  L.push(`let ${p}qq = 0.5 * (${p}ex * ${p}ex + ${p}ey * ${p}ey + ${p}ez * ${p}ez + 2.0 * (${off}));`);
  L.push(`var ${p}sgs = P.cs18;`);
  L.push(`if (${p}qq > 1e-30) {`);
  L.push(`  let ${p}det = ${p}ex * (${p}ey * ${p}ez - ${p}pyz * ${p}pyz) - ${p}pxy * (${p}pxy * ${p}ez - ${p}pyz * ${p}pxz) + ${p}pxz * (${p}pxy * ${p}pyz - ${p}ey * ${p}pxz);`);
  L.push(`  ${p}sgs *= clamp(${p}det / (${p}qq * sqrt(${p}qq)) / ${SGS_STRAIN}, ${SGS_FLOOR}, 1.0);`);
  L.push(`}`);
  L.push(`let ${p}tau = 0.5 * (${p}t0 + sqrt(${p}t0 * ${p}t0 + ${p}sgs * ${p}PP / ${p}rho));`);
  L.push(`let ${p}keep = 1.0 - 1.0 / ${p}tau;`);
  L.push(`${dst}0 = ${p}base / 3.0 + ${p}keep * ${p}q0;`);
  for (let k = 0; k < 9; k++) {
    L.push(`${dst}${2 * k + 1} = (${p}y${k} + ${p}z${k}) + ${p}keep * ${p}q${k + 1};`);
    L.push(`${dst}${2 * k + 2} = (${p}y${k} - ${p}z${k}) + ${p}keep * ${p}q${k + 1};`);
  }
  return L.map((l) => "      " + l).join("\n");
}

/** The far field's equilibrium (its own flow from farTab, or the free stream) into the variables dst + i. */
function leanFar(fl: string, dst: string): string {
  const L = [`let e = ${fl} >> 8u;`, "var v = vec4<f32>(P.u.xyz, 0.0);", "if (e > 0u) { v = farTab[e - 1u]; }", "let rho = 1.0 + v.w;", "let base = v.w - rho * 1.5 * dot(v.xyz, v.xyz);"];
  L.push(`${dst}0 = ${wq(0)} * base;`);
  for (let i = 1; i < 19; i++) {
    L.push(`let c${i} = ${dotc(i, "v.x", "v.y", "v.z")};`);
    L.push(`${dst}${i} = ${wq(i)} * (base + rho * (3.0 * c${i} + 4.5 * c${i} * c${i}));`);
  }
  return L.map((l) => "      " + l).join("\n");
}

/**
 * The step of the cells with nothing special about them, lean: every index is fixed, so the populations stay in
 * registers, and none of the wall code's arrays hold the GPU back. It steps fluid cells without a record (no wall,
 * thin geometry or moments another level reads) away from the box's edges, the far field, and solid or covered cells
 * (to zero); a storage unit (pair of cells along x, or a cell in full precision) with any other cell is left for
 * stepKernel's list (wallUnits gives it), so the two write different units. The arithmetic is stepKernel's.
 */
export function bulkKernel(half: boolean, sparse = false): string {
  const T = half ? "u32" : "f32";
  const plane = (i: number, k: string) => (i < 10 ? `fA0[${i}u * P.NP + ${k}]` : `fA1[${i - 10}u * P.NP + ${k}]`);
  const store = (i: number, v: string) => (i < 10 ? `fB0[${i}u * P.NP + t] = ${v};` : `fB1[${i - 10}u * P.NP + t] = ${v};`);
  // the free stream's population i where a finer level standing on its own has no cell
  const cu = (i: number) => `(${dotc(i, "P.u.x", "P.u.y", "P.u.z")})`;
  const free = (i: number) => `${wq(i)} * (3.0 * ${cu(i)} + 4.5 * ${cu(i)} * ${cu(i)} - 1.5 * dot(P.u.xyz, P.u.xyz))`;
  const cells = half ? ["a", "b"] : ["a"];
  const decl = cells.map((c) => `  var ${c}o0 = 0.0;${range19.slice(1).map((i) => ` var ${c}o${i} = 0.0;`).join("")}`).join("\n");
  const pulls: string[] = [];
  if (!sparse && half) {
    // pair t holds cells 2t and 2t + 1 (x even and odd): a direction across x reads two pairs, else one
    for (let i = 0; i < 19; i++) {
      const yz = `${CY[i] > 0 ? " - py" : CY[i] < 0 ? " + py" : ""}${CZ[i] > 0 ? " - pz" : CZ[i] < 0 ? " + pz" : ""}`;
      const at = (dx: number) => `u32(ti${yz}${dx > 0 ? " + 1" : dx < 0 ? " - 1" : ""})`;
      if (CX[i] === 0) pulls.push(`let w${i} = unpack2x16float(${plane(i, at(0))});`, `let af${i} = w${i}.x;`, `let bf${i} = w${i}.y;`);
      else if (CX[i] > 0) pulls.push(`let af${i} = unpack2x16float(${plane(i, at(-1))}).y;`, `let bf${i} = unpack2x16float(${plane(i, at(0))}).x;`);
      else pulls.push(`let af${i} = unpack2x16float(${plane(i, at(0))}).y;`, `let bf${i} = unpack2x16float(${plane(i, at(1))}).x;`);
    }
  } else if (!sparse) {
    for (let i = 0; i < 19; i++) {
      const o = `${CX[i] > 0 ? " - 1" : CX[i] < 0 ? " + 1" : ""}${CY[i] > 0 ? " - sy" : CY[i] < 0 ? " + sy" : ""}${CZ[i] > 0 ? " - sz" : CZ[i] < 0 ? " + sz" : ""}`;
      pulls.push(`let af${i} = ${plane(i, `u32(ni${o})`)};`);
    }
  } else if (half) {
    // a direction along y and z alone reads both cells from one pair; across x, each its own
    const ldh = (i: number, c: string) => `{ let w = unpack2x16float(${plane(i, "(s >> 1u)")}); ${c} = select(w.x, w.y, (s & 1u) == 1u); }`;
    for (let i = 0; i < 19; i++) {
      pulls.push(`var af${i}: f32;`, `var bf${i}: f32;`);
      if (CX[i] === 0) {
        const get = `let w = unpack2x16float(${plane(i, "(s >> 1u)")}); af${i} = w.x; bf${i} = w.y;`;
        pulls.push(`{ let s = nbr(n0, 0, ${-CY[i]}, ${-CZ[i]}); if (s != NONE) { ${get} } else { af${i} = ${free(i)}; bf${i} = af${i}; } }`);
      } else
        for (const [c, n] of [["a", "n0"], ["b", "n0 + 1u"]])
          pulls.push(`{ let s = nbr(${n}, ${-CX[i]}, ${-CY[i]}, ${-CZ[i]}); if (s != NONE) ${ldh(i, `${c}f${i}`)} else { ${c}f${i} = ${free(i)}; } }`);
    }
  } else {
    for (let i = 0; i < 19; i++) {
      pulls.push(`var af${i}: f32;`);
      pulls.push(`{ let s = nbr(n0, ${-CX[i]}, ${-CY[i]}, ${-CZ[i]}); if (s != NONE) { af${i} = ${plane(i, "s")}; } else { af${i} = ${free(i)}; } }`);
    }
  }
  // which cells of the unit step here (left: the list's), and the relaxation time (the box's sponge)
  const head: string[] = [];
  if (sparse) {
    for (const [k, c] of cells.entries()) {
      head.push(`let f${c} = flags[n0 + ${k}u];`, `let t${c} = f${c} & 15u;`, `let p${c} = t${c} == ${FLUID}u;`);
      head.push(`let l${c} = p${c} && (f${c} >> 8u) != 0u;`, `let ${c}t0 = P.tau0;`);
    }
  } else {
    head.push(
      "let nx = P.nx;",
      "let ny = P.ny;",
      "let x0 = i32(n0 % nx);",
      "let y = i32((n0 / nx) % ny);",
      "let z = i32(n0 / (nx * ny));",
      "let mid = y > 0 && y < i32(ny) - 1 && z > 0 && z < i32(P.nz) - 1;",
    );
    for (const [k, c] of cells.entries()) {
      head.push(`let f${c} = flags[n0 + ${k}u];`, `let t${c} = f${c} & 15u;`);
      head.push(`let p${c} = t${c} != SOLID && t${c} != ${COVERED}u && t${c} != FARFIELD;`);
      head.push(`let l${c} = p${c} && ((f${c} >> 8u) != 0u || !(mid && x0 + ${k} > 0 && x0 + ${k} < i32(nx) - 1));`);
      head.push(`var ${c}t0 = P.tau0;`);
      head.push(`if ((P.mode & ${MODE_PX}u) == 0u && f32(x0 + ${k}) > P.spongeX) {`);
      head.push(`  let sp = (f32(x0 + ${k}) - P.spongeX) / max(1.0, f32(nx) - 1.0 - P.spongeX);`);
      head.push(`  ${c}t0 = P.tau0 + (P.spongeTau - P.tau0) * sp * sp;`);
      head.push("}");
    }
  }
  const left = cells.map((c) => `l${c}`).join(" || ");
  const any = cells.map((c) => `p${c}`).join(" || ");
  const far = sparse ? "" : cells.map((c) => `  if (t${c} == FARFIELD) {\n${leanFar(`f${c}`, `${c}o`)}\n  }`).join("\n");
  const collide = cells.map((c) => `    if (p${c}) {\n${leanCollide(c, `${c}o`)}\n    }`).join("\n");
  const out = half ? range19.map((i) => `  ${store(i, `f2h(ao${i}) | (f2h(bo${i}) << 16u)`)}`) : range19.map((i) => `  ${store(i, `ao${i}`)}`);
  return /* wgsl */ `
${PARAMS_WGSL}
const SOLID = ${SOLID}u;
const FARFIELD = ${FARFIELD}u;
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> fA0: array<${T}>;
@group(0) @binding(2) var<storage, read> fA1: array<${T}>;
@group(0) @binding(3) var<storage, read_write> fB0: array<${T}>;
@group(0) @binding(4) var<storage, read_write> fB1: array<${T}>;
@group(0) @binding(5) var<storage, read> flags: array<u32>;
${sparse ? "@group(0) @binding(8) var<storage, read> blk: array<u32>;" : "@group(0) @binding(8) var<storage, read> farTab: array<vec4<f32>>;"}
${sparse ? SPARSE_WGSL : ""}
${half ? F2H : ""}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= P.NP) { return; }
  let n0 = ${half ? "2u * t" : "t"};
${head.map((l) => "  " + l).join("\n")}
  if (${left}) { return; }
${decl}
${far}
  if (${any}) {
${sparse ? "" : half ? "    let ti = i32(t);\n    let py = i32(nx / 2u);\n    let pz = py * i32(ny);" : "    let ni = i32(t);\n    let sy = i32(nx);\n    let sz = sy * i32(ny);"}
${pulls.map((l) => "    " + l).join("\n")}
${collide}
  }
${out.join("\n")}
}
`;
}

/**
 * Sets every cell to the equilibrium of the free stream, or of a start field interpolated from a coarser run (solid
 * cells to zero): lattice A only, written through bindings 3 and 4. Binding 7 says where the start field sits
 * (dims.w = 1 when there is one; off.xyz the offset, off.w the scale, as in case.ts).
 */
export function initKernel(half: boolean): string {
  return /* wgsl */ `
${PARAMS_WGSL}
${F2H}
const WQ = ${arr("f32", W)};
const CX = ${arr("i32", CX)};
const CY = ${arr("i32", CY)};
const CZ = ${arr("i32", CZ)};
struct Start { dims: vec4<u32>, off: vec4<f32> }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(3) var<storage, read_write> fB0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(4) var<storage, read_write> fB1: array<${half ? "u32" : "f32"}>;
@group(0) @binding(5) var<storage, read> flags: array<u32>;
@group(0) @binding(6) var<storage, read> startData: array<vec4<f32>>;
@group(0) @binding(7) var<uniform> S: Start;

fn startNode(x: u32, y: u32, z: u32) -> vec4<f32> {
  return startData[x + S.dims.x * (y + S.dims.y * z)];
}

// velocity and density change the cell starts at
fn state(n: u32) -> vec4<f32> {
  if (S.dims.w == 0u) { return vec4<f32>(P.u.xyz, 0.0); }
  let x = n % P.nx;
  let y = (n / P.nx) % P.ny;
  let z = n / (P.nx * P.ny);
  let hi = vec3<f32>(S.dims.xyz) - 1.0;
  let t = clamp(S.off.xyz + S.off.w * vec3<f32>(f32(x), f32(y), f32(z)), vec3<f32>(0.0), hi);
  let lo = min(floor(t), max(hi - 1.0, vec3<f32>(0.0)));
  let fr = t - lo;
  let a = vec3<u32>(lo);
  let b = min(a + 1u, S.dims.xyz - 1u);
  let c00 = mix(startNode(a.x, a.y, a.z), startNode(b.x, a.y, a.z), fr.x);
  let c10 = mix(startNode(a.x, b.y, a.z), startNode(b.x, b.y, a.z), fr.x);
  let c01 = mix(startNode(a.x, a.y, b.z), startNode(b.x, a.y, b.z), fr.x);
  let c11 = mix(startNode(a.x, b.y, b.z), startNode(b.x, b.y, b.z), fr.x);
  return mix(mix(c00, c10, fr.y), mix(c01, c11, fr.y), fr.z);
}

fn feq(i: u32, n: u32, s: vec4<f32>) -> f32 {
  if ((flags[n] & 15u) == ${SOLID}u) { return 0.0; }
  let u = s.xyz;
  let rho = 1.0 + s.w;
  let cu = f32(CX[i]) * u.x + f32(CY[i]) * u.y + f32(CZ[i]) * u.z;
  return WQ[i] * (s.w + rho * (3.0 * cu + 4.5 * cu * cu - 1.5 * dot(u, u)));
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= P.NP) { return; }
${
  half
    ? `  let sa = state(2u * t);
  let sb = state(2u * t + 1u);
  for (var i = 0u; i < 19u; i++) {
    let w = f2h(feq(i, 2u * t, sa)) | (f2h(feq(i, 2u * t + 1u, sb)) << 16u);
    if (i < 10u) { fB0[i * P.NP + t] = w; } else { fB1[(i - 10u) * P.NP + t] = w; }`
    : `  let sa = state(t);
  for (var i = 0u; i < 19u; i++) {
    let v = feq(i, t, sa);
    if (i < 10u) { fB0[i * P.NP + t] = v; } else { fB1[(i - 10u) * P.NP + t] = v; }`
}
  }
}
`;
}

/** Zeroes the averaged sums of every record, keeping the wall model's slip. */
export const CLEAR_SUMS_KERNEL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read_write> recOut: array<f32>;
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let r = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (r >= P.nRec) { return; }
  for (var k = 4u; k < 12u; k++) { recOut[r * ${REC_OUT}u + k] = 0.0; }
}
`;

/** Sums each part's record forces (one workgroup per part). */
export const REDUCE_KERNEL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> recOut: array<f32>;
@group(0) @binding(2) var<storage, read_write> partF: array<f32>;
var<workgroup> sx: array<f32, ${WORKGROUP}>;
var<workgroup> sy: array<f32, ${WORKGROUP}>;
var<workgroup> sz: array<f32, ${WORKGROUP}>;

fn start(k: u32) -> u32 { return P.partStart[k / 4u][k % 4u]; }

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(workgroup_id) wg: vec3<u32>, @builtin(local_invocation_index) li: u32) {
  let part = wg.x;
  let a = start(part);
  let b = start(part + 1u);
  var f = vec3<f32>(0.0);
  for (var r = a + li; r < b; r += ${WORKGROUP}u) {
    let o = r * ${REC_OUT}u;
    f += vec3<f32>(recOut[o], recOut[o + 1u], recOut[o + 2u]);
  }
  sx[li] = f.x;
  sy[li] = f.y;
  sz[li] = f.z;
  workgroupBarrier();
  for (var s = ${WORKGROUP / 2}u; s > 0u; s >>= 1u) {
    if (li < s) {
      sx[li] += sx[li + s];
      sy[li] += sy[li + s];
      sz[li] += sz[li + s];
    }
    workgroupBarrier();
  }
  if (li == 0u) {
    partF[4u * part] = sx[0];
    partF[4u * part + 1u] = sy[0];
    partF[4u * part + 2u] = sz[0];
  }
}
`;

/**
 * Adds the current flow to the averaged field, one coarse cell (coarse³ fine cells) per thread: mean velocity,
 * density change, |u|² and a sample count (FIELD_AVG floats). With snapshot set it overwrites instead.
 */
export function fieldKernel(half: boolean): string {
  return /* wgsl */ `
${COMMON(half)}
@group(0) @binding(5) var<storage, read> flags: array<u32>;
@group(0) @binding(6) var<storage, read_write> field: array<f32>;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  let cd = P.cdims;
  if (t >= cd.x * cd.y * cd.z) { return; }
  let X = t % cd.x;
  let Y = (t / cd.x) % cd.y;
  let Z = t / (cd.x * cd.y);
  let k = P.coarse;
  var cnt = 0.0;
  var su = vec3<f32>(0.0);
  var sr = 0.0;
  var sq = 0.0;
  for (var dz = 0u; dz < k; dz++) {
    for (var dy = 0u; dy < k; dy++) {
      for (var dx = 0u; dx < k; dx++) {
        let x = X * k + dx;
        let y = Y * k + dy;
        let z = Z * k + dz;
        if (x >= P.nx || y >= P.ny || z >= P.nz) { continue; }
        let n = x + P.nx * (y + P.ny * z);
        if ((flags[n] & 15u) == SOLID) { continue; }
        var d = 0.0;
        var j = vec3<f32>(0.0);
        for (var i = 0u; i < 19u; i++) {
          let v = ld(i, n);
          d += v;
          j += ci(i) * v;
        }
        let u = j / (1.0 + d);
        cnt += 1.0;
        su += u;
        sr += d;
        sq += dot(u, u);
      }
    }
  }
  if (cnt == 0.0) { return; }
  let o = t * 8u;
  if ((P.mode & ${MODE_AVERAGE}u) != 0u) {
    field[o] += su.x / cnt;
    field[o + 1u] += su.y / cnt;
    field[o + 2u] += su.z / cnt;
    field[o + 3u] += sr / cnt;
    field[o + 4u] += sq / cnt;
    field[o + 5u] += 1.0;
  } else {
    field[o] = su.x / cnt;
    field[o + 1u] = su.y / cnt;
    field[o + 2u] = su.z / cnt;
    field[o + 3u] = sr / cnt;
    field[o + 4u] = sq / cnt;
    field[o + 5u] = 1.0;
  }
}
`;
}

/** Speed as a share of the free stream on the plane y = S.y, one thread per cell of it (−1 in solids): the live view. */
export function sliceKernel(half: boolean): string {
  return /* wgsl */ `
${COMMON(half)}
struct Slice { y: u32, p0: u32, p1: u32, p2: u32 }
@group(0) @binding(5) var<storage, read> flags: array<u32>;
@group(0) @binding(6) var<storage, read_write> out: array<f32>;
@group(0) @binding(7) var<uniform> S: Slice;

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= P.nx * P.nz) { return; }
  let n = t % P.nx + P.nx * (S.y + P.ny * (t / P.nx));
  if ((flags[n] & 15u) == SOLID) {
    out[t] = -1.0;
    return;
  }
  var d = 0.0;
  var j = vec3<f32>(0.0);
  for (var i = 0u; i < 19u; i++) {
    let v = ld(i, n);
    d += v;
    j += ci(i) * v;
  }
  out[t] = length(j / (1.0 + d)) / max(length(P.u.xyz), 1e-6);
}
`;
}

/**
 * The hand-over between levels of cells (levels.ts, where the CPU does the same sums). Each thread takes one storage
 * unit of the lattice it writes, a pair of cells (half) or one cell (full): units holds, per unit, its index and the
 * entry (or NONE) of each of its cells in the stencil lists, and the halves of cells with none are kept.
 */
const HAND_WGSL = (half: boolean) => /* wgsl */ `
const CX = ${arr("i32", CX)};
const CY = ${arr("i32", CY)};
const CZ = ${arr("i32", CZ)};
const WQ = ${arr("f32", W)};
const NONE = 0xffffffffu;
fn ci(i: u32) -> vec3<f32> { return vec3<f32>(f32(CX[i]), f32(CY[i]), f32(CZ[i])); }
${half ? F2H : ""}

// post-collision populations from moments (fromMoments in levels.ts): density change, velocity and strain rate
// (xx yy zz xy xz yz) in the lattice units of the level they go to, its molecular relaxation time and cs²
fn fromMoments(drho: f32, u: vec3<f32>, S: array<f32, 6>, t0: f32, cs2: f32) -> array<f32, 19> {
  let rho = 1.0 + drho;
  let mag = sqrt(2.0 * (S[0] * S[0] + S[1] * S[1] + S[2] * S[2] + 2.0 * (S[3] * S[3] + S[4] * S[4] + S[5] * S[5])));
  var sgs = cs2;
  let tr = (S[0] + S[1] + S[2]) / 3.0;
  let dx = S[0] - tr;
  let dy = S[1] - tr;
  let dz = S[2] - tr;
  let q = 0.5 * (dx * dx + dy * dy + dz * dz + 2.0 * (S[3] * S[3] + S[4] * S[4] + S[5] * S[5]));
  // (a higher floor than the CPU's: q^1.5 must stay a normal f32; the eddy viscosity there is nil either way)
  if (q > 1e-20) {
    let det = dx * (dy * dz - S[5] * S[5]) - S[3] * (S[3] * dz - S[5] * S[4]) + S[4] * (S[3] * S[5] - dy * S[4]);
    sgs *= clamp(-det / (q * sqrt(q)) / ${SGS_STRAIN}, ${SGS_FLOOR}, 1.0);
  }
  let tau = t0 + 3.0 * sgs * mag;
  let k = (-2.0 / 3.0) * rho * tau * (1.0 - 1.0 / tau);
  let pxx = k * S[0];
  let pyy = k * S[1];
  let pzz = k * S[2];
  let pxy = k * S[3];
  let pxz = k * S[4];
  let pyz = k * S[5];
  let pt = (pxx + pyy + pzz) / 3.0;
  let u2 = 1.5 * dot(u, u);
  var out: array<f32, 19>;
  for (var i = 0u; i < 19u; i++) {
    let cu = dot(ci(i), u);
    out[i] = WQ[i] * (drho + rho * (3.0 * cu + 4.5 * cu * cu - u2));
  }
  let a1 = 4.5 / 18.0;
  let a2 = 4.5 / 36.0;
  out[0] += -1.5 * pt;
  out[1] += a1 * (pxx - pt); out[2] += a1 * (pxx - pt);
  out[3] += a1 * (pyy - pt); out[4] += a1 * (pyy - pt);
  out[5] += a1 * (pzz - pt); out[6] += a1 * (pzz - pt);
  out[7] += a2 * (pxx + pyy + 2.0 * pxy - pt); out[8] += a2 * (pxx + pyy + 2.0 * pxy - pt);
  out[9] += a2 * (pxx + pzz + 2.0 * pxz - pt); out[10] += a2 * (pxx + pzz + 2.0 * pxz - pt);
  out[11] += a2 * (pyy + pzz + 2.0 * pyz - pt); out[12] += a2 * (pyy + pzz + 2.0 * pyz - pt);
  out[13] += a2 * (pxx + pyy - 2.0 * pxy - pt); out[14] += a2 * (pxx + pyy - 2.0 * pxy - pt);
  out[15] += a2 * (pxx + pzz - 2.0 * pxz - pt); out[16] += a2 * (pxx + pzz - 2.0 * pxz - pt);
  out[17] += a2 * (pyy + pzz - 2.0 * pyz - pt); out[18] += a2 * (pyy + pzz - 2.0 * pyz - pt);
  return out;
}

// write the populations of the unit's cells that have them (have0, have1), keeping the other half of a pair
fn put(p: u32, NP: u32, a: ptr<function, array<f32, 19>>, b: ptr<function, array<f32, 19>>, have0: bool, have1: bool) {
  for (var i = 0u; i < 19u; i++) {
    let o = select((i - 10u) * NP + p, i * NP + p, i < 10u);
${
  half
    ? `    var w: u32;
    if (i < 10u) { w = dst0[o]; } else { w = dst1[o]; }
    if (have0) { w = (w & 0xffff0000u) | f2h((*a)[i]); }
    if (have1) { w = (w & 0xffffu) | (f2h((*b)[i]) << 16u); }
    if (i < 10u) { dst0[o] = w; } else { dst1[o] = w; }`
    : `    if (!have0) { continue; }
    if (i < 10u) { dst0[o] = (*a)[i]; } else { dst1[o] = (*a)[i]; }`
}
  }
}
`;

/**
 * Ghosts of a finer level (prolong) or filled cells of the level above (restrict) from the other level's moments:
 * stencil K records (27 corners or 64 children) and weights per entry, the strain rate scaled to the clock of the
 * level written; prolong blends the moments of two steps (H.alpha of the way from slot0 to slot1).
 */
export function handKernel(half: boolean, kind: "prolong" | "restrict"): string {
  const K = kind === "prolong" ? 27 : 64;
  return /* wgsl */ `
struct Hand { units: u32, NP: u32, slot0: u32, slot1: u32, nRec: u32, alpha: f32, t0: f32, cs2: f32 }
@group(0) @binding(0) var<uniform> H: Hand;
@group(0) @binding(1) var<storage, read_write> dst0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(2) var<storage, read_write> dst1: array<${half ? "u32" : "f32"}>;
@group(0) @binding(3) var<storage, read> M: array<f32>;
@group(0) @binding(4) var<storage, read> units: array<u32>;
@group(0) @binding(5) var<storage, read> st: array<u32>;
@group(0) @binding(6) var<storage, read> sw: array<f32>;
${HAND_WGSL(half)}

fn gather(e: u32) -> array<f32, 19> {
  var m: array<f32, ${MOMENTS}>;
  let b0 = H.nRec * ${REC_OUT}u + H.slot0 * H.nRec * ${MOMENTS}u;
  let b1 = H.nRec * ${REC_OUT}u + H.slot1 * H.nRec * ${MOMENTS}u;
  for (var k = e * ${K}u; k < e * ${K}u + ${K}u; k++) {
    let r = st[k];
    if (r == NONE) { continue; }
${
  kind === "prolong"
    ? `    let w0 = sw[k] * (1.0 - H.alpha);
    let w1 = sw[k] * H.alpha;
    for (var j = 0u; j < ${MOMENTS}u; j++) { m[j] += w0 * M[b0 + r * ${MOMENTS}u + j] + w1 * M[b1 + r * ${MOMENTS}u + j]; }`
    : `    let w = sw[k];
    for (var j = 0u; j < ${MOMENTS}u; j++) { m[j] += w * M[b0 + r * ${MOMENTS}u + j]; }`
}
  }
  // the strain rate per step of the written level's clock: half the coarse one's going down, twice the fine one's up
  var S: array<f32, 6>;
  for (var j = 0u; j < 6u; j++) { S[j] = m[4u + j] * ${kind === "prolong" ? "0.5" : "2.0"}; }
  return fromMoments(m[0], vec3<f32>(m[1], m[2], m[3]), S, H.t0, H.cs2);
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= H.units) { return; }
  let e0 = units[3u * t + 1u];
  let e1 = units[3u * t + 2u];
  var a: array<f32, 19>;
  var b: array<f32, 19>;
  if (e0 != NONE) { a = gather(e0); }
  if (e1 != NONE) { b = gather(e1); }
  put(units[3u * t], H.NP, &a, &b, e0 != NONE, e1 != NONE);
}
`;
}

/**
 * The level above's deep covered cells at the equilibrium of their children's mean flow, read from the finer
 * level's lattice (src, D.cNP units each half): for pictures of the flow only (fillDeep in levels.ts).
 */
export function deepKernel(half: boolean): string {
  return /* wgsl */ `
struct Deep { units: u32, NP: u32, cNP: u32, p0: u32 }
@group(0) @binding(0) var<uniform> D: Deep;
@group(0) @binding(1) var<storage, read_write> dst0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(2) var<storage, read_write> dst1: array<${half ? "u32" : "f32"}>;
@group(0) @binding(3) var<storage, read> src0: array<${half ? "u32" : "f32"}>;
@group(0) @binding(4) var<storage, read> src1: array<${half ? "u32" : "f32"}>;
@group(0) @binding(5) var<storage, read> units: array<u32>;
@group(0) @binding(6) var<storage, read> kids: array<u32>;
${HAND_WGSL(half)}

fn cld(i: u32, s: u32) -> f32 {
${
  half
    ? `  let p = s >> 1u;
  var w: u32;
  if (i < 10u) { w = src0[i * D.cNP + p]; } else { w = src1[(i - 10u) * D.cNP + p]; }
  let v = unpack2x16float(w);
  return select(v.x, v.y, (s & 1u) == 1u);`
    : `  if (i < 10u) { return src0[i * D.cNP + s]; }
  return src1[(i - 10u) * D.cNP + s];`
}
}

// the mean flow of the entry's fluid children, false if it has none (the cell is left as it is)
fn mean(e: u32, out: ptr<function, array<f32, 19>>) -> bool {
  var cnt = 0.0;
  var sd = 0.0;
  var su = vec3<f32>(0.0);
  for (var c = 8u * e; c < 8u * e + 8u; c++) {
    let m = kids[c];
    if (m == NONE) { continue; }
    var d = 0.0;
    var j = vec3<f32>(0.0);
    for (var i = 0u; i < 19u; i++) {
      let v = cld(i, m);
      d += v;
      j += ci(i) * v;
    }
    cnt += 1.0;
    sd += d;
    su += j / (1.0 + d);
  }
  if (cnt == 0.0) { return false; }
  var S: array<f32, 6>;
  *out = fromMoments(sd / cnt, su / cnt, S, 1.0, 0.0);
  return true;
}

@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let t = gid.x + gid.y * nwg.x * ${WORKGROUP}u;
  if (t >= D.units) { return; }
  let e0 = units[3u * t + 1u];
  let e1 = units[3u * t + 2u];
  var a: array<f32, 19>;
  var b: array<f32, 19>;
  let h0 = e0 != NONE && mean(e0, &a);
  let h1 = e1 != NONE && mean(e1, &b);
  put(units[3u * t], D.NP, &a, &b, h0, h1);
}
`;
}
