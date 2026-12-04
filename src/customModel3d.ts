import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { CatModel3DConfig } from './catSkins';
import { Spring1D, Spring3D, clamp, mix } from './keyboard3d';

export type CustomModelDevice = 'keyboard' | 'mouse' | 'trackpad' | 'tablet' | 'gamepad';
export type HairActionMode = 'idle' | 'mouseWrap' | 'tipStrike';

export interface CustomModelUpdateState {
  dt: number;
  elapsed: number;
  device: CustomModelDevice;
  /** Inner-left keyboard (or gamepad) target for her RIGHT hand (armR, screen-left) */
  screenLeftTarget: THREE.Vector3 | null;
  /** Inner-right keyboard (or gamepad) target for her LEFT hand (armL, screen-right) */
  screenRightTarget: THREE.Vector3 | null;
  screenLeftPress: boolean;
  screenRightPress: boolean;
  /** Screen-left twintail (hairChainR): wraps mouse/pad/stylus, or strikes far-left keys */
  hairLeftTarget: THREE.Vector3 | null;
  hairLeftMode: HairActionMode;
  hairLeftPress: boolean;
  /** Screen-right twintail (hairChainL): strikes outer-right keys beyond her shorter left arm */
  hairRightTarget: THREE.Vector3 | null;
  hairRightPress: boolean;
  /** Home-row hover points (screen-left / screen-right) */
  restLeft: THREE.Vector3;
  restRight: THREE.Vector3;
  lookX: number;
  lookY: number;
  hairFlyIdle: boolean;
  privacyClose: number; // 0..1
  sleepAmt: number; // 0..1
  petEnergy: number; // 0..1
  peek: number; // 0..1
  peekSign: number; // -1 | 1
  peekEdgeX?: number;
  peekHeadY?: number;
  peekZPlane?: number;
  peekHover?: number;
  cameraElevRad?: number;
  /** Raw peek spring value including entry overshoot (0..~1.14) */
  peekRaw?: number;
  /** Picked-up (scruff/drag) amount 0..~1.12 */
  scruff?: number;
  /** Pendulum swing while held (-2.2..2.2) */
  scruffSwing?: number;
  /** Vertical bob while held */
  scruffBob?: number;
  dragVelX?: number;
  dragVelY?: number;
  /** Pre-sleep drowsiness 0..1 */
  drowsy?: number;
  /** Idle-vignette envelopes from the shared emotional state machine */
  yawn?: number;
  stretch?: number;
  dozeNod?: number;
  dozeLid?: number;
  /** Grumpy / angry amount 0..1 (e.g. rudely woken up) */
  cross?: number;
  /** Direction she huffs away toward (-1 | 1) */
  huffDir?: number;
  dizzy?: number;
  dizzyPhase?: number;
}

export type CustomModelImpulse =
  | 'pickup'
  | 'land'
  | 'angry'
  | 'wakeAngry'
  | 'peekEnter'
  | 'peekExit'
  | 'fallAsleep';

interface EyeLook {
  rig: BoneRig;
  /** Bone-local scale axis best aligned with the character's up axis */
  scaleIdx: 0 | 1 | 2;
  /** +1 = character L (screen-right), -1 = character R (screen-left) */
  side: 1 | -1;
}

interface BoneRig {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  axisPitchFwd: THREE.Vector3;
  axisYaw: THREE.Vector3;
  axisRoll: THREE.Vector3;
}

interface EyeRig {
  bone: THREE.Object3D;
  restPos: THREE.Vector3;
  axisRight: THREE.Vector3;
  axisUp: THREE.Vector3;
}

interface ArmChain {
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
}

/**
 * Unified 6-bone twintail ribbon chain.
 * Idle float, mouse wrap, and overhead key tip-strike all feed 3D targets into the same
 * arc-length-locked, twist-free camera-facing Bezier ribbon solver (pure single-pass 3D, zero bone scaling).
 */
