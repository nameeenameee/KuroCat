import * as THREE from 'three';
import { Spring1D, Spring3D, clamp, mix } from '../keyboard3d';
import { BaseModel3D, type BaseFrameContext } from './BaseModel3D';
import { buildProceduralBlinkRig, type ProceduralBlinkRig } from './proceduralBlink';
import {
  applyBoneAngles,
  findBoneByPrefix,
  makeBoneRig,
  makeEyeLook,
  makeEyeRig,
  solveTwoBoneIK,
  updateAncestorChainWorld,
  updateBoneMatrixWorldSelf,
  type ArmChain,
  type BoneRig,
  type EyeLook,
  type EyeRig,
} from './rigUtils';
import type {
  Character3DAccessoryFit,
  Character3DCafeState,
  Character3DFishingState,
} from '../customCharacterTypes';
import type {
  CustomModelDevice,
  CustomModelHitZone,
  CustomModelImpulse,
  CustomModelUpdateState,
  ProjectedCustomModelHitRegions,
} from './types';

export interface ArmGoalsResult {
  /** Target for screen-right arm (armL, character's left) */
  screenRightTarget: THREE.Vector3 | null;
  /** Target for screen-left arm (armR, character's right) */
  screenLeftTarget: THREE.Vector3 | null;
  screenRightPress: boolean;
  screenLeftPress: boolean;
  armDevice: CustomModelDevice;
}

export interface HumanoidBoneMap {
  head: string;
  chest: string;
  chestFallback?: string;
  eyeL: string;
  eyeR: string;
  spineLow: string;
  spineMid: string;
  shoulderL: string;
  shoulderLFallback?: string;
  shoulderR: string;
  shoulderRFallback?: string;
  upperArmL: string;
  forearmL: string;
  handL: string;
  upperArmR: string;
  forearmR: string;
  handR: string;
  thighL: string;
  thighR: string;
  shinL: string;
  shinR: string;
  irisBonePattern: RegExp;
  irisMeshPattern?: RegExp;
  eyelidScale?: number;
  eyelidForwardOffset?: number;
  eyelidYaw?: number;
  eyelidSkinColor?: number;
  eyelidLashColor?: number;
  eyeRange?: { x: number; y: number };
  headHit?: { offsetY: number; radius: number };
}

export const RIGIFY_BONE_MAP: HumanoidBoneMap = {
  head: 'DEF-spine.006',
  chest: 'DEF-spine.004',
  chestFallback: 'DEF-spine.003',
  eyeL: 'DEF-eye.L',
  eyeR: 'DEF-eye.R',
  spineLow: 'DEF-spine.002',
  spineMid: 'DEF-spine.003',
  shoulderL: 'DEF-shoulder.L',
  shoulderLFallback: 'ORG-shoulder.L',
  shoulderR: 'DEF-shoulder.R',
  shoulderRFallback: 'ORG-shoulder.R',
  upperArmL: 'DEF-upper_arm.L',
  forearmL: 'DEF-forearm.L',
  handL: 'DEF-hand.L',
  upperArmR: 'DEF-upper_arm.R',
  forearmR: 'DEF-forearm.R',
  handR: 'DEF-hand.R',
  thighL: 'DEF-thigh.L',
  thighR: 'DEF-thigh.R',
  shinL: 'DEF-shin.L',
  shinR: 'DEF-shin.R',
  irisBonePattern: /^DEF[-_]?eye/i,
};

