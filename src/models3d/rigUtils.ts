import * as THREE from 'three';
import { Spring1D, Spring3D, clamp, mix } from '../keyboard3d';

export interface BoneRig {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  axisPitchFwd: THREE.Vector3;
  axisYaw: THREE.Vector3;
  axisRoll: THREE.Vector3;
}

export interface EyeRig {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  axisRight: THREE.Vector3;
  axisUp: THREE.Vector3;
}

export interface EyeLook {
  rig: BoneRig;
  /** Bone-local scale axis best aligned with the character's up axis */
  scaleIdx: 0 | 1 | 2;
  /** +1 = character L (screen-right), -1 = character R (screen-left) */
  side: 1 | -1;
}

export interface ArmChain {
  /** +1 = screen-right arm (character L), -1 = screen-left arm (character R) */
  side: 1 | -1;
  upper: THREE.Object3D;
  fore: THREE.Object3D;
  hand: THREE.Object3D;
  upperRest: THREE.Quaternion;
  foreRest: THREE.Quaternion;
  handRest: THREE.Quaternion;
  lenA: number;
  lenB: number;
  shoulderLocal: THREE.Vector3;
  wrist: Spring3D;
  press: Spring1D;
  hasWrist: boolean;
  /** Optional bone-local unit vector pointing from wrist toward fingertips (defaults to +Y). */
  handFingerLocal?: THREE.Vector3;
  /** Optional bone-local unit vector pointing outward from the back of the hand. */
  handBackLocal?: THREE.Vector3;
  /** Optional max reach fraction of (lenA + lenB) to prevent straight-locked elbows (default 0.992). */
  maxReachFrac?: number;
  /**
   * Optional bone-local elbow hinge axis (`upperDir_local × foreDir_local`, e.g. `(0, 0, -1)` for Bip001).
   * When set, `upper` is twist-aligned to the IK bend plane so `fore` bends as a pure 1-DOF hinge.
   */
  elbowHingeLocal?: THREE.Vector3;
  /** Optional bone-local unit vector along `upper` toward `fore` (defaults to +Y). */
  upperAxisLocal?: THREE.Vector3;
  /** Optional bind-pose quaternion of `fore` used with `elbowHingeLocal`. */
  foreBindQuat?: THREE.Quaternion;
}

/**
 * Generalized multi-bone Bezier ribbon chain (usable for twintails, cat tails, ribbons, etc.).
 */
export interface RibbonChain {
  /** +1 = screen-right, -1 = screen-left (or 0 for centered tail) */
  side: 1 | -1;
  bones: THREE.Object3D[];
  restQuats: THREE.Quaternion[];
  lens: number[];
  totalLen: number;
  tip: Spring3D;
  wrapBlend: Spring1D;
  strikeBlend: Spring1D;
  press: Spring1D;
  initialized: boolean;
}

const HAIR_SAMPLES = 28;
const CAM_REF = new THREE.Vector3(0, 0.42, 0.91).normalize();
const UP = new THREE.Vector3(0, 1, 0);

const TMP_Q1 = new THREE.Quaternion();
const TMP_Q2 = new THREE.Quaternion();
const TMP_Q3 = new THREE.Quaternion();
const TMP_M4 = new THREE.Matrix4();
const TMP_M4_B = new THREE.Matrix4();
const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_V3 = new THREE.Vector3();
const TMP_V4 = new THREE.Vector3();
const TMP_V5 = new THREE.Vector3();
const TMP_V6 = new THREE.Vector3();
const TMP_V7 = new THREE.Vector3();
const TMP_V8 = new THREE.Vector3();
const TMP_V9 = new THREE.Vector3();
const TMP_V10 = new THREE.Vector3();
const TMP_ANCESTORS: THREE.Object3D[] = [];

const TMP_BEZ_P0 = new THREE.Vector3();
const TMP_BEZ_C1 = new THREE.Vector3();
const TMP_BEZ_C2 = new THREE.Vector3();
const TMP_BEZ_P3 = new THREE.Vector3();
const TMP_BEZ_PTS = Array.from({ length: HAIR_SAMPLES + 1 }, () => new THREE.Vector3());
const TMP_BEZ_CUM = new Float64Array(HAIR_SAMPLES + 1);

