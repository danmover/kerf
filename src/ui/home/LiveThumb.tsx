// A card's picture that comes alive: its usual picture (a thumbnail or a drawing) until the design's preview is ready,
// then the design itself in 3D, turning slowly, faster under the pointer, and turned by dragging it (livePreview.ts).

import { useEffect, useRef, useState, type ReactNode } from "react";
import { addLiveCard } from "./livePreview";

export function LiveThumb({ previewKey, make, children }: { previewKey: string; make?: (wanted: () => boolean) => Promise<ArrayBuffer | null | "later">; children: ReactNode }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [live, setLive] = useState(false);
  const makeRef = useRef(make);
  makeRef.current = make;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setLive(false);
    return addLiveCard({ el, key: previewKey, make: makeRef.current && ((wanted) => makeRef.current!(wanted)), onLive: setLive });
  }, [previewKey]);
  return (
    <div className={`thumb ${live ? "live" : ""}`}>
      {children}
      <canvas ref={ref} className="thumb-live" aria-hidden="true" />
    </div>
  );
}
