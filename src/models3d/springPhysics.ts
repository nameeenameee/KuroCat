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
  /** Optional 0..1 blend pulling rest direction toward world-down (0, -1, 0) so long hair hangs with gravity regardless of head tilt. */
  worldDownBias?: number;
  /**
   * Optional 0..1 distortion-free gravity-fall blend: preserves 100% of the bone's upright sculpted
   * silhouette (back/cheek clearance) when upright or yawing, while letting strands fall vertically
   * with world gravity whenever the head or torso pitches or rolls.
   */
  gravityFall?: number;
  /** Optional deterministic phase override so parallel chains sharing a skinned mesh sway cohesively. */
  phaseOverride?: number;
  /** Optional multi-frequency cloth flutter amplitude (world units/sec^2) for lively fabric ripple in idle/motion. */
  flutterScale?: number;
}

export interface SpringSphereCollider {
  /** Bone/Object3D this collider is attached to. */
  anchor: THREE.Object3D;
  /** Offset in anchor-local space. */
  offsetLocal: THREE.Vector3;
  /** Sphere radius in world units. */
  radius: number;
  /** Optional group filter; if set, only matching groups collide with this sphere. */
  groups?: Set<string>;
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

export interface SpringStrandCollisionRule {
  /** First bone group tag (e.g. 'hairBack', 'hairFront'). */
  groupA: string;
  /** Second bone group tag (e.g. 'sleeve', 'ribbon', 'chest', 'skirt'). */
  groupB: string;
  /** Fraction of separation push applied to groupA (0..1). */
  weightA: number;
  /** Fraction of separation push applied to groupB (0..1). */
  weightB: number;
  /** Multiplier on (hitRadiusA + hitRadiusB) (default 1.0). */
  radiusScale?: number;
  /** Extra surface clearance gap in world units (default 0). */
  extraGap?: number;
}

interface StrandCollisionPair {
  idxA: number;
  idxB: number;
  minDist: number;
  weightA: number;
  weightB: number;
}

interface SpringJoint {
  bone: THREE.Object3D;
  restQuat: THREE.Quaternion;
  /** Unit vector in bone-local space pointing from this bone to its child/tip in rest pose. */
  boneAxisLocal: THREE.Vector3;
  /** Rest-pose segment length in world units. */
  boneLength: number;
  /** Rest-pose world-space head & tail captured at registration (used to cap rest-pose strand minDist). */
  restHeadWorld: THREE.Vector3;
  restTailWorld: THREE.Vector3;
  /** Setup-time world horizontal axes in parent-local space + upright rest direction for gimbal-free gravityFall. */
  parentFwdLocal: THREE.Vector3;
  parentRightLocal: THREE.Vector3;
  uprightDirZeroYaw: THREE.Vector3;
  /** Current frame world-space bone head position. */
  currHead: THREE.Vector3;
  /** Current world-space tip position. */
  currTail: THREE.Vector3;
  /** Current world-space tip velocity (units/sec). */
  vel: THREE.Vector3;
  /** Previous frame world-space bone origin (for teleport detection & inertia scaling). */
  prevHead: THREE.Vector3;
  /** Cached per-frame rest direction, world quaternion, and scaled segment length for strand collision pass. */
  restDirWorld: THREE.Vector3;
  restWorldQ: THREE.Quaternion;
  segLenLive: number;
  /** Bounding sphere center & half-length for fast AABB strand collision culling. */
  midX: number;
  midY: number;
  midZ: number;
  boundR: number;
  /** Connected chain ID (bones sharing an ancestor chain never self-collide). */
  chainId: number;
  /** Topological index of parent SpringJoint (-1 if chain root). */
  parentJointIdx: number;
  /** Scratch flag & multi-contact push accumulator for jitter-free strand collision pass. */
  dirty: boolean;
  /** True when this joint was pushed by a body or strand collider on the previous frame. */
  wasCollided: boolean;
  pushX: number;
  pushY: number;
  pushZ: number;
  pushCount: number;
  /** Depth along the chain (0 = root, 1, 2, ...). */
  depth: number;
  /** Deterministic phase for gentle ambient wind variation. */
  phase: number;
  /** +1 = left, -1 = right, 0 = center. */
  side: number;
  /** Group tag (e.g. 'hairFront', 'hairBack', 'ribbon', 'tie', 'sleeve', 'chest', 'skirt', 'waist'). */
  group: string;
  params: SpringBoneParams;
  initialized: boolean;
}

const TMP_HEAD = new THREE.Vector3();
const TMP_RAW_REST_DIR = new THREE.Vector3();
const TMP_REST_DIR = new THREE.Vector3();
const TMP_GRAV_DIR = new THREE.Vector3();
const TMP_PARENT_FWD = new THREE.Vector3();
const TMP_PARENT_RIGHT = new THREE.Vector3();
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
const TMP_MID = new THREE.Vector3();
const TMP_MID_PUSH = new THREE.Vector3();
const TMP_SEG_D1 = new THREE.Vector3();
const TMP_SEG_D2 = new THREE.Vector3();
const TMP_SEG_R = new THREE.Vector3();
const TMP_SEG_CA = new THREE.Vector3();
const TMP_SEG_CB = new THREE.Vector3();
const TMP_SEG_N = new THREE.Vector3();
const TMP_Q_PARENT = new THREE.Quaternion();
const TMP_Q_REST_WORLD = new THREE.Quaternion();
const TMP_Q_DELTA = new THREE.Quaternion();
const TMP_WORLD_SCALE = new THREE.Vector3();

/**
 * Exact closest points between two 3D line segments [p1, q1] and [p2, q2] (Christer Ericson).
 * Writes closest points into `TMP_SEG_CA` / `TMP_SEG_CB` and returns `[s, t, distSq]`.
 */
let segOutS = 0;
let segOutT = 0;
function closestPointsSegments(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): number {
  TMP_SEG_D1.subVectors(q1, p1);
  TMP_SEG_D2.subVectors(q2, p2);
  TMP_SEG_R.subVectors(p1, p2);
  const a = TMP_SEG_D1.lengthSq();
  const e = TMP_SEG_D2.lengthSq();
  const f = TMP_SEG_D2.dot(TMP_SEG_R);

  let s = 0;
  let t = 0;
  if (a <= 1e-10 && e <= 1e-10) {
    s = 0;
    t = 0;
  } else if (a <= 1e-10) {
    s = 0;
    t = clamp(f / e, 0, 1);
  } else {
    const c = TMP_SEG_D1.dot(TMP_SEG_R);
    if (e <= 1e-10) {
      t = 0;
      s = clamp(-c / a, 0, 1);
    } else {
      const b = TMP_SEG_D1.dot(TMP_SEG_D2);
      const denom = a * e - b * b;
      s = denom > 1e-10 ? clamp((b * f - c * e) / denom, 0, 1) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = clamp((b - c) / a, 0, 1);
      }
    }
  }
  segOutS = s;
  segOutT = t;
  TMP_SEG_CA.copy(p1).addScaledVector(TMP_SEG_D1, s);
  TMP_SEG_CB.copy(p2).addScaledVector(TMP_SEG_D2, t);
  return TMP_SEG_CA.distanceToSquared(TMP_SEG_CB);
}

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
  private readonly strandRules: SpringStrandCollisionRule[] = [];
  private readonly strandPairs: StrandCollisionPair[] = [];
  private sorted = false;
  private pairsDirty = true;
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

    // Find best child (or fork centroid for symmetric multi-branch hair splits) to define segment axis & length
    const stemMatch = /^(.*?)_0\d{2}(?:_|$)/.exec(bone.name);
    const stem = stemMatch ? stemMatch[1] : '';
    let stemChild: THREE.Object3D | null = null;
    let stemDist = 0;
    let validChildCount = 0;
    const childCentroid = new THREE.Vector3();
    let bestChild: THREE.Object3D | null = null;
    let bestDist = 0;

    for (const child of bone.children) {
      child.updateWorldMatrix(true, false);
      const cw = child.getWorldPosition(TMP_DIFF);
      const d = cw.distanceTo(headW);
      if (d <= 1e-4) continue;
      validChildCount++;
      childCentroid.add(cw);
      if (stem && (child.name === stem || child.name.startsWith(stem + '_'))) {
        if (!stemChild || d > stemDist) {
          stemChild = child;
          stemDist = d;
        }
      }
      if (!bestChild || child.name.endsWith('_end') || child.name.includes('_end_') || d > bestDist) {
        bestChild = child;
        bestDist = d;
      }
    }

    let boneAxisLocal: THREE.Vector3;
    let boneLength: number;
    if (stemChild && stemDist > 1e-4) {
      const childW = stemChild.getWorldPosition(new THREE.Vector3());
      const dirW = childW.sub(headW).normalize();
      boneAxisLocal = dirW.applyQuaternion(invBoneWorldQ).normalize();
      boneLength = stemDist;
    } else if (validChildCount >= 2) {
      // Branching fork bone (e.g. hairBH_002 -> BC_002 + BA_002): bisect children so neither branch twists off-axis
      childCentroid.multiplyScalar(1 / validChildCount);
      const dist = childCentroid.distanceTo(headW);
      const dirW =
        dist > 1e-4
          ? childCentroid.sub(headW).divideScalar(dist)
          : (fallbackDirWorld ? fallbackDirWorld.clone() : new THREE.Vector3(0, -1, 0)).normalize();
      boneAxisLocal = dirW.clone().applyQuaternion(invBoneWorldQ).normalize();
      boneLength = dist > 1e-4 ? dist : fallbackLength;
    } else if (bestChild && bestDist > 1e-4) {
      const childW = bestChild.getWorldPosition(new THREE.Vector3());
      const dirW = childW.sub(headW).normalize();
      boneAxisLocal = dirW.applyQuaternion(invBoneWorldQ).normalize();
      boneLength = bestDist;
    } else {
      const dirW = (fallbackDirWorld ? fallbackDirWorld.clone() : new THREE.Vector3(0, -1, 0)).normalize();
      boneAxisLocal = dirW.applyQuaternion(invBoneWorldQ).normalize();
      boneLength = fallbackLength;
    }

    const restDirInit = boneAxisLocal.clone().applyQuaternion(boneWorldQ).normalize();
    const restTailW = headW.clone().addScaledVector(restDirInit, boneLength);
    const invParentWorldQ = bone.parent
      ? bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert()
      : new THREE.Quaternion();
    const parentFwdLocal = new THREE.Vector3(0, 0, 1).applyQuaternion(invParentWorldQ).normalize();
    const parentRightLocal = new THREE.Vector3(1, 0, 0).applyQuaternion(invParentWorldQ).normalize();

    this.joints.push({
      bone,
      restQuat: bone.quaternion.clone(),
      boneAxisLocal,
      boneLength,
      restHeadWorld: headW.clone(),
      restTailWorld: restTailW.clone(),
      parentFwdLocal,
      parentRightLocal,
      uprightDirZeroYaw: restDirInit.clone(),
      currHead: headW.clone(),
      currTail: restTailW.clone(),
      vel: new THREE.Vector3(),
      prevHead: headW.clone(),
      restDirWorld: restDirInit,
      restWorldQ: boneWorldQ.clone(),
      segLenLive: boneLength,
      midX: (headW.x + restTailW.x) * 0.5,
      midY: (headW.y + restTailW.y) * 0.5,
      midZ: (headW.z + restTailW.z) * 0.5,
      boundR: boneLength * 0.5,
      chainId: -1,
      parentJointIdx: -1,
      dirty: false,
      wasCollided: false,
      pushX: 0,
      pushY: 0,
      pushZ: 0,
      pushCount: 0,
      depth,
      phase: params.phaseOverride ?? hashPhase(bone.name),
      side,
      group,
      params: { ...params },
      initialized: false,
    });
    this.sorted = false;
    this.pairsDirty = true;
  }

  /**
   * Registers a sphere collider attached to `anchor` (e.g. head, chest, shoulder, pelvis).
   * `worldCenterAtRest` is specified in world space at setup time and converted to `anchor` local space.
   */
  public addSphereCollider(
    anchor: THREE.Object3D | null,
    worldCenterAtRest: THREE.Vector3,
    radius: number,
    groups?: string[],
  ): void {
    if (!anchor) return;
    anchor.updateWorldMatrix(true, false);
    const offsetLocal = anchor.worldToLocal(worldCenterAtRest.clone());
    this.sphereColliders.push({
      anchor,
      offsetLocal,
      radius,
      groups: groups ? new Set(groups) : undefined,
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

  /**
   * Registers a strand-to-strand capsule collision rule between two bone groups (e.g. hair vs. clothing,
   * ribbon vs. skirt, or cross-chain hair locks). Same-chain bones never self-collide, and rest-pose
   * clearance is automatically capped so adjacent strands never pop or jitter at rest.
   */
  public addStrandCollisionRule(rule: SpringStrandCollisionRule): void {
    this.strandRules.push({ ...rule });
    this.pairsDirty = true;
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
    if (!this.sorted) {
      this.joints.sort((a, b) => computeTreeDepth(a.bone) - computeTreeDepth(b.bone));
      const boneToIdx = new Map<THREE.Object3D, number>();
      for (let i = 0; i < this.joints.length; i++) {
        boneToIdx.set(this.joints[i].bone, i);
      }
      let nextChainId = 1;
      for (let i = 0; i < this.joints.length; i++) {
        const j = this.joints[i];
        let pIdx = -1;
        let cur = j.bone.parent;
        while (cur) {
          const found = boneToIdx.get(cur);
          if (found !== undefined) {
            pIdx = found;
            break;
          }
          cur = cur.parent;
        }
        j.parentJointIdx = pIdx;
        j.chainId = pIdx >= 0 ? this.joints[pIdx].chainId : nextChainId++;
        if (j.params.phaseOverride === undefined && pIdx >= 0) {
          // Inherit chain-root phase so multi-segment locks travel in a smooth wave without random per-joint kinks
          j.phase = this.joints[pIdx].phase;
        }
      }
      this.sorted = true;
      this.pairsDirty = true;
    }

    if (this.pairsDirty) {
      this.strandPairs.length = 0;
      const seenPairs = new Set<number>();
      const n = this.joints.length;
      for (let ri = 0; ri < this.strandRules.length; ri++) {
        const rule = this.strandRules[ri];
        const rScale = rule.radiusScale ?? 1.0;
        const extraGap = rule.extraGap ?? 0;
        const sameGroup = rule.groupA === rule.groupB;
        for (let i = 0; i < n; i++) {
          const a = this.joints[i];
          if (a.group !== rule.groupA) continue;
          const startJ = sameGroup ? i + 1 : 0;
          for (let k = startJ; k < n; k++) {
            if (k === i) continue;
            const b = this.joints[k];
            if (b.group !== rule.groupB) continue;
            if (a.chainId === b.chainId) continue;
            const lo = i < k ? i : k;
            const hi = i < k ? k : i;
            const pairKey = lo * n + hi;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);

            const targetDist = (a.params.hitRadius + b.params.hitRadius) * rScale + extraGap;
            if (targetDist <= 1e-4) continue;
            // Cap minDist by rest-pose segment distance for same-group / tight rest neighbors so adjacent strands never pop at rest,
            // while honoring explicit cross-layer clearance (`extraGap`) between hair and underlying clothing layers.
            const dRest = Math.sqrt(
              closestPointsSegments(a.restHeadWorld, a.restTailWorld, b.restHeadWorld, b.restTailWorld),
            );
            const minLayerDist = !sameGroup && extraGap > 0 ? targetDist * 0.92 : 0.010;
            const effectiveMinDist = dRest < targetDist ? Math.max(minLayerDist, dRest * 0.94) : targetDist;
            this.strandPairs.push({
              idxA: i,
              idxB: k,
              minDist: effectiveMinDist,
              weightA: rule.weightA,
              weightB: rule.weightB,
            });
          }
        }
      }
      this.pairsDirty = false;
    }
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
   * Resolves all active sphere, capsule & box colliders against `tailPos` (and segment midpoint
   * when `headPos` is supplied) in place (2 passes). Returns true if any collider pushed `tailPos`.
   */
  private resolveColliders(tailPos: THREE.Vector3, j: SpringJoint, headPos?: THREE.Vector3): boolean {
    const p = j.params;
    if (!p.collide) return false;
    const checkInterior = headPos !== undefined && j.segLenLive > 0.045;
    let collided = false;
    for (let pass = 0; pass < 2; pass++) {
      let passHit = false;
      for (let ci = 0; ci < this.sphereColliders.length; ci++) {
        const col = this.sphereColliders[ci];
        if (col.groups && !col.groups.has(j.group)) continue;
        const minDist = col.radius + p.hitRadius;
        TMP_DIFF.subVectors(tailPos, col.worldCenter);
        const dSq = TMP_DIFF.lengthSq();
        if (dSq < minDist * minDist && dSq > 1e-10) {
          const d = Math.sqrt(dSq);
          tailPos.copy(col.worldCenter).addScaledVector(TMP_DIFF, minDist / d);
          passHit = true;
        }
        if (checkInterior) {
          const intMin = col.radius + p.hitRadius * 0.90;
          const intMinSq = intMin * intMin;
          for (let si = 0; si < 2; si++) {
            const frac = si === 0 ? 0.36 : 0.68;
            TMP_MID.lerpVectors(headPos, tailPos, frac);
            TMP_DIFF.subVectors(TMP_MID, col.worldCenter);
            const mSq = TMP_DIFF.lengthSq();
            if (mSq < intMinSq && mSq > 1e-10) {
              const md = Math.sqrt(mSq);
              TMP_MID_PUSH.copy(TMP_DIFF).multiplyScalar(((intMin - md) / md) * 1.18);
              tailPos.add(TMP_MID_PUSH);
              passHit = true;
            }
          }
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
        if (checkInterior) {
          const intMin = cap.radius + p.hitRadius * 0.90;
          const intMinSq = intMin * intMin;
          for (let si = 0; si < 2; si++) {
            const frac = si === 0 ? 0.36 : 0.68;
            TMP_MID.lerpVectors(headPos, tailPos, frac);
            const tMid =
              abLenSq > 1e-10
                ? clamp(TMP_DIFF.subVectors(TMP_MID, cap.worldA).dot(TMP_AB) / abLenSq, 0, 1)
                : 0;
            TMP_CLOSEST.copy(cap.worldA).addScaledVector(TMP_AB, tMid);
            TMP_DIFF.subVectors(TMP_MID, TMP_CLOSEST);
            const mSq = TMP_DIFF.lengthSq();
            if (mSq < intMinSq && mSq > 1e-10) {
              const md = Math.sqrt(mSq);
              TMP_MID_PUSH.copy(TMP_DIFF).multiplyScalar(((intMin - md) / md) * 1.18);
              tailPos.add(TMP_MID_PUSH);
              passHit = true;
            }
          }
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
          // Always push smoothly behind the keyboard (-Z) instead of snapping/teleporting between -Z and +Y
          tailPos.z = minZ;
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
      j.currHead.copy(TMP_HEAD);
      j.restWorldQ.copy(TMP_Q_REST_WORLD);
      j.segLenLive = segLen;

      TMP_RAW_REST_DIR.copy(j.boneAxisLocal).applyQuaternion(TMP_Q_REST_WORLD).normalize();
      TMP_REST_DIR.copy(TMP_RAW_REST_DIR);
      if (!useLiveRest && p.gravityFall && p.gravityFall > 0) {
        // Distortion-free world-gravity fall: preserves upright clearance (0° shift when upright or yawing)
        // while allowing hanging locks to fall vertically under gravity when head/torso pitches or rolls.
        const gFall = clamp(p.gravityFall, 0, 0.96);
        if (bone.parent) {
          bone.parent.getWorldQuaternion(TMP_Q_PARENT);
        } else {
          TMP_Q_PARENT.identity();
        }
        TMP_PARENT_FWD.copy(j.parentFwdLocal).applyQuaternion(TMP_Q_PARENT);
        TMP_PARENT_RIGHT.copy(j.parentRightLocal).applyQuaternion(TMP_Q_PARENT);
        const yawSin = TMP_PARENT_FWD.x - TMP_PARENT_RIGHT.z;
        const yawCos = TMP_PARENT_FWD.z + TMP_PARENT_RIGHT.x;
        const yawNorm = Math.hypot(yawSin, yawCos);
        const sYaw = yawNorm > 1e-5 ? yawSin / yawNorm : 0;
        const cYaw = yawNorm > 1e-5 ? yawCos / yawNorm : 1;
        const uz = j.uprightDirZeroYaw;
        TMP_GRAV_DIR.set(
          uz.x * cYaw + uz.z * sYaw,
          uz.y,
          -uz.x * sYaw + uz.z * cYaw,
        );
        TMP_REST_DIR.lerp(TMP_GRAV_DIR, gFall);
        if (TMP_REST_DIR.lengthSq() > 1e-8) TMP_REST_DIR.normalize();
        else TMP_REST_DIR.copy(TMP_GRAV_DIR);
      }
      if (!useLiveRest && p.worldDownBias && p.worldDownBias > 0) {
        const wDown = clamp(p.worldDownBias, 0, 0.95);
        TMP_REST_DIR.set(
          TMP_REST_DIR.x * (1 - wDown),
          TMP_REST_DIR.y * (1 - wDown) - wDown,
          TMP_REST_DIR.z * (1 - wDown),
        );
        if (TMP_REST_DIR.lengthSq() > 1e-8) TMP_REST_DIR.normalize();
        else TMP_REST_DIR.set(0, -1, 0);
      }
      j.restDirWorld.copy(TMP_REST_DIR);
      TMP_REST_TAIL.copy(TMP_HEAD).addScaledVector(TMP_REST_DIR, segLen);

      const cosLimit = Math.cos(p.maxAngleRad);
      const sinLimit = Math.sqrt(Math.max(0, 1 - cosLimit * cosLimit));

      // Compute oscillation-free collider-safe clip target when an embedded clip drives this bone
      if (useLiveRest) {
        TMP_CLIP_TAIL.copy(TMP_REST_TAIL);
        if (this.resolveColliders(TMP_CLIP_TAIL, j, TMP_HEAD)) {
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
          j.midX = (TMP_HEAD.x + TMP_CLIP_TAIL.x) * 0.5;
          j.midY = (TMP_HEAD.y + TMP_CLIP_TAIL.y) * 0.5;
          j.midZ = (TMP_HEAD.z + TMP_CLIP_TAIL.z) * 0.5;
          j.boundR = segLen * 0.5;
          j.vel.multiplyScalar(0.5);
          j.prevHead.copy(TMP_HEAD);
          j.initialized = true;
          j.wasCollided = false;
          TMP_Q_DELTA.setFromUnitVectors(TMP_RAW_REST_DIR, TMP_CLIP_DIR);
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
        j.midX = (TMP_HEAD.x + TMP_REST_TAIL.x) * 0.5;
        j.midY = (TMP_HEAD.y + TMP_REST_TAIL.y) * 0.5;
        j.midZ = (TMP_HEAD.z + TMP_REST_TAIL.z) * 0.5;
        j.boundR = segLen * 0.5;
        j.vel.set(0, 0, 0);
        j.prevHead.copy(TMP_HEAD);
        j.initialized = true;
        j.wasCollided = false;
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
      if (p.flutterScale && p.flutterScale > 0) {
        // Travelling cloth-ripple breeze scaled by segment length & natural stiffness so light fabric visibly breathes
        const flutterGain = p.flutterScale * calmWind * (1 - clipAmt) * (0.65 + Math.min(j.depth, 4) * 0.18);
        const gust = 0.72 + 0.28 * Math.sin(elapsed * 0.62 + j.phase * 0.35);
        const rippleX = Math.sin(elapsed * 2.45 - j.depth * 0.85 + j.phase) * 0.72 +
          Math.sin(elapsed * 4.1 - j.depth * 1.15 + j.side * 1.1 + j.phase * 1.7) * 0.28;
        const rippleY = Math.cos(elapsed * 1.85 - j.depth * 0.7 + j.phase * 0.8) * 0.32;
        const rippleZ = Math.cos(elapsed * 2.15 - j.depth * 0.8 + j.side * 0.6 + j.phase * 1.2) * 0.62 +
          Math.sin(elapsed * 3.6 - j.depth * 1.05 + j.phase * 0.4) * 0.25;
        TMP_WIND.x += rippleX * flutterGain * gust;
        TMP_WIND.y += rippleY * flutterGain * gust;
        TMP_WIND.z += rippleZ * flutterGain * gust;
      }

      const maxVel = Math.min(1.45, Math.max(0.85, segLen * 12));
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

      // 4. Clamp maximum deflection angle from rest pose.
      //    When a body or strand collider pushed this bone out on the previous frame, use the
      //    generous post-collision cone here so Step 4 never yanks the bone back into the obstacle
      //    (creating a frame-to-frame snap-back loop); the harmonic spring smoothly pulls it back
      //    inside `maxAngleRad` as soon as the obstacle clears.
      const prevCollided = j.wasCollided;
      const postLimit = Math.min(Math.PI * 0.68, Math.max(p.maxAngleRad * 2.5, 0.88));
      const activeCosLimit = prevCollided ? Math.cos(postLimit) : cosLimit;
      const activeSinLimit = prevCollided ? Math.sqrt(Math.max(0, 1 - activeCosLimit * activeCosLimit)) : sinLimit;
      const dot = TMP_DIR.dot(TMP_REST_DIR);
      if (dot < activeCosLimit) {
        TMP_PERP.copy(TMP_DIR).addScaledVector(TMP_REST_DIR, -dot);
        if (TMP_PERP.lengthSq() < 1e-10) {
          TMP_DIR.copy(TMP_REST_DIR);
        } else {
          TMP_PERP.normalize();
          TMP_DIR.copy(TMP_REST_DIR).multiplyScalar(activeCosLimit).addScaledVector(TMP_PERP, activeSinLimit).normalize();
        }
      }

      TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);

      // 5. Resolve sphere, capsule & desk-box colliders (use a generous post-collision safety cone
      //    so colliders actually push hair/cloth cleanly out of arms & chest instead of clamping back inside!)
      const didCollide = this.resolveColliders(TMP_NEXT_TAIL, j, TMP_HEAD);
      if (didCollide) {
        TMP_DIR.subVectors(TMP_NEXT_TAIL, TMP_HEAD);
        if (TMP_DIR.lengthSq() > 1e-10) {
          TMP_DIR.normalize();
          const cosPost = Math.cos(postLimit);
          const dot2 = TMP_DIR.dot(TMP_REST_DIR);
          if (dot2 < cosPost) {
            TMP_PERP.copy(TMP_DIR).addScaledVector(TMP_REST_DIR, -dot2);
            if (TMP_PERP.lengthSq() > 1e-10) {
              const sinPost = Math.sqrt(Math.max(0, 1 - cosPost * cosPost));
              TMP_PERP.normalize();
              TMP_DIR.copy(TMP_REST_DIR).multiplyScalar(cosPost).addScaledVector(TMP_PERP, sinPost).normalize();
            } else {
              TMP_DIR.copy(TMP_REST_DIR);
            }
          }
          TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);
        }
      }
      // Keep `wasCollided` active while outside `maxAngleRad` so the spring returns smoothly with zero snap
      j.wasCollided = didCollide || (prevCollided && TMP_DIR.dot(TMP_REST_DIR) < cosLimit);

      // During clip transition (0 < clipAmt < 1), smoothly blend spring direction toward collider-safe clip direction
      if (useLiveRest) {
        TMP_DIR.lerp(TMP_CLIP_DIR, clipAmt);
        if (TMP_DIR.lengthSq() > 1e-10) TMP_DIR.normalize();
        else TMP_DIR.copy(TMP_CLIP_DIR);
        TMP_NEXT_TAIL.copy(TMP_HEAD).addScaledVector(TMP_DIR, segLen);
      }

      // Update velocity consistently without turning collider push-out into explosive velocity spikes
      j.vel.subVectors(TMP_NEXT_TAIL, j.currTail).multiplyScalar(1 / dt);
      const vSq = j.vel.lengthSq();
      if (vSq > maxVelSq) {
        j.vel.multiplyScalar(maxVel / Math.sqrt(vSq));
      }
      if (didCollide) {
        j.vel.multiplyScalar(0.55);
      } else {
        // Framerate-independent mild velocity decay (preserves lively cloth swing at 60–240 FPS)
        const dragPer60 = useLiveRest ? 0.85 : p.flutterScale ? 0.975 : 0.92;
        j.vel.multiplyScalar(Math.pow(dragPer60, dt * 60));
      }
      j.currTail.copy(TMP_NEXT_TAIL);
      j.midX = (TMP_HEAD.x + TMP_NEXT_TAIL.x) * 0.5;
      j.midY = (TMP_HEAD.y + TMP_NEXT_TAIL.y) * 0.5;
      j.midZ = (TMP_HEAD.z + TMP_NEXT_TAIL.z) * 0.5;
      j.boundR = segLen * 0.5;

      // 6. Apply world-space swing rotation to bone (always swing from the bone's TRUE rest axis
      //    `TMP_RAW_REST_DIR`, never the `worldDownBias`-shifted target `TMP_REST_DIR`!)
      TMP_Q_DELTA.setFromUnitVectors(TMP_RAW_REST_DIR, TMP_DIR);
      if (bone.parent) {
        bone.parent.getWorldQuaternion(TMP_Q_PARENT);
        bone.quaternion.copy(TMP_Q_PARENT).invert().multiply(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
      } else {
        bone.quaternion.copy(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
      }
      updateBoneMatrixWorldSelf(bone);

      totalEnergy += j.vel.length();
    }

    // 7. Strand-to-strand capsule collision pass (hair <-> clothing, clothing <-> clothing, hair <-> hair)
    if (this.strandPairs.length > 0) {
      this.resolveStrandCollisions();
    }

    this.lastEnergy = totalEnergy / Math.max(1, this.joints.length);
  }

  /**
   * Two-pass segment-to-segment (capsule-to-capsule) strand collision solver.
   * Accumulates and averages multi-contact pushes with damped relaxation and normal-velocity
   * cancellation so overlapping hair & clothing strands glide smoothly apart with ZERO
   * ping-pong oscillation or physics fighting.
   */
  private resolveStrandCollisions(): void {
    const joints = this.joints;
    const pairs = this.strandPairs;
    const nJoints = joints.length;
    const nPairs = pairs.length;
    const RELAX = 0.62;

    for (let iter = 0; iter < 3; iter++) {
      let anyHit = false;
      for (let i = 0; i < nJoints; i++) {
        const j = joints[i];
        j.dirty = false;
        j.pushX = 0;
        j.pushY = 0;
        j.pushZ = 0;
        j.pushCount = 0;
      }

      for (let pi = 0; pi < nPairs; pi++) {
        const pair = pairs[pi];
        const a = joints[pair.idxA];
        const b = joints[pair.idxB];
        if (!a.initialized || !b.initialized) continue;

        const rSum = a.boundR + b.boundR + pair.minDist;
        if (Math.abs(a.midX - b.midX) > rSum) continue;
        if (Math.abs(a.midY - b.midY) > rSum) continue;
        if (Math.abs(a.midZ - b.midZ) > rSum) continue;

        const dSq = closestPointsSegments(a.currHead, a.currTail, b.currHead, b.currTail);
        const minDist = pair.minDist;
        if (dSq >= minDist * minDist) continue;

        let d = 0;
        if (dSq > 1e-10) {
          d = Math.sqrt(dSq);
          TMP_SEG_N.subVectors(TMP_SEG_CA, TMP_SEG_CB).multiplyScalar(1 / d);
        } else {
          TMP_SEG_N.subVectors(a.currTail, b.currTail);
          if (TMP_SEG_N.lengthSq() > 1e-10) TMP_SEG_N.normalize();
          else TMP_SEG_N.set(a.side >= 0 ? 1 : -1, 0.15, -0.35).normalize();
        }

        const pen = minDist - d;
        if (pair.weightA > 0) {
          const pushA = pen * pair.weightA * clamp(segOutS * 1.1, 0.45, 1.0);
          a.pushX += TMP_SEG_N.x * pushA;
          a.pushY += TMP_SEG_N.y * pushA;
          a.pushZ += TMP_SEG_N.z * pushA;
          a.pushCount++;
          a.dirty = true;
        }
        if (pair.weightB > 0) {
          const pushB = pen * pair.weightB * clamp(segOutT * 1.1, 0.45, 1.0);
          b.pushX -= TMP_SEG_N.x * pushB;
          b.pushY -= TMP_SEG_N.y * pushB;
          b.pushZ -= TMP_SEG_N.z * pushB;
          b.pushCount++;
          b.dirty = true;
        }
        anyHit = true;
      }

      if (!anyHit) break;

      // Re-project affected joints in topological order (parent before child) so chains stay continuous
      for (let i = 0; i < nJoints; i++) {
        const j = joints[i];
        const parentDirty = j.parentJointIdx >= 0 && joints[j.parentJointIdx].dirty;
        if (!j.dirty && !parentDirty) continue;

        const bone = j.bone;
        if (parentDirty) {
          updateBoneMatrixWorldSelf(bone);
          bone.getWorldPosition(TMP_HEAD);
          TMP_DIFF.subVectors(TMP_HEAD, j.currHead);
          j.currHead.copy(TMP_HEAD);
          j.currTail.add(TMP_DIFF);
          j.dirty = true;
        }

        if (j.pushCount > 0) {
          const invCount = RELAX / j.pushCount;
          TMP_MID_PUSH.set(j.pushX * invCount, j.pushY * invCount, j.pushZ * invCount);
          const pushLen = TMP_MID_PUSH.length();
          const maxPush = j.segLenLive * 0.30;
          if (pushLen > maxPush && pushLen > 1e-8) {
            TMP_MID_PUSH.multiplyScalar(maxPush / pushLen);
          }
          j.currTail.add(TMP_MID_PUSH);
          j.wasCollided = true;
          // Cancel inward velocity component moving back toward the obstacle so strands glide instead of buzzing
          if (pushLen > 1e-6) {
            TMP_SEG_N.copy(TMP_MID_PUSH).multiplyScalar(1 / Math.min(pushLen, maxPush));
            const vn = j.vel.dot(TMP_SEG_N);
            if (vn < 0) {
              j.vel.addScaledVector(TMP_SEG_N, -vn);
            }
          }
          j.vel.multiplyScalar(0.82);
        }

        // Enforce bone length, body colliders, and post-collision angle cone
        TMP_DIR.subVectors(j.currTail, j.currHead);
        if (TMP_DIR.lengthSq() < 1e-10) {
          TMP_DIR.copy(j.restDirWorld);
        } else {
          TMP_DIR.normalize();
        }
        TMP_NEXT_TAIL.copy(j.currHead).addScaledVector(TMP_DIR, j.segLenLive);
        if (this.resolveColliders(TMP_NEXT_TAIL, j, j.currHead)) {
          j.wasCollided = true;
        }

        TMP_DIR.subVectors(TMP_NEXT_TAIL, j.currHead);
        if (TMP_DIR.lengthSq() < 1e-10) {
          TMP_DIR.copy(j.restDirWorld);
        } else {
          TMP_DIR.normalize();
        }
        const postLimit = Math.min(Math.PI * 0.72, Math.max(j.params.maxAngleRad * 2.2, 0.72));
        const cosPost = Math.cos(postLimit);
        const dotPost = TMP_DIR.dot(j.restDirWorld);
        if (dotPost < cosPost) {
          TMP_PERP.copy(TMP_DIR).addScaledVector(j.restDirWorld, -dotPost);
          if (TMP_PERP.lengthSq() > 1e-10) {
            const sinPost = Math.sqrt(Math.max(0, 1 - cosPost * cosPost));
            TMP_PERP.normalize();
            TMP_DIR.copy(j.restDirWorld).multiplyScalar(cosPost).addScaledVector(TMP_PERP, sinPost).normalize();
          } else {
            TMP_DIR.copy(j.restDirWorld);
          }
        }

        j.currTail.copy(j.currHead).addScaledVector(TMP_DIR, j.segLenLive);
        j.midX = (j.currHead.x + j.currTail.x) * 0.5;
        j.midY = (j.currHead.y + j.currTail.y) * 0.5;
        j.midZ = (j.currHead.z + j.currTail.z) * 0.5;

        // Apply exact incremental swing from bone's current live orientation to TMP_DIR
        bone.getWorldQuaternion(TMP_Q_REST_WORLD);
        TMP_REST_DIR.copy(j.boneAxisLocal).applyQuaternion(TMP_Q_REST_WORLD).normalize();
        TMP_Q_DELTA.setFromUnitVectors(TMP_REST_DIR, TMP_DIR);
        if (bone.parent) {
          bone.parent.getWorldQuaternion(TMP_Q_PARENT);
          bone.quaternion.copy(TMP_Q_PARENT).invert().multiply(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
        } else {
          bone.quaternion.copy(TMP_Q_DELTA).multiply(TMP_Q_REST_WORLD);
        }
        updateBoneMatrixWorldSelf(bone);
      }
    }
  }
}