export function evalCubicBezier(
  p0: THREE.Vector3,
  c1: THREE.Vector3,
  c2: THREE.Vector3,
  p3: THREE.Vector3,
  t: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const u = 1 - t;
  return out
    .set(0, 0, 0)
    .addScaledVector(p0, u * u * u)
    .addScaledVector(c1, 3 * u * u * t)
    .addScaledVector(c2, 3 * u * t * t)
    .addScaledVector(p3, t * t * t);
}

export function findBoneByPrefix(root: THREE.Object3D, prefix: string): THREE.Object3D | null {
  const normPrefix = prefix.replace(/\./g, '');
  let found: THREE.Object3D | null = null;
  root.traverse((obj) => {
    if (found) return;
    const normName = obj.name.replace(/\./g, '');
    if (normName === normPrefix || normName.startsWith(normPrefix + '_')) {
      found = obj;
    }
  });
  return found;
}

export function makeEyeRig(bone: THREE.Object3D | null, charRoot: THREE.Object3D): EyeRig | null {
  if (!bone || !bone.parent) return null;
  charRoot.updateWorldMatrix(true, false);
  bone.parent.updateWorldMatrix(true, false);
  const p0 = charRoot.localToWorld(new THREE.Vector3(0, 0, 0));
  const px = charRoot.localToWorld(new THREE.Vector3(1, 0, 0));
  const py = charRoot.localToWorld(new THREE.Vector3(0, 1, 0));
  const l0 = bone.parent.worldToLocal(p0.clone());
  return {
    bone,
    restPos: bone.position.clone(),
    axisRight: bone.parent.worldToLocal(px.clone()).sub(l0),
    axisUp: bone.parent.worldToLocal(py.clone()).sub(l0),
  };
}

export function makeBoneRig(bone: THREE.Object3D | null, charRoot: THREE.Object3D): BoneRig | null {
  if (!bone) return null;
  bone.updateWorldMatrix(true, false);
  charRoot.updateWorldMatrix(true, false);

  const charWorldQ = charRoot.getWorldQuaternion(new THREE.Quaternion());
  const boneWorldQ = bone.getWorldQuaternion(new THREE.Quaternion());
  const charToBoneQ = charWorldQ.clone().invert().multiply(boneWorldQ).invert();

  return {
    bone,
    restQuat: bone.quaternion.clone(),
    axisPitchFwd: new THREE.Vector3(-1, 0, 0).applyQuaternion(charToBoneQ).normalize(),
    axisYaw: new THREE.Vector3(0, 1, 0).applyQuaternion(charToBoneQ).normalize(),
    axisRoll: new THREE.Vector3(0, 0, 1).applyQuaternion(charToBoneQ).normalize(),
  };
}

export function makeEyeLook(bone: THREE.Object3D | null, charRoot: THREE.Object3D, side: 1 | -1): EyeLook | null {
  const rig = makeBoneRig(bone, charRoot);
  if (!rig) return null;
  const up = rig.axisYaw;
  const ax = Math.abs(up.x);
  const ay = Math.abs(up.y);
  const az = Math.abs(up.z);
  const scaleIdx: 0 | 1 | 2 = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
  return { rig, scaleIdx, side };
}

export function applyBoneAngles(rig: BoneRig | null, pitch: number, yaw: number, roll: number): void {
  if (!rig) return;
  TMP_Q1.setFromAxisAngle(rig.axisPitchFwd, pitch);
  TMP_Q2.setFromAxisAngle(rig.axisYaw, yaw);
  TMP_Q3.setFromAxisAngle(rig.axisRoll, roll);
  rig.bone.quaternion.copy(rig.restQuat).multiply(TMP_Q1).multiply(TMP_Q2).multiply(TMP_Q3);
}

