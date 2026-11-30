// The view cube in the corner of the view: it turns with the camera. A face looks square at that side, an edge or a
// corner looks from between them, dragging it turns the view, and with a face square on the arrows beside it step
// round to the next face. X, Y and Z run along its edges from the corner nearest the origin. It is drawn on a canvas
// (viewCubeCanvas.ts), so turning it costs the page next to nothing.

import { useEffect, useRef, useState } from "react";
import type { Quaternion } from "three";
import type { SceneController } from "./scene";
import { requestCamera } from "../../app/view";
import { Icon } from "../icons";
import { BOX, CubeCanvas } from "./viewCubeCanvas";
import { CUBE_FACES, dirKey, faceFor, squareOn, type SquareOn, type V3 } from "./viewCubeMath";

function look(scene: SceneController | null, d: V3) {
  scene?.takeCamera();
  const face = faceFor(d);
  if (face) requestCamera(face);
  else requestCamera("fit", d);
}

export function ViewCube({ scene }: { scene: SceneController | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const cube = useRef<CubeCanvas | null>(null);
  const [square, setSquare] = useState<SquareOn | null>(null);
  const drag = useRef<{ x: number; y: number; dir: V3 | null; moved: boolean } | null>(null);

  // follow the camera without re-rendering: only the arrows change with React
  useEffect(() => {
    const el = canvas.current;
    if (!scene || !el) return;
    const c = new CubeCanvas(el);
    cube.current = c;
    let last = "";
    const follow = (q: Quaternion) => {
      c.turn(q);
      const s = squareOn(q);
      const k = s ? `${s.face}${s.up}${s.right}` : "";
      if (k !== last) {
        last = k;
        setSquare(s);
      }
    };
    scene.onOrient = follow;
    follow(scene.camera.quaternion);
    return () => {
      scene.onOrient = () => undefined;
      c.dispose();
      cube.current = null;
    };
  }, [scene]);

  /** the direction the cell under the pointer looks from (the box may be scaled, as on a phone) */
  const dirAt = (e: React.PointerEvent<HTMLCanvasElement>): V3 | null => {
    const r = e.currentTarget.getBoundingClientRect();
    return r.width ? (cube.current?.dirAt(((e.clientX - r.left) * BOX) / r.width, ((e.clientY - r.top) * BOX) / r.height) ?? null) : null;
  };
  const hover = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dirAt(e);
    cube.current?.setHot(d && dirKey(d));
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, dir: dirAt(e), moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    if (!d) return hover(e);
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) cube.current?.setHot(null);
    d.moved = true;
    d.x = e.clientX;
    d.y = e.clientY;
    scene?.orbitBy(dx, dy);
  };
  const onUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d && !d.moved && d.dir) look(scene, d.dir);
    else if (e.pointerType === "mouse") hover(e);
  };

  const step = (to: keyof Omit<SquareOn, "face">) => square && look(scene, CUBE_FACES.find((f) => f.name === square[to])!.n);

  return (
    <div className="vp-cube" role="group" aria-label="View cube">
      <canvas
        ref={canvas}
        className="vc-canvas"
        aria-hidden="true"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => (drag.current = null)}
        onPointerLeave={() => !drag.current && cube.current?.setHot(null)}
      />
      {/* the faces for a screen reader, which cannot see the canvas */}
      {CUBE_FACES.map((f) => (
        <button key={f.name} className="sr-only" tabIndex={-1} onClick={() => look(scene, f.n)}>
          Look from the {f.name}
        </button>
      ))}
      <button className="vc-home" onClick={() => (scene?.takeCamera(), requestCamera("iso"))} data-tip="Home view (1)" data-tip-pos="right" aria-label="Home view">
        <Icon.Home size={12} />
      </button>
      {square &&
        (["up", "right", "down", "left"] as const).map((s) => (
          <button key={s} className={`vc-step ${s}`} onClick={() => step(s)} data-tip={`Turn to the ${square[s]}`} data-tip-pos="right" aria-label={`Turn to the ${square[s]} view`}>
            <svg viewBox="0 0 10 6" width="10" height="6" aria-hidden="true">
              <path d="M1 5.5 5 1l4 4.5z" fill="currentColor" />
            </svg>
          </button>
        ))}
    </div>
  );
}
