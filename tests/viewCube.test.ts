// The view cube: every face, edge and corner looks from its own direction, each face reads the right way up when
// looked at square on, the pointer finds the cell under it, and the arrows beside it step round to the faces to
// either side.

import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { CUBE_FACES, behindCube, cellAt, cellDir, dirKey, dirName, faceFor, facesOnScreen, onScreen, squareOn, type V3 } from "../src/ui/viewport/viewCubeMath";

/** the camera's orientation looking at the origin from a direction, Z up, as the viewport's presets set it */
function cameraFrom(d: V3): THREE.Quaternion {
  const cam = new THREE.PerspectiveCamera();
  cam.up.set(0, 0, 1);
  const v = new THREE.Vector3(...d);
  if (Math.abs(v.normalize().z) > 0.99999) v.set(0, -0.0001, Math.sign(v.z));
  cam.position.copy(v.normalize().multiplyScalar(100));
  cam.lookAt(0, 0, 0);
  return cam.quaternion.clone();
}

const round = (v: THREE.Vector3): V3 => [Math.round(v.x) || 0, Math.round(v.y) || 0, Math.round(v.z) || 0];

describe("view cube", () => {
  it("looks from 26 directions: six faces, twelve edges, eight corners", () => {
    const seen = new Map<string, number>();
    for (const f of CUBE_FACES) for (const j of [-1, 0, 1]) for (const i of [-1, 0, 1]) seen.set(dirKey(cellDir(f, i, j)), (seen.get(dirKey(cellDir(f, i, j))) ?? 0) + 1);
    expect(seen.size).toBe(26);
    const counts = [...seen.values()].sort();
    expect(counts.filter((c) => c === 1)).toHaveLength(6);
    expect(counts.filter((c) => c === 2)).toHaveLength(12);
    expect(counts.filter((c) => c === 3)).toHaveLength(8);
    const front = CUBE_FACES.find((f) => f.name === "front")!;
    expect(cellDir(front, 0, 0)).toEqual([0, -1, 0]);
    // the front's top right corner looks from the top, front and right
    expect(cellDir(front, 1, -1)).toEqual([1, -1, 1]);
    expect(dirName([1, -1, 1])).toBe("top front right");
    expect(faceFor([0, 0, 1])).toBe("top");
    expect(faceFor([1, -1, 0])).toBeNull();
  });

  it("reads each face from outside unmirrored, and the right way up square on", () => {
    for (const f of CUBE_FACES) {
      // right, down and outward-into-the-screen make a right-handed set: the face is not drawn mirrored
      const u = new THREE.Vector3(...f.u),
        v = new THREE.Vector3(...f.v);
      expect(round(u.clone().cross(v)), f.name).toEqual(f.n.map((x) => -x || 0));
      // looked at from straight in front of it, the face fills the cube's square unturned, at its centre
      const shown = facesOnScreen(cameraFrom(f.n), 25).find((s) => s.face.name === f.name)!;
      expect(shown.facing, f.name).toBeCloseTo(1, 3);
      for (const [k, want] of [1, 0, 0, 1, 0, 0].entries()) expect(shown.m[k], `${f.name} [${k}]`).toBeCloseTo(want, k < 4 ? 3 : 1);
    }
  });

  it("turns with the camera: the iso view shows the front, right and top", () => {
    const q = cameraFrom([0.9, -1.25, 0.85]);
    expect(facesOnScreen(q, 25).filter((s) => s.facing > 0).map((s) => s.face.name).sort()).toEqual(["front", "right", "top"]);
    // the model's up is up the screen, and its right runs right
    const top = onScreen([0, 0, 25], q),
      right = onScreen([25, 0, 0], q);
    expect(top[1]).toBeLessThan(0);
    expect(right[0]).toBeGreaterThan(0);
  });

  it("finds the cell under the pointer, on whichever face shows there", () => {
    const iso = facesOnScreen(cameraFrom([0.9, -1.25, 0.85]), 25);
    // straight through the middle lands near the corner the three faces share
    const mid = cellAt(iso, 0, 0, 25, 11)!;
    expect(dirName(cellDir(mid.face, mid.i, mid.j))).toBe("top front right");
    // the middle of each face showing is that face, its edges' middles the edges
    for (const s of iso.filter((s) => s.facing > 0)) {
      const [, , , , e, f] = s.m;
      const at = cellAt(iso, e, f, 25, 11)!;
      expect(at.face.name).toBe(s.face.name);
      expect([at.i, at.j]).toEqual([0, 0]);
    }
    // square on to the front, its top edge's strip and its corner square
    const front = facesOnScreen(cameraFrom([0, -1, 0]), 25);
    expect(cellAt(front, 0, -20, 25, 11)).toMatchObject({ i: 0, j: -1 });
    expect(dirName(cellDir(cellAt(front, 0, -20, 25, 11)!.face, 0, -1))).toBe("top front");
    expect(cellAt(front, 20, 20, 25, 11)).toMatchObject({ i: 1, j: 1 });
    expect(cellAt(front, 30, 0, 25, 11)).toBeNull();
  });

  it("knows what the cube hides", () => {
    // from the front, what is right behind it is hidden; what is in front of it, or off to the side, is not
    const toViewer = new THREE.Vector3(0, -1, 0);
    expect(behindCube([0, 40, 0], toViewer, 25)).toBe(true);
    expect(behindCube([0, -40, 0], toViewer, 25)).toBe(false);
    expect(behindCube([40, 40, 0], toViewer, 25)).toBe(false);
    // the X letter, past the cube along X, is hidden only looking at the cube from beyond the far end
    const xTip: V3 = [41, -26.5, -26.5];
    expect(behindCube(xTip, new THREE.Vector3(...([0.9, -1.25, 0.85] as V3)).normalize(), 25)).toBe(false);
    expect(behindCube(xTip, new THREE.Vector3(-1, 0.15, 0.15).normalize(), 25)).toBe(true);
  });

  it("knows the face looked at square on, and the faces to step to", () => {
    expect(squareOn(cameraFrom([0, -1, 0]))).toEqual({ face: "front", right: "right", left: "left", up: "top", down: "bottom" });
    expect(squareOn(cameraFrom([1, 0, 0]))).toEqual({ face: "right", right: "back", left: "front", up: "top", down: "bottom" });
    // from the top, up the screen is the back
    expect(squareOn(cameraFrom([0, 0, 1]))).toEqual({ face: "top", right: "right", left: "left", up: "back", down: "front" });
    expect(squareOn(cameraFrom([0.9, -1.25, 0.85]))).toBeNull();
  });
});