export function updateBoneMatrixWorldSelf(obj: THREE.Object3D): void {
  obj.updateMatrix();
  if (obj.parent === null) {
    obj.matrixWorld.copy(obj.matrix);
  } else {
    obj.matrixWorld.multiplyMatrices(obj.parent.matrixWorld, obj.matrix);
  }
}

export function updateAncestorChainWorld(leaf: THREE.Object3D, stopAt: THREE.Object3D): void {
  TMP_ANCESTORS.length = 0;
  let cur: THREE.Object3D | null = leaf;
  while (cur && cur !== stopAt) {
    TMP_ANCESTORS.push(cur);
    cur = cur.parent;
  }
  updateBoneMatrixWorldSelf(stopAt);
  for (let i = TMP_ANCESTORS.length - 1; i >= 0; i--) {
    updateBoneMatrixWorldSelf(TMP_ANCESTORS[i]);
  }
  TMP_ANCESTORS.length = 0;
}

export function swingBoneWorld(
  bone: THREE.Object3D,
  from: THREE.Vector3,
  to: THREE.Vector3,
  nextBone?: THREE.Object3D,
): void {
  if (from.lengthSq() < 1e-12 || to.lengthSq() < 1e-12) return;
  const delta = TMP_Q1.setFromUnitVectors(TMP_V4.copy(from).normalize(), TMP_V5.copy(to).normalize());
  const boneWorld = bone.getWorldQuaternion(TMP_Q2);
  const parentWorld = bone.parent ? bone.parent.getWorldQuaternion(TMP_Q3) : TMP_Q3.identity();
  bone.quaternion.copy(parentWorld.invert().multiply(delta.multiply(boneWorld)));
  updateBoneMatrixWorldSelf(bone);
  if (nextBone) updateBoneMatrixWorldSelf(nextBone);
}

