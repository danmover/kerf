// LDR-FLIP (Andersson et al. 2020, "FLIP: A Difference Evaluator for Alternating Images"): how different two pictures
// look to a viewer flipping between them, per pixel from 0 (the same) to 1, as NVIDIA's reference code works it out.
// Pictures are sRGB in 0..1, `width` × `height` × 3 floats, rows from the top. The viewer is the paper's default:
// 0.7 m from a 0.7 m wide 3840 pixel screen (67 pixels a degree).

const DEFAULT_PPD = 0.7 * (3840 / 0.7) * (Math.PI / 180);

// linear sRGB to XYZ (D65), and back
const M = [10135552 / 24577794, 8788810 / 24577794, 4435075 / 24577794, 2613072 / 12288897, 8788810 / 12288897, 887015 / 12288897, 1425312 / 73733382, 8788810 / 73733382, 70074185 / 73733382];
const MI = [3.241003275, -1.537398934, -0.498615861, -0.969224334, 1.875930071, 0.041554224, 0.055639423, -0.204011202, 1.057148933];
// the white point: linear (1, 1, 1) in XYZ
const W = [M[0] + M[1] + M[2], M[3] + M[4] + M[5], M[6] + M[7] + M[8]];

const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

/** sRGB to YCxCz (the linear opponent space the filters work in). */
function toYCxCz(img, n) {
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = lin(img[i * 3]), g = lin(img[i * 3 + 1]), b = lin(img[i * 3 + 2]);
    const x = (M[0] * r + M[1] * g + M[2] * b) / W[0];
    const y = (M[3] * r + M[4] * g + M[5] * b) / W[1];
    const z = (M[6] * r + M[7] * g + M[8] * b) / W[2];
    out[i * 3] = 116 * y - 16;
    out[i * 3 + 1] = 500 * (x - y);
    out[i * 3 + 2] = 200 * (y - z);
  }
  return out;
}

/** One channel convolved along x then y with 1D kernels (edges clamped). */
function sep(src, w, h, kx, ky) {
  const rx = (kx.length - 1) / 2, ry = (ky.length - 1) / 2;
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -rx; k <= rx; k++) {
        const xx = x + k < 0 ? 0 : x + k >= w ? w - 1 : x + k;
        s += src[row + xx] * kx[k + rx];
      }
      tmp[row + x] = s;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -ry; k <= ry; k++) {
        const yy = y + k < 0 ? 0 : y + k >= h ? h - 1 : y + k;
        s += tmp[yy * w + x] * ky[k + ry];
      }
      out[y * w + x] = s;
    }
  }
  return out;
}

function channel(img, n, c) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = img[i * 3 + c];
  return out;
}

// the contrast sensitivity filters (achromatic, red-green, blue-yellow): sums of Gaussians, all of one radius
const CSF = [
  [1, 0.0047, 0, 1e-5],
  [1, 0.0053, 0, 1e-5],
  [34.1, 0.04, 13.5, 0.025],
];

/** A YCxCz picture as the eye resolves it at this distance: each channel filtered, then into linear RGB, clamped. */
function csfFilter(img, w, h, ppd) {
  const n = w * h;
  const maxB = Math.max(...CSF.flatMap((c) => [c[1], c[3]]));
  const r = Math.ceil(3 * Math.sqrt(maxB / (2 * Math.PI * Math.PI)) * ppd);
  const dx = 1 / ppd;
  const out = [];
  for (let c = 0; c < 3; c++) {
    const [a1, b1, a2, b2] = CSF[c];
    const parts = [];
    let total = 0;
    for (const [a, b] of [[a1, b1], [a2, b2]]) {
      if (!a) continue;
      const k = new Float64Array(2 * r + 1);
      let s = 0;
      for (let i = -r; i <= r; i++) {
        k[i + r] = Math.exp((-Math.PI * Math.PI * (i * dx) * (i * dx)) / b);
        s += k[i + r];
      }
      const amp = a * Math.sqrt(Math.PI / b);
      parts.push({ k, amp });
      total += amp * s * s;
    }
    const src = channel(img, n, c);
    const acc = new Float32Array(n);
    for (const { k, amp } of parts) {
      const f = sep(src, w, h, k, k);
      const scale = amp / total;
      for (let i = 0; i < n; i++) acc[i] += f[i] * scale;
    }
    out.push(acc);
  }
  // YCxCz to XYZ to linear RGB, clamped to the RGB box
  const rgb = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const yy = (out[0][i] + 16) / 116;
    const x = (yy + out[1][i] / 500) * W[0];
    const y = yy * W[1];
    const z = (yy - out[2][i] / 200) * W[2];
    for (let k = 0; k < 3; k++) {
      const v = MI[k * 3] * x + MI[k * 3 + 1] * y + MI[k * 3 + 2] * z;
      rgb[i * 3 + k] = v < 0 ? 0 : v > 1 ? 1 : v;
    }
  }
  return rgb;
}

