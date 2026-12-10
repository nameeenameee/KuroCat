import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { CatModel3DConfig } from '../catSkins';
import type {
  Character3DAccessoryFit,
  Character3DCafeState,
  Character3DFishingState,
} from '../customCharacterTypes';
import {
  createScopedAnimeLights,
  tuneAnimeMaterials,
  type ScopedAnimeLights,
} from '../glbCharacter3d';
import { Spring1D, clamp, mix } from '../keyboard3d';
import type {
  CustomModelHitZone,
  CustomModelImpulse,
  CustomModelUpdateState,
  KeyRouteResult,
  KeyRoutingContext,
  ProjectedCustomModelHitRegions,
} from './types';

export interface BaseFrameContext {
  dt: number;
  elapsed: number;
  privacy: number;
  sleep: number;
  drowsy: number;
  yawn: number;
  stretch: number;
  dozeNod: number;
  dozeLid: number;
  peekRaw: number;
  peek: number;
  peekOvershoot: number;
  peekSlip: number;
  peekEdgeX: number;
  peekHeadY: number;
  peekZPlane: number;
  peekInwardDir: number;
  scruff: number;
  scruffSwing: number;
  scruffBob: number;
  dragVelX: number;
  dragVelY: number;
  dragSpeed: number;
  cross: number;
  huff: 1 | -1;
  dizzy: number;
  dizzyPhase: number;
  boop: number;
  chin: number;
  happy: number;
  curious: number;
  tailPoke: number;
  thinking: number;
  groom: number;
  knead: number;
  calm: number;
  idleBreath: number;
  idlePoseRaw: number;
  idlePose: number;
  activePose: number;
  idleLife: number;
  typingAmt: number;
  recentlyTyping: boolean;
  pressL: boolean;
  pressR: boolean;
  bodyX: number;
  lean: number;
  bodyYaw: number;
  squash: number;
  hopY: number;
  wobble: number;
  /** Subclasses can accumulate extra horizontal shift / forward lean before root transform is applied. */
  wantShiftX: number;
  wantLean: number;
}

/**
 * Abstract base class for all custom 3D character models.
 *
 * Owns GLB loading & scene normalization, the shared emotional/physics state machine
 * (idle pose, squash & stretch, hop, wobble, peek clinging, scruff pendulum, angry stomps,
 * dizzy sway, settle energy), and lifecycle (`dispose`, `isSettling`).
 */
export abstract class BaseModel3D {
  public readonly root = new THREE.Group();
  protected readonly modelHolder = new THREE.Group();
  /** Visual FX anchor (anger mark, Zzz, dizzy stars) tracking the character's head center. */
  public readonly fxAnchor = new THREE.Object3D();

  protected loaded = false;
  protected loading = false;
  protected disposed = false;
  private scopedLights: ScopedAnimeLights | null = null;

  protected readonly basePos = new THREE.Vector3(0.20, -1.12, 0.10);
  protected headLocalY = 2.02;
  protected maxShiftX = 0.12;
  /** Multiplier for the camera-elevation backward tilt applied during idle pose. */
  protected idleRootTiltScale = 1;
  /** Multiplier for procedural root idle sway/bob/tilt (set < 1 when driven by an embedded idle clip). */
  protected idleRootMotionScale = 1;
  /** Multiplier for cartoon whole-body squash & stretch (lower preserves realistic anime head/body proportions). */
  protected rootSquashScale = 1;
  /** Root Z-tilt angle (rad) when peeking from the screen edge. */
  protected peekTiltRad = 1.12;
  /** Inward X offset from the screen edge for the character's head during peek. */
  protected peekHeadInward = 0.28;
  /** Optional vertical head offset during peek. */
  protected peekHeadOffsetY = 0;
  /** Downward root Y settle when fully asleep. */
  protected sleepRootDropY = 0.24;
  /** Forward root Z settle when fully asleep. */
  protected sleepRootFwdZ = 0.08;
  /** Forward lean target when fully asleep. */
  protected sleepTargetLean = 0.42;

