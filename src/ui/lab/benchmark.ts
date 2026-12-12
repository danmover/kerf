import shelf from "../../demos/shelf.kerf?raw";
import { kernel } from "../../kernel/client";
import type { MeshData } from "../../kernel/build";
import { evaluate } from "../../lang/evaluator";
import { structuralInput } from "../../analysis/runtime";
import type { Comparison, SweepRequest, SweepResponse, SweepStudy } from "../../analysis/fe/sweepRequest";

// Build the template without opening or replacing a project. Meshing and
// worker startup stay outside both timings.
export async function benchmarkStudy(signal: AbortSignal): Promise<SweepStudy> {
  const model = evaluate(shelf);
  const spec = model.analyses.find((a) => a.kind === "structural");
  const bracket = model.parts.find((p) => p.name === "bracket");
  if (!spec || !bracket) throw Error("The shelf study is missing.");
  await kernel.ready();
  signal.throwIfAborted();
  const { hash, recipe, label } = bracket;
  let mesh: MeshData | undefined,
    error = "";
  const job = kernel.build(
    [{ hash, recipe, label }],
    "preview",
    (r) => {
      mesh = r.mesh;
    },
    (_, message) => {
      error = message;
    },
  );
  signal.addEventListener("abort", job.cancel, { once: true });
  try {
    await job.done;
    signal.throwIfAborted();
    if (!mesh) throw Error(error || "Could not build the shelf mesh.");
    const prep = structuralInput(spec, [bracket], false, new Map(), () => mesh);
    if (!prep?.input) throw Error(prep?.error || "Could not prepare the shelf study.");
    return { spec, input: prep.input, low: 3 * 9.81, high: 12.5 * 9.81, count: 20 };
  } finally {
    signal.removeEventListener("abort", job.cancel);
  }
}

export function runWorker(request: SweepRequest, signal: AbortSignal, progress: (stage: string, frac: number) => void) {
  return new Promise<Comparison>((resolve, reject) => {
    signal.throwIfAborted();
    const w = new Worker(new URL("../../analysis/fea.worker.ts", import.meta.url), { type: "module", name: "kerf-load-sweep" });
    function stop() {
      w.terminate();
      signal.removeEventListener("abort", abort);
    }
    function abort() {
      stop();
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    w.onerror = (e) => {
      stop();
      reject(Error(e.message || "Analysis worker failed to start."));
    };
    w.onmessageerror = () => {
      stop();
      reject(Error("Could not read the worker result."));
    };
    w.onmessage = ({ data }: MessageEvent<SweepResponse>) => {
      if (data.type === "step") return progress(data.stage, data.frac);
      stop();
      if (data.type === "finished") resolve(data.report);
      else reject(Error(data.message));
    };
    try {
      w.postMessage(request);
    } catch (e) {
      stop();
      reject(e);
    }
  });
}