/** Linear RGB to CIELAB, with the Hunt adjustment (chroma scaled with lightness). */
function huntLab(r, g, b, out, o) {
  const d = 6 / 29;
  const d3 = d * d * d;
  const f = (t) => (t > d3 ? Math.cbrt(t) : t / (3 * d * d) + 4 / 29);
  const fx = f((M[0] * r + M[1] * g + M[2] * b) / W[0]);
  const fy = f((M[3] * r + M[4] * g + M[5] * b) / W[1]);
  const fz = f((M[6] * r + M[7] * g + M[8] * b) / W[2]);
  const L = 116 * fy - 16;
  out[o] = L;
  out[o + 1] = 0.01 * L * 500 * (fx - fy);
  out[o + 2] = 0.01 * L * 200 * (fy - fz);
}

const hyab = (a, i, b, j) => Math.abs(a[i] - b[j]) + Math.hypot(a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]);

/** Edge and point strength of a luminance channel (Gaussian first and second derivatives, the eye's edge size). */
function features(y, w, h, ppd) {
  const sd = 0.5 * 0.082 * ppd;
  const r = Math.ceil(3 * sd);
  const g = new Float64Array(2 * r + 1);
  const d1 = new Float64Array(2 * r + 1);
  const d2 = new Float64Array(2 * r + 1);
  for (let i = -r; i <= r; i++) {
    const e = Math.exp((-i * i) / (2 * sd * sd));
    g[i + r] = e;
    d1[i + r] = -i * e;
    d2[i + r] = ((i * i) / (sd * sd) - 1) * e;
  }
  const norm = (k) => {
    let p = 0, q = 0;
    for (const v of k) v > 0 ? (p += v) : (q -= v);
    return k.map((v) => (v > 0 ? v / p : v < 0 ? v / q : 0));
  };
  let gs = 0;
  for (const v of g) gs += v;
  const gn = g.map((v) => v / gs);
  const e1 = norm(d1), e2 = norm(d2);
  const ex = sep(y, w, h, e1, gn), ey = sep(y, w, h, gn, e1);
  const px = sep(y, w, h, e2, gn), py = sep(y, w, h, gn, e2);
  const n = w * h;
  const edge = new Float32Array(n), point = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    edge[i] = Math.hypot(ex[i], ey[i]);
    point[i] = Math.hypot(px[i], py[i]);
  }
  return { edge, point };
}

/**
 * The FLIP difference of `test` from `ref`: the per-pixel map and its mean.
 * @param {Float32Array|number[]} ref sRGB 0..1, width × height × 3
 * @param {Float32Array|number[]} test
 */
export function flip(ref, test, width, height, ppd = DEFAULT_PPD) {
  const n = width * height;
  if (ref.length !== n * 3 || test.length !== n * 3) throw new Error("flip: pictures of different sizes");
  const qc = 0.7, qf = 0.5, pc = 0.4, pt = 0.95;
  const a = toYCxCz(ref, n), b = toYCxCz(test, n);
  // colour: what the eye resolves of each, in a perceptually even space
  const fa = csfFilter(a, width, height, ppd), fb = csfFilter(b, width, height, ppd);
  const la = new Float32Array(n * 3), lb = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    huntLab(fa[i * 3], fa[i * 3 + 1], fa[i * 3 + 2], la, i * 3);
    huntLab(fb[i * 3], fb[i * 3 + 1], fb[i * 3 + 2], lb, i * 3);
  }
  const gb = new Float32Array(6);
  huntLab(0, 1, 0, gb, 0);
  huntLab(0, 0, 1, gb, 3);
  const cmax = Math.pow(hyab(gb, 0, gb, 3), qc);
  const pcc = pc * cmax;
  // features: edges and points, from each picture's luminance
  const ya = new Float32Array(n), yb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    ya[i] = (a[i * 3] + 16) / 116;
    yb[i] = (b[i * 3] + 16) / 116;
  }
  const ka = features(ya, width, height, ppd), kb = features(yb, width, height, ppd);
  const map = new Float32Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const e = Math.pow(hyab(la, i * 3, lb, i * 3), qc);
    const dc = e < pcc ? (pt / pcc) * e : pt + ((e - pcc) / (cmax - pcc)) * (1 - pt);
    const df = Math.pow(Math.max(Math.abs(ka.edge[i] - kb.edge[i]), Math.abs(ka.point[i] - kb.point[i])) / Math.SQRT2, qf);
    const v = Math.pow(dc, 1 - df);
    map[i] = v;
    sum += v;
  }
  return { mean: sum / n, map };
}
