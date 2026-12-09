import * as THREE from 'three';
import { clamp } from '../keyboard3d';
import { updateBoneMatrixWorldSelf } from './rigUtils';

export interface SpringBoneParams {
  /** Natural oscillation frequency in Hz (higher = stiffer/snappier, lower = heavier/silkier). */
  hz: number;
  /** Damping ratio (0.20 = lively/bouncy, 0.35 = silky, 0.65 = heavily damped). */
  damping: number;
  /** World-space downward gravity strength (m/s^2 equivalent in character world units). */
  gravity: number;
  /** Maximum angular deflection from rest pose in radians. */
  maxAngleRad: number;
  /** Multiplier for ambient breeze wind force. */
  windScale: number;
  /** Collision radius of the bone tip in world units. */
  hitRadius: number;
  /** Whether this bone collides against the solver's sphere/plane colliders. */
  collide: boolean;
  /** Optional lateral/forward inertia gain (default 1.0). */
  inertiaScale?: number;
}

export interface SpringSphereCollider {
  /** Bone/Object3D this collider is attached to. */
  anchor: THREE.Object3D;
  /** Offset in anchor-local space. */
  offsetLocal: THREE.Vector3;
  /** Sphere radius in world units. */
  radius: number;
  /** Cached world-space center updated once per frame. */
  worldCenter: THREE.Vector3;
}

export interface SpringCapsuleCollider {
  /** Start bone/Object3D of the capsule segment. */
  anchorA: THREE.Object3D;
  /** End bone/Object3D of the capsule segment. */
  anchorB: THREE.Object3D;
  /** Capsule radius in world units. */
  radius: number;
  /** Optional group filter; if set, only matching groups collide with this capsule. */
  groups?: Set<string>;
  /** Cached world-space endpoints updated once per frame. */
  worldA: THREE.Vector3;
  worldB: THREE.Vector3;
}

export interface SpringBoxCollider {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

interface SpringJoint {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  /** Unit vector in bone-local space pointing from this bone to its child/tip in rest pose. */
  boneAxisLocal: THREE.Vector3;
  /** Rest-pose segment length in world units. */
  boneLength: number;
  /** Current world-space tip position. */
  currTail: THREE.Vector3;
  /** Current world-space tip velocity (units/sec). */
  vel: THREE.Vector3;
  /** Previous frame world-space bone origin (for teleport detection & inertia scaling). */
  prevHead: THREE.Vector3;
  /** Depth along the chain (0 = root, 1, 2, ...). */
  depth: number;
  /** Deterministic phase for gentle ambient wind variation. */
  phase: number;
  /** +1 = left, -1 = right, 0 = center. */
  side: number;
  /** Group tag (e.g. 'hairFront', 'hairBack', 'ribbon', 'sleeve', 'chest', 'skirt', 'waist'). */
  group: string;
  params: SpringBoneParams;
  initialized: boolean;
}

const TMP_HEAD = new THREE.Vector3();
const TMP_REST_DIR = new THREE.Vector3();
const TMP_REST_TAIL = new THREE.Vector3();
const TMP_CLIP_TAIL = new THREE.Vector3();
const TMP_CLIP_DIR = new THREE.Vector3();
const TMP_NEXT_TAIL = new THREE.Vector3();
const TMP_DIR = new THREE.Vector3();
const TMP_PERP = new THREE.Vector3();
const TMP_ACC = new THREE.Vector3();
const TMP_WIND = new THREE.Vector3();
const TMP_DIFF = new THREE.Vector3();
const TMP_AB = new THREE.Vector3();
const TMP_CLOSEST = new THREE.Vector3();
const TMP_Q_PARENT = new THREE.Quaternion();
const TMP_Q_REST_WORLD = new THREE.Quaternion();
const TMP_Q_DELTA = new THREE.Quaternion();
const TMP_WORLD_SCALE = new THREE.Vector3();

function computeTreeDepth(obj: THREE.Object3D): number {
  let d = 0;
  let cur = obj.parent;
  while (cur) {
    d++;
    cur = cur.parent;
  }
  return d;
}

function hashPhase(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) | 0;
  }
  return ((h & 0xffff) / 0xffff) * Math.PI * 2;
}