  // ---- Shared root & weight springs ----
  protected readonly sBodyX = new Spring1D(0, 2.8, 0.52);
  protected readonly sLean = new Spring1D(0, 3.0, 0.54);
  protected readonly sBodyYaw = new Spring1D(0, 2.6, 0.58);
  protected readonly sSquash = new Spring1D(0, 3.6, 0.30);
  protected readonly sHop = new Spring1D(0, 3.1, 0.38);
  protected readonly sWobble = new Spring1D(0, 2.3, 0.26);
  protected readonly sTyping = new Spring1D(0, 4.0, 0.9);
  protected readonly sPeekSlip = new Spring1D(0, 3.3, 0.34);
  protected readonly sIdlePose = new Spring1D(1, 2.5, 0.70);
  protected readonly sIdleBounce = new Spring1D(0, 3.5, 0.56);
  protected readonly sHappy = new Spring1D(0, 4.2, 0.88);

  protected now = 0;
  protected pickupAt = -100;
  protected landAt = -100;
  protected angryAt = -100;
  protected wakeAngryAt = -100;
  protected peekEnterAt = -100;
  protected huffDir: 1 | -1 = 1;
  protected nextSlipAt = -1;
  protected slipAt = -100;
  protected slipHeaved = true;
  protected prevPressL = false;
  protected prevPressR = false;
  protected prevNodCycle = 0;
  protected prevStompBeat = -1;
  protected lastTypingAt = -100;
  protected prevWantIdle = 1;
  protected lastActiveAt = -100;
  protected settleEnergy = 0;

  constructor(
    protected readonly config: CatModel3DConfig,
    private readonly onLoaded?: () => void,
  ) {
    this.root.name = `custom-model-root:${config.modelFile}`;
    if (config.baseOffset && config.baseOffset.length === 3) {
      this.basePos.set(config.baseOffset[0], config.baseOffset[1], config.baseOffset[2]);
    }
    this.root.position.copy(this.basePos);
    this.root.add(this.modelHolder);
    this.load();
  }

  public isSettling(): boolean {
    return this.loaded && this.settleEnergy > 0.015;
  }

  public setVisible(visible: boolean): void {
    this.root.visible = visible;
    this.scopedLights?.setEnabled(visible);
  }

