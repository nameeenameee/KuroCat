# Adding a New 3D Character Model (OOP Guide)

All custom 3D models live under `src/models3d/` and inherit from `BaseModel3D` (or `HumanoidModel3D` for Rigify/humanoid skeletons).

## Class Hierarchy

- **`BaseModel3D`** (`BaseModel3D.ts`): GLB loading, scene normalization (`facingYaw`, `targetHeight`, grounding), root emotional/physics state machine (idle, squash/stretch, hop, wobble, peek clinging, scruff pendulum, angry stomps, dizzy sway), and lifecycle.
- **`HumanoidModel3D`** (`HumanoidModel3D.ts`): Rigify bone bindings (head, eyes, closed eyelids, spine, shoulders, two-bone IK arms, legs), head/eye tracking, special-state arm poses (cross-arms, yawn, stretch, scruff, sleep, privacy, peek wave), and hit-test helpers.
- **`ChibiCatgirlModel3D`** (`ChibiCatgirlModel3D.ts`): `rigify-catgirl` profile using 2 arms (inner keys) + 2 twintails (outer keys & mouse wrap).

---

## Checklist for Adding a New Model

1. **Place the `.glb`** in `public/models/<name>.glb` (or `<appDataDir>/models/<name>.glb` for user-supplied models).
2. **Create a subclass** in `src/models3d/<YourModel>3D.ts` extending `HumanoidModel3D` (or `BaseModel3D` for non-humanoids).
3. **Register the `rigProfile`** in `src/models3d/index.ts` inside `MODEL_REGISTRY`.
4. **Add the skin config** in `src/builtinCats.ts` and `src/catSkins.ts` (and `src-tauri/src/cats.rs` / `src-tauri/src/custom_model.rs` if built-in).

---

## Template A: KuroCat-Style 3D Character (e.g., Catgirl with a Tail)

Uses KuroCat's **original typing algorithm** (left/right paws for keyboard & mouse, tail for edge/special keys).
Because `BaseModel3D.onKeyDown` returns `null` by default, `catEngine3d.ts` automatically runs its standard paw/tail routing and passes `pawLeftTarget`, `pawRightTarget`, `tailTarget`, and `mouseTarget` into `update(s)`.

```ts
import * as THREE from 'three';
import {
  HumanoidModel3D,
  buildRibbonChain,
  solveBezierRibbon,
  updateAncestorChainWorld,
  type BaseFrameContext,
  type CustomModelHitZone,
  type CustomModelUpdateState,
  type RibbonChain,
} from './index';

export class CatgirlWithTailModel3D extends HumanoidModel3D {
  private tailChain: RibbonChain | null = null;
  private readonly tailGoal = new THREE.Vector3();

  protected override onSetupAppendages(scene: THREE.Group): void {
    // Bind your tail bone chain (adjust bone prefixes to match your GLB)
    this.tailChain = buildRibbonChain(
      scene,
      ['Tail', 'Tail.001', 'Tail.002', 'Tail.003'],
      'Tail.003_end',
      1,
    );
  }

  protected override onUpdatePostHumanoid(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    if (!this.tailChain) return;
    updateAncestorChainWorld(this.tailChain.bones[0], this.root);

    // Strike s.tailTarget when KuroCat's tail algorithm triggers, otherwise idle sway
    const striking = s.tailTarget !== null && frame.peek <= 0.08 && frame.scruff <= 0.15;
    if (striking && s.tailTarget) {
      this.tailGoal.copy(s.tailTarget);
    } else {
      const rootW = this.tailChain.bones[0].getWorldPosition(new THREE.Vector3());
      this.tailGoal.set(
        rootW.x + 0.55 + Math.sin(frame.elapsed * 2.0) * 0.08,
        rootW.y + 0.25 + Math.cos(frame.elapsed * 2.5) * 0.05,
        rootW.z + 0.20,
      );
    }

    const tip = this.tailChain.tip.step(this.tailGoal, frame.dt);
    const strikeAmt = this.tailChain.strikeBlend.step(striking ? 1 : 0, frame.dt);
    const pressAmt = this.tailChain.press.step(s.tailPress ? 1 : 0, frame.dt);
    solveBezierRibbon(this.tailChain, tip, 0, strikeAmt, pressAmt, frame.elapsed, 0);
  }

  protected override onHitTestAppendages(ray: THREE.Ray): CustomModelHitZone {
    // Optional: raycast against this.tailChain.bones and return 'tail'
    return null;
  }
}
```

---

## Template B: Autonomous Effectors (e.g., 4 Magical Items, No Hand Typing)

The character **does not type with her own hands** (`armMode = 'idle-only'`), while 4 floating magical items handle all keyboard, mouse, and gamepad inputs.

```ts
import * as THREE from 'three';
import {
  HumanoidModel3D,
  type BaseFrameContext,
  type CustomModelUpdateState,
  type KeyRouteResult,
  type KeyRoutingContext,
} from './index';

export class MageItemsModel3D extends HumanoidModel3D {
  // Keeps her arms in relaxed/idle pose during typing (still supports peek/scruff/sleep/angry)
  protected override armMode: 'ik' | 'idle-only' = 'idle-only';

  protected override onSetupAppendages(scene: THREE.Group): void {
    // Create or bind your 4 magical item meshes/bones here and attach to this.root
  }

  public override onKeyDown(
    keyId: string,
    keyWorld: THREE.Vector3,
    ctx: KeyRoutingContext,
  ): KeyRouteResult {
    // Route keyWorld to one of your 4 magical item slots
    return { handled: true, popupSide: keyWorld.x < 0 ? -1 : 1 };
  }

  public override onKeyUp(keyId: string): void {
    // Release matching magical item slot
  }

  protected override computeActivityState(
    s: CustomModelUpdateState,
    peek: number,
    scruff: number,
    privacy: number,
  ) {
    // Report active/typing state based on your 4 magical item slots
    return super.computeActivityState(s, peek, scruff, privacy);
  }

  protected override onUpdatePostHumanoid(s: CustomModelUpdateState, frame: BaseFrameContext): void {
    // Animate the 4 magical items toward their assigned key/mouse/gamepad targets
  }
}
```