/**
 * Framerate-independent, zero-allocation world-space SpringBone solver for anime hair & clothing.
 *
 * Each registered bone tracks a world-space tail particle coupled to its animated rest-pose
 * direction via a damped harmonic spring, world gravity, gentle breeze, and sphere/plane
 * collision avoidance. Bones are sorted topologically (parent before child) so multi-segment
 * chains cascade smoothly with realistic travelling waves and zero kinks.
 */
export class SpringBoneSolver {
  private readonly joints: SpringJoint[] = [];
  private readonly sphereColliders: SpringSphereCollider[] = [];
  private readonly capsuleColliders: SpringCapsuleCollider[] = [];
  private readonly boxColliders: SpringBoxCollider[] = [];
  private sorted = false;
  private lastEnergy = 0;

  /**
   * Registers a bone in its rest pose (world matrices on `scene` must be up to date!).
   * Automatically resolves the bone's tail direction from its primary child bone (including
   * `*_end` leaf bones) or falls back to character-space downward direction if it's a leaf.
   */
  public addBone(
    bone: THREE.Object3D,
    group: string,
    params: SpringBoneParams,
    depth: number,
    side: number,
    fallbackDirWorld?: THREE.Vector3,
    fallbackLength = 0.08,
  ): void {
    bone.updateWorldMatrix(true, false);
    const headW = bone.getWorldPosition(new THREE.Vector3());
    const boneWorldQ = bone.getWorldQuaternion(new THREE.Quaternion());
    const invBoneWorldQ = boneWorldQ.clone().invert();

    // Find best child to define the segment axis & length
    let bestChild: THREE.Object3D | null = null;
    let bestDist = 0;
    for (const child of bone.children) {
      child.updateWorldMatrix(true, false);
      const cw = child.getWorldPosition(TMP_DIFF);
      const d = cw.distanceTo(headW);
      if (d > 1e-4 && d > bestDist) {
        // Prefer direct continuation child (matching prefix or _end)
        if (!bestChild || child.name.endsWith('_end') || child.name.includes('_end_')) {
          bestChild = child;
          bestDist = d;
        } else if (d < bestDist * 1.5) {
          bestChild = child;
          bestDist = d;
        }
      }
    }

    let boneAxisLocal: THREE.Vector3;
    let boneLength: number;
    if (bestChild && bestDist > 1e-4) {
      const childW = bestChild.getWorldPosition(new THREE.Vector3());
      const dirW = childW.sub(headW).normalize();
      boneAxisLocal = dirW.applyQuaternion(invBoneWorldQ).normalize();
      boneLength = bestDist;
    } else {
      const dirW = (fallbackDirWorld ? fallbackDirWorld.clone() : new THREE.Vector3(0, -1, 0)).normalize();
      boneAxisLocal = dirW.applyQuaternion(invBoneWorldQ).normalize();
      boneLength = fallbackLength;
    }

    this.joints.push({
      bone,
      restQuat: bone.quaternion.clone(),
      boneAxisLocal,
      boneLength,
      currTail: headW.clone().addScaledVector(
        boneAxisLocal.clone().applyQuaternion(boneWorldQ),
        boneLength,
      ),
      vel: new THREE.Vector3(),
      prevHead: headW.clone(),
      depth,
      phase: hashPhase(bone.name),
      side,
      group,
      params: { ...params },
      initialized: false,
    });
    this.sorted = false;
  }

  /**
   * Registers a sphere collider attached to `anchor` (e.g. head, chest, shoulder, pelvis).
   * `worldOffsetAtRest` is specified in world space at setup time and converted to `anchor` local space.
   */
  public addSphereCollider(
    anchor: THREE.Object3D | null,
    worldCenterAtRest: THREE.Vector3,
    radius: number,
  ): void {
    if (!anchor) return;
    anchor.updateWorldMatrix(true, false);
    const offsetLocal = anchor.worldToLocal(worldCenterAtRest.clone());
    this.sphereColliders.push({
      anchor,
      offsetLocal,
      radius,
      worldCenter: worldCenterAtRest.clone(),
    });
  }

  public addCapsuleCollider(
    anchorA: THREE.Object3D | null,
    anchorB: THREE.Object3D | null,
    radius: number,
    groups?: string[],
  ): void {
    if (!anchorA || !anchorB) return;
    this.capsuleColliders.push({
      anchorA,
      anchorB,
      radius,
      groups: groups ? new Set(groups) : undefined,
      worldA: new THREE.Vector3(),
      worldB: new THREE.Vector3(),
    });
  }

