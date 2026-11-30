// Works out what the overview and the brief show while the page is idle after a change to the design, a piece per idle
// moment (given up if the design changes again first), so the panels open with it done. Each piece is kept with the
// design (kept.ts) under the same name and inputs the panel asks for it with, so whichever comes first, the panel or
// this, the other finds it. (The build and wiring tabs have their own: MachinePrep.)

import { useEffect } from "react";
import { useDesign } from "../core/engine";
import { briefOf, limitsOf, reportItems } from "./BriefPanel";
import { adviceOf } from "./materials/BriefMaterialHint";
import { statsOf } from "./Overview";
import { whenIdle } from "./useProgressive";

export function PanelPrep() {
  const model = useDesign((s) => s.model);
  const settled = useDesign((s) => !!s.report && s.reportRev >= s.rev);
  const meshVersion = useDesign((s) => s.meshVersion);
  useEffect(() => {
    if (!model || !settled) return;
    const steps: (() => unknown)[] = [
      () => statsOf(model, useDesign.getState().meshVersion),
      () => {
        const data = briefOf(model);
        if (data) adviceOf(data);
      },
      () => limitsOf(model, useDesign.getState().reportRev),
      () => {
        const report = useDesign.getState().report;
        reportItems(report, "use:");
        reportItems(report, "brief-");
      },
    ];
    let stop = () => {};
    const run = (i: number) => {
      if (i < steps.length)
        stop = whenIdle(() => {
          steps[i]();
          run(i + 1);
        }, 4000);
    };
    run(0);
    return () => stop();
  }, [model, settled, meshVersion]);
  return null;
}
