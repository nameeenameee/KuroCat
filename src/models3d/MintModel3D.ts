import * as THREE from 'three';
import type { Character3DCafeState, Character3DFishingState } from '../customCharacterTypes';
import { Spring1D, Spring3D, clamp, mix } from '../keyboard3d';
import type { BaseFrameContext } from './BaseModel3D';
import { HumanoidModel3D, type ArmGoalsResult, type HumanoidBoneMap } from './HumanoidModel3D';
import {
  applyBoneAngles,
  evalCubicBezier,
  findBoneByPrefix,
  makeBoneRig,
  solveTwoBoneIK,
  swingBoneWorld,
  updateAncestorChainWorld,
  updateBoneMatrixWorldSelf,
  type BoneRig,
} from './rigUtils';
import { SpringBoneSolver, type SpringBoxCollider } from './springPhysics';
import type {
  CustomModelDevice,
  CustomModelHitZone,
  CustomModelImpulse,
  CustomModelUpdateState,
  KeyRouteResult,
  KeyRoutingContext,
  ProjectedCustomModelHitRegions,
} from './types';

interface KeySlot {
  keyId: string | null;
  down: boolean;
  lastActive: number;
}

interface SecondaryRig {
  rig: BoneRig;
  depth: number;
  side: number;
  phase: number;
}

interface FaceBone {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  axisRight: THREE.Vector3;
  axisUp: THREE.Vector3;
  axisFwd: THREE.Vector3;
}

interface FingerJoint {
  bone: THREE.Object3D;
  /** Distal child bone (next phalanx or `_end` fingertip) used for surface collision & length checks. */
  tipBone: THREE.Object3D;
  rest: THREE.Quaternion;
  /** Mirrored open-hand rest pose (from left hand) used when right hand is actively typing/mousing. */
  openRest?: THREE.Quaternion;
  curlAxis: THREE.Vector3;
  /** Bone-local axis pointing out the back of the hand (+Y when hand is flat), for thumb abduction/wrap. */
  backAxis: THREE.Vector3;
  fingerIdx: number;
  segIdx: number;
}

interface NteAnimBone {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  restPos: THREE.Vector3;
  nteQuat: THREE.Quaternion;
  ntePos: THREE.Vector3;
  hasPosTrack: boolean;
  isRootBip: boolean;
  isTail: boolean;
}

interface BindBoneSnapshot {
  bone: THREE.Object3D;
  bindQuat: THREE.Quaternion;
  bindPos: THREE.Vector3;
}

interface ArmCorrectiveRig {
  side: 1 | -1;
  upper: BindBoneSnapshot;
  fore: BindBoneSnapshot;
  hand: BindBoneSnapshot;
  upperTwist: BindBoneSnapshot | null;
  upperTwist1: BindBoneSnapshot | null;
  foreTwist: BindBoneSnapshot | null;
  foreTwist1: BindBoneSnapshot | null;
  elbowAvg: BindBoneSnapshot | null;
  elbowPush: BindBoneSnapshot | null;
}

interface LegCorrectiveRig {
  side: 1 | -1;
  thigh: BindBoneSnapshot;
  calf: BindBoneSnapshot;
  foot: BindBoneSnapshot;
  thighTwist: BindBoneSnapshot | null;
  thighTwist1: BindBoneSnapshot | null;
  calfTwist: BindBoneSnapshot | null;
  calfTwist1: BindBoneSnapshot | null;
  kneeAvg: BindBoneSnapshot | null;
  kneePush: BindBoneSnapshot | null;
}

const AX_X = new THREE.Vector3(1, 0, 0);
const AX_Y = new THREE.Vector3(0, 1, 0);
const AX_Z = new THREE.Vector3(0, 0, 1);

const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_V3 = new THREE.Vector3();
const TMP_V4 = new THREE.Vector3();
const TMP_V5 = new THREE.Vector3();
const TMP_Q1 = new THREE.Quaternion();
const TMP_Q2 = new THREE.Quaternion();
const TMP_Q3 = new THREE.Quaternion();
const TMP_TAIL_P0 = new THREE.Vector3();
const TMP_TAIL_C1 = new THREE.Vector3();
const TMP_TAIL_C2 = new THREE.Vector3();
const TMP_TAIL_P3 = new THREE.Vector3();
const TMP_TAIL_UPPER_L = new THREE.Vector3();
const TMP_TAIL_FORE_L = new THREE.Vector3();
const TMP_TAIL_HAND_L = new THREE.Vector3();
const TMP_TAIL_UPPER_R = new THREE.Vector3();
const TMP_TAIL_FORE_R = new THREE.Vector3();
const TMP_TAIL_HAND_R = new THREE.Vector3();
const TMP_TAIL_PELVIS = new THREE.Vector3();
const TMP_TAIL_CHEST = new THREE.Vector3();
const TMP_TAIL_SEG = new THREE.Vector3();
const TMP_TAIL_DIFF = new THREE.Vector3();
const TAIL_ARC_SAMPLES = 20;
const TAIL_ARC_PTS = Array.from({ length: TAIL_ARC_SAMPLES + 1 }, () => new THREE.Vector3());
const TAIL_ARC_CUM = new Float32Array(TAIL_ARC_SAMPLES + 1);

/** Static face & detached weapon/prop socket tracks stripped from `char_mint_stand_show_1`. */
const FACE_TRACK_RE =
  /^(?:Bon_eyeball|BON_eyelid|BON_eyeCo|Bon_eyebrow|Bon_uplip|Bon_Lolip|Bon_colip|Bon_zuiba|Bon_lianjia|Bon_yachi|mouth_|Bone_head_|Bip001-Prop|wq_root_|Lhand_Weapon|Rhand_Weapon|GlidingSocket|SelfieSocket)/i;

/** Soft elliptical contact shadow texture rendered beneath Mint's torso/arms on the desk plane. */
function makeDeskContactShadowTex(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const grad = ctx.createRadialGradient(cx, cy, size * 0.04, cx, cy, size * 0.48);
  grad.addColorStop(0.0, 'rgba(16, 20, 32, 0.55)');
  grad.addColorStop(0.45, 'rgba(16, 20, 32, 0.28)');
  grad.addColorStop(0.78, 'rgba(16, 20, 32, 0.08)');
  grad.addColorStop(1.0, 'rgba(16, 20, 32, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

/** Exact swing-twist decomposition: returns the signed twist angle in [-pi, pi] of `relQ` around unit `axis`. */
function extractTwistAngle(relQ: THREE.Quaternion, axis: THREE.Vector3): number {
  const dot = relQ.x * axis.x + relQ.y * axis.y + relQ.z * axis.z;
  const tx = axis.x * dot;
  const ty = axis.y * dot;
  const tz = axis.z * dot;
  const tw = relQ.w;
  const norm = Math.hypot(tx, ty, tz, tw);
  if (norm < 1e-8) return 0;
  let ang = 2 * Math.atan2(Math.hypot(tx, ty, tz), tw);
  if (dot < 0) ang = -ang;
  while (ang > Math.PI) ang -= Math.PI * 2;
  while (ang < -Math.PI) ang += Math.PI * 2;
  return ang;
}

const MINT_BONE_MAP: HumanoidBoneMap = {
  head: 'Bip001-Head',
  chest: 'Bip001-Spine2',
  chestFallback: 'Bip001-Spine1',
  eyeL: 'Bon_eyeball_L',
  eyeR: 'Bon_eyeball_R',
  spineLow: 'Bip001-Spine',
  spineMid: 'Bip001-Spine1',
  shoulderL: 'Bip001-L-Clavicle',
  shoulderR: 'Bip001-R-Clavicle',
  upperArmL: 'Bip001-L-UpperArm',
  forearmL: 'Bip001-L-Forearm',
  handL: 'Bip001-L-Hand',
  upperArmR: 'Bip001-R-UpperArm',
  forearmR: 'Bip001-R-Forearm',
  handR: 'Bip001-R-Hand',
  thighL: 'Bip001-L-Thigh',
  thighR: 'Bip001-R-Thigh',
  shinL: 'Bip001-L-Calf',
  shinR: 'Bip001-R-Calf',
  irisBonePattern: /^Bon_eyeball_[LR]/i,
  irisMeshPattern: /mint_(eyes|gaoguang)/i,
  eyeRange: { x: 0.012, y: 0.0085 },
  headHit: { offsetY: 0.22, radius: 0.42 },
};

const TAIL_BONE_PREFIXES = [
  'Bn_m_tail_001',
  'Bn_m_tail_002',
  'Bn_m_tail_003',
  'Bn_m_tail_004',
  'Bn_m_tail_005',
  'Bn_m_tail_006',
  'Bn_m_tail_007',
  'Bn_m_tail_008',
  'Bn_m_tail_009',
];

const DETACHED_PROP_PREFIXES = [
  'mint019_swimsuit_ChestBow_skin_LOD0',
  'mint019_swimsuit_hat_skin_LOD0',
  'mint019_swimsuit_ribbon_skin_LOD0',
];

/**
 * Removes exact/near-exact duplicate coplanar triangles from an indexed BufferGeometry
 * (common in Unreal Engine GLB exports) so back-to-back or doubled faces never z-fight.
 */
function deduplicateCoplanarTriangles(geom: THREE.BufferGeometry): void {
  const index = geom.getIndex();
  const pos = geom.getAttribute('position');
  if (!index || !pos) return;

  const src = index.array;
  const nTris = Math.floor(src.length / 3);
  if (nTris === 0) return;

  const seen = new Set<string>();
  const kept: number[] = [];
  kept.length = 0;

  const quant = (vi: number): string =>
    `${Math.round(pos.getX(vi) * 5000)},${Math.round(pos.getY(vi) * 5000)},${Math.round(pos.getZ(vi) * 5000)}`;

  let dropped = 0;
  for (let t = 0; t < nTris; t++) {
    const a = src[t * 3];
    const b = src[t * 3 + 1];
    const c = src[t * 3 + 2];
    const ka = quant(a);
    const kb = quant(b);
    const kc = quant(c);
    // Sort 3 vertex keys so both same-winding and opposite-winding coplanar duplicates are caught
    let k0 = ka;
    let k1 = kb;
    let k2 = kc;
    if (k0 > k1) {
      const tmp = k0;
      k0 = k1;
      k1 = tmp;
    }
    if (k1 > k2) {
      const tmp = k1;
      k1 = k2;
      k2 = tmp;
    }
    if (k0 > k1) {
      const tmp = k0;
      k0 = k1;
      k1 = tmp;
    }
    const key = `${k0}|${k1}|${k2}`;
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    kept.push(a, b, c);
  }

  if (dropped > 0) {
    geom.setIndex(kept);
  }
}

/**
 * Fixes all z-fighting in Mint's Unreal-exported GLB:
 * 1. Removes the internal `MI_common_face_mask` stencil mesh (185+ duplicate coplanar tris inside head).
 * 2. Switches closed outward-facing meshes from `DoubleSide` to `FrontSide` so thin double-walled
 *    swimsuit straps, ruffles, face skin, and eyes never z-fight with their own backfaces.
 * 3. Adds clean `polygonOffset` + `renderOrder` depth layering for razor-thin facial overlays
 *    (`face_new` -> `eyes` -> `gaoguang` -> `jiemao`) and layered cloth (`swimsuit_01` -> `02` -> `03`).
 * 4. Deduplicates exact coplanar duplicate triangles on `swimsuit_01` and `hair_01`.
 */
function fixMintZFighting(scene: THREE.Group): void {
  const masksToRemove: THREE.Object3D[] = [];
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const name = obj.name || '';
    if (/MI_common_face_mask/i.test(name)) {
      masksToRemove.push(obj);
      return;
    }

    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const isHair = /mint_(?:swimsuit_)?hair/i.test(name);
    const isFace = /mint_face_new/i.test(name);
    const isEyes = /mint_eyes/i.test(name);
    const isHighlight = /mint_gaoguang/i.test(name);
    const isLashes = /mint_jiemao/i.test(name);
    const isSwimsuit01 = /mint_swimsuit_01/i.test(name);
    const isSwimsuit02 = /mint_swimsuit_02/i.test(name);
    const isSwimsuit03 = /mint_swimsuit_03/i.test(name);

    if (isSwimsuit01 || /mint_swimsuit_hair_01/i.test(name)) {
      deduplicateCoplanarTriangles(obj.geometry);
    }

    for (const mat of mats) {
      if (!mat) continue;
      if (isFace) {
        mat.side = THREE.FrontSide;
        obj.renderOrder = 0;
      } else if (isEyes) {
        mat.side = THREE.FrontSide;
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -1;
        mat.polygonOffsetUnits = -1;
        obj.renderOrder = 1;
      } else if (isHighlight) {
        mat.side = THREE.FrontSide;
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -3;
        mat.polygonOffsetUnits = -3;
        obj.renderOrder = 2;
      } else if (isLashes) {
        // Eyelashes sit <0.5mm off face_new; bias slightly forward so they never flicker into the eyelids
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -2;
        mat.polygonOffsetUnits = -2;
        obj.renderOrder = 3;
      } else if (isSwimsuit01) {
        mat.side = THREE.FrontSide;
      } else if (isSwimsuit02) {
        // Thin straps & shoulder ribbons layered tightly over body skin
        mat.side = THREE.FrontSide;
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -0.5;
        mat.polygonOffsetUnits = -1;
      } else if (isSwimsuit03) {
        // White ruffles, sleeves & skirt frills layered over swimsuit_01/02
        mat.side = THREE.FrontSide;
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -1;
        mat.polygonOffsetUnits = -1;
      } else if (isHair) {
        // Hair contains mirrored strand components with mixed winding, so keep DoubleSide
        mat.side = THREE.DoubleSide;
      }
      mat.needsUpdate = true;
    }
  });

  for (const obj of masksToRemove) {
    obj.parent?.remove(obj);
  }
}

function drapeChain(
  scene: THREE.Object3D,
  bones: THREE.Object3D[],
  dirForIndex: (idx: number, curDir: THREE.Vector3) => THREE.Vector3 | null,
): void {
  for (let i = 0; i < bones.length - 1; i++) {
    scene.updateMatrixWorld(true);
    const p0 = bones[i].getWorldPosition(TMP_V1);
    const p1 = bones[i + 1].getWorldPosition(TMP_V2);
    const cur = p1.sub(p0);
    if (cur.lengthSq() < 1e-10) continue;
    cur.normalize();
    const target = dirForIndex(i, cur);
    if (target) {
      swingBoneWorld(bones[i], cur, target);
    }
  }
}

function parseChainDepth(name: string): number {
  const m = /_0(\d{2})_/.exec(name);
  if (m) return Math.max(0, parseInt(m[1], 10) - 1);
  const m2 = /Bone0(\d{2})/.exec(name);
  if (m2) return Math.max(0, parseInt(m2[1], 10) - 12);
  return 0;
}

function hashPhase(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) | 0;
  }
  return ((h & 0xffff) / 0xffff) * Math.PI * 2;
}

/**
 * Builds a character-aligned translation rig for any facial bone so offsets in
 * (right, up, forward) are guaranteed accurate regardless of parent bone orientation.
 */
function makeFaceBone(bone: THREE.Object3D | null, charRoot: THREE.Object3D): FaceBone | null {
  if (!bone || !bone.parent) return null;
  charRoot.updateWorldMatrix(true, false);
  bone.parent.updateWorldMatrix(true, false);
  const p0 = charRoot.localToWorld(new THREE.Vector3(0, 0, 0));
  const px = charRoot.localToWorld(new THREE.Vector3(1, 0, 0));
  const py = charRoot.localToWorld(new THREE.Vector3(0, 1, 0));
  const pz = charRoot.localToWorld(new THREE.Vector3(0, 0, 1));
  const l0 = bone.parent.worldToLocal(p0.clone());
  return {
    bone,
    restPos: bone.position.clone(),
    axisRight: bone.parent.worldToLocal(px.clone()).sub(l0),
    axisUp: bone.parent.worldToLocal(py.clone()).sub(l0),
    axisFwd: bone.parent.worldToLocal(pz.clone()).sub(l0),
  };
}

function offsetFaceBone(fb: FaceBone | null, right: number, up: number, fwd = 0): void {
  if (!fb) return;
  fb.bone.position
    .copy(fb.restPos)
    .addScaledVector(fb.axisRight, right)
    .addScaledVector(fb.axisUp, up)
    .addScaledVector(fb.axisFwd, fwd);
}

/**
 * Mint (`biped-catgirl-tail` profile).
 *
 * Uses KuroCat's standard 3 input nodes:
 * - Her two arms own keyboard keys (`pawLeftTarget` / `pawRightTarget`), mouse/tablet/trackpad (`mouseTarget` on screen-left arm), and gamepad sticks/buttons.
 * - Her 9-bone cat tail owns tail keys (`tailTarget`, e.g. Enter/Space/right-edge keys) and gamepad tail actions.
 *
 * Features a full bone-driven facial rig (16 eyelids, 6 eyebrows, 16+ mouth/lip/cheek/teeth bones),
 * organic neck/pelvis/leg/finger life, expressive two-segment cat ears + tufts, and character-aligned
 * secondary spring physics across all hair locks, flowing ribbons, sleeves, chest ruffles, bust,
 * skirt frills, and waist accessories.
 */
export class MintModel3D extends HumanoidModel3D {
  protected override crownSeatOffsetY = -0.17;
  private readonly tailRigs: BoneRig[] = [];
  private spineUpperRig: BoneRig | null = null;
  private neckRig: BoneRig | null = null;
  private pelvisRig: BoneRig | null = null;
  private footL: BoneRig | null = null;
  private footR: BoneRig | null = null;
  private toeL: BoneRig | null = null;
  private toeR: BoneRig | null = null;
  private buttL: BoneRig | null = null;
  private buttR: BoneRig | null = null;
  private upperLegMuscleL: BoneRig | null = null;
  private upperLegMuscleR: BoneRig | null = null;

  // Embedded original NTE showcase/dance loop (`char_mint_stand_show_1`, 24.083s seamless 335-bone loop)
  private nteMixer: THREE.AnimationMixer | null = null;
  private nteAction: THREE.AnimationAction | null = null;
  private nteSceneRef: THREE.Group | null = null;
  private readonly nteTrackNodeNames = new Set<string>();
  private readonly ntePosTrackNodeNames = new Set<string>();
  private readonly nteBones: NteAnimBone[] = [];
  private sceneScaleFactor = 0.029;
  private nteClipDuration = 24.083;
  private readonly sStandShow = new Spring1D(0, 3.0, 0.90);
  private standShowBlend = 0;
  private isAwakeStandShow = false;
  private danceStartedThisIdle = false;
  private danceFinishedThisIdle = false;
  private danceElapsed = 0;
  private postDanceBreakTimer = 0;
  private tailWavePhase = 0;
  private tailLiftPhase = 0;
  private peekWavePhase = 0;

  // True GLB bind poses for real-time anatomical arm/leg twist & elbow/knee corrective bone solvers
  private readonly bindSnapshots = new Map<THREE.Object3D, { quat: THREE.Quaternion; pos: THREE.Vector3 }>();
  private armCorrectiveL: ArmCorrectiveRig | null = null;
  private armCorrectiveR: ArmCorrectiveRig | null = null;
  private legCorrectiveL: LegCorrectiveRig | null = null;
  private legCorrectiveR: LegCorrectiveRig | null = null;

  // Cat ears (base + tip) & fluffy ear tufts (base + tip)
  private earL1: BoneRig | null = null;
  private earL2: BoneRig | null = null;
  private earR1: BoneRig | null = null;
  private earR2: BoneRig | null = null;
  private earTuftL1: BoneRig | null = null;
  private earTuftL2: BoneRig | null = null;
  private earTuftR1: BoneRig | null = null;
  private earTuftR2: BoneRig | null = null;
  private nextEarFlickAt = 2.8;
  private earFlickAt = -100;
  private earFlickSide: 1 | -1 = 1;
  private nextDreamTwitchAt = 5.5;
  private dreamTwitchAt = -100;
  private dreamTwitchSide: 1 | -1 = 1;
  private peekWaveAmt = 0;

  // Full 46-bone facial rig (16 eyelids + 4 eye corners + 6 eyebrows + 18 mouth/lip/cheek/teeth/jaw bones)
  private lidUpL: Array<{ fb: FaceBone; weight: number; archWeight: number; isCrease: boolean }> = [];
  private lidUpR: Array<{ fb: FaceBone; weight: number; archWeight: number; isCrease: boolean }> = [];
  private lidLoL: Array<{ fb: FaceBone; weight: number; archWeight: number }> = [];
  private lidLoR: Array<{ fb: FaceBone; weight: number; archWeight: number }> = [];
  private eyeCoInL: FaceBone | null = null;
  private eyeCoOutL: FaceBone | null = null;
  private eyeCoInR: FaceBone | null = null;
  private eyeCoOutR: FaceBone | null = null;
  private eyeAperture = 0.062;
  private lipGap = 0.0053;

  private browL: Array<FaceBone | null> = [null, null, null];
  private browR: Array<FaceBone | null> = [null, null, null];

  private mouthMaster: FaceBone | null = null;
  private colipL: FaceBone | null = null;
  private colipR: FaceBone | null = null;
  private zuibaL: FaceBone | null = null;
  private zuibaR: FaceBone | null = null;
  private cheekL: FaceBone | null = null;
  private cheekR: FaceBone | null = null;
  private uplipM: FaceBone | null = null;
  private uplip01L: FaceBone | null = null;
  private uplip01R: FaceBone | null = null;
  private uplip02L: FaceBone | null = null;
  private uplip02R: FaceBone | null = null;
  private lolipM: FaceBone | null = null;
  private lolip01L: FaceBone | null = null;
  private lolip01R: FaceBone | null = null;
  private lolip02L: FaceBone | null = null;
  private lolip02R: FaceBone | null = null;
  private yachiUp: FaceBone | null = null;
  private yachiLo: FaceBone | null = null;

  // World-space SpringBone solver for hair locks, flowing ribbons, sleeves, chest ruffles, skirt & waist accessories
  private readonly springSolver = new SpringBoneSolver();
  private deskBoxCollider: SpringBoxCollider | null = null;
  private readonly breastRigs: Array<SecondaryRig> = [];
  private readonly fingerJointsL: FingerJoint[] = [];
  private readonly fingerJointsR: FingerJoint[] = [];
  private readonly fingerChainsR: FingerJoint[][] = [[], [], [], [], []];
  private readonly mouseFingerCurlsR = new Float32Array(15);
  private readonly mouseFingerSplaysR = new Float32Array(15);
  /** 3D anchor mounted directly on `Bip001-R-Hand` at Mint's anatomical palm center, coupled to `MousePalmAnchor`. */
  private palmAnchorR: THREE.Object3D | null = null;
  private palmOffsetRightR = 0;
  private palmOffsetBackR = -0.016;
  private palmOffsetFingerR = 0.08;
  private readonly tmpMouseAnchorFwd = new THREE.Vector3(-0.10, 0, 0.995);
  private readonly tmpMouseAnchorUp = new THREE.Vector3(0, 1, 0);
  private hasMousePalmAnchor = false;

  // Secondary physics springs (ZZZ-style weighted 2D chest jiggle + responsive tail wave + ears/face)
  private readonly sBreastYL = new Spring1D(0, 4.2, 0.32);
  private readonly sBreastYR = new Spring1D(0, 4.0, 0.33);
  private readonly sBreastXL = new Spring1D(0, 3.6, 0.34);
  private readonly sBreastXR = new Spring1D(0, 3.5, 0.35);
  private readonly sTailWag = new Spring1D(0, 8.5, 0.42);
  private readonly sTailLift = new Spring1D(0, 7.5, 0.46);
  private readonly sTailStrike = new Spring1D(0, 7.2, 0.86);
  private readonly sTailPress = new Spring1D(0, 18.0, 0.68);
  private readonly tailTipSpring = new Spring3D(new THREE.Vector3(), 11.5, 0.82);
  private readonly sMousingBlend = new Spring1D(0, 6.5, 0.92);
  private readonly sMouseClickL = new Spring1D(0, 22, 0.72);
  private readonly sMouseClickR = new Spring1D(0, 22, 0.72);
  private lastPointerDevice: 'mouse' | 'tablet' | 'trackpad' = 'mouse';
  private tailTipInitialized = false;
  private readonly tailSegLens: number[] = [];
  private readonly tailRestPos: THREE.Vector3[] = [];
  private tailTotalLen = 0;
  private readonly sEarLag = new Spring1D(0, 7.5, 0.34);
  private readonly sMouthOpen = new Spring1D(0, 10.5, 0.72);
  private readonly sSmile = new Spring1D(0.22, 7.5, 0.78);
  private readonly sBrowFrown = new Spring1D(0, 8.0, 0.75);
  private readonly sBrowRaise = new Spring1D(0, 8.0, 0.75);

  private prevKeyPressL = false;
  private prevKeyPressR = false;
  private prevBodyVelX = 0;
  private prevHeadYawVel = 0;

  private readonly armSlot: { L: KeySlot; R: KeySlot } = {
    L: { keyId: null, down: false, lastActive: -100 },
    R: { keyId: null, down: false, lastActive: -100 },
  };
  private readonly tailSlot: KeySlot = { keyId: null, down: false, lastActive: -100 };
  private lastAnyKeyAt = -100;

  private readonly tmpTargetL = new THREE.Vector3();
  private readonly tmpTargetR = new THREE.Vector3();
  private readonly tmpTailTarget = new THREE.Vector3();
  private readonly tmpMouseTarget = new THREE.Vector3();
  private readonly tmpWasdTarget = new THREE.Vector3();
  private readonly tmpRestF = new THREE.Vector3();
  private readonly tmpRestJ = new THREE.Vector3();

  private readonly gpL = new THREE.Vector3();
  private readonly gpR = new THREE.Vector3();
  private readonly gpTail = new THREE.Vector3();
  private readonly tmpPoleL = new THREE.Vector3();
  private readonly tmpPoleR = new THREE.Vector3();
  private chestColliderBone: THREE.Object3D | null = null;
  private readonly tmpBustL = new THREE.Vector3();
  private readonly tmpBustR = new THREE.Vector3();
  private readonly tmpChestCenter = new THREE.Vector3();
  private readonly tmpForeA = new THREE.Vector3();
  private readonly tmpForeB = new THREE.Vector3();
  private readonly tmpSeg = new THREE.Vector3();
  private readonly tmpDiff = new THREE.Vector3();
  private readonly tmpInvRootM4 = new THREE.Matrix4();
  /** Soft contact shadow plane on the virtual ground plane beneath Mint's feet (groundY + 0.001). */
  private groundShadowMesh: THREE.Mesh | null = null;
  private groundShadowMat: THREE.MeshBasicMaterial | null = null;
  private groundShadowTex: THREE.CanvasTexture | null = null;

  constructor(...args: ConstructorParameters<typeof HumanoidModel3D>) {
    super(...args);
    if (!this.config.baseOffset) {
      // Full-body standing upright behind the keyboard with feet planted on the virtual ground plane
      this.basePos.set(0.24, -2.05, 0.08);
      this.root.position.copy(this.basePos);
    }
    this.cafeRootOffsetX = -0.22;
    this.cafeRootOffsetY = 0.24;
    this.cafeRootOffsetZ = -0.34;
    this.maxShiftX = 0.54;
    this.idleRootTiltScale = 0.08;
    // Preserve Mint's realistic NTE anime head/body proportions with calm, poised idle motion (minimal bobble)
    this.rootSquashScale = 0.16;
    this.idleRootMotionScale = 0.16;
    // Mint-tuned side peek framing (cute ~39° lean instead of lying horizontal) & desk-safe cat-nap settle
    this.peekTiltRad = 0.68;
    this.peekHeadInward = 0.24;
    this.peekHeadOffsetY = 0.06;
    // Standing doze-off (inemuri): stay completely upright with gentle contrapposto & head nod (zero forward lean into keyboard)
    this.sleepRootDropY = 0.0;
    this.sleepRootFwdZ = 0.0;
    this.sleepTargetLean = 0.0;
    this.sleepSpineLeanScale = 0.0;
    // Keep elbows strictly below shoulder Y and behind torso Z so arms never flare or flip upward
    this.elbowOutBias = 0.38;
    this.elbowDownBias = 0.78;
    this.elbowBackBias = 0.50;
    this.crossArmSpread = 0.092;
    this.relaxUnusedArm = true;
    this.useHandBackOrientation = true;
    this.pressDropY = 0.022;
    this.pressWristPitch = 0.05;
  }

  protected override getBoneMap(): HumanoidBoneMap {
    return MINT_BONE_MAP;
  }

