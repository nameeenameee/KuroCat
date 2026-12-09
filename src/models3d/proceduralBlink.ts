import * as THREE from 'three';
import { clamp, mix } from '../keyboard3d';

export interface ProceduralBlinkRig {
  /** All skinned meshes that received synthesized `[blink, happy, pout]` morph targets. */
  meshes: THREE.SkinnedMesh[];
  /** Apply smooth eye closure & pout weights (`0..1` each). */
  setWeights(blink: number, happy: number, pout?: number): void;
}

interface EyeFrame {
  center: THREE.Vector3;
  /** Outward horizontal unit axis (points toward temple/ear for this eye). */
  outAxis: THREE.Vector3;
  /** Head-local up unit axis. */
  upAxis: THREE.Vector3;
  /** Head-local forward unit axis. */
  fwdAxis: THREE.Vector3;
}

interface RimPoint {
  vertIdx: number;
  u: number;
  v: number;
  w: number;
}

interface RimProfile {
  eye: EyeFrame;
  uMin: number;
  uMax: number;
  vInner: number;
  vOuter: number;
  wInner: number;
  wOuter: number;
  hUpper: number;
  dUpper: number;
  upper: RimPoint[];
  lower: RimPoint[];
}

const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_M1 = new THREE.Matrix4();
const TMP_SKIN = new THREE.Matrix4();
const TMP_FULL = new THREE.Matrix4();
const TMP_INV = new THREE.Matrix4();
const TMP_INV3 = new THREE.Matrix3();

function evalMeetTarget(
  profile: RimProfile,
  u: number,
  mode: 'blink' | 'happy',
): { vMeet: number; wMeet: number; vUpper: number; wUpper: number } {
  const span = Math.max(1e-4, profile.uMax - profile.uMin);
  const tRaw = (u - profile.uMin) / span;
  const t = clamp(tRaw, 0, 1);
  // Smooth C-infinity sine arch (0 at corners, 1 at center) — avoids any piecewise-linear kinks
  const arch = Math.sin(Math.PI * t);

  // Smooth corner-to-corner baseline (gently extrapolated for outer wing / inner tip)
  const tLine = clamp(tRaw, -0.15, 1.25);
  const vBase = mix(profile.vInner, profile.vOuter, tLine);
  const wBase = mix(profile.wInner, profile.wOuter, tLine);

  const vUpper = vBase + profile.hUpper * arch;
  const wUpper = wBase + profile.dUpper * arch;

  if (mode === 'happy') {
    // Cute gentle upward-curving (◠ ◠) smiling eye
    const vMeet = vBase - profile.hUpper * 0.08 + profile.hUpper * 0.24 * arch;
    const wMeet = wBase + (profile.dUpper + 0.008) * arch;
    return { vMeet, wMeet, vUpper, wUpper };
  }

  // Soft, nearly horizontal serene closed anime eye (gentle curve, not a deep V)
  const vMeet = vBase - profile.hUpper * 0.22 - profile.hUpper * 0.09 * arch;
  const wMeet = wBase + (profile.dUpper + 0.008) * arch;
  return { vMeet, wMeet, vUpper, wUpper };
}

function buildConnectedComponents(geometry: THREE.BufferGeometry): number[][] {
  const pos = geometry.attributes.position;
  const idx = geometry.index;
  if (!pos || !idx) return [];
  const n = pos.count;
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t);
    const b = idx.getX(t + 1);
    const c = idx.getX(t + 2);
    adj[a].push(b, c);
    adj[b].push(a, c);
    adj[c].push(a, b);
  }
  const visited = new Uint8Array(n);
  const comps: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    const stack = [i];
    const verts: number[] = [];
    while (stack.length > 0) {
      const u = stack.pop()!;
      verts.push(u);
      const neighbors = adj[u];
      for (let j = 0; j < neighbors.length; j++) {
        const w = neighbors[j];
        if (!visited[w]) {
          visited[w] = 1;
          stack.push(w);
        }
      }
    }
    comps.push(verts);
  }
  return comps;
}