export function solveTwoBoneIK(
  arm: ArmChain,
  wristTarget: THREE.Vector3,
  pole: THREE.Vector3,
  fingerDir: THREE.Vector3,
  handBackDir?: THREE.Vector3,
): void {
  arm.upper.quaternion.copy(arm.upperRest);
  arm.fore.quaternion.copy(arm.foreRest);
  arm.hand.quaternion.copy(arm.handRest);
  updateBoneMatrixWorldSelf(arm.upper);
  updateBoneMatrixWorldSelf(arm.fore);
  updateBoneMatrixWorldSelf(arm.hand);

  const S = arm.upper.getWorldPosition(TMP_V1);
  const a = arm.lenA;
  const b = arm.lenB;

  const toT = TMP_V2.copy(wristTarget).sub(S);
  const rawDist = toT.length();
  const dist = clamp(rawDist, Math.abs(a - b) + 1e-4, (a + b) * (arm.maxReachFrac ?? 0.992));
  const dir = toT.multiplyScalar(1 / Math.max(rawDist, 1e-6));
  const T = TMP_V3.copy(S).addScaledVector(dir, dist);

  const bend = TMP_V6.copy(pole).addScaledVector(dir, -pole.dot(dir));
  if (bend.lengthSq() < 1e-8) bend.set(0, -1, 0);
  bend.normalize();

  const cosA = clamp((a * a + dist * dist - b * b) / (2 * a * dist), -1, 1);
  const sinA = Math.sqrt(1 - cosA * cosA);
  const elbowGoal = TMP_V7.copy(S).addScaledVector(dir, a * cosA).addScaledVector(bend, a * sinA);

  if (arm.elbowHingeLocal) {
    // Twist-align `upper` to the IK bend plane so `fore` bends purely around its anatomical hinge axis
    const Uw = TMP_V8.copy(elbowGoal).sub(S).normalize();
    const Hw = TMP_V9.crossVectors(bend, dir);
    if (Hw.lengthSq() < 1e-8) Hw.set(0, 0, -1);
    else Hw.normalize();
    const Sw = TMP_V10.crossVectors(Uw, Hw).normalize();
    const mWorld = TMP_M4.makeBasis(Uw, Hw, Sw);

    const Ul = TMP_V4.copy(arm.upperAxisLocal ?? UP).normalize();
    const Hl = TMP_V5.copy(arm.elbowHingeLocal).addScaledVector(Ul, -arm.elbowHingeLocal.dot(Ul)).normalize();
    const Sl = TMP_V6.crossVectors(Ul, Hl).normalize();
    const mLocalT = TMP_M4_B.makeBasis(Ul, Hl, Sl).transpose();
    mWorld.multiply(mLocalT);

    TMP_Q1.setFromRotationMatrix(mWorld);
    const parentQ = arm.upper.parent ? arm.upper.parent.getWorldQuaternion(TMP_Q2) : TMP_Q2.identity();
    arm.upper.quaternion.copy(parentQ.invert().multiply(TMP_Q1));
    if (arm.foreBindQuat) arm.fore.quaternion.copy(arm.foreBindQuat);
    updateBoneMatrixWorldSelf(arm.upper);
    updateBoneMatrixWorldSelf(arm.fore);
    updateBoneMatrixWorldSelf(arm.hand);
  } else {
    const E0 = arm.fore.getWorldPosition(TMP_V8);
    swingBoneWorld(arm.upper, E0.sub(S), TMP_V9.copy(elbowGoal).sub(S), arm.fore);
  }

  const E1 = arm.fore.getWorldPosition(TMP_V8);
  const W1 = arm.hand.getWorldPosition(TMP_V9);
  swingBoneWorld(arm.fore, W1.sub(E1), TMP_V10.copy(T).sub(E1), arm.hand);

  if (handBackDir) {
    if (arm.handFingerLocal && arm.handBackLocal) {
      // Exact basis alignment for any rig: maps (handFingerLocal, handBackLocal) -> (fingerDir, handBackDir)
      const Fw = TMP_V8.copy(fingerDir).normalize();
      const Bw = TMP_V9.copy(handBackDir).addScaledVector(Fw, -handBackDir.dot(Fw));
      if (Bw.lengthSq() < 1e-6) Bw.set(0, 1, 0);
      else Bw.normalize();
      const Sw = TMP_V10.crossVectors(Fw, Bw).normalize();
      const mWorld = TMP_M4.makeBasis(Fw, Bw, Sw);

      const Fl = TMP_V1.copy(arm.handFingerLocal).normalize();
      const Bl = TMP_V2.copy(arm.handBackLocal).addScaledVector(Fl, -arm.handBackLocal.dot(Fl)).normalize();
      const Sl = TMP_V3.crossVectors(Fl, Bl).normalize();
      const mLocalT = TMP_M4_B.makeBasis(Fl, Bl, Sl).transpose();
      mWorld.multiply(mLocalT);

      TMP_Q1.setFromRotationMatrix(mWorld);
      const parentQ = arm.hand.parent ? arm.hand.parent.getWorldQuaternion(TMP_Q2) : TMP_Q2.identity();
      arm.hand.quaternion.copy(parentQ.invert().multiply(TMP_Q1));
      updateBoneMatrixWorldSelf(arm.hand);
    } else {
      // Orient hand so local +Y = fingerDir and local -X (back of hand) = handBackDir (orthogonalized)
      const Yw = TMP_V8.copy(fingerDir).normalize();
      const backOrtho = TMP_V9.copy(handBackDir).addScaledVector(Yw, -handBackDir.dot(Yw));
      if (backOrtho.lengthSq() < 1e-6) backOrtho.set(0, 1, 0);
      else backOrtho.normalize();
      const Xw = backOrtho.negate();
      const Zw = TMP_V10.crossVectors(Xw, Yw).normalize();
      TMP_M4.makeBasis(Xw, Yw, Zw);
      TMP_Q1.setFromRotationMatrix(TMP_M4);
      const parentQ = arm.hand.parent ? arm.hand.parent.getWorldQuaternion(TMP_Q2) : TMP_Q2.identity();
      arm.hand.quaternion.copy(parentQ.invert().multiply(TMP_Q1));
      updateBoneMatrixWorldSelf(arm.hand);
    }
  } else {
    const handQ = arm.hand.getWorldQuaternion(TMP_Q2);
    const curFinger = TMP_V8.copy(arm.handFingerLocal ?? UP).applyQuaternion(handQ);
    swingBoneWorld(arm.hand, curFinger, fingerDir);
  }
}