function isDescendantOf(child: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = child.parent;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

const TMP_Q1 = new THREE.Quaternion();
const TMP_Q2 = new THREE.Quaternion();
const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_V3 = new THREE.Vector3();
const TMP_V4 = new THREE.Vector3();
const TMP_V5 = new THREE.Vector3();
const TMP_POLE = new THREE.Vector3();

interface EyeLidRig {
  root: THREE.Group;
  upperPivot: THREE.Group;
  lowerPivot: THREE.Group;
  closedLash: THREE.Mesh;
  happyLash: THREE.Mesh;
  topY: number;
  botY: number;
}

function makeCurvedEyelidCover(
  rx: number,
  topY: number,
  botY: number,
  fromBottom: boolean,
  curveX: number,
  curveY: number,
  material: THREE.Material,
): THREE.Mesh {
  const height = topY - botY;
  const geom = new THREE.PlaneGeometry(rx * 2, height, 12, 8);
  const pos = geom.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const ny = y / (height * 0.5);
    const widthTaper = Math.sqrt(Math.max(0.70, 1 - ny * ny * 0.18));
    const px = x * widthTaper;
    const py = fromBottom ? y + height * 0.5 : y - height * 0.5;
    const ey = fromBottom ? botY + py : topY + py;
    const pz = -(px * px * curveX + ey * ey * curveY);
    pos.setXYZ(i, px, py, pz);
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  const mesh = new THREE.Mesh(geom, material);
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * Shared humanoid rig layer extending `BaseModel3D`.
 *
 * Provides standard Rigify bone binding (head, eyes, closed eyelids, spine, shoulders,
 * two-bone IK arms, legs), full emotional/head/eye/leg animation, and hit-test helpers.
 *
 * Subclasses only need to add their own appendages (e.g. twintails, cat tail, or
 * floating magical items) and optionally override `armMode`, `resolveArmTargets`,
 * `onKeyDown`/`onKeyUp`, and `onUpdatePostHumanoid`.
 */
export abstract class HumanoidModel3D extends BaseModel3D {
  protected headBone: BoneRig | null = null;
  protected eyeL: EyeRig | null = null;
  protected eyeR: EyeRig | null = null;

  protected spineLow: BoneRig | null = null;
  protected spineMid: BoneRig | null = null;
  protected shoulderL: BoneRig | null = null;
  protected shoulderR: BoneRig | null = null;

  protected armL: ArmChain | null = null;
  protected armR: ArmChain | null = null;

  protected thighL: BoneRig | null = null;
  protected thighR: BoneRig | null = null;
  protected shinL: BoneRig | null = null;
  protected shinR: BoneRig | null = null;
  protected eyeLookL: EyeLook | null = null;
  protected eyeLookR: EyeLook | null = null;

  protected readonly irisMeshes: THREE.Mesh[] = [];
  protected proceduralBlink: ProceduralBlinkRig | null = null;
  protected readonly eyelidGroup = new THREE.Group();
  protected readonly eyeLidRigs: EyeLidRig[] = [];
  private accessoryFit: Character3DAccessoryFit | null = null;

  // Slightly under-damped head springs so quick turns overshoot & settle with weight
  protected readonly sHeadYaw = new Spring1D(0, 5.2, 0.66);
  protected readonly sHeadPitch = new Spring1D(0, 5.2, 0.62);
  protected readonly sEyeX = new Spring1D(0, 13, 0.88);
  protected readonly sEyeY = new Spring1D(0, 13, 0.88);
  protected readonly sLegSwing = new Spring1D(0, 2.0, 0.44);
  private smoothDragVelX = 0;
  protected readonly sFlail = new Spring1D(0, 2.6, 0.62);
  protected readonly sCrossArms = new Spring1D(0, 4.6, 0.68);
  protected readonly sEyeOpen = new Spring1D(1, 13, 0.84);
  protected readonly sHappyEye = new Spring1D(0, 11, 0.84);
  protected readonly sWave = new Spring1D(0, 3.0, 0.72);
  private nextBlinkAt = -1;
  private blinkStartAt = -100;
  private blinkDuration = 0.16;

  /**
   * Set to `'idle-only'` for characters that do not type with their own hands
   * (e.g. a mage using floating magical items), keeping arms relaxed/expressive.
   */
  protected armMode: 'ik' | 'idle-only' = 'ik';
  /** Outward X weight on the two-bone IK elbow pole during normal typing/mousing. */
  protected elbowOutBias = 0.65;
  /** Downward Y weight on the two-bone IK elbow pole during normal typing/mousing. */
  protected elbowDownBias = 0.62;
  /** Backward Z weight on the two-bone IK elbow pole during normal typing/mousing. */
  protected elbowBackBias = 0.72;
  /** Horizontal half-spread of crossed arms in front of chest. */
  protected crossArmSpread = 0.16;
  /** When true, an arm with no active IK target relaxes to its rest pose even while the other arm is active. */
  protected relaxUnusedArm = false;
  /** Multiplier for extra forward spine slump during sleep (lower keeps taller models from clipping into the keyboard). */
  protected sleepSpineLeanScale = 1.0;

  protected readonly goalL = new THREE.Vector3();
  protected readonly goalR = new THREE.Vector3();
  protected readonly fingerL = new THREE.Vector3();
  protected readonly fingerR = new THREE.Vector3();
  protected useHandBackOrientation = false;
  protected readonly handBackL = new THREE.Vector3(0, 1, 0.25);
  protected readonly handBackR = new THREE.Vector3(0, 1, 0.25);
  protected customPoleL: THREE.Vector3 | null = null;
  protected customPoleR: THREE.Vector3 | null = null;
  private readonly headGoalsScratch = { yaw: 0, pitch: 0, roll: 0 };
  private readonly ikBlendsScratch = { L: 0, R: 0 };
  protected pressDropY = 0.03;
  /** Downward wrist pitch added when a key/mouse button is pressed (override lower to keep wrists ergonomically level). */
  protected pressWristPitch = 0.35;
  private readonly fingerTmp = new THREE.Vector3();
  private readonly wristGoalTmp = new THREE.Vector3();
  private readonly tmpGpL = new THREE.Vector3();
  private readonly tmpGpR = new THREE.Vector3();
  private readonly tmpGpTail = new THREE.Vector3();
  private readonly armGoalsOut: ArmGoalsResult = {
    screenRightTarget: null,
    screenLeftTarget: null,
    screenRightPress: false,
    screenLeftPress: false,
    armDevice: 'keyboard',
  };

  private boneMapCache: HumanoidBoneMap = RIGIFY_BONE_MAP;

  protected getBoneMap(): HumanoidBoneMap {
    return RIGIFY_BONE_MAP;
  }

  protected override onSetupRig(scene: THREE.Group): void {
    const map = this.getBoneMap();
    this.boneMapCache = map;

    // Rig surgery: attach orphaned eye/shoulder bones to head/chest when not already parented there
    const headRaw = findBoneByPrefix(scene, map.head);
    const eyeLRaw = findBoneByPrefix(scene, map.eyeL);
    const eyeRRaw = findBoneByPrefix(scene, map.eyeR);
    if (headRaw) {
      if (eyeLRaw && !isDescendantOf(eyeLRaw, headRaw)) headRaw.attach(eyeLRaw);
      if (eyeRRaw && !isDescendantOf(eyeRRaw, headRaw)) headRaw.attach(eyeRRaw);
    }
    const chestRaw =
      findBoneByPrefix(scene, map.chest) ?? (map.chestFallback ? findBoneByPrefix(scene, map.chestFallback) : null);
    const shLFallback = map.shoulderLFallback ? findBoneByPrefix(scene, map.shoulderLFallback) : null;
    const shRFallback = map.shoulderRFallback ? findBoneByPrefix(scene, map.shoulderRFallback) : null;
    const shLPrimary = findBoneByPrefix(scene, map.shoulderL);
    const shRPrimary = findBoneByPrefix(scene, map.shoulderR);
    if (chestRaw) {
      if (shLFallback && !isDescendantOf(shLFallback, chestRaw)) chestRaw.attach(shLFallback);
      if (shRFallback && !isDescendantOf(shRFallback, chestRaw)) chestRaw.attach(shRFallback);
    }
    this.root.updateMatrixWorld(true);

    this.headBone = makeBoneRig(headRaw, this.root);
    if (headRaw) {
      const headWorld = headRaw.getWorldPosition(TMP_V1);
      const headInRoot = this.root.worldToLocal(headWorld.clone());
      this.headLocalY = Math.max(1.2, headInRoot.y + 0.18);
    }
    this.eyeL = makeEyeRig(eyeLRaw, this.root);
    this.eyeR = makeEyeRig(eyeRRaw, this.root);
    this.spineLow = makeBoneRig(findBoneByPrefix(scene, map.spineLow), this.root);
    this.spineMid = makeBoneRig(findBoneByPrefix(scene, map.spineMid), this.root);
    this.shoulderL = makeBoneRig(shLPrimary ?? shLFallback, this.root);
    this.shoulderR = makeBoneRig(shRPrimary ?? shRFallback, this.root);

    this.armL = this.makeArm(scene, 'L', 1, map);
    this.armR = this.makeArm(scene, 'R', -1, map);

    this.thighL = makeBoneRig(findBoneByPrefix(scene, map.thighL), this.root);
    this.thighR = makeBoneRig(findBoneByPrefix(scene, map.thighR), this.root);
    this.shinL = makeBoneRig(findBoneByPrefix(scene, map.shinL), this.root);
    this.shinR = makeBoneRig(findBoneByPrefix(scene, map.shinR), this.root);
    this.eyeLookL = makeEyeLook(eyeLRaw, this.root, 1);
    this.eyeLookR = makeEyeLook(eyeRRaw, this.root, -1);

    this.setupIrisAndEyelids(scene, headRaw, eyeLRaw, eyeRRaw, map);
    this.setupAccessoryMounts(headRaw, eyeLRaw, eyeRRaw, map);
    this.onSetupAppendages(scene);
  }

  private setupAccessoryMounts(
    headRaw: THREE.Object3D | null,
    eyeLRaw: THREE.Object3D | null,
    eyeRRaw: THREE.Object3D | null,
    map: HumanoidBoneMap,
  ): void {
    if (!headRaw) return;
    headRaw.updateMatrixWorld(true);
    const invHeadWorld = headRaw.matrixWorld.clone().invert();
    const rootQuat = this.root.getWorldQuaternion(new THREE.Quaternion());
    const headWorld = headRaw.getWorldPosition(new THREE.Vector3());

    let eyeMidX = headWorld.x;
    let eyeMidY = headWorld.y + 0.14;
    let eyeFrontZ = headWorld.z + 0.18;
    let eyeHalfX = 0.10;
    if (eyeLRaw && eyeRRaw) {
      const pL = eyeLRaw.getWorldPosition(new THREE.Vector3());
      const pR = eyeRRaw.getWorldPosition(new THREE.Vector3());
      eyeMidX = (pL.x + pR.x) * 0.5;
      eyeMidY = (pL.y + pR.y) * 0.5;
      eyeFrontZ = Math.max(pL.z, pR.z) + 0.04;
      eyeHalfX = Math.max(0.05, Math.abs(pL.x - pR.x) * 0.5);
    }

    const headRadius = map.headHit?.radius ?? 0.30;
    const crownSeatY = headWorld.y + (map.headHit?.offsetY ?? 0.20) + headRadius * 0.68 + this.crownSeatOffsetY;

    const attachAligned = (
      name: string,
      wx: number,
      wy: number,
      wz: number,
      scale: number,
    ): THREE.Group => {
      const mount = new THREE.Group();
      mount.name = name;
      const desiredWorld = new THREE.Matrix4().compose(
        new THREE.Vector3(wx, wy, wz),
        rootQuat,
        new THREE.Vector3(scale, scale, scale),
      );
      const localInHead = new THREE.Matrix4().multiplyMatrices(invHeadWorld, desiredWorld);
      localInHead.decompose(mount.position, mount.quaternion, mount.scale);
      headRaw.add(mount);
      return mount;
    };

    const hatScale = clamp(headRadius / 0.42, 0.48, 0.72);
    const headTopMount = attachAligned(
      'HumanoidHeadTopMount',
      eyeMidX,
      crownSeatY - 0.41 * hatScale,
      headWorld.z,
      hatScale,
    );

    const faceScale = clamp((eyeHalfX / 0.228) * 1.06, 0.50, 0.74);
    const faceMount = attachAligned(
      'HumanoidFaceMount',
      eyeMidX,
      eyeMidY - 0.105 * faceScale,
      eyeFrontZ + 0.02 - 0.545 * faceScale,
      faceScale,
    );

    this.accessoryFit = {
      headTopMount,
      faceMount,
      allowedSlots: ['headTop', 'face'],
    };
  }

  public override getAccessoryFit(): Character3DAccessoryFit | null {
    return this.loaded ? this.accessoryFit : null;
  }

  /** Extra torso/head offsets for Desktop 3D Cat Café mode (subclasses can tune per-model height). */
  protected cafeRootOffsetX = -0.18;
  protected cafeRootOffsetY = 0.22;
  protected cafeRootOffsetZ = -0.16;
  /** Vertical adjustment for headTop accessory mount (e.g. negative when tall cat ears inflate headHit). */
  protected crownSeatOffsetY = 0;

  public override updateFishingPose(fishing: Character3DFishingState): boolean {
    if (!this.loaded) return false;
    if (!fishing.active) {
      this.root.position.copy(this.basePos);
      this.root.rotation.set(0, 0, 0);
      this.root.scale.setScalar(1);
      this.root.updateMatrixWorld(true);
      return true;
    }

    const dt = clamp(fishing.dt, 0.001, 0.05);
    const t = fishing.elapsed;
    const privacy = clamp(fishing.privacyAmt, 0, 1);

    this.root.position.set(
      this.basePos.x + (fishing.rootPos.x - 0.02),
      this.basePos.y + fishing.rootPos.y + fishing.caughtHop * 0.20,
      this.basePos.z + fishing.rootPos.z,
    );
    this.root.rotation.copy(fishing.rootRot);
    this.root.scale.setScalar(fishing.rootScale);
    this.root.updateMatrixWorld(true);

    const leanF = clamp(fishing.leanZ * 0.45, -0.25, 0.28);
    const leanS = clamp(fishing.leanX * 0.45, -0.25, 0.25);
    applyBoneAngles(this.spineLow, leanF * 0.4, 0, -leanS * 0.35);
    applyBoneAngles(this.spineMid, leanF * 0.6, 0, -leanS * 0.45);
    applyBoneAngles(this.shoulderL, 0, 0, 0);
    applyBoneAngles(this.shoulderR, 0, 0, 0);

    const hopTuck = Math.max(0, fishing.caughtHop) * 0.35;
    applyBoneAngles(this.thighL, hopTuck, 0, 0);
    applyBoneAngles(this.thighR, hopTuck, 0, 0);
    applyBoneAngles(this.shinL, -hopTuck * 1.2, 0, 0);
    applyBoneAngles(this.shinR, -hopTuck * 1.2, 0, 0);

    let lookX = 0;
    let lookY = 0;
    if (this.headBone) {
      const headW = this.headBone.bone.getWorldPosition(TMP_V1);
      const dx = fishing.lookTargetWorld.x - headW.x;
      const dy = fishing.lookTargetWorld.y - headW.y;
      const dz = Math.max(0.4, fishing.lookTargetWorld.z - headW.z);
      lookX = clamp(Math.atan2(dx, dz) * 1.35, -1, 1);
      lookY = clamp(Math.atan2(dy, dz) * 1.35, -1, 1);
    }
    const yaw = this.sHeadYaw.step(lookX * 0.28 * (1 - privacy), dt);
    const pitch = this.sHeadPitch.step((-lookY * 0.20 - 0.06) * (1 - privacy) - privacy * 0.14, dt);
    const roll = -lookX * 0.06 * (1 - privacy) + (fishing.phase === 'caught' ? Math.sin(t * 7.5) * 0.06 : 0);
    applyBoneAngles(this.headBone, pitch, yaw, roll);
    if (this.headBone) {
      updateBoneMatrixWorldSelf(this.headBone.bone);
      this.headBone.bone.getWorldPosition(TMP_V1);
      this.root.worldToLocal(TMP_V1);
      this.fxAnchor.position.set(TMP_V1.x, TMP_V1.y + 0.14, TMP_V1.z + 0.06);
    }

    const eyeRangeX = this.boneMapCache.eyeRange?.x ?? 0.024;
    const eyeRangeY = this.boneMapCache.eyeRange?.y ?? 0.016;
    const ex = clamp(this.sEyeX.step(clamp(lookX * 0.018 * (1 - privacy), -0.022, 0.022), dt), -eyeRangeX, eyeRangeX);
    const ey = clamp(this.sEyeY.step(clamp(lookY * 0.014 * (1 - privacy), -0.015, 0.015), dt), -eyeRangeY, eyeRangeY);
    const eyeScaleY = clamp(this.sEyeOpen.step(1 - privacy * 0.96, dt), 0, 1);
    this.applyEyelidState(1 - eyeScaleY, 0, false);
    for (const [eye, look] of [
      [this.eyeL, this.eyeLookL],
      [this.eyeR, this.eyeLookR],
    ] as const) {
      if (!eye) continue;
      eye.bone.position.copy(eye.restPos).addScaledVector(eye.axisRight, ex).addScaledVector(eye.axisUp, ey);
      eye.bone.scale.set(1, 1, 1);
      if (look) {
        applyBoneAngles(look.rig, 0, 0, 0);
      }
    }

    // Screen-right arm (armL) -> rightHandWorld (rod grip); Screen-left arm (armR) -> leftHandWorld (reel crank)
    for (const [arm, target, finger] of [
      [this.armL, fishing.rightHandWorld, TMP_V3.set(-0.2, 0.15, 0.95).normalize()],
      [this.armR, fishing.leftHandWorld, TMP_V4.set(0.25, 0.15, 0.95).normalize()],
    ] as const) {
      if (!arm) continue;
      if (!arm.hasWrist) {
        arm.wrist.x.copy(target);
        arm.wrist.v.set(0, 0, 0);
        arm.hasWrist = true;
      }
      const w = arm.wrist.step(target, dt);
      const pole = TMP_POLE.set(arm.side * 0.65, -0.45, -0.55).normalize();
      const backDir = TMP_V2.set(arm.side * 0.65, 0.58, 0.48).normalize();
      solveTwoBoneIK(arm, w, pole, finger, backDir);
    }

    return true;
  }

  public override updateCafePose(cafe: Character3DCafeState): boolean {
    if (!this.loaded) return false;
    if (!cafe.active) {
      this.root.position.copy(this.basePos);
      this.root.rotation.set(0, 0, 0);
      this.root.scale.setScalar(1);
      this.root.updateMatrixWorld(true);
      return true;
    }

    const dt = clamp(cafe.dt, 0.001, 0.05);
    const t = cafe.elapsed;
    const privacy = clamp(cafe.privacyAmt, 0, 1);
    const sip = clamp(cafe.sipPulse, 0, 1);

    this.root.position.set(
      this.basePos.x + this.cafeRootOffsetX + (cafe.rootPos.x - 0.02),
      this.basePos.y + this.cafeRootOffsetY + cafe.rootPos.y + cafe.hopY * 0.45,
      this.basePos.z + this.cafeRootOffsetZ + (cafe.rootPos.z + 0.02),
    );
    this.root.rotation.copy(cafe.rootRot);
    this.root.scale.setScalar(cafe.rootScale);
    this.root.updateMatrixWorld(true);

    const leanF = clamp(cafe.leanZ * 0.85 + 0.06 - sip * 0.08, -0.16, 0.24);
    const leanS = clamp(cafe.leanX * 0.75, -0.22, 0.22);
    const cafeYaw = clamp(cafe.leanX * 0.55, -0.18, 0.18);
    applyBoneAngles(this.spineLow, leanF * 0.42, cafeYaw * 0.45, -leanS * 0.38);
    applyBoneAngles(this.spineMid, leanF * 0.58, cafeYaw * 0.55, -leanS * 0.48);
    applyBoneAngles(this.shoulderL, 0, 0, 0);
    applyBoneAngles(this.shoulderR, 0, 0, 0);
    // Natural seated stool posture behind the wooden café counter
    applyBoneAngles(this.thighL, 1.05, 0, 0.06);
    applyBoneAngles(this.thighR, 1.05, 0, -0.06);
    applyBoneAngles(this.shinL, -1.25, 0, 0);
    applyBoneAngles(this.shinR, -1.25, 0, 0);

    let lookX = 0;
    let lookY = 0;
    if (this.headBone) {
      updateBoneMatrixWorldSelf(this.headBone.bone);
      const headW = this.headBone.bone.getWorldPosition(TMP_V1);
      const dx = cafe.lookTargetWorld.x - headW.x;
      const dy = cafe.lookTargetWorld.y - headW.y;
      const dz = Math.max(0.45, cafe.lookTargetWorld.z - headW.z);
      lookX = clamp(Math.atan2(dx, dz) * 1.25, -1, 1);
      lookY = clamp(Math.atan2(dy, dz) * 1.25, -1, 1);
    }
    const yaw = this.sHeadYaw.step(lookX * 0.30 * (1 - privacy), dt);
    const pitchTarget =
      cafe.phase === 'sipping'
        ? (-0.06 - sip * 0.16) * (1 - privacy) - privacy * 0.14
        : (-lookY * 0.22 - 0.04) * (1 - privacy) - privacy * 0.14;
    const pitch = this.sHeadPitch.step(pitchTarget, dt);
    const roll =
      -lookX * 0.06 * (1 - privacy) +
      (cafe.happy ? Math.sin(t * 4.5) * 0.05 : Math.sin(t * 1.6) * 0.025) * (1 - privacy);
    applyBoneAngles(this.headBone, pitch, yaw, roll);
    if (this.headBone) {
      updateBoneMatrixWorldSelf(this.headBone.bone);
      this.headBone.bone.getWorldPosition(TMP_V1);
      this.root.worldToLocal(TMP_V1);
      this.fxAnchor.position.set(TMP_V1.x, TMP_V1.y + 0.16, TMP_V1.z + 0.06);
    }

    const eyeRangeX = this.boneMapCache.eyeRange?.x ?? 0.024;
    const eyeRangeY = this.boneMapCache.eyeRange?.y ?? 0.016;
    const ex = clamp(this.sEyeX.step(clamp(lookX * 0.018 * (1 - privacy), -0.022, 0.022), dt), -eyeRangeX, eyeRangeX);
    const ey = clamp(this.sEyeY.step(clamp(lookY * 0.014 * (1 - privacy), -0.015, 0.015), dt), -eyeRangeY, eyeRangeY);
    const happyAmt = (1 - privacy) * (cafe.happy || sip > 0.22 ? 1 : 0);
    const wantEyeOpen = privacy > 0.5 ? 0.04 : happyAmt > 0.5 ? 0.22 : 1.0;
    const eyeScaleY = clamp(this.sEyeOpen.step(wantEyeOpen, dt), 0, 1);
    this.applyEyelidState(1 - eyeScaleY, happyAmt, privacy > 0.5);
    for (const [eye, look] of [
      [this.eyeL, this.eyeLookL],
      [this.eyeR, this.eyeLookR],
    ] as const) {
      if (!eye) continue;
      eye.bone.position.copy(eye.restPos).addScaledVector(eye.axisRight, ex).addScaledVector(eye.axisUp, ey);
      eye.bone.scale.set(1, 1, 1);
      if (look) {
        applyBoneAngles(look.rig, 0, 0, 0);
      }
    }

    // Screen-right arm (armL) -> rightHandWorld; Screen-left arm (armR) -> leftHandWorld
    const fingerR = TMP_V3;
    const fingerL = TMP_V4;
    if (cafe.phase === 'sipping') {
      fingerR.set(-0.62, 0.10, 0.78).normalize();
      fingerL.set(0.62, 0.10, 0.78).normalize();
    } else if (cafe.phase === 'pouring') {
      fingerR.set(-0.45, -0.35, 0.82).normalize();
      fingerL.set(0.18, -0.58, 0.79).normalize();
    } else if (cafe.phase === 'frothing') {
      fingerR.set(-0.18, -0.58, 0.79).normalize();
      fingerL.set(0.45, -0.35, 0.82).normalize();
    } else {
      fingerR.set(-0.20, -0.52, 0.83).normalize();
      fingerL.set(0.20, -0.52, 0.83).normalize();
    }

    for (const [arm, target, finger, gripInward] of [
      [this.armL, cafe.rightHandWorld, fingerR, cafe.phase === 'sipping' || cafe.phase === 'pouring'],
      [this.armR, cafe.leftHandWorld, fingerL, cafe.phase === 'sipping' || cafe.phase === 'frothing'],
    ] as const) {
      if (!arm) continue;
      if (!arm.hasWrist) {
        arm.wrist.x.copy(target);
        arm.wrist.v.set(0, 0, 0);
        arm.hasWrist = true;
      }
      const w = arm.wrist.step(target, dt);
      const pole = TMP_POLE.set(arm.side * 0.65, -0.42, -0.56).normalize();
      const backDir = gripInward
        ? TMP_V2.set(arm.side * 0.78, 0.44, 0.44).normalize()
        : TMP_V2.set(arm.side * 0.18, 0.94, 0.28).normalize();
      solveTwoBoneIK(arm, w, pole, finger, backDir);
    }

    return true;
  }

  public override applySnapshotPose(pose: 'exhausted' | 'sleep' | 'happy'): (() => void) | null {
    if (!this.loaded) return null;

    const savedRootPos = this.root.position.clone();
    const savedRootRot = this.root.rotation.clone();
    const savedRootScale = this.root.scale.clone();

    const bonesToSave: THREE.Object3D[] = [];
    const pushRig = (r: BoneRig | null) => {
      if (r) bonesToSave.push(r.bone);
    };
    pushRig(this.spineLow);
    pushRig(this.spineMid);
    pushRig(this.headBone);
    pushRig(this.shoulderL);
    pushRig(this.shoulderR);
    pushRig(this.thighL);
    pushRig(this.thighR);
    pushRig(this.shinL);
    pushRig(this.shinR);
    if (this.eyeL) bonesToSave.push(this.eyeL.bone);
    if (this.eyeR) bonesToSave.push(this.eyeR.bone);
    for (const arm of [this.armL, this.armR]) {
      if (!arm) continue;
      bonesToSave.push(arm.upper, arm.fore, arm.hand);
    }

    const savedBones = bonesToSave.map((b) => ({
      bone: b,
      pos: b.position.clone(),
      quat: b.quaternion.clone(),
      scale: b.scale.clone(),
    }));
    const savedIrisVis = this.irisMeshes.map((m) => m.visible);
    const savedEyelidVis = this.eyelidGroup.visible;

    if (pose === 'exhausted' || pose === 'sleep') {
      const drop = pose === 'sleep' ? 0.14 : 0.10;
      this.root.position.y = savedRootPos.y - drop;
      this.root.position.z = savedRootPos.z + 0.06;
      applyBoneAngles(this.spineLow, 0.16, 0, pose === 'exhausted' ? 0.05 : -0.03);
      applyBoneAngles(this.spineMid, 0.22, 0, pose === 'exhausted' ? 0.06 : -0.04);
      applyBoneAngles(
        this.headBone,
        pose === 'sleep' ? 0.30 : 0.24,
        pose === 'sleep' ? 0.12 : -0.08,
        pose === 'sleep' ? 0.14 : -0.10,
      );
      this.applyEyelidState(0.96, 0, true);
    } else if (pose === 'happy') {
      this.root.position.y = savedRootPos.y + 0.05;
      applyBoneAngles(this.spineLow, -0.04, 0, 0.03);
      applyBoneAngles(this.spineMid, -0.05, 0, 0.04);
      applyBoneAngles(this.headBone, -0.06, 0.06, 0.10);
      this.applyEyelidState(0.82, 1.0, false);
    }
    this.root.updateMatrixWorld(true);

    return () => {
      this.root.position.copy(savedRootPos);
      this.root.rotation.copy(savedRootRot);
      this.root.scale.copy(savedRootScale);
      for (const s of savedBones) {
        s.bone.position.copy(s.pos);
        s.bone.quaternion.copy(s.quat);
        s.bone.scale.copy(s.scale);
      }
      for (let i = 0; i < this.irisMeshes.length; i++) {
        this.irisMeshes[i].visible = savedIrisVis[i];
      }
      this.eyelidGroup.visible = savedEyelidVis;
      this.applyEyelidState(0, 0, false);
      this.root.updateMatrixWorld(true);
    };
  }

  protected setupIrisAndEyelids(
    scene: THREE.Group,
    headRaw: THREE.Object3D | null,
    eyeLRaw: THREE.Object3D | null,
    eyeRRaw: THREE.Object3D | null,
    map: HumanoidBoneMap = this.boneMapCache,
  ): void {
    scene.traverse((obj) => {
      const sm = obj as THREE.SkinnedMesh;
      if (!sm.isSkinnedMesh) return;
      if (map.irisMeshPattern && map.irisMeshPattern.test(sm.name)) {
        this.irisMeshes.push(sm);
        return;
      }
      const skinIdx = sm.geometry?.attributes?.skinIndex;
      const skinWgt = sm.geometry?.attributes?.skinWeight;
      if (!sm.skeleton || !skinIdx) return;
      const bones = sm.skeleton.bones;
      let usesEye = false;
      for (let vi = 0; vi < Math.min(skinIdx.count, 16); vi++) {
        for (let k = 0; k < 4; k++) {
          if (skinWgt && skinWgt.getComponent(vi, k) <= 0.1) continue;
          const bn = bones[skinIdx.getComponent(vi, k)]?.name ?? '';
          if (map.irisBonePattern.test(bn)) {
            usesEye = true;
            break;
          }
        }
        if (usesEye) break;
      }
      if (usesEye) {
        this.irisMeshes.push(sm);
      }
    });

    this.proceduralBlink = buildProceduralBlinkRig(scene, this.root, eyeLRaw, eyeRRaw, this.irisMeshes);
    if (this.proceduralBlink) {
      return;
    }

    if (headRaw && (eyeLRaw || eyeRRaw)) {
      const lidMat = new THREE.MeshBasicMaterial({
        color: map.eyelidLashColor ?? 0x4a2626,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      const skinCoverMat = new THREE.MeshBasicMaterial({
        color: map.eyelidSkinColor ?? 0xfbe9df,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const rootQ = this.root.getWorldQuaternion(new THREE.Quaternion());
      const lidScale = map.eyelidScale ?? 1;
      const fwdDist = map.eyelidForwardOffset ?? 0.084;
      const eyelidYaw = map.eyelidYaw ?? 0.36;
      const fwdOffset = new THREE.Vector3(0, 0, fwdDist).applyQuaternion(rootQ);

      const topY = 0.082;
      const botY = -0.074;
      const rx = 0.104;
      const curveX = 1.6;
      const curveY = 0.35;

      const eyeEntries: Array<[THREE.Object3D | null, 1 | -1]> = [
        [eyeLRaw, 1],
        [eyeRRaw, -1],
      ];
      for (const [eyeRaw, side] of eyeEntries) {
        if (!eyeRaw) continue;
        const eyePair = new THREE.Group();

        const upperPivot = new THREE.Group();
        upperPivot.position.set(side * 0.012, topY, 0);
        upperPivot.add(makeCurvedEyelidCover(rx, topY, botY, false, curveX, curveY, skinCoverMat));
        eyePair.add(upperPivot);

        const lowerPivot = new THREE.Group();
        lowerPivot.position.set(side * 0.012, botY, 0);
        lowerPivot.add(makeCurvedEyelidCover(rx, topY, botY, true, curveX, curveY, skinCoverMat));
        lowerPivot.visible = false;
        eyePair.add(lowerPivot);

        const closedCurve = new THREE.QuadraticBezierCurve3(
          new THREE.Vector3(-0.068, 0.016, -0.008),
          new THREE.Vector3(0, -0.020, 0.006),
          new THREE.Vector3(0.068, 0.016, -0.008),
        );
        const closedLash = new THREE.Mesh(new THREE.TubeGeometry(closedCurve, 14, 0.0095, 6, false), lidMat);
        closedLash.position.set(0, -0.012, 0.005);
        closedLash.frustumCulled = false;
        eyePair.add(closedLash);

        const happyCurve = new THREE.QuadraticBezierCurve3(
          new THREE.Vector3(-0.064, -0.010, -0.008),
          new THREE.Vector3(0, 0.030, 0.006),
          new THREE.Vector3(0.064, -0.010, -0.008),
        );
        const happyLash = new THREE.Mesh(new THREE.TubeGeometry(happyCurve, 14, 0.0105, 6, false), lidMat);
        happyLash.position.set(0, 0.002, 0.005);
        happyLash.frustumCulled = false;
        happyLash.visible = false;
        eyePair.add(happyLash);

        const eyeWorld = eyeRaw.getWorldPosition(new THREE.Vector3()).add(fwdOffset);
        eyePair.position.copy(eyeWorld);
        const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), side * eyelidYaw);
        eyePair.quaternion.copy(rootQ).multiply(yawQ);
        eyePair.scale.setScalar(lidScale);
        this.eyelidGroup.add(eyePair);
        this.eyeLidRigs.push({
          root: eyePair,
          upperPivot,
          lowerPivot,
          closedLash,
          happyLash,
          topY,
          botY,
        });
      }
      headRaw.attach(this.eyelidGroup);
      this.eyelidGroup.visible = false;
    }
  }

  protected applyEyelidState(
    closeAmt: number,
    happyAmt: number,
    forceSleepStyle: boolean,
    poutAmt = 0,
  ): void {
    const close = clamp(closeAmt, 0, 1);
    if (this.proceduralBlink) {
      const happyBlend = forceSleepStyle ? 0 : clamp(happyAmt, 0, 1);
      this.proceduralBlink.setWeights(close * (1 - happyBlend), close * happyBlend, clamp(poutAmt, 0, 1));
      const hideIris = close > 0.86;
      for (const m of this.irisMeshes) {
        m.visible = !hideIris;
      }
      return;
    }

    const useHappy = !forceSleepStyle && happyAmt > 0.25;
    const visible = close > 0.015;
    this.eyelidGroup.visible = visible;
    const hideIris = close > 0.88;
    for (const m of this.irisMeshes) {
      m.visible = !hideIris;
    }
    if (!visible) return;

    for (const rig of this.eyeLidRigs) {
      if (useHappy) {
        // Upper and lower curved lids meet seamlessly in the middle for smiling (^ ^) eyes
        const halfClose = clamp(close * 0.56, 0.02, 0.58);
        rig.upperPivot.visible = true;
        rig.upperPivot.scale.y = halfClose;
        rig.lowerPivot.visible = true;
        rig.lowerPivot.scale.y = halfClose;
        rig.closedLash.visible = false;
        rig.happyLash.visible = close > 0.22;
        const lashT = clamp((close - 0.22) / 0.78, 0, 1);
        rig.happyLash.scale.set(mix(0.84, 1.0, lashT), mix(0.25, 1.0, lashT), 1);
        rig.happyLash.position.y = mix(-0.012, 0.004, lashT);
      } else {
        // Upper eyelid curtain descends smoothly from topY to botY, covering 100% of sclera
        rig.upperPivot.visible = true;
        rig.upperPivot.scale.y = clamp(close, 0.02, 1.0);
        rig.lowerPivot.visible = false;
        rig.closedLash.visible = true;
        rig.happyLash.visible = false;
        const curveT = clamp((close - 0.15) / 0.85, 0, 1);
        const lashScaleY = mix(0.22, 1.0, curveT);
        const lidBottomY = rig.topY - (rig.topY - rig.botY) * close;
        const lashCenterY = Math.max(lidBottomY + 0.004, -0.022);
        rig.closedLash.position.y = lashCenterY + 0.020 * lashScaleY;
        rig.closedLash.scale.set(mix(0.92, 1.0, curveT), lashScaleY, 1);
      }
    }
  }

  protected makeArm(
    scene: THREE.Object3D,
    s: 'L' | 'R',
    side: 1 | -1,
    map: HumanoidBoneMap = this.boneMapCache,
  ): ArmChain | null {
    const upper = findBoneByPrefix(scene, s === 'L' ? map.upperArmL : map.upperArmR);
    const fore = findBoneByPrefix(scene, s === 'L' ? map.forearmL : map.forearmR);
    const hand = findBoneByPrefix(scene, s === 'L' ? map.handL : map.handR);
    if (!upper || !fore || !hand) return null;
    const S = upper.getWorldPosition(new THREE.Vector3());
    const E = fore.getWorldPosition(new THREE.Vector3());
    const W = hand.getWorldPosition(new THREE.Vector3());
    return {
      side,
      upper,
      fore,
      hand,
      upperRest: upper.quaternion.clone(),
      foreRest: fore.quaternion.clone(),
      handRest: hand.quaternion.clone(),
      lenA: S.distanceTo(E),
      lenB: E.distanceTo(W),
      shoulderLocal: this.root.worldToLocal(S.clone()),
      wrist: new Spring3D(W, 8.5, 0.76),
      press: new Spring1D(0, 15, 0.64),
      hasWrist: false,
    };
  }

  protected override onImpulse(kind: CustomModelImpulse, dir: 1 | -1): void {
    switch (kind) {
      case 'pickup':
        this.sFlail.kick(5.0);
        this.sHeadPitch.kick(2.2);
        break;
      case 'land':
        this.sHeadPitch.kick(-2.6);
        break;
      case 'wakeAngry':
        this.sHeadPitch.kick(3.0);
        this.sHeadYaw.kick(dir * 2.4);
        break;
      case 'angry':
        this.sHeadYaw.kick(dir * 3.0);
        break;
      case 'fallAsleep':
        this.sHeadPitch.kick(-1.8);
        break;
    }
  }

  protected override onDozeStartle(): void {
    this.sHeadPitch.kick(1.35);
  }

  protected wristGoalFor(
    device: CustomModelDevice,
    contact: THREE.Vector3,
    side: 1 | -1,
    out: THREE.Vector3,
    fingerOut: THREE.Vector3,
  ): void {
    const inward = -side;
    if (device === 'gamepad') {
      out.set(contact.x - inward * 0.03, contact.y + 0.05, contact.z - 0.07);
      fingerOut.set(inward * 0.45, -0.45, 0.77).normalize();
    } else {
      out.set(contact.x, contact.y + 0.055, contact.z - 0.075);
      fingerOut.set(inward * 0.14, -0.70, 0.70).normalize();
    }
  }

  /**
   * Default KuroCat-style arm target resolution:
   * - `gamepad`: uses `desk.gamepadLimbTargets`
   * - `mouse` / `tablet` / active `trackpad`: screen-left arm holds mouse/pad, screen-right arm types
   * - `keyboard`: `pawLeftTarget` / `pawRightTarget`
   */
  protected resolveArmTargets(
    s: CustomModelUpdateState,
    frame: BaseFrameContext,
    out: ArmGoalsResult,
  ): void {
    const peeking = frame.peek > 0.08;
    out.screenLeftTarget = null;
    out.screenRightTarget = null;
    out.screenLeftPress = false;
    out.screenRightPress = false;
    out.armDevice = s.device === 'gamepad' ? 'gamepad' : 'keyboard';

    if (this.armMode === 'idle-only' || peeking) {
      return;
    }

    if (s.device === 'gamepad') {
      const gp = s.desk.gamepadLimbTargets(this.tmpGpL, this.tmpGpR, this.tmpGpTail);
      out.screenLeftTarget = this.tmpGpL;
      out.screenRightTarget = this.tmpGpR;
      out.screenLeftPress = gp.leftPressed;
      out.screenRightPress = gp.rightPressed;
      return;
    }

    if (s.mouseTarget) {
      out.screenLeftTarget = s.mouseTarget;
      out.screenLeftPress = s.mousePress;
    } else {
      out.screenLeftTarget = s.pawLeftTarget;
      out.screenLeftPress = s.pawLeftPress;
    }
    out.screenRightTarget = s.pawRightTarget;
    out.screenRightPress = s.pawRightPress;
  }

  protected override onUpdatePreRoot(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const fingerL = this.fingerL.set(0, -0.7, 0.7);
    const fingerR = this.fingerR.set(0, -0.7, 0.7);

    this.resolveArmTargets(s, frame, this.armGoalsOut);
    const { screenRightTarget, screenLeftTarget, armDevice } = this.armGoalsOut;

    if (this.armMode === 'ik') {
      this.wristGoalFor(armDevice, screenRightTarget ?? s.restRight, 1, this.goalL, fingerL);
      this.wristGoalFor(armDevice, screenLeftTarget ?? s.restLeft, -1, this.goalR, fingerR);
      if (!screenRightTarget) this.goalL.y += 0.035;
      if (!screenLeftTarget) this.goalR.y += 0.035;

      if (frame.sleep > 0.001 || frame.drowsy > 0.01) {
        const droop = clamp(frame.sleep + frame.drowsy * 0.35, 0, 1);
        this.goalL.y = mix(this.goalL.y, s.restRight.y + 0.025, droop);
        this.goalR.y = mix(this.goalR.y, s.restLeft.y + 0.025, droop);
      }

      if (this.armL && this.armR && frame.privacy < 0.5 && frame.activePose > 0.01 && frame.scruff < 0.2) {
        for (const [arm, goal] of [
          [this.armL, this.goalL],
          [this.armR, this.goalR],
        ] as const) {
          const shoulderW = TMP_V2.copy(arm.shoulderLocal).add(this.basePos);
          const d = TMP_V4.copy(goal).sub(shoulderW);
          const dist = d.length();
          const excess = Math.max(0, dist - (arm.lenA + arm.lenB) * 0.90);
          if (excess > 0 && dist > 1e-5) {
            frame.wantShiftX += (d.x / dist) * excess * 0.65;
            frame.wantLean += Math.max(0, d.z / dist) * excess * 0.65;
          }
        }
      }
      if (s.device === 'gamepad' && s.gamepad && frame.privacy < 0.5 && frame.scruff < 0.2) {
        const gp = s.gamepad;
        const stickX = clamp(gp.lx, -1, 1);
        const stickY = clamp(gp.ly, -1, 1);
        const btnEnergy = gp.buttons !== 0 || gp.lt > 0.15 || gp.rt > 0.15 ? 1 : 0;
        frame.wantShiftX += stickX * 0.055;
        frame.wantLean += 0.075 - stickY * 0.035 + btnEnergy * 0.025;
      }
    }
  }

  protected override onUpdateRig(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const {
      dt,
      elapsed,
      privacy,
      sleep,
      drowsy,
      yawn,
      stretch,
      dozeNod,
      dozeLid,
      peek,
      peekSlip,
      peekEdgeX,
      peekHeadY,
      peekZPlane,
      peekInwardDir,
      scruff,
      scruffSwing,
      scruffBob,
      dragVelX,
      dragSpeed,
      cross,
      huff,
      dizzy,
      dizzyPhase,
      boop,
      chin,
      happy,
      curious,
      tailPoke,
      thinking,
      groom,
      knead,
      idleBreath,
      activePose,
      idlePose,
      idleLife,
      typingAmt,
      recentlyTyping,
      bodyX,
      lean,
      bodyYaw,
      hopY,
      wobble,
    } = frame;

    const sleepBreath = Math.sin(elapsed * 1.15) * 0.018 * sleep * (1 - peek);
    const idleSway = Math.sin(elapsed * 1.15) * 0.022 * idleLife + Math.sin(elapsed * 0.75) * 0.025 * drowsy * frame.calm;

    // Spine & shoulders
    const sideLean = clamp(-bodyX * 0.30, -0.10, 0.10);
    const idleChestBreath = Math.sin(elapsed * 2.15 - 0.35) * 0.024 * idleLife + sleepBreath * 1.4;
    const angryChest = Math.sin(elapsed * 8.5) * 0.032 * cross;
    const idleSpineSway = Math.cos(elapsed * 1.15) * 0.028 * idleLife;
    applyBoneAngles(
      this.spineLow,
      -lean * 0.45 - sleep * 0.26 * this.sleepSpineLeanScale + idleChestBreath * 0.4 + angryChest * 0.4,
      idleSway * 0.9,
      sideLean * 0.5 + idleSpineSway * 0.5 + wobble * 0.10 - scruffSwing * 0.08,
    );
    applyBoneAngles(
      this.spineMid,
      -lean * 0.55 - sleep * 0.30 * this.sleepSpineLeanScale + idleChestBreath * 0.8 + angryChest,
      idleSway * 0.6,
      sideLean * 0.5 + idleSpineSway * 0.6 + wobble * 0.12 - scruffSwing * 0.10,
    );
    const shSleep = sleep * (1 - scruff) * (1 - peek);
    applyBoneAngles(this.shoulderL, -0.18 * shSleep, 0.14 * shSleep, 0.10 * shSleep);
    applyBoneAngles(this.shoulderR, -0.18 * shSleep, -0.14 * shSleep, -0.10 * shSleep);

    // Dangling / kicking legs when picked up (or jumping) with clamped, exponentially smoothed drag velocity inertia
    const clampedDragVelX = clamp(dragVelX, -2.5, 2.5);
    const smoothAlpha = 1 - Math.exp(-8.0 * dt);
    this.smoothDragVelX += (clampedDragVelX * scruff - this.smoothDragVelX) * smoothAlpha;
    const dragLegImpulse = clamp(-this.smoothDragVelX * 0.20, -0.45, 0.45);
    const legSwing = clamp(this.sLegSwing.step(clamp(scruffSwing * 0.72 + dragLegImpulse, -0.85, 0.85), dt), -0.85, 0.85);
    const flail = this.sFlail.step(scruff > 0.25 ? 1 : 0, dt);
    const legActive = clamp(scruff * 1.15 + Math.abs(hopY) * 1.2 + Math.abs(legSwing) * 0.25, 0, 1);
    if (legActive > 0.004) {
      // Realistic pendulum angle limits: ±25° (0.436 rad) roll/swing, ±15° (0.262 rad) forward/back pitch
      const MAX_THIGH_ROLL = 0.436;
      const MAX_THIGH_PITCH = 0.262;
      const kickAmp = clamp((0.08 + clamp(dragSpeed, 0, 3.0) * 0.025) * flail, 0, 0.14);
      const kickL = Math.sin(elapsed * 9.5) * kickAmp;
      const kickR = Math.sin(elapsed * 9.5 + Math.PI) * kickAmp;
      const airTuck = scruff * 0.12 + clamp(scruffBob * 0.08, -0.08, 0.12) + Math.max(0, hopY) * 0.35;
      const legLag = clamp(legSwing * 0.38, -0.36, 0.36);
      const kneeBob = clamp(scruffBob * 0.16, -0.16, 0.20);
      const thighPitchL = clamp(airTuck + kickL, -MAX_THIGH_PITCH, MAX_THIGH_PITCH);
      const thighPitchR = clamp(airTuck + kickR, -MAX_THIGH_PITCH, MAX_THIGH_PITCH);
      const thighRollL = clamp(0.06 * scruff + legLag, -MAX_THIGH_ROLL, MAX_THIGH_ROLL);
      const thighRollR = clamp(-0.06 * scruff + legLag, -MAX_THIGH_ROLL, MAX_THIGH_ROLL);
      const shinBendL = clamp(-0.36 * scruff - kneeBob + Math.max(0, -kickL) * 0.35 - Math.max(0, hopY) * 0.45, -0.58, 0);
      const shinBendR = clamp(-0.36 * scruff - kneeBob + Math.max(0, -kickR) * 0.35 - Math.max(0, hopY) * 0.45, -0.58, 0);
      applyBoneAngles(this.thighL, thighPitchL, 0, thighRollL);
      applyBoneAngles(this.thighR, thighPitchR, 0, thighRollR);
      applyBoneAngles(this.shinL, shinBendL, 0, 0);
      applyBoneAngles(this.shinR, shinBendR, 0, 0);
    } else {
      applyBoneAngles(this.thighL, 0, 0, 0);
      applyBoneAngles(this.thighR, 0, 0, 0);
      applyBoneAngles(this.shinL, 0, 0, 0);
      applyBoneAngles(this.shinR, 0, 0, 0);
    }

    // Head + eyes
    const wantCrossArms = cross > 0.05 && !recentlyTyping && sleep < 0.35 ? cross : 0;
    const crossBlend = clamp(this.sCrossArms.step(wantCrossArms, dt), 0, 1);

    const idleHeadYaw = Math.sin(elapsed * 0.85) * 0.035 * idleLife;
    const idleHeadPitch = Math.sin(elapsed * 2.15 - 0.7) * 0.022 * idleLife;
    const idleHeadRoll = Math.cos(elapsed * 1.15 + 0.4) * 0.032 * idleLife;
    const peekLookBias = peek * -s.peekSign * 0.14;
    const dizzyHeadYaw = Math.sin(dizzyPhase * 0.9) * 0.16 * dizzy;
    const dizzyHeadRoll = Math.cos(dizzyPhase * 0.7) * 0.14 * dizzy;

    const goalYaw =
      (s.lookX * 0.24 + peekLookBias) *
        (1 - privacy) *
        (1 - sleep * 0.75) *
        (1 - crossBlend * 0.92) *
        (1 - thinking * 0.75) *
        (1 - tailPoke * 0.8) -
      bodyYaw * 0.6 +
      idleHeadYaw +
      dizzyHeadYaw +
      tailPoke * 0.34 +
      thinking * (-0.16 + Math.sin(elapsed * 0.9) * 0.06) +
      Math.sin(elapsed * 2.4) * 0.08 * chin +
      Math.sin(elapsed * 5.2) * 0.08 * happy;
    const goalPitch =
      s.lookY * 0.16 * (1 - sleep) * (1 - crossBlend * 0.92) * (1 - chin * 0.8) +
      lean * 0.55 +
      sleep * 0.48 -
      drowsy * 0.16 -
      dozeNod * 0.34 +
      yawn * 0.24 +
      stretch * 0.14 -
      crossBlend * 0.08 -
      scruff * 0.14 -
      privacy * 0.14 -
      boop * 0.26 -
      chin * 0.22 -
      thinking * 0.12 -
      curious * 0.08 -
      idleBreath * 0.35 * activePose +
      idleHeadPitch;
    const goalRoll =
      -s.lookX * 0.06 * (1 - privacy) * (1 - sleep) * (1 - crossBlend * 0.85) +
      Math.sin(elapsed * 1.4) * 0.025 * s.petEnergy +
      idleHeadRoll +
      sleep * 0.06 +
      scruffSwing * 0.16 +
      Math.sin(elapsed * 5.0) * 0.05 * scruff +
      Math.sin(elapsed * 0.9) * 0.08 * drowsy +
      huff * 0.04 * crossBlend +
      s.peekSign * 0.12 * (s.peekHover ?? 0) * peek -
      wobble * 0.10 +
      dizzyHeadRoll +
      curious * 0.24 +
      thinking * 0.14 +
      Math.sin(elapsed * 2.8) * 0.10 * chin +
      Math.sin(elapsed * 4.8) * 0.11 * happy +
      Math.sin(elapsed * 14.0) * 0.07 * boop +
      groom * 0.14;

    this.headGoalsScratch.yaw = goalYaw;
    this.headGoalsScratch.pitch = goalPitch;
    this.headGoalsScratch.roll = goalRoll;
    this.onAdjustHeadGoals(s, frame, this.headGoalsScratch);

    const headYaw = this.sHeadYaw.step(this.headGoalsScratch.yaw, dt);
    const headPitch = this.sHeadPitch.step(this.headGoalsScratch.pitch, dt);
    applyBoneAngles(this.headBone, headPitch, headYaw, this.headGoalsScratch.roll);

    // Natural periodic blink when awake
    const canBlink = sleep < 0.2 && privacy < 0.2 && dozeLid < 0.2 && scruff < 0.2;
    if (canBlink) {
      if (this.nextBlinkAt < 0) {
        this.nextBlinkAt = elapsed + 2.4 + Math.random() * 3.0;
      } else if (elapsed >= this.nextBlinkAt) {
        this.blinkStartAt = elapsed;
        this.blinkDuration = 0.15 + Math.random() * 0.04;
        const doubleBlink = Math.random() < 0.18;
        this.nextBlinkAt = elapsed + (doubleBlink ? 0.30 : 3.2 + Math.random() * 4.2);
      }
    } else {
      this.nextBlinkAt = -1;
    }
    let blinkClose = 0;
    const blinkAge = elapsed - this.blinkStartAt;
    if (blinkAge >= 0 && blinkAge < this.blinkDuration) {
      const u = blinkAge / this.blinkDuration;
      blinkClose = u < 0.38 ? u / 0.38 : u < 0.56 ? 1 : (1 - u) / 0.44;
    }

    const sleepCloseTarget = clamp(
      Math.max(
        clamp((sleep - 0.08) / 0.55, 0, 1),
        clamp((privacy - 0.08) / 0.55, 0, 1),
        dozeLid,
        drowsy * 0.30,
        cross * 0.10,
        clamp((yawn - 0.08) / 0.48, 0, 1),
        blinkClose,
      ),
      0,
      1,
    );
    const happySquintRaw = clamp(
      Math.max(
        clamp((chin - 0.15) / 0.45, 0, 1),
        clamp((happy - 0.20) / 0.45, 0, 1),
        clamp((boop - 0.15) / 0.45, 0, 1),
        clamp((s.petEnergy - 0.35) / 0.35, 0, 1),
        clamp((groom - 0.20) / 0.45, 0, 1),
        clamp((knead - 0.20) / 0.45, 0, 1),
      ),
      0,
      1,
    );
    const forceSleepStyle =
      sleep > 0.35 || privacy > 0.35 || dozeLid > 0.45 || drowsy > 0.35 || yawn > 0.35 || cross > 0.25;
    const happyAmt = clamp(this.sHappyEye.step(forceSleepStyle ? 0 : happySquintRaw, dt), 0, 1);

    const targetClose = Math.max(sleepCloseTarget, happyAmt);
    const isBlinking = blinkClose > 0.01 && sleep < 0.2 && privacy < 0.2 && dozeLid < 0.2;
    this.sEyeOpen.hz = isBlinking ? 24 : sleep > 0.2 || drowsy > 0.2 || dozeLid > 0.2 ? 8.5 : 13;
    this.sEyeOpen.damping = isBlinking ? 0.90 : 0.85;
    const eyeOpen = clamp(this.sEyeOpen.step(1 - targetClose, dt), 0, 1);
    this.applyEyelidState(1 - eyeOpen, happyAmt, forceSleepStyle, crossBlend);

    const scruffEyeX = scruff > 0.15 ? (Math.cos(elapsed * 8.5) * 0.008 + scruffSwing * 0.006) * scruff : 0;
    const scruffEyeY = scruff > 0.15 ? (Math.sin(elapsed * 8.5) * 0.006 + scruffBob * 0.004) * scruff : 0;
    const dizzyEyeX = dizzy > 0.05 ? Math.cos(dizzyPhase) * 0.012 * dizzy : 0;
    const dizzyEyeY = dizzy > 0.05 ? Math.sin(dizzyPhase) * 0.009 * dizzy : 0;

    const rawEyeTargetX =
      (s.lookX * 0.024 * (1 - crossBlend * 0.92) * (1 - thinking * 0.85) +
        peek * -s.peekSign * 0.012 +
        thinking * (Math.sin(elapsed * 0.7) * 0.010 - 0.008)) *
        (1 - privacy) *
        (1 - sleep) *
        (1 - scruff) +
      scruffEyeX +
      dizzyEyeX;
    const rawEyeTargetY =
      (s.lookY * 0.015 * (1 - crossBlend * 0.92) * (1 - thinking * 0.85) +
        crossBlend * 0.004 +
        thinking * 0.012) *
        (1 - privacy) *
        (1 - sleep) *
        (1 - scruff) +
      scruffEyeY +
      dizzyEyeY;

    const eyeRangeX = this.boneMapCache.eyeRange?.x ?? 0.024;
    const eyeRangeY = this.boneMapCache.eyeRange?.y ?? 0.016;
    const eyeScaleX = eyeRangeX / 0.024;
    const eyeScaleY = eyeRangeY / 0.016;
    const eyeX = clamp(
      this.sEyeX.step(clamp(rawEyeTargetX, -0.022, 0.022), dt) * eyeScaleX,
      -eyeRangeX,
      eyeRangeX,
    );
    const eyeY = clamp(
      this.sEyeY.step(clamp(rawEyeTargetY, -0.015, 0.015), dt) * eyeScaleY,
      -eyeRangeY,
      eyeRangeY,
    );
    for (const [eye, look] of [
      [this.eyeL, this.eyeLookL],
      [this.eyeR, this.eyeLookR],
    ] as const) {
      if (!eye) continue;
      eye.bone.position.copy(eye.restPos).addScaledVector(eye.axisRight, eyeX).addScaledVector(eye.axisUp, eyeY);
      eye.bone.scale.set(1, 1, 1);
      if (look) {
        applyBoneAngles(look.rig, 0, 0, 0);
      }
    }

    if (this.headBone) {
      updateAncestorChainWorld(this.headBone.bone, this.root);
    } else {
      updateBoneMatrixWorldSelf(this.root);
      updateBoneMatrixWorldSelf(this.modelHolder);
    }
    if (this.armL) updateAncestorChainWorld(this.armL.upper, this.root);
    if (this.armR) updateAncestorChainWorld(this.armR.upper, this.root);

    // Sync FX anchor (anger mark, Zzz, dizzy stars) to head center in root-aligned axes
    if (this.headBone) {
      const headW = this.headBone.bone.getWorldPosition(TMP_V1);
      const rootQ = this.root.getWorldQuaternion(TMP_Q1);
      headW.add(TMP_V2.set(0, 0.22, 0.04).applyQuaternion(rootQ));
      this.root.worldToLocal(headW);
      this.fxAnchor.position.copy(headW);
      this.fxAnchor.quaternion.identity();
      updateBoneMatrixWorldSelf(this.fxAnchor);
    }

    // Special-state arm goal overrides
    const fingerL = this.fingerL;
    const fingerR = this.fingerR;
    if (crossBlend > 0.01 && this.armL && this.armR) {
      const shL = this.armL.upper.getWorldPosition(TMP_V2);
      const shR = this.armR.upper.getWorldPosition(TMP_V3);
      const chestX = (shL.x + shR.x) * 0.5;
      const chestY = (shL.y + shR.y) * 0.5 - 0.14;
      const chestZ = (shL.z + shR.z) * 0.5 + 0.24;
      this.goalL.lerp(TMP_V4.set(chestX - this.crossArmSpread, chestY + 0.02, chestZ + 0.01), crossBlend);
      this.goalR.lerp(TMP_V4.set(chestX + this.crossArmSpread, chestY - 0.01, chestZ + 0.045), crossBlend);
      fingerL.lerp(TMP_V4.set(-0.92, 0.18, -0.34).normalize(), crossBlend).normalize();
      fingerR.lerp(TMP_V4.set(0.92, 0.18, -0.34).normalize(), crossBlend).normalize();
    }

    if (yawn > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const hw = this.headBone.bone.getWorldPosition(TMP_V2);
      this.goalL.lerp(TMP_V4.set(hw.x + 0.06, hw.y + 0.13, hw.z + 0.25), yawn * 0.92);
      fingerL.lerp(TMP_V4.set(-0.2, 0.9, 0.35).normalize(), yawn).normalize();
    }

    // Thinking pose: screen-left hand (armR) gently rests near chin in a classic anime "hmm..." pose
    if (thinking > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const hw = this.headBone.bone.getWorldPosition(TMP_V2);
      this.goalR.lerp(TMP_V4.set(hw.x - 0.07, hw.y - 0.01 + Math.sin(elapsed * 1.6) * 0.008, hw.z + 0.24), thinking * 0.92);
      fingerR.lerp(TMP_V4.set(0.28, 0.88, 0.38).normalize(), thinking).normalize();
    }

    // Groom pose: screen-right hand (armL) gently preens near cheek/hair
    if (groom > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const hw = this.headBone.bone.getWorldPosition(TMP_V2);
      const rub = Math.sin(elapsed * 5.2);
      this.goalL.lerp(TMP_V4.set(hw.x + 0.12 + rub * 0.025, hw.y + 0.05 + Math.cos(elapsed * 5.2) * 0.02, hw.z + 0.22), groom * 0.9);
      fingerL.lerp(TMP_V4.set(-0.35, 0.85, 0.35).normalize(), groom).normalize();
    }

    // Knead pose: alternating soft patting over home row
    if (knead > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1) {
      const kL = Math.max(0, Math.sin(elapsed * 5.5));
      const kR = Math.max(0, Math.sin(elapsed * 5.5 + Math.PI));
      this.goalL.lerp(TMP_V4.set(s.restRight.x, s.restRight.y + 0.05 + kL * 0.05, s.restRight.z - 0.08), knead);
      this.goalR.lerp(TMP_V4.set(s.restLeft.x, s.restLeft.y + 0.05 + kR * 0.05, s.restLeft.z - 0.08), knead);
    }

    // Boop / Happy gentle hand lift
    if (boop > 0.05 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && this.armL && this.armR) {
      const shL = this.armL.upper.getWorldPosition(TMP_V2);
      const shR = this.armR.upper.getWorldPosition(TMP_V3);
      this.goalL.lerp(TMP_V4.set(shL.x + 0.08, shL.y - 0.18, shL.z + 0.28), boop * 0.75);
      this.goalR.lerp(TMP_V4.set(shR.x - 0.08, shR.y - 0.18, shR.z + 0.28), boop * 0.75);
      fingerL.lerp(TMP_V4.set(-0.15, 0.75, 0.64).normalize(), boop).normalize();
      fingerR.lerp(TMP_V4.set(0.15, 0.75, 0.64).normalize(), boop).normalize();
    }

    if (stretch > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1) {
      const syLift = this.basePos.y + this.headLocalY * 0.93;
      this.goalL.lerp(TMP_V4.set(this.basePos.x + 0.38, syLift, this.basePos.z + 0.22), stretch);
      this.goalR.lerp(TMP_V4.set(this.basePos.x - 0.38, syLift, this.basePos.z + 0.22), stretch);
      fingerL.lerp(TMP_V4.set(0.2, 0.95, 0.2).normalize(), stretch).normalize();
      fingerR.lerp(TMP_V4.set(-0.2, 0.95, 0.2).normalize(), stretch).normalize();
    }

    if (scruff > 0.01) {
      const armFlailAmp = (0.07 + dragSpeed * 0.08) * flail;
      const flailWaveL = Math.sin(elapsed * 12.5) * armFlailAmp;
      const flailWaveR = Math.sin(elapsed * 12.5 + 1.9) * armFlailAmp;
      const armTrailX = scruffSwing * 0.16;
      const armTrailY = scruffBob * 0.09 + Math.abs(scruffSwing) * 0.04;
      const hipY = this.root.position.y + this.headLocalY * 0.44;
      this.goalL.lerp(TMP_V4.set(this.root.position.x + 0.34 + armTrailX, hipY + armTrailY + flailWaveL, this.root.position.z + 0.18), scruff);
      this.goalR.lerp(TMP_V4.set(this.root.position.x - 0.34 + armTrailX, hipY + armTrailY + flailWaveR, this.root.position.z + 0.18), scruff);
      fingerL.lerp(TMP_V4.set(0.2, -0.85, 0.45).normalize(), scruff).normalize();
      fingerR.lerp(TMP_V4.set(-0.2, -0.85, 0.45).normalize(), scruff).normalize();
    }

    if (sleep > 0.01 && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const headW = this.headBone.bone.getWorldPosition(TMP_V2);
      const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
      const keyZ = (s.restLeft.z + s.restRight.z) * 0.5;
      const armY = keyTopY + 0.055;
      const armZ = Math.max(keyZ + 0.03, headW.z + 0.14);
      this.goalL.lerp(TMP_V4.set(headW.x + 0.10, armY + 0.008, armZ + 0.015), sleep);
      this.goalR.lerp(TMP_V4.set(headW.x - 0.10, armY - 0.008, armZ - 0.015), sleep);
      fingerL.lerp(TMP_V4.set(-0.85, -0.15, 0.50).normalize(), sleep).normalize();
      fingerR.lerp(TMP_V4.set(0.85, -0.15, 0.50).normalize(), sleep).normalize();
    }

    if (privacy > 0.001 && this.eyeL && this.eyeR) {
      const eL = this.eyeL.bone.getWorldPosition(TMP_V2);
      this.goalL.lerp(TMP_V4.set(eL.x + 0.03, eL.y - 0.04, eL.z + 0.11), privacy);
      const eR = this.eyeR.bone.getWorldPosition(TMP_V2);
      this.goalR.lerp(TMP_V4.set(eR.x - 0.03, eR.y - 0.04, eR.z + 0.11), privacy);
      fingerL.lerp(TMP_V4.set(-0.15, 0.95, 0.25), privacy).normalize();
      fingerR.lerp(TMP_V4.set(0.15, 0.95, 0.25), privacy).normalize();
    }

    const wave = this.sWave.step(peek > 0.85 && (s.peekHover ?? 0) > 0.2 ? 1 : 0, dt);
    if (peek > 0.01) {
      const gripX = peekEdgeX + peekInwardDir * (0.08 + (s.peekHover ?? 0) * 0.05);
      const headWorldZ = this.headBone ? this.headBone.bone.getWorldPosition(TMP_V2).z : peekZPlane;
      const gripZ = Math.min(peekZPlane + 0.18, headWorldZ + 0.28);
      const leftIsUpper = s.peekSign > 0;
      const slipGrip = Math.max(0, peekSlip) * 0.04;
      const waveSwingX = peekInwardDir * (0.06 + Math.sin(elapsed * 6.5) * 0.08) * wave;
      const waveSwingY = (0.08 + Math.cos(elapsed * 6.5) * 0.05) * wave;
      const gripLX = gripX + (leftIsUpper ? waveSwingX : 0);
      const gripRX = gripX + (leftIsUpper ? 0 : waveSwingX);
      const gripLY =
        peekHeadY + (leftIsUpper ? 0.34 + waveSwingY : -0.34) - slipGrip + Math.sin(elapsed * 2.4) * 0.012;
      const gripRY =
        peekHeadY + (leftIsUpper ? -0.34 : 0.34 + waveSwingY) - slipGrip + Math.sin(elapsed * 2.4 + Math.PI) * 0.012;
      this.goalL.lerp(TMP_V4.set(gripLX, gripLY, gripZ + (leftIsUpper ? 0.10 * wave : 0)), peek);
      this.goalR.lerp(TMP_V4.set(gripRX, gripRY, gripZ + (leftIsUpper ? 0 : 0.10 * wave)), peek);
      const waveFinger = TMP_V3.set(
        peekInwardDir * (-0.12 + Math.sin(elapsed * 6.5) * 0.34),
        0.92,
        0.28,
      ).normalize();
      fingerL.lerp(
        leftIsUpper && wave > 0.05 ? waveFinger : TMP_V4.set(peekInwardDir * 0.7, leftIsUpper ? -0.3 : 0.3, 0.55).normalize(),
        peek,
      ).normalize();
      fingerR.lerp(
        !leftIsUpper && wave > 0.05 ? waveFinger : TMP_V4.set(peekInwardDir * 0.7, leftIsUpper ? 0.3 : -0.3, 0.55).normalize(),
        peek,
      ).normalize();
    }

    // Two-bone IK arms (skipped for typing when armMode === 'idle-only', still active for special states)
    const breathe = Math.sin(elapsed * 2.0) * 0.006;
    const armTypingL = this.armMode === 'ik' && this.armGoalsOut.screenRightTarget !== null ? typingAmt : 0;
    const armTypingR = this.armMode === 'ik' && this.armGoalsOut.screenLeftTarget !== null ? typingAmt : 0;
    const ikBlendL = clamp(
      Math.max(armTypingL, privacy, peek, scruff, crossBlend, yawn, stretch, sleep, groom, knead, boop * 0.8),
      0,
      1,
    );
    const ikBlendR = clamp(
      Math.max(armTypingR, privacy, peek, scruff, crossBlend, stretch, sleep, thinking, knead, boop * 0.8),
      0,
      1,
    );
    this.ikBlendsScratch.L = ikBlendL;
    this.ikBlendsScratch.R = ikBlendR;
    this.customPoleL = null;
    this.customPoleR = null;
    this.onAdjustSpecialArmGoals(s, frame, wave, this.ikBlendsScratch);
    const allowPress = this.armMode === 'ik' && crossBlend < 0.2;
    const pressRight = allowPress && this.armGoalsOut.screenRightPress;
    const pressLeft = allowPress && this.armGoalsOut.screenLeftPress;

    for (const [arm, goal, finger, handBack, pressed, ikBlend, customPole] of [
      [this.armL, this.goalL, fingerL, this.handBackL, pressRight, this.ikBlendsScratch.L, this.customPoleL],
      [this.armR, this.goalR, fingerR, this.handBackR, pressLeft, this.ikBlendsScratch.R, this.customPoleR],
    ] as const) {
      if (!arm) continue;
      const baseRest = this.armMode === 'idle-only' || this.relaxUnusedArm ? 1 : idlePose;
      const armIdleRest = clamp(baseRest * (1 - ikBlend), 0, 1);
      if (!arm.hasWrist) {
        arm.wrist.x.copy(goal);
        arm.wrist.v.set(0, 0, 0);
        arm.hasWrist = true;
      }
      const press = arm.press.step(pressed ? 1 : 0, dt);
      const travel = Math.hypot(arm.wrist.x.x - goal.x, arm.wrist.x.z - goal.z);
      const g = this.wristGoalTmp.copy(goal);
      g.y += Math.min(0.08, travel * 0.50) - press * this.pressDropY * (1 - privacy) + breathe;
      const w = arm.wrist.step(g, dt);
      const fd = this.fingerTmp.copy(finger);
      fd.y -= press * this.pressWristPitch * (1 - privacy);
      fd.normalize();
      const pole = customPole
        ? TMP_POLE.copy(customPole).normalize()
        : TMP_POLE.set(
            mix(arm.side * mix(this.elbowOutBias, 0.96, Math.max(crossBlend, stretch, sleep)) * (1 - privacy * 0.45), s.peekSign * 0.55, peek),
            mix(mix(mix(mix(-this.elbowDownBias, -0.85, privacy), 0.25, stretch), -0.08, sleep), -0.35, peek),
            mix(mix(mix(mix(-this.elbowBackBias, 0.35, crossBlend), 0.45, stretch), 0.15, sleep), -0.75, peek),
          ).normalize();
      solveTwoBoneIK(arm, w, pole, fd, this.useHandBackOrientation ? handBack : undefined);
      if (armIdleRest > 0.001) {
        arm.upper.quaternion.slerp(arm.upperRest, armIdleRest);
        arm.fore.quaternion.slerp(arm.foreRest, armIdleRest);
        arm.hand.quaternion.slerp(arm.handRest, armIdleRest);
        const armBreath = Math.sin(elapsed * 2.15 - (arm.side > 0 ? 0.45 : 0.85)) * 0.026 * idleLife;
        TMP_Q1.setFromAxisAngle(TMP_V1.set(1, 0, 0), armBreath);
        arm.upper.quaternion.multiply(TMP_Q1);
        TMP_Q1.setFromAxisAngle(TMP_V1.set(0, 0, 1), armBreath * 0.6 * arm.side);
        arm.fore.quaternion.multiply(TMP_Q1);
      }
    }

    this.onUpdatePostHumanoid(s, frame);
  }

  protected override onGetSettleEnergy(): number {
    const wv = (this.armL?.wrist.v.length() ?? 0) + (this.armR?.wrist.v.length() ?? 0);
    return (
      Math.abs(this.sHeadYaw.v) +
      Math.abs(this.sHeadPitch.v) +
      Math.abs(this.sLegSwing.v) +
      Math.abs(this.sFlail.v) +
      Math.abs(this.sCrossArms.v) +
      Math.abs(this.sEyeOpen.v) +
      Math.abs(this.sHappyEye.v) +
      Math.abs(this.sWave.v) +
      Math.abs(this.sEyeX.v) * 0.1 +
      wv +
      this.onGetAppendageSettleEnergy()
    );
  }

  // ---- Hit-test helpers for subclasses ----
  protected hitTestHead(ray: THREE.Ray, rootQuat: THREE.Quaternion): 'head' | 'nose' | 'chin' | null {
    if (!this.headBone) return null;
    const headCfg = this.boneMapCache.headHit;
    const offsetY = headCfg?.offsetY ?? 0.20;
    const radius = headCfg?.radius ?? 0.40;
    const bandScale = radius / 0.40;
    const closest = TMP_V1;
    const headBase = this.headBone.bone.getWorldPosition(TMP_V3);
    const headOffset = TMP_V4.set(0, offsetY, 0.02).applyQuaternion(rootQuat);
    const headCenter = headOffset.add(headBase);
    if (ray.distanceSqToPoint(headCenter) <= radius * radius) {
      const invRootQuat = TMP_Q2.copy(rootQuat).invert();
      ray.closestPointToPoint(headCenter, closest);
      const localDelta = closest.sub(headCenter).applyQuaternion(invRootQuat);
      const dx = localDelta.x;
      const dy = localDelta.y;
      if (Math.abs(dx) < 0.15 * bandScale && dy > -0.16 * bandScale && dy < 0.06 * bandScale) return 'nose';
      if (Math.abs(dx) < 0.17 * bandScale && dy <= -0.16 * bandScale && dy > -0.34 * bandScale) return 'chin';
      return 'head';
    }
    return null;
  }

  protected hitTestPeekingHands(ray: THREE.Ray): 'head' | null {
    for (const arm of [this.armL, this.armR]) {
      if (!arm) continue;
      const pHa = arm.hand.getWorldPosition(TMP_V3);
      if (ray.distanceSqToPoint(pHa) <= 0.16 * 0.16) {
        return 'head';
      }
    }
    return null;
  }

  protected hitTestArmsAndTorso(ray: THREE.Ray, rootQuat: THREE.Quaternion): 'body' | null {
    const closest = TMP_V1;
    const segClosest = TMP_V2;
    for (const arm of [this.armL, this.armR]) {
      if (!arm) continue;
      const pSh = arm.upper.getWorldPosition(TMP_V3);
      const pEl = arm.fore.getWorldPosition(TMP_V4);
      const pHa = arm.hand.getWorldPosition(TMP_V5);
      if (
        ray.distanceSqToSegment(pSh, pEl, closest, segClosest) <= 0.13 * 0.13 ||
        ray.distanceSqToSegment(pEl, pHa, closest, segClosest) <= 0.13 * 0.13
      ) {
        return 'body';
      }
    }
    if (this.spineLow && this.spineMid) {
      const pLow = this.spineLow.bone.getWorldPosition(TMP_V3);
      const pMid = this.spineMid.bone.getWorldPosition(TMP_V4);
      const downVec = TMP_V5.set(0, -0.78, 0).applyQuaternion(rootQuat);
      const bootsBot = downVec.add(pLow);
      if (
        ray.distanceSqToSegment(pLow, pMid, closest, segClosest) <= 0.30 * 0.30 ||
        ray.distanceSqToSegment(bootsBot, pLow, closest, segClosest) <= 0.24 * 0.24
      ) {
        return 'body';
      }
    }
    return null;
  }

  public override hitTestRay(raycaster: THREE.Raycaster, isPeeking = false): CustomModelHitZone {
    if (!this.loaded || !this.root.visible) return null;
    this.root.updateMatrixWorld(true);
    const ray = raycaster.ray;
    const rootQuat = this.root.getWorldQuaternion(TMP_Q1);

    const headHit = this.hitTestHead(ray, rootQuat);
    if (headHit) return headHit;
    if (isPeeking) return this.hitTestPeekingHands(ray);

    const appendageHit = this.onHitTestAppendages(ray, rootQuat);
    if (appendageHit) return appendageHit;

    return this.hitTestArmsAndTorso(ray, rootQuat);
  }

  public override getProjectedHitRegions(
    camera: THREE.Camera,
    aspect: number,
    out: ProjectedCustomModelHitRegions,
  ): boolean {
    if (!this.loaded || !this.root.visible) return false;
    this.root.updateMatrixWorld(true);
    camera.updateMatrixWorld();

    const projPt = (world: THREE.Vector3, dst: THREE.Vector3): void => {
      dst.copy(world).project(camera);
      dst.x = dst.x * 0.5 + 0.5;
      dst.y = -dst.y * 0.5 + 0.5;
    };

    const radiusAt = (world: THREE.Vector3, worldRadius: number): number => {
      const dist = Math.max(0.5, camera.position.distanceTo(world));
      const halfFovRad =
        camera instanceof THREE.PerspectiveCamera ? (camera.fov * Math.PI) / 360 : 0.2;
      const halfH = Math.tan(halfFovRad) * dist;
      return worldRadius / Math.max(0.2, 2 * halfH);
    };

    const safeAspect = Math.max(0.4, aspect);

    // 1) Head + ears
    const headBase = this.headBone
      ? this.headBone.bone.getWorldPosition(TMP_V1)
      : TMP_V1.copy(this.root.position).setY(this.root.position.y + this.headLocalY);
    const rootQuat = this.root.getWorldQuaternion(TMP_Q1);
    const headCfg = this.boneMapCache.headHit;
    const headCenter = TMP_V2.set(0, headCfg?.offsetY ?? 0.24, 0).applyQuaternion(rootQuat).add(headBase);
    projPt(headCenter, TMP_V3);
    const headRy = radiusAt(headCenter, (headCfg?.radius ?? 0.36) * 1.15);
    out.head[0] = TMP_V3.x;
    out.head[1] = TMP_V3.y;
    out.head[2] = headRy / safeAspect;
    out.head[3] = headRy;

    // 2) Torso
    const torsoW = this.spineMid
      ? this.spineMid.bone.getWorldPosition(TMP_V1)
      : TMP_V1.copy(headCenter).setY(headCenter.y - 0.65);
    projPt(torsoW, TMP_V3);
    const torsoRy = radiusAt(torsoW, 0.38);
    out.torso[0] = TMP_V3.x;
    out.torso[1] = TMP_V3.y;
    out.torso[2] = (torsoRy * 1.15) / safeAspect;
    out.torso[3] = torsoRy;

    // 3) Arms (upperArm -> hand)
    const projectArm = (arm: ArmChain | null, dst: [number, number, number, number, number]): void => {
      if (!arm) {
        dst[0] = dst[1] = dst[2] = dst[3] = dst[4] = 0;
        return;
      }
      const pU = arm.upper.getWorldPosition(TMP_V1);
      const pH = arm.hand.getWorldPosition(TMP_V2);
      projPt(pU, TMP_V3);
      projPt(pH, TMP_V4);
      dst[0] = TMP_V3.x;
      dst[1] = TMP_V3.y;
      dst[2] = TMP_V4.x;
      dst[3] = TMP_V4.y;
      dst[4] = radiusAt(pH, 0.20);
    };
    projectArm(this.armL, out.armL);
    projectArm(this.armR, out.armR);

    // 4) Legs bounding box
    let minLX = 1;
    let minLY = 1;
    let maxLX = 0;
    let maxLY = 0;
    let hasLegs = false;
    for (const leg of [this.thighL, this.thighR, this.shinL, this.shinR]) {
      if (!leg) continue;
      hasLegs = true;
      const pw = leg.bone.getWorldPosition(TMP_V1);
      projPt(pw, TMP_V3);
      const r = radiusAt(pw, 0.22);
      minLX = Math.min(minLX, TMP_V3.x - r / safeAspect);
      maxLX = Math.max(maxLX, TMP_V3.x + r / safeAspect);
      minLY = Math.min(minLY, TMP_V3.y - r);
      maxLY = Math.max(maxLY, TMP_V3.y + r * 2.2);
    }
    if (hasLegs) {
      out.legs[0] = minLX;
      out.legs[1] = minLY;
      out.legs[2] = maxLX;
      out.legs[3] = Math.max(maxLY, 0.99);
    } else {
      out.legs[0] = out.legs[1] = out.legs[2] = out.legs[3] = 0;
    }

    out.tail[0] = out.tail[1] = out.tail[2] = out.tail[3] = out.tail[4] = 0;
    this.onProjectAppendageHitRegions(camera, aspect, out);
    return true;
  }

  protected onProjectAppendageHitRegions(
    _camera: THREE.Camera,
    _aspect: number,
    _out: ProjectedCustomModelHitRegions,
  ): void {}

  // ---- Appendage hooks for subclasses ----
  protected onSetupAppendages(_scene: THREE.Group): void {}
  protected onAdjustHeadGoals(
    _s: CustomModelUpdateState,
    _frame: BaseFrameContext,
    _goals: { yaw: number; pitch: number; roll: number },
  ): void {}
  protected onAdjustSpecialArmGoals(
    _s: CustomModelUpdateState,
    _frame: BaseFrameContext,
    _wave: number,
    _ikBlends: { L: number; R: number },
  ): void {}
  protected onUpdatePostHumanoid(_s: CustomModelUpdateState, _frame: BaseFrameContext): void {}
  protected onGetAppendageSettleEnergy(): number {
    return 0;
  }
  protected onHitTestAppendages(_ray: THREE.Ray, _rootQuat: THREE.Quaternion): CustomModelHitZone {
    return null;
  }
}