  public addBoxCollider(collider: SpringBoxCollider): SpringBoxCollider {
    this.boxColliders.push(collider);
    return collider;
  }

  /** Injects a world-space velocity impulse into matching bone groups (e.g. on hop, land, angry, boop, typing). */
  public addImpulse(
    vx: number,
    vy: number,
    vz: number,
    groupFilter?: (group: string, depth: number, side: number) => number,
  ): void {
    for (const j of this.joints) {
      if (!j.initialized) continue;
      const w = groupFilter ? groupFilter(j.group, j.depth, j.side) : 1;
      if (w === 0) continue;
      j.vel.x += vx * w;
      j.vel.y += vy * w;
      j.vel.z += vz * w;
    }
  }

  public getSettleEnergy(): number {
    return this.lastEnergy;
  }

  public get boneCount(): number {
    return this.joints.length;
  }

  private ensureSorted(): void {
    if (this.sorted) return;
    this.joints.sort((a, b) => computeTreeDepth(a.bone) - computeTreeDepth(b.bone));
    this.sorted = true;
  }

  /**
   * Synchronizes all spring particle tails & velocities to the bones' current animated world pose
   * without overwriting bone rotations. Used while an embedded animation clip drives secondary bones
   * so transitioning back to procedural spring physics inherits live position & momentum with zero pop.
   */
  public syncToCurrentPose(dtRaw: number): void {
    if (this.joints.length === 0) return;
    this.ensureSorted();
    const dt = clamp(dtRaw, 1 / 240, 1 / 25);

    for (let i = 0; i < this.joints.length; i++) {
      const j = this.joints[i];
      const bone = j.bone;
      if (bone.parent) {
        updateBoneMatrixWorldSelf(bone);
      } else {
        bone.updateMatrixWorld(false);
      }
      bone.getWorldPosition(TMP_HEAD);
      bone.getWorldQuaternion(TMP_Q_REST_WORLD);
      bone.getWorldScale(TMP_WORLD_SCALE);
      const scaleAvg = (TMP_WORLD_SCALE.x + TMP_WORLD_SCALE.y + TMP_WORLD_SCALE.z) / 3;
      const segLen = Math.max(1e-4, j.boneLength * (scaleAvg > 1e-4 ? scaleAvg : 1));
      TMP_REST_DIR.copy(j.boneAxisLocal).applyQuaternion(TMP_Q_REST_WORLD).normalize();
      TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_REST_DIR, segLen);

      if (!j.initialized || TMP_HEAD.distanceTo(j.prevHead) > 0.75) {
        j.vel.set(0, 0, 0);
      } else {
        j.vel.subVectors(TMP_NEXT_TAIL, j.currTail).multiplyScalar(0.65 / dt);
        const maxVel = Math.max(2.0, segLen * 20);
        const velSq = j.vel.lengthSq();
        if (velSq > maxVel * maxVel) {
          j.vel.multiplyScalar(maxVel / Math.sqrt(velSq));
        }
      }
      j.currTail.copy(TMP_NEXT_TAIL);
      j.prevHead.copy(TMP_HEAD);
      j.initialized = true;
    }
    this.lastEnergy = 0;
  }

  /**
   * Resolves all active sphere, capsule & box colliders against `tailPos` in place (2 passes).
   * Returns true if any collider pushed `tailPos`.
   */
  private resolveColliders(tailPos: THREE.Vector3, j: SpringJoint): boolean {
    const p = j.params;
    if (!p.collide) return false;
    let collided = false;
    for (let pass = 0; pass < 2; pass++) {
      let passHit = false;
      for (let ci = 0; ci < this.sphereColliders.length; ci++) {
        const col = this.sphereColliders[ci];
        const minDist = col.radius + p.hitRadius;
        TMP_DIFF.subVectors(tailPos, col.worldCenter);
        const dSq = TMP_DIFF.lengthSq();
        if (dSq < minDist * minDist && dSq > 1e-10) {
          const d = Math.sqrt(dSq);
          tailPos.copy(col.worldCenter).addScaledVector(TMP_DIFF, minDist / d);
          passHit = true;
        }
      }

      for (let ci = 0; ci < this.capsuleColliders.length; ci++) {
        const cap = this.capsuleColliders[ci];
        if (cap.groups && !cap.groups.has(j.group)) continue;
        TMP_AB.subVectors(cap.worldB, cap.worldA);
        const abLenSq = TMP_AB.lengthSq();
        const tSeg =
          abLenSq > 1e-10
            ? clamp(TMP_DIFF.subVectors(tailPos, cap.worldA).dot(TMP_AB) / abLenSq, 0, 1)
            : 0;
        TMP_CLOSEST.copy(cap.worldA).addScaledVector(TMP_AB, tSeg);
        TMP_DIFF.subVectors(tailPos, TMP_CLOSEST);
        const minDist = cap.radius + p.hitRadius;
        const dSq = TMP_DIFF.lengthSq();
        if (dSq < minDist * minDist && dSq > 1e-10) {
          const d = Math.sqrt(dSq);
          tailPos.copy(TMP_CLOSEST).addScaledVector(TMP_DIFF, minDist / d);
          passHit = true;
        }
      }

      for (let bi = 0; bi < this.boxColliders.length; bi++) {
        const box = this.boxColliders[bi];
        const r = p.hitRadius;
        const minX = box.minX - r;
        const maxX = box.maxX + r;
        const minY = box.minY - r;
        const maxY = box.maxY + r;
        const minZ = box.minZ - r;
        const maxZ = box.maxZ + r;
        if (
          tailPos.x > minX &&
          tailPos.x < maxX &&
          tailPos.y > minY &&
          tailPos.y < maxY &&
          tailPos.z > minZ &&
          tailPos.z < maxZ
        ) {
          const pushBackZ = tailPos.z - minZ;
          const pushUpY = maxY - tailPos.y;
          if (pushBackZ <= pushUpY * 1.35) {
            tailPos.z = minZ;
          } else {
            tailPos.y = maxY;
          }
          passHit = true;
        }
      }

      if (!passHit) break;
      collided = true;
    }
    return collided;
  }

  /**
   * Steps all spring bones for one frame.
   * Call AFTER all primary character animation (root, spine, neck, head, arms, legs) has been applied.
   *
   * When `clipDriven > 0` (`0..1`), each bone's current live clip quaternion is preserved without adding
   * unstable spring oscillation—only gentle collider push-out is applied so clip-animated hair & cloth
   * stay 100% silky and never clip into the torso, arms, or desk. Procedural spring mode uses sub-stepped
   * integration so it remains unconditionally stable at any framerate (15–240 FPS).
   */
  public update(dtRaw: number, elapsed: number, calmWind = 1, clipDriven = 0): void {
    if (this.joints.length === 0) return;
    this.ensureSorted();

    const dt = clamp(dtRaw, 1 / 240, 1 / 25);
    const clipAmt = clamp(clipDriven, 0, 1);
    const useLiveRest = clipAmt > 0.002;
    const subSteps = Math.max(1, Math.min(4, Math.ceil(dt / (1 / 120))));
    const subDt = dt / subSteps;

    // Update all sphere & capsule collider world coordinates once per frame
    for (const col of this.sphereColliders) {
      col.anchor.updateWorldMatrix(true, false);
      col.worldCenter.copy(col.offsetLocal).applyMatrix4(col.anchor.matrixWorld);
    }
    for (const cap of this.capsuleColliders) {
      cap.anchorA.updateWorldMatrix(true, false);
      cap.anchorB.updateWorldMatrix(true, false);
      cap.anchorA.getWorldPosition(cap.worldA);
      cap.anchorB.getWorldPosition(cap.worldB);
    }

    let totalEnergy = 0;

    for (let i = 0; i < this.joints.length; i++) {
      const j = this.joints[i];
      const bone = j.bone;
      const p = j.params;

      // 1. Reset to rest pose (or keep live clip-blended quaternion as rest target) and refresh world matrix
      if (!useLiveRest) {
        bone.quaternion.copy(j.restQuat);
      }
      if (bone.parent) {
        updateBoneMatrixWorldSelf(bone);
      } else {
        bone.updateMatrixWorld(false);
      }

      bone.getWorldPosition(TMP_HEAD);
      bone.getWorldQuaternion(TMP_Q_REST_WORLD);
      bone.getWorldScale(TMP_WORLD_SCALE);
      const scaleAvg = (TMP_WORLD_SCALE.x + TMP_WORLD_SCALE.y + TMP_WORLD_SCALE.z) / 3;
      const segLen = Math.max(1e-4, j.boneLength * (scaleAvg > 1e-4 ? scaleAvg : 1));

      TMP_REST_DIR.copy(j.boneAxisLocal).applyQuaternion(TMP_Q_REST_WORLD).normalize();
      TMP_REST_TAIL.copy(TMP_HEAD).addScaledVector(TMP_REST_DIR, segLen);

      const cosLimit = Math.cos(p.maxAngleRad);
      const sinLimit = Math.sqrt(Math.max(0, 1 - cosLimit * cosLimit));

      // Compute oscillation-free collider-safe clip target when an embedded clip drives this bone
      if (useLiveRest) {
        TMP_CLIP_TAIL.copy(TMP_REST_TAIL);
        if (this.resolveColliders(TMP_CLIP_TAIL, j)) {
          TMP_CLIP_DIR.subVectors(TMP_CLIP_TAIL, TMP_HEAD);
          if (TMP_CLIP_DIR.lengthSq() > 1e-10) {
            TMP_CLIP_DIR.normalize();
            const dotC = TMP_CLIP_DIR.dot(TMP_REST_DIR);
            if (dotC < cosLimit) {
              TMP_PERP.copy(TMP_CLIP_DIR).addScaledVector(TMP_REST_DIR, -dotC);
              if (TMP_PERP.lengthSq() > 1e-10) {
                TMP_PERP.normalize();
                TMP_CLIP_DIR.copy(TMP_REST_DIR).multiplyScalar(cosLimit).addScaledVector(TMP_PERP, sinLimit).normalize();
              } else {
                TMP_CLIP_DIR.copy(TMP_REST_DIR);
              }
            }
          } else {
            TMP_CLIP_DIR.copy(TMP_REST_DIR);
          }
          TMP_CLIP_TAIL.copy(TMP_HEAD).addScaledVector(TMP_CLIP_DIR, segLen);
        } else {
          TMP_CLIP_DIR.copy(TMP_REST_DIR);
        }

        // Pure clip mode (dance loop): apply exact collider-safe clip pose with ZERO spring oscillation!
        if (clipAmt >= 0.992) {
          j.currTail.copy(TMP_CLIP_TAIL);
          j.vel.multiplyScalar(0.5);
          j.prevHead.copy(TMP_HEAD);
          j.initialized = true;
          TMP_Q_DELTA.setFromUnitVectors(TMP_REST_DIR, TMP_CLIP_DIR);
          if (bone.parent) {
            bone.parent.getWorldQuaternion(TMP_Q_PARENT);
            bone.quaternion.copy(TMP_Q_PARENT).invert().multiply(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
          } else {
            bone.quaternion.copy(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
          }
          updateBoneMatrixWorldSelf(bone);
          continue;
        }
      }

      // Initialize or guard against large teleports (e.g. tab resume)
      const headJump = TMP_HEAD.distanceTo(j.prevHead);
      if (!j.initialized || headJump > 0.75) {
        j.currTail.copy(TMP_REST_TAIL);
        j.vel.set(0, 0, 0);
        j.prevHead.copy(TMP_HEAD);
        j.initialized = true;
        continue;
      }

      // Optional inertia scaling
      const inertiaScale = p.inertiaScale ?? 1.0;
      if (inertiaScale < 1.0) {
        TMP_DIFF.subVectors(TMP_HEAD, j.prevHead);
        j.currTail.addScaledVector(TMP_DIFF, 1 - inertiaScale);
      }
      j.prevHead.copy(TMP_HEAD);

      // 2. Unconditionally stable sub-stepped damped harmonic spring + gravity + subtle organic breeze
      const omega = 2 * Math.PI * p.hz;
      const kSpring = omega * omega;
      const cDamp = 2 * p.damping * omega;
      const effGravity = p.gravity * (1 - clipAmt);
      const wScale = p.windScale * calmWind * (1 - clipAmt);
      const waveA = Math.sin(elapsed * 1.9 - j.depth * 0.65 + j.phase);
      const waveB = Math.cos(elapsed * 1.35 - j.depth * 0.5 + j.side * 0.8 + j.phase * 0.5);
      TMP_WIND.set(
        (waveA * 0.65 + waveB * 0.35) * 0.14 * wScale,
        waveB * 0.045 * wScale,
        waveA * 0.09 * wScale,
      );

      const maxVel = Math.max(2.5, segLen * 24);
      const maxVelSq = maxVel * maxVel;
      TMP_NEXT_TAIL.copy(j.currTail);
      for (let step = 0; step < subSteps; step++) {
        TMP_ACC.subVectors(TMP_REST_TAIL, TMP_NEXT_TAIL).multiplyScalar(kSpring);
        TMP_ACC.addScaledVector(j.vel, -cDamp);
        TMP_ACC.y -= effGravity;
        TMP_ACC.add(TMP_WIND);
        j.vel.addScaledVector(TMP_ACC, subDt);
        const velSq = j.vel.lengthSq();
        if (velSq > maxVelSq) {
          j.vel.multiplyScalar(maxVel / Math.sqrt(velSq));
        }
        TMP_NEXT_TAIL.addScaledVector(j.vel, subDt);
      }

      // 3. Enforce bone length constraint
      TMP_DIR.subVectors(TMP_NEXT_TAIL, TMP_HEAD);
      if (TMP_DIR.lengthSq() < 1e-10) {
        TMP_DIR.copy(TMP_REST_DIR);
      } else {
        TMP_DIR.normalize();
      }

      // 4. Clamp maximum deflection angle from rest pose
      const dot = TMP_DIR.dot(TMP_REST_DIR);
      if (dot < cosLimit) {
        TMP_PERP.copy(TMP_DIR).addScaledVector(TMP_REST_DIR, -dot);
        if (TMP_PERP.lengthSq() < 1e-10) {
          TMP_DIR.copy(TMP_REST_DIR);
        } else {
          TMP_PERP.normalize();
          TMP_DIR.copy(TMP_REST_DIR).multiplyScalar(cosLimit).addScaledVector(TMP_PERP, sinLimit).normalize();
        }
      }

      TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);

      // 5. Resolve sphere, capsule & desk-box colliders
      if (this.resolveColliders(TMP_NEXT_TAIL, j)) {
        TMP_DIR.subVectors(TMP_NEXT_TAIL, TMP_HEAD);
        if (TMP_DIR.lengthSq() > 1e-10) {
          TMP_DIR.normalize();
          const dot2 = TMP_DIR.dot(TMP_REST_DIR);
          if (dot2 < cosLimit) {
            TMP_PERP.copy(TMP_DIR).addScaledVector(TMP_REST_DIR, -dot2);
            if (TMP_PERP.lengthSq() > 1e-10) {
              TMP_PERP.normalize();
              TMP_DIR.copy(TMP_REST_DIR).multiplyScalar(cosLimit).addScaledVector(TMP_PERP, sinLimit).normalize();
            } else {
              TMP_DIR.copy(TMP_REST_DIR);
            }
          }
          TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);
        }
      }

      // During clip transition (0 < clipAmt < 1), smoothly blend spring direction toward collider-safe clip direction
      if (useLiveRest) {
        TMP_DIR.lerp(TMP_CLIP_DIR, clipAmt);
        if (TMP_DIR.lengthSq() > 1e-10) TMP_DIR.normalize();
        else TMP_DIR.copy(TMP_CLIP_DIR);
        TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);
      }

      // Update velocity consistently with constrained position
      j.vel.subVectors(TMP_NEXT_TAIL, j.currTail).multiplyScalar(1 / dt);
      j.vel.multiplyScalar(useLiveRest ? 0.85 : 0.96);
      j.currTail.copy(TMP_NEXT_TAIL);

      // 6. Apply world-space swing rotation to bone
      TMP_Q_DELTA.setFromUnitVectors(TMP_REST_DIR, TMP_DIR);
      if (bone.parent) {
        bone.parent.getWorldQuaternion(TMP_Q_PARENT);
        bone.quaternion.copy(TMP_Q_PARENT).invert().multiply(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
      } else {
        bone.quaternion.copy(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
      }
      updateBoneMatrixWorldSelf(bone);

      totalEnergy += j.vel.length();
    }

    this.lastEnergy = totalEnergy / Math.max(1, this.joints.length);
  }
}