export interface RibbonSleepRest {
  /** Blend factor 0..1 for resting flat on the keyboard surface while sleeping. */
  amt: number;
  /** World-space Y of the keyboard keytop surface (at `surfaceZ`) plus hair half-thickness. */
  surfaceY: number;
  /** Reference world-space Z where `surfaceY` is measured. */
  surfaceZ: number;
  /** Keyboard forward tilt slope (dY/dZ, negative since front +Z is slightly lower). */
  surfaceSlopeZ: number;
}

/**
 * Twist-free camera-facing 3D Bezier ribbon solver (zero bone scaling, single-pass 3D).
 */
export function solveBezierRibbon(
  chain: RibbonChain,
  tipGoal: THREE.Vector3,
  wrapAmt: number,
  strikeAmt: number,
  pressAmt: number,
  elapsed: number,
  phase: number,
  sleepRest?: RibbonSleepRest,
): void {
  const { bones, lens, totalLen, side } = chain;
  for (const b of bones) b.scale.set(1, 1, 1);
  bones[0].updateWorldMatrix(true, false);

  const P0 = bones[0].getWorldPosition(TMP_BEZ_P0);
  const C1 = TMP_BEZ_C1;
  const C2 = TMP_BEZ_C2;
  const P3 = TMP_BEZ_P3;

  const sleepAmt = sleepRest ? clamp(sleepRest.amt, 0, 1) : 0;
  const planeYAt = (z: number): number =>
    sleepRest ? sleepRest.surfaceY + (z - sleepRest.surfaceZ) * sleepRest.surfaceSlopeZ : -Infinity;

  const idleAmt = Math.max(0, 1 - Math.max(wrapAmt, strikeAmt)) * (1 - sleepAmt);
  const swayX = Math.sin(elapsed * 2.1 + phase) * 0.035 * idleAmt;
  const swayY = Math.cos(elapsed * 2.7 + phase * 0.8) * 0.028 * idleAmt;

  const buildControls = (slack: number): void => {
    P3.set(
      tipGoal.x + wrapAmt * (0.075 + pressAmt * 0.015),
      tipGoal.y + wrapAmt * (0.01 - pressAmt * 0.028) + strikeAmt * mix(0.035, 0.002, pressAmt),
      tipGoal.z + wrapAmt * 0.095,
    );
    if (sleepAmt > 0.001) {
      const minP3Y = planeYAt(P3.z);
      if (P3.y < minP3Y) P3.y = mix(P3.y, minP3Y, sleepAmt);
    }

    const activeAmt = Math.max(wrapAmt, strikeAmt);
    C1.set(
      P0.x + side * (mix(0.30, 0.18, activeAmt) + slack * 0.14) + swayX * 0.4,
      P0.y - mix(0.28 + slack * 0.22, 0.12 - strikeAmt * 0.18, activeAmt),
      P0.z + 0.12 + activeAmt * 0.06 + slack * 0.08,
    );

    const idleC2X = -side * (0.30 - slack * 0.08);
    const activeC2X = mix(side * (0.06 + slack * 0.12), -0.19 - slack * 0.16, wrapAmt);
    const c2OutX = mix(idleC2X, activeC2X, activeAmt);
    const idleC2Y = -0.26 - slack * 0.18;
    const activeC2Y =
      mix(0.20 + slack * 0.22, 0.08 + slack * 0.16 - pressAmt * 0.02, wrapAmt) + strikeAmt * 0.08;
    const c2LiftY = mix(idleC2Y, activeC2Y, activeAmt);
    const c2BackZ = mix(-0.08, -0.04, activeAmt);
    C2.set(tipGoal.x + c2OutX + swayX, tipGoal.y + c2LiftY + swayY, tipGoal.z + c2BackZ);

    if (sleepAmt > 0.001) {
      // Absorb excess hair length by letting the resting tip extend smoothly along the keyboard plane
      // (monotonic P0 -> C1 -> C2 -> P3 with zero backward fold/kink at the tip).
      P3.x += side * slack * 0.35 * sleepAmt;
      P3.z += slack * 0.28 * sleepAmt;
      const minP3Y = planeYAt(P3.z);
      if (P3.y < minP3Y) P3.y = mix(P3.y, minP3Y, sleepAmt);

      // Gravity drop straight down beside her head/arms onto the keyboard
      const sleepC1Z = mix(P0.z, P3.z, 0.32);
      const sleepC1FloorY = planeYAt(sleepC1Z);
      const sleepC1Y = sleepC1FloorY;
      const sleepC1X = P0.x + side * 0.05;
      C1.set(
        mix(C1.x, sleepC1X, sleepAmt),
        mix(C1.y, sleepC1Y, sleepAmt),
        mix(C1.z, sleepC1Z, sleepAmt),
      );

      // Smoothly sweep outward & forward across the keycaps strictly between C1 and P3
      const sleepC2Z = mix(sleepC1Z, P3.z, 0.85);
      const sleepC2Y = planeYAt(sleepC2Z);
      const sleepC2X = mix(sleepC1X, P3.x, 0.55);
      C2.set(
        mix(C2.x, sleepC2X, sleepAmt),
        mix(C2.y, sleepC2Y, sleepAmt),
        mix(C2.z, sleepC2Z, sleepAmt),
      );
    }
  };

  const measureArc = (slack: number): number => {
    buildControls(slack);
    let acc = 0;
    for (let i = 0; i <= HAIR_SAMPLES; i++) {
      const pt = evalCubicBezier(P0, C1, C2, P3, i / HAIR_SAMPLES, TMP_BEZ_PTS[i]);
      if (sleepAmt > 0.001) {
        const floorY = planeYAt(pt.z);
        if (pt.y < floorY) {
          pt.y = mix(pt.y, floorY, sleepAmt);
        }
      }
      if (i > 0) acc += pt.distanceTo(TMP_BEZ_PTS[i - 1]);
      TMP_BEZ_CUM[i] = acc;
    }
    return acc;
  };

  let lo = 0;
  let hi = mix(1.3, 1.8, sleepAmt);
  if (measureArc(0) < totalLen) {
    for (let it = 0; it < 7; it++) {
      const mid = (lo + hi) * 0.5;
      if (measureArc(mid) < totalLen) lo = mid;
      else hi = mid;
    }
  }
  const curveLen = measureArc((lo + hi) * 0.5);

  // Curve end tangent (fallback when a bone overshoots P3 on tight/fast curves)
  const endTan = TMP_V7.copy(TMP_BEZ_PTS[HAIR_SAMPLES]).sub(TMP_BEZ_PTS[HAIR_SAMPLES - 1]);
  if (endTan.lengthSq() < 1e-10) endTan.set(side * 0.4, -0.9, 0.1).normalize();
  else endTan.normalize();

  // Max bend per bone joint (~52°) so no segment/tip can ever snap backward or fold into a kink
  const MAX_BEND_COS = 0.615;
  const MAX_BEND_SIN = Math.sqrt(1 - MAX_BEND_COS * MAX_BEND_COS);
  const prevYw = TMP_V6;

  let sAcc = 0;
  for (let i = 0; i < bones.length; i++) {
    sAcc += lens[i];
    const sc = Math.min(sAcc, curveLen);
    let targetPt = P3;
    for (let k = 1; k <= HAIR_SAMPLES; k++) {
      if (TMP_BEZ_CUM[k] >= sc || k === HAIR_SAMPLES) {
        const segLen = Math.max(1e-6, TMP_BEZ_CUM[k] - TMP_BEZ_CUM[k - 1]);
        const f = clamp((sc - TMP_BEZ_CUM[k - 1]) / segLen, 0, 1);
        targetPt = TMP_V1.lerpVectors(TMP_BEZ_PTS[k - 1], TMP_BEZ_PTS[k], f);
        break;
      }
    }
    const jStart = bones[i].getWorldPosition(TMP_V2);
    const Yw = TMP_V3.copy(targetPt).sub(jStart);
    const distToTarget = Yw.length();
    const pastCurveEnd = sAcc > curveLen - 1e-4;
    if (distToTarget < 1e-5) {
      Yw.copy(i > 0 ? prevYw : endTan);
    } else {
      Yw.multiplyScalar(1 / distToTarget);
      // If the bone already overshot P3 (common when curveLen < totalLen on sharp/fast swings),
      // continue smoothly along the curve end tangent instead of snapping backward toward P3.
      if (pastCurveEnd && i > 0 && (distToTarget < lens[i] * 0.55 || Yw.dot(prevYw) < 0.25)) {
        Yw.copy(endTan);
      }
    }

    if (i > 0) {
      const dot = Yw.dot(prevYw);
      if (dot < MAX_BEND_COS) {
        TMP_V8.copy(Yw).addScaledVector(prevYw, -dot);
        if (TMP_V8.lengthSq() < 1e-8) {
          Yw.copy(prevYw);
        } else {
          TMP_V8.normalize();
          Yw.copy(prevYw).multiplyScalar(MAX_BEND_COS).addScaledVector(TMP_V8, MAX_BEND_SIN).normalize();
        }
      }
    }
    prevYw.copy(Yw);

    const Xw = TMP_V4.crossVectors(Yw, CAM_REF);
    if (Xw.lengthSq() < 1e-8) Xw.set(-1, 0, 0);
    else Xw.normalize();
    const Zw = TMP_V5.crossVectors(Xw, Yw).normalize();

    TMP_M4.makeBasis(Xw, Yw, Zw);
    TMP_Q1.setFromRotationMatrix(TMP_M4);
    const parentQ = bones[i].parent ? bones[i].parent!.getWorldQuaternion(TMP_Q2) : TMP_Q2.identity();
    bones[i].quaternion.copy(parentQ.invert().multiply(TMP_Q1));
    updateBoneMatrixWorldSelf(bones[i]);
    if (i + 1 < bones.length) updateBoneMatrixWorldSelf(bones[i + 1]);
  }
}

