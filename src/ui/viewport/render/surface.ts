import * as THREE from "three";
import type { Appearance } from "./appearance";

/** Optical properties shared by the path tracer and the small assembly views.
 * Surface marks and coating maps are applied separately by the full renderer. */
export function surfaceMaterial(a: Appearance) {
  const m = new THREE.MeshPhysicalMaterial({ side: THREE.DoubleSide });
  m.color.set(a.color);
  m.metalness = a.metalness;
  m.roughness = a.roughness;
  m.clearcoat = a.clearcoat;
  m.clearcoatRoughness = a.clearcoatRoughness;
  m.sheen = a.sheen;
  m.sheenRoughness = a.sheenRoughness;
  m.sheenColor.set(a.color).lerp(new THREE.Color(1, 1, 1), 0.5);
  m.transmission = a.transmission;
  m.thickness = a.thickness;
  m.ior = a.ior;
  m.iridescence = a.iridescence;
  m.iridescenceIOR = 1.8;
  m.iridescenceThicknessRange = [180, 520];
  m.specularIntensity = a.specularIntensity;
  return m;
}
