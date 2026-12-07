import type { CatModel3DConfig } from '../catSkins';
import { BaseModel3D } from './BaseModel3D';
import { ChibiCatgirlModel3D } from './ChibiCatgirlModel3D';
import { MintModel3D } from './MintModel3D';

export { BaseModel3D, type BaseFrameContext } from './BaseModel3D';
export { HumanoidModel3D, type ArmGoalsResult, type HumanoidBoneMap } from './HumanoidModel3D';
export { ChibiCatgirlModel3D } from './ChibiCatgirlModel3D';
export { MintModel3D } from './MintModel3D';
export * from './rigUtils';
export * from './types';

export type Model3DFactory = (config: CatModel3DConfig, onLoaded?: () => void) => BaseModel3D;

/**
 * Registry mapping `CatModel3DConfig.rigProfile` to its `BaseModel3D` subclass.
 * Add new character model classes here when introducing new rig/typing archetypes.
 */
const MODEL_REGISTRY: Record<string, Model3DFactory> = {
  'rigify-catgirl': (config, onLoaded) => new ChibiCatgirlModel3D(config, onLoaded),
  'biped-catgirl-tail': (config, onLoaded) => new MintModel3D(config, onLoaded),
};

export function createCustomModel3D(config: CatModel3DConfig, onLoaded?: () => void): BaseModel3D {
  const profile = config.rigProfile ?? 'rigify-catgirl';
  const factory = MODEL_REGISTRY[profile] ?? MODEL_REGISTRY['rigify-catgirl'];
  return factory(config, onLoaded);
}
