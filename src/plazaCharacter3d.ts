import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import type { Character3DAdapter, Character3DFrameState } from './customCharacterTypes';
import {
  createScopedAnimeLights,
  disposeGlbObject,
  loadGlbModel,
  type GlbHumanoidRig,
  type ScopedAnimeLights,
} from './glbCharacter3d';
import type {
  Glb3DSpec,
  Procedural3DSpec,
  ProceduralMount,
  ProceduralShape,
} from './wardrobeTypes';

export type PlazaCharacter3DInput =
  | { kind: 'procedural_3d'; id: string; procedural3d: Procedural3DSpec }
  | { kind: 'glb_3d'; id: string; glb3d: Glb3DSpec };

const MOUNT_PIVOTS: Record<ProceduralMount, [number, number, number]> = {
  body: [0, 0, 0],
  head: [0, 1.05, 0],
  leftArm: [-0.45, 0.72, 0.1],
  rightArm: [0.45, 0.72, 0.1],
  tail: [0, 0.45, -0.4],
  prop: [0, 0, 0],
};

function clampNum(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function createPrimitiveGeometry(shape: ProceduralShape): THREE.BufferGeometry {
  switch (shape) {
    case 'sphere':
    case 'ellipsoid':
      return new THREE.SphereGeometry(1, 24, 18);
    case 'box':
      return new THREE.BoxGeometry(1, 1, 1);
    case 'roundedBox':
      return new RoundedBoxGeometry(1, 1, 1, 4, 0.16);
    case 'cylinder':
      return new THREE.CylinderGeometry(0.5, 0.5, 1, 22);
    case 'cone':
      return new THREE.ConeGeometry(0.5, 1, 22);
    case 'torus':
      return new THREE.TorusGeometry(0.5, 0.16, 14, 28);
    case 'capsule':
      return new THREE.CapsuleGeometry(0.35, 0.45, 8, 16);
    default:
      return new THREE.SphereGeometry(1, 20, 14);
  }
}

function parseHexColor(hex: string | undefined, fallback: number): THREE.Color {
  try {
    return new THREE.Color(hex || fallback);
  } catch {
    return new THREE.Color(fallback);
  }
}

/**
 * Desktop Three.js adapter for Skin Plaza `kind: "procedural_3d"` characters.
 * Uses the exact unit-primitive geometry & mount hierarchy from Skin Plaza so models
 * match preview proportions 1:1 while interacting with KuroCat's real 3D mechanical keyboard.
 */
export class PlazaProcedural3DAdapter implements Character3DAdapter {
  public readonly id: string;
  public readonly root = new THREE.Group();

  private readonly lights: ScopedAnimeLights;
  private readonly charGroup = new THREE.Group();
  private readonly mounts: Record<ProceduralMount, THREE.Group>;
  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];

  private visible = false;
  private disposed = false;

  // Strictly phase-accumulated clocks (zero elapsed * dynamicFreq glitches)
  private breathPhase = 0;
  private tailPhase = 0;
  private leftTap = 0;
  private rightTap = 0;
  private leftKickUntil = 0;
  private rightKickUntil = 0;
  private boopBounce = 0;

  constructor(id: string, spec: Procedural3DSpec) {
    this.id = id;
    this.root.name = `PlazaProcedural3D_${id}`;
    this.root.visible = false;

    this.lights = createScopedAnimeLights(1.05);
    this.lights.setEnabled(false);
    this.root.add(this.lights.group);
    this.root.add(this.charGroup);

    const mounts = {} as Record<ProceduralMount, THREE.Group>;
    (['body', 'head', 'leftArm', 'rightArm', 'tail', 'prop'] as ProceduralMount[]).forEach((m) => {
      const g = new THREE.Group();
      g.name = `mount_${m}`;
      const [px, py, pz] = MOUNT_PIVOTS[m];
      g.position.set(px, py, pz);
      mounts[m] = g;
      if (m === 'body' || m === 'prop') {
        this.charGroup.add(g);
      } else {
        mounts.body.add(g);
      }
    });
    this.mounts = mounts;

    const geoCache = new Map<ProceduralShape, THREE.BufferGeometry>();
    for (const prim of (spec.primitives || []).slice(0, 128)) {
      const mountKey: ProceduralMount =
        prim.mount && mounts[prim.mount] ? prim.mount : 'body';
      const pivot = MOUNT_PIVOTS[mountKey];
      let geo = geoCache.get(prim.shape);
      if (!geo) {
        geo = createPrimitiveGeometry(prim.shape);
        geoCache.set(prim.shape, geo);
        this.geometries.push(geo);
      }
      const color = parseHexColor(prim.color, 0xffd94a);
      const emissive = prim.emissive
        ? parseHexColor(prim.emissive, 0x000000)
        : color.clone().multiplyScalar(0.16);
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive,
        emissiveIntensity: prim.emissive ? 0.85 : 0.32,
        roughness: typeof prim.roughness === 'number' ? clampNum(prim.roughness, 0.05, 1) : 0.7,
        metalness: 0.05,
      });
      this.materials.push(mat);

      const mesh = new THREE.Mesh(geo, mat);
      const pos = prim.pos || [0, 0, 0];
      mesh.position.set(
        (Number(pos[0]) || 0) - pivot[0],
        (Number(pos[1]) || 0) - pivot[1],
        (Number(pos[2]) || 0) - pivot[2],
      );
      if (prim.rot) {
        mesh.rotation.set(
          Number(prim.rot[0]) || 0,
          Number(prim.rot[1]) || 0,
          Number(prim.rot[2]) || 0,
        );
      }
      const sc = prim.scale || [0.3, 0.3, 0.3];
      mesh.scale.set(
        Math.max(0.01, Math.min(4, Number(sc[0]) || 0.3)),
        Math.max(0.01, Math.min(4, Number(sc[1]) || 0.3)),
        Math.max(0.01, Math.min(4, Number(sc[2]) || 0.3)),
      );
      mounts[mountKey].add(mesh);
    }
  }

  public isReady(): boolean {
    return !this.disposed;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible && !this.disposed;
    this.root.visible = this.visible;
    this.lights.setEnabled(this.visible);
  }

  public isAnimating(): boolean {
    return this.leftTap > 0.03 || this.rightTap > 0.03 || this.boopBounce > 0.03;
  }

  public onKeyDown(_worldTarget: THREE.Vector3, side: -1 | 1): void {
    const now = performance.now();
    if (side < 0) this.leftKickUntil = now + 135;
    else this.rightKickUntil = now + 135;
  }

  public onTapZone(_zone: 'nose' | 'chin' | 'tail' | 'head' | 'body'): void {
    this.boopBounce = 1;
  }

  public update(state: Character3DFrameState): void {
    if (!this.visible || this.disposed) return;

    const dt = Math.min(0.05, Math.max(0.001, state.dt));
    const now = performance.now();

    const breathFreq = state.sleepAmt > 0.35 ? 1.35 : 2.35;
    const tailFreq = state.sleepAmt > 0.35 ? 1.05 : 3.1;
    this.breathPhase = (this.breathPhase + dt * breathFreq) % (Math.PI * 2);
    this.tailPhase = (this.tailPhase + dt * tailFreq) % (Math.PI * 2);
    this.boopBounce = Math.max(0, this.boopBounce - dt * 3.8);

    // Follow KuroCat's world root (scruff drag, edge-peek, desk placement)
    this.root.position.copy(state.rootPos);
    this.root.rotation.copy(state.rootRot);
    this.root.scale.setScalar(state.rootScale);

    const leftTarget =
      state.leftPawDown ||
      state.leftPawMode === 'key' ||
      state.mouseLeftDown ||
      state.mouseRightDown ||
      now < this.leftKickUntil
        ? 1
        : 0;
    const rightTarget =
      state.rightPawDown ||
      state.rightPawMode === 'key' ||
      now < this.rightKickUntil
        ? 1
        : 0;

    const rise = Math.min(1, dt * 34);
    const fall = Math.min(1, dt * 14);
    this.leftTap += (leftTarget - this.leftTap) * (leftTarget > this.leftTap ? rise : fall);
    this.rightTap += (rightTarget - this.rightTap) * (rightTarget > this.rightTap ? rise : fall);

    const breath = Math.sin(this.breathPhase) * 0.024 * (1 + state.sleepAmt * 0.4);
    const sq = clampNum(state.squash * 0.06, -0.06, 0.09);
    const scruffStretch = state.scruffAmt * 0.06;
    const hopY =
      this.boopBounce * 0.06 +
      (state.petEnergy > 0.1 ? Math.abs(Math.sin(this.breathPhase * 2.2)) * 0.03 * state.petEnergy : 0);

    this.charGroup.position.set(0, hopY, 0);
    this.charGroup.scale.set(
      1 - breath * 0.5 + sq * 0.6 - scruffStretch * 0.45,
      1 + breath - sq + scruffStretch,
      1 - breath * 0.5 + sq * 0.6 - scruffStretch * 0.45,
    );
    this.charGroup.rotation.z =
      (this.rightTap - this.leftTap) * 0.045 + state.scruffSwing * 0.18 * Math.max(0.25, state.scruffAmt);

    // Head tracks cursor & nods in sleep/pet states
    const head = this.mounts.head;
    head.position.set(
      MOUNT_PIVOTS.head[0],
      MOUNT_PIVOTS.head[1] + breath * 0.5 - state.sleepAmt * 0.04,
      MOUNT_PIVOTS.head[2],
    );
    head.rotation.set(
      clampNum(-state.lookY * 0.24, -0.35, 0.35) + state.sleepAmt * 0.24 + (this.leftTap + this.rightTap) * 0.045,
      clampNum(state.lookX * 0.38, -0.5, 0.5),
      Math.sin(this.breathPhase * 0.5) * 0.045 + (this.rightTap - this.leftTap) * 0.06,
    );

    // Arms reach forward & strike downward onto KuroCat's real 3D mechanical keyboard
    const leftArm = this.mounts.leftArm;
    leftArm.position.set(
      MOUNT_PIVOTS.leftArm[0],
      MOUNT_PIVOTS.leftArm[1] - this.leftTap * 0.15,
      MOUNT_PIVOTS.leftArm[2] + this.leftTap * 0.14,
    );
    leftArm.rotation.set(0.08 + this.leftTap * 0.52, 0, -0.05 - this.leftTap * 0.12);

    const rightArm = this.mounts.rightArm;
    rightArm.position.set(
      MOUNT_PIVOTS.rightArm[0],
      MOUNT_PIVOTS.rightArm[1] - this.rightTap * 0.15,
      MOUNT_PIVOTS.rightArm[2] + this.rightTap * 0.14,
    );
    rightArm.rotation.set(0.08 + this.rightTap * 0.52, 0, 0.05 + this.rightTap * 0.12);

    // Tail wag
    const tail = this.mounts.tail;
    const tailAmp = 0.22 + state.happyAmt * 0.22 + (state.tailActive ? 0.25 : 0);
    tail.rotation.set(0, Math.sin(this.tailPhase) * tailAmp, 0);

    // Prop gentle hover
    this.mounts.prop.position.set(
      MOUNT_PIVOTS.prop[0],
      MOUNT_PIVOTS.prop[1] + Math.sin(this.breathPhase) * 0.018,
      MOUNT_PIVOTS.prop[2],
    );
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    this.root.visible = false;
    this.lights.dispose();
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
    this.root.clear();
  }
}

