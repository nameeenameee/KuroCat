import type { CatSkinConfig } from './catSkins';

export type AccessorySlot = 'headTop' | 'face' | 'neck';
export type AccessoryTabSlot = AccessorySlot | 'headset';
export type CatDimension = '3d' | '2d';
export type PlazaCharacterKind = 'parametric_cat' | 'procedural_3d' | 'sprite_2d' | 'glb_3d';

export type Sprite2DLayerKey =
  | 'base'
  | 'leftPaw'
  | 'rightPaw'
  | 'leftPawDown'
  | 'rightPawDown'
  | 'blink'
  | 'happy'
  | 'sleep'
  | 'privacy'
  | 'tail'
  | 'eyes'
  | 'overlay';

export interface Sprite2DLayerRef {
  assetId: string;
  url?: string;
  /** Offline-cached data:image/... URL populated during import so the skin renders with zero network calls. */
  dataUrl?: string;
  x?: number;
  y?: number;
  scale?: number;
  pivotX?: number;
  pivotY?: number;
  restDeg?: number;
  tapDeg?: number;
}

export interface Sprite2DSpec {
  showKuroKeyboard?: boolean;
  canvasWidth?: number;
  canvasHeight?: number;
  breathAmp?: number;
  layers: Partial<Record<Sprite2DLayerKey, Sprite2DLayerRef>>;
}

export type ProceduralShape =
  | 'sphere'
  | 'ellipsoid'
  | 'box'
  | 'roundedBox'
  | 'cylinder'
  | 'cone'
  | 'torus'
  | 'capsule';

export type ProceduralMount = 'body' | 'head' | 'leftArm' | 'rightArm' | 'tail' | 'prop';

export interface ProceduralPrimitive {
  mount: ProceduralMount;
  shape: ProceduralShape;
  pos: [number, number, number];
  rot?: [number, number, number];
  scale: [number, number, number];
  color: string;
  emissive?: string;
  roughness?: number;
}

export interface Procedural3DSpec {
  showKuroKeyboard?: boolean;
  accentColor?: string;
  outlineColor?: string;
  primitives: ProceduralPrimitive[];
}

export interface Glb3DSpec {
  assetId: string;
  url?: string;
  /** Offline-cached data:model/gltf-binary;base64,... URL populated during import when <= 15 MB. */
  dataUrl?: string;
  scale?: number;
  offsetY?: number;
  facingYaw?: number;
  showKuroKeyboard?: boolean;
}

export interface AccessoryTransform {
  x: number;
  y: number;
  scale: number;
}

export interface CustomSlotAccessory {
  id: string;
  slot: AccessoryTabSlot;
  name: string;
  dataUrl: string;
}

export interface CustomStickerConfig {
  dataUrl: string;
  name: string;
  x: number;
  y: number;
  scale: number;
  rotationDeg: number;
}

export interface AccessoryLoadout {
  headTop: string | null;
  headTopColor?: string;
  headTopAccent?: string;
  face: string | null;
  neck: string | null;
  neckColor?: string;
  neckAccent?: string;
  headset?: boolean;
  customSticker?: CustomStickerConfig | null;
  transforms?: Partial<Record<AccessoryTabSlot, AccessoryTransform>>;
  customSlotAccessories?: Partial<Record<AccessoryTabSlot, CustomSlotAccessory | null>>;
  customSlotMeta?: Partial<Record<AccessoryTabSlot, { id: string; slot: AccessoryTabSlot; name: string }>>;
}

export interface AccessoryCatalogItem {
  id: string;
  slot: AccessorySlot;
  dimensions?: CatDimension[];
  name: string;
  author: string;
  description: string;
  defaultColor: string;
  defaultAccent: string;
  recolorable: boolean;
  tags: string[];
  adopts: number;
  emoji: string;
}

export type CatPart2DId =
  | 'ears'
  | 'head'
  | 'leftArm'
  | 'rightArm'
  | 'body'
  | 'hindLegs'
  | 'tail';

export type CatDiagramNodeId = CatPart2DId | 'eyes';

export interface CustomPart2DData {
  part: CatPart2DId;
  sourceDataUrl: string;
  croppedDataUrl: string;
  offsetX: number;
  offsetY: number;
  scale: number;
  rotationDeg: number;
  flipX: boolean;
  keepDynamicFace?: boolean;
}

export type CustomCatParts2D = Partial<Record<CatPart2DId, CustomPart2DData>>;

export interface PlazaAdoptPackage {
  schemaVersion: 1;
  kind: 'kurocat_skin_package';
  characterKind?: PlazaCharacterKind;
  shortCode: string;
  id: string;
  title: string;
  author: string;
  description: string;
  dimensions: CatDimension[];
  preferredMode: CatDimension;
  skin: CatSkinConfig;
  accessories: AccessoryLoadout;
  customParts2D?: CustomCatParts2D;
  customParts3D?: CustomCatParts2D;
  sprite2d?: Sprite2DSpec;
  procedural3d?: Procedural3DSpec;
  glb3d?: Glb3DSpec;
  updatedAt?: string;
}

export interface WardrobeImportedSkin {
  id: string;
  shortCode: string;
  name: string;
  author: string;
  description: string;
  characterKind?: PlazaCharacterKind;
  dimensions: CatDimension[];
  preferredMode: CatDimension;
  skin: CatSkinConfig;
  accessories: AccessoryLoadout;
  hasCustomParts2D: boolean;
  hasCustomParts3D?: boolean;
  hasSprite2D?: boolean;
  hasProcedural3D?: boolean;
  hasGlb3D?: boolean;
  importedAt: number;
}

export interface WardrobeImportedAccessory {
  id: string;
  sourceSkinId?: string | null;
  dimension?: CatDimension;
  slot: AccessoryTabSlot;
  accessoryId: string;
  name: string;
  color?: string | null;
  accent?: string | null;
  transform?: AccessoryTransform | null;
  hasCustomImage: boolean;
  importedAt: number;
}

export interface WardrobeState {
  plazaBaseUrl: string;
  activeAccessories: AccessoryLoadout;
  activeAssetSkinId?: string | null;
  skinAccessories?: Record<string, AccessoryLoadout>;
  skinAssetOwners?: Record<string, string>;
  importedSkins: WardrobeImportedSkin[];
  importedAccessories: WardrobeImportedAccessory[];
}

export interface WardrobeSkinAssets {
  customParts2D?: CustomCatParts2D;
  customParts3D?: CustomCatParts2D;
  customSlotAccessories?: Partial<Record<AccessoryTabSlot, CustomSlotAccessory | null>>;
  customSticker?: CustomStickerConfig | null;
  sprite2d?: Sprite2DSpec | null;
  procedural3d?: Procedural3DSpec | null;
  glb3d?: Glb3DSpec | null;
}

export function createEmptyLoadout(): AccessoryLoadout {
  return {
    headTop: null,
    face: null,
    neck: null,
    headset: false,
  };
}

/**
 * Safari 13–15.3 (macOS 10.15–12.2 WKWebView) & Kylin WebKitGTK 2.28-safe deep clone
 * for JSON-serializable wardrobe payloads (skins, loadouts, custom parts).
 */
export function cloneWardrobeData<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') {
    return value;
  }
  return JSON.parse(JSON.stringify(value)) as T;
}