interface HairChain {
  /** +1 = screen-right (Hair.L), -1 = screen-left (Hair.R) */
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
const TMP_POLE = new THREE.Vector3();
const TMP_ANCESTORS: THREE.Object3D[] = [];

const TMP_BEZ_P0 = new THREE.Vector3();
const TMP_BEZ_C1 = new THREE.Vector3();
const TMP_BEZ_C2 = new THREE.Vector3();
const TMP_BEZ_P3 = new THREE.Vector3();
const TMP_BEZ_PTS = Array.from({ length: HAIR_SAMPLES + 1 }, () => new THREE.Vector3());
const TMP_BEZ_CUM = new Float64Array(HAIR_SAMPLES + 1);

function evalCubicBezier(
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

function findBoneByPrefix(root: THREE.Object3D, prefix: string): THREE.Object3D | null {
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

function makeEyeRig(bone: THREE.Object3D | null, charRoot: THREE.Object3D): EyeRig | null {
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

function makeBoneRig(bone: THREE.Object3D | null, charRoot: THREE.Object3D): BoneRig | null {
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

function applyBoneAngles(rig: BoneRig | null, pitch: number, yaw: number, roll: number): void {
  if (!rig) return;
  TMP_Q1.setFromAxisAngle(rig.axisPitchFwd, pitch);
  TMP_Q2.setFromAxisAngle(rig.axisYaw, yaw);
  TMP_Q3.setFromAxisAngle(rig.axisRoll, roll);
  rig.bone.quaternion.copy(rig.restQuat).multiply(TMP_Q1).multiply(TMP_Q2).multiply(TMP_Q3);
}

function updateBoneMatrixWorldSelf(obj: THREE.Object3D): void {
  obj.updateMatrix();
  if (obj.parent === null) {
    obj.matrixWorld.copy(obj.matrix);
  } else {
    obj.matrixWorld.multiplyMatrices(obj.parent.matrixWorld, obj.matrix);
  }
}

function updateAncestorChainWorld(leaf: THREE.Object3D, stopAt: THREE.Object3D): void {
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

function swingBoneWorld(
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

export class CustomModelRenderer3D {
  public readonly root = new THREE.Group();
  private readonly modelHolder = new THREE.Group();
  private loaded = false;
  private loading = false;
  private disposed = false;

  private headBone: BoneRig | null = null;
  private eyeL: EyeRig | null = null;
  private eyeR: EyeRig | null = null;

  private spineLow: BoneRig | null = null;
  private spineMid: BoneRig | null = null;
  private shoulderL: BoneRig | null = null;
  private shoulderR: BoneRig | null = null;

  private armL: ArmChain | null = null;
  private armR: ArmChain | null = null;

  private hairChainL: HairChain | null = null;
  private hairChainR: HairChain | null = null;

  private thighL: BoneRig | null = null;
  private thighR: BoneRig | null = null;
  private shinL: BoneRig | null = null;
  private shinR: BoneRig | null = null;
  private eyeLookL: EyeLook | null = null;
  private eyeLookR: EyeLook | null = null;
  private readonly irisMeshes: THREE.Mesh[] = [];
  private readonly closedEyelids = new THREE.Group();

  /** Visual FX anchor (anger mark, Zzz, dizzy stars) tracking the centre of her head/hood */
  public readonly fxAnchor = new THREE.Object3D();

  // Slightly under-damped head springs so quick turns overshoot & settle with weight
  private readonly sHeadYaw = new Spring1D(0, 5.2, 0.66);
  private readonly sHeadPitch = new Spring1D(0, 5.2, 0.62);
  private readonly sEyeX = new Spring1D(0, 13, 0.88);
  private readonly sEyeY = new Spring1D(0, 13, 0.88);

  private readonly sBodyX = new Spring1D(0, 2.8, 0.52);
  private readonly sLean = new Spring1D(0, 3.0, 0.54);
  private readonly sBodyYaw = new Spring1D(0, 2.6, 0.58);

  // ---- Weight & bounce layer ----
  /** Volume-preserving squash (+) / stretch (-) pivoting at her feet */
  private readonly sSquash = new Spring1D(0, 3.6, 0.30);
  /** Vertical hop offset (jumps, landings, stomps) */
  private readonly sHop = new Spring1D(0, 3.1, 0.38);
  /** Jelly side-wobble that ripples up the spine and counter-rolls the head */
  private readonly sWobble = new Spring1D(0, 2.3, 0.26);
  /** Legs lag behind the pendulum swing while she's held */
  private readonly sLegSwing = new Spring1D(0, 1.8, 0.22);
  private readonly sFlail = new Spring1D(0, 2.6, 0.62);
  private readonly sCrossArms = new Spring1D(0, 3.4, 0.62);
  private readonly sTyping = new Spring1D(0, 4.0, 0.9);
  private readonly sEyeOpen = new Spring1D(1, 13, 0.78);
  private readonly sPeekSlip = new Spring1D(0, 3.3, 0.34);
  private readonly sWave = new Spring1D(0, 3.0, 0.72);

  private now = 0;
  private pickupAt = -100;
  private landAt = -100;
  private angryAt = -100;
  private wakeAngryAt = -100;
  private peekEnterAt = -100;
  private huffDir: 1 | -1 = 1;
  private blinkAt = -100;
  private blinkDur = 0.13;
  private nextBlinkAt = 1.8;
  private nextSlipAt = -1;
  private slipAt = -100;
  private slipHeaved = true;
  private prevPressL = false;
  private prevPressR = false;
  private prevNodCycle = 0;
  private prevStompBeat = -1;
  private lastTypingAt = -100;
  private readonly sIdlePose = new Spring1D(1, 2.5, 0.70);
  private readonly sIdleBounce = new Spring1D(0, 3.5, 0.56);

  private readonly goalL = new THREE.Vector3();
  private readonly goalR = new THREE.Vector3();
  private readonly fingerL = new THREE.Vector3();
  private readonly fingerR = new THREE.Vector3();
  private readonly fingerTmp = new THREE.Vector3();
  private readonly wristGoalTmp = new THREE.Vector3();
  private readonly hairGoalTmp = new THREE.Vector3();
  private settleEnergy = 0;
  private prevWantIdle = 1;
  private lastActiveAt = -100;
  private headLocalY = 2.02;

  // Keyboard sits at character's hip; single-pass 3D depth handles all occlusion
  private readonly basePos = new THREE.Vector3(0.20, -1.12, 0.10);

  constructor(
    private readonly config: CatModel3DConfig,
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

    const onSuccess = (gltf: GLTF): void => {
      if (this.disposed) return;
      this.setupLoadedScene(gltf.scene);
    };
    const onError = (err: unknown): void => {
      this.loading = false;
      console.warn(`[KuroCat] Failed to load custom model "${this.config.modelFile}":`, err);
    };

    const isTauriRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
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
  }

  private setupLoadedScene(scene: THREE.Group): void {

        const toRemove: THREE.Object3D[] = [];
        scene.traverse((obj) => {
          if ((obj as THREE.Light).isLight || (obj as THREE.Camera).isCamera) {
            toRemove.push(obj);
          } else if (obj instanceof THREE.Mesh) {
            obj.frustumCulled = false;
            obj.castShadow = false;
            obj.receiveShadow = false;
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
          }
        });
        for (const obj of toRemove) {
          obj.parent?.remove(obj);
        }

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

        this.modelHolder.add(scene);
        this.root.updateMatrixWorld(true);

        // Rig surgery: attach orphaned DEF-eye.* to DEF-spine.006 (head) and ORG-shoulder.* to DEF-spine.004 (chest)
        const headRaw = findBoneByPrefix(scene, 'DEF-spine.006');
        const eyeLRaw = findBoneByPrefix(scene, 'DEF-eye.L');
        const eyeRRaw = findBoneByPrefix(scene, 'DEF-eye.R');
        if (headRaw) {
          if (eyeLRaw) headRaw.attach(eyeLRaw);
          if (eyeRRaw) headRaw.attach(eyeRRaw);
        }
        const chestRaw = findBoneByPrefix(scene, 'DEF-spine.004') ?? findBoneByPrefix(scene, 'DEF-spine.003');
        const orgShoulderL = findBoneByPrefix(scene, 'ORG-shoulder.L');
        const orgShoulderR = findBoneByPrefix(scene, 'ORG-shoulder.R');
        if (chestRaw) {
          if (orgShoulderL) chestRaw.attach(orgShoulderL);
          if (orgShoulderR) chestRaw.attach(orgShoulderR);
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
        this.spineLow = makeBoneRig(findBoneByPrefix(scene, 'DEF-spine.002'), this.root);
        this.spineMid = makeBoneRig(findBoneByPrefix(scene, 'DEF-spine.003'), this.root);
        this.shoulderL = makeBoneRig(findBoneByPrefix(scene, 'DEF-shoulder.L') ?? orgShoulderL, this.root);
        this.shoulderR = makeBoneRig(findBoneByPrefix(scene, 'DEF-shoulder.R') ?? orgShoulderR, this.root);

        this.armL = this.makeArm(scene, 'L', 1);
        this.armR = this.makeArm(scene, 'R', -1);

        this.thighL = makeBoneRig(findBoneByPrefix(scene, 'DEF-thigh.L'), this.root);
        this.thighR = makeBoneRig(findBoneByPrefix(scene, 'DEF-thigh.R'), this.root);
        this.shinL = makeBoneRig(findBoneByPrefix(scene, 'DEF-shin.L'), this.root);
        this.shinR = makeBoneRig(findBoneByPrefix(scene, 'DEF-shin.R'), this.root);
        this.eyeLookL = this.makeEyeLook(eyeLRaw, 1);
        this.eyeLookR = this.makeEyeLook(eyeRRaw, -1);

        this.hairChainL = this.makeHairChain(scene, 'L', 1);
        this.hairChainR = this.makeHairChain(scene, 'R', -1);

        // Collect ONLY the iris/highlight/iris-outline meshes whose vertices are actually skinned to DEF-eye.*
        scene.traverse((obj) => {
          const sm = obj as THREE.SkinnedMesh;
          const skinIdx = sm.geometry?.attributes?.skinIndex;
          const skinWgt = sm.geometry?.attributes?.skinWeight;
          if (!sm.isSkinnedMesh || !sm.skeleton || !skinIdx) return;
          const bones = sm.skeleton.bones;
          let usesEye = false;
          for (let vi = 0; vi < Math.min(skinIdx.count, 16); vi++) {
            for (let k = 0; k < 4; k++) {
              if (skinWgt && skinWgt.getComponent(vi, k) <= 0.1) continue;
              const bn = bones[skinIdx.getComponent(vi, k)]?.name ?? '';
              if (/^DEF[-_]?eye/i.test(bn)) {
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
        if (headRaw && (eyeLRaw || eyeRRaw)) {
          const lidMat = new THREE.MeshBasicMaterial({ color: 0x4a2626 });
          const skinCoverMat = new THREE.MeshBasicMaterial({ color: 0xfbe9df });
          const rootQ = this.root.getWorldQuaternion(new THREE.Quaternion());
          const fwdOffset = new THREE.Vector3(0, 0, 0.036).applyQuaternion(rootQ);
          for (const eyeRaw of [eyeLRaw, eyeRRaw]) {
            if (!eyeRaw) continue;
            const eyePair = new THREE.Group();
            const cover = new THREE.Mesh(new THREE.CircleGeometry(0.064, 24), skinCoverMat);
            cover.scale.set(1.16, 0.56, 1);
            cover.position.set(0, 0.024, 0);
            eyePair.add(cover);

            const curve = new THREE.QuadraticBezierCurve3(
              new THREE.Vector3(-0.068, 0.014, 0),
              new THREE.Vector3(0, -0.022, 0.010),
              new THREE.Vector3(0.068, 0.014, 0),
            );
            const lidMesh = new THREE.Mesh(new THREE.TubeGeometry(curve, 14, 0.010, 6, false), lidMat);
            lidMesh.position.set(0, 0, 0.006);
            eyePair.add(lidMesh);

            const eyeWorld = eyeRaw.getWorldPosition(new THREE.Vector3()).add(fwdOffset);
            eyePair.position.copy(eyeWorld);
            eyePair.quaternion.copy(rootQ);
            this.closedEyelids.add(eyePair);
          }
          headRaw.attach(this.closedEyelids);
          this.closedEyelids.visible = false;
        }

        this.root.add(this.fxAnchor);

        this.loaded = true;
        this.loading = false;
        this.onLoaded?.();
  }

  private makeEyeLook(bone: THREE.Object3D | null, side: 1 | -1): EyeLook | null {
    const rig = makeBoneRig(bone, this.root);
    if (!rig) return null;
    const up = rig.axisYaw;
    const ax = Math.abs(up.x);
    const ay = Math.abs(up.y);
    const az = Math.abs(up.z);
    const scaleIdx: 0 | 1 | 2 = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
    return { rig, scaleIdx, side };
  }

  /** One-shot reactions that add weight & bounce (called by the engine on state edges). */
  public impulse(kind: CustomModelImpulse, dir: number = 1): void {
    if (!this.loaded) return;
    const t = this.now;
    const sgn: 1 | -1 = dir < 0 ? -1 : 1;
    const flickHair = (vy: number, spread: number): void => {
      for (const chain of [this.hairChainL, this.hairChainR]) {
        if (!chain) continue;
        chain.tip.v.y += vy;
        chain.tip.v.x += chain.side * spread;
      }
    };
    switch (kind) {
      case 'pickup':
        this.pickupAt = t;
        this.sSquash.kick(-2.8);
        this.sHop.kick(1.4);
        this.sFlail.kick(5.0);
        this.sHeadPitch.kick(2.2);
        flickHair(2.2, 0.6);
        break;
      case 'land':
        this.landAt = t;
        this.sSquash.kick(4.6);
        this.sHop.kick(-1.5);
        this.sHeadPitch.kick(-2.6);
        this.sWobble.kick((Math.random() < 0.5 ? -1 : 1) * 1.6);
        flickHair(-2.6, 0.4);
        break;
      case 'wakeAngry':
        this.wakeAngryAt = t;
        this.angryAt = t;
        this.huffDir = sgn;
        this.prevStompBeat = -1;
        this.sHop.kick(2.6);
        this.sSquash.kick(-3.0);
        this.sHeadPitch.kick(3.0);
        this.sHeadYaw.kick(sgn * 2.4);
        this.sWobble.kick(sgn * 1.4);
        flickHair(3.4, 1.2);
        break;
      case 'angry':
        this.angryAt = t;
        this.huffDir = sgn;
        this.prevStompBeat = -1;
        this.sHop.kick(1.2);
        this.sSquash.kick(-1.8);
        this.sHeadYaw.kick(sgn * 3.0);
        this.sWobble.kick(sgn * 1.0);
        flickHair(2.2, 0.9);
        break;
      case 'peekEnter':
        this.peekEnterAt = t;
        this.nextSlipAt = t + 5.5 + Math.random() * 4;
        this.sSquash.kick(3.0);
        this.sWobble.kick(1.8);
        flickHair(1.6, 0.5);
        break;
      case 'peekExit':
        this.sSquash.kick(3.4);
        this.sHop.kick(1.9);
        this.sWobble.kick(-1.4);
        flickHair(-1.8, 0.3);
        break;
      case 'fallAsleep':
        this.sSquash.kick(1.4);
        this.sHeadPitch.kick(-1.8);
        break;
    }
  }

  private makeArm(scene: THREE.Object3D, s: 'L' | 'R', side: 1 | -1): ArmChain | null {
    const upper = findBoneByPrefix(scene, `DEF-upper_arm.${s}`);
    const fore = findBoneByPrefix(scene, `DEF-forearm.${s}`);
    const hand = findBoneByPrefix(scene, `DEF-hand.${s}`);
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

  private makeHairChain(scene: THREE.Object3D, s: 'L' | 'R', side: 1 | -1): HairChain | null {
    const suffixes = ['', '.001', '.002', '.003', '.004', '.005'];
    const bones: THREE.Object3D[] = [];
    for (const suf of suffixes) {
      const b = findBoneByPrefix(scene, `Hair.${s}${suf}`);
      if (!b) return null;
      bones.push(b);
    }
    let endNode = findBoneByPrefix(scene, `Hair.${s}.005_end`);
    if (!endNode) {
      endNode = new THREE.Object3D();
      endNode.position.set(0, 0.37, 0);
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

  private wristGoalFor(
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

  private solveArm(arm: ArmChain, wristTarget: THREE.Vector3, pole: THREE.Vector3, fingerDir: THREE.Vector3): void {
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
    const dist = clamp(rawDist, Math.abs(a - b) + 1e-4, (a + b) * 0.992);
    const dir = toT.multiplyScalar(1 / Math.max(rawDist, 1e-6));
    const T = TMP_V3.copy(S).addScaledVector(dir, dist);

    const bend = TMP_V6.copy(pole).addScaledVector(dir, -pole.dot(dir));
    if (bend.lengthSq() < 1e-8) bend.set(0, -1, 0);
    bend.normalize();

    const cosA = clamp((a * a + dist * dist - b * b) / (2 * a * dist), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const elbowGoal = TMP_V7.copy(S).addScaledVector(dir, a * cosA).addScaledVector(bend, a * sinA);

    const E0 = arm.fore.getWorldPosition(TMP_V8);
    swingBoneWorld(arm.upper, E0.sub(S), TMP_V9.copy(elbowGoal).sub(S), arm.fore);

    const E1 = arm.fore.getWorldPosition(TMP_V8);
    const W1 = arm.hand.getWorldPosition(TMP_V9);
    swingBoneWorld(arm.fore, W1.sub(E1), TMP_V10.copy(T).sub(E1), arm.hand);

    const handQ = arm.hand.getWorldQuaternion(TMP_Q2);
    const curFinger = TMP_V8.copy(UP).applyQuaternion(handQ);
    swingBoneWorld(arm.hand, curFinger, fingerDir);
  }

  /**
   * Twist-free camera-facing 3D Bezier ribbon solver (zero bone scaling, single-pass 3D).
   * Roots stay behind hat/cheeks/shoulders (z ~ 0.08), while lower strands & cyan tips sweep
   * forward/outward (z ~ 0.72..0.92, y > desk) so they naturally render in front of keyboard & mouse.
   */
  private solveHairRibbon(
    chain: HairChain,
    tipGoal: THREE.Vector3,
    wrapAmt: number,
    strikeAmt: number,
    pressAmt: number,
    elapsed: number,
    phase: number,
  ): void {
    const { bones, lens, totalLen, side } = chain;
    for (const b of bones) b.scale.set(1, 1, 1);
    bones[0].updateWorldMatrix(true, false);

    const P0 = bones[0].getWorldPosition(TMP_BEZ_P0);
    const C1 = TMP_BEZ_C1;
    const C2 = TMP_BEZ_C2;
    const P3 = TMP_BEZ_P3;

    const idleAmt = Math.max(0, 1 - Math.max(wrapAmt, strikeAmt));
    const swayX = Math.sin(elapsed * 2.1 + phase) * 0.035 * idleAmt;
    const swayY = Math.cos(elapsed * 2.7 + phase * 0.8) * 0.028 * idleAmt;

    const buildControls = (slack: number): void => {
      // End point P3: smoothly morphs between floating tip, mouse front-wrap, and keycap top
      P3.set(
        tipGoal.x + wrapAmt * (0.075 + pressAmt * 0.015),
        tipGoal.y + wrapAmt * (0.01 - pressAmt * 0.028) + strikeAmt * mix(0.035, 0.002, pressAmt),
        tipGoal.z + wrapAmt * 0.095,
      );

      // C1: dips gently out from under the hat, then lifts when striking
      const activeAmt = Math.max(wrapAmt, strikeAmt);
      C1.set(
        P0.x + side * (mix(0.30, 0.18, activeAmt) + slack * 0.14) + swayX * 0.4,
        P0.y - mix(0.28 + slack * 0.22, 0.12 - strikeAmt * 0.18, activeAmt),
        P0.z + 0.12 + activeAmt * 0.06 + slack * 0.08,
      );

      // C2: sweeps gracefully UPWARD at the cyan tips when idle (\_ o_o _/), wraps outer-left on mouse, or arches above key
      const idleC2X = -side * (0.30 - slack * 0.08);
      const activeC2X = mix(side * (0.06 + slack * 0.12), -0.19 - slack * 0.16, wrapAmt);
      const c2OutX = mix(idleC2X, activeC2X, activeAmt);
      const idleC2Y = -0.26 - slack * 0.18;
      const activeC2Y =
        mix(0.20 + slack * 0.22, 0.08 + slack * 0.16 - pressAmt * 0.02, wrapAmt) + strikeAmt * 0.08;
      const c2LiftY = mix(idleC2Y, activeC2Y, activeAmt);
      const c2BackZ = mix(-0.08, -0.04, activeAmt);
      C2.set(tipGoal.x + c2OutX + swayX, tipGoal.y + c2LiftY + swayY, tipGoal.z + c2BackZ);
    };

    const measureArc = (slack: number): number => {
      buildControls(slack);
      let acc = 0;
      for (let i = 0; i <= HAIR_SAMPLES; i++) {
        evalCubicBezier(P0, C1, C2, P3, i / HAIR_SAMPLES, TMP_BEZ_PTS[i]);
        if (i > 0) acc += TMP_BEZ_PTS[i].distanceTo(TMP_BEZ_PTS[i - 1]);
        TMP_BEZ_CUM[i] = acc;
      }
      return acc;
    };

    let lo = 0;
    let hi = 1.3;
    if (measureArc(0) < totalLen) {
      for (let it = 0; it < 7; it++) {
        const mid = (lo + hi) * 0.5;
        if (measureArc(mid) < totalLen) lo = mid;
        else hi = mid;
      }
    }
    const curveLen = measureArc((lo + hi) * 0.5);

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
      if (Yw.lengthSq() < 1e-10) Yw.set(0, -1, 0);
      else Yw.normalize();

      // Twist-free ribbon basis: bone +Y along strand, bone +Z facing elevated front camera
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
    const cross = clamp(s.cross ?? 0, 0, 1) * (1 - privacy) * (1 - scruff) * (1 - peek);
    const huff = (s.huffDir ?? this.huffDir) < 0 ? -1 : 1;
    const dizzy = clamp(s.dizzy ?? 0, 0, 1) * (1 - privacy);
    const dizzyPhase = s.dizzyPhase ?? elapsed * 7.2;

    const calm = (1 - peek) * (1 - scruff * 0.85);
    const idleBreath = Math.sin(elapsed * 2.0) * 0.015;

    // Detect nod-catch micro-startle while dozing
    if (dozeNod < -0.05 && this.prevNodCycle >= -0.05) {
      this.sSquash.kick(-0.75);
      this.sHeadPitch.kick(1.35);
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

    // Key-press tactile weight micro-bounce
    const isTyping =
      peek <= 0.08 &&
      scruff < 0.1 &&
      (s.screenLeftTarget !== null || s.screenRightTarget !== null || s.device === 'gamepad');
    if (isTyping) {
      this.lastTypingAt = elapsed;
    }
    const recentlyTyping = peek <= 0.08 && scruff < 0.1 && elapsed - this.lastTypingAt < 1.15;
    const pressL = peek <= 0.08 && scruff < 0.1 && s.screenLeftPress;
    const pressR = peek <= 0.08 && scruff < 0.1 && s.screenRightPress;
    if ((pressL && !this.prevPressL) || (pressR && !this.prevPressR)) {
      this.sSquash.kick(cross > 0.2 ? 0.42 : 0.28);
      this.sHop.kick(cross > 0.2 ? -0.28 : -0.20);
    }
    this.prevPressL = pressL;
    this.prevPressR = pressR;

    const hasActiveInput =
      s.screenLeftTarget !== null ||
      s.screenRightTarget !== null ||
      s.hairLeftTarget !== null ||
      s.hairRightTarget !== null ||
      s.hairLeftMode !== 'idle' ||
      s.device === 'gamepad' ||
      privacy > 0.01 ||
      s.peek > 0.01 ||
      scruff > 0.01;
    if (hasActiveInput) {
      this.lastActiveAt = elapsed;
    }
    const wantIdle = !hasActiveInput && elapsed - this.lastActiveAt > 0.65 ? 1 : 0;
    if (wantIdle !== this.prevWantIdle) {
      this.sIdleBounce.v += wantIdle === 1 ? -0.44 : -0.28;
      this.prevWantIdle = wantIdle;
    }
    this.sIdlePose.hz = wantIdle === 1 ? 2.4 : 4.2;
    this.sIdlePose.damping = wantIdle === 1 ? 0.68 : 0.76;
    const idlePoseRaw = this.sIdlePose.step(wantIdle, dt);
    const idlePose = clamp(idlePoseRaw, 0, 1);
    const activePose = clamp(1 - idlePoseRaw, 0, 1);

    const typingAmt = this.sTyping.step(
      s.screenLeftTarget !== null || s.screenRightTarget !== null || s.device === 'gamepad' ? 1 : 0,
      dt,
    );

    // ---------- 1) Hand goals (arms own the inner/comfortable keyboard zone, or gamepad) ----------
    const fingerL = this.fingerL.set(0, -0.7, 0.7);
    const fingerR = this.fingerR.set(0, -0.7, 0.7);
    const armDevice: CustomModelDevice = s.device === 'gamepad' ? 'gamepad' : 'keyboard';

    this.wristGoalFor(armDevice, s.screenRightTarget ?? s.restRight, 1, this.goalL, fingerL);
    this.wristGoalFor(armDevice, s.screenLeftTarget ?? s.restLeft, -1, this.goalR, fingerR);
    if (!s.screenRightTarget) this.goalL.y += 0.035;
    if (!s.screenLeftTarget) this.goalR.y += 0.035;

    if (sleep > 0.001 || drowsy > 0.01) {
      const droop = clamp(sleep + drowsy * 0.35, 0, 1);
      this.goalL.y = mix(this.goalL.y, s.restRight.y + 0.025, droop);
      this.goalR.y = mix(this.goalR.y, s.restLeft.y + 0.025, droop);
    }

    // ---------- 2) Weight, bounce, body sway & posture ----------
    let wantShiftX = 0;
    let wantLean = 0.22 * activePose * (1 - scruff);
    if (this.armL && this.armR && privacy < 0.5 && activePose > 0.01 && scruff < 0.2) {
      for (const [arm, goal] of [
        [this.armL, this.goalL],
        [this.armR, this.goalR],
      ] as const) {
        const shoulderW = TMP_V2.copy(arm.shoulderLocal).add(this.basePos);
        const d = TMP_V4.copy(goal).sub(shoulderW);
        const dist = d.length();
        const excess = Math.max(0, dist - (arm.lenA + arm.lenB) * 0.90);
        if (excess > 0 && dist > 1e-5) {
          wantShiftX += (d.x / dist) * excess * 0.65;
          wantLean += Math.max(0, d.z / dist) * excess * 0.65;
        }
      }
    }
    wantShiftX = clamp(wantShiftX, -0.12, 0.12) * calm * activePose;
    const bodyX = this.sBodyX.step(wantShiftX, dt);
    const targetLean =
      clamp(wantLean, 0, 0.38) * calm +
      sleep * 0.42 * calm +
      drowsy * 0.11 * calm +
      dozeNod * 0.14 * calm -
      yawn * 0.10 * calm -
      stretch * 0.16 * calm -
      cross * 0.06 * calm * (1 - typingAmt);
    const lean = this.sLean.step(targetLean, dt);
    const targetBodyYaw = clamp(-bodyX * 0.65, -0.18, 0.18) * calm + huff * 0.26 * cross * (1 - typingAmt);
    const bodyYaw = this.sBodyYaw.step(targetBodyYaw, dt);
    const bounceY = this.sIdleBounce.step(0, dt) * calm;

    // Volume-preserving squash & stretch + vertical hop + jelly wobble
    const targetSquash =
      -scruff * 0.12 +
      sleep * 0.06 +
      drowsy * 0.03 -
      stretch * 0.08 +
      cross * 0.03 * Math.sin(elapsed * 8.5);
    const squash = clamp(this.sSquash.step(targetSquash, dt), -0.38, 0.42);
    const hopY = this.sHop.step(0, dt) * 0.11;
    const wobble = this.sWobble.step(0, dt);

    const sy = clamp(1 - squash * 0.22, 0.78, 1.24);
    const sxz = clamp(1 + squash * 0.14, 0.84, 1.20);
    this.modelHolder.scale.set(sxz, sy, sxz);

    const idleLife = idlePose * calm * (1 - sleep) * (1 - cross * 0.8);
    const sleepBreath = Math.sin(elapsed * 1.15) * 0.018 * sleep * (1 - peek);
    const drowsySway = Math.sin(elapsed * 0.75) * 0.025 * drowsy * calm;
    const idleSway = Math.sin(elapsed * 1.15) * 0.022 * idleLife + drowsySway;
    const idleBob = Math.sin(elapsed * 2.15) * 0.014 * idleLife + sleepBreath * 0.6;
    const angryHuffBob = Math.abs(Math.sin(elapsed * 8.5)) * 0.014 * cross;
    const dizzySwayX = Math.sin(dizzyPhase * 0.65) * 0.045 * dizzy * (1 - peek);

    const baseRootX = this.basePos.x + bodyX + idleSway + wobble * 0.045 - scruffSwing * 0.045 + dizzySwayX;
    const baseRootY =
      this.basePos.y +
      idleBreath * 0.25 * activePose +
      idleBob +
      bounceY +
      hopY +
      angryHuffBob -
      sleep * 0.24 -
      drowsy * 0.02 +
      scruff * 0.22 -
      scruffBob * 0.11;
    const baseRootZ = this.basePos.z + sleep * 0.08 * calm;
    const peekEdgeX = s.peekEdgeX ?? (this.basePos.x + s.peekSign * 1.45);
    const peekHeadY = s.peekHeadY ?? 0.94;
    const peekZPlane = s.peekZPlane ?? (this.basePos.z + 0.25);
    const peekInwardDir = -s.peekSign;

    const idleRootRotX =
      -clamp((s.cameraElevRad ?? 0.42) - 0.06, 0, 0.42) *
        clamp(idlePoseRaw, -0.05, 1.06) *
        (1 - sleep * 0.65) *
        calm +
      scruffBob * 0.12;
    const scruffRoll = scruffSwing * 0.27;
    const dizzyRoll = Math.sin(dizzyPhase * 0.65) * 0.08 * dizzy * (1 - peek);

    if (peek > 0.004) {
      const extraPop = (s.peekHover ?? 0) * 0.12 + peekOvershoot * 0.26;
      const alivePeekSway = Math.sin(elapsed * 1.7) * 0.024 * peek;
      const goalRotZ = s.peekSign * (1.12 + peekOvershoot * 0.16) + alivePeekSway + wobble * 0.08 * peek;
      const wantHeadX = peekEdgeX + peekInwardDir * (0.28 + extraPop);
      const goalRootX = wantHeadX + Math.sin(goalRotZ) * this.headLocalY;
      const goalRootY = peekHeadY - Math.cos(goalRotZ) * this.headLocalY - Math.max(0, peekSlip) * 0.07 + (s.peekHover ?? 0) * 0.035;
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

    const sideLean = clamp(-bodyX * 0.30, -0.10, 0.10);
    const idleChestBreath = Math.sin(elapsed * 2.15 - 0.35) * 0.024 * idleLife + sleepBreath * 1.4;
    const angryChest = Math.sin(elapsed * 8.5) * 0.032 * cross;
    const idleSpineSway = Math.cos(elapsed * 1.15) * 0.028 * idleLife;
    applyBoneAngles(
      this.spineLow,
      -lean * 0.45 - sleep * 0.26 + idleChestBreath * 0.4 + angryChest * 0.4,
      idleSway * 0.9 + huff * 0.08 * cross * (1 - typingAmt),
      sideLean * 0.5 + idleSpineSway * 0.5 + wobble * 0.10 - scruffSwing * 0.08,
    );
    applyBoneAngles(
      this.spineMid,
      -lean * 0.55 - sleep * 0.30 + idleChestBreath * 0.8 + angryChest,
      idleSway * 0.6 + huff * 0.12 * cross * (1 - typingAmt),
      sideLean * 0.5 + idleSpineSway * 0.6 + wobble * 0.12 - scruffSwing * 0.10,
    );
    const shSleep = sleep * (1 - scruff) * (1 - peek);
    applyBoneAngles(this.shoulderL, -0.18 * shSleep, 0.14 * shSleep, 0.10 * shSleep);
    applyBoneAngles(this.shoulderR, -0.18 * shSleep, -0.14 * shSleep, -0.10 * shSleep);

    // ---------- 2.5) Dangling / kicking legs when picked up (or jumping) ----------
    const legSwing = this.sLegSwing.step(scruffSwing * 0.9, dt);
    const flail = this.sFlail.step(scruff > 0.25 ? 1 : 0, dt);
    const legActive = clamp(scruff * 1.15 + Math.abs(hopY) * 1.2 + Math.abs(legSwing) * 0.25, 0, 1);
    if (legActive > 0.004) {
      const kickL = Math.sin(elapsed * 10.5) * 0.22 * flail;
      const kickR = Math.sin(elapsed * 10.5 + Math.PI) * 0.22 * flail;
      const airTuck = scruff * 0.24 + Math.max(0, hopY) * 0.5;
      const legLag = (legSwing - scruffSwing * 0.45) * 0.24;
      applyBoneAngles(this.thighL, airTuck + kickL, 0, 0.08 * scruff + legLag);
      applyBoneAngles(this.thighR, airTuck + kickR, 0, -0.08 * scruff + legLag);
      applyBoneAngles(this.shinL, -0.52 * scruff + Math.max(0, -kickL) * 0.45 - Math.max(0, hopY) * 0.6, 0, 0);
      applyBoneAngles(this.shinR, -0.52 * scruff + Math.max(0, -kickR) * 0.45 - Math.max(0, hopY) * 0.6, 0, 0);
    } else {
      applyBoneAngles(this.thighL, 0, 0, 0);
      applyBoneAngles(this.thighR, 0, 0, 0);
      applyBoneAngles(this.shinL, 0, 0, 0);
      applyBoneAngles(this.shinR, 0, 0, 0);
    }

    // ---------- 3) Head + eyes ----------
    const wantCrossArms = cross > 0.05 && !recentlyTyping && sleep < 0.1 ? cross : 0;
    const crossBlend = clamp(this.sCrossArms.step(wantCrossArms, dt), 0, 1);

    const idleHeadYaw = Math.sin(elapsed * 0.85) * 0.035 * idleLife;
    const idleHeadPitch = Math.sin(elapsed * 2.15 - 0.7) * 0.022 * idleLife;
    const idleHeadRoll = Math.cos(elapsed * 1.15 + 0.4) * 0.032 * idleLife;
    const peekLookBias = peek * -s.peekSign * 0.14;
    const dizzyHeadYaw = Math.sin(dizzyPhase * 0.9) * 0.16 * dizzy;
    const dizzyHeadRoll = Math.cos(dizzyPhase * 0.7) * 0.14 * dizzy;

    const goalYaw =
      (s.lookX * 0.24 + peekLookBias) * (1 - privacy) * (1 - sleep * 0.75) * (1 - crossBlend * 0.85) -
      bodyYaw * 0.6 +
      idleHeadYaw +
      huff * 0.42 * crossBlend +
      dizzyHeadYaw;
    const goalPitch =
      s.lookY * 0.16 * (1 - sleep) * (1 - crossBlend * 0.85) +
      lean * 0.55 +
      sleep * 0.48 -
      drowsy * 0.16 -
      dozeNod * 0.34 +
      yawn * 0.24 +
      stretch * 0.14 +
      crossBlend * 0.24 -
      scruff * 0.14 -
      privacy * 0.14 -
      idleBreath * 0.35 * activePose +
      idleHeadPitch;
    const goalRoll =
      -s.lookX * 0.06 * (1 - privacy) * (1 - sleep) +
      Math.sin(elapsed * 1.4) * 0.025 * s.petEnergy +
      idleHeadRoll +
      sleep * 0.06 +
      scruffSwing * 0.16 +
      Math.sin(elapsed * 5.0) * 0.05 * scruff +
      Math.sin(elapsed * 0.9) * 0.08 * drowsy +
      huff * 0.12 * crossBlend +
      s.peekSign * 0.12 * (s.peekHover ?? 0) * peek -
      wobble * 0.10 +
      dizzyHeadRoll;

    const headYaw = this.sHeadYaw.step(goalYaw, dt);
    const headPitch = this.sHeadPitch.step(goalPitch, dt);
    applyBoneAngles(this.headBone, headPitch, headYaw, goalRoll);

    // Keep irises at normal scale; swap them for curved closed-eyelid arcs when sleeping or in privacy mode
    this.sEyeOpen.step(1, dt);
    const eyesClosed = sleep > 0.45 || privacy > 0.45;
    for (const m of this.irisMeshes) m.visible = !eyesClosed;
    this.closedEyelids.visible = eyesClosed;

    const scruffEyeX = scruff > 0.15 ? Math.cos(elapsed * 8.5) * 0.011 * scruff : 0;
    const scruffEyeY = scruff > 0.15 ? Math.sin(elapsed * 8.5) * 0.008 * scruff : 0;
    const dizzyEyeX = dizzy > 0.05 ? Math.cos(dizzyPhase) * 0.012 * dizzy : 0;
    const dizzyEyeY = dizzy > 0.05 ? Math.sin(dizzyPhase) * 0.009 * dizzy : 0;

    const rawEyeTargetX =
      (s.lookX * 0.024 * (1 - crossBlend * 0.85) + peek * -s.peekSign * 0.012 + huff * 0.014 * crossBlend) *
        (1 - privacy) *
        (1 - sleep) *
        (1 - scruff) +
      scruffEyeX +
      dizzyEyeX;
    const rawEyeTargetY =
      (s.lookY * 0.015 * (1 - crossBlend * 0.85) + crossBlend * 0.011) * (1 - privacy) * (1 - sleep) * (1 - scruff) +
      scruffEyeY +
      dizzyEyeY;

    const eyeX = clamp(this.sEyeX.step(clamp(rawEyeTargetX, -0.022, 0.022), dt), -0.024, 0.024);
    const eyeY = clamp(this.sEyeY.step(clamp(rawEyeTargetY, -0.015, 0.015), dt), -0.016, 0.016);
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
    if (this.hairChainL?.bones[0]) updateAncestorChainWorld(this.hairChainL.bones[0], this.root);
    if (this.hairChainR?.bones[0]) updateAncestorChainWorld(this.hairChainR.bones[0], this.root);

    // Sync FX anchor (anger mark, Zzz, dizzy stars) to her head center in root-aligned axes
    if (this.headBone) {
      const headW = this.headBone.bone.getWorldPosition(TMP_V1);
      const rootQ = this.root.getWorldQuaternion(TMP_Q1);
      headW.add(TMP_V2.set(0, 0.22, 0.04).applyQuaternion(rootQ));
      this.root.worldToLocal(headW);
      this.fxAnchor.position.copy(headW);
      this.fxAnchor.quaternion.identity();
      updateBoneMatrixWorldSelf(this.fxAnchor);
    }

    // ---------- 3.5) Override hand goals for special states ----------
    if (crossBlend > 0.01 && this.armL && this.armR) {
      const shL = this.armL.upper.getWorldPosition(TMP_V2);
      const shR = this.armR.upper.getWorldPosition(TMP_V3);
      const chestX = (shL.x + shR.x) * 0.5;
      const chestY = (shL.y + shR.y) * 0.5 - 0.14;
      const chestZ = (shL.z + shR.z) * 0.5 + 0.20;
      this.goalL.lerp(TMP_V4.set(chestX - 0.15, chestY + 0.015, chestZ + 0.01), crossBlend);
      this.goalR.lerp(TMP_V4.set(chestX + 0.15, chestY - 0.015, chestZ + 0.045), crossBlend);
      fingerL.lerp(TMP_V4.set(-0.92, 0.18, -0.34).normalize(), crossBlend).normalize();
      fingerR.lerp(TMP_V4.set(0.92, 0.18, -0.34).normalize(), crossBlend).normalize();
    }

    if (yawn > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const hw = this.headBone.bone.getWorldPosition(TMP_V2);
      this.goalL.lerp(TMP_V4.set(hw.x + 0.06, hw.y + 0.13, hw.z + 0.25), yawn * 0.92);
      fingerL.lerp(TMP_V4.set(-0.2, 0.9, 0.35).normalize(), yawn).normalize();
    }

    if (stretch > 0.01 && !recentlyTyping && scruff < 0.1 && peek < 0.1) {
      const syLift = this.basePos.y + 1.88;
      this.goalL.lerp(TMP_V4.set(this.basePos.x + 0.38, syLift, this.basePos.z + 0.22), stretch);
      this.goalR.lerp(TMP_V4.set(this.basePos.x - 0.38, syLift, this.basePos.z + 0.22), stretch);
      fingerL.lerp(TMP_V4.set(0.2, 0.95, 0.2).normalize(), stretch).normalize();
      fingerR.lerp(TMP_V4.set(-0.2, 0.95, 0.2).normalize(), stretch).normalize();
    }

    if (scruff > 0.01) {
      const flailWaveL = Math.sin(elapsed * 12.5) * 0.09 * flail;
      const flailWaveR = Math.sin(elapsed * 12.5 + 1.9) * 0.09 * flail;
      const hipY = this.root.position.y + 0.88;
      this.goalL.lerp(TMP_V4.set(this.root.position.x + 0.34, hipY + flailWaveL, this.root.position.z + 0.18), scruff);
      this.goalR.lerp(TMP_V4.set(this.root.position.x - 0.34, hipY + flailWaveR, this.root.position.z + 0.18), scruff);
      fingerL.lerp(TMP_V4.set(0.2, -0.85, 0.45).normalize(), scruff).normalize();
      fingerR.lerp(TMP_V4.set(-0.2, -0.85, 0.45).normalize(), scruff).normalize();
    }

    if (sleep > 0.01 && scruff < 0.1 && peek < 0.1 && this.headBone) {
      const headW = this.headBone.bone.getWorldPosition(TMP_V2);
      const keyTopY = Math.max(s.restLeft.y, s.restRight.y);
      const keyZ = (s.restLeft.z + s.restRight.z) * 0.5;
      const armY = keyTopY + 0.055;
      const armZ = Math.max(keyZ + 0.03, headW.z + 0.14);
      this.goalL.lerp(TMP_V4.set(headW.x + 0.035, armY + 0.008, armZ + 0.015), sleep);
      this.goalR.lerp(TMP_V4.set(headW.x - 0.035, armY - 0.008, armZ - 0.015), sleep);
      fingerL.lerp(TMP_V4.set(-0.96, -0.05, 0.28).normalize(), sleep).normalize();
      fingerR.lerp(TMP_V4.set(0.96, -0.05, 0.28).normalize(), sleep).normalize();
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
      // Use tilted head world Z so arms don't over-extend in +Z when root yaw swings head/shoulders back
      const headWorldZ = this.headBone ? this.headBone.bone.getWorldPosition(TMP_V2).z : peekZPlane;
      const gripZ = Math.min(peekZPlane + 0.18, headWorldZ + 0.28);
      // armL (+1) is upper on right edge (peekSign=+1, rotZ>0); armR (-1) is upper on left edge (peekSign=-1, rotZ<0)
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

    // ---------- 4) Two-bone IK arms ----------
    const breathe = Math.sin(elapsed * 2.0) * 0.006;
    const ikBlendL = clamp(
      Math.max(typingAmt, privacy, peek, scruff, crossBlend, yawn, stretch, sleep),
      0,
      1,
    );
    const ikBlendR = clamp(
      Math.max(typingAmt, privacy, peek, scruff, crossBlend, stretch, sleep),
      0,
      1,
    );
    const allowPress = crossBlend < 0.2;
    for (const [arm, goal, finger, pressed, ikBlend] of [
      [this.armL, this.goalL, fingerL, allowPress && pressR, ikBlendL],
      [this.armR, this.goalR, fingerR, allowPress && pressL, ikBlendR],
    ] as const) {
      if (!arm) continue;
      const armIdleRest = clamp(idlePose * (1 - ikBlend), 0, 1);
      if (!arm.hasWrist) {
        arm.wrist.x.copy(goal);
        arm.wrist.v.set(0, 0, 0);
        arm.hasWrist = true;
      }
      const press = arm.press.step(pressed ? 1 : 0, dt);
      const travel = Math.hypot(arm.wrist.x.x - goal.x, arm.wrist.x.z - goal.z);
      const g = this.wristGoalTmp.copy(goal);
      g.y += Math.min(0.08, travel * 0.50) - press * 0.03 * (1 - privacy) + breathe;
      const w = arm.wrist.step(g, dt);
      const fd = this.fingerTmp.copy(finger);
      fd.y -= press * 0.35 * (1 - privacy);
      fd.normalize();
      const pole = TMP_POLE.set(
        mix(arm.side * mix(0.65, 0.96, Math.max(crossBlend, stretch, sleep)) * (1 - privacy * 0.45), s.peekSign * 0.55, peek),
        mix(mix(mix(mix(-0.45, -0.85, privacy), 0.25, stretch), -0.08, sleep), -0.35, peek),
        mix(mix(mix(-0.6, 0.45, stretch), -0.05, sleep), -0.75, peek),
      ).normalize();
      this.solveArm(arm, w, pole, fd);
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

    // ---------- 5) Unified twist-free 3D magic twintails ----------
    const disableHairTargets = privacy > 0.3 || peek > 0.08 || scruff > 0.15;
    for (const [chain, activeTarget, mode, pressed, phase] of [
      [
        this.hairChainL,
        disableHairTargets ? null : s.hairRightTarget,
        (s.hairRightTarget && !disableHairTargets ? 'tipStrike' : 'idle') as HairActionMode,
        !disableHairTargets && s.hairRightPress,
        0.0,
      ],
      [
        this.hairChainR,
        disableHairTargets ? null : s.hairLeftTarget,
        disableHairTargets ? ('idle' as HairActionMode) : s.hairLeftMode,
        !disableHairTargets && s.hairLeftPress,
        2.4,
      ],
    ] as const) {
      if (!chain) continue;

      const goal = this.hairGoalTmp;
      if (activeTarget) {
        goal.copy(activeTarget);
      } else {
        chain.bones[0].updateWorldMatrix(true, false);
        const rootW = chain.bones[0].getWorldPosition(TMP_V1);
        const scruffTrailX = -scruffSwing * 0.24;
        const scruffTrailY = scruffBob * 0.18 + scruff * 0.08;
        const drowsyDroopY = -drowsy * 0.08 - sleep * 0.18;
        const bounceLagY = -this.sHop.v * 0.03;
        const hairSwayScale = 1 - sleep * 0.85;

        goal.set(
          rootW.x + chain.side * mix(1.02, 0.85, sleep) + Math.sin(elapsed * 1.7 + phase) * 0.045 * hairSwayScale + scruffTrailX,
          rootW.y +
            0.12 +
            drowsyDroopY +
            scruffTrailY +
            bounceLagY +
            Math.cos(elapsed * 2.2 + phase * 0.7) * 0.055 * (1 - sleep) * (1 - drowsy * 0.5),
          rootW.z + mix(0.34, 0.86, sleep) + Math.sin(elapsed * 1.4 + phase * 1.3) * 0.035 * hairSwayScale,
        );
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
      // Track mouse 1:1 with snappy spring; bounce & float dynamically otherwise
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
        drowsy > 0.01;
      if (forceActiveHair) {
        this.solveHairRibbon(chain, tipSmoothed, wrapAmt, strikeAmt, pressAmt, elapsed, phase);
        if (!s.hairFlyIdle && idlePose > 0.001 && peek < 0.01 && scruff < 0.01) {
          for (let i = 0; i < chain.bones.length; i++) {
            chain.bones[i].quaternion.slerp(chain.restQuats[i], idlePose);
          }
        }
      } else {
        for (let i = 0; i < chain.bones.length; i++) {
          chain.bones[i].quaternion.copy(chain.restQuats[i]);
        }
      }
    }

    // ---------- 6) Settle energy ----------
    const wv = (this.armL?.wrist.v.length() ?? 0) + (this.armR?.wrist.v.length() ?? 0);
    const hv =
      (this.hairChainL?.tip.v.length() ?? 0) +
      (this.hairChainR?.tip.v.length() ?? 0) +
      Math.abs(this.hairChainL?.wrapBlend.v ?? 0) +
      Math.abs(this.hairChainR?.wrapBlend.v ?? 0) +
      Math.abs(this.hairChainL?.strikeBlend.v ?? 0) +
      Math.abs(this.hairChainR?.strikeBlend.v ?? 0);
    this.settleEnergy =
      Math.abs(this.sHeadYaw.v) +
      Math.abs(this.sHeadPitch.v) +
      Math.abs(this.sBodyX.v) +
      Math.abs(this.sLean.v) +
      Math.abs(this.sIdlePose.v) * 2 +
      Math.abs(this.sIdleBounce.v) * 2 +
      Math.abs(this.sSquash.v) * 2 +
      Math.abs(this.sHop.v) * 2 +
      Math.abs(this.sWobble.v) * 2 +
      Math.abs(this.sLegSwing.v) +
      Math.abs(this.sFlail.v) +
      Math.abs(this.sCrossArms.v) +
      Math.abs(this.sEyeOpen.v) +
      Math.abs(this.sPeekSlip.v) +
      Math.abs(this.sWave.v) +
      Math.abs(this.sEyeX.v) * 0.1 +
      wv +
      hv;
  }

  /**
   * Accurate bone-capsule/sphere hit test matching her animated head, hair twintails, and body/skirt.
   */
  public hitTestRay(raycaster: THREE.Raycaster, isPeeking = false): 'head' | 'nose' | 'chin' | 'tail' | 'body' | null {
    if (!this.loaded || !this.root.visible) return null;
    this.root.updateMatrixWorld(true);
    const ray = raycaster.ray;
    const closest = TMP_V1;
    const segClosest = TMP_V2;
    const rootQuat = this.root.getWorldQuaternion(TMP_Q1);
    const invRootQuat = TMP_Q2.copy(rootQuat).invert();

    // 1) Head / face / chin (centered above DEF-spine.006 in root space to cover her full pink cat-hoodie even when tilted)
    if (this.headBone) {
      const headBase = this.headBone.bone.getWorldPosition(TMP_V3);
      const headOffset = TMP_V4.set(0, 0.20, 0.02).applyQuaternion(rootQuat);
      const headCenter = headOffset.add(headBase);
      const distSq = ray.distanceSqToPoint(headCenter);
      if (distSq <= 0.40 * 0.40) {
        ray.closestPointToPoint(headCenter, closest);
        const localDelta = closest.sub(headCenter).applyQuaternion(invRootQuat);
        const dx = localDelta.x;
        const dy = localDelta.y;
        if (Math.abs(dx) < 0.15 && dy > -0.16 && dy < 0.06) return 'nose';
        if (Math.abs(dx) < 0.17 && dy <= -0.16 && dy > -0.34) return 'chin';
        return 'head';
      }
    }

    // While peeking from the side of the screen, only her peeking head & gripping hands are on-screen;
    // keep torso, skirt, boots, and edge-tucked twintails non-interactive.
    if (isPeeking) {
      for (const arm of [this.armL, this.armR]) {
        if (!arm) continue;
        const pHa = arm.hand.getWorldPosition(TMP_V3);
        if (ray.distanceSqToPoint(pHa) <= 0.16 * 0.16) {
          return 'head';
        }
      }
      return null;
    }

    // 2) Twintails ('tail' zone) along their animated 6-bone chains
    for (const chain of [this.hairChainL, this.hairChainR]) {
      if (!chain) continue;
      for (let i = 0; i < chain.bones.length - 1; i++) {
        const a = chain.bones[i].getWorldPosition(TMP_V3);
        const b = chain.bones[i + 1].getWorldPosition(TMP_V4);
        const dSq = ray.distanceSqToSegment(a, b, closest, segClosest);
        if (dSq <= 0.15 * 0.15) {
          return 'tail';
        }
      }
    }

    // 3) Arms & hands ('body' zone)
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

    // 4) Torso, skirt, and boots ('body' zone)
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

  public dispose(): void {
    this.disposed = true;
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
