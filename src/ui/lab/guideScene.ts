import * as T from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { meshOf } from "../../core/engine";
import type { Model } from "../../core/model";
import { xformMatrix } from "../../kernel/recipe";
import type { Approach } from "../../machine/insertion";
import type { GuideStep } from "../../machine/buildGuide";
import { wireHex } from "../../machine/wiring";
import { buildHarness, contactX, inFrame } from "../../machine/harness/harness";
import { useHarness, routedRuns } from "../../machine/harness/runtime";

// Keep the live workspace's camera, selection and visibility untouched.
export function guideScene(canvas: HTMLCanvasElement, model: Model, steps: GuideStep[]) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  const scene = new T.Scene(),
    camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.001, 1e7);
  camera.up.set(0, 0, 1);
  const orbit = new OrbitControls(camera, canvas);
  const key = new T.DirectionalLight(0xfff4e5, 2.05),
    rim = new T.DirectionalLight(0x87bcff, 2.5);
  key.position.set(3, -5, 8);
  rim.position.set(-3, 5, 3);
  scene.add(key, rim, new T.HemisphereLight(0xeef5ff, 0x798faa, 1.8));
  const geometries = new Map<string, T.BufferGeometry>();
  const obstruction = new T.MeshStandardMaterial({ color: 0xff9348, roughness: 0.6, side: T.DoubleSide });
  const focus = new T.MeshStandardMaterial({ color: 0x33cfc4, roughness: 0.38, metalness: 0.18, side: T.DoubleSide });
  const ghost = new T.MeshStandardMaterial({ color: 0x9eb5db, roughness: 0.75, transparent: true, opacity: 0.22, depthWrite: false });
  const parts = new Map<string, { mesh: T.Mesh; home: T.Vector3; original: T.Material; step: number; box: T.Box3 }>();
  const order = new Map(steps.flatMap((s, i) => (s.phase === "Assemble" ? s.parts.map((id) => [id, i] as const) : [])));
  const all = new T.Box3();
  for (const p of model.parts) {
    if (!order.has(p.id)) continue;
    const data = meshOf(p.hash);
    if (!data) continue;
    let geo = geometries.get(p.hash);
    if (!geo) {
      geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.BufferAttribute(data.positions, 3));
      geo.setAttribute("normal", new T.BufferAttribute(data.normals, 3));
      geo.setIndex(new T.BufferAttribute(data.indices, 1));
      geo.computeBoundingBox();
      geometries.set(p.hash, geo);
    }
    const original = new T.MeshStandardMaterial({ color: p.color || "#8195b0", roughness: 0.58, metalness: 0.18, side: T.DoubleSide });
    const mesh = new T.Mesh(geo, original);
    mesh.applyMatrix4(new T.Matrix4().fromArray(xformMatrix(p.xf)));
    mesh.updateMatrixWorld();
    const box = geo.boundingBox!.clone().applyMatrix4(mesh.matrixWorld);
    all.union(box);
    parts.set(p.id, { mesh, home: mesh.position.clone(), original, step: order.get(p.id)!, box });
    scene.add(mesh);
  }
  const v = () => new T.Vector3();
  const span = Math.max(all.getSize(v()).length(), 1);
  const harness = buildHarness(model);
  const cable = new T.Group();
  scene.add(cable);
  const clearWires = () => {
    for (const o of cable.children)
      if (o instanceof T.Mesh) {
        o.geometry.dispose();
        o.material.dispose();
      }
    cable.clear();
  };
  const tags = new Map<HTMLElement,T.Vector3>();
  const draw = () => {
    renderer.render(scene, camera);
    for(const [el,point] of tags){
      const p=point.clone().project(camera);
      el.hidden=Math.abs(p.x)>1 || Math.abs(p.y)>1;
      const left = Math.max(4, Math.min(canvas.clientWidth-el.offsetWidth-4,(1+p.x)*canvas.clientWidth/2+10));
      const top = Math.max(4, Math.min(canvas.clientHeight-el.offsetHeight-4,(1-p.y)*canvas.clientHeight/2-14));
      el.style.transform="translate("+left+"px,"+top+"px)";
    }
  };
  orbit.addEventListener("change", draw);
  let width = 1,
    height = 1,
    size = span;
  function resize() {
    width = Math.max(canvas.parentElement!.clientWidth, 1);
    height = Math.max(canvas.parentElement!.clientHeight, 1);
    renderer.setSize(width, height);
    const half = size * 0.68 * Math.max(1, height / width);
    camera.left = (-half * width) / height;
    camera.right = -camera.left;
    camera.top = half;
    camera.bottom = -half;
    camera.updateProjectionMatrix();
    draw();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas.parentElement!);
  let frame = 0;
  let seek = (_t: number) => {};
  const view = (i: number, transparent: boolean, overview: boolean, animate: boolean, path?: Approach | null, progress?: (t: number) => void, end?:number, labels?:HTMLElement[]) => {
    tags.clear();
    labels?.forEach(el=>el.hidden=true);
    let aim:T.Vector3|undefined, facing:T.Vector3|undefined;
    cancelAnimationFrame(frame);
    clearWires();
    const step = steps[i],
      hot = new Set(step.parts);
    const bounds = new T.Box3();
    const st = useHarness.getState(),
      runs = routedRuns(model);
    let missing = false;
    for (const row of step.wires) {
      const wire = (runs && st.harness ? st.harness : harness).wires.find((w) => w.id === row.id);
      if (!wire) {
        missing = true;
        continue;
      }
      const ends = wire.ends.map((e) => new T.Vector3(...inFrame(e.frame,wire.wires.length===1 ? contactX(e.spec,0,1):0,0,0)));
      for (const [n, e] of wire.ends.entries()) {
        hot.add(e.partId);
        if(!parts.has(e.partId)) missing=true;
        const tag=labels?.[n];
        if(tag) tags.set(tag,ends[n]);
        if(n===end){aim=ends[n];facing=new T.Vector3(...e.frame.z);}
        const pin = new T.Mesh(
          new T.SphereGeometry(end===n ? Math.max(wire.d*.5,.48) : Math.max(wire.d * .88, span * 0.003), 16, 10),
          new T.MeshBasicMaterial({ color: n === 0 ? 0xffb954 : 0x92ddff, depthTest: false }),
        );
        pin.position.copy(ends[n]);
        pin.renderOrder = 5;
        bounds.expandByPoint(pin.position);
        cable.add(pin);
      }
      // Draw only routed geometry from this model. Endpoints remain visible
      // during routing or when the router cannot find a physical path.
      const route = runs?.has(row.id) ? st.routes?.get(row.id) : undefined;
      if (!route || route.straight || route.through || route.points.length < 2) {
        missing = true;
        continue;
      }
      const path = new T.CurvePath<T.Vector3>();
      const points = [ends[0], ...route.points.map((p) => new T.Vector3(...p)), ends[1]];
      points.forEach((p, n) => {
        bounds.expandByPoint(p);
        if (n && points[n - 1].distanceToSquared(p) > 1e-9) path.add(new T.LineCurve3(points[n - 1], p));
      });
      if (!path.curves.length) continue;
      const outline = new T.Mesh(
        new T.TubeGeometry(path, Math.max(80, points.length * 2), end!==undefined ? wire.d/2 : Math.max(wire.d * 0.55, span * 0.0016), 8, false),
        new T.MeshBasicMaterial({ color: wireHex(row.color), depthTest: false }),
      );
      outline.renderOrder = 4;
      cable.add(outline);
    }
    const moving: { mesh: T.Mesh; home: T.Vector3 }[] = [];
    for (const [id, p] of parts) {
      p.mesh.visible = p.step <= i;
      p.mesh.position.copy(p.home);
      p.mesh.material = hot.has(id) ? (labels ? p.original : focus) : path?.blockers.includes(id) ? obstruction : transparent ? ghost : p.original;
      if (hot.has(id)) {
        bounds.union(p.box);
        if (step.phase === "Assemble") moving.push(p);
      }
    }
    const move = step.move;
    const offset = move && path ? new T.Vector3(...move.dir).normalize().multiplyScalar(path.travel) : v();
    if (path) bounds.union(bounds.clone().translate(offset));
    if (overview || bounds.isEmpty()) bounds.union(all);
    const center = aim ?? bounds.getCenter(v());
    size = aim ? 38 : Math.max(bounds.getSize(v()).length(), span * 0.12);
    const direction = facing ? facing.multiplyScalar(1.8).add(new T.Vector3(.37,-.43,.42)) : camera.position.clone().sub(orbit.target);
    if (direction.length() < 1e-6) direction.set(1.1, -1.5, 0.98);
    orbit.target.copy(center);
    camera.position.copy(center).addScaledVector(direction.normalize(), span * 3);
    camera.zoom = 1;
    orbit.update();
    const limit = path ? 1 - path.stop / path.travel : 1;
    const place = (t: number) => {
      for (const p of moving) p.mesh.position.copy(p.home).addScaledVector(offset, 1 - t);
      progress?.(t);
      draw();
    };
    seek = (t) => {
      cancelAnimationFrame(frame);
      place(t);
    };
    resize();
    place(animate && path ? 0 : limit);
    if (animate && offset.lengthSq() && moving.length) {
      const start = performance.now();
      const tick = (now: number) => {
        const t = Math.max(0, Math.min(1, (now - start) / 1000));
        place(limit * t * t * (3 - 2 * t));
        if (t < 1) frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    }
    return missing;
  };
  return {
    view,
    seek(t: number) { seek(t); },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      orbit.removeEventListener("change", draw);
      orbit.dispose();
      clearWires();
      for (const g of geometries.values()) g.dispose();
      for (const p of parts.values()) p.original.dispose();
      focus.dispose();
      obstruction.dispose();
      ghost.dispose();
      renderer.dispose();
    },
  };
}
