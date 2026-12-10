import * as THREE from 'three';
import type { Character3DCafeState } from '../customCharacterTypes';
import { clamp } from '../keyboard3d';
import type { BaseFrameContext } from './BaseModel3D';
import { HumanoidModel3D, type ArmGoalsResult } from './HumanoidModel3D';
import {
  applyBoneAngles,
  buildRibbonChain,
  solveBezierRibbon,
  updateAncestorChainWorld,
  type RibbonChain,
} from './rigUtils';
import type {
  CustomModelHitZone,
  CustomModelImpulse,
  CustomModelUpdateState,
  HairActionMode,
  KeyRouteResult,
  KeyRoutingContext,
} from './types';

interface KeySlot {
  keyId: string | null;
  down: boolean;
  lastActive: number;
}

const TMP_V1 = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();
const TMP_V3 = new THREE.Vector3();
const TMP_V4 = new THREE.Vector3();

/**
 * Chibi Catgirl (`rigify-catgirl` profile).
 *
 * Uses a 4-zone spatial split:
 * - Her two arms own the inner/comfortable keyboard zone (or gamepad).
 * - Her two 6-bone twintails own the outer-left/outer-right keys and mouse/tablet/trackpad wrap.
 */
export class ChibiCatgirlModel3D extends HumanoidModel3D {
  protected override rootSquashScale = 0.55;

  private hairChainL: RibbonChain | null = null;
  private hairChainR: RibbonChain | null = null;
  private stretchEyeAmt = 0;

  private readonly stretchPoleL = new THREE.Vector3();
  private readonly stretchPoleR = new THREE.Vector3();

  private readonly armSlot: { L: KeySlot; R: KeySlot } = {
    L: { keyId: null, down: false, lastActive: -100 },
    R: { keyId: null, down: false, lastActive: -100 },
  };
  private readonly hairSlot: { L: KeySlot; R: KeySlot } = {
    L: { keyId: null, down: false, lastActive: -100 },
    R: { keyId: null, down: false, lastActive: -100 },
  };

  private readonly tmpTargetL = new THREE.Vector3();
  private readonly tmpTargetR = new THREE.Vector3();
  private readonly tmpHairL = new THREE.Vector3();
  private readonly tmpHairR = new THREE.Vector3();
  private readonly tmpRestF = new THREE.Vector3();
  private readonly tmpRestJ = new THREE.Vector3();
  private readonly hairGoalTmp = new THREE.Vector3();

  private readonly gpL = new THREE.Vector3();
  private readonly gpR = new THREE.Vector3();
  private readonly gpTail = new THREE.Vector3();

