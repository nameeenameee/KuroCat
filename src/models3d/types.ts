import type * as THREE from 'three';
import type { TailKeyMode } from '../tailKeyTypes';

export type CustomModelDevice = 'keyboard' | 'mouse' | 'trackpad' | 'tablet' | 'gamepad';
export type HairActionMode = 'idle' | 'mouseWrap' | 'tipStrike';
export type CustomModelHitZone = 'head' | 'nose' | 'chin' | 'tail' | 'body' | null;

export type CustomModelImpulse =
  | 'pickup'
  | 'land'
  | 'angry'
  | 'wakeAngry'
  | 'peekEnter'
  | 'peekExit'
  | 'fallAsleep'
  | 'boop'
  | 'tailPoke'
  | 'happy';

export interface KeyRoutingContext {
  elapsed: number;
  pointerBusy: boolean;
  /** KuroCat's Tail Key menu mode (`'off' | 'edge' | 'smart' | 'custom'`). */
  tailKeyMode?: TailKeyMode;
  /** True when `tailKeyMode === 'custom'` and this key is in the user's custom tail-key set. */
  isCustomTailKey?: boolean;
  keyTopWorld: (keyId: string, out: THREE.Vector3) => THREE.Vector3;
}

export interface KeyRouteResult {
  handled: boolean;
  popupSide: 1 | -1;
}

export interface DeskTargetProvider {
  keyTopWorld: (keyId: string, out: THREE.Vector3) => THREE.Vector3;
  mouseTopWorld: (out: THREE.Vector3) => THREE.Vector3;
  /** World-space position and orientation (forward +Z, up +Y) of the palm anchor attached to the 3D mouse. */
  mousePalmAnchorWorld?: (
    outPos: THREE.Vector3,
    outForward?: THREE.Vector3,
    outUp?: THREE.Vector3,
  ) => THREE.Vector3;
  /** Gently couples the mouse's horizontal desk position to follow the character's palm anchor while gripping. */
  syncMouseToPalmAnchor?: (palmWorld: THREE.Vector3, weight: number) => void;
  resolveMouseCollision?: (worldPoint: THREE.Vector3, radius: number, out: THREE.Vector3) => boolean;
  gamepadLimbTargets: (
    outL: THREE.Vector3,
    outR: THREE.Vector3,
    outTail: THREE.Vector3,
  ) => { leftPressed: boolean; rightPressed: boolean; tailActive: boolean };
  leftMouseDown: boolean;
  rightMouseDown: boolean;
  padEnabled: boolean;
  padPressed: boolean;
  padActive: boolean;
}

export interface CustomModelUpdateState {
  dt: number;
  elapsed: number;
  device: CustomModelDevice;

  /** Standard KuroCat-style paw & tail targets (populated when model does not override key routing). */
  pawLeftTarget: THREE.Vector3 | null;
  pawRightTarget: THREE.Vector3 | null;
  pawLeftPress: boolean;
  pawRightPress: boolean;
  tailTarget: THREE.Vector3 | null;
  tailPress: boolean;
  mouseTarget: THREE.Vector3 | null;
  mousePress: boolean;

  /** Home-row hover points (screen-left / screen-right). */
  restLeft: THREE.Vector3;
  restRight: THREE.Vector3;

  /** Desk target provider for models that compute their own multi-effector targets. */
  desk: DeskTargetProvider;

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
  /** Nose boop recoil 0..1 */
  boop?: number;
  /** Chin scratch bliss 0..1 */
  chin?: number;
  /** Happy / called-by-name joy 0..1 */
  happy?: number;
  /** Curious head-tilt 0..1 */
  curious?: number;
  /** Startled tail/twintail poke glance 0..1 */
  tailPoke?: number;
  /** AI companion thinking mode 0..1 */
  thinking?: number;
  /** Seconds elapsed since last user input (keyboard, mouse, gamepad, interaction). */
  idleSec?: number;
  /** Idle vignettes: groom & knead 0..1 */
  groom?: number;
  knead?: number;
  /** Live gamepad input snapshot when device === 'gamepad' */
  gamepad?: {
    lx: number;
    ly: number;
    rx: number;
    ry: number;
    lt: number;
    rt: number;
    buttons: number;
  };
}

/**
 * Live normalized `[0..1] x [0..1]` viewport hit regions projected from the active 3D model
 * and desk so the OS click-through / cursor-capture hitbox always hugs the rendered silhouette.
 */
export interface ProjectedCustomModelHitRegions {
  head: [number, number, number, number];
  torso: [number, number, number, number];
  armL: [number, number, number, number, number];
  armR: [number, number, number, number, number];
  legs: [number, number, number, number];
  tail: [number, number, number, number, number];
  desk: [number, number, number, number];
}