/**
 * Desktop Three.js adapter for Skin Plaza `kind: "glb_3d"` characters.
 * Auto-scales & grounds arbitrary uploaded GLB models into KuroCat's 3D desk space,
 * wires MeshoptDecoder + scoped anime lighting + humanoid/animation playback.
 */
export class PlazaGlb3DAdapter implements Character3DAdapter {
  public readonly id: string;
  public readonly root = new THREE.Group();

  private readonly lights: ScopedAnimeLights;
  private readonly modelHolder = new THREE.Group();

  private loadedScene: THREE.Group | null = null;
  private humanoidRig: GlbHumanoidRig | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private ready = false;
  private visible = false;
  private disposed = false;

  // Strictly phase-accumulated clocks
  private breathPhase = 0;
  private leftTap = 0;
  private rightTap = 0;
  private leftKickUntil = 0;
  private rightKickUntil = 0;
  private boopBounce = 0;
  private baseScale = 1;
  private baseOffsetY = 0;
  private baseFacingYaw = 0;

  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpQuat = new THREE.Quaternion();

  constructor(id: string, spec: Glb3DSpec, onLoaded?: () => void) {
    this.id = id;
    this.root.name = `PlazaGlb3D_${id}`;
    this.root.visible = false;

    this.lights = createScopedAnimeLights(1.05);
    this.lights.setEnabled(false);
    this.root.add(this.lights.group);
    this.root.add(this.modelHolder);

    this.baseScale = clampNum(spec.scale ?? 1, 0.3, 2.2);
    this.baseOffsetY = clampNum(spec.offsetY ?? 0, -0.8, 0.8);
    this.baseFacingYaw = clampNum(spec.facingYaw ?? 0, -Math.PI * 2, Math.PI * 2);

    const src = spec.dataUrl || spec.url;
    if (src) {
      void this.loadAsync(src, onLoaded);
    }
  }