  protected override onPreSetupScene(scene: THREE.Group): void {
    const toRemove: THREE.Object3D[] = [];
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      // Remove secondary short hair-wisp meshes that stop skinning at Hair.*.003
      // (their unweighted tips poke out like stray needles whenever segments 004..005 curve)
      const sm = obj as THREE.SkinnedMesh;
      const skinIdx = sm.geometry?.attributes?.skinIndex;
      const skinWgt = sm.geometry?.attributes?.skinWeight;
      if (sm.skeleton && skinIdx) {
        const bones = sm.skeleton.bones;
        let usesHair = false;
        let usesTip = false;
        for (let vi = 0; vi < skinIdx.count; vi++) {
          for (let k = 0; k < 4; k++) {
            if (skinWgt && skinWgt.getComponent(vi, k) <= 0.01) continue;
            const bn = (bones[skinIdx.getComponent(vi, k)]?.name ?? '').replace(/[^a-zA-Z0-9]/g, '');
            if (bn.startsWith('Hair')) usesHair = true;
            if (bn.startsWith('HairL005') || bn.startsWith('HairR005')) usesTip = true;
          }
          if (usesHair && usesTip) break;
        }
        if (usesHair && !usesTip) {
          toRemove.push(obj);
        }
      }
    });
    for (const obj of toRemove) {
      obj.parent?.remove(obj);
    }
  }

  protected override onSetupAppendages(scene: THREE.Group): void {
    const suffixes = ['', '.001', '.002', '.003', '.004', '.005'];
    this.hairChainL = buildRibbonChain(
      scene,
      suffixes.map((suf) => `Hair.L${suf}`),
      'Hair.L.005_end',
      1,
    );
    this.hairChainR = buildRibbonChain(
      scene,
      suffixes.map((suf) => `Hair.R${suf}`),
      'Hair.R.005_end',
      -1,
    );
  }

  public override onKeyDown(
    keyId: string,
    keyWorld: THREE.Vector3,
    ctx: KeyRoutingContext,
  ): KeyRouteResult {
    const fW = ctx.keyTopWorld('f', this.tmpRestF);
    const jW = ctx.keyTopWorld('j', this.tmpRestJ);
    const rLeftX = Math.min(fW.x, jW.x);
    const rRightX = Math.max(fW.x, jW.x);
    const centerX = (rLeftX + rRightX) * 0.5;
    const armMinX = rLeftX - 0.52;
    const armMaxX = rRightX + 0.28;

    if (keyWorld.x > armMaxX) {
      this.hairSlot.R.keyId = keyId;
      this.hairSlot.R.down = true;
      this.hairSlot.R.lastActive = ctx.elapsed;
      return { handled: true, popupSide: 1 };
    }
    if (keyWorld.x < armMinX && !ctx.pointerBusy) {
      this.hairSlot.L.keyId = keyId;
      this.hairSlot.L.down = true;
      this.hairSlot.L.lastActive = ctx.elapsed;
      return { handled: true, popupSide: -1 };
    }

    const sideKey: 'L' | 'R' = keyWorld.x < centerX ? 'L' : 'R';
    this.armSlot[sideKey].keyId = keyId;
    this.armSlot[sideKey].down = true;
    this.armSlot[sideKey].lastActive = ctx.elapsed;
    return { handled: true, popupSide: sideKey === 'L' ? -1 : 1 };
  }

  public override onKeyUp(keyId: string): void {
    if (this.hairSlot.L.keyId === keyId) this.hairSlot.L.down = false;
    if (this.hairSlot.R.keyId === keyId) this.hairSlot.R.down = false;
    if (this.armSlot.L.keyId === keyId) this.armSlot.L.down = false;
    if (this.armSlot.R.keyId === keyId) this.armSlot.R.down = false;
  }

  protected override onImpulse(kind: CustomModelImpulse, dir: 1 | -1): void {
    super.onImpulse(kind, dir);
    const flickHair = (vy: number, spread: number): void => {
      for (const chain of [this.hairChainL, this.hairChainR]) {
        if (!chain) continue;
        chain.tip.v.y += vy;
        chain.tip.v.x += chain.side * spread;
      }
    };
    switch (kind) {
      case 'pickup':
        flickHair(2.2, 0.6);
        break;
      case 'land':
        flickHair(-2.6, 0.4);
        break;
      case 'wakeAngry':
        flickHair(3.4, 1.2);
        break;
      case 'angry':
        flickHair(2.2, 0.9);
        break;
      case 'peekEnter':
        flickHair(1.6, 0.5);
        break;
      case 'peekExit':
        flickHair(-1.8, 0.3);
        break;
      case 'boop':
        flickHair(1.1, 0.45);
        break;
      case 'tailPoke':
        flickHair(1.6, 0.65);
        break;
      case 'happy':
        flickHair(0.6, 0.22);
        break;
    }
  }

  private hasArmSlotActive(slot: KeySlot, elapsed: number): boolean {
    return (slot.down || elapsed - slot.lastActive < 0.35) && slot.keyId !== null;
  }

  private hasHairSlotActive(slot: KeySlot, elapsed: number): boolean {
    return (slot.down || elapsed - slot.lastActive < 0.42) && slot.keyId !== null;
  }

  private isPointerWrapping(s: CustomModelUpdateState): boolean {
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
    const armLActive = this.hasArmSlotActive(this.armSlot.L, s.elapsed);
    const armRActive = this.hasArmSlotActive(this.armSlot.R, s.elapsed);
    const hairLActive = this.hasHairSlotActive(this.hairSlot.L, s.elapsed) || this.isPointerWrapping(s);
    const hairRActive = this.hasHairSlotActive(this.hairSlot.R, s.elapsed);

    const typingArms = armLActive || armRActive || s.device === 'gamepad';
    const isTyping = peek <= 0.08 && scruff < 0.1 && typingArms;
    const hasActiveInput =
      typingArms ||
      hairLActive ||
      hairRActive ||
      privacy > 0.01 ||
      s.peek > 0.01 ||
      scruff > 0.01;

    return {
      isTyping,
      hasActiveInput,
      typingSpringTarget: typingArms ? 1 : 0,
      pressL: armLActive && this.armSlot.L.down,
      pressR: armRActive && this.armSlot.R.down,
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

    if (this.hasArmSlotActive(this.armSlot.L, s.elapsed) && this.armSlot.L.keyId) {
      out.screenLeftTarget = s.desk.keyTopWorld(this.armSlot.L.keyId, this.tmpTargetL);
      out.screenLeftPress = this.armSlot.L.down;
    }
    if (this.hasArmSlotActive(this.armSlot.R, s.elapsed) && this.armSlot.R.keyId) {
      out.screenRightTarget = s.desk.keyTopWorld(this.armSlot.R.keyId, this.tmpTargetR);
      out.screenRightPress = this.armSlot.R.down;
    }
  }

  protected override onUpdatePreRoot(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    super.onUpdatePreRoot(s, frame);
    if (
      frame.knead > 0.01 &&
      !frame.recentlyTyping &&
      frame.scruff < 0.1 &&
      frame.peek < 0.1 &&
      frame.privacy < 0.2
    ) {
      frame.wantLean = Math.max(frame.wantLean, 0.36 * frame.knead);
    }
  }

  protected override onUpdatePostRoot(_s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const k =
      frame.knead > 0.01 &&
      !frame.recentlyTyping &&
      frame.scruff < 0.1 &&
      frame.peek < 0.1 &&
      frame.privacy < 0.2
        ? frame.knead * frame.calm
        : 0;
    if (k <= 0.001) return;

    // Bow down & forward toward the keyboard so her short chibi hands actually rest on and knead the keys
    const kneadSway = Math.sin(frame.elapsed * 4.4);
    this.root.position.y -= 0.14 * k - Math.abs(kneadSway) * 0.008 * k;
    this.root.position.z += 0.075 * k;
    this.root.rotation.x += 0.14 * k;
    this.root.rotation.z += kneadSway * 0.028 * k;
  }

  protected override onAdjustHeadGoals(
    _s: CustomModelUpdateState,
    frame: BaseFrameContext,
    goals: { yaw: number; pitch: number; roll: number },
  ): void {
    const canVignette = !frame.recentlyTyping && frame.scruff < 0.1 && frame.peek < 0.1 && frame.privacy < 0.2;
    const canStretch = canVignette && frame.stretch > 0.01;
    this.stretchEyeAmt = canStretch ? clamp((frame.stretch - 0.12) / 0.45, 0, 1) : 0;
    if (canStretch) {
      goals.pitch += frame.stretch * 0.12;
      goals.roll += frame.stretch * (0.08 + Math.sin(frame.elapsed * 2.0) * 0.02);
    }
    if (canVignette && frame.knead > 0.01) {
      goals.roll += Math.sin(frame.elapsed * 4.4) * 0.055 * frame.knead;
      goals.pitch -= 0.18 * frame.knead;
    }
  }

  protected override applyEyelidState(
    closeAmt: number,
    happyAmt: number,
    forceSleepStyle: boolean,
    poutAmt = 0,
  ): void {
    if (!forceSleepStyle && this.stretchEyeAmt > 0.01) {
      super.applyEyelidState(
        Math.max(closeAmt, this.stretchEyeAmt),
        Math.max(happyAmt, this.stretchEyeAmt),
        false,
        poutAmt,
      );
      return;
    }
    super.applyEyelidState(closeAmt, happyAmt, forceSleepStyle, poutAmt);
  }

  protected override onAdjustSpecialArmGoals(
    s: CustomModelUpdateState,
    frame: BaseFrameContext,
    _wave: number,
    _ikBlends: { L: number; R: number },
  ): void {
    const { stretch, knead, elapsed, recentlyTyping, scruff, peek, privacy, sleep } = frame;
    if (recentlyTyping || scruff >= 0.1 || peek >= 0.1 || privacy >= 0.2) {
      return;
    }
    if (!this.armL || !this.armR) return;

    if (stretch > 0.01) {
      // Gentle clavicle lift so opening arms wide/slightly-up never pinches or distorts sleeves
      const shSleep = sleep * (1 - scruff) * (1 - peek);
      const shStretch = stretch * (1 - scruff) * (1 - peek) * (1 - sleep);
      applyBoneAngles(
        this.shoulderL,
        -0.18 * shSleep + 0.05 * shStretch,
        0.14 * shSleep + 0.05 * shStretch,
        0.10 * shSleep + 0.10 * shStretch,
      );
      applyBoneAngles(
        this.shoulderR,
        -0.18 * shSleep + 0.05 * shStretch,
        -0.14 * shSleep - 0.05 * shStretch,
        -0.10 * shSleep - 0.10 * shStretch,
      );
      updateAncestorChainWorld(this.armL.upper, this.root);
      updateAncestorChainWorld(this.armR.upper, this.root);

      // Cozy wide-open chibi stretch (~80% reach, shoulder-to-cheek height) — zero head clipping or shoulder twist
      const shL = this.armL.upper.getWorldPosition(TMP_V1);
      const shR = this.armR.upper.getWorldPosition(TMP_V2);
      const reachL = this.armL.lenA + this.armL.lenB;
      const reachR = this.armR.lenA + this.armR.lenB;
      const pulse = Math.sin(elapsed * 2.6) * 0.02 * stretch;

      this.goalL.lerpVectors(
        s.restRight,
        TMP_V3.set(
          shL.x + reachL * 0.72,
          shL.y + reachL * (0.22 + pulse),
          shL.z + reachL * 0.28,
        ),
        stretch,
      );
      this.goalR.lerpVectors(
        s.restLeft,
        TMP_V4.set(
          shR.x - reachR * 0.72,
          shR.y + reachR * (0.22 - pulse),
          shR.z + reachR * 0.28,
        ),
        stretch,
      );
      this.fingerL.set(0.78, 0.48, 0.38).normalize();
      this.fingerR.set(-0.78, 0.48, 0.38).normalize();

      // Elbows hang naturally downward & slightly back
      this.customPoleL = this.stretchPoleL.set(0.35, -0.82, -0.45);
      this.customPoleR = this.stretchPoleR.set(-0.35, -0.82, -0.45);
      return;
    }

    if (knead > 0.01) {
      // Gently roll shoulders forward with the bow so hands plant comfortably onto the keytops
      const shSleep = sleep * (1 - scruff) * (1 - peek);
      const shKnead = knead * (1 - scruff) * (1 - peek) * (1 - sleep);
      applyBoneAngles(
        this.shoulderL,
        -0.18 * shSleep - 0.10 * shKnead,
        0.14 * shSleep + 0.05 * shKnead,
        0.10 * shSleep,
      );
      applyBoneAngles(
        this.shoulderR,
        -0.18 * shSleep - 0.10 * shKnead,
        -0.14 * shSleep - 0.05 * shKnead,
        -0.10 * shSleep,
      );
      updateAncestorChainWorld(this.armL.upper, this.root);
      updateAncestorChainWorld(this.armR.upper, this.root);

      // Soft cushioned alternating desk knead right on the keyboard surface
      const shL = this.armL.upper.getWorldPosition(TMP_V1);
      const shR = this.armR.upper.getWorldPosition(TMP_V2);
      const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
      const keyZ = (s.restLeft.z + s.restRight.z) * 0.5;
      const liftL = 0.5 - 0.5 * Math.cos(elapsed * 4.4);
      const liftR = 0.5 - 0.5 * Math.cos(elapsed * 4.4 + Math.PI);

      const kneadLX = shL.x * 0.65 + s.restRight.x * 0.35;
      const kneadRX = shR.x * 0.65 + s.restLeft.x * 0.35;
      this.goalL.lerpVectors(
        s.restRight,
        TMP_V3.set(kneadLX, keyTopY + 0.004 + liftL * 0.028, keyZ + 0.02 + (1 - liftL) * 0.018),
        knead,
      );
      this.goalR.lerpVectors(
        s.restLeft,
        TMP_V4.set(kneadRX, keyTopY + 0.004 + liftR * 0.028, keyZ + 0.02 + (1 - liftR) * 0.018),
        knead,
      );
      this.fingerL.set(-0.08, -0.40 + liftL * 0.24, 0.91).normalize();
      this.fingerR.set(0.08, -0.40 + liftR * 0.24, 0.91).normalize();
      this.customPoleL = this.stretchPoleL.set(0.56, -0.70, -0.44);
      this.customPoleR = this.stretchPoleR.set(-0.56, -0.70, -0.44);
    }
  }

  protected override onUpdatePostHumanoid(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    const { dt, elapsed, privacy, sleep, drowsy, stretch, peek, peekSlip, scruff, scruffSwing, scruffBob, dragVelX, dragVelY, idlePose, happy, chin, boop, curious, tailPoke, thinking } = frame;

    if (this.hairChainL?.bones[0]) updateAncestorChainWorld(this.hairChainL.bones[0], this.root);
    if (this.hairChainR?.bones[0]) updateAncestorChainWorld(this.hairChainR.bones[0], this.root);

    let hairLeftTarget: THREE.Vector3 | null = null;
    let hairLeftMode: HairActionMode = 'idle';
    let hairLeftPress = false;
    let hairRightTarget: THREE.Vector3 | null = null;
    let hairRightPress = false;

    const disableHairTargets = privacy > 0.3 || peek > 0.08 || scruff > 0.15 || sleep > 0.15;
    if (!disableHairTargets) {
      if (s.device === 'gamepad') {
        const gp = s.desk.gamepadLimbTargets(this.gpL, this.gpR, this.gpTail);
        if (gp.tailActive) {
          if (this.gpTail.x < 0.20) {
            hairLeftTarget = this.gpTail;
            hairLeftMode = 'tipStrike';
            hairLeftPress = true;
          } else {
            hairRightTarget = this.gpTail;
            hairRightPress = true;
          }
        }
      } else {
        if (this.hasHairSlotActive(this.hairSlot.R, elapsed) && this.hairSlot.R.keyId) {
          hairRightTarget = s.desk.keyTopWorld(this.hairSlot.R.keyId, this.tmpHairR);
          hairRightPress = this.hairSlot.R.down;
        }
        if (this.isPointerWrapping(s)) {
          hairLeftTarget = s.desk.mouseTopWorld(this.tmpHairL);
          hairLeftMode = 'mouseWrap';
          hairLeftPress = s.desk.leftMouseDown || s.desk.rightMouseDown || s.desk.padPressed;
        } else if (this.hasHairSlotActive(this.hairSlot.L, elapsed) && this.hairSlot.L.keyId) {
          hairLeftTarget = s.desk.keyTopWorld(this.hairSlot.L.keyId, this.tmpHairL);
          hairLeftMode = 'tipStrike';
          hairLeftPress = this.hairSlot.L.down;
        }
      }
    }

    const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
    const keyZ = (s.restLeft.z + s.restRight.z) * 0.5;
    const hairSurfaceY = keyTopY + 0.042;
    const hairSurfaceSlopeZ = -0.06;
    const sleepRestAmt = sleep * (1 - peek) * (1 - scruff);

    for (const [chain, activeTarget, mode, pressed, phase] of [
      [
        this.hairChainL,
        hairRightTarget,
        (hairRightTarget ? 'tipStrike' : 'idle') as HairActionMode,
        hairRightPress,
        0.0,
      ],
      [this.hairChainR, hairLeftTarget, hairLeftMode, hairLeftPress, 2.4],
    ] as const) {
      if (!chain) continue;

      const goal = this.hairGoalTmp;
      if (activeTarget) {
        goal.copy(activeTarget);
      } else {
        chain.bones[0].updateWorldMatrix(true, false);
        const rootW = chain.bones[0].getWorldPosition(TMP_V1);
        const drowsyDroopY = -drowsy * 0.08;
        const bounceLagY = -this.sHop.v * 0.03;
        const hairSwayScale = 1 - sleep * 0.95;
        const joyWag = (happy * 0.045 + chin * 0.035) * Math.sin(elapsed * 2.4 + phase);
        const joyLift = happy * 0.04 + chin * 0.03 + boop * 0.07 + tailPoke * 0.09 + stretch * 0.14;
        const curiousSpread = curious * 0.05 - thinking * 0.04 + stretch * 0.18;

        goal.set(
          rootW.x + chain.side * (1.02 + curiousSpread) + Math.sin(elapsed * 1.7 + phase) * 0.045 * hairSwayScale + joyWag,
          rootW.y +
            0.12 +
            joyLift +
            drowsyDroopY +
            bounceLagY +
            Math.cos(elapsed * 2.2 + phase * 0.7) * 0.055 * (1 - sleep) * (1 - drowsy * 0.5),
          rootW.z + 0.34 - stretch * 0.26 + Math.sin(elapsed * 1.4 + phase * 1.3) * 0.035 * hairSwayScale,
        );
        if (scruff > 0.01) {
          const scruffClamp = Math.min(1, scruff);
          const trailX = Math.max(-0.78, Math.min(0.78, scruffSwing * 0.36 - dragVelX * 0.10));
          const trailLiftY = Math.max(
            -0.18,
            Math.min(0.38, Math.abs(trailX) * 0.28 + scruffBob * 0.16 + dragVelY * 0.04),
          );
          goal.lerp(
            TMP_V2.set(
              rootW.x + chain.side * 0.36 + trailX,
              rootW.y - 0.88 + trailLiftY,
              rootW.z + 0.08 + Math.abs(trailX) * 0.06,
            ),
            scruffClamp,
          );
        }
        if (sleepRestAmt > 0.001) {
          const sleepSpreadX = Math.min(chain.totalLen * 0.44, 0.62);
          const sleepTipX = rootW.x + chain.side * sleepSpreadX;
          const sleepTipZ = Math.min(keyZ + 0.24, Math.max(keyZ + 0.14, rootW.z + 0.34));
          const sleepTipY = hairSurfaceY + (sleepTipZ - keyZ) * hairSurfaceSlopeZ;
          goal.lerp(TMP_V2.set(sleepTipX, sleepTipY, sleepTipZ), sleepRestAmt);
        }
        if (peek > 0.01) {
          goal.lerp(
            TMP_V2.set(
              rootW.x + s.peekSign * 0.42,
              rootW.y - 0.28 - Math.max(0, peekSlip) * 0.08 + Math.sin(elapsed * 1.5 + phase) * 0.03,
              rootW.z - 0.12,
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
      chain.tip.hz = mode === 'mouseWrap' ? 15.0 : mode === 'tipStrike' ? 12.5 : scruff > 0.2 ? 6.5 : 4.2;
      chain.tip.damping = mode === 'idle' ? 0.68 : 0.84;

      const tipSmoothed = chain.tip.step(goal, dt);
      const wrapAmt = chain.wrapBlend.step(mode === 'mouseWrap' ? 1 : 0, dt);
      const strikeAmt = chain.strikeBlend.step(mode === 'tipStrike' ? 1 : 0, dt);
      const pressAmt = chain.press.step(pressed ? 1 : 0, dt);

      const forceActiveHair =
        s.hairFlyIdle ||
        idlePose < 0.999 ||
        peek > 0.01 ||
        scruff > 0.01 ||
        sleep > 0.01 ||
        drowsy > 0.01 ||
        stretch > 0.01;
      if (forceActiveHair) {
        solveBezierRibbon(
          chain,
          tipSmoothed,
          wrapAmt,
          strikeAmt,
          pressAmt,
          elapsed,
          phase,
          sleepRestAmt > 0.001
            ? {
                amt: sleepRestAmt,
                surfaceY: hairSurfaceY,
                surfaceZ: keyZ,
                surfaceSlopeZ: hairSurfaceSlopeZ,
              }
            : undefined,
        );
        const restBlend = idlePose * (1 - sleep) * (1 - stretch);
        if (!s.hairFlyIdle && restBlend > 0.001 && peek < 0.01 && scruff < 0.01) {
          for (let i = 0; i < chain.bones.length; i++) {
            chain.bones[i].quaternion.slerp(chain.restQuats[i], restBlend);
          }
        }
      } else {
        for (let i = 0; i < chain.bones.length; i++) {
          chain.bones[i].quaternion.copy(chain.restQuats[i]);
        }
      }
    }
  }

  public override updateCafePose(cafe: Character3DCafeState): boolean {
    const handled = super.updateCafePose(cafe);
    if (!handled || !cafe.active) return handled;

    const dt = clamp(cafe.dt, 0.001, 0.05);
    const elapsed = cafe.elapsed;
    const happyBounce = cafe.happy ? 1 : 0;
    for (const chain of [this.hairChainL, this.hairChainR]) {
      if (!chain) continue;
      const phase = chain.side > 0 ? 0 : 1.7;
      const rootW = chain.bones[0].getWorldPosition(TMP_V1);
      const sway = Math.sin(elapsed * (cafe.happy ? 3.8 : 1.7) + phase) * (0.045 + happyBounce * 0.035);
      const goal = this.hairGoalTmp.set(
        rootW.x + chain.side * (0.34 + happyBounce * 0.05) + sway,
        rootW.y - 0.64 + Math.cos(elapsed * 2.2 + phase) * 0.03 + happyBounce * 0.06,
        rootW.z - 0.14,
      );
      if (!chain.initialized) {
        chain.tip.x.copy(goal);
        chain.tip.v.set(0, 0, 0);
        chain.initialized = true;
      }
      chain.tip.hz = 4.6;
      chain.tip.damping = 0.72;
      const tipSmoothed = chain.tip.step(goal, dt);
      solveBezierRibbon(chain, tipSmoothed, 0, 0, 0, elapsed, phase);
    }
    return true;
  }

  protected override onGetAppendageSettleEnergy(): number {
    return (
      (this.hairChainL?.tip.v.length() ?? 0) +
      (this.hairChainR?.tip.v.length() ?? 0) +
      Math.abs(this.hairChainL?.wrapBlend.v ?? 0) +
      Math.abs(this.hairChainR?.wrapBlend.v ?? 0) +
      Math.abs(this.hairChainL?.strikeBlend.v ?? 0) +
      Math.abs(this.hairChainR?.strikeBlend.v ?? 0)
    );
  }

  protected override onHitTestAppendages(ray: THREE.Ray, _rootQuat: THREE.Quaternion): CustomModelHitZone {
    const closest = TMP_V1;
    const segClosest = TMP_V2;
    for (const chain of [this.hairChainL, this.hairChainR]) {
      if (!chain) continue;
      for (let i = 0; i < chain.bones.length - 1; i++) {
        const a = chain.bones[i].getWorldPosition(TMP_V3);
        const b = chain.bones[i + 1].getWorldPosition(TMP_V4);
        if (ray.distanceSqToSegment(a, b, closest, segClosest) <= 0.15 * 0.15) {
          return 'tail';
        }
      }
    }
    return null;
  }
}
