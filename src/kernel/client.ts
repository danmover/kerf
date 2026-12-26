// The app's geometry kernels.

import { KernelClient } from "./kernelClient";
import { KernelPool } from "./pool";

export * from "./kernelClient";

/** Fast builds, checks, measurements, drawing projections and previews. */
export const kernel = new KernelClient();
/**
 * The kernels beside it: a share of a large design's builds, the manufacturing checks, the finer meshes, detailed
 * builds (real threads, knurls, cosmetic steps) and STEP export, so they never queue ahead of a preview.
 */
export const detailKernel = new KernelPool(kernel);
