import * as THREE from 'three';
import type { CatSkinConfig } from './catSkins';
import type {
  Character3DAccessoryFit,
  Character3DAdapter,
  Character3DFishingState,
  Character3DFrameState,
} from './customCharacterTypes';
import { NaiwaDeskGlbDevOverlay, type NaiwaDeskDevHost } from './naiwaDeskGlbDev';

/**
 * 3D Naiwa ("奶蛙") character adapter for KuroCatEngine3D.
 *
 * Mounts the 5189 GLB Naiwa desk rig (`NaiwaDeskGlbDevOverlay`) cleanly with
 * zero legacy procedural fallback mesh (so there is never an old-model flash
 * during initial load or Vite HMR).
 */
export class NaiwaCharacter3D implements Character3DAdapter {
  public readonly id = 'naiwa';
  public readonly root = new THREE.Group();

  private readonly devGlbOverlay: NaiwaDeskGlbDevOverlay | null = null;

  constructor(devHost?: NaiwaDeskDevHost) {
    this.root.name = 'NaiwaCharacter3D';
    if (devHost) {
      this.devGlbOverlay = new NaiwaDeskGlbDevOverlay(devHost);
      this.root.add(this.devGlbOverlay.group);
    }
  }

  public setVisible(visible: boolean): void {
    this.root.visible = visible;
    this.devGlbOverlay?.setVisible(visible);
  }

  public isReady(): boolean {
    if (!this.devGlbOverlay) return true;
    return this.devGlbOverlay.isReady();
  }

  public preload(): void {
    this.devGlbOverlay?.preload();
  }

  public isAnimating(): boolean {
    if (!this.root.visible) return false;
    return this.devGlbOverlay?.isAnimating() ?? false;
  }

  public isActionBlockingKnit(): boolean {
    if (!this.root.visible) return false;
    return this.devGlbOverlay?.isActionBlockingKnit() ?? false;
  }

  public setSkin(_skin: CatSkinConfig): void {
    // 5189 GLB carries Naiwa's native clay texture & paired eye projection shader.
  }

  public onKeyDown(worldTarget: THREE.Vector3, side: -1 | 1, _useTail: boolean): void {
    this.devGlbOverlay?.onKeyDown(worldTarget, side);
  }

  public onTapZone(zone: 'nose' | 'chin' | 'tail' | 'head' | 'body'): void {
    this.devGlbOverlay?.onTapZone(zone);
  }

  public syncDeskTransform(deskHopY: number, peek: number): boolean {
    return this.devGlbOverlay?.syncDeskTransform(deskHopY, peek) ?? false;
  }

  public updateFishingPose(fishing: Character3DFishingState): void {
    if (!this.root.visible) return;
    if (fishing.active) {
      this.root.position.copy(fishing.rootPos);
      this.root.rotation.copy(fishing.rootRot);
      this.root.scale.setScalar(fishing.rootScale);
      this.root.updateMatrixWorld(true);
    }
    this.devGlbOverlay?.updateFishingPose(fishing);
  }

  public update(state: Character3DFrameState): void {
    if (!this.root.visible) return;

    this.root.position.copy(state.rootPos);
    this.root.rotation.copy(state.rootRot);
    this.root.scale.setScalar(state.rootScale);
    this.root.updateMatrixWorld(true);

    this.devGlbOverlay?.update(state);
  }

  public getAccessoryFit(): Character3DAccessoryFit | null {
    return this.devGlbOverlay?.getAccessoryFit() ?? null;
  }

  public dispose(): void {
    this.devGlbOverlay?.dispose();
    this.root.clear();
  }
}