function findBoundaryVerticesNearEye(
  mesh: THREE.SkinnedMesh,
  worldPositions: Float32Array,
  eye: EyeFrame,
  radius: number,
): RimPoint[] {
  const idx = mesh.geometry.index;
  if (!idx) return [];
  const r2 = radius * radius;
  const nearSet = new Set<number>();
  const vertCount = worldPositions.length / 3;
  for (let i = 0; i < vertCount; i++) {
    const dx = worldPositions[i * 3] - eye.center.x;
    const dy = worldPositions[i * 3 + 1] - eye.center.y;
    const dz = worldPositions[i * 3 + 2] - eye.center.z;
    if (dx * dx + dy * dy + dz * dz <= r2) {
      nearSet.add(i);
    }
  }
  if (nearSet.size < 8) return [];

  const edgeCounts = new Map<number, number>();
  for (let t = 0; t < idx.count; t += 3) {
    const a = idx.getX(t);
    const b = idx.getX(t + 1);
    const c = idx.getX(t + 2);
    if (!nearSet.has(a) && !nearSet.has(b) && !nearSet.has(c)) continue;
    const pairs: [number, number][] = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (let p = 0; p < 3; p++) {
      const u = Math.min(pairs[p][0], pairs[p][1]);
      const v = Math.max(pairs[p][0], pairs[p][1]);
      const key = u * 65536 + v;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }

  const boundarySet = new Set<number>();
  for (const [key, cnt] of edgeCounts.entries()) {
    if (cnt === 1) {
      const u = Math.floor(key / 65536);
      const v = key - u * 65536;
      if (nearSet.has(u)) boundarySet.add(u);
      if (nearSet.has(v)) boundarySet.add(v);
    }
  }

  const pts: RimPoint[] = [];
  for (const vi of boundarySet) {
    TMP_V1.set(
      worldPositions[vi * 3] - eye.center.x,
      worldPositions[vi * 3 + 1] - eye.center.y,
      worldPositions[vi * 3 + 2] - eye.center.z,
    );
    const u = TMP_V1.dot(eye.outAxis);
    const v = TMP_V1.dot(eye.upAxis);
    const w = TMP_V1.dot(eye.fwdAxis);
    if (w > 0.005 && Math.abs(u) < radius * 0.92 && Math.abs(v) < radius * 0.80) {
      pts.push({ vertIdx: vi, u, v, w });
    }
  }
  return pts;
}

function buildRimProfile(eye: EyeFrame, pts: RimPoint[]): RimProfile | null {
  if (pts.length < 8) return null;
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const p of pts) {
    if (p.u < uMin) uMin = p.u;
    if (p.u > uMax) uMax = p.u;
    if (p.v < vMin) vMin = p.v;
    if (p.v > vMax) vMax = p.v;
  }
  // Must genuinely encircle the eye vertically (upper & lower rims present)
  if (vMax < 0.025 || vMin > -0.025 || uMax - uMin < 0.06) return null;

  const upper = pts.filter((p) => p.v >= 0).sort((a, b) => a.u - b.u);
  const lower = pts.filter((p) => p.v < 0).sort((a, b) => a.u - b.u);
  if (upper.length < 3 || lower.length < 3) return null;

  const leftCorner = pts.reduce((best, p) => (p.u < best.u ? p : best), pts[0]);
  const rightCorner = pts.reduce((best, p) => (p.u > best.u ? p : best), pts[0]);
  if (upper[0].u > leftCorner.u + 1e-4) upper.unshift(leftCorner);
  if (upper[upper.length - 1].u < rightCorner.u - 1e-4) upper.push(rightCorner);
  if (lower[0].u > leftCorner.u + 1e-4) lower.unshift(leftCorner);
  if (lower[lower.length - 1].u < rightCorner.u - 1e-4) lower.push(rightCorner);

  // Average the two corner-adjacent vertices for stable, smooth corner baselines
  const innerVerts = pts.filter((p) => p.u <= uMin + (uMax - uMin) * 0.12);
  const outerVerts = pts.filter((p) => p.u >= uMax - (uMax - uMin) * 0.12);
  const vInner = innerVerts.reduce((s, p) => s + p.v, 0) / Math.max(1, innerVerts.length);
  const wInner = innerVerts.reduce((s, p) => s + p.w, 0) / Math.max(1, innerVerts.length);
  const vOuter = outerVerts.reduce((s, p) => s + p.v, 0) / Math.max(1, outerVerts.length);
  const wOuter = outerVerts.reduce((s, p) => s + p.w, 0) / Math.max(1, outerVerts.length);

  // Fit smooth upper-rim arch amplitude (hUpper, dUpper) relative to corner baseline
  let hUpper = 0.045;
  let dUpper = 0.015;
  let maxH = 0;
  let maxD = 0;
  for (const p of upper) {
    const t = clamp((p.u - uMin) / Math.max(1e-4, uMax - uMin), 0, 1);
    const s = Math.sin(Math.PI * t);
    if (s > 0.5) {
      const vb = mix(vInner, vOuter, t);
      const wb = mix(wInner, wOuter, t);
      maxH = Math.max(maxH, (p.v - vb) / s);
      maxD = Math.max(maxD, (p.w - wb) / s);
    }
  }
  if (maxH > 0.01) hUpper = maxH;
  if (maxD > 0.002) dUpper = maxD;

  return { eye, uMin, uMax, vInner, vOuter, wInner, wOuter, hUpper, dUpper, upper, lower };
}