  /**
   * Override HumanoidModel3D's eyelid setup: Mint has 16 real weight-painted eyelid bones
   * (controlling both eye-socket skin and 3D eyelashes), so we bind those directly instead
   * of synthesizing morph targets or attaching fake eyelid planes.
   */
  protected override setupIrisAndEyelids(
    scene: THREE.Group,
    _headRaw: THREE.Object3D | null,
    _eyeLRaw: THREE.Object3D | null,
    _eyeRRaw: THREE.Object3D | null,
    map: HumanoidBoneMap = MINT_BONE_MAP,
  ): void {
    scene.traverse((obj) => {
      const sm = obj as THREE.SkinnedMesh;
      if (!sm.isSkinnedMesh) return;
      if (map.irisMeshPattern && map.irisMeshPattern.test(sm.name)) {
        this.irisMeshes.push(sm);
      }
    });

    const addUpLid = (
      arr: Array<{ fb: FaceBone; weight: number; archWeight: number; isCrease: boolean }>,
      prefix: string,
      weight: number,
      archWeight: number,
      isCrease = false,
    ): void => {
      const fb = makeFaceBone(findBoneByPrefix(scene, prefix), this.root);
      if (fb) arr.push({ fb, weight, archWeight, isCrease });
    };
    const addLoLid = (
      arr: Array<{ fb: FaceBone; weight: number; archWeight: number }>,
      prefix: string,
      weight: number,
      archWeight: number,
    ): void => {
      const fb = makeFaceBone(findBoneByPrefix(scene, prefix), this.root);
      if (fb) arr.push({ fb, weight, archWeight });
    };

    // Upper eyelid lash bones (up = center, 02 = inner, 03 = outer) vs upper eyelid crease/fold bones (04, 05 sit higher)
    addUpLid(this.lidUpL, 'BON_eyelid_up_L', 1.0, 1.0, false);
    addUpLid(this.lidUpL, 'BON_eyelid02_up_L', 0.82, 0.55, false);
    addUpLid(this.lidUpL, 'BON_eyelid03_up_L', 0.84, 0.55, false);
    addUpLid(this.lidUpL, 'BON_eyelid04_up_L', 0.30, 0.20, true);
    addUpLid(this.lidUpL, 'BON_eyelid05_up_L', 0.28, 0.18, true);

    addUpLid(this.lidUpR, 'BON_eyelid_up_R', 1.0, 1.0, false);
    addUpLid(this.lidUpR, 'BON_eyelid02_up_R', 0.82, 0.55, false);
    addUpLid(this.lidUpR, 'BON_eyelid03_up_R', 0.84, 0.55, false);
    addUpLid(this.lidUpR, 'BON_eyelid04_up_R', 0.30, 0.20, true);
    addUpLid(this.lidUpR, 'BON_eyelid05_up_R', 0.28, 0.18, true);

    // Inner & outer eye corner bones so eyelids close & smile cleanly with zero corner pinching
    this.eyeCoInL = makeFaceBone(findBoneByPrefix(scene, 'BON_eyeCo_in_L'), this.root);
    this.eyeCoOutL = makeFaceBone(findBoneByPrefix(scene, 'BON_eyeCo_out_L'), this.root);
    this.eyeCoInR = makeFaceBone(findBoneByPrefix(scene, 'BON_eyeCo_in_R'), this.root);
    this.eyeCoOutR = makeFaceBone(findBoneByPrefix(scene, 'BON_eyeCo_out_R'), this.root);

    // Lower eyelid bones
    addLoLid(this.lidLoL, 'BON_eyelid_lo_L', 1.0, 1.0);
    addLoLid(this.lidLoL, 'BON_eyelid02_lo_L', 0.72, 0.50);
    addLoLid(this.lidLoL, 'BON_eyelid03_lo_L', 0.70, 0.45);

    addLoLid(this.lidLoR, 'BON_eyelid_lo_R', 1.0, 1.0);
    addLoLid(this.lidLoR, 'BON_eyelid02_lo_R', 0.72, 0.50);
    addLoLid(this.lidLoR, 'BON_eyelid03_lo_R', 0.70, 0.45);

    // Measure actual world-space vertical eye aperture & lip gap so facial animations never overshoot or clip
    const upBone = findBoneByPrefix(scene, 'BON_eyelid_up_L');
    const loBone = findBoneByPrefix(scene, 'BON_eyelid_lo_L');
    const upLipRaw = findBoneByPrefix(scene, 'Bon_uplip_M');
    const loLipRaw = findBoneByPrefix(scene, 'Bon_Lolip_M');
    this.root.updateMatrixWorld(true);
    if (upBone && loBone) {
      const uW = upBone.getWorldPosition(TMP_V1);
      const lW = loBone.getWorldPosition(TMP_V2);
      const dy = Math.abs(uW.y - lW.y);
      if (dy > 0.005) {
        this.eyeAperture = dy;
      }
    }
    if (upLipRaw && loLipRaw) {
      const uW = upLipRaw.getWorldPosition(TMP_V1);
      const lW = loLipRaw.getWorldPosition(TMP_V2);
      const dy = Math.abs(uW.y - lW.y);
      if (dy > 0.0015) {
        this.lipGap = dy;
      }
    }

    // Eyebrows (01 = inner, 02 = mid, 03 = outer)
    this.browL = [
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow01_L'), this.root),
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow02_L'), this.root),
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow03_L'), this.root),
    ];
    this.browR = [
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow01_R'), this.root),
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow02_R'), this.root),
      makeFaceBone(findBoneByPrefix(scene, 'Bon_eyebrow03_R'), this.root),
    ];

    // Mouth master, lips, cheeks & upper/lower teeth
    this.mouthMaster = makeFaceBone(findBoneByPrefix(scene, 'mouth'), this.root);
    this.colipL = makeFaceBone(findBoneByPrefix(scene, 'Bon_colip_L'), this.root);
    this.colipR = makeFaceBone(findBoneByPrefix(scene, 'Bon_colip_R'), this.root);
    this.zuibaL = makeFaceBone(findBoneByPrefix(scene, 'Bon_zuiba_L'), this.root);
    this.zuibaR = makeFaceBone(findBoneByPrefix(scene, 'Bon_zuiba_R'), this.root);
    this.cheekL = makeFaceBone(findBoneByPrefix(scene, 'Bon_lianjia_L'), this.root);
    this.cheekR = makeFaceBone(findBoneByPrefix(scene, 'Bon_lianjia_R'), this.root);
    this.uplipM = makeFaceBone(upLipRaw, this.root);
    this.uplip01L = makeFaceBone(findBoneByPrefix(scene, 'Bon_uplip01_L'), this.root);
    this.uplip01R = makeFaceBone(findBoneByPrefix(scene, 'Bon_uplip01_R'), this.root);
    this.uplip02L = makeFaceBone(findBoneByPrefix(scene, 'Bon_uplip02_L'), this.root);
    this.uplip02R = makeFaceBone(findBoneByPrefix(scene, 'Bon_uplip02_R'), this.root);
    this.lolipM = makeFaceBone(loLipRaw, this.root);
    this.lolip01L = makeFaceBone(findBoneByPrefix(scene, 'Bon_Lolip01_L'), this.root);
    this.lolip01R = makeFaceBone(findBoneByPrefix(scene, 'Bon_Lolip01_R'), this.root);
    this.lolip02L = makeFaceBone(findBoneByPrefix(scene, 'Bon_Lolip02_L'), this.root);
    this.lolip02R = makeFaceBone(findBoneByPrefix(scene, 'Bon_Lolip02_R'), this.root);
    this.yachiUp = makeFaceBone(findBoneByPrefix(scene, 'Bon_yachi_up'), this.root);
    this.yachiLo = makeFaceBone(findBoneByPrefix(scene, 'Bon_yachi_lo'), this.root);
  }

  protected override applyEyelidState(
    closeAmt: number,
    happyAmt: number,
    forceSleepStyle: boolean,
    crossAmt = 0,
  ): void {
    const close = clamp(closeAmt, 0, 1);
    const happy = forceSleepStyle ? 0 : clamp(happyAmt, 0, 1);
    const glare = clamp(Math.max(crossAmt, this.sBrowFrown.x * 0.9), 0, 1) * (1 - close * 0.7);
    const ap = this.eyeAperture;

    // Anatomically calibrated closure (sums cleanly to 1.00 * ap with zero overlap/interpenetration):
    // - Blink/sleep: upper lid descends 84% of aperture while lower lid rises 16%.
    // - Happy (^ ^): upper lid lowers 42%, lower lid rises 54%, with center arched upward and eye corners softly lifted.
    // - Angry glare: upper lid lowers ~26% & lower lid rises ~10% for an unmistakable sharp anime scowl.
    // Keep a gentle forward clearance (+Z) so closed 3D eyelashes & eyelids stay cleanly in front of eyeball/face skin (zero z-fighting).
    const upDropBase = mix(ap * 0.84, ap * 0.42, happy) * close + ap * 0.26 * glare;
    const loRiseBase = mix(ap * 0.16, ap * 0.54, happy) * close + ap * 0.10 * glare;
    const fwdClearance = ap * 0.07 * Math.max(close, glare * 0.45);

    for (const group of [this.lidUpL, this.lidUpR]) {
      for (const item of group) {
        const happyArchLift = happy * close * ap * 0.10 * item.archWeight;
        const dy = -upDropBase * item.weight + happyArchLift;
        const dz = (item.isCrease ? fwdClearance * 0.25 : fwdClearance) * item.weight;
        offsetFaceBone(item.fb, 0, dy, dz);
      }
    }
    for (const group of [this.lidLoL, this.lidLoR]) {
      for (const item of group) {
        const happyArchLift = happy * close * ap * 0.09 * item.archWeight;
        const dy = loRiseBase * item.weight + happyArchLift;
        offsetFaceBone(item.fb, 0, dy, fwdClearance * 0.55 * item.weight);
      }
    }

    // Soften inner & outer eye corners with blink/smile so lashes curve smoothly without corner pinching
    const cornerInY = mix(-ap * 0.04, ap * 0.06, happy) * close;
    const cornerOutY = mix(-ap * 0.07, ap * 0.11, happy) * close;
    const cornerFwd = ap * 0.025 * close;
    const cornerSmileIn = happy * close * ap * 0.03;
    offsetFaceBone(this.eyeCoInL, 0, cornerInY, cornerFwd);
    offsetFaceBone(this.eyeCoInR, 0, cornerInY, cornerFwd);
    offsetFaceBone(this.eyeCoOutL, -cornerSmileIn, cornerOutY, cornerFwd);
    offsetFaceBone(this.eyeCoOutR, cornerSmileIn, cornerOutY, cornerFwd);

    const hideIris = close > 0.86;
    for (const m of this.irisMeshes) {
      m.visible = !hideIris;
    }
  }

  protected override onPreSetupScene(scene: THREE.Group, animations: THREE.AnimationClip[] = []): void {
    // Remove detached accessory sub-skeletons/meshes placed off to the side in the GLB
    const toRemove: THREE.Object3D[] = [];
    scene.traverse((obj) => {
      if (DETACHED_PROP_PREFIXES.some((prefix) => obj.name.startsWith(prefix))) {
        toRemove.push(obj);
      }
    });
    for (const obj of toRemove) {
      obj.parent?.remove(obj);
    }

    // Eliminate z-fighting on facial overlays, closed swimsuit shells, and duplicate coplanar tris
    fixMintZFighting(scene);

    // Snapshot every bone's TRUE GLB bind pose BEFORE evaluating frame 0 of `char_mint_stand_show_1`.
    // NTE's arm/leg twist and elbow/knee corrective equations are defined relative to this bind pose.
    this.bindSnapshots.clear();
    scene.traverse((obj) => {
      this.bindSnapshots.set(obj, {
        quat: obj.quaternion.clone(),
        pos: obj.position.clone(),
      });
    });

    // Mount Mint's authentic 24.083s NTE dance/showcase animation (`char_mint_stand_show_1`, 0.00° loop seam)
    // with static face tracks stripped so our live 46-bone facial rig drives eyes, blinking & expressions cleanly.
    this.nteTrackNodeNames.clear();
    this.ntePosTrackNodeNames.clear();
    if (animations.length > 0) {
      const srcClip = animations[0];
      const filteredTracks: THREE.KeyframeTrack[] = [];
      for (const track of srcClip.tracks) {
        const dotIdx = track.name.lastIndexOf('.');
        const nodeName = dotIdx >= 0 ? track.name.slice(0, dotIdx) : track.name;
        const prop = dotIdx >= 0 ? track.name.slice(dotIdx + 1) : '';
        // Strip face, weapon/prop sockets, and scale tracks so items never teleport or pop during the dance
        if (FACE_TRACK_RE.test(nodeName) || prop === 'scale') continue;
        filteredTracks.push(track);
        this.nteTrackNodeNames.add(nodeName);
        if (prop === 'position') {
          this.ntePosTrackNodeNames.add(nodeName);
        }
      }
      const nteClip = new THREE.AnimationClip(srcClip.name, srcClip.duration, filteredTracks);
      this.nteClipDuration = Math.max(1, nteClip.duration || 24.083);
      this.nteSceneRef = scene;
      this.nteMixer = new THREE.AnimationMixer(scene);
      this.nteAction = this.nteMixer.clipAction(nteClip);
      this.nteAction.setLoop(THREE.LoopRepeat, Infinity);
      this.nteAction.play();
      this.nteMixer.setTime(0.01);
    }

    // Shape the 9-bone cat tail with a graceful S-curve peeking visibly around her right hip (+X)
    // above desk height so it never vanishes behind her back hair or desk occluder in idle states.
    const tailBones: THREE.Object3D[] = [];
    for (const prefix of TAIL_BONE_PREFIXES) {
      const b = findBoneByPrefix(scene, prefix);
      if (b) tailBones.push(b);
    }
    if (tailBones.length >= 2) {
      const tailDir = new THREE.Vector3();
      drapeChain(scene, tailBones, (idx) => {
        const t = idx / Math.max(1, tailBones.length - 2);
        // Stay strictly behind the torso midline (-Z) while sweeping cleanly outward past her right hip (+X)
        // so the tail peeks beside her waist without ever entering her left arm's swing corridor
        const dx = mix(0.54, 0.76, t) + Math.sin(t * Math.PI) * 0.14;
        const dy = mix(-0.18, 0.28, t * t) - Math.sin(t * Math.PI) * 0.12;
        const dz = mix(-0.76, -0.32, t);
        return tailDir.set(dx, dy, dz).normalize();
      });
    }

    scene.updateMatrixWorld(true);
  }

  protected override onPostNormalizeScene(scene: THREE.Group): void {
    this.sceneScaleFactor = Math.max(1e-4, scene.scale.y);
    // Center X and Z on Mint's pelvis instead of hair/tail bounding box so she stands right behind the keyboard
    const pelvis = findBoneByPrefix(scene, 'Bip001-Pelvis');
    if (pelvis) {
      scene.updateMatrixWorld(true);
      const pWorld = pelvis.getWorldPosition(TMP_V1);
      scene.position.x -= pWorld.x;
      scene.position.z -= pWorld.z;
      scene.updateMatrixWorld(true);
    }
  }