  private async loadAsync(src: string, onLoaded?: () => void): Promise<void> {
    try {
      const { gltf, rig } = await loadGlbModel(src, {
        isCancelled: () => this.disposed,
        materialTuning: {
          emissiveFill: 0.2,
          faceEmissiveFill: 0.24,
          minRoughness: 0.55,
          maxMetalness: 0.65,
        },
      });
      if (this.disposed) return;

      const scene = gltf.scene;

      // Normalize scale & grounding to KuroCat's 3D silhouette (~1.68 units tall standing at y = 0)
      scene.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(scene);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);

      const maxDim = Math.max(0.001, size.y, size.x * 0.85, size.z * 0.85);
      const normScale = (1.68 / maxDim) * this.baseScale;
      scene.scale.setScalar(normScale);
      scene.position.set(
        -center.x * normScale,
        -box.min.y * normScale + this.baseOffsetY,
        -center.z * normScale,
      );
      scene.rotation.y = this.baseFacingYaw;

      this.loadedScene = scene;
      this.modelHolder.add(scene);

      if (rig.bones.head || rig.viewerLeftArm || rig.viewerRightArm) {
        this.humanoidRig = rig;
      }

      if (gltf.animations && gltf.animations.length > 0) {
        this.mixer = new THREE.AnimationMixer(scene);
        const action = this.mixer.clipAction(gltf.animations[0]);
        action.play();
      }

      this.ready = true;
      this.root.visible = this.visible;
      this.lights.setEnabled(this.visible);
      onLoaded?.();
    } catch (err) {
      console.warn('[KuroCat-3D] failed to load Plaza GLB character:', this.id, err);
    }
  }

  public isReady(): boolean {
    return this.ready && !this.disposed;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible && !this.disposed;
    this.root.visible = this.visible && this.ready;
    this.lights.setEnabled(this.visible && this.ready);
  }

  public isAnimating(): boolean {
    return Boolean(this.mixer) || this.leftTap > 0.03 || this.rightTap > 0.03 || this.boopBounce > 0.03;
  }

  public onKeyDown(_worldTarget: THREE.Vector3, side: -1 | 1): void {
    const now = performance.now();
    if (side < 0) this.leftKickUntil = now + 135;
    else this.rightKickUntil = now + 135;
  }

  public onTapZone(_zone: 'nose' | 'chin' | 'tail' | 'head' | 'body'): void {
    this.boopBounce = 1;
  }

  public update(state: Character3DFrameState): void {
    if (!this.visible || !this.ready || this.disposed) return;

    const dt = Math.min(0.05, Math.max(0.001, state.dt));
    const now = performance.now();

    const breathFreq = state.sleepAmt > 0.35 ? 1.35 : 2.3;
    this.breathPhase = (this.breathPhase + dt * breathFreq) % (Math.PI * 2);
    this.boopBounce = Math.max(0, this.boopBounce - dt * 3.8);

    this.root.position.copy(state.rootPos);
    this.root.rotation.copy(state.rootRot);
    this.root.scale.setScalar(state.rootScale);

    if (this.mixer) {
      this.mixer.update(dt);
    }

    const leftTarget =
      state.leftPawDown ||
      state.leftPawMode === 'key' ||
      state.mouseLeftDown ||
      state.mouseRightDown ||
      now < this.leftKickUntil
        ? 1
        : 0;
    const rightTarget =
      state.rightPawDown ||
      state.rightPawMode === 'key' ||
      now < this.rightKickUntil
        ? 1
        : 0;

    const rise = Math.min(1, dt * 32);
    const fall = Math.min(1, dt * 14);
    this.leftTap += (leftTarget - this.leftTap) * (leftTarget > this.leftTap ? rise : fall);
    this.rightTap += (rightTarget - this.rightTap) * (rightTarget > this.rightTap ? rise : fall);

    const breath = Math.sin(this.breathPhase) * 0.018 * (1 + state.sleepAmt * 0.4);
    const sq = clampNum(state.squash * 0.05, -0.05, 0.08);
    const hopY = this.boopBounce * 0.06;

    this.modelHolder.position.set(0, hopY, 0);
    this.modelHolder.scale.set(1 - breath * 0.4 + sq * 0.5, 1 + breath - sq, 1 - breath * 0.4 + sq * 0.5);
    this.modelHolder.rotation.set(
      (this.leftTap + this.rightTap) * 0.04 + state.sleepAmt * 0.08,
      clampNum(state.lookX * 0.18, -0.25, 0.25),
      (this.rightTap - this.leftTap) * 0.055 + state.scruffSwing * 0.16 * Math.max(0.25, state.scruffAmt),
    );

    // Subtle additive head bone gaze when humanoid skeleton exists and no clip overrides it
    if (this.humanoidRig && !this.mixer) {
      const head = this.humanoidRig.bones.head;
      const headRest = head ? this.humanoidRig.restPoses.get(head) : undefined;
      if (head && headRest) {
        this.tmpEuler.set(
          clampNum(-state.lookY * 0.22, -0.32, 0.32) + state.sleepAmt * 0.2,
          clampNum(state.lookX * 0.34, -0.45, 0.45),
          0,
        );
        this.tmpQuat.setFromEuler(this.tmpEuler);
        head.quaternion.copy(headRest.restQuat).multiply(this.tmpQuat);
      }
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    this.ready = false;
    this.root.visible = false;
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer = null;
    }
    this.lights.dispose();
    if (this.loadedScene) {
      disposeGlbObject(this.loadedScene);
      this.loadedScene = null;
    }
    this.humanoidRig = null;
    this.root.clear();
  }
}