function computeMeshWorldPositions(mesh: THREE.SkinnedMesh): Float32Array {
  mesh.skeleton.update();
  const pos = mesh.geometry.attributes.position;
  const out = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    TMP_V1.fromBufferAttribute(pos, i);
    mesh.applyBoneTransform(i, TMP_V1).applyMatrix4(mesh.matrixWorld);
    out[i * 3] = TMP_V1.x;
    out[i * 3 + 1] = TMP_V1.y;
    out[i * 3 + 2] = TMP_V1.z;
  }
  return out;
}

function writeWorldDeltaToBindBuffer(
  mesh: THREE.SkinnedMesh,
  vertIdx: number,
  worldDelta: THREE.Vector3,
  outBuffer: Float32Array,
): void {
  const si = mesh.geometry.attributes.skinIndex;
  const sw = mesh.geometry.attributes.skinWeight;
  if (!si || !sw) return;

  TMP_SKIN.elements.fill(0);
  const bones = mesh.skeleton.bones;
  const inverses = mesh.skeleton.boneInverses;
  for (let k = 0; k < 4; k++) {
    const w = sw.getComponent(vertIdx, k);
    if (w <= 0) continue;
    const bi = si.getComponent(vertIdx, k);
    TMP_M1.multiplyMatrices(bones[bi].matrixWorld, inverses[bi]);
    for (let e = 0; e < 16; e++) {
      TMP_SKIN.elements[e] += TMP_M1.elements[e] * w;
    }
  }
  TMP_FULL.multiplyMatrices(mesh.matrixWorld, mesh.bindMatrixInverse)
    .multiply(TMP_SKIN)
    .multiply(mesh.bindMatrix);
  TMP_INV.copy(TMP_FULL).invert();
  TMP_INV3.setFromMatrix4(TMP_INV);
  TMP_V2.copy(worldDelta).applyMatrix3(TMP_INV3);

  outBuffer[vertIdx * 3] = TMP_V2.x;
  outBuffer[vertIdx * 3 + 1] = TMP_V2.y;
  outBuffer[vertIdx * 3 + 2] = TMP_V2.z;
}

/**
 * Synthesizes real GPU morph targets (`[blink, happy]`) directly onto eye-socket
 * skin, sculpted 3D eyelashes, white sclera, and outline meshes at load time.
 *
 * Returns `null` if the model does not have open eye-socket boundary loops
 * (e.g., models with flat painted eyes), allowing the caller to fall back cleanly.
 */