  protected override onSetupAppendages(scene: THREE.Group): void {
    // Ensure no clipping planes are attached to any Mint material so her full standing body & shoes stay visible
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        if (mat.clippingPlanes && mat.clippingPlanes.length > 0) {
          mat.clippingPlanes = [];
          mat.needsUpdate = true;
        }
      }
    });

    // Soft ground contact shadow decal directly beneath Mint's feet (groundY + 0.001, depthWrite: false)
    this.groundShadowTex = makeDeskContactShadowTex();
    if (this.groundShadowTex) {
      this.groundShadowMat = new THREE.MeshBasicMaterial({
        map: this.groundShadowTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.44,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      this.groundShadowMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.35, 0.95), this.groundShadowMat);
      this.groundShadowMesh.name = 'MintGroundContactShadow';
      this.groundShadowMesh.rotation.x = -Math.PI * 0.5;
      this.groundShadowMesh.position.set(0, 0.001, 0);
      this.groundShadowMesh.renderOrder = -5;
      this.groundShadowMesh.frustumCulled = false;
      this.root.add(this.groundShadowMesh);
    }

    // Capture Mint's exact bone-local finger axis and back-of-hand normal so IK aligns palms flat
    // instead of assuming Blender Rigify's +Y finger axis!
    for (const [arm, side] of [
      [this.armL, 'L'],
      [this.armR, 'R'],
    ] as const) {
      if (!arm) continue;
      arm.wrist.hz = 13.5;
      arm.wrist.damping = 0.80;
      arm.press.hz = 22;
      arm.press.damping = 0.68;
      // Clamp max reach slightly below full extension so elbows never hyper-extend or lock straight
      arm.maxReachFrac = 0.96;
      // Bip001 forearms hinge purely via negative local Z rotation (`upperDir × foreDir = -Z`)
      arm.elbowHingeLocal = new THREE.Vector3(0, 0, -1);
      arm.foreBindQuat = this.makeBindSnapshot(arm.fore)?.bindQuat ?? arm.fore.quaternion.clone();

      const fIdx = findBoneByPrefix(scene, `Bip001-${side}-Finger1`);
      const fMid = findBoneByPrefix(scene, `Bip001-${side}-Finger2`);
      const fPnk = findBoneByPrefix(scene, `Bip001-${side}-Finger4`);
      if (fMid) {
        this.root.updateMatrixWorld(true);
        const pH = arm.hand.getWorldPosition(TMP_V1);
        const pM = fMid.getWorldPosition(TMP_V2);
        const worldFinger = pM.sub(pH).normalize();
        const worldBack = new THREE.Vector3(0, 1, 0);
        if (fIdx && fPnk) {
          const pI = fIdx.getWorldPosition(TMP_V3);
          const pP = fPnk.getWorldPosition(TMP_V4);
          const across = pP.sub(pI).normalize();
          // Exact anatomical right-hand rule (+Z fingers, +Y back-of-hand):
          // Left hand (pinky=+X): finger x across = +Y (back); Right hand (pinky=-X): across x finger = +Y (back)
          if (side === 'L') {
            worldBack.crossVectors(worldFinger, across);
          } else {
            worldBack.crossVectors(across, worldFinger);
          }
          if (worldBack.lengthSq() > 1e-6) worldBack.normalize();
        }
        const invHandQ = arm.hand.getWorldQuaternion(TMP_Q1).invert();
        arm.handFingerLocal = worldFinger.clone().applyQuaternion(invHandQ).normalize();
        arm.handBackLocal = worldBack.clone().applyQuaternion(invHandQ).normalize();

        // Mount an explicit 3D palm anchor on Mint's right hand (between wrist & index/middle metacarpals,
        // offset onto the palm underside) so her palm couples directly to `MousePalmAnchor` with zero magic offsets!
        if (side === 'R') {
          const pHW = arm.hand.getWorldPosition(new THREE.Vector3());
          const pMW = fMid.getWorldPosition(new THREE.Vector3());
          const pIW = fIdx ? fIdx.getWorldPosition(new THREE.Vector3()) : pMW;
          const knuckleMid = pIW.clone().lerp(pMW, 0.50);
          const palmWorld = pHW.clone().lerp(knuckleMid, 0.68).addScaledVector(worldBack, -0.020);

          const worldRight = new THREE.Vector3().crossVectors(worldBack, worldFinger).normalize();
          const deltaW = palmWorld.clone().sub(pHW);
          this.palmOffsetRightR = deltaW.dot(worldRight);
          this.palmOffsetBackR = deltaW.dot(worldBack);
          this.palmOffsetFingerR = deltaW.dot(worldFinger);

          const anchor = new THREE.Object3D();
          anchor.name = 'MintRightPalmAnchor';
          anchor.position.copy(arm.hand.worldToLocal(palmWorld.clone()));
          arm.hand.add(anchor);
          this.palmAnchorR = anchor;
        }
      }
    }

    this.spineUpperRig = makeBoneRig(findBoneByPrefix(scene, 'Bip001-Spine2'), this.root);
    this.neckRig = makeBoneRig(findBoneByPrefix(scene, 'Bip001-Neck'), this.root);
    this.pelvisRig = makeBoneRig(findBoneByPrefix(scene, 'Bip001-Pelvis'), this.root);
    this.footL = makeBoneRig(findBoneByPrefix(scene, 'Bip001-L-Foot'), this.root);
    this.footR = makeBoneRig(findBoneByPrefix(scene, 'Bip001-R-Foot'), this.root);
    this.toeL = makeBoneRig(findBoneByPrefix(scene, 'Bip001-L-Toe0'), this.root);
    this.toeR = makeBoneRig(findBoneByPrefix(scene, 'Bip001-R-Toe0'), this.root);
    this.buttL = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_butt_001'), this.root);
    this.buttR = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_butt_001'), this.root);
    this.upperLegMuscleL = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_upperLegMuscleA_001'), this.root);
    this.upperLegMuscleR = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_upperLegMuscleA_001'), this.root);

    // Snapshot exact frame-0 dance quaternions before sculpting Mint's straight NTE hair rest pose for interactive/idle play
    const frame0Quats = new Map<THREE.Object3D, THREE.Quaternion>();
    scene.traverse((obj) => {
      if (this.nteTrackNodeNames.has(obj.name)) {
        frame0Quats.set(obj, obj.quaternion.clone());
      }
    });
    this.sculptStraightNteHairRestPose(scene);

    // Bind ALL ~300 NTE clip-animated bones (with straight NTE hair & draped tail rest poses preserved for interactive mode!)
    this.nteBones.length = 0;
    const bipRootBone = findBoneByPrefix(scene, 'Bip001');
    const tailBoneSet = new Set<THREE.Object3D>();
    for (const prefix of TAIL_BONE_PREFIXES) {
      const tb = findBoneByPrefix(scene, prefix);
      if (tb) tailBoneSet.add(tb);
    }
    scene.traverse((obj) => {
      if (!this.nteTrackNodeNames.has(obj.name)) return;
      this.nteBones.push({
        bone: obj,
        restQuat: obj.quaternion.clone(),
        restPos: obj.position.clone(),
        nteQuat: (frame0Quats.get(obj) ?? obj.quaternion).clone(),
        ntePos: obj.position.clone(),
        hasPosTrack: this.ntePosTrackNodeNames.has(obj.name),
        isRootBip: obj === bipRootBone,
        isTail: tailBoneSet.has(obj),
      });
    });

    // Bind anatomical arm/leg twist & elbow/knee corrective bone chains using true GLB bind poses
    this.setupCorrectiveRigs(scene);

    // Keep Mint's authentic frame-0 right-hand-on-hip idle stance for `armR`!
    // Only replace `armL` with a clean relaxed standing hang beside her left thigh.
    // (nteBones already captured frame-0 quats above so the 24s NTE dance loop still crossfades seamlessly.)
    this.root.updateMatrixWorld(true);
    if (this.armL) {
      const arm = this.armL;
      const s = arm.side;
      const shW = arm.upper.getWorldPosition(TMP_V1);
      const reach = arm.lenA + arm.lenB;
      const restWrist = TMP_V2.set(shW.x + s * reach * 0.20, shW.y - reach * 0.92, shW.z + 0.02);
      const restPole = TMP_V3.set(s * 0.35, -0.20, -0.85).normalize();
      const restFinger = TMP_V4.set(-s * 0.06, -0.98, 0.14).normalize();
      const restBack = TMP_V5.set(s * 0.96, -0.10, 0.24).normalize();
      solveTwoBoneIK(arm, restWrist, restPole, restFinger, restBack);
      arm.upperRest.copy(arm.upper.quaternion);
      arm.foreRest.copy(arm.fore.quaternion);
      arm.handRest.copy(arm.hand.quaternion);
    }

    this.tailRigs.length = 0;
    this.tailSegLens.length = 0;
    this.tailRestPos.length = 0;
    this.tailTotalLen = 0;
    for (const prefix of TAIL_BONE_PREFIXES) {
      const rig = makeBoneRig(findBoneByPrefix(scene, prefix), this.root);
      if (rig) {
        this.tailRigs.push(rig);
        this.tailRestPos.push(rig.bone.position.clone());
      }
    }
    if (this.tailRigs.length >= 2) {
      this.root.updateMatrixWorld(true);
      for (let i = 0; i < this.tailRigs.length - 1; i++) {
        const len = this.tailRigs[i].bone
          .getWorldPosition(TMP_V1)
          .distanceTo(this.tailRigs[i + 1].bone.getWorldPosition(TMP_V2));
        this.tailSegLens.push(len);
        this.tailTotalLen += len;
      }
    }

    // Two-segment cat ears + fluffy ear tufts
    this.earL1 = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_ear_001'), this.root);
    this.earL2 = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_ear_002'), this.root);
    this.earR1 = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_ear_001'), this.root);
    this.earR2 = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_ear_002'), this.root);
    this.earTuftL1 = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_earA_001'), this.root);
    this.earTuftL2 = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_earA_002'), this.root);
    this.earTuftR1 = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_earA_001'), this.root);
    this.earTuftR2 = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_earA_002'), this.root);

    // Refresh full world matrices (including finger children) after standing rest IK before sampling finger curl axes!
    this.root.updateMatrixWorld(true);

    // Collect ALL 10 fingers (all 3 segments per finger) using exact anatomical palm-inward axis from handBackLocal.
    // For the right hand (which starts curled on her hip in stand_show), compute `curlAxis` and `backAxis`
    // in the mirrored `openRest` pose so positive `curl` ALWAYS flexes fingers cleanly inward toward the palm!
    for (const [side, arm, out] of [
      ['L', this.armL, this.fingerJointsL],
      ['R', this.armR, this.fingerJointsR],
    ] as const) {
      const palmWorld = new THREE.Vector3(0, -1, 0);
      if (arm?.handBackLocal) {
        const handWorldQ = arm.hand.getWorldQuaternion(TMP_Q1);
        palmWorld.copy(arm.handBackLocal).applyQuaternion(handWorldQ).negate().normalize();
      }
      for (const idx of [0, 1, 2, 3, 4]) {
        const b0 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}`);
        const b1 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}1`);
        const b2 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}2`);
        const bEnd = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}2_end`);
        const l0 = side === 'R' ? findBoneByPrefix(scene, `Bip001-L-Finger${idx}`) : null;
        const l1 = side === 'R' ? findBoneByPrefix(scene, `Bip001-L-Finger${idx}1`) : null;
        const l2 = side === 'R' ? findBoneByPrefix(scene, `Bip001-L-Finger${idx}2`) : null;
        const pairs: Array<[THREE.Object3D | null, THREE.Object3D | null, THREE.Object3D | null, number]> = [
          [b0, b1, l0, 0],
          [b1, b2, l1, 1],
          [b2, bEnd, l2, 2],
        ];
        // Temporarily apply mirrored openRest down the right-hand finger chain so world matrices & curl axes match openRest
        const savedQuats: Array<{ bone: THREE.Object3D; quat: THREE.Quaternion; openRest?: THREE.Quaternion }> = [];
        for (const [b, , lMirror] of pairs) {
          if (!b) continue;
          const origQ = b.quaternion.clone();
          let openRest: THREE.Quaternion | undefined;
          if (lMirror) {
            const qL = lMirror.quaternion;
            openRest = new THREE.Quaternion(-qL.x, -qL.y, qL.z, qL.w).normalize();
            b.quaternion.copy(openRest);
            updateBoneMatrixWorldSelf(b);
          }
          savedQuats.push({ bone: b, quat: origQ, openRest });
        }
        if (bEnd) updateBoneMatrixWorldSelf(bEnd);

        for (let pi = 0; pi < pairs.length; pi++) {
          const [b, nxt, , segIdx] = pairs[pi];
          if (!b || !nxt) continue;
          const saved = savedQuats.find((s) => s.bone === b);
          const p0 = b.getWorldPosition(TMP_V1);
          const p1 = nxt.getWorldPosition(TMP_V2);
          const worldAxis = TMP_V3.crossVectors(p1.sub(p0).normalize(), palmWorld);
          if (worldAxis.lengthSq() < 1e-6) worldAxis.set(0, 0, 1);
          else worldAxis.normalize();
          const boneWorldQ = b.getWorldQuaternion(TMP_Q1);
          const invBoneQ = boneWorldQ.invert();
          const localAxis = worldAxis.clone().applyQuaternion(invBoneQ).normalize();
          const backAxis = palmWorld.clone().negate().applyQuaternion(invBoneQ).normalize();
          const joint: FingerJoint = {
            bone: b,
            tipBone: nxt,
            rest: saved ? saved.quat : b.quaternion.clone(),
            openRest: saved?.openRest,
            curlAxis: localAxis,
            backAxis,
            fingerIdx: idx,
            segIdx,
          };
          out.push(joint);
          if (side === 'R') {
            this.fingerChainsR[idx].push(joint);
          }
        }
        // Restore original frame-0 finger quats
        for (const s of savedQuats) {
          s.bone.quaternion.copy(s.quat);
          updateBoneMatrixWorldSelf(s.bone);
        }
      }
    }

    // Register ALL hair, ribbon, sleeve, chest ruffle/pendant, skirt, and waist accessory bones
    // into our world-space SpringBone physics solver (with head/torso/shoulder/pelvis/desk colliders)!
    this.root.updateMatrixWorld(true);
    const fallbackDown = new THREE.Vector3(0, -1, 0);

    scene.traverse((obj) => {
      const n = obj.name;
      if (/_end(?:_|$)/i.test(n)) return;
      const depth = parseChainDepth(n);
      const side = n.includes('_l_') ? 1 : n.includes('_r_') ? -1 : 0;

      if (/^Bn_[lr]_hairB[A-Z]_/i.test(n)) {
        // Long straight NTE back hair locks: sleek vertical hang with gravity-fall physics & calm damped settle
        const isCrownOrFork = depth <= 1 || obj.children.length > 1;
        this.springSolver.addBone(
          obj,
          'hairBack',
          {
            hz: isCrownOrFork ? 3.2 : Math.max(2.35, 2.95 - Math.min(depth, 5) * 0.12),
            damping: 0.84,
            gravity: isCrownOrFork ? 0.18 : 0.62,
            maxAngleRad: isCrownOrFork ? 0.18 : 0.26 + Math.min(depth, 4) * 0.04,
            windScale: isCrownOrFork ? 0.05 : 0.14,
            hitRadius: 0.034,
            collide: true,
            inertiaScale: isCrownOrFork ? 0.42 : 0.58,
            gravityFall: isCrownOrFork ? 0.28 : clamp(0.62 + Math.min(depth, 5) * 0.06, 0.62, 0.88),
            phaseOverride: side >= 0 ? 0.0 : 1.15,
          },
          depth,
          side,
          fallbackDown,
          0.14,
        );
      } else if (
        /^Bn_[lr]_hair[A-Z]*_0\d\d_/i.test(n) ||
        /^Bn_m_hair(?:Ball)?_0\d\d_/i.test(n) ||
        /^Bone01[345]_/i.test(n)
      ) {
        // Front bangs, cheek locks, collar braid & crown tuft: preserves exact sculpted brow/cheek arch when upright,
        // falls gently with gravity on head tilt without ever collapsing into forehead, eyes, or collarbones
        const isScalpRoot = depth === 0;
        const isShoulderLock = /^Bn_[lr]_hair[CD]_/i.test(n) && !/^Bn_r_hairD_00[13]_/i.test(n);
        this.springSolver.addBone(
          obj,
          'hairFront',
          {
            hz: isScalpRoot ? 4.4 : Math.max(3.1, 3.9 - Math.min(depth, 4) * 0.18),
            damping: 0.82,
            gravity: isScalpRoot ? 0.05 : 0.34,
            maxAngleRad: isScalpRoot ? 0.08 : 0.14 + Math.min(depth, 4) * 0.035,
            windScale: isScalpRoot ? 0.03 : 0.10,
            hitRadius: isShoulderLock ? 0.024 : 0.018,
            collide: !isScalpRoot,
            inertiaScale: isScalpRoot ? 0.25 : 0.52,
            gravityFall: isScalpRoot
              ? 0.08
              : isShoulderLock
                ? clamp(0.45 + Math.min(depth, 3) * 0.10, 0.45, 0.72)
                : 0.28,
            phaseOverride: side > 0 ? 0.4 : side < 0 ? 1.55 : 0.95,
          },
          depth,
          side,
          fallbackDown,
          0.09,
        );
      } else if (/^Bn_[lr]_piaodai_0\d\d_/i.test(n)) {
        // Long flowing shoulder/back ribbons (piaodai): silky, airy cloth layered cleanly beneath outer hair
        this.springSolver.addBone(
          obj,
          'ribbon',
          {
            hz: Math.max(1.65, 2.40 - Math.min(depth, 5) * 0.14),
            damping: 0.42,
            gravity: 1.35,
            maxAngleRad: 0.28 + Math.min(depth, 5) * 0.07,
            windScale: 0.95,
            flutterScale: 1.15,
            hitRadius: 0.016,
            collide: true,
            inertiaScale: 0.90,
            worldDownBias: clamp(0.24 + Math.min(depth, 5) * 0.07, 0.24, 0.56),
          },
          depth,
          side,
          fallbackDown,
          0.11,
        );
      } else if (/^Bn_[lrm]_tie[A-Z]*_0\d\d_/i.test(n)) {
        // Collar bow tie & tails: light fluttery cloth with compact collision radius
        this.springSolver.addBone(
          obj,
          'tie',
          {
            hz: Math.max(2.3, 3.1 - Math.min(depth, 3) * 0.22),
            damping: 0.35,
            gravity: 0.85,
            maxAngleRad: 0.20 + Math.min(depth, 3) * 0.07,
            windScale: 0.85,
            flutterScale: 1.15,
            hitRadius: 0.012,
            collide: true,
            inertiaScale: 0.92,
            worldDownBias: clamp(0.12 + Math.min(depth, 3) * 0.05, 0.12, 0.28),
          },
          depth,
          side,
          fallbackDown,
          0.07,
        );
      } else if (/^Bn_[lr]_xiu[AB]_0\d\d_/i.test(n)) {
        // Off-shoulder ruffled arm sleeves: lively bounce & flutter with compact collision radius
        this.springSolver.addBone(
          obj,
          'sleeve',
          {
            hz: Math.max(2.6, 3.4 - Math.min(depth, 2) * 0.35),
            damping: 0.36,
            gravity: 0.62,
            maxAngleRad: 0.22 + depth * 0.09,
            windScale: 0.72,
            flutterScale: 1.05,
            hitRadius: 0.014,
            collide: true,
            inertiaScale: 0.95,
            worldDownBias: 0.12 + depth * 0.06,
          },
          depth,
          side,
          fallbackDown,
          0.08,
        );
      } else if (/^Bn_l_xiongpai_0\d\d_/i.test(n)) {
        // Chest pendant charm: heavier pendulum swing with compact collision radius
        this.springSolver.addBone(
          obj,
          'chest',
          {
            hz: 2.5,
            damping: 0.28,
            gravity: 1.15,
            maxAngleRad: 0.30,
            windScale: 0.55,
            flutterScale: 0.75,
            hitRadius: 0.012,
            collide: true,
            inertiaScale: 0.96,
            worldDownBias: 0.22,
          },
          depth,
          side,
          fallbackDown,
          0.06,
        );
      } else if (
        /^Bn_m_chest[ABCD]_0\d\d_/i.test(n) ||
        /^Bn_l_chestIn_0\d\d_/i.test(n)
      ) {
        // Chest swimsuit ruffles & lace trim: lively fabric flutter with compact collision radius
        this.springSolver.addBone(
          obj,
          'chest',
          {
            hz: Math.max(2.7, 3.7 - Math.min(depth, 3) * 0.28),
            damping: 0.36,
            gravity: 0.48,
            maxAngleRad: 0.18 + Math.min(depth, 3) * 0.06,
            windScale: 0.65,
            flutterScale: 1.0,
            hitRadius: 0.012,
            collide: true,
            inertiaScale: 0.92,
            worldDownBias: 0.10 + Math.min(depth, 3) * 0.04,
          },
          depth,
          side,
          fallbackDown,
          0.06,
        );
      } else if (/^Bn_[lr]_breast_0\d\d_/i.test(n)) {
        const rig = makeBoneRig(obj, this.root);
        if (rig) {
          this.breastRigs.push({
            rig,
            depth,
            side: side || (n.includes('_l_') ? 1 : -1),
            phase: hashPhase(n),
          });
        }
      } else if (/^Bn_[lrm]_qun[ABC]_0\d\d_/i.test(n)) {
        // Skirt frills: flowing anime skirt physics with compact collision radius
        this.springSolver.addBone(
          obj,
          'skirt',
          {
            hz: Math.max(1.85, 2.85 - Math.min(depth, 3) * 0.26),
            damping: 0.34,
            gravity: 1.15,
            maxAngleRad: 0.28 + Math.min(depth, 3) * 0.09,
            windScale: 0.95,
            flutterScale: 1.35,
            hitRadius: 0.018,
            collide: true,
            inertiaScale: 0.95,
            worldDownBias: clamp(0.16 + Math.min(depth, 3) * 0.07, 0.16, 0.38),
          },
          depth,
          side,
          fallbackDown,
          0.09,
        );
      } else if (
        /^Bn_m_bagToe_0\d\d_/i.test(n) ||
        /^Bn_l_bagTail_0\d\d_/i.test(n)
      ) {
        // Hip pouch tassel & cat-tail bag charm: lively pendulum swing with compact collision radius
        this.springSolver.addBone(
          obj,
          'waist',
          {
            hz: Math.max(1.9, 2.75 - Math.min(depth, 4) * 0.18),
            damping: 0.30,
            gravity: 1.35,
            maxAngleRad: 0.30 + Math.min(depth, 4) * 0.08,
            windScale: 0.90,
            flutterScale: 1.20,
            hitRadius: 0.012,
            collide: true,
            inertiaScale: 0.96,
            worldDownBias: clamp(0.24 + Math.min(depth, 4) * 0.06, 0.24, 0.48),
          },
          depth,
          side,
          fallbackDown,
          0.08,
        );
      }
    });

    // Attach anatomical sphere & capsule colliders separated into:
    // - HAIR_GROUPS: generous clearance so long hair drapes cleanly without clipping
    // - CLOTH_GROUPS: precision-fitted body/bust/thigh/calf/butt/arm/hand/tail colliders with zero rest-pose penetration!
    const HAIR_GROUPS = ['hairBack', 'hairFront'];
    const CLOTH_GROUPS = ['ribbon', 'tie', 'sleeve', 'chest', 'skirt', 'waist'];
    const CLOTH_LOWER_GROUPS = ['ribbon', 'skirt', 'waist'];
    const CLOTH_NON_SLEEVE_GROUPS = ['ribbon', 'tie', 'chest', 'skirt', 'waist'];
    const CLOTH_NON_TIE_UPPER_GROUPS = ['ribbon', 'sleeve', 'chest'];

    const headRaw = findBoneByPrefix(scene, 'Bip001-Head');
    const neckRaw = findBoneByPrefix(scene, 'Bip001-Neck');
    if (headRaw) {
      const hw = headRaw.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(headRaw, new THREE.Vector3(hw.x, hw.y + 0.19, hw.z + 0.01), 0.235);
      // Cheek & jaw clearance sphere so side bangs and cheek locks never slice into her face
      this.springSolver.addSphereCollider(headRaw, new THREE.Vector3(hw.x, hw.y + 0.05, hw.z + 0.04), 0.165, ['hairFront']);
    }
    if (neckRaw) {
      const nw = neckRaw.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(neckRaw, new THREE.Vector3(nw.x, nw.y - 0.02, nw.z - 0.01), 0.135, HAIR_GROUPS);
    }
    const chestRaw = findBoneByPrefix(scene, 'Bip001-Spine2');
    this.chestColliderBone = chestRaw;
    const spineMidRaw = findBoneByPrefix(scene, 'Bip001-Spine1');
    const pelvisRaw = findBoneByPrefix(scene, 'Bip001-Pelvis');
    if (chestRaw) {
      const cw = chestRaw.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(chestRaw, new THREE.Vector3(cw.x, cw.y + 0.08, cw.z + 0.02), 0.245, HAIR_GROUPS);
      this.springSolver.addSphereCollider(chestRaw, new THREE.Vector3(cw.x, cw.y + 0.24, cw.z - 0.02), 0.235, HAIR_GROUPS);
      // Upper-back, scapula & back-bow/ribbon mount collider so back hair drapes cleanly behind upper clothing
      this.springSolver.addSphereCollider(chestRaw, new THREE.Vector3(cw.x - 0.02, cw.y + 0.18, cw.z - 0.11), 0.225, ['hairBack']);
      this.springSolver.addSphereCollider(chestRaw, new THREE.Vector3(cw.x, cw.y + 0.06, cw.z + 0.03), 0.195, CLOTH_GROUPS);
    }
    // Dedicated left & right bust sphere colliders so hair, chest ruffles, collar tie & ribbons glide over her bust
    for (const br of this.breastRigs) {
      if (br.depth !== 0) continue;
      const bw = br.rig.bone.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(br.rig.bone, new THREE.Vector3(bw.x, bw.y, bw.z + 0.045), 0.16, HAIR_GROUPS);
      this.springSolver.addSphereCollider(br.rig.bone, new THREE.Vector3(bw.x, bw.y, bw.z + 0.038), 0.125, CLOTH_GROUPS);
    }
    if (spineMidRaw) {
      const sw = spineMidRaw.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(spineMidRaw, new THREE.Vector3(sw.x, sw.y, sw.z - 0.02), 0.235, HAIR_GROUPS);
      this.springSolver.addSphereCollider(spineMidRaw, new THREE.Vector3(sw.x, sw.y, sw.z), 0.165, CLOTH_GROUPS);
    }
    if (pelvisRaw) {
      const pw = pelvisRaw.getWorldPosition(TMP_V1);
      this.springSolver.addSphereCollider(pelvisRaw, new THREE.Vector3(pw.x, pw.y - 0.05, pw.z - 0.02), 0.25, HAIR_GROUPS);
      // Flared back-skirt (`qun`) & hip-frill clearance spheres so long hair never clips into skirt ruffles or lower back
      this.springSolver.addSphereCollider(pelvisRaw, new THREE.Vector3(pw.x, pw.y - 0.04, pw.z - 0.13), 0.245, ['hairBack']);
      this.springSolver.addSphereCollider(pelvisRaw, new THREE.Vector3(pw.x, pw.y - 0.18, pw.z - 0.09), 0.225, ['hairBack']);
      this.springSolver.addSphereCollider(pelvisRaw, new THREE.Vector3(pw.x, pw.y - 0.06, pw.z), 0.185, CLOTH_GROUPS);
    }
    // Continuous torso & neck capsules (hair-generous vs. compact cloth-fitted)
    this.springSolver.addCapsuleCollider(pelvisRaw, chestRaw, 0.23, HAIR_GROUPS);
    this.springSolver.addCapsuleCollider(pelvisRaw, chestRaw, 0.175, CLOTH_GROUPS);
    this.springSolver.addCapsuleCollider(chestRaw, neckRaw ?? headRaw, 0.185, HAIR_GROUPS);
    if (neckRaw) {
      this.springSolver.addCapsuleCollider(neckRaw, headRaw, 0.135, HAIR_GROUPS);
    }
    this.springSolver.addCapsuleCollider(chestRaw, headRaw, 0.10, CLOTH_NON_TIE_UPPER_GROUPS);
    this.springSolver.addCapsuleCollider(chestRaw, headRaw, 0.062, ['tie']);

    // Butt, thigh & calf colliders so skirt frills, hip pouch/tassel, long back ribbons & back hair never clip into legs/hips!
    for (const side of ['L', 'R'] as const) {
      const sLo = side.toLowerCase();
      const butt = findBoneByPrefix(scene, `Bn_${sLo}_butt_001`);
      const thigh = findBoneByPrefix(scene, `Bip001-${side}-Thigh`);
      const calf = findBoneByPrefix(scene, `Bip001-${side}-Calf`);
      const foot = findBoneByPrefix(scene, `Bip001-${side}-Foot`);
      if (butt) {
        const btw = butt.getWorldPosition(TMP_V1);
        this.springSolver.addSphereCollider(butt, new THREE.Vector3(btw.x, btw.y - 0.02, btw.z - 0.02), 0.125, CLOTH_LOWER_GROUPS);
        this.springSolver.addSphereCollider(butt, new THREE.Vector3(btw.x, btw.y - 0.03, btw.z - 0.06), 0.195, HAIR_GROUPS);
      }
      this.springSolver.addCapsuleCollider(thigh, calf, 0.125, CLOTH_LOWER_GROUPS);
      this.springSolver.addCapsuleCollider(thigh, calf, 0.175, HAIR_GROUPS);
      this.springSolver.addCapsuleCollider(calf, foot, 0.090, CLOTH_LOWER_GROUPS);
    }

    // Clavicle/shoulder-strap & full arm/hand capsules (generous radii for hair; compact radii for sleeves & body cloth)
    for (const side of ['L', 'R'] as const) {
      const clav = findBoneByPrefix(scene, `Bip001-${side}-Clavicle`);
      const upper = findBoneByPrefix(scene, `Bip001-${side}-UpperArm`);
      const fore = findBoneByPrefix(scene, `Bip001-${side}-Forearm`);
      const hand = findBoneByPrefix(scene, `Bip001-${side}-Hand`);
      const finger = findBoneByPrefix(scene, `Bip001-${side}-Finger2`);
      if (clav && upper) {
        this.springSolver.addCapsuleCollider(clav, upper, 0.125, HAIR_GROUPS);
      }
      if (upper) {
        const aw = upper.getWorldPosition(TMP_V1);
        this.springSolver.addSphereCollider(upper, new THREE.Vector3(aw.x, aw.y - 0.02, aw.z), 0.165, HAIR_GROUPS);
        this.springSolver.addSphereCollider(upper, new THREE.Vector3(aw.x, aw.y - 0.02, aw.z), 0.075, ['sleeve']);
        this.springSolver.addSphereCollider(upper, new THREE.Vector3(aw.x, aw.y - 0.02, aw.z), 0.105, CLOTH_NON_SLEEVE_GROUPS);
      }
      this.springSolver.addCapsuleCollider(upper, fore, 0.155, HAIR_GROUPS);
      this.springSolver.addCapsuleCollider(upper, fore, 0.072, ['sleeve']);
      this.springSolver.addCapsuleCollider(upper, fore, 0.105, CLOTH_NON_SLEEVE_GROUPS);
      this.springSolver.addCapsuleCollider(fore, hand, 0.140, HAIR_GROUPS);
      this.springSolver.addCapsuleCollider(fore, hand, 0.095, CLOTH_GROUPS);
      this.springSolver.addCapsuleCollider(hand, finger, 0.140, HAIR_GROUPS);
      this.springSolver.addCapsuleCollider(hand, finger, 0.092, CLOTH_GROUPS);
      if (hand) {
        const hPos = hand.getWorldPosition(TMP_V1);
        this.springSolver.addSphereCollider(hand, hPos, 0.135, HAIR_GROUPS);
        this.springSolver.addSphereCollider(hand, hPos, 0.092, CLOTH_GROUPS);
      }
    }

    // 9-bone cat tail capsules so long hair, back ribbons, skirt frills & hip bag tassel part cleanly around her tail
    for (let i = 0; i + 2 < this.tailRigs.length; i += 2) {
      this.springSolver.addCapsuleCollider(
        this.tailRigs[i].bone,
        this.tailRigs[i + 2].bone,
        0.088,
        HAIR_GROUPS,
      );
      this.springSolver.addCapsuleCollider(
        this.tailRigs[i].bone,
        this.tailRigs[i + 2].bone,
        0.092,
        CLOTH_LOWER_GROUPS,
      );
    }

    // Cross-layer strand-to-strand collision so straight hair glides cleanly over sleeves, ribbons, chest, tie & skirt:
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'sleeve', weightA: 0.75, weightB: 0.25, radiusScale: 0.95, extraGap: 0.012 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairFront', groupB: 'sleeve', weightA: 0.85, weightB: 0.15, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'ribbon', weightA: 0.35, weightB: 0.65, radiusScale: 1.0, extraGap: 0.038 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairFront', groupB: 'ribbon', weightA: 0.45, weightB: 0.55, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairFront', groupB: 'chest', weightA: 1.0, weightB: 0.0, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'chest', weightA: 1.0, weightB: 0.0, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairFront', groupB: 'tie', weightA: 1.0, weightB: 0.0, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'tie', weightA: 1.0, weightB: 0.0, radiusScale: 0.95, extraGap: 0.010 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'skirt', weightA: 1.0, weightB: 0.0, radiusScale: 0.98, extraGap: 0.015 });
    this.springSolver.addStrandCollisionRule({ groupA: 'hairBack', groupB: 'waist', weightA: 1.0, weightB: 0.0, radiusScale: 0.88, extraGap: 0.010 });

    // Layer 1 (Flowing ribbons & hanging charms) glide cleanly over Layer 0 (Skirt, sleeves, chest) — compact one-way!
    this.springSolver.addStrandCollisionRule({ groupA: 'ribbon', groupB: 'skirt', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'ribbon', groupB: 'sleeve', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'ribbon', groupB: 'chest', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'ribbon', groupB: 'waist', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'waist', groupB: 'skirt', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'tie', groupB: 'chest', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });
    this.springSolver.addStrandCollisionRule({ groupA: 'sleeve', groupB: 'chest', weightA: 1.0, weightB: 0.0, radiusScale: 0.68 });

    // Front hair locks stay cleanly in front of back hair locks (one-way, zero back-hair self-buzz)
    this.springSolver.addStrandCollisionRule({ groupA: 'hairFront', groupB: 'hairBack', weightA: 1.0, weightB: 0.0, radiusScale: 0.85 });

    // Live desk/keyboard/mouse box collider (updated every frame from s.desk bounds)
    this.deskBoxCollider = this.springSolver.addBoxCollider({
      minX: -2.0,
      maxX: 2.0,
      minY: -1.5,
      maxY: 0.08,
      minZ: 0.42,
      maxZ: 1.95,
    });
  }

  /**
   * Reconstructs Mint's straight, symmetric NTE back-hair silhouette from the SkinnedMesh `boneInverses`
   * bind matrices (eliminating frame-0's mid-dance lateral flare and forward-curled tip hooks) and drapes
   * each lock straight vertically behind her upper back, flowing ribbons (`piaodai`), and skirt (`qun`).
   */
  private sculptStraightNteHairRestPose(scene: THREE.Group): void {
    const trueBindWorld = new Map<THREE.Object3D, THREE.Matrix4>();
    scene.traverse((obj) => {
      const sm = obj as THREE.SkinnedMesh;
      if (!sm.isSkinnedMesh || !sm.skeleton) return;
      const bones = sm.skeleton.bones;
      const invs = sm.skeleton.boneInverses;
      for (let i = 0; i < bones.length; i++) {
        const b = bones[i];
        const inv = invs[i];
        if (!b || !inv || trueBindWorld.has(b)) continue;
        const e = inv.elements;
        const isIdentity =
          Math.abs(e[12]) < 1e-7 &&
          Math.abs(e[13]) < 1e-7 &&
          Math.abs(e[14]) < 1e-7 &&
          Math.abs(e[0] - 1) < 1e-6 &&
          Math.abs(e[5] - 1) < 1e-6 &&
          Math.abs(e[10] - 1) < 1e-6;
        if (!isIdentity) {
          trueBindWorld.set(b, inv.clone().invert());
        }
      }
    });
    if (trueBindWorld.size === 0) return;

    const tmpM = new THREE.Matrix4();
    const tmpP = new THREE.Vector3();
    const tmpQ = new THREE.Quaternion();
    const tmpS = new THREE.Vector3();

    // 1. Restore all back-hair bones to their true symmetric NTE bind local rotations
    scene.traverse((b) => {
      if (!/^Bn_[lr]_hairB[A-Z]_/i.test(b.name) || /_end(?:_|$)/i.test(b.name)) return;
      const mB = trueBindWorld.get(b);
      const mP = b.parent ? trueBindWorld.get(b.parent) : undefined;
      if (mB && mP) {
        tmpM.copy(mP).invert().multiply(mB);
        tmpM.decompose(tmpP, tmpQ, tmpS);
        b.quaternion.copy(tmpQ);
      }
    });
    this.root.updateMatrixWorld(true);

    // 2. Level the left & right back-hair crown anchors to upright NTE world bind orientation
    //    so frame-0's slight contrapposto head roll doesn't skew her back hair sideways
    for (const rootPrefix of ['Bn_l_hairBH_001', 'Bn_r_hairBB_001']) {
      const rb = findBoneByPrefix(scene, rootPrefix);
      const mB = rb ? trueBindWorld.get(rb) : undefined;
      if (rb && mB && rb.parent) {
        mB.decompose(tmpP, tmpQ, tmpS);
        const parentWQ = rb.parent.getWorldQuaternion(TMP_Q1);
        rb.quaternion.copy(parentWQ.invert().multiply(tmpQ));
      }
    }
    this.root.updateMatrixWorld(true);

    // 3. Relax the A-pose bind flare into Mint's sleek, straight vertical NTE hang behind her back/ribbons/skirt
    const backLinearChains = [
      ['Bn_l_hairBC_002', 'Bn_l_hairBC_003', 'Bn_l_hairBC_004', 'Bn_l_hairBC_005', 'Bn_l_hairBC_006', 'Bn_l_hairBC_006_end'],
      ['Bn_l_hairBG_002', 'Bn_l_hairBG_003', 'Bn_l_hairBG_004', 'Bn_l_hairBG_005', 'Bn_l_hairBG_005_end'],
      ['Bn_l_hairBA_002', 'Bn_l_hairBA_003', 'Bn_l_hairBA_004', 'Bn_l_hairBA_005', 'Bn_l_hairBA_006', 'Bn_l_hairBA_006_end'],
      ['Bn_l_hairBB_002', 'Bn_l_hairBB_003', 'Bn_l_hairBB_004', 'Bn_l_hairBB_005', 'Bn_l_hairBB_005_end'],
      ['Bn_r_hairBG_002', 'Bn_r_hairBG_003', 'Bn_r_hairBG_004', 'Bn_r_hairBG_005', 'Bn_r_hairBG_006', 'Bn_r_hairBG_006_end'],
      ['Bn_r_hairBD_002', 'Bn_r_hairBD_003', 'Bn_r_hairBD_004', 'Bn_r_hairBD_005', 'Bn_r_hairBD_005_end'],
      ['Bn_r_hairBA_002', 'Bn_r_hairBA_003', 'Bn_r_hairBA_004', 'Bn_r_hairBA_005', 'Bn_r_hairBA_006', 'Bn_r_hairBA_006_end'],
    ];

    for (const chainNames of backLinearChains) {
      const bones = chainNames
        .map((p) => findBoneByPrefix(scene, p))
        .filter((b): b is THREE.Object3D => b !== null);
      for (let i = 0; i < bones.length - 1; i++) {
        this.root.updateMatrixWorld(true);
        const p0 = bones[i].getWorldPosition(TMP_V1);
        const p1 = bones[i + 1].getWorldPosition(TMP_V2);
        const cur = TMP_V3.subVectors(p1, p0);
        if (cur.lengthSq() < 1e-8) continue;
        cur.normalize();
        const u = i / Math.max(1, bones.length - 2);
        const xScale = mix(0.36, 0.14, u);
        const zScale = mix(0.44, 0.05, u);
        const target = TMP_V4.set(
          cur.x * xScale,
          -Math.max(0.86, Math.abs(cur.y)),
          Math.min(cur.z * zScale, -0.018 * (1 - u)),
        ).normalize();
        swingBoneWorld(bones[i], cur, target);
      }
    }
    this.root.updateMatrixWorld(true);
  }

  private makeBindSnapshot(bone: THREE.Object3D | null): BindBoneSnapshot | null {
    if (!bone) return null;
    const snap = this.bindSnapshots.get(bone);
    return {
      bone,
      bindQuat: snap ? snap.quat.clone() : bone.quaternion.clone(),
      bindPos: snap ? snap.pos.clone() : bone.position.clone(),
    };
  }

  private setupCorrectiveRigs(scene: THREE.Group): void {
    const buildArm = (side: 'L' | 'R'): ArmCorrectiveRig | null => {
      const sLo = side.toLowerCase();
      const upper = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-UpperArm`));
      const fore = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-Forearm`));
      const hand = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-Hand`));
      if (!upper || !fore || !hand) return null;
      return {
        side: side === 'L' ? 1 : -1,
        upper,
        fore,
        hand,
        upperTwist: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-UpperArm-Twist`)),
        upperTwist1: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-UpperArm-Twist1`)),
        foreTwist: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-ForeArm-Twist`)),
        foreTwist1: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-ForeArm-Twist1`)),
        elbowAvg: this.makeBindSnapshot(findBoneByPrefix(scene, `Bn_${sLo}_elbowAvg_001`)),
        elbowPush: this.makeBindSnapshot(findBoneByPrefix(scene, `Bn_${sLo}_elbowPush_001`)),
      };
    };

    const buildLeg = (side: 'L' | 'R'): LegCorrectiveRig | null => {
      const sLo = side.toLowerCase();
      const thigh = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-Thigh`));
      const calf = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-Calf`));
      const foot = this.makeBindSnapshot(findBoneByPrefix(scene, `Bip001-${side}-Foot`));
      if (!thigh || !calf || !foot) return null;
      return {
        side: side === 'L' ? 1 : -1,
        thigh,
        calf,
        foot,
        thighTwist: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-Thigh-Twist`)),
        thighTwist1: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-Thigh-Twist1`)),
        calfTwist: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-Calf-Twist`)),
        calfTwist1: this.makeBindSnapshot(findBoneByPrefix(scene, `Bone-${side}-Calf-Twist1`)),
        kneeAvg: this.makeBindSnapshot(findBoneByPrefix(scene, `Bn_${sLo}_kneeAvg_001`)),
        kneePush: this.makeBindSnapshot(findBoneByPrefix(scene, `Bn_${sLo}_kneePush_001`)),
      };
    };

    this.armCorrectiveL = buildArm('L');
    this.armCorrectiveR = buildArm('R');
    this.legCorrectiveL = buildLeg('L');
    this.legCorrectiveR = buildLeg('R');
  }

  /**
   * Advances Mint's embedded 24.083s NTE dance/showcase animation (`char_mint_stand_show_1`),
   * desk-anchors `Bip001_098` behind the keyboard, snapshots all non-face bones into `nteBones`,
   * and restores them to `restQuat/restPos` so `HumanoidModel3D` always runs cleanly without drift.
   */
  private sampleNteShowcase(dt: number, standBlend: number): void {
    if (!this.nteMixer || this.nteBones.length === 0) return;
    if (standBlend > 0.002) {
      const stepDt = dt * mix(0.25, 1.0, standBlend);
      this.nteMixer.update(stepDt);
      if (this.danceStartedThisIdle) {
        this.danceElapsed += stepDt;
      }
      const invScale = 1 / Math.max(1e-4, this.sceneScaleFactor);
      const maxXRaw = 0.16 * invScale;
      const minZRaw = -0.09 * invScale;
      const maxZRaw = 0.02 * invScale;

      for (let i = 0; i < this.nteBones.length; i++) {
        const entry = this.nteBones[i];
        if (entry.isTail) continue;
        entry.nteQuat.copy(entry.bone.quaternion);
        if (entry.hasPosTrack) {
          entry.ntePos.copy(entry.bone.position);
          if (entry.isRootBip) {
            const dx = entry.ntePos.x - entry.restPos.x;
            const dz = entry.ntePos.z - entry.restPos.z;
            entry.ntePos.x = entry.restPos.x + clamp(dx * 0.50, -maxXRaw, maxXRaw);
            entry.ntePos.z = entry.restPos.z + clamp(dz * 0.25, minZRaw, maxZRaw);
          }
        }
      }
    }
    // Restore all clip bones cleanly to frame-0 rest pose before HumanoidModel3D runs
    for (let i = 0; i < this.nteBones.length; i++) {
      const entry = this.nteBones[i];
      entry.bone.quaternion.copy(entry.restQuat);
      if (entry.hasPosTrack) {
        entry.bone.position.copy(entry.restPos);
      }
    }
  }

  /**
   * Computes exact NTE-verified twist & corrective bone transforms directly from the live
   * UpperArm/Forearm/Hand and Thigh/Calf/Foot orientations (relative to their true GLB bind poses).
   * At `weight = 0` (full NTE dance loop), NTE's exact baked twist/corrective keyframes apply;
   * at `weight > 0` (interactive poses & transitions), exact anatomical twist/correctives apply!
   */
  private solveCorrectiveAndTwistBones(weight = 1): void {
    const w = clamp(weight, 0, 1);
    if (w <= 0.002) return;

    const applyRot = (snap: BindBoneSnapshot | null, axis: THREE.Vector3, angle: number): void => {
      if (!snap) return;
      TMP_Q2.setFromAxisAngle(axis, angle);
      TMP_Q3.copy(snap.bindQuat).multiply(TMP_Q2);
      if (w >= 0.996) snap.bone.quaternion.copy(TMP_Q3);
      else snap.bone.quaternion.slerp(TMP_Q3, w);
    };

    const applyPos = (snap: BindBoneSnapshot | null, dx: number, dy: number, dz: number): void => {
      if (!snap) return;
      TMP_V1.set(snap.bindPos.x + dx, snap.bindPos.y + dy, snap.bindPos.z + dz);
      if (w >= 0.996) snap.bone.position.copy(TMP_V1);
      else snap.bone.position.lerp(TMP_V1, w);
    };

    // Arms: UpperArm-Twist (-1.0x) & Twist1 (+0.5x), ForeArm-Twist (+0.5x) & Twist1 (+0.5x), elbowAvg & elbowPush (0.5x bend)
    for (const rig of [this.armCorrectiveL, this.armCorrectiveR]) {
      if (!rig) continue;

      TMP_Q1.copy(rig.upper.bindQuat).invert().multiply(rig.upper.bone.quaternion);
      const uTwist = extractTwistAngle(TMP_Q1, AX_Y);
      applyRot(rig.upperTwist, AX_Y, -uTwist);
      applyRot(rig.upperTwist1, AX_Y, 0.5 * uTwist);

      TMP_Q1.copy(rig.hand.bindQuat).invert().multiply(rig.hand.bone.quaternion);
      const hTwist = extractTwistAngle(TMP_Q1, AX_Y);
      applyRot(rig.foreTwist, AX_Y, 0.5 * hTwist);
      applyRot(rig.foreTwist1, AX_Y, 0.5 * hTwist);

      TMP_Q1.copy(rig.fore.bindQuat).invert().multiply(rig.fore.bone.quaternion);
      const eBend = clamp(-extractTwistAngle(TMP_Q1, AX_Z), 0, 2.35);
      applyRot(rig.elbowAvg, AX_X, 0.5 * eBend);
      applyRot(rig.elbowPush, AX_Z, 0.5 * eBend);
      const sinB = Math.sin(Math.min(eBend, Math.PI * 0.5));
      const oneMinusCosB = 1 - Math.cos(Math.min(eBend, 2.2));
      applyPos(rig.elbowPush, -0.011 * sinB, -0.016 * oneMinusCosB, 0);
      applyPos(rig.elbowAvg, 0.022 * sinB, 0.032 * oneMinusCosB, 0);
    }

    // Legs: Thigh-Twist (-1.0x) & Twist1 (+0.5x), Calf-Twist (+0.5x) & Twist1 (+0.5x), kneeAvg/Push (-0.5x bend)
    for (const rig of [this.legCorrectiveL, this.legCorrectiveR]) {
      if (!rig) continue;

      TMP_Q1.copy(rig.thigh.bindQuat).invert().multiply(rig.thigh.bone.quaternion);
      const tTwist = extractTwistAngle(TMP_Q1, AX_Y);
      applyRot(rig.thighTwist, AX_Y, -tTwist);
      applyRot(rig.thighTwist1, AX_Y, 0.5 * tTwist);

      TMP_Q1.copy(rig.foot.bindQuat).invert().multiply(rig.foot.bone.quaternion);
      const fTwist = extractTwistAngle(TMP_Q1, AX_Y);
      applyRot(rig.calfTwist, AX_Y, 0.5 * fTwist);
      applyRot(rig.calfTwist1, AX_Y, 0.5 * fTwist);

      TMP_Q1.copy(rig.calf.bindQuat).invert().multiply(rig.calf.bone.quaternion);
      const kBend = clamp(extractTwistAngle(TMP_Q1, AX_Z), -0.6, 2.2);
      applyRot(rig.kneeAvg, AX_X, -0.5 * kBend);
      applyRot(rig.kneePush, AX_Z, -0.5 * kBend);
      const kPos = Math.max(0, kBend);
      applyPos(rig.kneePush, 0.013 * kPos, 0.013 * kPos, 0);
      applyPos(rig.kneeAvg, -0.028 * kPos, -0.028 * kPos, 0);
    }
  }

  /**
   * Gentle desk-clearance lift during `char_mint_stand_show_1` if a hand briefly sweeps low
   * near the keyboard zone (~0.25s around t=4.3s), keeping fingers cleanly above the keycaps.
   */
  private applyDeskHandClearance(s: CustomModelUpdateState): boolean {
    const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
    const keyCenterZ = (s.restLeft.z + s.restRight.z) * 0.5;
    const keyMinZ = keyCenterZ - 0.54;
    const minHandY = keyTopY + 0.09;
    let adjusted = false;

    for (const arm of [this.armL, this.armR]) {
      if (!arm) continue;
      updateAncestorChainWorld(arm.hand, this.root);
      const hW = arm.hand.getWorldPosition(TMP_V1);
      if (hW.z > keyMinZ && hW.y < minHandY) {
        const sW = arm.upper.getWorldPosition(TMP_V2);
        const curDir = TMP_V3.copy(hW).sub(sW);
        const len = curDir.length();
        if (len > 0.05) {
          // Smooth Z-entry ramp so dancing hands never snap/teleport when crossing the keyboard back edge
          const zRamp = clamp((hW.z - keyMinZ) / 0.14, 0, 1);
          const lift = clamp(minHandY - hW.y, 0, 0.28) * zRamp;
          if (lift > 1e-4) {
            const targetDir = TMP_V4.set(curDir.x, curDir.y + lift, curDir.z - lift * 0.35).normalize();
            curDir.multiplyScalar(1 / len);
            swingBoneWorld(arm.upper, curDir, targetDir, arm.fore);
            adjusted = true;
          }
        }
      }
    }
    return adjusted;
  }

  /**
   * Anatomically constrained per-finger collision solver against the 3D mouse dome.
   * Each finger ONLY extends along its true biological hinge (`curlAxis`, plus gentle abduction for the thumb),
   * using a 7-step binary search to stop each finger flush on the mouse surface without ever twisting,
   * side-bending, or hyperextending any joint.
   */
  private resolveRightHandMouseCollision(
    resolveMouseCollision: (worldPoint: THREE.Vector3, radius: number, out: THREE.Vector3) => boolean,
    openBlend: number,
    fingerBaseCurls: Float32Array,
    fingerBaseSplays: Float32Array,
    mouseClickL: number,
    mouseClickR: number,
  ): void {
    if (!this.armR) return;
    updateAncestorChainWorld(this.armR.hand, this.root);

    // Anatomical extension limits (radians around curlAxis): fingers can straighten gently, never hyperextend backward
    const minCurlBySeg = [-0.22, -0.06, -0.04];
    const thumbMinCurlBySeg = [-0.14, -0.04, -0.02];

    for (let fIdx = 0; fIdx < this.fingerChainsR.length; fIdx++) {
      const chain = this.fingerChainsR[fIdx];
      if (chain.length === 0) continue;

      const endBone = chain[chain.length - 1].tipBone;
      const isThumb = fIdx === 0;
      const clickAmt = fIdx === 1 ? mouseClickL : fIdx === 2 ? mouseClickR : 0;
      const tipRadius = (isThumb ? 0.012 : 0.0105) - clickAmt * 0.003;
      const minCurls = isThumb ? thumbMinCurlBySeg : minCurlBySeg;

      const applyLift = (lift: number): void => {
        for (let s = 0; s < chain.length; s++) {
          const f = chain[s];
          const slot = fIdx * 3 + s;
          const baseCurl = fingerBaseCurls[slot];
          const baseSplay = fingerBaseSplays[slot];
          const targetMin = Math.min(baseCurl, minCurls[s] ?? -0.05);
          const curl = mix(baseCurl, targetMin, lift);
          // Thumb glides smoothly outward (+X) along its natural abduction axis when touching the mouse side wall
          const splay = isThumb && s === 0 ? baseSplay + 0.26 * lift : baseSplay;

          if (f.openRest && openBlend > 0.001) {
            f.bone.quaternion.copy(f.rest).slerp(f.openRest, openBlend);
          } else {
            f.bone.quaternion.copy(f.rest);
          }
          TMP_Q1.setFromAxisAngle(f.curlAxis, curl);
          f.bone.quaternion.multiply(TMP_Q1);
          if (splay !== 0) {
            TMP_Q1.setFromAxisAngle(f.backAxis, splay);
            f.bone.quaternion.multiply(TMP_Q1);
          }
          updateBoneMatrixWorldSelf(f.bone);
        }
        updateBoneMatrixWorldSelf(endBone);
      };

      const isPenetrating = (): boolean => {
        for (let s = 0; s < chain.length; s++) {
          const segRadius = s === 0 ? 0.012 : s === 1 ? 0.011 : tipRadius;
          const p = chain[s].tipBone.getWorldPosition(TMP_V1);
          if (resolveMouseCollision(p, segRadius, TMP_V2)) {
            return true;
          }
        }
        return false;
      };

      // Refresh current pose matrices and fast-exit if already clear
      for (let s = 0; s < chain.length; s++) {
        updateBoneMatrixWorldSelf(chain[s].bone);
      }
      updateBoneMatrixWorldSelf(endBone);
      if (!isPenetrating()) continue;

      let lo = 0;
      let hi = 1;
      for (let iter = 0; iter < 7; iter++) {
        const mid = (lo + hi) * 0.5;
        applyLift(mid);
        if (isPenetrating()) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      applyLift(hi);
    }
  }

  protected override wristGoalFor(
    device: CustomModelDevice,
    contact: THREE.Vector3,
    side: 1 | -1,
    out: THREE.Vector3,
    fingerOut: THREE.Vector3,
  ): void {
    const inward = -side;
    if (device === 'gamepad') {
      // Graceful arched controller grip: wrists sit slightly behind/above the sticks,
      // angled softly inward so thumbs land on sticks & curled fingers wrap the handles
      out.set(contact.x - inward * 0.055, contact.y + 0.105, contact.z - 0.13);
      fingerOut.set(inward * 0.52, -0.26, 0.81).normalize();
    } else if (side === -1 && device === 'mouse') {
      if (this.hasMousePalmAnchor && this.palmAnchorR) {
        // Place Mint's right `palmAnchorR` directly onto `MousePalmAnchor` using the exact measured wrist->palm offset
        fingerOut.copy(this.tmpMouseAnchorFwd).addScaledVector(this.tmpMouseAnchorUp, 0.04).normalize();
        const worldRight = TMP_V5.crossVectors(this.tmpMouseAnchorUp, fingerOut).normalize();
        out
          .copy(contact)
          .addScaledVector(worldRight, -this.palmOffsetRightR)
          .addScaledVector(this.tmpMouseAnchorUp, -this.palmOffsetBackR)
          .addScaledVector(fingerOut, -this.palmOffsetFingerR);
      } else {
        out.set(contact.x + 0.016, contact.y + 0.072, contact.z - 0.158);
        fingerOut.set(-0.08, 0.04, 0.996).normalize();
      }
    } else if (side === -1 && (device === 'tablet' || device === 'trackpad')) {
      // Tablet / trackpad pointer grip (preserved unchanged)
      out.set(contact.x + 0.036, contact.y + 0.044, contact.z - 0.078);
      fingerOut.set(0.02, -0.08, 0.996).normalize();
    } else {
      // Keyboard hand: elevate wrist (+0.085 Y) and pull back (-0.21 Z) with a level wrist (+0.05 Y)
      // so curled fingertips descend right onto the keycap top across both front (Backspace) and back (Spacebar) rows!
      out.set(contact.x, contact.y + 0.085, contact.z - 0.21);
      fingerOut.set(0, 0.05, 0.998).normalize();
    }
  }

  private hasSlotActive(slot: KeySlot, elapsed: number, windowSec: number): boolean {
    return (slot.down || elapsed - slot.lastActive < windowSec) && slot.keyId !== null;
  }

  private isPointerActive(s: CustomModelUpdateState): boolean {
    const padActive =
      s.device === 'trackpad' && (s.desk.padActive || s.desk.leftMouseDown || s.desk.rightMouseDown);
    return s.device === 'mouse' || s.device === 'tablet' || padActive;
  }

  public override onKeyDown(
    keyId: string,
    keyWorld: THREE.Vector3,
    ctx: KeyRoutingContext,
  ): KeyRouteResult {
    this.lastAnyKeyAt = ctx.elapsed;
    const fW = ctx.keyTopWorld('f', this.tmpRestF);
    const jW = ctx.keyTopWorld('j', this.tmpRestJ);
    const aW = ctx.keyTopWorld('a', TMP_V1);
    const centerX = (fW.x + jW.x) * 0.5;
    // Keep W/A/S/D/Q/E/Z/X on her left hand in default/smart modes; only route outer column past 'a' to tail
    const tailMinX = Math.max(fW.x, jW.x, aW.x) + 0.075;

    // Follow KuroCat's Tail Key setting (off / default / smart / custom) without stealing WASD from her left hand
    const mode = ctx.tailKeyMode ?? 'edge';
    const routeToTail =
      mode === 'custom'
        ? Boolean(ctx.isCustomTailKey)
        : mode !== 'off' &&
          (keyWorld.x >= tailMinX || (mode === 'smart' && (keyId === 'space' || keyId === 'enter')));
    if (routeToTail) {
      this.tailSlot.keyId = keyId;
      this.tailSlot.down = true;
      this.tailSlot.lastActive = ctx.elapsed;
      this.sTailWag.v += 2.2;
      this.sTailLift.v += 1.4;
      return { handled: true, popupSide: keyWorld.x < centerX ? -1 : 1 };
    }

    if (keyId === 'space') {
      // When her right hand (armSlot.L / screen-left) is on the mouse, prefer her left hand (armSlot.R)
      if (ctx.pointerBusy) {
        this.armSlot.R.keyId = keyId;
        this.armSlot.R.down = true;
        this.armSlot.R.lastActive = ctx.elapsed;
        return { handled: true, popupSide: 1 };
      }
      const sideKey: 'L' | 'R' = this.armSlot.L.down && !this.armSlot.R.down ? 'R' : 'L';
      this.armSlot[sideKey].keyId = keyId;
      this.armSlot[sideKey].down = true;
      this.armSlot[sideKey].lastActive = ctx.elapsed;
      return { handled: true, popupSide: sideKey === 'L' ? -1 : 1 };
    }

    // Split remaining keys cleanly at centerX so her left hand never teleports across to the far-left side
    const sideKey: 'L' | 'R' = keyWorld.x < centerX ? 'L' : 'R';
    this.armSlot[sideKey].keyId = keyId;
    this.armSlot[sideKey].down = true;
    this.armSlot[sideKey].lastActive = ctx.elapsed;
    return { handled: true, popupSide: keyWorld.x < centerX ? -1 : 1 };
  }

  public override onKeyUp(keyId: string): void {
    if (this.tailSlot.keyId === keyId) this.tailSlot.down = false;
    if (this.armSlot.L.keyId === keyId) this.armSlot.L.down = false;
    if (this.armSlot.R.keyId === keyId) this.armSlot.R.down = false;
  }

  private isAngryHuffPose(s: CustomModelUpdateState): boolean {
    const cross = s.cross ?? 0;
    if (cross < 0.12) return false;
    const age = s.elapsed - this.angryAt;
    if (age < 0 || age >= 4.6) return false;
    const mousePressed = s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed;
    const activeKey = this.armSlot.L.down || this.armSlot.R.down || this.tailSlot.down;
    return !mousePressed && !activeKey;
  }

  protected override computeActivityState(
    s: CustomModelUpdateState,
    peek: number,
    scruff: number,
    privacy: number,
  ) {
    // When angry (either rudely jolted awake OR annoyed by rapid keyboard smashing), don't let
    // `typingBurst` (1.35s) + `recentlyTyping` (1.15s) or mouse linger (2.2s) hide her crossed-arms huff!
    const angryHuffPose = this.isAngryHuffPose(s);
    if (angryHuffPose) {
      this.lastTypingAt = -100;
    }
    const pointerActive = !angryHuffPose && this.isPointerActive(s);
    const armLActive = (!angryHuffPose && this.hasSlotActive(this.armSlot.L, s.elapsed, 0.42)) || pointerActive;
    const armRActive = !angryHuffPose && this.hasSlotActive(this.armSlot.R, s.elapsed, 0.42);
    const tailSlotActive = !angryHuffPose && this.hasSlotActive(this.tailSlot, s.elapsed, 0.42);
    const typingBurst = !angryHuffPose && s.elapsed - this.lastAnyKeyAt < 1.35;

    const typingArms = armLActive || armRActive || typingBurst || s.device === 'gamepad';
    const isTyping = peek <= 0.08 && scruff < 0.1 && (typingArms || tailSlotActive);
    const hasActiveInput =
      typingArms ||
      tailSlotActive ||
      privacy > 0.01 ||
      s.peek > 0.01 ||
      scruff > 0.01;

    return {
      isTyping,
      hasActiveInput,
      typingSpringTarget: typingArms ? 1 : 0,
      pressL:
        (pointerActive && (s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed)) ||
        (!pointerActive && this.hasSlotActive(this.armSlot.L, s.elapsed, 0.42) && this.armSlot.L.down),
      pressR: this.hasSlotActive(this.armSlot.R, s.elapsed, 0.42) && this.armSlot.R.down,
    };
  }

  protected override resolveArmTargets(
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

    if (peeking) return;

    if (s.device === 'gamepad') {
      const gp = s.desk.gamepadLimbTargets(this.gpL, this.gpR, this.gpTail);
      out.screenLeftTarget = this.gpL;
      out.screenRightTarget = this.gpR;
      out.screenLeftPress = gp.leftPressed;
      out.screenRightPress = gp.rightPressed;
      return;
    }

    const angryHuffPose = this.isAngryHuffPose(s);
    const typingBurst = !angryHuffPose && s.elapsed - this.lastAnyKeyAt < 1.35;
    const mousePressed = s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed;
    const typingLeftNow = !angryHuffPose && this.hasSlotActive(this.armSlot.L, s.elapsed, 0.50);
    const usePointerOnLeft = !angryHuffPose && this.isPointerActive(s) && (mousePressed || !typingLeftNow);

    if (usePointerOnLeft) {
      out.armDevice = s.device;
      if (s.device === 'mouse' && s.desk.mousePalmAnchorWorld) {
        const anchorPos = s.desk.mousePalmAnchorWorld(
          this.tmpMouseTarget,
          this.tmpMouseAnchorFwd,
          this.tmpMouseAnchorUp,
        );
        this.hasMousePalmAnchor = true;
        out.screenLeftTarget = anchorPos;
      } else {
        this.hasMousePalmAnchor = false;
        const mPos = s.desk.mouseTopWorld(this.tmpMouseTarget);
        out.screenLeftTarget = mPos;
      }
      // For the mouse, keep the palm anchored on the dome and drive click flex directly on the index/middle fingers
      // instead of plunging the whole wrist into the dome on click!
      out.screenLeftPress = s.device === 'mouse' ? false : mousePressed;
    } else if (typingLeftNow && this.armSlot.L.keyId) {
      this.hasMousePalmAnchor = false;
      out.screenLeftTarget = s.desk.keyTopWorld(this.armSlot.L.keyId, this.tmpTargetL);
      out.screenLeftPress = this.armSlot.L.down;
    } else if (typingBurst) {
      this.hasMousePalmAnchor = false;
      out.screenLeftTarget = s.restLeft;
    } else {
      this.hasMousePalmAnchor = false;
    }

    if (!angryHuffPose && this.hasSlotActive(this.armSlot.R, s.elapsed, 0.50) && this.armSlot.R.keyId) {
      out.screenRightTarget = s.desk.keyTopWorld(this.armSlot.R.keyId, this.tmpTargetR);
      out.screenRightPress = this.armSlot.R.down;
    } else if (usePointerOnLeft) {
      // Derive idle left-hand rest target dynamically from the live world-space WASD keycap cluster
      const wP = s.desk.keyTopWorld('w', TMP_V1);
      const aP = s.desk.keyTopWorld('a', TMP_V2);
      const sP = s.desk.keyTopWorld('s', TMP_V3);
      const dP = s.desk.keyTopWorld('d', TMP_V4);
      this.tmpWasdTarget
        .set(
          wP.x * 0.25 + aP.x * 0.20 + sP.x * 0.35 + dP.x * 0.20,
          wP.y * 0.25 + aP.y * 0.20 + sP.y * 0.35 + dP.y * 0.20,
          wP.z * 0.25 + aP.z * 0.20 + sP.z * 0.35 + dP.z * 0.20,
        );
      out.screenRightTarget = this.tmpWasdTarget;
    } else if (typingBurst) {
      out.screenRightTarget = s.restRight;
    }
  }

  protected override onUpdatePreRoot(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    // Mint's idle cadence:
    // - 0..28s: calm, alive NTE stance (never generic stretching!).
    // - 28s..~52.2s: full uninterrupted 24.083s NTE dance showcase (`char_mint_stand_show_1`) starting cleanly from t=0.
    // - ~52.2s..~55.4s: calm 3-second break back in her frame-0 stance before yawning.
    // - ~55.4s..68s: two polite mouth yawns (55.4s & 61.9s) -> gentle doze (64.8s) -> sleep at 68s!
    const hasNteClip = this.nteMixer !== null && this.nteBones.length > 0;
    const idleSec = s.idleSec ?? Math.max(0, s.elapsed - this.lastActiveAt);
    const danceDelaySec = 28.0;

    // Mint prefers her NTE dance over KuroCat's generic stretching & cat-kneading animations!
    frame.stretch = 0;
    frame.knead = 0;

    const calmForDance =
      hasNteClip &&
      frame.idlePose > 0.55 &&
      frame.privacy < 0.05 &&
      frame.peek < 0.05 &&
      frame.scruff < 0.05 &&
      frame.sleep < 0.08 &&
      frame.cross < 0.08 &&
      frame.thinking < 0.08 &&
      frame.dizzy < 0.08 &&
      frame.boop < 0.08 &&
      frame.chin < 0.08 &&
      frame.happy < 0.08 &&
      frame.tailPoke < 0.08 &&
      s.petEnergy < 0.15;

    if (!calmForDance || idleSec < danceDelaySec) {
      this.danceStartedThisIdle = false;
      this.danceFinishedThisIdle = false;
      this.danceElapsed = 0;
      this.postDanceBreakTimer = 0;
    } else if (!this.danceStartedThisIdle && frame.yawn < 0.08 && frame.drowsy < 0.25) {
      // Begin the 24.083s NTE dance smoothly from frame 0 right at the 28-second mark (0° seam from her stance!)
      this.nteMixer?.setTime(0.01);
      this.danceStartedThisIdle = true;
      this.danceFinishedThisIdle = false;
      this.danceElapsed = 0;
      this.postDanceBreakTimer = 0;
    }

    const danceStillRunning = this.danceStartedThisIdle && this.danceElapsed < this.nteClipDuration - 0.12;
    if (this.danceStartedThisIdle && !danceStillRunning && !this.danceFinishedThisIdle) {
      // Hold a clean 3-second calm break after the dance ends before allowing yawning/dozing
      this.danceFinishedThisIdle = true;
      this.postDanceBreakTimer = 3.0;
    } else if (this.postDanceBreakTimer > 0) {
      this.postDanceBreakTimer = Math.max(0, this.postDanceBreakTimer - frame.dt);
    }

    const wantStandShow = calmForDance && danceStillRunning;

    if (wantStandShow || this.standShowBlend > 0.12) {
      // Keep the 24s dance completely uninterrupted by random vignettes or early drowsiness
      frame.yawn = 0;
      frame.groom = 0;
      frame.knead = 0;
      frame.curious = 0;
      frame.drowsy = 0;
      frame.dozeLid = 0;
      frame.dozeNod = 0;
    } else if (this.postDanceBreakTimer > 0) {
      // 3-second post-dance breather: keep Mint calmly settled in her stance before yawning
      frame.yawn = 0;
      frame.groom = 0;
      frame.knead = 0;
      frame.dozeLid = 0;
      frame.dozeNod = 0;
    }

    this.sStandShow.hz = wantStandShow ? 2.4 : 4.8;
    this.sStandShow.damping = 0.90;
    this.standShowBlend = hasNteClip ? clamp(this.sStandShow.step(wantStandShow ? 1 : 0, frame.dt), 0, 1) : 0;
    this.isAwakeStandShow = this.standShowBlend > 0.02 && frame.sleep < 0.85;
    // Suppress BaseModel3D's synthetic cutout root sway/bob/tilt while NTE's real skeleton drives Mint
    this.idleRootMotionScale = 0.16 * (1 - this.standShowBlend);

    // Sample NTE dance clip into scratch buffers and restore frame-0 rest pose so HumanoidModel3D stays drift-free
    this.sampleNteShowcase(frame.dt, this.standShowBlend);

    super.onUpdatePreRoot(s, frame);

    const facePalmBlend = clamp(frame.privacy, 0, 1);
    // Keep back-of-hand flat/level (+Y) during typing & mousing so wrists stay ergonomically straight
    this.handBackL.set(0, 1 - facePalmBlend * 0.65, 0.06 + facePalmBlend * 0.94).normalize();
    this.handBackR.set(0, 1 - facePalmBlend * 0.65, 0.06 + facePalmBlend * 0.94).normalize();

    const angryHuffPose = this.isAngryHuffPose(s);
    const mousePressed = s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed;
    const typingLeftNow = !angryHuffPose && this.hasSlotActive(this.armSlot.L, s.elapsed, 0.50);
    const typingRightNow = !angryHuffPose && this.hasSlotActive(this.armSlot.R, s.elapsed, 0.50);
    const mousingNow = !angryHuffPose && this.isPointerActive(s) && (mousePressed || !typingLeftNow);
    const typingCenterX = (s.restLeft.x + s.restRight.x) * 0.5;

    if (mousingNow && frame.peek < 0.08 && frame.scruff < 0.2 && frame.privacy < 0.4) {
      const mW = s.desk.mouseTopWorld(this.tmpMouseTarget);
      // Keep torso poised and upright while mousing (subtle shift only, never lunging sideways!)
      frame.wantShiftX = typingRightNow
        ? clamp((mW.x - this.basePos.x) * 0.09, -0.10, 0)
        : clamp((mW.x - this.basePos.x) * 0.12, -0.14, 0);
      frame.wantLean = typingRightNow ? 0.09 : 0.07;
    } else if (frame.typingAmt > 0.01 && frame.scruff < 0.2 && frame.privacy < 0.4) {
      // Align torso with the alphanumeric typing center (F/J midpoint) so both forearms run straight forward without crossing her belly
      frame.wantLean = 0.16 * frame.typingAmt;
      const targetL = typingLeftNow ? this.tmpTargetL.x : s.restLeft.x;
      const targetR = typingRightNow ? this.tmpTargetR.x : s.restRight.x;
      const avgX = (targetL + targetR) * 0.5;
      const baseTypingShift = typingCenterX - this.basePos.x;
      const keyFollow = clamp((avgX - typingCenterX) * 0.22, -0.14, 0.14);
      frame.wantShiftX = clamp(baseTypingShift + keyFollow, -0.30, 0.46) * frame.typingAmt;
    } else {
      frame.wantShiftX = 0;
      frame.wantLean = 0;
    }
  }

  protected override onImpulse(kind: CustomModelImpulse, dir: 1 | -1): void {
    super.onImpulse(kind, dir);
    // Keep hair impulses subtle, weighted & NTE-authentic (never blast scalp roots or throw back hair forward into torso)
    const nteImpulseFilter = (g: string, d: number): number =>
      g === 'hairBack'
        ? d <= 1
          ? 0.08
          : clamp(0.16 + d * 0.05, 0.16, 0.36)
        : g === 'hairFront'
          ? d === 0
            ? 0
            : 0.16
          : 1.0;

    switch (kind) {
      case 'pickup':
        this.springSolver.addImpulse(0, -1.5, -0.28, nteImpulseFilter);
        this.sBreastYL.v += 4.6;
        this.sBreastYR.v += 4.2;
        this.sBreastXL.v += 1.6;
        this.sBreastXR.v -= 1.6;
        this.sEarLag.v -= 2.2;
        this.sTailLift.v += 3.2;
        this.sTailWag.v += 2.4;
        break;
      case 'land':
        this.springSolver.addImpulse(0, 1.7, 0.35, (g, d) =>
          g === 'hairBack' || g === 'hairFront' ? 0 : nteImpulseFilter(g, d),
        );
        this.springSolver.addImpulse(0, 0.55, -0.14, (g, d) =>
          g === 'hairBack' ? (d <= 1 ? 0.15 : 0.45) : g === 'hairFront' ? (d === 0 ? 0 : 0.22) : 0,
        );
        this.sBreastYL.v -= 5.6;
        this.sBreastYR.v -= 5.2;
        this.sBreastXL.v += 2.0;
        this.sBreastXR.v -= 2.0;
        this.sEarLag.v += 2.6;
        this.sTailLift.v -= 3.6;
        this.sTailWag.v += 1.8;
        break;
      case 'wakeAngry':
      case 'angry':
        this.lastTypingAt = -100;
        this.lastAnyKeyAt = -100;
        this.springSolver.addImpulse(dir * 1.6, 0.8, -0.28, nteImpulseFilter);
        this.sBreastYL.v += 3.8;
        this.sBreastYR.v += 3.5;
        this.sBreastXL.v += dir * 3.8;
        this.sBreastXR.v += dir * 3.6;
        this.sEarLag.v -= 2.0;
        this.sTailWag.v += dir * 5.2;
        this.sTailLift.v += 3.0;
        break;
      case 'boop':
      case 'tailPoke':
        this.springSolver.addImpulse(
          dir * 0.65,
          1.1,
          -0.38,
          kind === 'tailPoke'
            ? (g) => (g === 'hairBack' || g === 'hairFront' ? 0 : 0.85)
            : nteImpulseFilter,
        );
        this.sBreastYL.v += 4.2;
        this.sBreastYR.v += 3.8;
        this.sBreastXL.v += 2.2;
        this.sBreastXR.v -= 2.2;
        this.sEarLag.v += 3.0;
        this.sTailLift.v += 4.4;
        this.sTailWag.v += 4.8;
        break;
      case 'happy':
        this.springSolver.addImpulse(0, 1.0, 0.22, (g, d) =>
          g === 'hairBack' || g === 'hairFront' ? 0 : nteImpulseFilter(g, d),
        );
        this.springSolver.addImpulse(0, 0.38, -0.10, (g, d) =>
          g === 'hairBack' ? (d <= 1 ? 0.12 : 0.35) : g === 'hairFront' ? (d === 0 ? 0 : 0.18) : 0,
        );
        this.sBreastYL.v += 3.4;
        this.sBreastYR.v += 3.1;
        this.sBreastXL.v += 1.4;
        this.sBreastXR.v -= 1.4;
        this.sEarLag.v += 2.2;
        this.sTailLift.v += 3.0;
        this.sTailWag.v += 3.6;
        break;
      case 'peekEnter':
      case 'peekExit':
        this.springSolver.addImpulse(dir * 1.25, kind === 'peekEnter' ? -0.8 : 0.95, -0.10, nteImpulseFilter);
        this.sBreastYL.v += 3.0;
        this.sBreastYR.v += 2.8;
        this.sTailLift.v += kind === 'peekEnter' ? 2.4 : -2.4;
        break;
    }
  }

  protected override onAdjustHeadGoals(
    s: CustomModelUpdateState,
    frame: BaseFrameContext,
    goals: { yaw: number; pitch: number; roll: number },
  ): void {
    const { elapsed, peek, thinking, sleep, scruff, privacy } = frame;
    if (privacy > 0.5 || scruff > 0.25) return;

    // 0) Counter-level the ~17° right-side head tilt baked into frame-0 of `char_mint_stand_show_1`
    //    and lift her chin slightly (+0.10 pitch) so she faces the user confidently
    const activeDesk = clamp(Math.max(frame.typingAmt, this.sMousingBlend.x), 0, 1);
    const levelWeight = (1 - this.standShowBlend) * (1 - sleep) * (1 - peek);
    if (levelWeight > 0.01) {
      goals.roll -= mix(0.10, 0.22, activeDesk) * levelWeight;
      goals.pitch += 0.10 * levelWeight;
    }

    // 1) Side peek: playful counter-tilt so Mint's face angles warmly toward the user with curious hover bob
    if (peek > 0.01) {
      const hover = s.peekHover ?? 0;
      goals.roll += (-s.peekSign * 0.20 + Math.sin(elapsed * 5.0) * 0.045 * hover) * peek;
      goals.yaw += -s.peekSign * (0.06 + hover * 0.08) * peek;
      goals.pitch += (0.04 + hover * 0.05) * peek;
    }

    // 2) Thinking (NTE "living dictionary" Mint): spacey upward glance & curious head tilt
    if (thinking > 0.01) {
      // HumanoidModel3D subtracted 0.12*thinking from pitch; positive pitch lifts chin slightly up for daydream/recall
      goals.pitch += (0.20 + Math.sin(elapsed * 1.1) * 0.025) * thinking;
      goals.roll += (0.08 + Math.sin(elapsed * 0.85) * 0.04) * thinking;
      goals.yaw += Math.sin(elapsed * 0.65) * 0.04 * thinking;
    }

    // 3) Standing doze-off (inemuri): upright sleepy head droop (~21°–30° chin down = negative pitch!)
    //    with a 2.8s slow downward nod drift interrupted by a quick ~0.4s sleepy "catch" bounce halfway back up
    if (sleep > 0.01) {
      const cycle = (elapsed % 2.8) / 2.8;
      let nod: number;
      if (cycle < 0.85) {
        const u = cycle / 0.85;
        nod = u * u * 0.85;
      } else {
        const u = (cycle - 0.85) / 0.15;
        // Quick sleepy catch halfway back up, then smoothly settle
        nod = 0.85 - Math.sin(u * Math.PI * 0.5) * 0.65;
      }
      goals.pitch += (-0.36 - nod * 0.16) * sleep;
      goals.roll += (0.21 + Math.sin(elapsed * 0.72) * 0.025) * sleep;
      goals.yaw += (0.08 + Math.sin(elapsed * 0.45) * 0.02) * sleep;
    }
  }

  protected override onAdjustSpecialArmGoals(
    s: CustomModelUpdateState,
    frame: BaseFrameContext,
    wave: number,
    ikBlends: { L: number; R: number },
  ): void {
    const {
      elapsed,
      peek,
      peekInwardDir,
      thinking,
      sleep,
      yawn,
      scruff,
      privacy,
      recentlyTyping,
    } = frame;
    this.peekWaveAmt = wave;
    const crossBlend = clamp(this.sCrossArms.x, 0, 1);

    // 0a) Yawn pose: override HumanoidModel3D's high forehead/eye-level wrist (`hw.y + 0.13`) with Mint's
    //     exact mouth-anchored wrist height so her softly cupped hand politely covers her MOUTH (never facepalming!)
    if (yawn > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && privacy < 0.2 && this.headBone) {
      let mouthPos: THREE.Vector3;
      if (this.uplipM && this.lolipM) {
        this.uplipM.bone.getWorldPosition(TMP_V1);
        this.lolipM.bone.getWorldPosition(TMP_V2);
        mouthPos = TMP_V1.add(TMP_V2).multiplyScalar(0.5);
      } else {
        const hw = this.headBone.bone.getWorldPosition(TMP_V1);
        mouthPos = hw.add(TMP_V2.set(0, -0.03, 0.22));
      }
      // Wrist sits cleanly below her chin & to her left (+X) so palm/fingers gently cup right over her mouth
      this.goalL.lerp(TMP_V4.set(mouthPos.x + 0.11, mouthPos.y - 0.22, mouthPos.z + 0.08), yawn);
      this.fingerL.lerp(TMP_V4.set(-0.52, 0.78, -0.35).normalize(), yawn).normalize();
      this.handBackL.lerp(TMP_V4.set(0.28, 0.12, 0.95).normalize(), yawn).normalize();
      this.tmpPoleL.set(0.62, -0.76, 0.18).normalize();
      this.customPoleL = this.tmpPoleL;
      ikBlends.L = Math.max(ikBlends.L, yawn);
    }

    // 0) Angry crossed-arms pose: fold forearms snugly UNDER her chest/bust (never cutting across her bust!)
    if (crossBlend > 0.01 && privacy < 0.2 && peek < 0.1 && scruff < 0.1 && this.armL && this.armR) {
      const shL = this.armL.upper.getWorldPosition(TMP_V1);
      const shR = this.armR.upper.getWorldPosition(TMP_V2);
      const chestX = (shL.x + shR.x) * 0.5;
      let underY = (shL.y + shR.y) * 0.5 - 0.30;
      let underZ = (shL.z + shR.z) * 0.5 + 0.26;

      // Anchor cleanly beneath her live bust bone heights so arms rest right under her chest
      let bustSumY = 0;
      let bustSumZ = 0;
      let bustCount = 0;
      for (const br of this.breastRigs) {
        if (br.depth !== 0) continue;
        const bp = br.rig.bone.getWorldPosition(TMP_V3);
        bustSumY += bp.y;
        bustSumZ += bp.z;
        bustCount++;
      }
      if (bustCount > 0) {
        const bustY = bustSumY / bustCount;
        const bustZ = bustSumZ / bustCount;
        // Anchor crossed forearms cleanly BELOW her bust on her midriff/ribcage (never crushing into chest!)
        underY = Math.min(underY, bustY - 0.17);
        underZ = Math.max(underZ, bustZ + 0.165);
      }

      // Asymmetric over-and-under crossed arms:
      // - Top arm (armL, viewer's right): passes IN FRONT of armR, Hand_L cups the outer curve of UpperArm_R
      // - Bottom arm (armR, viewer's left): tucks UNDERNEATH armL, Hand_R slides behind/under UpperArm_L
      this.goalL.lerp(TMP_V4.set(chestX - 0.17, underY + 0.018, underZ + 0.055), crossBlend);
      this.goalR.lerp(TMP_V4.set(chestX + 0.11, underY - 0.022, underZ - 0.015), crossBlend);
      this.fingerL.lerp(TMP_V4.set(-0.82, 0.06, -0.57).normalize(), crossBlend).normalize();
      this.fingerR.lerp(TMP_V4.set(0.76, 0.06, -0.65).normalize(), crossBlend).normalize();
      this.handBackL.lerp(TMP_V4.set(-0.48, 0.20, 0.85).normalize(), crossBlend).normalize();
      this.handBackR.lerp(TMP_V4.set(0.38, -0.22, 0.90).normalize(), crossBlend).normalize();

      // Angle elbows down & slightly forward/out so forearms cross cleanly under her chest
      this.tmpPoleL.set(0.84, -0.50, 0.20).normalize();
      this.tmpPoleR.set(-0.84, -0.50, 0.20).normalize();
      this.customPoleL = this.tmpPoleL;
      this.customPoleR = this.tmpPoleR;
    }

    // 1) Thinking pose: right hand (armR) raises index finger near chin/cheek while left hand (armL) cradles her right elbow
    if (thinking > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && privacy < 0.2 && this.headBone && this.armL && this.armR) {
      const hw = this.headBone.bone.getWorldPosition(TMP_V1);
      const shL = this.armL.upper.getWorldPosition(TMP_V2);
      const shR = this.armR.upper.getWorldPosition(TMP_V3);
      const chestY = (shL.y + shR.y) * 0.5;
      const chestZ = (shL.z + shR.z) * 0.5;
      const tap = Math.sin(elapsed * 2.4) * 0.008;

      // Right hand (screen-left): wrist cleanly below & beside chin, index finger gently tapping cheek/chin
      this.goalR.lerp(TMP_V4.set(hw.x - 0.13, hw.y - 0.11 + tap, hw.z + 0.22), thinking);
      this.fingerR.lerp(TMP_V4.set(0.36, 0.88, -0.30).normalize(), thinking).normalize();
      this.handBackR.lerp(TMP_V4.set(-0.62, 0.16, 0.77).normalize(), thinking).normalize();

      // Left hand (screen-right): crosses softly across torso to support her thinking right elbow
      this.goalL.lerp(TMP_V4.set(hw.x - 0.14, chestY - 0.24, chestZ + 0.22), thinking);
      this.fingerL.lerp(TMP_V4.set(-0.92, 0.12, 0.37).normalize(), thinking).normalize();
      this.handBackL.lerp(TMP_V4.set(0.12, 0.55, 0.82).normalize(), thinking).normalize();

      this.tmpPoleR.set(-0.55, -0.82, 0.15).normalize();
      this.tmpPoleL.set(0.72, -0.65, 0.24).normalize();
      this.customPoleR = this.tmpPoleR;
      this.customPoleL = this.tmpPoleL;
      ikBlends.L = Math.max(ikBlends.L, thinking);
      ikBlends.R = Math.max(ikBlends.R, thinking);
    }

    // 2) Standing doze-off (inemuri): blend arm IK weight to 0 so both arms hang limply beside her outer thighs
    //    in pure relaxed FK, leaving the keyboard & mouse untouched below!
    if (sleep > 0.01 && scruff < 0.1 && peek < 0.1 && privacy < 0.2) {
      ikBlends.L *= 1 - sleep;
      ikBlends.R *= 1 - sleep;
    }

    // 3) Side peek pose: lower arm stays completely neutral/relaxed, while the upper arm stretches all the way up
    //    and waves confidently to say hi with a straight, natural wrist!
    if (peek > 0.01 && privacy < 0.4) {
      const leftIsUpper = s.peekSign > 0;
      const upperArm = leftIsUpper ? this.armL : this.armR;
      const waveRate = 4.2 + wave * 1.5;
      this.peekWavePhase = (this.peekWavePhase + frame.dt * waveRate) % (Math.PI * 2);
      const waveSwing = Math.sin(this.peekWavePhase);
      const waveBob = Math.cos(this.peekWavePhase);

      if (upperArm) {
        const shUpper = upperArm.upper.getWorldPosition(TMP_V1);
        const reachLen = (upperArm.lenA + upperArm.lenB) * 0.93;
        // Stretch high and confidently upward & slightly inward (completely clear of face), waving cheerfully
        const dir = TMP_V2.set(
          peekInwardDir * (0.26 + waveSwing * (0.11 + wave * 0.06)),
          0.94 + waveBob * 0.025,
          0.18,
        ).normalize();
        const waveGoal = TMP_V3.copy(shUpper).addScaledVector(dir, reachLen);
        // Physically natural wrist follow-through: small phase-lagged lateral wave (~6-8°) in the palm plane
        const wristLag = Math.sin(this.peekWavePhase - 0.65);
        const waveFinger = TMP_V4.set(
          dir.x + peekInwardDir * wristLag * (0.08 + wave * 0.045),
          dir.y,
          dir.z,
        ).normalize();
        // Pure camera-facing palm (back of hand facing -Z) with zero sideways wrist twist
        const waveBack = TMP_V5.set(0, 0, -1);

        if (leftIsUpper) {
          this.goalL.lerp(waveGoal, peek);
          this.fingerL.lerp(waveFinger, peek).normalize();
          this.handBackL.lerp(waveBack, peek).normalize();
          this.tmpPoleL.set(s.peekSign * 0.35, -0.82, -0.45).normalize();
          this.customPoleL = this.tmpPoleL;
          // Keep lower arm (armR) completely neutral!
          ikBlends.R = 0;
        } else {
          this.goalR.lerp(waveGoal, peek);
          this.fingerR.lerp(waveFinger, peek).normalize();
          this.handBackR.lerp(waveBack, peek).normalize();
          this.tmpPoleR.set(s.peekSign * 0.35, -0.82, -0.45).normalize();
          this.customPoleR = this.tmpPoleR;
          // Keep lower arm (armL) completely neutral!
          ikBlends.L = 0;
        }
      }
    }

    // 4) Chest/bust vs. forearm collision pass: push active arm goals cleanly clear of her bust & sternum
    //    so forearms never clip into her chest in any pose (angry cross, thinking, typing, sleep, etc.)!
    if (peek < 0.2 && privacy < 0.3) {
      let hasBustL = false;
      let hasBustR = false;
      for (const br of this.breastRigs) {
        if (br.depth !== 0) continue;
        if (br.side > 0) {
          br.rig.bone.getWorldPosition(this.tmpBustL);
          this.tmpBustL.z += 0.05;
          hasBustL = true;
        } else {
          br.rig.bone.getWorldPosition(this.tmpBustR);
          this.tmpBustR.z += 0.05;
          hasBustR = true;
        }
      }
      const hasChest = this.chestColliderBone !== null;
      if (this.chestColliderBone) {
        this.chestColliderBone.getWorldPosition(this.tmpChestCenter);
        this.tmpChestCenter.y += 0.03;
        this.tmpChestCenter.z += 0.04;
      }

      const pushGoalClearOfSphere = (
        shoulder: THREE.Vector3,
        goal: THREE.Vector3,
        center: THREE.Vector3,
        minDist: number,
      ): void => {
        // Check forearm approximation (midpoint between shoulder & wrist -> wrist) against chest sphere
        this.tmpForeA.lerpVectors(shoulder, goal, 0.45);
        this.tmpSeg.subVectors(goal, this.tmpForeA);
        const lenSq = this.tmpSeg.lengthSq();
        const tSeg =
          lenSq > 1e-8
            ? clamp(this.tmpDiff.subVectors(center, this.tmpForeA).dot(this.tmpSeg) / lenSq, 0, 1)
            : 1;
        this.tmpForeB.copy(this.tmpForeA).addScaledVector(this.tmpSeg, tSeg);
        this.tmpDiff.subVectors(this.tmpForeB, center);
        const d = this.tmpDiff.length();
        if (d < minDist) {
          const push = minDist - d;
          if (d > 1e-5) {
            this.tmpDiff.multiplyScalar(1 / d);
          } else {
            this.tmpDiff.set(0, -0.35, 0.94);
          }
          // Prefer pushing forward (+Z) and slightly down (-Y) so forearms clear the front/underside of her chest
          goal.x += this.tmpDiff.x * push * 0.45;
          goal.y += Math.min(0.15, this.tmpDiff.y) * push * 0.85;
          goal.z += Math.max(0.55, this.tmpDiff.z) * push;
        }
      };

      const armPairs: Array<[typeof this.armL, THREE.Vector3, number]> = [
        [this.armL, this.goalL, ikBlends.L],
        [this.armR, this.goalR, ikBlends.R],
      ];
      for (const [arm, goal, blend] of armPairs) {
        if (!arm || blend < 0.05) continue;
        const shW = arm.upper.getWorldPosition(TMP_V1);
        if (hasBustL) pushGoalClearOfSphere(shW, goal, this.tmpBustL, 0.145);
        if (hasBustR) pushGoalClearOfSphere(shW, goal, this.tmpBustR, 0.145);
        if (hasChest) pushGoalClearOfSphere(shW, goal, this.tmpChestCenter, 0.165);
      }
    }

    // Natural desk-mode elbow poles: strictly below shoulder Y and behind torso Z so elbows never pop upward or flare
    if (privacy < 0.2 && peek < 0.1 && scruff < 0.1 && sleep < 0.2 && crossBlend < 0.1 && thinking < 0.1) {
      const mousingAmt = this.sMousingBlend.x;
      if (!this.customPoleR && (mousingAmt > 0.02 || ikBlends.R > 0.1)) {
        this.tmpPoleR.set(
          mix(-0.38, -0.30, mousingAmt),
          mix(-0.78, -0.82, mousingAmt),
          mix(-0.50, -0.48, mousingAmt),
        ).normalize();
        this.customPoleR = this.tmpPoleR;
      }
      if (!this.customPoleL && ikBlends.L > 0.1) {
        this.tmpPoleL.set(0.36, -0.78, -0.51).normalize();
        this.customPoleL = this.tmpPoleL;
      }
    }
  }

  private updateFacialExpressions(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const { dt, elapsed, sleep, drowsy, yawn, cross, boop, chin, happy, curious, tailPoke, thinking, scruff, peek } = frame;
    const peekHover = (s.peekHover ?? 0) * peek;

    // Mint's signature NTE expressions: warm playful grin in idle & peek, thoughtful "hmm..." when thinking,
    // peaceful cat-nap expression when asleep, and cute non-clipping pout when cross!
    const wantSmile = clamp(
      0.20 * (1 - cross) * (1 - yawn) * (1 - thinking * 0.85) +
        sleep * 0.10 +
        peek * 0.30 +
        peekHover * 0.25 +
        happy * 0.78 +
        chin * 0.72 +
        s.petEnergy * 0.55 -
        cross * 0.55 -
        thinking * 0.14,
      -0.45,
      1.0,
    );
    const wantMouthOpen = clamp(
      Math.max(
        yawn * 1.0,
        boop * 0.45,
        tailPoke * 0.52,
        scruff * 0.35,
        happy * 0.24,
        peekHover * 0.14,
        thinking * (0.03 + Math.max(0, Math.sin(elapsed * 1.4)) * 0.03),
        sleep * (0.06 + Math.max(0, Math.sin(elapsed * 1.15)) * 0.07),
      ),
      0,
      1,
    );
    const wantFrown = clamp(cross * 1.0 + (1 - cross) * thinking * 0.16, 0, 1);
    const wantRaise = clamp(
      Math.max(
        curious * 0.80,
        peek * 0.26 + peekHover * 0.22,
        boop * 0.70,
        tailPoke * 0.80,
        yawn * 0.45,
        happy * 0.38,
        s.lookY * 0.24,
      ),
      0,
      1,
    );

    const smile = this.sSmile.step(wantSmile, dt);
    const mouthOpen = this.sMouthOpen.step(wantMouthOpen, dt);
    const frown = this.sBrowFrown.step(wantFrown, dt);
    const raise = this.sBrowRaise.step(wantRaise, dt);

    // Calibrated directly to Mint's measured eye aperture (~0.062) & lip gap (~0.0053)
    const browUnit = this.eyeAperture * 0.55;
    const lipUnit = Math.max(0.004, this.lipGap);

    // Eyebrows: 0 = inner, 1 = mid, 2 = outer (expressive NTE anime brows)
    const drowsyDrop = (drowsy * 0.12 + sleep * 0.18) * browUnit;
    const thinkAsym = thinking * 0.22 * browUnit;
    for (let i = 0; i < 3; i++) {
      const innerFactor = i === 0 ? 1.0 : i === 1 ? 0.55 : 0.15;
      const outerFactor = i === 2 ? 1.0 : i === 1 ? 0.45 : 0.0;
      const upL =
        raise * 0.20 * browUnit -
        frown * 0.50 * browUnit * innerFactor +
        frown * 0.18 * browUnit * outerFactor -
        drowsyDrop +
        thinkAsym;
      const upR =
        raise * 0.20 * browUnit -
        frown * 0.50 * browUnit * innerFactor +
        frown * 0.18 * browUnit * outerFactor -
        drowsyDrop -
        thinkAsym * 0.65;
      const inShift = frown * 0.11 * browUnit * innerFactor;
      offsetFaceBone(this.browL[i], -inShift, upL, 0);
      offsetFaceBone(this.browR[i], inShift, upR, 0);
    }

    // Mouth master subtle jaw settle on open mouth / yawn
    offsetFaceBone(this.mouthMaster, 0, -mouthOpen * 0.24 * lipUnit, -mouthOpen * 0.08 * lipUnit);

    // Mouth corners & cheeks: anatomically proportioned to lipGap so smiles look natural & pouts never invert lips
    const cornerUp = smile * 0.48 * lipUnit - mouthOpen * 0.18 * lipUnit - cross * 0.58 * lipUnit;
    const cornerOut = (smile * 0.42 - mouthOpen * 0.45 - thinking * 0.22 - cross * 0.35) * lipUnit;
    offsetFaceBone(this.colipL, cornerOut, cornerUp, cross * 0.18 * lipUnit);
    offsetFaceBone(this.colipR, -cornerOut, cornerUp, cross * 0.18 * lipUnit);
    offsetFaceBone(this.zuibaL, cornerOut * 0.75, cornerUp * 0.75, cross * 0.15 * lipUnit);
    offsetFaceBone(this.zuibaR, -cornerOut * 0.75, cornerUp * 0.75, cross * 0.15 * lipUnit);

    // Warm cheek lift on smile / petting / chin scratch, and soft cute cheek puff when pouting
    const cheekLift = Math.max(0, smile) * 0.68 * lipUnit + cross * 0.16 * lipUnit;
    const cheekPuffOut = cross * 0.60 * lipUnit;
    const cheekPuffFwd = cheekLift * 0.35 + cross * 0.65 * lipUnit;
    offsetFaceBone(this.cheekL, cheekPuffOut, cheekLift, cheekPuffFwd);
    offsetFaceBone(this.cheekR, -cheekPuffOut, cheekLift, cheekPuffFwd);

    // Upper lip & upper teeth: subtle lift on smile/open, gentle arch on pout (never clipping lower lip)
    const upLipLift = (mouthOpen * 0.48 + Math.max(0, smile) * 0.18 + cross * 0.20) * lipUnit;
    const upLipFwd = (cross * 0.28 + mouthOpen * 0.10) * lipUnit;
    offsetFaceBone(this.uplipM, 0, upLipLift, upLipFwd);
    offsetFaceBone(this.uplip01L, 0, upLipLift * 0.78 - cross * 0.08 * lipUnit, upLipFwd * 0.85);
    offsetFaceBone(this.uplip01R, 0, upLipLift * 0.78 - cross * 0.08 * lipUnit, upLipFwd * 0.85);
    offsetFaceBone(this.uplip02L, cornerOut * 0.45, upLipLift * 0.38 + cornerUp * 0.55, upLipFwd * 0.45);
    offsetFaceBone(this.uplip02R, -cornerOut * 0.45, upLipLift * 0.38 + cornerUp * 0.55, upLipFwd * 0.45);
    offsetFaceBone(this.yachiUp, 0, mouthOpen * 0.12 * lipUnit, 0);

    // Lower lip & lower teeth: clean drop on yawn/surprise, gentle non-intersecting pout (< 0.4 * lipGap!)
    const loDrop = mouthOpen * 2.55 * lipUnit;
    const poutUp = (cross * 0.32 + thinking * 0.14) * lipUnit;
    const poutFwd = (cross * 0.34 + thinking * 0.12) * lipUnit;
    offsetFaceBone(this.lolipM, 0, -loDrop + poutUp, poutFwd);
    offsetFaceBone(this.lolip01L, 0, -loDrop * 0.85 + poutUp * 0.75, poutFwd * 0.8);
    offsetFaceBone(this.lolip01R, 0, -loDrop * 0.85 + poutUp * 0.75, poutFwd * 0.8);
    offsetFaceBone(this.lolip02L, cornerOut * 0.40, -loDrop * 0.52 + cornerUp * 0.45, 0);
    offsetFaceBone(this.lolip02R, -cornerOut * 0.40, -loDrop * 0.52 + cornerUp * 0.45, 0);
    offsetFaceBone(this.yachiLo, 0, -loDrop * 0.78, -mouthOpen * 0.15 * lipUnit);
  }

  protected override onUpdatePostHumanoid(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const {
      dt,
      elapsed,
      privacy,
      sleep,
      drowsy,
      peek,
      peekSlip,
      scruff,
      scruffSwing,
      scruffBob,
      dragVelX,
      dragVelY,
      cross,
      happy,
      chin,
      boop,
      curious,
      tailPoke,
      thinking,
      idleLife,
      typingAmt,
      stretch,
      yawn,
      lean,
      bodyX,
      wobble,
    } = frame;

    // 1) Full spine chain: animate Bip001-Spine2 (upper chest, 13,278 verts!) + Neck + Head counter-lift.
    // IMPORTANT: keep Spine2 forward pitch strictly ZERO during sleep (only gentle breath rise) so her cheek
    // stays resting cleanly ON TOP of her folded forearms above the keyboard instead of dipping into keycaps!
    if (this.spineUpperRig) {
      const awake = 1 - sleep;
      const chestBreath =
        Math.sin(elapsed * 2.15 - 0.15) * 0.010 * idleLife + Math.sin(elapsed * 1.15) * 0.010 * sleep;
      const chestPitch = clamp(
        (-lean * 0.14 + stretch * 0.14 + yawn * 0.05 - cross * 0.03) * awake + chestBreath,
        -0.18,
        0.22,
      );
      const chestYaw = clamp(
        (Math.sin(elapsed * 1.15) * 0.010 * idleLife + this.sHeadYaw.x * 0.16 + tailPoke * 0.10) * awake,
        -0.22,
        0.22,
      );
      const chestRoll = clamp(
        (-bodyX * 0.10 +
          Math.cos(elapsed * 1.15) * 0.010 * idleLife +
          wobble * 0.08 -
          scruffSwing * 0.08 +
          curious * 0.05) *
          awake,
        -0.20,
        0.20,
      );
      applyBoneAngles(this.spineUpperRig, chestPitch, chestYaw, chestRoll);
    }

    if (this.neckRig) {
      const neckPitch = clamp(
        this.sHeadPitch.x * 0.32 + 0.03 * (1 - sleep) * (1 - peek) + typingAmt * 0.06 + thinking * 0.05 - sleep * 0.04,
        -0.24,
        0.24,
      );
      const neckYaw = clamp(this.sHeadYaw.x * 0.32 + sleep * 0.06, -0.24, 0.24);
      const neckLevel = -0.08 * (1 - this.standShowBlend) * (1 - sleep) * (1 - peek);
      const neckRoll =
        neckLevel +
        Math.sin(elapsed * 1.15) * 0.012 * idleLife +
        curious * 0.08 +
        thinking * 0.07 +
        sleep * 0.14 -
        s.peekSign * 0.10 * peek;
      applyBoneAngles(this.neckRig, neckPitch, neckYaw, neckRoll);
    }
    if (this.headBone && typingAmt > 0.01 && sleep < 0.2) {
      // Counter-lift head slightly during typing so bangs don't cover her eyes
      TMP_Q1.setFromAxisAngle(this.headBone.axisPitchFwd, 0.07 * typingAmt);
      this.headBone.bone.quaternion.multiply(TMP_Q1);
    }

    // 2) Calm, poised contrapposto hip sway (reduced idle bobble, with subtle sleepy shift during standing inemuri)
    const hipSway =
      Math.sin(elapsed * 1.15) * 0.018 * idleLife +
      Math.sin(elapsed * 5.2) * 0.025 * happy * (1 - peek) +
      0.07 * sleep * (1 - peek);
    const hipTwist = Math.cos(elapsed * 1.15) * 0.014 * idleLife;
    const hipBreath = Math.sin(elapsed * 2.15) * 0.007 * idleLife;
    applyBoneAngles(this.pelvisRig, hipBreath, hipTwist, hipSway);

    if (scruff < 0.04 && Math.abs(frame.hopY) < 0.04) {
      const kneeFlexL = Math.max(0, hipSway) * 1.15 + Math.sin(elapsed * 2.15) * 0.014 * idleLife + 0.09 * sleep;
      const kneeFlexR = Math.max(0, -hipSway) * 1.15 + Math.cos(elapsed * 2.15) * 0.014 * idleLife + 0.02 * sleep;
      applyBoneAngles(this.thighL, kneeFlexL * 0.45, 0, -hipSway * 0.60);
      applyBoneAngles(this.thighR, kneeFlexR * 0.45, 0, -hipSway * 0.60);
      applyBoneAngles(this.shinL, -kneeFlexL * 0.85, 0, 0);
      applyBoneAngles(this.shinR, -kneeFlexR * 0.85, 0, 0);
      applyBoneAngles(this.footL, kneeFlexL * 0.35, 0, hipSway * 0.35);
      applyBoneAngles(this.footR, kneeFlexR * 0.35, 0, hipSway * 0.35);
      // Plant toes counter-angled to ankle pitch so shoes stay flat on the floor
      applyBoneAngles(this.toeL, -kneeFlexL * 0.28, 0, 0);
      applyBoneAngles(this.toeR, -kneeFlexR * 0.28, 0, 0);
      // Character-aligned hip/thigh muscle follow-through (zero cross-axis twisting!)
      applyBoneAngles(this.buttL, -kneeFlexL * 0.20, 0, hipSway * 0.25);
      applyBoneAngles(this.buttR, -kneeFlexR * 0.20, 0, hipSway * 0.25);
      applyBoneAngles(this.upperLegMuscleL, kneeFlexL * 0.20, 0, -hipSway * 0.25);
      applyBoneAngles(this.upperLegMuscleR, kneeFlexR * 0.20, 0, -hipSway * 0.25);
    } else {
      // Natural pointed/relaxed toes while dangling in scruff or hopping
      const toePoint = clamp(scruff * 0.32 + Math.max(0, frame.hopY) * 0.45, 0, 0.42);
      const hipLift = clamp(scruff * 0.24 + Math.max(0, frame.hopY) * 0.40, 0, 0.40);
      applyBoneAngles(this.footL, -toePoint * 0.6, 0, 0);
      applyBoneAngles(this.footR, -toePoint * 0.6, 0, 0);
      applyBoneAngles(this.toeL, -toePoint * 0.45, 0, 0);
      applyBoneAngles(this.toeR, -toePoint * 0.45, 0, 0);
      applyBoneAngles(this.buttL, -hipLift * 0.35, 0, 0);
      applyBoneAngles(this.buttR, -hipLift * 0.35, 0, 0);
      applyBoneAngles(this.upperLegMuscleL, hipLift * 0.35, 0, 0);
      applyBoneAngles(this.upperLegMuscleR, hipLift * 0.35, 0, 0);
    }

    // 3) Facial expressions (all 46 face bones: eyebrows, eyelids, eye corners, mouth, lips, cheeks, teeth)
    this.updateFacialExpressions(s, frame);

    // 4) Clavicle follow-through when typing/reaching + subtle breathing shoulder lift + smooth idle desk settle
    const pointerActiveNow = this.isPointerActive(s);
    if (pointerActiveNow && (s.device === 'mouse' || s.device === 'tablet' || s.device === 'trackpad')) {
      this.lastPointerDevice = s.device;
    }
    const mousingTarget = pointerActiveNow && !this.hasSlotActive(this.armSlot.L, elapsed, 0.50) ? 1 : 0;
    const mousingBlend = clamp(this.sMousingBlend.step(mousingTarget, dt), 0, 1);
    const idleDropAmt = clamp(frame.idlePose * (1 - Math.max(peek, scruff, sleep)), 0, 1);
    this.root.position.y -= 0.055 * idleDropAmt;
    // Keep full body centered inside frustum during scruff drag (gentle lift so dangling shoes never clip bottom edge)
    if (scruff > 0.002) {
      this.root.position.y += 0.14 * scruff;
    }
    // Subtle contrapposto lateral weight shift during standing inemuri sleep
    if (sleep > 0.002 && scruff < 0.1 && peek < 0.1) {
      this.root.position.x += 0.025 * sleep;
    }
    if (this.groundShadowMesh && this.groundShadowMat) {
      const hideShadow = scruff > 0.35 || peek > 0.04;
      this.groundShadowMesh.visible = !hideShadow;
      if (!hideShadow) {
        const groundY = this.basePos.y + 0.001;
        this.root.updateMatrixWorld(false);
        this.tmpInvRootM4.copy(this.root.matrixWorld).invert();
        TMP_V1.set(this.root.position.x, groundY, this.root.position.z).applyMatrix4(this.tmpInvRootM4);
        this.groundShadowMesh.position.copy(TMP_V1);
        this.groundShadowMesh.quaternion.copy(this.root.quaternion).invert();
        this.groundShadowMesh.rotateX(-Math.PI * 0.5);
        const airborneFade = 1 - clamp(Math.max(scruff * 3.0, peek * 4.0, Math.max(0, frame.hopY) * 3.5), 0, 1);
        this.groundShadowMat.opacity = 0.44 * airborneFade;
      }
    }
    const reachL = this.armL ? clamp((this.goalL.y - (this.basePos.y + 1.0)) * 0.35, -0.08, 0.14) * typingAmt : 0;
    const reachR = this.armR ? clamp((this.goalR.y - (this.basePos.y + 1.0)) * 0.35, -0.08, 0.14) * typingAmt : 0;
    const shBreath = Math.sin(elapsed * 2.15 - 0.3) * 0.022 * idleLife;
    if (this.shoulderL && privacy < 0.2 && peek < 0.1) {
      applyBoneAngles(this.shoulderL, -0.04 * typingAmt - 0.07 * sleep, 0.06 * typingAmt, reachL * 0.6 + shBreath - 0.08 * sleep);
    }
    if (this.shoulderR && privacy < 0.2 && peek < 0.1) {
      // Suppress post-IK clavicle droop while mousing so shoulderR doesn't drag the IK-solved hand down into the mouse dome
      const mouseHold = this.lastPointerDevice === 'mouse' ? mousingBlend : 0;
      const shTypingR = typingAmt * (1 - mouseHold);
      applyBoneAngles(
        this.shoulderR,
        -0.03 * shTypingR - 0.07 * sleep,
        -0.05 * shTypingR,
        -reachR * 0.5 * (1 - mouseHold) - shBreath + 0.08 * sleep,
      );
    }

    // 5) Alive 10-finger animation: mirror the open left hand onto the right hand when typing/mousing/peeking/thinking/sleeping,
    // then apply pose-accurate finger curl for each state!
    const activeR = clamp(Math.max(typingAmt, mousingBlend), 0, 1);
    const activeL = clamp(Math.max(typingAmt, mousingBlend * 0.85), 0, 1);
    const openPoseBlend = clamp(Math.max(thinking, sleep), 0, 1);
    const pressCurlL = (this.armL?.press.x ?? 0) * 0.24 * activeL;
    const pressCurlR = (this.armR?.press.x ?? 0) * 0.22 * activeR;
    const emoteCurl = -(stretch * 0.28 + boop * 0.22);
    const leftIsUpperPeek = s.peekSign > 0;
    // During peek: upper hand waves openly to say hi; lower arm/hand stays completely neutral!
    const peekWaveL = peek * (leftIsUpperPeek ? 1 : 0);
    const peekWaveR = peek * (leftIsUpperPeek ? 0 : 1);

    // 5) Graceful reference-driven finger posing (cascading curl, middle+ring pairing, natural splay & opposed thumb)
    const isGamepad = s.device === 'gamepad';
    // Keep mouse/pointer finger pose active throughout mousingBlend decay (even after s.device flips back to 'keyboard'
    // at the 2.2s linger timeout) so fingers never snap into keyboard curl while the hand is still over the mouse!
    const isMouseHandR = mousingBlend > 0.12 && this.lastPointerDevice === 'mouse';
    const isPointerPadHandR = mousingBlend > 0.12 && this.lastPointerDevice !== 'mouse';
    const mouseClickL = clamp(this.sMouseClickL.step(isMouseHandR && s.desk.leftMouseDown ? 1 : 0, dt), 0, 1);
    const mouseClickR = clamp(this.sMouseClickR.step(isMouseHandR && s.desk.rightMouseDown ? 1 : 0, dt), 0, 1);
    for (const [joints, activeHand, pressCurl, sidePhase, isMouseHand, isPointerPadHand, isRightHand, peekWave] of [
      [this.fingerJointsL, activeL, pressCurlL, 0, false, false, false, peekWaveL],
      [this.fingerJointsR, activeR, pressCurlR, 1.4, isMouseHandR, isPointerPadHandR, true, peekWaveR],
    ] as const) {
      // Keep right hand in its authentic frame-0 hip-resting pose during default idle;
      // blend cleanly to mirrored openRest whenever actively typing, mousing, crossing arms, thinking, sleeping, or peeking
      const openBlend = clamp(Math.max(activeHand, openPoseBlend, peekWave, cross), 0, 1);
      const handSign = isRightHand ? -1 : 1;
      for (const f of joints) {
        const idleWave = Math.sin(elapsed * 2.15 - f.fingerIdx * 0.42 + sidePhase) * 0.045 * idleLife;
        // Natural anatomical cascade (reference sheet): index lightest -> middle -> ring -> pinky most curved
        const cascade =
          f.fingerIdx === 0 ? 0 : f.fingerIdx === 1 ? -0.08 : f.fingerIdx === 2 ? 0.02 : f.fingerIdx === 3 ? 0.12 : 0.22;
        // Reference-sheet finger grouping: middle & ring softly pair together, index & pinky splay slightly outward
        let splay = 0;
        if (f.segIdx === 0 && activeHand > 0.05) {
          const baseSplay =
            f.fingerIdx === 1 ? -0.03 : f.fingerIdx === 2 ? -0.01 : f.fingerIdx === 3 ? 0.01 : f.fingerIdx === 4 ? 0.04 : 0;
          splay = baseSplay * handSign * activeHand;
        }

        let curl = 0;
        if (isGamepad && activeHand > 0.05) {
          // Reference row 2 col 2 + row 4 col 3: controller grip
          // Thumb opposed onto stick, index arched lightly over trigger/bumper, middle/ring/pinky curled onto grip
          if (f.fingerIdx === 0) {
            curl = (f.segIdx === 0 ? 0.26 : f.segIdx === 1 ? 0.22 : 0.18) * activeHand + pressCurl * 0.28;
            splay = (f.segIdx === 0 ? -0.34 : -0.10) * handSign * activeHand;
          } else if (f.fingerIdx === 1) {
            curl = (f.segIdx === 0 ? 0.16 : f.segIdx === 1 ? 0.34 : 0.26) * activeHand + pressCurl * 0.45;
          } else {
            const gripBoost = f.fingerIdx === 2 ? 0.08 : f.fingerIdx === 3 ? 0.20 : 0.28;
            curl =
              ((f.segIdx === 0 ? 0.36 : f.segIdx === 1 ? 0.68 : 0.50) + gripBoost) * activeHand +
              pressCurl * 0.22;
          }
          curl += idleWave * 0.5;
        } else if (isMouseHand) {
          // Natural relaxed mouse grip: fingers curl gently downward toward the mouse dome,
          // and `resolveRightHandMouseCollision` stops each phalanx & fingertip flush on the real 3D mouse surface!
          const clickAmt = f.fingerIdx === 1 ? mouseClickL : f.fingerIdx === 2 ? mouseClickR : 0;
          const clickFlex = clickAmt * (f.segIdx === 0 ? 0.08 : f.segIdx === 1 ? 0.08 : 0.04);
          if (f.fingerIdx === 0) {
            const thumbSeg = f.segIdx === 0 ? 0.06 : f.segIdx === 1 ? 0.12 : 0.08;
            curl = thumbSeg * activeHand + idleWave * 0.25;
            splay = (f.segIdx === 0 ? -0.06 : f.segIdx === 1 ? -0.02 : 0) * handSign * activeHand;
          } else if (f.fingerIdx === 1) {
            const idxSeg = f.segIdx === 0 ? 0.12 : f.segIdx === 1 ? 0.22 : 0.14;
            curl = idxSeg * activeHand + clickFlex + idleWave * 0.35 + emoteCurl * 0.35;
            splay = (f.segIdx === 0 ? -0.04 : 0) * handSign * activeHand;
          } else if (f.fingerIdx === 2) {
            const midSeg = f.segIdx === 0 ? 0.10 : f.segIdx === 1 ? 0.20 : 0.14;
            curl = midSeg * activeHand + clickFlex + idleWave * 0.35 + emoteCurl * 0.35;
            splay = (f.segIdx === 0 ? 0.03 : 0) * handSign * activeHand;
          } else {
            const outerSeg = f.segIdx === 0 ? 0.14 : f.segIdx === 1 ? 0.24 : 0.16;
            curl = outerSeg * activeHand + idleWave * 0.35 + emoteCurl * 0.35;
            splay = (f.segIdx === 0 ? (f.fingerIdx === 3 ? 0.05 : 0.08) : 0) * handSign * activeHand;
          }
        } else if (isPointerPadHand) {
          // Tablet / trackpad finger pose (preserved unchanged)
          if (f.fingerIdx === 0) {
            const thumbSeg = f.segIdx === 0 ? 0.16 : f.segIdx === 1 ? 0.22 : 0.14;
            curl = thumbSeg * activeHand + pressCurl * 0.08 + idleWave * 0.35;
            splay = (f.segIdx === 0 ? -0.18 : f.segIdx === 1 ? -0.06 : 0) * handSign * activeHand;
          } else {
            const isOuterWall = f.fingerIdx >= 3;
            const segCurl = isOuterWall
              ? f.segIdx === 0 ? 0.30 : f.segIdx === 1 ? 0.46 : 0.26
              : f.segIdx === 0 ? 0.22 : f.segIdx === 1 ? 0.38 : 0.22;
            curl = (segCurl + cascade * 0.12) * activeHand + pressCurl * (f.fingerIdx <= 2 ? 0.65 : 0.20) + idleWave + emoteCurl;
            if (isOuterWall && f.segIdx === 0) {
              splay = -0.06 * handSign * activeHand;
            }
          }
        } else {
          // Natural arched typing hand: fingertips descend ~0.077 units below elevated wrist right onto keycap tops
          const segBase =
            (f.segIdx === 0 ? 0.24 : f.segIdx === 1 ? 0.42 : 0.28) + cascade * (f.segIdx === 0 ? 0.22 : 0.35);
          const pressFactor = f.fingerIdx === 0 ? 0.20 : f.fingerIdx === 4 ? 0.40 : 1.0;
          curl =
            segBase * activeHand * (f.fingerIdx === 0 ? 0.30 : 1.0) +
            pressCurl * pressFactor +
            idleWave +
            emoteCurl * (f.fingerIdx === 0 ? 0.35 : 1.0);
          if (f.fingerIdx === 0 && activeHand > 0.05) {
            splay = (f.segIdx === 0 ? -0.16 : -0.06) * handSign * activeHand;
          }
        }

        // Side peek: confident open waving fingers with natural cascade & follow-through
        if (peekWave > 0.01) {
          const waveRipple = Math.sin(this.peekWavePhase - 1.05 - f.fingerIdx * 0.28) * 0.055;
          curl += (0.04 + cascade * 0.28 + waveRipple) * peekWave * (f.fingerIdx === 0 ? 0.30 : 1.0);
        }

        // Thinking: right hand extends index finger softly near cheek while curling middle/ring/pinky;
        // left hand softly cups her right elbow
        if (thinking > 0.01 && !frame.recentlyTyping) {
          if (isRightHand) {
            if (f.fingerIdx === 1) {
              const tapCurl = 0.08 + Math.sin(elapsed * 2.4) * 0.05;
              curl += tapCurl * thinking;
            } else if (f.fingerIdx === 0) {
              curl += 0.26 * thinking;
            } else {
              const thinkSeg = f.segIdx === 0 ? 0.46 : f.segIdx === 1 ? 0.76 : 0.58;
              curl += thinkSeg * thinking;
            }
          } else {
            const cupSeg = f.fingerIdx === 0 ? 0.16 : f.segIdx === 0 ? 0.20 : f.segIdx === 1 ? 0.34 : 0.26;
            curl += cupSeg * thinking;
          }
        }

        // Yawn: politely cup the mouth-covering left hand with gently curved fingers
        if (yawn > 0.01 && !isRightHand && !frame.recentlyTyping) {
          const yawnSeg = f.fingerIdx === 0 ? 0.18 : f.segIdx === 0 ? 0.22 : f.segIdx === 1 ? 0.36 : 0.28;
          curl += yawnSeg * yawn;
        }

        // Angry crossed arms: top hand (Hand_L) hugs right bicep smoothly; bottom hand (Hand_R) curls neatly behind left arm
        if (cross > 0.01) {
          if (isRightHand) {
            const tuckSeg =
              f.fingerIdx === 0
                ? f.segIdx === 0 ? 0.36 : f.segIdx === 1 ? 0.42 : 0.26
                : f.segIdx === 0 ? 0.62 : f.segIdx === 1 ? 0.82 : 0.48;
            curl += (tuckSeg + cascade * 0.25) * cross;
          } else {
            const hugSeg =
              f.fingerIdx === 0
                ? f.segIdx === 0 ? 0.28 : f.segIdx === 1 ? 0.34 : 0.22
                : f.segIdx === 0 ? 0.56 : f.segIdx === 1 ? 0.76 : 0.44;
            curl += (hugSeg + cascade * 0.22) * cross;
          }
          if (f.segIdx === 0 && f.fingerIdx === 0) {
            splay += -0.20 * handSign * cross;
          }
        }

        // Standing doze-off (inemuri): soft limp inward finger curl (~0.35) while arms hang relaxed beside thighs
        if (sleep > 0.01) {
          const sleepBreathCurl = Math.sin(elapsed * 1.15) * 0.02;
          const phalanxW = f.segIdx === 0 ? 0.35 : f.segIdx === 1 ? 0.45 : 0.20;
          const sleepTotal = f.fingerIdx === 0 ? 0.42 : 0.82 + cascade * 0.38;
          curl += (sleepTotal * phalanxW + sleepBreathCurl) * sleep;
          if (f.segIdx === 0 && f.fingerIdx === 0) {
            splay += -0.14 * handSign * sleep;
          }
        }

        if (isRightHand && isMouseHand) {
          const slot = f.fingerIdx * 3 + f.segIdx;
          this.mouseFingerCurlsR[slot] = curl;
          this.mouseFingerSplaysR[slot] = splay;
        }
        // Smoothly blend right hand from its idle hip-curl rest to the mirrored open left-hand rest when active
        if (f.openRest && openBlend > 0.001) {
          f.bone.quaternion.copy(f.rest).slerp(f.openRest, openBlend);
        } else {
          f.bone.quaternion.copy(f.rest);
        }
        TMP_Q1.setFromAxisAngle(f.curlAxis, curl);
        f.bone.quaternion.multiply(TMP_Q1);
        if (splay !== 0) {
          TMP_Q1.setFromAxisAngle(f.backAxis, splay);
          f.bone.quaternion.multiply(TMP_Q1);
        }
      }
    }

    // 5b) Couple the mouse anchor to Mint's palm anchor so they follow each other mutually,
    // then run the anatomical 1-DOF hinge collision solver against the synced 3D mouse dome
    if (isMouseHandR && this.armR) {
      if (this.palmAnchorR && s.desk.syncMouseToPalmAnchor) {
        updateAncestorChainWorld(this.armR.hand, this.root);
        updateBoneMatrixWorldSelf(this.palmAnchorR);
        const couplingWeight = clamp((mousingBlend - 0.65) / 0.30, 0, 1);
        if (couplingWeight > 0.01) {
          s.desk.syncMouseToPalmAnchor(this.palmAnchorR.getWorldPosition(TMP_V1), couplingWeight);
        }
      }
      if (s.desk.resolveMouseCollision) {
        const openBlendR = clamp(Math.max(activeR, openPoseBlend, peekWaveR, cross), 0, 1);
        this.resolveRightHandMouseCollision(
          s.desk.resolveMouseCollision,
          openBlendR,
          this.mouseFingerCurlsR,
          this.mouseFingerSplaysR,
          mouseClickL,
          mouseClickR,
        );
      }
    }

    // 6) Secondary spring physics: world-space SpringBone hair & clothes + ZZZ-level 2D chest jiggle
    const safeDt = Math.max(dt, 1 / 120);
    const bodyAccelX = clamp((this.sBodyX.v - this.prevBodyVelX) / safeDt, -18, 18);
    const headYawAccel = clamp((this.sHeadYaw.v - this.prevHeadYawVel) / safeDt, -18, 18);
    this.prevBodyVelX = this.sBodyX.v;
    this.prevHeadYawVel = this.sHeadYaw.v;

    // Asymmetric typing/clicking impulses into the 2D breast springs + clothing (keep hair calm & weighted!)
    if (frame.pressL && !this.prevKeyPressL) {
      this.sBreastYR.v -= 2.4;
      this.sBreastYL.v -= 1.4;
      this.sBreastXR.v -= 1.1;
      this.sBreastXL.v -= 0.5;
      this.sTailWag.v -= 0.9;
      this.springSolver.addImpulse(-0.24, -0.34, 0.14, (g, _d, side) =>
        g === 'sleeve' && side < 0
          ? 1.5
          : g === 'chest' || g === 'tie'
            ? 1.15
            : g === 'ribbon' || g === 'skirt' || g === 'waist'
              ? 0.55
              : g === 'hairBack' || g === 'hairFront'
                ? 0.06
                : 0.25,
      );
    }
    if (frame.pressR && !this.prevKeyPressR) {
      this.sBreastYL.v -= 2.4;
      this.sBreastYR.v -= 1.4;
      this.sBreastXL.v += 1.1;
      this.sBreastXR.v += 0.5;
      this.sTailWag.v += 0.9;
      this.springSolver.addImpulse(0.24, -0.34, 0.14, (g, _d, side) =>
        g === 'sleeve' && side > 0
          ? 1.5
          : g === 'chest' || g === 'tie'
            ? 1.15
            : g === 'ribbon' || g === 'skirt' || g === 'waist'
              ? 0.55
              : g === 'hairBack' || g === 'hairFront'
                ? 0.06
                : 0.25,
      );
    }
    this.prevKeyPressL = frame.pressL;
    this.prevKeyPressR = frame.pressR;

    const earLag = this.sEarLag.step(-this.sHop.v * 0.14 - this.sHeadPitch.v * 0.12, dt);

    // Soft-body bust collision with BOTH forearms AND hands/palms (lifts chest upward with weighted ZZZ jiggle!)
    let forearmLiftL = 0;
    let forearmLiftR = 0;
    let forearmPushXL = 0;
    let forearmPushXR = 0;
    if (this.breastRigs.length > 0 && (this.armL || this.armR)) {
      if (this.armL) updateAncestorChainWorld(this.armL.hand, this.root);
      if (this.armR) updateAncestorChainWorld(this.armR.hand, this.root);
      const evalSegmentContact = (
        bustPos: THREE.Vector3,
        segA: THREE.Vector3,
        segB: THREE.Vector3,
        contactRadius: number,
      ): [number, number] => {
        this.tmpSeg.subVectors(segB, segA);
        const lenSq = this.tmpSeg.lengthSq();
        const tSeg =
          lenSq > 1e-8
            ? clamp(this.tmpDiff.subVectors(bustPos, segA).dot(this.tmpSeg) / lenSq, 0, 1)
            : 0;
        TMP_V1.copy(segA).addScaledVector(this.tmpSeg, tSeg);
        const dx = bustPos.x - TMP_V1.x;
        const dy = bustPos.y - TMP_V1.y;
        const dz = bustPos.z - TMP_V1.z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist >= contactRadius) return [0, 0];
        const pen = clamp((contactRadius - dist) / 0.12, 0, 1);
        // Smooth upward lift when forearm/hand presses underneath or against the lower bust
        const lift = dy > -0.06 ? pen * 1.15 : -pen * 0.18;
        const pushX = clamp(dx / Math.max(0.05, dist), -1, 1) * pen * 0.42;
        return [lift, pushX];
      };

      const evalBustArmContact = (bustPos: THREE.Vector3, arm: typeof this.armL): [number, number] => {
        if (!arm) return [0, 0];
        arm.fore.getWorldPosition(this.tmpForeA);
        arm.hand.getWorldPosition(this.tmpForeB);
        const [fl, fx] = evalSegmentContact(bustPos, this.tmpForeA, this.tmpForeB, 0.25);
        // Extend segment through the palm/knuckles so hands touching the chest also lift it cleanly
        TMP_V3.copy(this.tmpForeB).sub(this.tmpForeA);
        if (TMP_V3.lengthSq() > 1e-6) TMP_V3.normalize();
        else TMP_V3.set(0, 0, 1);
        TMP_V4.copy(this.tmpForeB).addScaledVector(TMP_V3, 0.16);
        const [hl, hx] = evalSegmentContact(bustPos, this.tmpForeB, TMP_V4, 0.26);
        return [Math.max(fl, hl), fx + hx * 0.75];
      };

      for (const br of this.breastRigs) {
        if (br.depth !== 0) continue;
        const bp = br.rig.bone.getWorldPosition(TMP_V2);
        bp.z += 0.065;
        const [l1, x1] = evalBustArmContact(bp, this.armL);
        const [l2, x2] = evalBustArmContact(bp, this.armR);
        if (br.side > 0) {
          forearmLiftL = Math.max(forearmLiftL, l1 + l2);
          forearmPushXL += x1 + x2;
        } else {
          forearmLiftR = Math.max(forearmLiftR, l1 + l2);
          forearmPushXR += x1 + x2;
        }
      }
    }

    // 2D independent soft-body chest springs (ZZZ-weighted vertical bounce + lateral sway)
    const breathLift = Math.sin(elapsed * 2.15 - 0.55) * 0.09 * (1 - sleep * 0.55);
    const happyBounce = Math.sin(elapsed * 7.5 - 0.4) * 0.22 * happy;
    const angryThrob = Math.sin(elapsed * 8.5 - 0.3) * 0.08 * cross;
    const baseChestTargetY = clamp(
      -this.sHop.v * 0.42 - this.sSquash.v * 0.34 + breathLift + happyBounce + angryThrob + scruffBob * 0.28,
      -0.85,
      0.85,
    );
    const baseChestTargetX = clamp(
      -bodyAccelX * 0.032 - this.sBodyX.v * 0.28 - headYawAccel * 0.014 + hipSway * 2.2 + frame.wobble * 0.26 + scruffSwing * 0.32,
      -0.75,
      0.75,
    );
    const breastYL = this.sBreastYL.step(clamp(baseChestTargetY + forearmLiftL, -0.85, 1.25), dt);
    const breastYR = this.sBreastYR.step(
      clamp(baseChestTargetY * 0.96 + forearmLiftR + Math.sin(elapsed * 2.15 - 0.75) * 0.025, -0.85, 1.25),
      dt,
    );
    const breastXL = this.sBreastXL.step(clamp(baseChestTargetX + forearmPushXL, -0.85, 0.85), dt);
    const breastXR = this.sBreastXR.step(clamp(baseChestTargetX * 0.96 + forearmPushXR, -0.85, 0.85), dt);

    // Weighted ZZZ-style chest secondary rotation (responsive upward lift on hand/forearm contact, zero uncanny translation)
    for (const br of this.breastRigs) {
      const by = br.side > 0 ? breastYL : breastYR;
      const bx = br.side > 0 ? breastXL : breastXR;
      const w = br.depth === 0 ? 0.52 : 0.92;
      applyBoneAngles(
        br.rig,
        clamp(by * 0.32 * w, -0.26, 0.38),
        clamp(bx * 0.12 * w, -0.12, 0.12),
        clamp(bx * 0.16 * w, -0.16, 0.16),
      );
    }

    const calmWind = 1 - sleep * 0.78;
    // Couple live bust bounce, hop/landing flare, and lateral body acceleration into Mint's clothing
    if (this.standShowBlend < 0.95) {
      const clothLive = 1 - this.standShowBlend;
      const chestVelY = (this.sBreastYL.v + this.sBreastYR.v) * 0.5;
      const chestVelX = (this.sBreastXL.v + this.sBreastXR.v) * 0.5;
      if (Math.abs(chestVelY) > 0.08 || Math.abs(chestVelX) > 0.08) {
        this.springSolver.addImpulse(
          clamp(chestVelX * 0.22, -0.8, 0.8) * dt * 10 * clothLive,
          clamp(chestVelY * 0.26, -0.9, 0.9) * dt * 10 * clothLive,
          clamp(Math.abs(chestVelY) * 0.08, 0, 0.4) * dt * 10 * clothLive,
          (g) => (g === 'chest' ? 1.0 : g === 'tie' ? 0.75 : 0),
        );
      }
      // Skirt/ribbon/waist flare on hops, landings, and lateral body/hip sway
      const hopFlareY = clamp(-this.sHop.v * 0.55 - this.sSquash.v * 0.35, -1.4, 1.4);
      const swayAccelX = clamp(-bodyAccelX * 0.045 + hipSway * 1.4, -1.2, 1.2);
      if (Math.abs(hopFlareY) > 0.05 || Math.abs(swayAccelX) > 0.05) {
        this.springSolver.addImpulse(
          swayAccelX * dt * 8 * clothLive,
          hopFlareY * dt * 8 * clothLive,
          Math.abs(hopFlareY) * 0.28 * dt * 8 * clothLive,
          (g) => (g === 'skirt' ? 1.0 : g === 'ribbon' ? 0.9 : g === 'waist' ? 1.15 : g === 'sleeve' ? 0.5 : 0),
        );
      }
    }
    if (scruff > 0.05) {
      this.springSolver.addImpulse(
        clamp(-dragVelX * 0.18 + scruffSwing * 0.25, -1.5, 1.5) * dt * 12,
        clamp(-dragVelY * 0.14, -1.2, 1.2) * dt * 12,
        0,
        (g, d) => (g === 'hairBack' ? (d <= 1 ? 0.18 : 0.48) : g === 'hairFront' ? (d === 0 ? 0 : 0.25) : 1.0),
      );
    }

    // 7) Expressive two-segment cat ears + fluffy ear tufts with periodic independent ear flicks & dream twitches!
    if (sleep < 0.2 && scruff < 0.2) {
      if (elapsed >= this.nextEarFlickAt) {
        this.earFlickAt = elapsed;
        this.earFlickSide = Math.random() < 0.5 ? 1 : -1;
        this.nextEarFlickAt = elapsed + (thinking > 0.3 ? 1.8 + Math.random() * 2.4 : 2.6 + Math.random() * 4.2);
      }
    } else if (sleep > 0.7 && scruff < 0.2) {
      // Adorable occasional dream ear-twitch while Mint naps
      if (elapsed >= this.nextDreamTwitchAt) {
        this.dreamTwitchAt = elapsed;
        this.dreamTwitchSide = Math.random() < 0.5 ? 1 : -1;
        this.nextDreamTwitchAt = elapsed + 4.8 + Math.random() * 4.5;
      }
    }
    let flickL = 0;
    let flickR = 0;
    const flickAge = elapsed - this.earFlickAt;
    if (flickAge >= 0 && flickAge < 0.34) {
      const u = flickAge / 0.34;
      const env = Math.sin(Math.PI * u) * Math.sin(Math.PI * u * 2.0);
      if (this.earFlickSide > 0) flickL = env * 0.24;
      else flickR = env * 0.24;
    }
    const dreamAge = elapsed - this.dreamTwitchAt;
    if (dreamAge >= 0 && dreamAge < 0.28 && sleep > 0.5) {
      const u = dreamAge / 0.28;
      const env = Math.sin(Math.PI * u) * Math.sin(Math.PI * u * 2.0) * sleep;
      if (this.dreamTwitchSide > 0) flickL += env * 0.14;
      else flickR += env * 0.14;
    }

    const peekHover = (s.peekHover ?? 0) * peek;
    const earDroop =
      -sleep * 0.40 -
      drowsy * 0.14 -
      scruff * 0.16 -
      boop * 0.22 -
      cross * 0.34 +
      curious * 0.18 +
      peek * 0.14 +
      peekHover * 0.10 +
      happy * 0.12 +
      earLag * 0.35;
    const earIdleL =
      Math.sin(elapsed * 2.15) * 0.038 * idleLife +
      Math.sin(elapsed * 8.5) * 0.065 * Math.max(s.petEnergy, happy, chin, peekHover * 0.7);
    const earIdleR =
      Math.cos(elapsed * 1.95 + 0.7) * 0.038 * idleLife +
      Math.cos(elapsed * 8.5) * 0.065 * Math.max(s.petEnergy, happy, chin, peekHover * 0.7);

    // Asymmetric curious cat-ear tilt while thinking (one ear perked up, one angled thoughtfully back/out)
    const thinkEarL = (0.14 + Math.sin(elapsed * 1.3) * 0.035) * thinking;
    const thinkEarR = (-0.12 + Math.cos(elapsed * 1.1) * 0.03) * thinking;

    const earAngleL = earDroop + earIdleL + flickL + thinkEarL;
    const earAngleR = earDroop + earIdleR + flickR + thinkEarR;
    applyBoneAngles(this.earL1, earAngleL * 0.35, cross * -0.24 - sleep * 0.12 + thinking * 0.10, earAngleL);
    applyBoneAngles(this.earL2, earAngleL * 0.45, 0, earAngleL * 0.65);
    applyBoneAngles(this.earR1, earAngleR * 0.35, cross * 0.24 + sleep * 0.12 + thinking * 0.16, -earAngleR);
    applyBoneAngles(this.earR2, earAngleR * 0.45, 0, -earAngleR * 0.65);

    const tuftL = earAngleL * 0.55 + Math.sin(elapsed * 2.6) * 0.03 * calmWind;
    const tuftR = earAngleR * 0.55 + Math.cos(elapsed * 2.4) * 0.03 * calmWind;
    applyBoneAngles(this.earTuftL1, tuftL * 0.3, 0, tuftL);
    applyBoneAngles(this.earTuftL2, tuftL * 0.4, 0, tuftL * 0.7);
    applyBoneAngles(this.earTuftR1, tuftR * 0.3, 0, -tuftR);
    applyBoneAngles(this.earTuftR2, tuftR * 0.4, 0, -tuftR * 0.7);

    // 8) Crossfade ALL non-tail body/hair/ribbon/sleeve/chest/skirt/waist/twist bones seamlessly with Mint's NTE dance loop!
    // Executed BEFORE the tail solver so the tail's pelvis anchor & arm-avoidance capsules see live dancing positions.
    const standBlend = this.standShowBlend;
    let handCleared = false;
    if (standBlend > 0.001 && this.nteBones.length > 0) {
      for (let i = 0; i < this.nteBones.length; i++) {
        const entry = this.nteBones[i];
        if (entry.isTail) continue;
        if (standBlend >= 0.996) {
          entry.bone.quaternion.copy(entry.nteQuat);
          if (entry.hasPosTrack) entry.bone.position.copy(entry.ntePos);
        } else {
          entry.bone.quaternion.slerp(entry.nteQuat, standBlend);
          if (entry.hasPosTrack) entry.bone.position.lerp(entry.ntePos, standBlend);
        }
      }

      // Layer spring-smoothed live cursor gaze onto neck & head so Mint glances warmly at the user while dancing
      const gazeYaw = clamp(this.sHeadYaw.x * 0.60, -0.17, 0.17) * standBlend;
      const gazePitch = clamp(this.sHeadPitch.x * 0.55, -0.12, 0.12) * standBlend;
      if (this.neckRig && (Math.abs(gazeYaw) > 1e-4 || Math.abs(gazePitch) > 1e-4)) {
        TMP_Q1.setFromAxisAngle(this.neckRig.axisPitchFwd, gazePitch * 0.35);
        TMP_Q2.setFromAxisAngle(this.neckRig.axisYaw, gazeYaw * 0.35);
        this.neckRig.bone.quaternion.multiply(TMP_Q1).multiply(TMP_Q2);
      }
      if (this.headBone && (Math.abs(gazeYaw) > 1e-4 || Math.abs(gazePitch) > 1e-4)) {
        TMP_Q1.setFromAxisAngle(this.headBone.axisPitchFwd, gazePitch * 0.65);
        TMP_Q2.setFromAxisAngle(this.headBone.axisYaw, gazeYaw * 0.65);
        this.headBone.bone.quaternion.multiply(TMP_Q1).multiply(TMP_Q2);
      }

      // Keep dancing hands cleanly above keycaps during the brief low sweep around t=4.3s
      if (standBlend > 0.20) {
        handCleared = this.applyDeskHandClearance(s);
      }
    }

    // 9) Silky 9-bone forward-kinematics travelling-wave cat tail (ALWAYS visibly curved beside her right hip,
    // swishing playfully with her dance & smoothly sweeping onto tail keys with ZERO teleporting!)
    if (this.tailRigs.length > 0) {

    const tailTargetWag = clamp(
      -this.sBodyX.v * 0.35 + scruffSwing * 0.65 - dragVelX * 0.12 + hipSway * 2.4,
      -0.85,
      0.85,
    );
    const tailTargetLift = clamp(
      happy * 0.42 +
        chin * 0.28 +
        boop * 0.35 +
        tailPoke * 0.55 +
        curious * 0.32 +
        thinking * 0.14 -
        drowsy * 0.22 -
        peek * 0.45 -
        Math.max(0, peekSlip) * 0.25 -
        this.sHop.v * 0.14,
      -0.85,
      0.85,
    );
    const tailWag = this.sTailWag.step(tailTargetWag, dt);
    const tailLift = this.sTailLift.step(tailTargetLift, dt);

    const baseFreq = mix(2.2, 6.8, clamp(Math.max(cross, happy * 0.65), 0, 1));
    const waveFreq = mix(mix(baseFreq, 1.35, thinking), 0.85, sleep);
    // Strictly incremental phase accumulators so frequency transitions (entering sleep, angry, happy, thinking)
    // NEVER slew `elapsed * waveFreq` and whip the tail back and forth!
    this.tailWavePhase = (this.tailWavePhase + dt * waveFreq) % (Math.PI * 2);
    this.tailLiftPhase = (this.tailLiftPhase + dt * waveFreq * 0.75) % (Math.PI * 2);
    const waveAmp =
      (0.065 + happy * 0.06 + chin * 0.04 + cross * 0.08 + thinking * 0.055) *
      (1 - sleep * 0.78) *
      (1 - peek * 0.55);
    const nTail = this.tailRigs.length;
    for (let i = 0; i < nTail; i++) {
      // Restore rest bone positions before idle/sleep/stretch-strike so tail length never drifts
      if (this.tailRestPos[i]) {
        this.tailRigs[i].bone.position.copy(this.tailRestPos[i]);
      }
      const u = i / Math.max(1, nTail - 1);
      // Smooth phase-delayed travelling wave propagating from base (0) to tip (1)
      const phase = this.tailWavePhase - i * 0.44;
      const liftPhase = this.tailLiftPhase - i * 0.33;
      // During peek, gently tuck & curve the tail backward behind her off-screen side instead of poking straight out!
      const peekTuckYaw = peek * (-0.16 - u * 0.08) * s.peekSign;
      const peekTuckLift = peek * (-0.14 - u * 0.06);
      const peekTuckCurl = peek * (0.12 + u * 0.10) * s.peekSign;
      // During thinking, add an expressive cat-like thoughtful tip curl
      const thinkTipCurl = thinking * Math.sin(elapsed * 1.35 - i * 0.35) * u * 0.09;

      const swaySeg =
        Math.sin(phase) * waveAmp * (0.45 + u * 0.95) +
        tailWag * (0.04 + u * 0.075) +
        peekTuckYaw;
      const liftSeg =
        Math.cos(liftPhase) * waveAmp * 0.45 * (0.35 + u * 0.75) +
        tailLift * (0.055 + u * 0.045) +
        curious * u * 0.06 +
        peekTuckLift;
      const curlZ =
        Math.sin(phase - 0.6) * waveAmp * 0.55 * (0.3 + u * 0.85) +
        peekTuckCurl +
        thinkTipCurl;
      applyBoneAngles(this.tailRigs[i], -liftSeg, swaySeg, curlZ);
    }

    // 8a) World-space standing inemuri sleeping tail drape: hang low behind her legs with a slow pendulum sway
    if (sleep > 0.004 && nTail >= 2 && this.tailTotalLen > 1e-4 && peek < 0.1 && scruff < 0.1) {
      updateAncestorChainWorld(this.tailRigs[0].bone, this.root);
      const P0 = this.tailRigs[0].bone.getWorldPosition(TMP_TAIL_P0);
      const groundFloorY = this.basePos.y + 0.06;
      const len = this.tailTotalLen;
      const slowPendulum = Math.sin(elapsed * 0.95) * 0.055 * sleep;

      // Hang low and relaxed behind her legs with a gentle downward curve and slow pendulum sway
      TMP_TAIL_C1.set(
        P0.x + len * 0.16 + slowPendulum * 0.35,
        Math.max(groundFloorY, P0.y - len * 0.28),
        P0.z - len * 0.24,
      );
      TMP_TAIL_C2.set(
        P0.x + len * 0.28 + slowPendulum * 0.75,
        Math.max(groundFloorY, P0.y - len * 0.62),
        P0.z - len * 0.28,
      );
      TMP_TAIL_P3.set(
        P0.x + len * 0.34 + slowPendulum,
        Math.max(groundFloorY, P0.y - len * 0.82),
        P0.z - len * 0.18,
      );

      TAIL_ARC_CUM[0] = 0;
      for (let k = 0; k <= TAIL_ARC_SAMPLES; k++) {
        const u = k / TAIL_ARC_SAMPLES;
        const pt = evalCubicBezier(P0, TMP_TAIL_C1, TMP_TAIL_C2, TMP_TAIL_P3, u, TAIL_ARC_PTS[k]);
        if (k > 0 && pt.y < groundFloorY) {
          pt.y = groundFloorY;
        }
        if (k > 0) {
          TAIL_ARC_CUM[k] = TAIL_ARC_CUM[k - 1] + pt.distanceTo(TAIL_ARC_PTS[k - 1]);
        }
      }
      const sleepArcTotal = TAIL_ARC_CUM[TAIL_ARC_SAMPLES];
      const sampleSleepAt = (dist: number, out: THREE.Vector3): THREE.Vector3 => {
        if (dist <= 0) return out.copy(TAIL_ARC_PTS[0]);
        if (dist >= sleepArcTotal) {
          const dir = TMP_V5.copy(TMP_TAIL_P3).sub(TAIL_ARC_PTS[TAIL_ARC_SAMPLES - 1]).normalize();
          return out.copy(TAIL_ARC_PTS[TAIL_ARC_SAMPLES]).addScaledVector(dir, dist - sleepArcTotal);
        }
        for (let k = 1; k <= TAIL_ARC_SAMPLES; k++) {
          if (TAIL_ARC_CUM[k] >= dist) {
            const span = Math.max(1e-6, TAIL_ARC_CUM[k] - TAIL_ARC_CUM[k - 1]);
            const f = (dist - TAIL_ARC_CUM[k - 1]) / span;
            return out.lerpVectors(TAIL_ARC_PTS[k - 1], TAIL_ARC_PTS[k], f);
          }
        }
        return out.copy(TMP_TAIL_P3);
      };

      let cumLen = 0;
      for (let i = 0; i < nTail - 1; i++) {
        const segLen = this.tailSegLens[i] ?? 0.1;
        const targetA = sampleSleepAt(cumLen, TMP_V1);
        const targetB = sampleSleepAt(cumLen + segLen, TMP_V2);
        cumLen += segLen;
        const targetDir = targetB.sub(targetA);
        if (targetDir.lengthSq() < 1e-10) continue;
        targetDir.normalize();

        const b0 = this.tailRigs[i].bone;
        const b1 = this.tailRigs[i + 1].bone;
        updateBoneMatrixWorldSelf(b0);
        updateBoneMatrixWorldSelf(b1);
        const p0 = b0.getWorldPosition(TMP_V3);
        const p1 = b1.getWorldPosition(TMP_V4);
        const curDir = p1.sub(p0);
        if (curDir.lengthSq() < 1e-10) continue;
        curDir.normalize();

        if (sleep >= 0.995) {
          swingBoneWorld(b0, curDir, targetDir, b1);
        } else {
          const fullDelta = TMP_Q1.setFromUnitVectors(curDir, targetDir);
          const blendedDelta = TMP_Q2.identity().slerp(fullDelta, sleep);
          const boneWorld = b0.getWorldQuaternion(TMP_Q3);
          const parentWorld = b0.parent ? b0.parent.getWorldQuaternion(TMP_Q1) : TMP_Q1.identity();
          b0.quaternion.copy(parentWorld.invert().multiply(blendedDelta.multiply(boneWorld)));
          updateBoneMatrixWorldSelf(b0);
          updateBoneMatrixWorldSelf(b1);
        }
      }
    }

    // 8b) Third input node: aim the 9-bone cat tail smoothly onto tail keys or gamepad tail target
    // Auto-release stale tailSlot.down if a system shortcut (e.g. Win+Shift+S, Alt+Tab, Esc/Fn) swallowed WM_KEYUP
    if (this.tailSlot.down && elapsed - this.tailSlot.lastActive > 1.8) {
      this.tailSlot.down = false;
    }
    let tailTarget: THREE.Vector3 | null = null;
    let tailPressed = false;
    const disableTailTarget = privacy > 0.3 || peek > 0.08 || scruff > 0.15 || sleep > 0.15;
    if (disableTailTarget) {
      this.tailSlot.down = false;
    } else {
      if (s.device === 'gamepad') {
        const gp = s.desk.gamepadLimbTargets(this.gpL, this.gpR, this.gpTail);
        // Only reach tail onto screen-right controller controls so tail never clips across her left arm/body
        if (gp.tailActive && this.gpTail.x >= this.basePos.x - 0.08) {
          tailTarget = this.gpTail;
          tailPressed = true;
        }
      } else if (this.hasSlotActive(this.tailSlot, elapsed, 0.42) && this.tailSlot.keyId) {
        tailTarget = s.desk.keyTopWorld(this.tailSlot.keyId, this.tmpTailTarget);
        tailPressed = this.tailSlot.down;
      }
    }

    const tailStrikeAmt = clamp(this.sTailStrike.step(tailTarget !== null ? 1 : 0, dt), 0, 1);
    const tailPressAmt = clamp(this.sTailPress.step(tailPressed ? 1 : 0, dt), 0, 1);
    if (tailTarget !== null) {
      if (!this.tailTipInitialized) {
        updateAncestorChainWorld(this.tailRigs[nTail - 1].bone, this.root);
        this.tailTipSpring.x.copy(this.tailRigs[nTail - 1].bone.getWorldPosition(TMP_V1));
        this.tailTipSpring.v.set(0, 0, 0);
        this.tailTipInitialized = true;
      }
      this.tailTipSpring.step(tailTarget, dt);
    } else if (tailStrikeAmt < 0.015) {
      // Continuously track live idle tail tip when not striking so the next tail keystroke glides smoothly from here with ZERO teleporting!
      updateAncestorChainWorld(this.tailRigs[nTail - 1].bone, this.root);
      this.tailTipSpring.x.copy(this.tailRigs[nTail - 1].bone.getWorldPosition(TMP_V1));
      this.tailTipSpring.v.set(0, 0, 0);
      this.tailTipInitialized = true;
    } else {
      // Smoothly glide tip back toward live idle tail position as tailStrikeAmt relaxes to 0
      updateAncestorChainWorld(this.tailRigs[nTail - 1].bone, this.root);
      const idleTip = this.tailRigs[nTail - 1].bone.getWorldPosition(TMP_V1);
      this.tailTipSpring.step(idleTip, dt);
    }

    if (tailStrikeAmt > 0.004 && nTail >= 2 && this.tailTotalLen > 1e-4) {
      updateAncestorChainWorld(this.tailRigs[0].bone, this.root);
      const P0 = this.tailRigs[0].bone.getWorldPosition(TMP_TAIL_P0);
      const tip = this.tailTipSpring.x;
      const P3 = TMP_TAIL_P3.set(
        tip.x,
        tip.y + mix(0.055, 0.004, tailPressAmt),
        tip.z,
      );

      // Snapshot live torso & arm world positions + keyboard top height for body/arm-wrapping collision avoidance
      const hasArmL = this.armL !== null;
      const hasArmR = this.armR !== null;
      if (this.armL) {
        updateAncestorChainWorld(this.armL.hand, this.root);
        this.armL.upper.getWorldPosition(TMP_TAIL_UPPER_L);
        this.armL.fore.getWorldPosition(TMP_TAIL_FORE_L);
        this.armL.hand.getWorldPosition(TMP_TAIL_HAND_L);
      }
      if (this.armR) {
        updateAncestorChainWorld(this.armR.hand, this.root);
        this.armR.upper.getWorldPosition(TMP_TAIL_UPPER_R);
        this.armR.fore.getWorldPosition(TMP_TAIL_FORE_R);
        this.armR.hand.getWorldPosition(TMP_TAIL_HAND_R);
      }
      const hasTorso = this.pelvisRig !== null && this.spineUpperRig !== null;
      if (this.pelvisRig && this.spineUpperRig) {
        updateAncestorChainWorld(this.spineUpperRig.bone, this.root);
        this.pelvisRig.bone.getWorldPosition(TMP_TAIL_PELVIS);
        this.spineUpperRig.bone.getWorldPosition(TMP_TAIL_CHEST);
      }
      // Snapshot live bust & sternum collider spheres (matching Mint's chest + ruffle volume)
      let hasTailBustL = false;
      let hasTailBustR = false;
      for (const br of this.breastRigs) {
        if (br.depth !== 0) continue;
        updateAncestorChainWorld(br.rig.bone, this.root);
        if (br.side > 0) {
          br.rig.bone.getWorldPosition(this.tmpBustL);
          this.tmpBustL.z += 0.06;
          hasTailBustL = true;
        } else {
          br.rig.bone.getWorldPosition(this.tmpBustR);
          this.tmpBustR.z += 0.06;
          hasTailBustR = true;
        }
      }
      const hasTailChest = this.chestColliderBone !== null;
      if (this.chestColliderBone) {
        updateAncestorChainWorld(this.chestColliderBone, this.root);
        this.chestColliderBone.getWorldPosition(this.tmpChestCenter);
        this.tmpChestCenter.y += 0.03;
        this.tmpChestCenter.z += 0.06;
      }
      const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
      const keyCenterZ = (s.restLeft.z + s.restRight.z) * 0.5;
      const keyMinZ = keyCenterZ - 0.56;
      const keyMaxZ = keyCenterZ + 0.58;
      // Sweep around whichever hip is closer to the target key (+X viewer-right for right/center keys, -X for far-left keys)
      const sweepSign = P3.x < P0.x - 0.14 ? -1 : 1;

      const pushOutChestSphere = (
        pt: THREE.Vector3,
        center: THREE.Vector3,
        radius: number,
        weight: number,
      ): void => {
        const dx = pt.x - center.x;
        const dy = pt.y - center.y;
        const dz = pt.z - center.z;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < radius * radius) {
          const d = Math.sqrt(Math.max(1e-8, dSq));
          const push = (radius - d) * weight;
          // Push smoothly outward on the sweep side & forward (+Z) / slightly under bust so tail wraps cleanly around chest
          const outX = dx * sweepSign >= 0.02 ? dx / d : sweepSign * 0.72;
          const outY = dy < 0.02 ? Math.min(-0.25, dy / d) : dy / d * 0.35;
          const outZ = Math.max(0.55, dz / d);
          const inv = 1 / Math.hypot(outX, outY, outZ);
          pt.x += outX * inv * push * 1.05;
          pt.y += outY * inv * push * 0.90;
          pt.z += outZ * inv * push * 1.05;
        }
      };

      const pushOutCapsule = (
        pt: THREE.Vector3,
        a: THREE.Vector3,
        b: THREE.Vector3,
        radius: number,
        weight: number,
        mode: 'torso' | 'upperArm' | 'forearm',
        sideSign: number,
      ): void => {
        TMP_TAIL_SEG.subVectors(b, a);
        const lenSq = TMP_TAIL_SEG.lengthSq();
        const tSeg = lenSq > 1e-10 ? clamp(TMP_TAIL_DIFF.subVectors(pt, a).dot(TMP_TAIL_SEG) / lenSq, 0, 1) : 0;
        const cx = a.x + TMP_TAIL_SEG.x * tSeg;
        const cy = a.y + TMP_TAIL_SEG.y * tSeg;
        const cz = a.z + TMP_TAIL_SEG.z * tSeg;
        const dx = pt.x - cx;
        const dy = pt.y - cy;
        const dz = pt.z - cz;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < radius * radius) {
          const d = Math.sqrt(Math.max(1e-8, dSq));
          const push = (radius - d) * weight;
          if (mode === 'torso') {
            // Wrap smoothly around the outside of her waist/torso on the sweep side
            const outX = dx * sweepSign >= 0.02 ? dx / d : sweepSign * 0.85;
            const outZ = dz >= 0 ? Math.max(0.25, dz / d) : Math.min(-0.15, dz / d);
            pt.x += outX * push * 1.05;
            pt.z += outZ * push * 0.65;
          } else if (mode === 'upperArm') {
            // Always push OUTWARD (away from shoulder/bicep) & slightly DOWN/BACK — never UP into the ruffled sleeve!
            const outX = dx * sideSign >= 0.02 ? dx / d : sideSign * 0.85;
            const outY = Math.min(-0.25, dy / d);
            const outZ = dz / d * 0.40;
            const inv = 1 / Math.hypot(outX, outY, outZ);
            pt.x += outX * inv * push * 1.10;
            pt.y += outY * inv * push * 0.90;
            pt.z += outZ * inv * push * 0.60;
          } else {
            // Forearm/wrist: wrap cleanly AROUND the outside or OVER the forearm depending on approach
            const outX = dx * sideSign >= 0.02 ? dx / d : sideSign * 0.65;
            const outY = dy >= 0 ? Math.max(0.45, dy / d) : Math.min(-0.30, dy / d);
            const outZ = dz >= 0 ? Math.max(0.35, dz / d) : dz / d * 0.45;
            const inv = 1 / Math.hypot(outX, outY, outZ);
            pt.x += outX * inv * push * 0.95;
            pt.y += outY * inv * push * 0.80;
            pt.z += outZ * inv * push * 0.80;
          }
        }
      };

      const pushOutSleeveSphere = (
        pt: THREE.Vector3,
        center: THREE.Vector3,
        radius: number,
        sideSign: number,
        weight: number,
      ): void => {
        const dx = pt.x - center.x;
        const dy = pt.y - center.y;
        const dz = pt.z - center.z;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < radius * radius) {
          const d = Math.sqrt(Math.max(1e-8, dSq));
          const push = (radius - d) * weight;
          // Push smoothly OUTWARD (away from shoulder) and DOWNWARD (under the ruffled sleeve) so tail never clips clothes
          const outX = dx * sideSign >= 0.02 ? dx / d : sideSign * 0.75;
          const outY = Math.min(-0.45, dy / d);
          const outZ = dz / d * 0.35;
          const inv = 1 / Math.hypot(outX, outY, outZ);
          pt.x += outX * inv * push * 1.05;
          pt.y += outY * inv * push * 1.05;
          pt.z += outZ * inv * push * 0.65;
        }
      };

      // Live outer X bound of whichever arm is on the sweep side so C1/C2 always route OUTSIDE her elbow & bicep!
      const sweepArmOuterX =
        sweepSign > 0
          ? hasArmL
            ? Math.max(TMP_TAIL_UPPER_L.x, TMP_TAIL_FORE_L.x, TMP_TAIL_HAND_L.x)
            : P0.x + 0.40
          : hasArmR
            ? Math.min(TMP_TAIL_UPPER_R.x, TMP_TAIL_FORE_R.x, TMP_TAIL_HAND_R.x)
            : P0.x - 0.40;

      const buildControls = (slack: number): void => {
        // Sweep wide OUTSIDE her live elbow/bicep at waist/hip height (expand slack OUTWARD +-X and BACKWARD -Z)
        const hipClearX =
          sweepSign > 0
            ? Math.max(P0.x + 0.62, sweepArmOuterX + 0.24, P3.x + 0.20)
            : Math.min(P0.x - 0.62, sweepArmOuterX - 0.24, P3.x - 0.20);
        TMP_TAIL_C1.set(
          hipClearX + sweepSign * slack * 0.34,
          Math.max(P0.y + 0.02, P3.y - 0.06) - slack * 0.06,
          P0.z - 0.22 - slack * 0.24,
        );
        TMP_TAIL_C2.set(
          (sweepSign > 0 ? Math.max(hipClearX - 0.02, P3.x + 0.14) : Math.min(hipClearX + 0.02, P3.x - 0.14)) +
            sweepSign * slack * 0.22,
          P3.y + 0.12 + slack * 0.02 - tailPressAmt * 0.03,
          Math.max(P0.z + 0.34, P3.z - 0.08),
        );
      };

      const applyTailCollisions = (): void => {
        for (let k = 1; k < TAIL_ARC_SAMPLES; k++) {
          const u = k / TAIL_ARC_SAMPLES;
          const pt = TAIL_ARC_PTS[k];
          // Smoothly taper collision avoidance right near the very tip (u > 0.88) so P3 lands flush on the key
          const tipClear = clamp((1 - u) / 0.14, 0, 1);
          if (hasTorso) {
            pushOutCapsule(pt, TMP_TAIL_PELVIS, TMP_TAIL_CHEST, 0.28, tipClear, 'torso', sweepSign);
          }
          if (hasTailBustL) {
            pushOutChestSphere(pt, this.tmpBustL, 0.24, tipClear);
          }
          if (hasTailBustR) {
            pushOutChestSphere(pt, this.tmpBustR, 0.24, tipClear);
          }
          if (hasTailChest) {
            pushOutChestSphere(pt, this.tmpChestCenter, 0.28, tipClear);
          }
          if (hasArmL) {
            pushOutCapsule(pt, TMP_TAIL_UPPER_L, TMP_TAIL_FORE_L, 0.20, tipClear, 'upperArm', 1);
            pushOutCapsule(pt, TMP_TAIL_FORE_L, TMP_TAIL_HAND_L, 0.18, tipClear, 'forearm', 1);
            pushOutSleeveSphere(pt, TMP_TAIL_UPPER_L, 0.27, 1, tipClear);
          }
          if (hasArmR) {
            pushOutCapsule(pt, TMP_TAIL_UPPER_R, TMP_TAIL_FORE_R, 0.20, tipClear, 'upperArm', -1);
            pushOutCapsule(pt, TMP_TAIL_FORE_R, TMP_TAIL_HAND_R, 0.18, tipClear, 'forearm', -1);
            pushOutSleeveSphere(pt, TMP_TAIL_UPPER_R, 0.27, -1, tipClear);
          }
          // Keep intermediate tail body cleanly above the keyboard surface
          if (pt.z >= keyMinZ && pt.z <= keyMaxZ) {
            const minTailY = keyTopY + 0.095 * tipClear;
            if (pt.y < minTailY) {
              pt.y = minTailY;
            }
          }
        }
      };

      const measureArc = (slack: number): number => {
        buildControls(slack);
        for (let k = 0; k <= TAIL_ARC_SAMPLES; k++) {
          evalCubicBezier(P0, TMP_TAIL_C1, TMP_TAIL_C2, P3, k / TAIL_ARC_SAMPLES, TAIL_ARC_PTS[k]);
        }
        applyTailCollisions();
        // Smooth wrap curve (2 lightweight Laplacian passes) then re-enforce collisions so wraps around body/arms stay silky
        for (let pass = 0; pass < 2; pass++) {
          for (let k = 1; k < TAIL_ARC_SAMPLES; k++) {
            const prev = TAIL_ARC_PTS[k - 1];
            const cur = TAIL_ARC_PTS[k];
            const next = TAIL_ARC_PTS[k + 1];
            cur.set(
              cur.x * 0.5 + (prev.x + next.x) * 0.25,
              cur.y * 0.5 + (prev.y + next.y) * 0.25,
              cur.z * 0.5 + (prev.z + next.z) * 0.25,
            );
          }
          applyTailCollisions();
        }
        TAIL_ARC_CUM[0] = 0;
        for (let k = 1; k <= TAIL_ARC_SAMPLES; k++) {
          TAIL_ARC_CUM[k] = TAIL_ARC_CUM[k - 1] + TAIL_ARC_PTS[k].distanceTo(TAIL_ARC_PTS[k - 1]);
        }
        return TAIL_ARC_CUM[TAIL_ARC_SAMPLES];
      };

      // Binary search slack so the Bezier arc length matches tailTotalLen; if the key is farther than rest length,
      // keep slack=0 and stretch tail segment spacing smoothly (no thickness bloat!) so her tail reaches ANY key!
      let chosenSlack = 0;
      if (measureArc(0) < this.tailTotalLen) {
        let lo = 0;
        let hi = 1.8;
        for (let it = 0; it < 7; it++) {
          const mid = (lo + hi) * 0.5;
          if (measureArc(mid) < this.tailTotalLen) lo = mid;
          else hi = mid;
        }
        chosenSlack = (lo + hi) * 0.5;
      }
      const arcTotal = measureArc(chosenSlack);
      const rawStretch = arcTotal > this.tailTotalLen ? clamp(arcTotal / this.tailTotalLen, 1.0, 2.8) : 1.0;
      const effStretch = mix(1.0, rawStretch, tailStrikeAmt);
      if (effStretch > 1.001) {
        for (let i = 1; i < nTail; i++) {
          if (this.tailRestPos[i]) {
            this.tailRigs[i].bone.position.copy(this.tailRestPos[i]).multiplyScalar(effStretch);
          }
        }
      }
      const sampleAt = (dist: number, out: THREE.Vector3): THREE.Vector3 => {
        if (dist <= 0) return out.copy(TAIL_ARC_PTS[0]);
        if (dist >= arcTotal) {
          const dir = TMP_V5.copy(P3).sub(TAIL_ARC_PTS[TAIL_ARC_SAMPLES - 1]).normalize();
          return out.copy(TAIL_ARC_PTS[TAIL_ARC_SAMPLES]).addScaledVector(dir, dist - arcTotal);
        }
        for (let k = 1; k <= TAIL_ARC_SAMPLES; k++) {
          if (TAIL_ARC_CUM[k] >= dist) {
            const span = Math.max(1e-6, TAIL_ARC_CUM[k] - TAIL_ARC_CUM[k - 1]);
            const f = (dist - TAIL_ARC_CUM[k - 1]) / span;
            return out.lerpVectors(TAIL_ARC_PTS[k - 1], TAIL_ARC_PTS[k], f);
          }
        }
        return out.copy(P3);
      };

      let cumLen = 0;
      for (let i = 0; i < nTail - 1; i++) {
        const segLen = (this.tailSegLens[i] ?? 0.1) * effStretch;
        const targetA = sampleAt(cumLen, TMP_V1);
        const targetB = sampleAt(cumLen + segLen, TMP_V2);
        cumLen += segLen;
        const targetDir = targetB.sub(targetA);
        if (targetDir.lengthSq() < 1e-10) continue;
        targetDir.normalize();

        const b0 = this.tailRigs[i].bone;
        const b1 = this.tailRigs[i + 1].bone;
        updateBoneMatrixWorldSelf(b0);
        updateBoneMatrixWorldSelf(b1);
        const p0 = b0.getWorldPosition(TMP_V3);
        const p1 = b1.getWorldPosition(TMP_V4);
        const curDir = p1.sub(p0);
        if (curDir.lengthSq() < 1e-10) continue;
        curDir.normalize();

        // Commit quickly to the collision-free outer wrap so rapid key spamming never lingers halfway through her arm!
        const tailPoseBlend = clamp(tailStrikeAmt * 2.2, 0, 1);
        if (tailPoseBlend >= 0.995) {
          swingBoneWorld(b0, curDir, targetDir, b1);
        } else {
          const fullDelta = TMP_Q1.setFromUnitVectors(curDir, targetDir);
          const blendedDelta = TMP_Q2.identity().slerp(fullDelta, tailPoseBlend);
          const boneWorld = b0.getWorldQuaternion(TMP_Q3);
          const parentWorld = b0.parent ? b0.parent.getWorldQuaternion(TMP_Q1) : TMP_Q1.identity();
          b0.quaternion.copy(parentWorld.invert().multiply(blendedDelta.multiply(boneWorld)));
          updateBoneMatrixWorldSelf(b0);
          updateBoneMatrixWorldSelf(b1);
        }
      }
    }
    }

    // 10) Solve ALL anatomical twist & corrective bones (UpperArm/ForeArm/Thigh/Calf Twist+Twist1,
    // elbowAvg/Push, kneeAvg/Push): at standBlend = 1 NTE's exact baked twist/correctives apply (0° error);
    // at standBlend < 1 (or if desk-clearance lifted an arm) our verified swing-twist solver runs cleanly!
    this.solveCorrectiveAndTwistBones(handCleared ? Math.max(1 - standBlend, 0.85) : 1 - standBlend);

    // 11) Update live keyboard+mouse collider bounds and step world-space SpringBone physics.
    // Pass `standBlend` as `clipDriven` so during the NTE dance loop SpringBone uses the live NTE pose
    // as its rest target (ZERO physics fighting!) while keeping 100% of head/torso/arm/hand/tail/desk colliders active!
    if (this.deskBoxCollider) {
      const mW = s.desk.mouseTopWorld(this.tmpMouseTarget);
      const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
      const keyCenterZ = (s.restLeft.z + s.restRight.z) * 0.5;
      this.deskBoxCollider.minX = Math.min(mW.x - 0.32, s.restLeft.x - 1.15);
      this.deskBoxCollider.maxX = Math.max(s.restRight.x + 1.45, 2.0);
      this.deskBoxCollider.minY = keyTopY - 1.4;
      this.deskBoxCollider.maxY = keyTopY + 0.06;
      this.deskBoxCollider.minZ = keyCenterZ - 0.56;
      this.deskBoxCollider.maxZ = keyCenterZ + 0.62;
    }
    this.root.updateMatrixWorld(true);
    this.springSolver.update(dt, elapsed, calmWind, standBlend);

    // 12) Keep FX anchor (anger mark, Zzz, dizzy stars, agent bubbles) locked onto her final animated head position
    if (this.headBone) {
      updateAncestorChainWorld(this.headBone.bone, this.root);
      const headW = this.headBone.bone.getWorldPosition(TMP_V1);
      const rootQ = this.root.getWorldQuaternion(TMP_Q1);
      headW.add(TMP_V2.set(0, 0.22, 0.04).applyQuaternion(rootQ));
      this.root.worldToLocal(headW);
      this.fxAnchor.position.copy(headW);
      this.fxAnchor.quaternion.identity();
      updateBoneMatrixWorldSelf(this.fxAnchor);
    }
  }

  /**
   * Apply a reference-sheet anime hand pose directly to Mint's 15-joint finger rig
   * (progressive index->pinky cascade, middle+ring pairing, graceful outer splay & opposed thumb).
   */
  private applyExternalHandPose(
    joints: readonly FingerJoint[],
    handSign: 1 | -1,
    preset: 'relaxed' | 'pitcherGrip' | 'cupCradle' | 'rodGrip',
    elapsed: number,
  ): void {
    const phase = handSign > 0 ? 0 : 1.3;
    for (const f of joints) {
      const breath = Math.sin(elapsed * 2.0 - f.fingerIdx * 0.4 + phase) * 0.025;
      let curl = 0;
      let splay = 0;

      if (preset === 'pitcherGrip') {
        // Reference row 1 col 5 / row 4 col 4: delicate pinch/hook grip on handle with dainty pinky lift
        if (f.fingerIdx === 0) {
          curl = f.segIdx === 0 ? 0.36 : f.segIdx === 1 ? 0.38 : 0.24;
          splay = (f.segIdx === 0 ? -0.42 : -0.14) * handSign;
        } else if (f.fingerIdx === 1) {
          curl = f.segIdx === 0 ? 0.44 : f.segIdx === 1 ? 0.68 : 0.42;
          splay = f.segIdx === 0 ? -0.06 * handSign : 0;
        } else if (f.fingerIdx === 2 || f.fingerIdx === 3) {
          const extra = f.fingerIdx === 3 ? 0.10 : 0;
          curl = (f.segIdx === 0 ? 0.50 : f.segIdx === 1 ? 0.78 : 0.52) + extra;
        } else {
          // Pinky gracefully lifted/tapered (anime barista flair)
          curl = f.segIdx === 0 ? 0.14 : f.segIdx === 1 ? 0.26 : 0.18;
          splay = f.segIdx === 0 ? 0.16 * handSign : 0;
        }
      } else if (preset === 'cupCradle') {
        // Reference row 4 col 3: warm cupped embrace around mug with gentle cascade
        const cascade =
          f.fingerIdx === 1 ? -0.06 : f.fingerIdx === 2 ? 0.02 : f.fingerIdx === 3 ? 0.10 : f.fingerIdx === 4 ? 0.18 : 0;
        if (f.fingerIdx === 0) {
          curl = f.segIdx === 0 ? 0.18 : f.segIdx === 1 ? 0.16 : 0.12;
          splay = (f.segIdx === 0 ? -0.28 : -0.08) * handSign;
        } else {
          curl = (f.segIdx === 0 ? 0.24 : f.segIdx === 1 ? 0.42 : 0.30) + cascade;
          if (f.segIdx === 0) {
            splay = (f.fingerIdx === 1 ? -0.08 : f.fingerIdx === 4 ? 0.10 : 0) * handSign;
          }
        }
      } else if (preset === 'rodGrip') {
        // Firm yet graceful wrap around fishing rod / reel crank
        if (f.fingerIdx === 0) {
          curl = f.segIdx === 0 ? 0.34 : f.segIdx === 1 ? 0.42 : 0.28;
          splay = (f.segIdx === 0 ? -0.44 : -0.14) * handSign;
        } else {
          const cascade = (f.fingerIdx - 1) * 0.06;
          curl = (f.segIdx === 0 ? 0.56 : f.segIdx === 1 ? 0.86 : 0.60) + cascade;
        }
      } else {
        // 'relaxed' — Reference row 1 col 3: graceful draped hand with natural cascade & middle+ring pairing
        const cascade =
          f.fingerIdx === 1 ? -0.08 : f.fingerIdx === 2 ? 0.04 : f.fingerIdx === 3 ? 0.14 : f.fingerIdx === 4 ? 0.24 : 0;
        if (f.fingerIdx === 0) {
          curl = f.segIdx === 0 ? 0.16 : f.segIdx === 1 ? 0.14 : 0.10;
          splay = (f.segIdx === 0 ? -0.20 : -0.06) * handSign;
        } else {
          curl = (f.segIdx === 0 ? 0.16 : f.segIdx === 1 ? 0.30 : 0.22) + cascade;
          if (f.segIdx === 0) {
            splay = (f.fingerIdx === 1 ? -0.09 : f.fingerIdx === 4 ? 0.11 : 0) * handSign;
          }
        }
      }

      if (f.openRest) {
        f.bone.quaternion.copy(f.openRest);
      } else {
        f.bone.quaternion.copy(f.rest);
      }
      TMP_Q1.setFromAxisAngle(f.curlAxis, curl + breath);
      f.bone.quaternion.multiply(TMP_Q1);
      if (splay !== 0) {
        TMP_Q1.setFromAxisAngle(f.backAxis, splay);
        f.bone.quaternion.multiply(TMP_Q1);
      }
    }
  }

  public override updateFishingPose(fishing: Character3DFishingState): boolean {
    if (fishing.active && this.groundShadowMesh) this.groundShadowMesh.visible = false;
    const handled = super.updateFishingPose(fishing);
    if (handled && fishing.active) {
      this.applyExternalHandPose(this.fingerJointsL, 1, 'rodGrip', fishing.elapsed);
      this.applyExternalHandPose(this.fingerJointsR, -1, 'rodGrip', fishing.elapsed);
      this.solveCorrectiveAndTwistBones(1);
      this.root.updateMatrixWorld(true);
      this.springSolver.update(fishing.dt, fishing.elapsed, 0.85, 0);
    }
    return handled;
  }

  public override updateCafePose(cafe: Character3DCafeState): boolean {
    if (cafe.active && this.groundShadowMesh) this.groundShadowMesh.visible = false;
    const handled = super.updateCafePose(cafe);
    if (!handled || !cafe.active) return handled;

    const dt = clamp(cafe.dt, 0.001, 0.05);
    const t = cafe.elapsed;
    const happy = cafe.happy || cafe.sipPulse > 0.2 ? 1 : 0;
    const privacy = clamp(cafe.privacyAmt, 0, 1);

    // Reference-driven barista finger poses per Café phase!
    // (armL / fingerJointsL = screen-right hand; armR / fingerJointsR = screen-left hand)
    const presetScreenRight: 'relaxed' | 'pitcherGrip' | 'cupCradle' =
      cafe.phase === 'sipping' ? 'cupCradle' : cafe.phase === 'pouring' ? 'pitcherGrip' : 'relaxed';
    const presetScreenLeft: 'relaxed' | 'pitcherGrip' | 'cupCradle' =
      cafe.phase === 'sipping' ? 'cupCradle' : cafe.phase === 'frothing' ? 'pitcherGrip' : 'relaxed';
    this.applyExternalHandPose(this.fingerJointsL, 1, presetScreenRight, t);
    this.applyExternalHandPose(this.fingerJointsR, -1, presetScreenLeft, t);

    // Expressive cat ears in Cat Café mode
    const earPerk = happy * 0.14 - privacy * 0.24;
    const earWiggle = Math.sin(t * (happy ? 4.2 : 1.8)) * (0.04 + happy * 0.04);
    applyBoneAngles(this.earL1, -earPerk * 0.5, 0, earPerk + earWiggle);
    applyBoneAngles(this.earR1, -earPerk * 0.5, 0, -earPerk - earWiggle);
    applyBoneAngles(this.earL2, 0, 0, earWiggle * 0.6);
    applyBoneAngles(this.earR2, 0, 0, -earWiggle * 0.6);

    // Cozy tail sway behind the barista counter
    this.tailWavePhase = (this.tailWavePhase + dt * (happy ? 3.8 : 2.1)) % (Math.PI * 200);
    for (let i = 0; i < this.tailRigs.length; i++) {
      const w = (i + 1) / Math.max(1, this.tailRigs.length);
      const wag = Math.sin(this.tailWavePhase - i * 0.42) * (0.07 + happy * 0.06) * w;
      const lift = (0.04 + happy * 0.05) * w;
      applyBoneAngles(this.tailRigs[i], lift, wag, wag * 0.35);
    }

    this.solveCorrectiveAndTwistBones(1);
    this.root.updateMatrixWorld(true);
    this.springSolver.update(dt, t, 0.72, 0);
    return true;
  }

  public override applySnapshotPose(pose: 'exhausted' | 'sleep' | 'happy'): (() => void) | null {
    const baseRestore = super.applySnapshotPose(pose);
    if (!baseRestore) return null;

    const extraRigs = [this.earL1, this.earL2, this.earR1, this.earR2, this.neckRig, this.spineUpperRig];
    const savedExtra = extraRigs
      .filter((r): r is BoneRig => r !== null)
      .map((r) => ({ bone: r.bone, quat: r.bone.quaternion.clone() }));

    if (pose === 'exhausted' || pose === 'sleep') {
      const droop = pose === 'sleep' ? 0.34 : 0.26;
      applyBoneAngles(this.earL1, 0.14, 0, -droop);
      applyBoneAngles(this.earR1, 0.14, 0, droop);
      applyBoneAngles(this.earL2, 0.08, 0, -droop * 0.5);
      applyBoneAngles(this.earR2, 0.08, 0, droop * 0.5);
    } else if (pose === 'happy') {
      applyBoneAngles(this.earL1, -0.08, 0, 0.18);
      applyBoneAngles(this.earR1, -0.08, 0, -0.18);
      applyBoneAngles(this.earL2, -0.04, 0, 0.10);
      applyBoneAngles(this.earR2, -0.04, 0, -0.10);
    }
    this.solveCorrectiveAndTwistBones(1);
    this.root.updateMatrixWorld(true);

    return () => {
      for (const s of savedExtra) {
        s.bone.quaternion.copy(s.quat);
      }
      baseRestore();
      this.solveCorrectiveAndTwistBones(1);
      this.root.updateMatrixWorld(true);
    };
  }

  protected override onGetAppendageSettleEnergy(): number {
    return (
      (this.isAwakeStandShow ? 0.08 : 0) +
      Math.abs(this.sStandShow.v) * 2.0 +
      Math.abs(this.sTailWag.v) +
      Math.abs(this.sTailLift.v) +
      Math.abs(this.sTailStrike.v) +
      Math.abs(this.sTailPress.v) +
      this.tailTipSpring.v.length() +
      this.springSolver.getSettleEnergy() * 2.5 +
      Math.abs(this.sBreastYL.v) +
      Math.abs(this.sBreastYR.v) +
      Math.abs(this.sBreastXL.v) +
      Math.abs(this.sBreastXR.v) +
      Math.abs(this.sEarLag.v) +
      Math.abs(this.sMouthOpen.v) +
      Math.abs(this.sSmile.v)
    );
  }

  public override dispose(): void {
    if (this.groundShadowMesh) {
      this.groundShadowMesh.geometry?.dispose();
      this.groundShadowMesh.parent?.remove(this.groundShadowMesh);
      this.groundShadowMesh = null;
    }
    this.groundShadowMat?.dispose();
    this.groundShadowMat = null;
    this.groundShadowTex?.dispose();
    this.groundShadowTex = null;
    if (this.nteMixer && this.nteSceneRef) {
      this.nteMixer.stopAllAction();
      this.nteMixer.uncacheRoot(this.nteSceneRef);
    }
    this.nteMixer = null;
    this.nteAction = null;
    this.nteSceneRef = null;
    this.nteBones.length = 0;
    this.bindSnapshots.clear();
    super.dispose();
  }

  protected override onHitTestAppendages(ray: THREE.Ray, _rootQuat: THREE.Quaternion): CustomModelHitZone {
    if (this.tailRigs.length < 2) return null;
    const closest = TMP_V1;
    const segClosest = TMP_V2;
    for (let i = 0; i < this.tailRigs.length - 1; i++) {
      const a = this.tailRigs[i].bone.getWorldPosition(TMP_V3);
      const b = this.tailRigs[i + 1].bone.getWorldPosition(TMP_V4);
      if (ray.distanceSqToSegment(a, b, closest, segClosest) <= 0.16 * 0.16) {
        return 'tail';
      }
    }
    return null;
  }

  protected override onProjectAppendageHitRegions(
    camera: THREE.Camera,
    _aspect: number,
    out: ProjectedCustomModelHitRegions,
  ): void {
    if (this.tailRigs.length < 2) return;
    const midIdx = Math.floor(this.tailRigs.length * 0.45);
    const tipIdx = this.tailRigs.length - 1;
    const pMid = this.tailRigs[midIdx].bone.getWorldPosition(TMP_V1);
    const pTip = this.tailRigs[tipIdx].bone.getWorldPosition(TMP_V2);
    const dist = Math.max(0.5, camera.position.distanceTo(pTip));
    const halfFov = camera instanceof THREE.PerspectiveCamera ? (camera.fov * Math.PI) / 360 : 0.2;
    const r = 0.22 / Math.max(0.2, 2 * Math.tan(halfFov) * dist);
    pMid.project(camera);
    pTip.project(camera);
    out.tail[0] = pMid.x * 0.5 + 0.5;
    out.tail[1] = -pMid.y * 0.5 + 0.5;
    out.tail[2] = pTip.x * 0.5 + 0.5;
    out.tail[3] = -pTip.y * 0.5 + 0.5;
    out.tail[4] = r;
  }
}
