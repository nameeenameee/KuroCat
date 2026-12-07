import * as THREE from 'three';
import { Spring1D, clamp } from '../keyboard3d';
import type { BaseFrameContext } from './BaseModel3D';
import { HumanoidModel3D, type ArmGoalsResult, type HumanoidBoneMap } from './HumanoidModel3D';
import {
  applyBoneAngles,
  buildRibbonChain,
  findBoneByPrefix,
  makeBoneRig,
  solveBezierRibbon,
  swingBoneWorld,
  updateAncestorChainWorld,
  type BoneRig,
  type RibbonChain,
} from './rigUtils';
import type {
  CustomModelDevice,
  CustomModelHitZone,
  CustomModelImpulse,
  CustomModelUpdateState,
  KeyRouteResult,
  KeyRoutingContext,
} from './types';

interface KeySlot {
  keyId: string | null;
  down: boolean;
  lastActive: number;
}

interface SecondaryBone {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  depth: number;
  side: number;
}

const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_V3 = new THREE.Vector3();
const TMP_V4 = new THREE.Vector3();
const TMP_Q1 = new THREE.Quaternion();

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
  eyelidScale: 0.45,
  eyelidForwardOffset: 0.025,
  eyeRange: { x: 0.010, y: 0.007 },
  headHit: { offsetY: 0.16, radius: 0.30 },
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

const D2R = Math.PI / 180;
const TMP_EULER = new THREE.Euler();

function swingToWorldDir(
  scene: THREE.Object3D,
  bone: THREE.Object3D | null,
  child: THREE.Object3D | null,
  tx: number,
  ty: number,
  tz: number,
): void {
  if (!bone || !child) return;
  scene.updateMatrixWorld(true);
  const p0 = bone.getWorldPosition(TMP_V1);
  const p1 = child.getWorldPosition(TMP_V2);
  swingBoneWorld(bone, p1.sub(p0), TMP_V3.set(tx, ty, tz));
}

function parseChainDepth(name: string): number {
  const m = /_0(\d{2})_/.exec(name);
  return m ? Math.max(0, parseInt(m[1], 10) - 1) : 0;
}

/**
 * Mint (`biped-catgirl-tail` profile).
 *
 * Uses 3 input nodes:
 * - Her two arms own the inner/comfortable keyboard zone, mouse/tablet/trackpad (screen-left arm), and gamepad.
 * - Her 9-bone cat tail owns outer-left / outer-right keyboard keys and gamepad tail actions.
 */
export class MintModel3D extends HumanoidModel3D {
  private tailChain: RibbonChain | null = null;
  private earL: BoneRig | null = null;
  private earR: BoneRig | null = null;

  private readonly hairBones: SecondaryBone[] = [];
  private readonly skirtBones: SecondaryBone[] = [];
  private readonly fingerTapL: Array<{ bone: THREE.Object3D; rest: THREE.Quaternion }> = [];
  private readonly fingerTapR: Array<{ bone: THREE.Object3D; rest: THREE.Quaternion }> = [];

  private readonly sHairLagX = new Spring1D(0, 4.2, 0.42);
  private readonly sHairLagY = new Spring1D(0, 4.8, 0.44);
  private readonly sSkirtLag = new Spring1D(0, 5.2, 0.40);

  private readonly armSlot: { L: KeySlot; R: KeySlot } = {
    L: { keyId: null, down: false, lastActive: -100 },
    R: { keyId: null, down: false, lastActive: -100 },
  };
  private readonly tailSlot: KeySlot = { keyId: null, down: false, lastActive: -100 };
  private lastAnyKeyAt = -100;

  private readonly tmpTargetL = new THREE.Vector3();
  private readonly tmpTargetR = new THREE.Vector3();
  private readonly tmpMouseTarget = new THREE.Vector3();
  private readonly tmpTailTarget = new THREE.Vector3();
  private readonly tmpRestF = new THREE.Vector3();
  private readonly tmpRestJ = new THREE.Vector3();
  private readonly tailGoalTmp = new THREE.Vector3();