export function buildProceduralBlinkRig(
  scene: THREE.Group,
  root: THREE.Object3D,
  eyeLRaw: THREE.Object3D | null,
  eyeRRaw: THREE.Object3D | null,
  irisMeshes: THREE.Mesh[],
): ProceduralBlinkRig | null {
  if (!eyeLRaw || !eyeRRaw) return null;

  root.updateMatrixWorld(true);
  const eL = eyeLRaw.getWorldPosition(new THREE.Vector3());
  const eR = eyeRRaw.getWorldPosition(new THREE.Vector3());
  const eyeDist = eL.distanceTo(eR);
  if (eyeDist < 0.05) return null;

  const rightAxis = eL.clone().sub(eR).normalize();
  const rootFwd = new THREE.Vector3(0, 0, 1).applyQuaternion(root.getWorldQuaternion(new THREE.Quaternion()));
  const upAxis = new THREE.Vector3().crossVectors(rootFwd, rightAxis).normalize();
  const fwdAxis = new THREE.Vector3().crossVectors(rightAxis, upAxis).normalize();

  const eyeFrames: EyeFrame[] = [
    { center: eL, outAxis: rightAxis.clone(), upAxis, fwdAxis },
    { center: eR, outAxis: rightAxis.clone().negate(), upAxis, fwdAxis },
  ];

  const irisSet = new Set<THREE.Object3D>(irisMeshes);
  const socketRadius = eyeDist * 0.44;
  const candidateMeshes: Array<{
    mesh: THREE.SkinnedMesh;
    worldPos: Float32Array;
    profiles: Array<RimProfile | null>;
  }> = [];

  scene.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.skeleton || irisSet.has(sm)) return;
    const pos = sm.geometry?.attributes?.position;
    if (!pos || !sm.geometry.index) return;

    const worldPos = computeMeshWorldPositions(sm);
    const profiles = eyeFrames.map((eye) => {
      const pts = findBoundaryVerticesNearEye(sm, worldPos, eye, socketRadius);
      return buildRimProfile(eye, pts);
    });
    if (profiles[0] && profiles[1]) {
      candidateMeshes.push({ mesh: sm, worldPos, profiles });
    }
  });

  if (candidateMeshes.length === 0) return null;

  // Prefer the skin/face mesh as the authoritative socket rim profile
  const primary =
    candidateMeshes.find((c) => /skin|face|head/i.test((c.mesh.material as THREE.Material)?.name ?? '')) ??
    candidateMeshes[0];
  const refProfiles: [RimProfile, RimProfile] = [primary.profiles[0]!, primary.profiles[1]!];

  const morphedMeshes: THREE.SkinnedMesh[] = [];
  const deltaWorld = new THREE.Vector3();

  const attachMorphs = (
    mesh: THREE.SkinnedMesh,
    blinkDeltas: Float32Array,
    happyDeltas: Float32Array,
    poutDeltas: Float32Array,
  ): void => {
    const geom = mesh.geometry;
    geom.morphTargetsRelative = true;
    delete geom.morphAttributes.normal;
    geom.morphAttributes.position = [
      new THREE.BufferAttribute(blinkDeltas, 3),
      new THREE.BufferAttribute(happyDeltas, 3),
      new THREE.BufferAttribute(poutDeltas, 3),
    ];
    mesh.updateMorphTargets();
    if (mesh.morphTargetInfluences) {
      mesh.morphTargetInfluences[0] = 0;
      mesh.morphTargetInfluences[1] = 0;
      mesh.morphTargetInfluences[2] = 0;
    }
    morphedMeshes.push(mesh);
  };

  // Shared head-local reference frame for procedural mouth & brow pout morphs
  const eyeMid = new THREE.Vector3()
    .addVectors(refProfiles[0].eye.center, refProfiles[1].eye.center)
    .multiplyScalar(0.5);
  const faceRight = new THREE.Vector3()
    .subVectors(refProfiles[0].eye.center, refProfiles[1].eye.center)
    .normalize();
  const faceUp = refProfiles[0].eye.upAxis.clone();
  const faceFwd = refProfiles[0].eye.fwdAxis.clone();
  // Center between the mouth row (-0.416) and upper-lip row (-0.293) so both rows shift together
  // without vertically stretching or blurring the painted mouth texture, while keeping the chin untouched!
  const mouthCenterV = -0.355 * eyeDist;
  const mouthHalfW = 0.22 * eyeDist;
  const mouthHalfH = 0.12 * eyeDist;

  // Process every non-iris SkinnedMesh on the head:
  // 1. Socket rim meshes (Skin, Outline) -> seal upper & lower boundary loops cleanly along vMeet
  // 2. Small isolated eye-region components:
  //    - Sclera (spans below center, sits inside socket) -> collapse cleanly behind vMeet
  //    - 3D Upper Eyelashes (sits along upper rim) -> ride the exact upper rim down into closed/happy curve
  //    - 3D Eyebrows (sits above eyes) -> slant into cute `> <` pout brows in morph target 2
  // 3. Lower-face mouth region on Skin/Outline -> smoothly warp painted smile into a cute `:<` pout!
  const allCandidateMap = new Map(candidateMeshes.map((c) => [c.mesh, c]));

  scene.traverse((obj) => {
    const sm = obj as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.skeleton || irisSet.has(sm)) return;
    const pos = sm.geometry?.attributes?.position;
    if (!pos || !sm.geometry.index) return;

    const cached = allCandidateMap.get(sm);
    const worldPos = cached ? cached.worldPos : computeMeshWorldPositions(sm);
    const blinkBuf = new Float32Array(pos.count * 3);
    const happyBuf = new Float32Array(pos.count * 3);
    const poutBuf = new Float32Array(pos.count * 3);
    let touched = false;

    // Step A: Check for small isolated connected components sitting on the left/right eyes & eyebrows
    // (sculpted 3D eyelashes, white sclera cups, and 3D sculpted eyebrows)
    const comps = buildConnectedComponents(sm.geometry);
    const handledVerts = new Uint8Array(pos.count);

    for (const comp of comps) {
      if (comp.length < 4 || comp.length > 140) continue;

      // Check if this small component is a 3D sculpted eyebrow sitting directly above eyeL or eyeR
      if (comp.length <= 24) {
        let browEyeIdx = -1;
        for (let ei = 0; ei < 2; ei++) {
          const eye = refProfiles[ei].eye;
          let insideBrow = 0;
          for (const vi of comp) {
            TMP_V1.set(
              worldPos[vi * 3] - eye.center.x,
              worldPos[vi * 3 + 1] - eye.center.y,
              worldPos[vi * 3 + 2] - eye.center.z,
            );
            const u = TMP_V1.dot(eye.outAxis);
            const v = TMP_V1.dot(eye.upAxis);
            const w = TMP_V1.dot(eye.fwdAxis);
            if (
              Math.abs(u) < eyeDist * 0.45 &&
              v > eyeDist * 0.26 &&
              v < eyeDist * 0.65 &&
              w > eyeDist * 0.02
            ) {
              insideBrow++;
            }
          }
          if (insideBrow >= comp.length * 0.85) {
            browEyeIdx = ei;
            break;
          }
        }
        if (browEyeIdx >= 0) {
          const eye = refProfiles[browEyeIdx].eye;
          let uMin = Infinity;
          let uMax = -Infinity;
          for (const vi of comp) {
            TMP_V1.set(
              worldPos[vi * 3] - eye.center.x,
              worldPos[vi * 3 + 1] - eye.center.y,
              worldPos[vi * 3 + 2] - eye.center.z,
            );
            const u = TMP_V1.dot(eye.outAxis);
            if (u < uMin) uMin = u;
            if (u > uMax) uMax = u;
          }
          const uSpan = Math.max(1e-4, uMax - uMin);
          for (const vi of comp) {
            TMP_V1.set(
              worldPos[vi * 3] - eye.center.x,
              worldPos[vi * 3 + 1] - eye.center.y,
              worldPos[vi * 3 + 2] - eye.center.z,
            );
            const u = TMP_V1.dot(eye.outAxis);
            const t = clamp((u - uMin) / uSpan, 0, 1);
            // Slant inner corner down & outer corner slightly up into cute `> <` pout brows
            const dv = mix(-0.075 * eyeDist, 0.045 * eyeDist, t);
            deltaWorld.set(0, 0, 0).addScaledVector(eye.upAxis, dv);
            writeWorldDeltaToBindBuffer(sm, vi, deltaWorld, poutBuf);
          }
          touched = true;
          continue;
        }
      }
      // Determine if this entire small component belongs to eyeL or eyeR
      let bestEyeIdx = -1;
      for (let ei = 0; ei < 2; ei++) {
        const eye = refProfiles[ei].eye;
        let inside = 0;
        for (const vi of comp) {
          const dx = worldPos[vi * 3] - eye.center.x;
          const dy = worldPos[vi * 3 + 1] - eye.center.y;
          const dz = worldPos[vi * 3 + 2] - eye.center.z;
          if (dx * dx + dy * dy + dz * dz < (socketRadius * 1.25) ** 2) {
            inside++;
          }
        }
        if (inside >= comp.length * 0.85) {
          bestEyeIdx = ei;
          break;
        }
      }
      if (bestEyeIdx < 0) continue;

      const profile = refProfiles[bestEyeIdx];
      const eye = profile.eye;
      let minV = Infinity;
      let maxV = -Infinity;
      for (const vi of comp) {
        TMP_V1.set(
          worldPos[vi * 3] - eye.center.x,
          worldPos[vi * 3 + 1] - eye.center.y,
          worldPos[vi * 3 + 2] - eye.center.z,
        );
        const v = TMP_V1.dot(eye.upAxis);
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }

      // Distinguish white sclera (extends well into lower eye socket, minV < -0.04)
      // from 3D sculpted upper eyelashes (sits around upper rim, minV >= -0.04)
      const isSclera = minV < -0.04;

      for (const vi of comp) {
        handledVerts[vi] = 1;
        TMP_V1.set(
          worldPos[vi * 3] - eye.center.x,
          worldPos[vi * 3 + 1] - eye.center.y,
          worldPos[vi * 3 + 2] - eye.center.z,
        );
        const u = TMP_V1.dot(eye.outAxis);
        const v = TMP_V1.dot(eye.upAxis);
        const w = TMP_V1.dot(eye.fwdAxis);

        for (const mode of ['blink', 'happy'] as const) {
          const tgt = evalMeetTarget(profile, u, mode);
          let dv: number;
          let dw: number;
          if (isSclera) {
            // Collapse sclera cleanly behind the sealed eyelid seam
            dv = tgt.vMeet - v;
            dw = tgt.wMeet - 0.012 - w;
          } else {
            // 3D sculpted upper eyelashes follow the smooth analytic lid curve with gentle thickness compression
            const relV = v - tgt.vUpper;
            const relW = w - tgt.wUpper;
            const targetV = tgt.vMeet + relV * (mode === 'blink' ? 0.52 : 0.68);
            const targetW = tgt.wMeet + Math.max(0.002, relW * 0.75);
            dv = targetV - v;
            dw = targetW - w;
          }
          deltaWorld
            .set(0, 0, 0)
            .addScaledVector(eye.upAxis, dv)
            .addScaledVector(eye.fwdAxis, dw);
          writeWorldDeltaToBindBuffer(sm, vi, deltaWorld, mode === 'blink' ? blinkBuf : happyBuf);
        }
        touched = true;
      }
    }

    // Step B: For face skin & outline meshes with eye-socket boundary loops,
    // seal the upper and lower boundary loop vertices tightly together along vMeet!
    if (cached) {
      for (let ei = 0; ei < 2; ei++) {
        const ownProfile = cached.profiles[ei];
        const refProfile = refProfiles[ei];
        if (!ownProfile) continue;
        const eye = refProfile.eye;
        const isOutline = /outline/i.test((sm.material as THREE.Material)?.name ?? '');
        const rimVerts = new Map<number, RimPoint>();
        for (const p of ownProfile.upper) rimVerts.set(p.vertIdx, p);
        for (const p of ownProfile.lower) rimVerts.set(p.vertIdx, p);

        for (const p of rimVerts.values()) {
          if (handledVerts[p.vertIdx]) continue;
          handledVerts[p.vertIdx] = 1;
          for (const mode of ['blink', 'happy'] as const) {
            const tgt = evalMeetTarget(refProfile, p.u, mode);
            const dv = tgt.vMeet - p.v;
            const dw = tgt.wMeet - p.w - (isOutline ? 0.002 : 0);
            deltaWorld
              .set(0, 0, 0)
              .addScaledVector(eye.upAxis, dv)
              .addScaledVector(eye.fwdAxis, dw);
            writeWorldDeltaToBindBuffer(sm, p.vertIdx, deltaWorld, mode === 'blink' ? blinkBuf : happyBuf);
          }
          touched = true;
        }
      }

      // Step C: Smoothly warp lower-face mouth vertices on Skin/Outline into a cute `:<` pout!
      for (let vi = 0; vi < pos.count; vi++) {
        if (handledVerts[vi]) continue;
        TMP_V1.set(
          worldPos[vi * 3] - eyeMid.x,
          worldPos[vi * 3 + 1] - eyeMid.y,
          worldPos[vi * 3 + 2] - eyeMid.z,
        );
        const w = TMP_V1.dot(faceFwd);
        if (w < eyeDist * 0.04) continue;
        const s = TMP_V1.dot(faceRight);
        const v = TMP_V1.dot(faceUp);
        // Keep chin (v < -0.48 * eyeDist) and eyes (v > -0.22 * eyeDist) completely untouched!
        if (v < -0.48 * eyeDist || v > -0.22 * eyeDist) continue;
        const nx = s / mouthHalfW;
        const ny = (v - mouthCenterV) / mouthHalfH;
        if (Math.abs(nx) > 1.8 || Math.abs(ny) > 1.6) continue;

        const env = Math.exp(-0.5 * (nx * nx * 0.95 + ny * ny * 1.4));
        if (env < 0.015) continue;

        // Center lifts up & corners pull down in the face tangent plane (zero Z-tilt -> crisp, unblurred texture!)
        const poutCurve = (1 - 2.3 * nx * nx) * Math.exp(-0.65 * nx * nx);
        const dv = poutCurve * 0.072 * eyeDist * env;
        const ds = -Math.sign(s) * Math.min(1, Math.abs(nx)) * 0.016 * eyeDist * env;
        deltaWorld
          .set(0, 0, 0)
          .addScaledVector(faceRight, ds)
          .addScaledVector(faceUp, dv);
        writeWorldDeltaToBindBuffer(sm, vi, deltaWorld, poutBuf);
        touched = true;
      }
    }

    if (touched) {
      attachMorphs(sm, blinkBuf, happyBuf, poutBuf);
    }
  });

  if (morphedMeshes.length === 0) return null;

  return {
    meshes: morphedMeshes,
    setWeights(blink: number, happy: number, pout = 0): void {
      const b = clamp(blink, 0, 1);
      const h = clamp(happy, 0, 1);
      const p = clamp(pout, 0, 1);
      for (let i = 0; i < morphedMeshes.length; i++) {
        const inf = morphedMeshes[i].morphTargetInfluences;
        if (inf && inf.length >= 3) {
          inf[0] = b;
          inf[1] = h;
          inf[2] = p;
        }
      }
    },
  };
}
