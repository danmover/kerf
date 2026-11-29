/** LDR-FLIP of `test` against `ref` (sRGB 0..1, width × height × 3): the per-pixel map and its mean. */
export function flip(ref: ArrayLike<number>, test: ArrayLike<number>, width: number, height: number, ppd?: number): { mean: number; map: Float32Array };