  private resolveBrowserModelUrl(): string {
    const encoded = encodeURIComponent(this.config.modelFile);
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('token');
      if (window.location.pathname.startsWith('/obs') || token) {
        const qs = token ? `?token=${encodeURIComponent(token)}` : '';
        return `/obs/models/${encoded}${qs}`;
      }
    }
    return `/models/${encoded}`;
  }

  private load(): void {
    if (this.loading || this.loaded) return;
    this.loading = true;
    const loader = new GLTFLoader();
    if (MeshoptDecoder) {
      loader.setMeshoptDecoder(MeshoptDecoder);
    }

    const onSuccess = (gltf: GLTF): void => {
      if (this.disposed) return;
      this.setupLoadedScene(gltf.scene, gltf.animations ?? []);
    };
    const onError = (err: unknown): void => {
      this.loading = false;
      console.warn(`[KuroCat] Failed to load custom model "${this.config.modelFile}":`, err);
    };

    const ready = MeshoptDecoder?.ready ? Promise.resolve(MeshoptDecoder.ready).catch(() => undefined) : Promise.resolve();
    const isTauriRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
    void ready.then(() => {
      if (this.disposed) return;
      if (isTauriRuntime) {
        import('@tauri-apps/api/core')
          .then(({ invoke }) =>
            invoke<ArrayBuffer>('read_custom_model', { fileName: this.config.modelFile }),
          )
          .then((buffer) => {
            if (this.disposed) return;
            loader.parse(buffer, '', onSuccess, onError);
          })
          .catch(() => {
            if (this.disposed) return;
            // Fall back to bundled public/models/<file> when not overridden in <appDataDir>/models/.
            loader.load(this.resolveBrowserModelUrl(), onSuccess, undefined, onError);
          });
      } else {
        loader.load(this.resolveBrowserModelUrl(), onSuccess, undefined, onError);
      }
    });
  }

  private setupLoadedScene(scene: THREE.Group, animations: THREE.AnimationClip[] = []): void {
    const toRemove: THREE.Object3D[] = [];
    scene.traverse((obj) => {
      if ((obj as THREE.Light).isLight || (obj as THREE.Camera).isCamera) {
        toRemove.push(obj);
      } else if (obj instanceof THREE.Mesh) {
        obj.frustumCulled = false;
        obj.castShadow = false;
        obj.receiveShadow = false;
      }
    });
    for (const obj of toRemove) {
      obj.parent?.remove(obj);
    }

    tuneAnimeMaterials(scene);
    let hasLitStandardMat = false;
    scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if ((mat as THREE.MeshStandardMaterial)?.isMeshStandardMaterial) {
            hasLitStandardMat = true;
            break;
          }
        }
      }
    });
    if (hasLitStandardMat && !this.scopedLights) {
      this.scopedLights = createScopedAnimeLights((this.config.targetHeight ?? 2.50) * 0.55);
      this.scopedLights.setEnabled(this.root.visible);
      this.root.add(this.scopedLights.group);
    }

    this.onPreSetupScene(scene, animations);

    // Face +Z toward camera & keyboard
    scene.rotation.y = this.config.facingYaw ?? -Math.PI / 2;

    // Ground and center in local space before attaching to root
    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());

    const targetHeight = this.config.targetHeight ?? 2.50;
    const scale = size.y > 0.001 ? targetHeight / size.y : 1;
    scene.scale.multiplyScalar(scale);
    scene.updateMatrixWorld(true);

    const scaledBox = new THREE.Box3().setFromObject(scene);
    const scaledCenter = scaledBox.getCenter(new THREE.Vector3());
    scene.position.x -= scaledCenter.x;
    scene.position.z -= scaledCenter.z;
    scene.position.y -= scaledBox.min.y;

    this.onPostNormalizeScene(scene);

    this.modelHolder.add(scene);
    this.root.updateMatrixWorld(true);

    this.onSetupRig(scene);
    this.root.add(this.fxAnchor);

    this.loaded = true;
    this.loading = false;
    this.onLoaded?.();
  }

  /** One-shot reactions that add weight & bounce (called by the engine on state edges). */
  public impulse(kind: CustomModelImpulse, dir: number = 1): void {
    if (!this.loaded) return;
    const t = this.now;
    const sgn: 1 | -1 = dir < 0 ? -1 : 1;
    switch (kind) {
      case 'pickup':
        this.pickupAt = t;
        this.sSquash.kick(-2.8);
        this.sHop.kick(1.4);
        break;
      case 'land':
        this.landAt = t;
        this.sSquash.kick(4.6);
        this.sHop.kick(-1.5);
        this.sWobble.kick((Math.random() < 0.5 ? -1 : 1) * 1.6);
        break;
      case 'wakeAngry':
        this.wakeAngryAt = t;
        this.angryAt = t;
        this.huffDir = sgn;
        this.prevStompBeat = -1;
        this.sHop.kick(2.6);
        this.sSquash.kick(-3.0);
        this.sWobble.kick(sgn * 1.4);
        break;
      case 'angry':
        this.angryAt = t;
        this.huffDir = sgn;
        this.prevStompBeat = -1;
        this.sHop.kick(1.2);
        this.sSquash.kick(-1.8);
        this.sWobble.kick(sgn * 1.0);
        break;
      case 'peekEnter':
        this.peekEnterAt = t;
        this.nextSlipAt = t + 5.5 + Math.random() * 4;
        this.sSquash.kick(3.0);
        this.sWobble.kick(1.8);
        break;
      case 'peekExit':
        this.sSquash.kick(3.4);
        this.sHop.kick(1.9);
        this.sWobble.kick(-1.4);
        break;
      case 'fallAsleep':
        this.sSquash.kick(1.4);
        break;
      case 'boop':
        this.sSquash.kick(2.4);
        this.sHop.kick(0.9);
        this.sWobble.kick((Math.random() < 0.5 ? -1 : 1) * 1.1);
        break;
      case 'tailPoke':
        this.sHop.kick(2.4);
        this.sSquash.kick(-2.2);
        this.sWobble.kick(sgn * 1.3);
        break;
      case 'happy':
        this.sHop.kick(1.6);
        this.sSquash.kick(-1.5);
        break;
    }
    this.onImpulse(kind, sgn);
  }

  public update(s: CustomModelUpdateState): void {
    if (!this.loaded) return;
    const { dt, elapsed } = s;
    this.now = elapsed;

    const privacy = clamp(s.privacyClose, 0, 1);
    const sleep = clamp(s.sleepAmt, 0, 1);
    const drowsy = clamp(s.drowsy ?? 0, 0, 1) * (1 - sleep);
    const yawn = clamp(s.yawn ?? 0, 0, 1) * (1 - sleep);
    const stretch = clamp(s.stretch ?? 0, 0, 1) * (1 - sleep);
    const dozeNod = (s.dozeNod ?? 0) * (1 - sleep);
    const dozeLid = clamp(s.dozeLid ?? 0, 0, 1) * (1 - sleep);
    const peekRaw = clamp(s.peekRaw ?? s.peek, 0, 1.15);
    const peek = clamp(peekRaw, 0, 1);
    const peekOvershoot = Math.max(0, peekRaw - 1);
    const scruff = clamp(s.scruff ?? 0, 0, 1) * (1 - privacy);
    const scruffSwing = (s.scruffSwing ?? 0) * scruff;
    const scruffBob = (s.scruffBob ?? 0) * scruff;
    const dragVelX = (s.dragVelX ?? 0) * scruff;
    const dragVelY = (s.dragVelY ?? 0) * scruff;
    const dragSpeed = clamp(Math.hypot(dragVelX, dragVelY) / 2.2, 0, 1);
    const cross = clamp(s.cross ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek);
    const huff: 1 | -1 = (s.huffDir ?? this.huffDir) < 0 ? -1 : 1;
    const dizzy = clamp(s.dizzy ?? 0, 0, 1) * (1 - privacy);
    const dizzyPhase = s.dizzyPhase ?? elapsed * 7.2;
    const boop = clamp(s.boop ?? 0, 0, 1) * (1 - privacy) * (1 - scruff);
    const chin = clamp(s.chin ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek);
    const happyRaw = clamp(s.happy ?? 0, 0, 1) * (1 - privacy) * (1 - scruff);
    const happy = clamp(this.sHappy.step(happyRaw, dt), 0, 1);
    const curious = clamp(s.curious ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek);
    const tailPoke = clamp(s.tailPoke ?? 0, 0, 1) * (1 - privacy) * (1 - scruff);
    const thinking = clamp(s.thinking ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek) * (1 - sleep);
    const groom = clamp(s.groom ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek) * (1 - sleep);
    const knead = clamp(s.knead ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek) * (1 - sleep);

    const calm = (1 - peek) * (1 - scruff * 0.85);
    const idleBreath = Math.sin(elapsed * 2.0) * 0.015;

    // Detect nod-catch micro-startle while dozing
    if (dozeNod < -0.05 && this.prevNodCycle >= -0.05) {
      this.sSquash.kick(-0.75);
      this.onDozeStartle();
    }
    this.prevNodCycle = dozeNod;

    // Angry 3-beat foot/desk-stomp impulse while freshly cross/woken angry
    const angryAge = elapsed - this.angryAt;
    if (cross > 0.25 && angryAge >= 0 && angryAge < 1.55) {
      const beat = Math.floor(angryAge * 3.8);
      if (beat !== this.prevStompBeat && beat < 4) {
        this.prevStompBeat = beat;
        this.sHop.kick(0.95);
        this.sSquash.kick(1.55);
        this.sWobble.kick((beat % 2 === 0 ? 1 : -1) * 0.85);
      }
    }

    // Occasional cute slip-and-catch while stuck to the side of the screen
    if (peek > 0.92 && !privacy) {
      if (this.nextSlipAt < 0) {
        this.nextSlipAt = elapsed + 5.0 + Math.random() * 4.5;
      } else if (elapsed >= this.nextSlipAt) {
        this.slipAt = elapsed;
        this.slipHeaved = false;
        this.nextSlipAt = elapsed + 6.5 + Math.random() * 5.0;
        this.sPeekSlip.kick(2.1);
        this.sSquash.kick(-1.1);
        this.sWobble.kick(s.peekSign * 1.4);
      }
    } else {
      this.nextSlipAt = -1;
    }
    if (!this.slipHeaved && elapsed - this.slipAt > 0.34) {
      this.slipHeaved = true;
      this.sPeekSlip.kick(-1.5);
      this.sSquash.kick(1.3);
    }
    const peekSlip = this.sPeekSlip.step(0, dt) * peek;

    const activity = this.computeActivityState(s, peek, scruff, privacy);
    if (activity.isTyping) {
      this.lastTypingAt = elapsed;
    }
    const recentlyTyping = peek <= 0.08 && scruff < 0.1 && elapsed - this.lastTypingAt < 1.15;
    const pressL = peek <= 0.08 && scruff < 0.1 && activity.pressL;
    const pressR = peek <= 0.08 && scruff < 0.1 && activity.pressR;
    if ((pressL && !this.prevPressL) || (pressR && !this.prevPressR)) {
      this.sSquash.kick(cross > 0.2 ? 0.42 : 0.28);
      this.sHop.kick(cross > 0.2 ? -0.28 : -0.20);
    }
    this.prevPressL = pressL;
    this.prevPressR = pressR;

    if (activity.hasActiveInput) {
      this.lastActiveAt = elapsed;
    }
    const wantIdle = !activity.hasActiveInput && elapsed - this.lastActiveAt > 0.65 ? 1 : 0;
    if (wantIdle !== this.prevWantIdle) {
      this.sIdleBounce.v += wantIdle === 1 ? -0.44 : -0.28;
      this.prevWantIdle = wantIdle;
    }
    this.sIdlePose.hz = wantIdle === 1 ? 2.4 : 4.2;
    this.sIdlePose.damping = wantIdle === 1 ? 0.68 : 0.76;
    const idlePoseRaw = this.sIdlePose.step(wantIdle, dt);
    const idlePose = clamp(idlePoseRaw, 0, 1);
    const activePose = clamp(1 - idlePoseRaw, 0, 1);
    const typingAmt = this.sTyping.step(activity.typingSpringTarget, dt);

    const peekEdgeX = s.peekEdgeX ?? (this.basePos.x + s.peekSign * 1.45);
    const peekHeadY = s.peekHeadY ?? 0.94;
    const peekZPlane = s.peekZPlane ?? (this.basePos.z + 0.25);
    const peekInwardDir = -s.peekSign;
    const idleLife = idlePose * calm * (1 - sleep) * (1 - cross * 0.8);

    const frame: BaseFrameContext = {
      dt,
      elapsed,
      privacy,
      sleep,
      drowsy,
      yawn,
      stretch,
      dozeNod,
      dozeLid,
      peekRaw,
      peek,
      peekOvershoot,
      peekSlip,
      peekEdgeX,
      peekHeadY,
      peekZPlane,
      peekInwardDir,
      scruff,
      scruffSwing,
      scruffBob,
      dragVelX,
      dragVelY,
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
      calm,
      idleBreath,
      idlePoseRaw,
      idlePose,
      activePose,
      idleLife,
      typingAmt,
      recentlyTyping,
      pressL,
      pressR,
      bodyX: 0,
      lean: 0,
      bodyYaw: 0,
      squash: 0,
      hopY: 0,
      wobble: 0,
      wantShiftX: 0,
      wantLean: 0.22 * activePose * (1 - scruff),
    };

    this.onUpdatePreRoot(s, frame);

    const wantShiftX = clamp(frame.wantShiftX, -this.maxShiftX, this.maxShiftX) * calm * activePose;
    const bodyX = this.sBodyX.step(wantShiftX, dt);
    const targetLean =
      clamp(frame.wantLean, 0, 0.38) * calm +
      sleep * this.sleepTargetLean * calm +
      drowsy * 0.11 * calm +
      dozeNod * 0.14 * calm +
      curious * 0.10 * calm +
      knead * 0.14 * calm -
      yawn * 0.10 * calm -
      stretch * 0.16 * calm -
      boop * 0.12 * calm -
      chin * 0.06 * calm -
      cross * 0.06 * calm * (1 - typingAmt);
    const lean = this.sLean.step(targetLean, dt);
    const targetBodyYaw =
      clamp(-bodyX * 0.65, -0.22, 0.22) * calm +
      tailPoke * 0.18 * calm;
    const bodyYaw = this.sBodyYaw.step(targetBodyYaw, dt);
    const bounceY = this.sIdleBounce.step(0, dt) * calm;

    const targetSquash =
      -scruff * 0.12 +
      scruff * scruffBob * 0.10 +
      sleep * 0.06 +
      drowsy * 0.03 +
      boop * 0.08 -
      stretch * 0.08 +
      happy * 0.045 * Math.sin(elapsed * 7.5) +
      cross * 0.03 * Math.sin(elapsed * 8.5);
    const squash = clamp(this.sSquash.step(targetSquash, dt), -0.38, 0.42);
    const hopY = this.sHop.step(0, dt) * 0.11 + Math.abs(Math.sin(elapsed * 5.2)) * 0.025 * happy * calm;
    const wobble = this.sWobble.step(0, dt);

    frame.bodyX = bodyX;
    frame.lean = lean;
    frame.bodyYaw = bodyYaw;
    frame.squash = squash;
    frame.hopY = hopY;
    frame.wobble = wobble;

    const sqScaled = squash * this.rootSquashScale;
    const sy = clamp(1 - sqScaled * 0.22, 0.78, 1.24);
    const sxz = clamp(1 + sqScaled * 0.14, 0.84, 1.20);
    this.modelHolder.scale.set(sxz, sy, sxz);

    const idleRootLife = idleLife * this.idleRootMotionScale;
    const sleepBreath = Math.sin(elapsed * 1.15) * 0.018 * sleep * (1 - peek);
    const drowsySway = Math.sin(elapsed * 0.75) * 0.025 * drowsy * calm;
    const idleSway = Math.sin(elapsed * 1.15) * 0.022 * idleRootLife + drowsySway;
    const idleBob = Math.sin(elapsed * 2.15) * 0.014 * idleRootLife + sleepBreath * 0.6;
    const angryHuffBob = Math.abs(Math.sin(elapsed * 8.5)) * 0.014 * cross;
    const dizzySwayX = Math.sin(dizzyPhase * 0.65) * 0.045 * dizzy * (1 - peek);

    const scruffRoll = clamp(scruffSwing * 0.23, -0.44, 0.44);
    const scruffPivotY = this.headLocalY * 0.82;
    const baseRootX =
      this.basePos.x + bodyX + idleSway + wobble * 0.045 + Math.sin(scruffRoll) * scruffPivotY + dizzySwayX;
    const baseRootY =
      this.basePos.y +
      idleBreath * 0.25 * activePose +
      idleBob +
      bounceY +
      hopY +
      angryHuffBob -
      sleep * this.sleepRootDropY -
      drowsy * 0.02 +
      scruff * 0.16 +
      (1 - Math.cos(scruffRoll)) * (scruffPivotY * 0.55) -
      scruffBob * 0.11;
    const baseRootZ = this.basePos.z + sleep * this.sleepRootFwdZ * calm;

    const idleRootRotX =
      -clamp((s.cameraElevRad ?? 0.42) - 0.06, 0, 0.42) *
        this.idleRootTiltScale *
        this.idleRootMotionScale *
        clamp(idlePoseRaw, -0.05, 1.06) *
        (1 - sleep * 0.65) *
        calm +
      scruffBob * 0.14;
    const dizzyRoll = Math.sin(dizzyPhase * 0.65) * 0.08 * dizzy * (1 - peek);

    if (peek > 0.004) {
      const extraPop = (s.peekHover ?? 0) * 0.12 + peekOvershoot * 0.26;
      const alivePeekSway = Math.sin(elapsed * 1.7) * 0.024 * peek;
      const goalRotZ = s.peekSign * (this.peekTiltRad + peekOvershoot * 0.14) + alivePeekSway + wobble * 0.08 * peek;
      const wantHeadX = peekEdgeX + peekInwardDir * (this.peekHeadInward + extraPop);
      const goalRootX = wantHeadX + Math.sin(goalRotZ) * this.headLocalY;
      const goalRootY =
        peekHeadY + this.peekHeadOffsetY - Math.cos(goalRotZ) * this.headLocalY - Math.max(0, peekSlip) * 0.07 + (s.peekHover ?? 0) * 0.035;
      this.root.position.set(
        mix(baseRootX, goalRootX, peek),
        mix(baseRootY, goalRootY, peek),
        mix(baseRootZ, peekZPlane, peek),
      );
      this.root.rotation.set(
        idleRootRotX * (1 - peek),
        bodyYaw - s.peekSign * (0.16 + (s.peekHover ?? 0) * 0.08) * peek,
        goalRotZ * peek,
      );
    } else {
      this.root.position.set(baseRootX, baseRootY, baseRootZ);
      this.root.rotation.set(idleRootRotX, bodyYaw + idleSway * 1.4, scruffRoll + wobble * 0.06 + dizzyRoll);
    }

    this.onUpdatePostRoot(s, frame);
    this.onUpdateRig(s, frame);

    this.settleEnergy =
      Math.abs(this.sBodyX.v) +
      Math.abs(this.sLean.v) +
      Math.abs(this.sIdlePose.v) * 2 +
      Math.abs(this.sIdleBounce.v) * 2 +
      Math.abs(this.sSquash.v) * 2 +
      Math.abs(this.sHop.v) * 2 +
      Math.abs(this.sWobble.v) * 2 +
      Math.abs(this.sPeekSlip.v) +
      this.onGetSettleEnergy();
  }

  /**
   * Determines whether the character is currently typing/active/idle.
   * Subclasses with custom effectors (e.g. twintails or floating magical items) can override this.
   */
  protected computeActivityState(
    s: CustomModelUpdateState,
    peek: number,
    scruff: number,
    privacy: number,
  ): {
    isTyping: boolean;
    hasActiveInput: boolean;
    typingSpringTarget: number;
    pressL: boolean;
    pressR: boolean;
  } {
    const typingAny =
      s.pawLeftTarget !== null ||
      s.pawRightTarget !== null ||
      s.tailTarget !== null ||
      s.device === 'gamepad';
    const isTyping = peek <= 0.08 && scruff < 0.1 && typingAny;
    const hasActiveInput =
      typingAny ||
      s.mouseTarget !== null ||
      privacy > 0.01 ||
      s.peek > 0.01 ||
      scruff > 0.01;
    return {
      isTyping,
      hasActiveInput,
      typingSpringTarget: typingAny ? 1 : 0,
      pressL: s.pawLeftPress,
      pressR: s.pawRightPress,
    };
  }

  // ---- Subclass hooks ----
  protected onPreSetupScene(_scene: THREE.Group, _animations?: THREE.AnimationClip[]): void {}
  protected onPostNormalizeScene(_scene: THREE.Group): void {}
  protected abstract onSetupRig(scene: THREE.Group): void;
  protected onImpulse(_kind: CustomModelImpulse, _dir: 1 | -1): void {}
  protected onDozeStartle(): void {}
  protected onUpdatePreRoot(_s: CustomModelUpdateState, _frame: BaseFrameContext): void {}
  protected onUpdatePostRoot(_s: CustomModelUpdateState, _frame: BaseFrameContext): void {}
  protected abstract onUpdateRig(s: CustomModelUpdateState, frame: BaseFrameContext): void;
  protected onGetSettleEnergy(): number {
    return 0;
  }

  /**
   * Optional custom key routing. Return `{ handled: true, popupSide }` to override KuroCat's
   * default paw/tail key assignment, or `null` to use KuroCat's standard algorithm.
   */
  public onKeyDown(_keyId: string, _keyWorld: THREE.Vector3, _ctx: KeyRoutingContext): KeyRouteResult | null {
    return null;
  }

  /** Optional key-up notification for models that maintain their own effector slots. */
  public onKeyUp(_keyId: string): void {}

  /** Optional Wardrobe/Crown/SantaHat accessory mount points. */
  public getAccessoryFit(): Character3DAccessoryFit | null {
    return null;
  }

  /** Optional Desktop Sailboat Fishing pose driver; return true when handled. */
  public updateFishingPose(_fishing: Character3DFishingState): boolean {
    return false;
  }

  /** Optional Desktop 3D Cat Café pose driver; return true when handled. */
  public updateCafePose(_cafe: Character3DCafeState): boolean {
    return false;
  }

  /**
   * Optional synchronous pose override for `KuroCatEngine3D.capturePoseDataUrl(...)`.
   * Applies the requested pose immediately and returns a restore callback that reverts
   * all modified transforms without mutating live simulation springs.
   */
  public applySnapshotPose(_pose: 'exhausted' | 'sleep' | 'happy'): (() => void) | null {
    return null;
  }

  public abstract hitTestRay(raycaster: THREE.Raycaster, isPeeking?: boolean): CustomModelHitZone;

  /**
   * Optional normalized `[0..1] x [0..1]` viewport silhouette projection for OS click-through
   * hit-testing. Returns `true` when `out` was populated.
   */
  public getProjectedHitRegions(
    _camera: THREE.Camera,
    _aspect: number,
    _out: ProjectedCustomModelHitRegions,
  ): boolean {
    return false;
  }

  public dispose(): void {
    this.disposed = true;
    this.scopedLights?.dispose();
    this.scopedLights = null;
    this.modelHolder.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry?.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          m?.dispose?.();
        }
      }
    });
    this.root.parent?.remove(this.root);
  }
}
