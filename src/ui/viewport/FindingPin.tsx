// Where a finding is, in the 3D view. Picking a check that knows its place (two parts drawn into each other, a part
// hitting another as the mechanism moves, a screw the tool cannot reach) pins that place with the number that
// matters, turns the mechanism to the moment a motion finding happens, and swings the camera round to show it.
// Letting the check go puts the mechanism back where it was.

import { useEffect, useRef } from "react";
import { useView } from "../../app/view";
import { useDesign } from "../../core/engine";
import type { CheckItem } from "../../core/checks";

type P3 = [number, number, number];

export interface PinScene {
  toScreen(p: P3): { x: number; y: number; front: boolean };
  onRendered(fn: () => void): () => void;
  setMotionAngle(deg: number): void;
  readonly motionAngle: number;
  focusOn(ids: string[], also?: P3): void;
}

/** The focused check, while it has a place to pin. */
function usePinned(): CheckItem | null {
  const focus = useView((s) => s.focusCheck);
  const item = useDesign((s) => (focus ? s.report?.items.find((i) => i.id === focus) : undefined));
  return item?.at ? item : null;
}

export function FindingPin({ scene }: { scene: PinScene }) {
  const item = usePinned();
  const el = useRef<HTMLDivElement>(null);
  const at = item?.at;
  const key = item ? `${item.id}|${at?.join(",")}|${item.deg ?? ""}` : "";

  // pose the mechanism at the moment, then frame the place once the view has drawn it so
  useEffect(() => {
    if (!item || !at) return;
    const deg = item.deg;
    const before = scene.motionAngle;
    if (deg !== undefined) {
      if (useView.getState().playing) useView.setState({ playing: false });
      scene.setMotionAngle(deg);
    }
    let framed = false;
    const off = scene.onRendered(() => {
      if (framed) return;
      framed = true;
      scene.focusOn(item.parts ?? [], at as P3);
    });
    return () => {
      off();
      // back where it was, unless the mechanism was moved meanwhile (run, or dragged by hand)
      if (deg !== undefined && scene.motionAngle === deg && !useView.getState().playing) scene.setMotionAngle(before);
    };
    // the key says when the place changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, scene]);

  // the pin follows the camera
  useEffect(() => {
    if (!at) return;
    const place = () => {
      const d = el.current;
      if (!d) return;
      const s = scene.toScreen(at as P3);
      d.style.transform = `translate(${s.x}px, ${s.y}px)`;
      d.style.visibility = s.front ? "visible" : "hidden";
    };
    place();
    return scene.onRendered(place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, scene]);

  if (!item || !at) return null;
  return (
    <div ref={el} className={`finding-pin ${item.status}`} aria-hidden>
      <span className="finding-pin-ring" />
      <span className="finding-pin-dot" />
      <span className="finding-pin-tag">{item.figure ?? item.title}</span>
    </div>
  );
}
