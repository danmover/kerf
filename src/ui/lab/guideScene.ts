import * as T from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { useSettings } from "../../app/settings";
import { appearanceFor, processFinish } from "../viewport/render/appearance";
import { surfaceMaterial } from "../viewport/render/surface";
import { StudioEnvironments, dirFrom, fitShadowMap, lampsPastBoxes, lightingPreset, lookPreset } from "../viewport/render/studio";
import { meshOf } from "../../core/engine";
import type { Model } from "../../core/model";
import { xformMatrix } from "../../kernel/recipe";
import type { Approach } from "../../machine/insertion";
import type { GuideStep } from "../../machine/buildGuide";
import { WiringOverlay } from "../viewport/wiring/overlay";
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
  // Keep the same highlights as the workspace without starting another path
  // tracer. The light boxes already in the environment supply part of each lamp.
  const prefs = useSettings.getState();
  const set = lookPreset(lightingPreset(prefs.lighting), prefs.look);
  const env = new StudioEnvironments(renderer);
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.toneMappingExposure = set.exposure;
  const hdr = renderer.extensions.has("EXT_color_buffer_float") || renderer.extensions.has("EXT_color_buffer_half_float");
  if (hdr) {
    scene.environment = env.get(set);
    scene.environmentIntensity = set.envIntensity;
    scene.environmentRotation.z = T.MathUtils.degToRad(prefs.lightAngle);
  } else {
    scene.add(new T.HemisphereLight(0xeef5ff, 0x798faa, 1.8));
  }
  const rest = lampsPastBoxes(set);
  const lights = [set.key, ...(set.casters ?? [])].map((lamp, n) => {
    const intensity = n ? rest.casters[n - 1] : rest.key;
    const light = new T.DirectionalLight(lamp.color, hdr ? intensity : lamp.i);
    light.position.copy(dirFrom(lamp.az + prefs.lightAngle, lamp.el));
    scene.add(light, light.target);
    return light;
  });
  const key = lights[0];
  const surfaces = new Map<string, T.MeshPhysicalMaterial>();
  const geometries = new Map<string, T.BufferGeometry>();
  const obstruction = new T.MeshStandardMaterial({ color: 0xff9348, roughness: 0.6, side: T.DoubleSide });
  const focus = new T.MeshStandardMaterial({ color: 0x33cfc4, roughness: 0.38, metalness: 0.18, side: T.DoubleSide });
  // Keep occluding faces faint but give silhouettes a readable edge. In
  // orthographic space the camera looks down -Z everywhere in the frame.
  const ghost = new T.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    vertexShader: `varying vec3 vN;
      void main(){vN=normalMatrix*normal; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}`,
    fragmentShader: `varying vec3 vN;
      void main(){
        vec3 n = normalize(vN);
        float rim = 1.0-abs(n.z);
        gl_FragColor = vec4(vec3(.28,.46,.75)*(.78+.22*n.y), .062+.26*rim*rim);
        #include <colorspace_fragment>
      }`,
  });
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
    const a = appearanceFor(p.material, p.finish ?? processFinish(p.material, p.process?.id), p.color || "#8195b0");
    let original = surfaces.get(a.key);
    if (!original) {
      original = surfaceMaterial(a);
      // Inspection views need to read contacts through a clear cover. Avoid a
      // second refraction pass, which would displace the wire from its pin tag.
      if (a.transmission > 0) {
        original.transmission = 0;
        original.transparent = true;
        original.opacity = 0.23 + 0.55 * a.roughness;
        original.depthWrite = false;
      }
      if (!hdr) original.metalness *= 0.55;
      surfaces.set(a.key, original);
    }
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
  // Keep depth precision on small plugs and the two sides of thin plates.
  camera.near = span * 0.001;
  camera.far = span * 10;
  const centerOfModel = all.getCenter(v());
  for (const light of lights) {
    light.position.multiplyScalar(Math.max(span, 20) * 2).add(centerOfModel);
    light.target.position.copy(centerOfModel);
  }
  if (prefs.quality !== "draft" && (set.shadowStrength ?? 1) > 0) {
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.intensity = set.shadowStrength ?? 1;
    fitShadowMap(key.shadow, all.getSize(v()), set.key.el);
  }
  const harness = buildHarness(model);
  let overlay: WiringOverlay | undefined;
  const cable = new T.Group();
  scene.add(cable);
  const clearWires = () => {
    if (overlay) {
      scene.remove(overlay.object);
      overlay.dispose();
      overlay = undefined;
    }
    for (const o of cable.children)
      if (o instanceof T.Mesh) {
        o.geometry.dispose();
        o.material.dispose();
      }
    cable.clear();
  };
  const tags = new Map<HTMLElement, T.Vector3>();
  const draw = () => {
    renderer.render(scene, camera);
    let previous: DOMRect | undefined;
    const toolbar = canvas.parentElement?.querySelector<HTMLElement>(".kl-tools");
    const minimum = toolbar ? toolbar.offsetTop + toolbar.offsetHeight + 7 : 4;
    for (const [el, point] of tags) {
      const p = point.clone().project(camera);
      el.hidden = Math.abs(p.x) > 1 || Math.abs(p.y) > 1;
      const left = Math.max(4, Math.min(canvas.clientWidth - el.offsetWidth - 4, ((1 + p.x) * canvas.clientWidth) / 2 + 10));
      let top = Math.max(minimum, Math.min(canvas.clientHeight - el.offsetHeight - 4, ((1 - p.y) * canvas.clientHeight) / 2 - 14));
      if (previous && Math.abs(top - previous.y) < el.offsetHeight + 5 && left < previous.right + 5 && left + el.offsetWidth + 5 > previous.left)
        top = previous.bottom + el.offsetHeight + 6 < canvas.clientHeight ? previous.bottom + 5 : Math.max(minimum, previous.y - el.offsetHeight - 5);
      previous = new DOMRect(left, top, el.offsetWidth, el.offsetHeight);
      el.style.transform = "translate(" + left + "px," + top + "px)";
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
  const view = (
    i: number,
    transparent: boolean,
    overview: boolean,
    animate: boolean,
    path?: Approach | null,
    progress?: (t: number) => void,
    end?: number,
    labels?: HTMLElement[],
    highlight = false,
    holdCamera = false,
  ) => {
    tags.clear();
    labels?.forEach((el) => (el.hidden = true));
    let aim: T.Vector3 | undefined, facing: T.Vector3 | undefined;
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
      const ends = wire.ends.map((e) => new T.Vector3(...inFrame(e.frame, wire.wires.length === 1 ? contactX(e.spec, 0, 1) : 0, 0, 0)));
      for (const [n, e] of wire.ends.entries()) {
        hot.add(e.partId);
        if (!parts.has(e.partId)) missing = true;
        const tag = labels?.[n];
        if (tag) tags.set(tag, ends[n]);
        if (n === end) {
          aim = ends[n];
          facing = new T.Vector3(...e.frame.z);
        }
        const pin = new T.Mesh(
          new T.SphereGeometry(end === n ? Math.max(wire.d * 0.5, 0.48) : Math.max(wire.d * 0.88, span * 0.003), 16, 10),
          new T.MeshBasicMaterial({ color: n === 0 ? 0xffb954 : 0x92ddff, depthTest: false }),
        );
        pin.position.copy(ends[n]);
        pin.renderOrder = 5;
        bounds.expandByPoint(pin.position);
        cable.add(pin);
      }
      if (!runs?.has(row.id)) missing = true;
    }
    // Use the same plugs, sleeves, wires and moving loops as the live viewport.
    // The guide uses the assembly pose, so all follow transforms stay at identity.
    if (st.routes && st.harness && runs && step.wires.length) {
      const selected = new Set(step.wires.map((r) => r.id).filter((id) => runs.has(id)));
      const wires = st.harness.wires.filter((w) => selected.has(w.id));
      if (wires.length) {
        const plan = st.plan
          ? {
              ...st.plan,
              links: st.plan.links
                .filter((l) => l.wires.some((id) => selected.has(id)))
                .map((l) => ({ ...l, wires: l.wires.filter((id) => selected.has(id)) })),
            }
          : null;
        overlay = new WiringOverlay({ partGroup: () => undefined, requestRender: () => {} }, transparent ? "solid" : "model");
        overlay.set({ wires, sockets: st.harness.sockets.filter((s) => hot.has(s.partId)) }, st.routes, model.parts, undefined, plan);
        // Build just these plugs and cables before measuring the scene.
        for (const w of wires) overlay.wireBox(w.id);
        if (highlight) overlay.setTint(() => "#57ffed");
        overlay.tick();
        overlay.object.updateMatrixWorld(true);
        bounds.expandByObject(overlay.object);
        scene.add(overlay.object);
      }
    }
    const moving: { mesh: T.Mesh; home: T.Vector3 }[] = [];
    for (const [id, p] of parts) {
      p.mesh.visible = p.step <= i;
      p.mesh.position.copy(p.home);
      p.mesh.material = hot.has(id) ? (labels ? p.original : focus) : path?.blockers.includes(id) ? obstruction : transparent ? ghost : p.original;
      p.mesh.castShadow = !(p.mesh.material as T.Material).transparent;
      p.mesh.receiveShadow = p.mesh.castShadow;
      if (hot.has(id)) {
        bounds.union(p.box);
        if (step.phase === "Assemble") moving.push(p);
      }
    }
    renderer.shadowMap.needsUpdate = true;
    const move = step.move;
    const offset = move && path ? new T.Vector3(...move.dir).normalize().multiplyScalar(path.travel) : v();
    if (path) bounds.union(bounds.clone().translate(offset));
    if (overview || bounds.isEmpty()) bounds.union(all);
    if (!holdCamera) {
      const center = aim ?? bounds.getCenter(v());
      size = aim ? 38 : Math.max(bounds.getSize(v()).length(), span * 0.065);
      const direction = facing ? facing.multiplyScalar(1.8).add(new T.Vector3(0.37, -0.43, 0.42)) : camera.position.clone().sub(orbit.target);
      if (direction.length() < 1e-6) direction.set(1.1, -1.5, 0.98);
      orbit.target.copy(center);
      camera.position.copy(center).addScaledVector(direction.normalize(), span * 3);
      camera.zoom = 1;
      orbit.update();
    }
    const limit = path ? 1 - path.stop / path.travel : 1;
    const place = (t: number) => {
      for (const p of moving) p.mesh.position.copy(p.home).addScaledVector(offset, 1 - t);
      if (moving.length && path) renderer.shadowMap.needsUpdate = true;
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
    seek(t: number) {
      seek(t);
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      orbit.removeEventListener("change", draw);
      orbit.dispose();
      clearWires();
      for (const g of geometries.values()) g.dispose();
      for (const surface of surfaces.values()) surface.dispose();
      for (const light of lights) light.dispose();
      env.dispose();
      focus.dispose();
      obstruction.dispose();
      ghost.dispose();
      renderer.dispose();
    },
  };
}
