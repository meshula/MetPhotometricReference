export type RuntimeState =
  | "idle"
  | "loading"
  | "ready"
  | "unavailable"
  | "error";

export type RuntimeStatus = {
  state: RuntimeState;
  source: string;
  detail: string;
};

export type StageSummary = {
  rootFile: string;
  rootLayerIdentifier?: string;
  primCount?: number;
  layerCount?: number;
  meshPrimCount?: number;
  authoredPointCount?: number;
  authoredFaceCount?: number;
  materialPrimCount?: number;
  materialBindingCount?: number;
  textureAssetCount?: number;
  payloadPrimCount?: number;
  variantSetCount?: number;
  instancePrimCount?: number;
  timeCodesPerSecond?: number;
  startTimeCode?: number;
  endTimeCode?: number;
  upAxis?: string;
  error?: string;
};

export type RenderableMesh = {
  path: string;
  name: string;
  points: number[];
  indices: number[];
  uvs?: number[];
  matrix: number[];
  instanceMatrices?: number[][];
  instanceOwnerPath?: string;
  color?: number[];
  material?: RenderableMaterial;
  materialSubsets?: RenderableMaterialSubset[];
  pointComputationCount?: number;
  usedComputedPoints?: boolean;
  usdSkelFallbackAvailable?: boolean;
  hydraCreatedMeshRprimCount?: number;
  hydraCreatedExtComputationCount?: number;
  hydraCreatedMaterialCount?: number;
  sceneIndexPrimType?: string;
  sceneIndexHasSkelRoot?: boolean;
  sceneIndexSkeletonPath?: string;
  sceneIndexAnimationSourcePath?: string;
  sceneIndexExtComputationPrimvarCount?: number;
  sceneIndexHasComputedPointsPrimvar?: boolean;
  sceneIndexComputedPointsSourcePath?: string;
  sceneIndexComputedPointsOutputName?: string;
};

export type RenderableMaterialSubset = {
  path: string;
  name: string;
  start: number;
  count: number;
  material?: RenderableMaterial;
};

export type RenderableMaterial = {
  path?: string;
  shaderId?: string;
  // Scalars
  diffuseColor?: number[];
  roughness?: number;
  metallic?: number;
  opacity?: number;
  emissiveColor?: number[];
  clearcoat?: number;
  clearcoatRoughness?: number;
  ior?: number;
  // Textures
  diffuseTexture?: RenderableTexture;
  roughnessTexture?: RenderableTexture;
  metallicTexture?: RenderableTexture;
  normalTexture?: RenderableTexture;
  occlusionTexture?: RenderableTexture;
  emissiveTexture?: RenderableTexture;
  clearcoatTexture?: RenderableTexture;
  clearcoatRoughnessTexture?: RenderableTexture;
  opacityTexture?: RenderableTexture;
};

export type StageLight = {
  path: string;
  name: string;
  typeName: string;
  matrix: number[];
  color?: number[];
  intensity?: number;
  exposure?: number;
  width?: number;
  height?: number;
  radius?: number;
  angle?: number;
  texture?: RenderableTexture;
};

export type RenderableTexture = {
  path: string;
  mimeType: string;
  data: Uint8Array;
};

export type StageLoadRequest = {
  files: File[];
  rootFile?: File;
  referenceHydraRenderInterface?: unknown;
  loadAllPayloads?: boolean;
};

export type StageLoadResult = {
  summary: StageSummary | null;
  renderables?: RenderableMesh[];
  usedReferenceHydraDriver?: boolean;
};

export type PrimTransform = {
  path: string;
  matrix: number[];
};

export type DroppedAssetTransform = {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
};

export type StageCamera = {
  path: string;
  name: string;
  matrix: number[];
  fov?: number;
};

export type SceneGraphPrim = {
  path: string;
  name: string;
  typeName: string;
  depth: number;
  isActive: boolean;
  hasChildren: boolean;
  hasVariantSets?: boolean;
  hasPayloads?: boolean;
  isPayloadLoaded?: boolean;
};

export type PrimAttribute = {
  name: string;
  typeName: string;
  isAuthored: boolean;
  value?: string;
  valueIsArray?: boolean;
  valueElementCount?: number;
  variantOptions?: string[]; // defined when typeName === "variantSet"
};

export type HydraSyncDriver = {
  SetTime: (timeCode: number) => void;
  Draw: () => RenderableMesh[];
  GetStartTimeCode?: () => number;
  GetEndTimeCode?: () => number;
  GetTimeCodesPerSecond?: () => number;
  delete?: () => void;
};

export type ReferenceHydraDriver = {
  SetTime: (timeCode: number) => void;
  Draw: () => void;
  GetStartTimeCode?: () => number;
  GetEndTimeCode?: () => number;
  GetTimeCodesPerSecond?: () => number;
  delete?: () => void;
};

export type UsdWebViewBindings = {
  ready?: Promise<unknown>;
  createDataFile?: (path: string, data: Uint8Array) => void;
  extractRenderables?: (path: string) => RenderableMesh[];
  extractRenderablesWithMaterials?: (path: string) => RenderableMesh[];
  extractRenderablesWithMaterialsUnderRoot?: (path: string, primPath: string) => RenderableMesh[];
  extractRenderablesAtTime?: (path: string, timeCode: number) => RenderableMesh[];
  extractHydraRenderablesAtTime?: (path: string, timeCode: number) => RenderableMesh[];
  extractHydraRenderableSnapshotAtTime?: (path: string, timeCode: number) => RenderableMesh[] | null;
  extractHydraRenderableSubtreeAtTime?: (path: string, primPath: string, timeCode: number) => RenderableMesh[] | null;
  createHydraSyncDriver?: (path: string) => HydraSyncDriver | null;
  createReferenceHydraDriver?: (path: string, renderInterface: unknown) => ReferenceHydraDriver | null;
  extractTransformsAtTime?: (path: string, timeCode: number) => PrimTransform[];
  openStage?: (path: string, loadAllPayloads?: boolean) => Promise<StageSummary> | StageSummary;
  getSceneGraph?: (stagePath: string) => SceneGraphPrim[];
  getPrimAttributes?: (stagePath: string, primPath: string) => PrimAttribute[];
  extractStageLights?: (stagePath: string) => StageLight[];
  extractStageCameras?: (stagePath: string) => StageCamera[];
  setPrimScale?: (stagePath: string, primPath: string, scale: number) => boolean;
  setPrimTransform?: (
    stagePath: string,
    primPath: string,
    scale: number,
    height: number,
    upAxis: "y" | "z"
  ) => boolean;
  setPrimTRS?: (
    stagePath: string,
    primPath: string,
    tx: number,
    ty: number,
    tz: number,
    rx: number,
    ry: number,
    rz: number,
    sx: number,
    sy: number,
    sz: number
  ) => boolean;
  setPrimUpAxis?: (stagePath: string, primPath: string, axis: "y" | "z") => boolean;
  setVariantSelection?: (stagePath: string, primPath: string, variantSetName: string, selection: string) => boolean;
  setPayloadLoaded?: (stagePath: string, primPath: string, loaded: boolean) => boolean;
  setAllPayloadsLoaded?: (stagePath: string, loaded: boolean) => void;
};

export type UsdWebViewFactory = (options: {
  locateFile: (path: string) => string;
}) => Promise<UsdWebViewBindings> | UsdWebViewBindings;

declare global {
  interface Window {
    UsdWebViewBindings?: {
      createRuntime: UsdWebViewFactory;
    };
  }
}