  private readonly gpL = new THREE.Vector3();
  private readonly gpR = new THREE.Vector3();
  private readonly gpTail = new THREE.Vector3();

  constructor(...args: ConstructorParameters<typeof HumanoidModel3D>) {
    super(...args);
    this.useHandBackOrientation = true;
    this.pressDropY = 0.045;
  }

  protected override getBoneMap(): HumanoidBoneMap {
    return MINT_BONE_MAP;
  }

  protected override onPreSetupScene(scene: THREE.Group): void {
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

    // Normalize Mint's GLB rest pose (exported mid-animation in an asymmetrical
    // one-legged, 22.8°-twisted, tilted-head, raised-arm idol pose) to a clean upright stance
    // BEFORE BaseModel3D grounds/centers the model and HumanoidModel3D captures restQuats.
    const bipRoot = findBoneByPrefix(scene, 'Bip001');
    if (bipRoot) bipRoot.quaternion.setFromEuler(TMP_EULER.set(-90 * D2R, 0, 0, 'XYZ'));

    for (const prefix of ['Bip001-Spine', 'Bip001-Spine1', 'Bip001-Spine2', 'Bip001-Neck', 'Bip001-Head']) {
      const b = findBoneByPrefix(scene, prefix);
      if (b) b.quaternion.identity();
    }

    const thighL = findBoneByPrefix(scene, 'Bip001-L-Thigh');
    const thighR = findBoneByPrefix(scene, 'Bip001-R-Thigh');
    const calfL = findBoneByPrefix(scene, 'Bip001-L-Calf');
    const calfR = findBoneByPrefix(scene, 'Bip001-R-Calf');
    const footL = findBoneByPrefix(scene, 'Bip001-L-Foot');
    const footR = findBoneByPrefix(scene, 'Bip001-R-Foot');
    if (thighL) thighL.quaternion.setFromEuler(TMP_EULER.set(180 * D2R, 3 * D2R, 4 * D2R, 'XYZ'));
    if (thighR) thighR.quaternion.setFromEuler(TMP_EULER.set(180 * D2R, -3 * D2R, 4 * D2R, 'XYZ'));
    if (calfL) calfL.quaternion.setFromEuler(TMP_EULER.set(0, 0, -6 * D2R, 'XYZ'));
    if (calfR) calfR.quaternion.setFromEuler(TMP_EULER.set(0, 0, -6 * D2R, 'XYZ'));
    if (footL) footL.quaternion.setFromEuler(TMP_EULER.set(0, 0, 2 * D2R, 'XYZ'));
    if (footR) footR.quaternion.setFromEuler(TMP_EULER.set(0, 0, 2 * D2R, 'XYZ'));

    const clavL = findBoneByPrefix(scene, 'Bip001-L-Clavicle');
    const clavR = findBoneByPrefix(scene, 'Bip001-R-Clavicle');
    if (clavL) clavL.quaternion.setFromEuler(TMP_EULER.set(-90 * D2R, 0, -170 * D2R, 'XYZ'));
    if (clavR) clavR.quaternion.setFromEuler(TMP_EULER.set(90 * D2R, 0, -170 * D2R, 'XYZ'));

    const upL = findBoneByPrefix(scene, 'Bip001-L-UpperArm');
    const foL = findBoneByPrefix(scene, 'Bip001-L-Forearm');
    const haL = findBoneByPrefix(scene, 'Bip001-L-Hand');
    const f2L = findBoneByPrefix(scene, 'Bip001-L-Finger2');
    const upR = findBoneByPrefix(scene, 'Bip001-R-UpperArm');
    const foR = findBoneByPrefix(scene, 'Bip001-R-Forearm');
    const haR = findBoneByPrefix(scene, 'Bip001-R-Hand');
    const f2R = findBoneByPrefix(scene, 'Bip001-R-Finger2');

    // Relaxed symmetric A-pose with gentle forward elbow bend & inward-facing palms
    swingToWorldDir(scene, upL, foL, 0.24, -0.97, 0.08);
    swingToWorldDir(scene, foL, haL, 0.10, -0.90, 0.42);
    swingToWorldDir(scene, haL, f2L, -0.06, -0.96, 0.25);

    swingToWorldDir(scene, upR, foR, -0.24, -0.97, 0.08);
    swingToWorldDir(scene, foR, haR, -0.10, -0.90, 0.42);
    swingToWorldDir(scene, haR, f2R, 0.06, -0.96, 0.25);

    // Soften splayed fingers into a natural typing-ready curl
    for (const side of ['L', 'R'] as const) {
      for (const idx of [1, 2, 3, 4]) {
        const b0 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}`);
        const b1 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}1`);
        const b2 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}2`);
        if (b0) b0.rotateZ(-0.32);
        if (b1) b1.rotateZ(-0.48);
        if (b2) b2.rotateZ(-0.38);
      }
      const thumb1 = findBoneByPrefix(scene, `Bip001-${side}-Finger01`);
      const thumb2 = findBoneByPrefix(scene, `Bip001-${side}-Finger02`);
      if (thumb1) thumb1.rotateZ(-0.24);
      if (thumb2) thumb2.rotateZ(-0.26);
    }

    scene.updateMatrixWorld(true);
  }

  protected override onSetupAppendages(scene: THREE.Group): void {
    // Snappier wrist/press springs for fluid, responsive anime-hand typing
    if (this.armL) {
      this.armL.wrist.hz = 13.5;
      this.armL.wrist.damping = 0.80;
      this.armL.press.hz = 22;
      this.armL.press.damping = 0.68;
    }
    if (this.armR) {
      this.armR.wrist.hz = 13.5;
      this.armR.wrist.damping = 0.80;
      this.armR.press.hz = 22;
      this.armR.press.damping = 0.68;
    }

    this.tailChain = buildRibbonChain(
      scene,
      TAIL_BONE_PREFIXES,
      null,
      1,
      new THREE.Vector3(0, 0.08, 0),
    );
    this.earL = makeBoneRig(findBoneByPrefix(scene, 'Bn_l_ear_001'), this.root);
    this.earR = makeBoneRig(findBoneByPrefix(scene, 'Bn_r_ear_001'), this.root);

    // Collect finger bones for dynamic key-press tap curl
    for (const [side, out] of [
      ['L', this.fingerTapL],
      ['R', this.fingerTapR],
    ] as const) {
      for (const idx of [1, 2, 3]) {
        const b0 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}`);
        const b1 = findBoneByPrefix(scene, `Bip001-${side}-Finger${idx}1`);
        if (b0) out.push({ bone: b0, rest: b0.quaternion.clone() });
        if (b1) out.push({ bone: b1, rest: b1.quaternion.clone() });
      }
    }

    // Collect secondary hair, skirt, and tie bones for inertia & bounce physics
    scene.traverse((obj) => {
      const n = obj.name;
      if (/^Bn_[lr]_hair(A|B|C|D|BA|BB|BC|BD|BG|BH)_0\d\d_/i.test(n) || /^Bn_m_hair_0\d\d_/i.test(n)) {
        const side = n.includes('_l_') ? 1 : n.includes('_r_') ? -1 : 0;
        this.hairBones.push({ bone: obj, restQuat: obj.quaternion.clone(), depth: parseChainDepth(n), side });
      } else if (/^Bn_[lrm]_qun[ABC]_0\d\d_/i.test(n) || /^Bn_[lr]_tieA_0\d\d_/i.test(n)) {
        const side = n.includes('_l_') ? 1 : n.includes('_r_') ? -1 : 0;
        this.skirtBones.push({ bone: obj, restQuat: obj.quaternion.clone(), depth: parseChainDepth(n), side });
      }
    });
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
      out.set(contact.x - inward * 0.04, contact.y + 0.08, contact.z - 0.11);
      fingerOut.set(inward * 0.42, -0.45, 0.78).normalize();
    } else {
      // Mint's hand (wrist -> fingertip) is ~0.18 world units, so offset wrist back & up
      // so her fingertips hover cleanly above the keycap and land directly on it when pressed.
      out.set(contact.x - inward * 0.015, contact.y + 0.11, contact.z - 0.145);
      fingerOut.set(inward * 0.08, -0.52, 0.85).normalize();
    }
  }

  public override onKeyDown(
    keyId: string,
    keyWorld: THREE.Vector3,
    ctx: KeyRoutingContext,
  ): KeyRouteResult {
    this.lastAnyKeyAt = ctx.elapsed;
    const fW = ctx.keyTopWorld('f', this.tmpRestF);
    const jW = ctx.keyTopWorld('j', this.tmpRestJ);
    const rLeftX = Math.min(fW.x, jW.x);
    const rRightX = Math.max(fW.x, jW.x);
    const centerX = (rLeftX + rRightX) * 0.5;
    const armMinX = rLeftX - 0.52;
    const armMaxX = rRightX + 0.28;

    if (keyWorld.x > armMaxX || (keyWorld.x < armMinX && !ctx.pointerBusy)) {
      this.tailSlot.keyId = keyId;
      this.tailSlot.down = true;
      this.tailSlot.lastActive = ctx.elapsed;
      return { handled: true, popupSide: keyWorld.x > armMaxX ? 1 : -1 };
    }

    const sideKey: 'L' | 'R' = ctx.pointerBusy || keyWorld.x >= centerX ? 'R' : 'L';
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

  protected override onImpulse(kind: CustomModelImpulse, dir: 1 | -1): void {
    super.onImpulse(kind, dir);
    switch (kind) {
      case 'pickup':
        this.sHairLagY.v += 2.2;
        this.sSkirtLag.v += 1.6;
        break;
      case 'land':
        this.sHairLagY.v -= 2.8;
        this.sSkirtLag.v -= 2.2;
        break;
      case 'wakeAngry':
      case 'angry':
        this.sHairLagX.v += dir * 2.0;
        this.sSkirtLag.v += 1.2;
        break;
    }
    if (!this.tailChain) return;
    switch (kind) {
      case 'pickup':
        this.tailChain.tip.v.y += 2.2;
        this.tailChain.tip.v.x += 0.6;
        break;
      case 'land':
        this.tailChain.tip.v.y -= 2.6;
        this.tailChain.tip.v.x += 0.4;
        break;
      case 'wakeAngry':
        this.tailChain.tip.v.y += 3.4;
        this.tailChain.tip.v.x += dir * 1.2;
        break;
      case 'angry':
        this.tailChain.tip.v.y += 2.2;
        this.tailChain.tip.v.x += dir * 0.9;
        break;
      case 'peekEnter':
        this.tailChain.tip.v.y += 1.6;
        this.tailChain.tip.v.x += 0.5;
        break;
      case 'peekExit':
        this.tailChain.tip.v.y -= 1.8;
        this.tailChain.tip.v.x += 0.3;
        break;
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

  protected override computeActivityState(
    s: CustomModelUpdateState,
    peek: number,
    scruff: number,
    privacy: number,
  ) {
    const pointerActive = this.isPointerActive(s);
    const armLActive = this.hasSlotActive(this.armSlot.L, s.elapsed, 0.42) || pointerActive;
    const armRActive = this.hasSlotActive(this.armSlot.R, s.elapsed, 0.42);
    const tailActive = this.hasSlotActive(this.tailSlot, s.elapsed, 0.45);
    const typingBurst = s.elapsed - this.lastAnyKeyAt < 1.35;

    const typingArms = armLActive || armRActive || typingBurst || s.device === 'gamepad';
    const isTyping = peek <= 0.08 && scruff < 0.1 && typingArms;
    const hasActiveInput =
      typingArms ||
      tailActive ||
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

    const typingBurst = s.elapsed - this.lastAnyKeyAt < 1.35;

    if (this.isPointerActive(s)) {
      out.screenLeftTarget = s.desk.mouseTopWorld(this.tmpMouseTarget);
      out.screenLeftPress = s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed;
    } else if (this.hasSlotActive(this.armSlot.L, s.elapsed, 0.42) && this.armSlot.L.keyId) {
      out.screenLeftTarget = s.desk.keyTopWorld(this.armSlot.L.keyId, this.tmpTargetL);
      out.screenLeftPress = this.armSlot.L.down;
    } else if (typingBurst) {
      out.screenLeftTarget = s.restLeft;
    }

    if (this.hasSlotActive(this.armSlot.R, s.elapsed, 0.42) && this.armSlot.R.keyId) {
      out.screenRightTarget = s.desk.keyTopWorld(this.armSlot.R.keyId, this.tmpTargetR);
      out.screenRightPress = this.armSlot.R.down;
    } else if (typingBurst) {
      out.screenRightTarget = s.restRight;
    }
  }

  protected override onUpdatePreRoot(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    super.onUpdatePreRoot(s, frame);

    // Orient palm downward over keyboard/mouse, and inward toward face during special states
    const facePalmBlend = clamp(Math.max(frame.privacy, frame.yawn, frame.stretch, frame.peek), 0, 1);
    this.handBackL.set(0, 1 - facePalmBlend * 0.65, 0.25 + facePalmBlend * 0.75).normalize();
    this.handBackR.set(0, 1 - facePalmBlend * 0.65, 0.25 + facePalmBlend * 0.75).normalize();

    // Subtle upper-body weight shift & forward lean into typing
    if (frame.typingAmt > 0.01 && frame.scruff < 0.2 && frame.privacy < 0.4) {
      frame.wantLean += 0.13 * frame.typingAmt;
      const targetL = this.hasSlotActive(this.armSlot.L, s.elapsed, 0.42) ? this.tmpTargetL.x : this.basePos.x;
      const targetR = this.hasSlotActive(this.armSlot.R, s.elapsed, 0.42) ? this.tmpTargetR.x : this.basePos.x;
      const avgX = (targetL + targetR) * 0.5;
      frame.wantShiftX += clamp((avgX - this.basePos.x) * 0.18, -0.07, 0.07) * frame.typingAmt;
    }
  }

  protected override onUpdatePostHumanoid(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const { dt, elapsed, privacy, sleep, drowsy, peek, peekSlip, scruff, scruffSwing, scruffBob, dragVelX, dragVelY, cross } = frame;

    // Clavicle follow-through when typing/reaching + subtle finger tap curl on press
    const reachL = this.armL ? clamp((this.goalL.y - (this.basePos.y + 1.0)) * 0.35, -0.08, 0.14) * frame.typingAmt : 0;
    const reachR = this.armR ? clamp((this.goalR.y - (this.basePos.y + 1.0)) * 0.35, -0.08, 0.14) * frame.typingAmt : 0;
    if (this.shoulderL && frame.privacy < 0.2 && peek < 0.1 && sleep < 0.2) {
      applyBoneAngles(this.shoulderL, -0.06 * frame.typingAmt, 0.06 * frame.typingAmt, reachL);
    }
    if (this.shoulderR && frame.privacy < 0.2 && peek < 0.1 && sleep < 0.2) {
      applyBoneAngles(this.shoulderR, -0.06 * frame.typingAmt, -0.06 * frame.typingAmt, -reachR);
    }

    const pressCurlL = (this.armL?.press.x ?? 0) * 0.28 * frame.typingAmt;
    const pressCurlR = (this.armR?.press.x ?? 0) * 0.28 * frame.typingAmt;
    for (const f of this.fingerTapL) {
      TMP_Q1.setFromAxisAngle(TMP_V1.set(0, 0, 1), -pressCurlL);
      f.bone.quaternion.copy(f.rest).multiply(TMP_Q1);
    }
    for (const f of this.fingerTapR) {
      TMP_Q1.setFromAxisAngle(TMP_V1.set(0, 0, 1), -pressCurlR);
      f.bone.quaternion.copy(f.rest).multiply(TMP_Q1);
    }

    // Secondary physics on long hair, skirt frills & ribbons (weight + inertia + bounce)
    const targetLagX = clamp(
      -this.sBodyX.v * 0.18 + scruffSwing * 0.16 - dragVelX * 0.04 + frame.wobble * 0.08,
      -0.38,
      0.38,
    );
    const targetLagY = clamp(
      -this.sHop.v * 0.16 - this.sSquash.v * 0.08 + scruff * 0.10 + scruffBob * 0.10,
      -0.32,
      0.38,
    );
    const hairLagX = this.sHairLagX.step(targetLagX, dt);
    const hairLagY = this.sHairLagY.step(targetLagY, dt);
    const skirtLag = this.sSkirtLag.step(targetLagY * 0.9 - this.sHop.v * 0.10, dt);

    const breeze = Math.sin(elapsed * 1.65) * 0.025 * (1 - sleep * 0.7);
    for (const hb of this.hairBones) {
      const w = 0.04 + hb.depth * 0.035;
      const wave = Math.sin(elapsed * 2.1 - hb.depth * 0.55 + hb.side * 0.9) * 0.022 * (1 - sleep * 0.7);
      TMP_EULER.set(
        (hairLagY + wave) * w * 2.2,
        0,
        (hairLagX + breeze + hb.side * Math.abs(hairLagY) * 0.35) * w * 2.4,
        'XYZ',
      );
      TMP_Q1.setFromEuler(TMP_EULER);
      hb.bone.quaternion.copy(hb.restQuat).multiply(TMP_Q1);
    }
    for (const sb of this.skirtBones) {
      const w = 0.05 + sb.depth * 0.04;
      const flutter = Math.sin(elapsed * 2.5 - sb.depth * 0.5 + sb.side) * 0.018 * (1 - sleep * 0.75);
      TMP_EULER.set(
        (skirtLag + flutter) * w * 2.0,
        0,
        (hairLagX * 0.65 + sb.side * Math.max(0, skirtLag) * 0.4) * w * 1.8,
        'XYZ',
      );
      TMP_Q1.setFromEuler(TMP_EULER);
      sb.bone.quaternion.copy(sb.restQuat).multiply(TMP_Q1);
    }

    // Subtle cat-ear expressiveness (perk when petted/cross, droop when drowsy/asleep/held)
    const earDroop = -sleep * 0.22 - drowsy * 0.12 - scruff * 0.10 + cross * 0.14;
    const earTwitchL = Math.sin(elapsed * 2.3) * 0.03 * frame.idleLife + Math.sin(elapsed * 9.0) * 0.05 * s.petEnergy;
    const earTwitchR = Math.cos(elapsed * 2.1 + 0.7) * 0.03 * frame.idleLife + Math.cos(elapsed * 9.0) * 0.05 * s.petEnergy;
    applyBoneAngles(this.earL, earDroop * 0.4, 0, earDroop + earTwitchL);
    applyBoneAngles(this.earR, earDroop * 0.4, 0, -earDroop - earTwitchR);

    const chain = this.tailChain;
    if (!chain) return;

    updateAncestorChainWorld(chain.bones[0], this.root);

    let tailTarget: THREE.Vector3 | null = null;
    let tailPressed = false;
    const disableTailTargets = privacy > 0.3 || peek > 0.08 || scruff > 0.15;

    if (!disableTailTargets) {
      if (s.device === 'gamepad') {
        const gp = s.desk.gamepadLimbTargets(this.gpL, this.gpR, this.gpTail);
        if (gp.tailActive) {
          tailTarget = this.gpTail;
          tailPressed = true;
        }
      } else if (this.hasSlotActive(this.tailSlot, elapsed, 0.45) && this.tailSlot.keyId) {
        tailTarget = s.desk.keyTopWorld(this.tailSlot.keyId, this.tmpTailTarget);
        tailPressed = this.tailSlot.down;
      }
    }

    chain.bones[0].updateWorldMatrix(true, false);
    const rootW = chain.bones[0].getWorldPosition(TMP_V1);

    const goal = this.tailGoalTmp;
    if (tailTarget) {
      goal.copy(tailTarget);
      chain.side = tailTarget.x < rootW.x ? -1 : 1;
    } else {
      chain.side = 1;
      const scruffTrailX = scruffSwing * 0.42 - dragVelX * 0.08;
      const scruffTrailY = scruffBob * 0.20 + dragVelY * 0.05 + scruff * 0.06 + Math.abs(scruffSwing) * 0.05;
      const drowsyDroopY = -drowsy * 0.08 - sleep * 0.18;
      const bounceLagY = -this.sHop.v * 0.03;
      const swayScale = 1 - sleep * 0.85;
      const angryWag = cross * Math.sin(elapsed * 9.0) * 0.16;

      goal.set(
        rootW.x + 0.62 + Math.sin(elapsed * 2.0) * 0.10 * swayScale + angryWag + scruffTrailX,
        rootW.y + 0.16 + drowsyDroopY + scruffTrailY + bounceLagY + Math.cos(elapsed * 2.6) * 0.06 * (1 - sleep),
        rootW.z + 0.18 + Math.sin(elapsed * 1.5) * 0.05 * swayScale,
      );
      if (peek > 0.01) {
        goal.lerp(
          TMP_V2.set(
            rootW.x + s.peekSign * 0.36,
            rootW.y - 0.22 - Math.max(0, peekSlip) * 0.07 + Math.sin(elapsed * 1.6) * 0.03,
            rootW.z - 0.10,
          ),
          peek,
        );
      }
    }

    if (!chain.initialized) {
      chain.tip.x.copy(goal);
      chain.tip.v.set(0, 0, 0);
      chain.initialized = true;
    }
    chain.tip.hz = tailTarget ? 12.5 : scruff > 0.2 ? 6.5 : 4.5;
    chain.tip.damping = tailTarget ? 0.84 : 0.68;

    const tipSmoothed = chain.tip.step(goal, dt);
    const strikeAmt = chain.strikeBlend.step(tailTarget ? 1 : 0, dt);
    const pressAmt = chain.press.step(tailPressed ? 1 : 0, dt);

    solveBezierRibbon(chain, tipSmoothed, 0, strikeAmt, pressAmt, elapsed, 0);
  }

  protected override onGetAppendageSettleEnergy(): number {
    return (
      (this.tailChain?.tip.v.length() ?? 0) +
      Math.abs(this.tailChain?.strikeBlend.v ?? 0) +
      Math.abs(this.tailChain?.press.v ?? 0) +
      Math.abs(this.sHairLagX.v) +
      Math.abs(this.sHairLagY.v) +
      Math.abs(this.sSkirtLag.v)
    );
  }

  protected override onHitTestAppendages(ray: THREE.Ray, _rootQuat: THREE.Quaternion): CustomModelHitZone {
    if (!this.tailChain) return null;
    const closest = TMP_V1;
    const segClosest = TMP_V2;
    for (let i = 0; i < this.tailChain.bones.length - 1; i++) {
      const a = this.tailChain.bones[i].getWorldPosition(TMP_V3);
      const b = this.tailChain.bones[i + 1].getWorldPosition(TMP_V4);
      if (ray.distanceSqToSegment(a, b, closest, segClosest) <= 0.15 * 0.15) {
        return 'tail';
      }
    }
    return null;
  }
}