export function buildRibbonChain(
  scene: THREE.Object3D,
  bonePrefixes: string[],
  endNodePrefix: string | null,
  side: 1 | -1,
  fallbackEndOffset = new THREE.Vector3(0, 0.37, 0),
): RibbonChain | null {
  const bones: THREE.Object3D[] = [];
  for (const prefix of bonePrefixes) {
    const b = findBoneByPrefix(scene, prefix);
    if (!b) return null;
    bones.push(b);
  }
  let endNode = endNodePrefix ? findBoneByPrefix(scene, endNodePrefix) : null;
  if (!endNode) {
    endNode = new THREE.Object3D();
    endNode.position.copy(fallbackEndOffset);
    bones[bones.length - 1].add(endNode);
    bones[bones.length - 1].updateMatrixWorld(true);
  }
  const pts = [
    ...bones.map((b) => b.getWorldPosition(new THREE.Vector3())),
    endNode.getWorldPosition(new THREE.Vector3()),
  ];
  const lens = bones.map((_, i) => pts[i].distanceTo(pts[i + 1]));
  const totalLen = lens.reduce((a, b) => a + b, 0);
  return {
    side,
    bones,
    restQuats: bones.map((b) => b.quaternion.clone()),
    lens,
    totalLen,
    tip: new Spring3D(pts[pts.length - 1], 11.5, 0.82),
    wrapBlend: new Spring1D(0, 7.5, 0.85),
    strikeBlend: new Spring1D(0, 9.0, 0.82),
    press: new Spring1D(0, 16, 0.66),
    initialized: false,
  };
}
