import {
  AxesHelper,
  Box3,
  Color,
  type ColorSpace,
  DoubleSide,
  DirectionalLight,
  EquirectangularReflectionMapping,
  Float32BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  MeshBasicMaterial,
  type Material,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  Object3D,
  PerspectiveCamera,
  PointLight,
  Quaternion,
  Raycaster,
  Scene,
  SRGBColorSpace,
  LinearSRGBColorSpace,
  Euler,
  type ToneMapping,
  TextureLoader,
  Texture,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { EXRLoader } from "three/examples/jsm/loaders/EXRLoader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import type { PrimTransform, RenderableMaterial, RenderableMesh, RenderableTexture, StageCamera, StageLight, StageSummary } from "../usd/types";

interface FrameAnim {
  startPos: Vector3;
  startTarget: Vector3;
  endPos: Vector3;
  endTarget: Vector3;
  t: number; // 0 → 1
}

interface PickSelection {
  path: string;
  instanceId: number | null;
}

export type NavigationMode = "orbital" | "game";
export type ViewUpAxis = "y" | "z";
export type TransformMode = "translate" | "rotate" | "scale";

export type DroppedAssetTransform = {
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
};

export type ReferenceHydraRPrim = {
  updatePoints: (points: Float32Array) => void;
  updateIndices: (indices: Int32Array) => void;
  setTransform: (matrix: Float32Array) => void;
};

export type ReferenceHydraRenderInterface = {
  createRPrim: (type: string, id: string) => ReferenceHydraRPrim;
};

const IDENTITY_MATRIX = new Matrix4();
export class ThreeViewport {
  private readonly defaultBackground = new Color(0x181d21);
  private readonly camera: PerspectiveCamera;
  private controls: OrbitControls;
  private renderer: WebGLRenderer;
  private readonly scene: Scene;
  private readonly stageRoot = new Group();
  private readonly stageLightsRoot = new Group();
  private readonly stageOrientationCorrection = new Euler();
  private readonly textureLoader = new TextureLoader();
  private readonly exrLoader = new EXRLoader();
  private readonly hdrLoader = new HDRLoader();
  private readonly textureUrls: string[] = [];
  private readonly textureCache = new Map<string, Promise<Texture | null>>();
  private readonly managedTextures = new Set<Texture>();
  private stageEnvironmentTexture: Texture | null = null;
  private readonly stageEnvironmentQuaternion = new Quaternion();
  private readonly environmentRotationOffset = new Euler();
  private readonly meshByPath = new Map<string, Mesh>();
  private readonly pathByMesh = new Map<Mesh, string>();
  private readonly highlightedMeshes = new Set<Mesh>();
  private textureGeneration = 0;
  private selectedInstance: PickSelection | null = null;
  private selectedInstanceOverlays: Mesh[] = [];
  private readonly raycaster = new Raycaster();
  private animationFrame = 0;
  private frameAnim: FrameAnim | null = null;
  private readonly resizeObserver: ResizeObserver;
  private navigationMode: NavigationMode = "orbital";
  private viewUpAxis: ViewUpAxis = "z";
  private gameCameraSpeed = 2;
  private gamePointerActive = false;
  private lastFrameTime = performance.now();
  private readonly gameKeys = new Set<string>();
  private readonly gameForward = new Vector3();
  private readonly gameRight = new Vector3();
  private readonly gameMove = new Vector3();
  private readonly gameUp = new Vector3(0, 1, 0);
  private readonly transformProxy = new Object3D();
  private readonly transformControls: TransformControls;
  private transformControlsHelper: Object3D | null = null;
  private transformRootPath: string | null = null;
  private transformChangeCallback: ((transform: DroppedAssetTransform) => void) | null = null;
  private transformCommitCallback: ((transform: DroppedAssetTransform) => void) | null = null;

  constructor(private readonly host: HTMLElement) {
    this.scene = new Scene();
    this.scene.background = this.defaultBackground;

    this.camera = new PerspectiveCamera(50, 1, 0.01, 10000);
    this.camera.position.set(4, 3, 6);

    const renderer = new WebGLRenderer({ antialias: true, alpha: false });
    this.renderer = renderer;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.host.appendChild(renderer.domElement);

    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;

    this.transformProxy.name = "Dropped Asset Transform Target";
    this.transformProxy.visible = false;
    this.scene.add(this.transformProxy);

    this.transformControls = new TransformControls(this.camera, renderer.domElement);
    this.transformControls.enabled = false;
    this.transformControls.setMode("translate");
    this.transformControls.setSpace("local");
    this.transformControls.setSize(0.85);
    this.transformControls.addEventListener("dragging-changed", (event) => {
      this.controls.enabled = this.navigationMode === "orbital" && event.value !== true;
    });
    this.transformControls.addEventListener("objectChange", () => {
      if (!this.transformRootPath) {
        return;
      }
      const transform = this.getDroppedAssetTransformFromProxy();
      this.applyDroppedAssetTransform(this.transformRootPath, transform);
      this.transformChangeCallback?.(transform);
    });
    this.transformControls.addEventListener("mouseUp", () => {
      if (!this.transformRootPath) {
        return;
      }
      this.transformCommitCallback?.(this.getDroppedAssetTransformFromProxy());
    });
    this.transformControlsHelper = this.transformControls.getHelper();
    this.transformControlsHelper.visible = false;
    this.scene.add(this.transformControlsHelper);

    this.stageRoot.name = "USD Stage Root";
    this.scene.add(this.stageRoot);
    this.stageLightsRoot.name = "USD Stage Lights";
    this.scene.add(this.stageLightsRoot);
    this.scene.add(new AxesHelper(1.25));

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.host);
    this.installGameNavigationHandlers();
    this.resize();
  }

  start(onTick?: () => void): void {
    const render = () => {
      onTick?.();
      this.tickGameNavigation();
      this.tickFrameAnim();
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this.animationFrame = window.requestAnimationFrame(render);
    };

    render();
  }

  dispose(): void {
    window.cancelAnimationFrame(this.animationFrame);
    this.resizeObserver.disconnect();
    this.removeGameNavigationHandlers();
    this.controls.dispose();
    this.transformControls.detach();
    this.transformControls.dispose();
    this.clearSelectedInstanceOverlays();
    this.clearStageLights();
    this.revokeTextureUrls();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  renderStage(renderables: RenderableMesh[], _summary: StageSummary | null): void {
    if (!renderables.length) {
      this.clearStage();
      this.applyViewUpAxis();
      return;
    }

    this.clearStage();

    for (const renderable of renderables) {
      const mesh = this.createSceneMesh(renderable);
      mesh.name = renderable.name || renderable.path;
      mesh.userData.materialKey = this.getRenderableMaterialKey(renderable);
      mesh.userData.ptsLen  = renderable.points.length;
      mesh.userData.ptsFingerprint = this.geometryFingerprint(renderable.points);
      mesh.userData.instanceCount = renderable.instanceMatrices?.length ?? 0;
      this.meshByPath.set(renderable.path, mesh);
      this.pathByMesh.set(mesh, renderable.path);
      this.applyRenderableTransform(mesh, renderable);
      this.stageRoot.add(mesh);
    }

    this.applyViewUpAxis();

    this.frameStage();
  }

  createReferenceHydraRenderInterface(): ReferenceHydraRenderInterface {
    this.clearStage();
    this.applyViewUpAxis();

    return {
      createRPrim: (_type: string, id: string): ReferenceHydraRPrim => {
        const existing = this.meshByPath.get(id);
        const mesh = existing ?? new Mesh(
          new BufferGeometry(),
          new MeshPhysicalMaterial({
            color: new Color(0xb8c4cf),
            metalness: 0.05,
            roughness: 0.55,
            side: DoubleSide,
          })
        );
        const geometry = mesh.geometry as BufferGeometry;
        if (!existing) {
          mesh.name = id.split("/").filter(Boolean).pop() || id;
          mesh.matrixAutoUpdate = false;
          this.stageRoot.add(mesh);
          this.meshByPath.set(id, mesh);
          this.pathByMesh.set(mesh, id);
        }

        let points = new Float32Array();
        let indices = new Int32Array();

        const updateGeometry = (): void => {
          if (!points.length || !indices.length) return;
          const positions = this.faceExpandAttr(points, indices, 3);
          const positionAttr = geometry.attributes.position;
          if (positionAttr && positionAttr.count * 3 === positions.length) {
            (positionAttr.array as Float32Array).set(positions);
            positionAttr.needsUpdate = true;
          } else {
            geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
          }
          this.setExpandedVertexNormals(geometry, points, indices);
          geometry.computeBoundingSphere();
        };

        return {
          updatePoints: (nextPoints: Float32Array): void => {
            points = new Float32Array(nextPoints);
            updateGeometry();
          },
          updateIndices: (nextIndices: Int32Array): void => {
            indices = new Int32Array(nextIndices);
            updateGeometry();
          },
          setTransform: (matrix: Float32Array): void => {
            if (matrix.length !== 16) return;
            mesh.matrix.set(...(Array.from(matrix) as Parameters<typeof mesh.matrix.set>));
            mesh.matrix.transpose();
            mesh.matrixAutoUpdate = false;
          },
        };
      },
    };
  }

  frameCurrentStage(): void {
    this.frameStage();
  }

  setNavigationMode(mode: NavigationMode): void {
    this.navigationMode = mode;
    this.controls.enabled = mode === "orbital";
    if (mode === "game") {
      this.frameAnim = null;
      this.syncOrbitTargetToGameHeading();
    } else {
      this.gamePointerActive = false;
      this.gameKeys.clear();
      this.syncOrbitTargetToGameHeading();
    }
  }

  getNavigationMode(): NavigationMode {
    return this.navigationMode;
  }

  setViewUpAxis(axis: ViewUpAxis): void {
    this.viewUpAxis = axis;
    this.applyViewUpAxis();
    this.frameStage();
  }

  getViewUpAxis(): ViewUpAxis {
    return this.viewUpAxis;
  }

  setStageOrientationCorrectionDegrees(x: number, y: number, z: number): void {
    this.stageOrientationCorrection.set(
      degToRad(x),
      degToRad(y),
      degToRad(z)
    );
    this.applyViewUpAxis();
    this.frameStage();
  }

  setOutputColorSpace(colorSpace: ColorSpace): void {
    this.renderer.outputColorSpace = colorSpace;
  }

  setToneMapping(toneMapping: ToneMapping): void {
    this.renderer.toneMapping = toneMapping;
  }

  setToneMappingExposure(exposure: number): void {
    this.renderer.toneMappingExposure = Math.min(5, Math.max(0, exposure));
  }

  setEnvironmentRotationOffsetDegrees(x: number, y: number, z: number): void {
    this.environmentRotationOffset.set(degToRad(x), degToRad(y), degToRad(z));
    this.syncEnvironmentRotations();
  }

  async applyStageLights(lights: StageLight[]): Promise<void> {
    this.clearStageLights();

    for (const light of lights) {
      const intensity = lightIntensity(light);
      const color = colorFromLight(light);

      if (light.typeName === "DomeLight") {
        if (light.texture?.data?.length) {
          const texture = await this.loadStageEnvironmentTexture(light.texture);
          this.stageEnvironmentTexture = texture;
          this.scene.environment = texture;
          this.scene.background = texture;
          this.scene.environmentIntensity = intensity;
          this.scene.backgroundIntensity = intensity;
          if (light.matrix.length === 16) {
            const { rotation, quaternion } = rotationFromStageMatrix(light.matrix);
            const appliedQuaternion = domeEnvironmentQuaternionFromStageQuaternion(quaternion);
            this.stageEnvironmentQuaternion.copy(appliedQuaternion);
            this.syncEnvironmentRotations();
            console.info("[USD WebView] DomeLight transform", {
              path: light.path,
              name: light.name,
              matrix: [...light.matrix],
              quaternion: [
                roundForLog(quaternion.x),
                roundForLog(quaternion.y),
                roundForLog(quaternion.z),
                roundForLog(quaternion.w),
              ],
              rotationRadians: {
                x: roundForLog(rotation.x),
                y: roundForLog(rotation.y),
                z: roundForLog(rotation.z),
              },
              rotationDegrees: {
                x: roundForLog(radToDeg(rotation.x)),
                y: roundForLog(radToDeg(rotation.y)),
                z: roundForLog(radToDeg(rotation.z)),
              },
              appliedQuaternion: [
                roundForLog(appliedQuaternion.x),
                roundForLog(appliedQuaternion.y),
                roundForLog(appliedQuaternion.z),
                roundForLog(appliedQuaternion.w),
              ],
              appliedRotationDegrees: quaternionToRoundedDegrees(appliedQuaternion),
            });
          } else {
            this.stageEnvironmentQuaternion.copy(
              domeEnvironmentQuaternionFromStageQuaternion(new Quaternion())
            );
            this.syncEnvironmentRotations();
          }
        }
        continue;
      }

      if (light.typeName === "DistantLight") {
        const directional = new DirectionalLight(color, intensity);
        applyMatrixToObject(directional, light.matrix);
        directional.target.position.set(0, 0, 0);
        this.stageLightsRoot.add(directional);
        this.stageLightsRoot.add(directional.target);
        continue;
      }

      const point = new PointLight(color, intensity);
      applyMatrixToObject(point, light.matrix);
      this.stageLightsRoot.add(point);
    }
  }

  setGameCameraSpeed(speed: number): void {
    const nextSpeed = Math.min(50, Math.max(0.1, speed));
    if (nextSpeed === this.gameCameraSpeed) return;
    this.gameCameraSpeed = nextSpeed;
    this.host.dispatchEvent(new CustomEvent("camera-speed-change", {
      detail: { speed: this.gameCameraSpeed },
    }));
  }

  getGameCameraSpeed(): number {
    return this.gameCameraSpeed;
  }

  setStageCamera(stageCamera: StageCamera): void {
    if (stageCamera.matrix.length !== 16) {
      return;
    }
    const matrix = new Matrix4();
    matrix.set(...(stageCamera.matrix as Parameters<typeof matrix.set>));
    matrix.transpose();
    this.camera.matrix.copy(matrix);
    this.camera.matrix.decompose(this.camera.position, this.camera.quaternion, this.camera.scale);
    if (stageCamera.fov && Number.isFinite(stageCamera.fov)) {
      this.camera.fov = Math.min(120, Math.max(1, stageCamera.fov));
    }
    this.camera.updateMatrixWorld(true);
    this.camera.updateProjectionMatrix();
    this.camera.getWorldDirection(this.gameForward);
    this.controls.target.copy(this.camera.position).add(this.gameForward);
    this.controls.update();
  }

  setTransformMode(mode: TransformMode): void {
    this.transformControls.setMode(mode);
    this.transformControls.setSpace(mode === "translate" ? "world" : "local");
  }

  showDroppedAssetTransformControls(
    rootPath: string,
    transform: DroppedAssetTransform,
    onChange: (transform: DroppedAssetTransform) => void,
    onCommit: (transform: DroppedAssetTransform) => void
  ): void {
    this.transformRootPath = rootPath;
    this.transformChangeCallback = onChange;
    this.transformCommitCallback = onCommit;
    this.setTransformProxyFromStageTransform(transform);
    this.transformControls.attach(this.transformProxy);
    this.transformControls.enabled = true;
    if (this.transformControlsHelper) {
      this.transformControlsHelper.visible = true;
    }
  }

  hideDroppedAssetTransformControls(): void {
    this.transformRootPath = null;
    this.transformChangeCallback = null;
    this.transformCommitCallback = null;
    this.transformControls.detach();
    this.transformControls.enabled = false;
    if (this.transformControlsHelper) {
      this.transformControlsHelper.visible = false;
    }
  }

  isPathUnderRoot(path: string, rootPath: string): boolean {
    return path === rootPath || path.startsWith(`${rootPath}/`);
  }

  applyDroppedAssetTransform(rootPath: string, transform: DroppedAssetTransform): void {
    const rootPrefix = `${rootPath}/`;
    const rootTransform = this.matrixFromDroppedAssetTransform(transform);
    for (const [path, mesh] of this.meshByPath.entries()) {
      if (path !== rootPath && !path.startsWith(rootPrefix)) {
        continue;
      }
      if (!mesh.userData.droppedAssetBaseMatrix) {
        mesh.userData.droppedAssetBaseMatrix = mesh.matrix.clone();
      }
      const baseMatrix = mesh.userData.droppedAssetBaseMatrix as Matrix4;
      mesh.matrix.copy(rootTransform).multiply(baseMatrix);
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrixWorld(true);
    }
  }

  transformRenderablesUnderRoot(
    rootPath: string,
    scale: number,
    height: number,
    upAxis: ViewUpAxis
  ): void {
    this.applyDroppedAssetTransform(rootPath, {
      position: upAxis === "z" ? [0, 0, height] : [0, height, 0],
      rotation: [0, 0, 0],
      scale: [scale, scale, scale],
    });
  }

  updateRenderables(renderables: RenderableMesh[], forceGeometryUpdate = false): void {
    this.updateRenderablesInScope(renderables, undefined, forceGeometryUpdate);
  }

  updateRenderablesUnderRoot(
    rootPath: string,
    renderables: RenderableMesh[],
    forceGeometryUpdate = false
  ): void {
    const rootPrefix = `${rootPath}/`;
    this.updateRenderablesInScope(
      renderables,
      (path) => path === rootPath || path.startsWith(rootPrefix),
      forceGeometryUpdate
    );
  }

  private updateRenderablesInScope(
    renderables: RenderableMesh[],
    pathInScope: (path: string) => boolean = () => true,
    forceGeometryUpdate = false
  ): void {
    const newPaths = new Set(renderables.map(r => r.path));
    for (const [path, mesh] of [...this.meshByPath.entries()]) {
      if (pathInScope(path) && !newPaths.has(path)) {
        this.stageRoot.remove(mesh);
        mesh.geometry.dispose();
        this.disposeMeshMaterials(mesh);
        this.meshByPath.delete(path);
        this.pathByMesh.delete(mesh);
        this.highlightedMeshes.delete(mesh);
      }
    }
    for (const renderable of renderables) {
      const existing = this.meshByPath.get(renderable.path);
      if (existing) {
        if (!this.sceneMeshMatchesRenderable(existing, renderable)) {
          this.stageRoot.remove(existing);
          existing.geometry.dispose();
          this.disposeMeshMaterials(existing);
          this.pathByMesh.delete(existing);
          this.highlightedMeshes.delete(existing);

          const replacement = this.createSceneMesh(renderable);
          replacement.name = renderable.name || renderable.path;
          replacement.userData.ptsLen = renderable.points.length;
          replacement.userData.ptsFingerprint = this.geometryFingerprint(renderable.points);
          replacement.userData.materialKey = this.getRenderableMaterialKey(renderable);
          replacement.userData.instanceCount = renderable.instanceMatrices?.length ?? 0;
          this.meshByPath.set(renderable.path, replacement);
          this.pathByMesh.set(replacement, renderable.path);
          this.applyRenderableTransform(replacement, renderable);
          this.stageRoot.add(replacement);
          continue;
        }
        this.applyRenderableTransform(existing, renderable);
        const len = renderable.points.length;
        const fingerprint = this.geometryFingerprint(renderable.points);
        if (
          forceGeometryUpdate ||
          existing.userData.ptsLen !== len ||
          existing.userData.ptsFingerprint !== fingerprint
        ) {
          this.updateGeometryPositions(existing.geometry, renderable);
          existing.userData.ptsLen = len;
          existing.userData.ptsFingerprint = fingerprint;
        }
        if (renderable.materialSubsets?.length || renderable.material || renderable.color) {
          this.updateMeshMaterials(existing, renderable);
        }
        if (this.highlightedMeshes.has(existing)) {
          this.applyHighlight(existing);
        }
      } else {
        const mesh = this.createSceneMesh(renderable);
        mesh.name = renderable.name || renderable.path;
        mesh.userData.ptsLen = renderable.points.length;
        mesh.userData.ptsFingerprint = this.geometryFingerprint(renderable.points);
        mesh.userData.materialKey = this.getRenderableMaterialKey(renderable);
        mesh.userData.instanceCount = renderable.instanceMatrices?.length ?? 0;
        this.meshByPath.set(renderable.path, mesh);
        this.pathByMesh.set(mesh, renderable.path);
        this.applyRenderableTransform(mesh, renderable);
        this.stageRoot.add(mesh);
      }
    }
  }

  // Materials-only pass: called once after initial load to apply PBR materials
  // and textures onto geometry that was already built by renderStage/Hydra.
  // Never removes or rebuilds geometry — Hydra owns the geometry.
  async updateRenderablesAsync(renderables: RenderableMesh[]): Promise<void> {
    const textureLoads: Promise<void>[] = [];
    for (const renderable of renderables) {
      const existing = this.meshByPath.get(renderable.path);
      if (!existing) continue;

      // Hydra skips UV extraction for skinned meshes — inject from legacy data.
      if (renderable.uvs?.length) {
        if (!existing.geometry.attributes.uv) {
          const faceUvs = this.faceExpandAttr(renderable.uvs as number[], renderable.indices as number[], 2);
          if (existing.geometry.attributes.position?.count === faceUvs.length / 2) {
            const uvAttr = new Float32BufferAttribute(faceUvs, 2);
            existing.geometry.setAttribute("uv", uvAttr);
            existing.geometry.setAttribute("uv1", uvAttr.clone());
          }
        }
      }
      this.applyGeometryGroups(existing.geometry, renderable);
      this.updateMeshMaterials(existing, renderable, textureLoads);
    }
    await Promise.all(textureLoads);
  }

  private createRenderableMaterials(renderable: RenderableMesh): Material | Material[] {
    if (renderable.materialSubsets?.length) {
      return this.getUniqueSubsetMaterials(renderable).map((material) =>
        this.createMaterialForRenderable(renderable, material)
      );
    }
    return this.createMaterialForRenderable(renderable, renderable.material);
  }

  private setTransformProxyFromStageTransform(transform: DroppedAssetTransform): void {
    this.stageRoot.updateMatrixWorld(true);
    const worldMatrix = new Matrix4()
      .multiplyMatrices(this.stageRoot.matrixWorld, this.matrixFromDroppedAssetTransform(transform));
    worldMatrix.decompose(
      this.transformProxy.position,
      this.transformProxy.quaternion,
      this.transformProxy.scale
    );
    this.transformProxy.updateMatrixWorld(true);
  }

  private getDroppedAssetTransformFromProxy(): DroppedAssetTransform {
    this.stageRoot.updateMatrixWorld(true);
    this.transformProxy.updateMatrixWorld(true);

    const stageLocalMatrix = new Matrix4()
      .copy(this.stageRoot.matrixWorld)
      .invert()
      .multiply(this.transformProxy.matrixWorld);
    const position = new Vector3();
    const rotation = new Quaternion();
    const scale = new Vector3();
    stageLocalMatrix.decompose(position, rotation, scale);
    const euler = new Euler().setFromQuaternion(rotation, "XYZ");

    return {
      position: position.toArray() as [number, number, number],
      rotation: [euler.x, euler.y, euler.z],
      scale: scale.toArray() as [number, number, number],
    };
  }

  private matrixFromDroppedAssetTransform(transform: DroppedAssetTransform): Matrix4 {
    const quaternion = new Quaternion().setFromEuler(
      new Euler(...transform.rotation, "XYZ")
    );
    return new Matrix4().compose(
      new Vector3(...transform.position),
      quaternion,
      new Vector3(...transform.scale)
    );
  }

  private createSceneMesh(renderable: RenderableMesh): Mesh {
    const geometry = this.buildGeometry(renderable);
    const material = this.createRenderableMaterials(renderable);
    if (renderable.instanceMatrices?.length) {
      const mesh = new InstancedMesh(geometry, material, renderable.instanceMatrices.length);
      mesh.userData.instanceOwnerPath = renderable.instanceOwnerPath ?? renderable.path;
      return mesh;
    }
    return new Mesh(geometry, material);
  }

  private sceneMeshMatchesRenderable(mesh: Mesh, renderable: RenderableMesh): boolean {
    const instanceCount = renderable.instanceMatrices?.length ?? 0;
    if (mesh instanceof InstancedMesh) {
      return instanceCount > 0 && mesh.count === instanceCount;
    }
    return instanceCount === 0;
  }

  private applyRenderableTransform(mesh: Mesh, renderable: RenderableMesh): void {
    if (renderable.matrix.length === 16) {
      mesh.matrix.set(...(renderable.matrix as Parameters<typeof mesh.matrix.set>));
      mesh.matrix.transpose();
      mesh.matrixAutoUpdate = false;
    } else {
      mesh.matrix.identity();
      mesh.matrixAutoUpdate = false;
    }

    if (!(mesh instanceof InstancedMesh)) {
      return;
    }

    const instanceMatrices = renderable.instanceMatrices ?? [];
    for (let index = 0; index < instanceMatrices.length; ++index) {
      const values = instanceMatrices[index];
      if (values?.length === 16) {
        const matrix = new Matrix4();
        matrix.set(...(values as Parameters<typeof matrix.set>));
        matrix.transpose();
        mesh.setMatrixAt(index, matrix);
      } else {
        mesh.setMatrixAt(index, IDENTITY_MATRIX);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();
  }

  private updateMeshMaterials(
    mesh: Mesh,
    renderable: RenderableMesh,
    textureLoads?: Promise<void>[]
  ): void {
    const nextMaterials = this.createRenderableMaterials(renderable);
    const currentIsArray = Array.isArray(mesh.material);
    const nextIsArray = Array.isArray(nextMaterials);
    const nextMaterialKey = this.getRenderableMaterialKey(renderable);
    if (currentIsArray !== nextIsArray ||
        mesh.userData.materialKey !== nextMaterialKey ||
        (nextIsArray && (mesh.material as Material[]).length !== nextMaterials.length)) {
      this.disposeMeshMaterials(mesh);
      mesh.material = nextMaterials;
      mesh.userData.materialKey = nextMaterialKey;
    }

    const materials = Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material];
    const materialSources = renderable.materialSubsets?.length
      ? this.getUniqueSubsetMaterials(renderable)
      : [renderable.material];

    for (let index = 0; index < materials.length; ++index) {
      const material = materials[index];
      if (material instanceof MeshPhysicalMaterial) {
        this.updateMaterialProperties(material, renderable, materialSources[index]);
        this.applyMaterialTextures(material, materialSources[index], textureLoads);
      }
    }
    mesh.material = Array.isArray(mesh.material) ? materials : materials[0];
  }

  private createMaterialForRenderable(
    renderable: RenderableMesh,
    rmat = renderable.material
  ): Material {
    return this.createMaterial(renderable, rmat);
  }

  private getRenderableMaterialKey(renderable: RenderableMesh): string {
    const materials = renderable.materialSubsets?.length
      ? this.getUniqueSubsetMaterials(renderable)
      : [renderable.material];
    return materials.map((material) => material?.path ?? "default").join("|");
  }

  private createMaterial(
    renderable: RenderableMesh,
    rmat = renderable.material
  ): MeshPhysicalMaterial {
    const [r = 0.72, g = 0.72, b = 0.72] = rmat?.diffuseColor ?? renderable.color ?? [];
    const material = new MeshPhysicalMaterial({
      color: new Color(r, g, b),
      metalness: rmat?.metallicTexture ? 1.0 : (rmat?.metallic ?? 0.05),
      roughness: rmat?.roughnessTexture ? 1.0 : (rmat?.roughness ?? 0.55),
      opacity: rmat?.opacity ?? 1,
      transparent: this.isTransparentMaterial(rmat),
      depthWrite: !this.isTransparentMaterial(rmat),
      clearcoat: rmat?.clearcoat ?? 0,
      clearcoatRoughness: rmat?.clearcoatRoughness ?? 0,
      ior: rmat?.ior ?? 1.5,
      side: DoubleSide,
    });
    this.updateMaterialProperties(material, renderable, rmat);
    return material;
  }

  private updateMaterialProperties(
    material: MeshPhysicalMaterial,
    renderable: RenderableMesh,
    rmat = renderable.material
  ): void {
    const [r = 0.72, g = 0.72, b = 0.72] = rmat?.diffuseColor ?? renderable.color ?? [];
    material.color.setRGB(r, g, b);
    material.metalness = rmat?.metallicTexture ? 1.0 : (rmat?.metallic ?? 0.05);
    material.roughness = rmat?.roughnessTexture ? 1.0 : (rmat?.roughness ?? 0.55);
    material.opacity = rmat?.opacity ?? 1;
    material.transparent = this.isTransparentMaterial(rmat);
    material.depthWrite = !this.isTransparentMaterial(rmat);
    material.clearcoat = rmat?.clearcoat ?? 0;
    material.clearcoatRoughness = rmat?.clearcoatRoughness ?? 0;
    material.ior = rmat?.ior ?? 1.5;
    if (rmat?.emissiveColor) {
      const [er = 0, eg = 0, eb = 0] = rmat.emissiveColor;
      material.emissive.setRGB(er, eg, eb);
    } else {
      material.emissive.setRGB(0, 0, 0);
    }
    material.needsUpdate = true;
  }

  private applyMaterialTextures(
    material: MeshPhysicalMaterial,
    rmat?: RenderableMaterial,
    textureLoads?: Promise<void>[]
  ): void {
    const loads = [
      this.applyTexture(material, "map",                    rmat?.diffuseTexture,            true),
      this.applyTexture(material, "roughnessMap",           rmat?.roughnessTexture,          false),
      this.applyTexture(material, "metalnessMap",           rmat?.metallicTexture,           false),
      this.applyTexture(material, "normalMap",              rmat?.normalTexture,             false),
      this.applyTexture(material, "aoMap",                  rmat?.occlusionTexture,          false),
      this.applyTexture(material, "emissiveMap",            rmat?.emissiveTexture,           true),
      this.applyTexture(material, "clearcoatMap",           rmat?.clearcoatTexture,          false),
      this.applyTexture(material, "clearcoatRoughnessMap",  rmat?.clearcoatRoughnessTexture, false),
      this.applyTexture(material, "alphaMap",               rmat?.opacityTexture,            false),
    ];
    if (textureLoads) {
      textureLoads.push(...loads);
    }
  }

  private isTransparentMaterial(rmat?: RenderableMaterial): boolean {
    return (rmat?.opacity ?? 1) < 1 || !!rmat?.opacityTexture;
  }

  updateTransforms(transforms: PrimTransform[]): void {
    for (const { path, matrix } of transforms) {
      const mesh = this.meshByPath.get(path);
      if (!mesh || matrix.length !== 16) continue;
      mesh.matrix.set(...(matrix as Parameters<typeof mesh.matrix.set>));
      mesh.matrix.transpose();
    }
  }

  // Update only vertex positions on an existing geometry for animation frames.
  // Preserves UVs, normals/tangents re-computed from the original indexed topology.
  // Falls back to full rebuild only when vertex count changes (topology shift).
  private updateGeometryPositions(geo: BufferGeometry, renderable: RenderableMesh): void {
    const pos = this.faceExpandAttr(renderable.points as number[], renderable.indices as number[], 3);
    const posAttr = geo.attributes.position;
    if (posAttr && posAttr.count * 3 === pos.length) {
      // Same vertex count — update in place, keep UVs untouched
      (posAttr.array as Float32Array).set(pos);
      posAttr.needsUpdate = true;
      this.setExpandedVertexNormals(geo, renderable.points, renderable.indices);
      this.setExpandedVertexTangents(geo, renderable);
    } else {
      // Topology changed — full rebuild, but salvage UVs from the old geometry
      const savedUv = geo.attributes.uv;
      const savedUv1 = geo.attributes.uv1;
      geo.dispose();
      const newGeo = this.buildGeometry(renderable);
      // Copy attributes into the existing geometry object so the Mesh reference stays valid
      for (const key of Object.keys(newGeo.attributes)) {
        geo.setAttribute(key, newGeo.attributes[key]);
      }
      geo.index = newGeo.index;
      geo.clearGroups();
      for (const group of newGeo.groups) {
        geo.addGroup(group.start, group.count, group.materialIndex ?? 0);
      }
      if (!geo.attributes.uv && savedUv) geo.setAttribute("uv", savedUv);
      if (!geo.attributes.uv1 && savedUv1) geo.setAttribute("uv1", savedUv1);
    }
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
  }

  // Face-expand: for each index, copy `stride` floats from `data`. Matches the
  // reference ThreeJsRenderDelegate.updateOrder() pattern — no setIndex() needed.
  private faceExpandAttr(
    data: ArrayLike<number>,
    indices: ArrayLike<number>,
    stride: number
  ): Float32Array {
    const out = new Float32Array(indices.length * stride);
    for (let i = 0; i < indices.length; i++) {
      const s = indices[i] * stride;
      for (let j = 0; j < stride; j++) out[i * stride + j] = data[s + j];
    }
    return out;
  }

  private buildGeometry(renderable: RenderableMesh): BufferGeometry {
    const { points, indices, uvs } = renderable;
    const geo = new BufferGeometry();
    geo.setAttribute("position", new Float32BufferAttribute(this.faceExpandAttr(points, indices, 3), 3));
    if (uvs?.length) {
      const uvAttr = new Float32BufferAttribute(this.faceExpandAttr(uvs, indices, 2), 2);
      geo.setAttribute("uv", uvAttr);
      geo.setAttribute("uv1", uvAttr.clone());
    }
    if (renderable.materialSubsets?.length) {
      this.applyGeometryGroups(geo, renderable);
    }
    this.setExpandedVertexNormals(geo, points, indices);
    this.setExpandedVertexTangents(geo, renderable);
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    return geo;
  }

  private applyGeometryGroups(geo: BufferGeometry, renderable: RenderableMesh): void {
    geo.clearGroups();
    if (!renderable.materialSubsets?.length) return;
    const slots = new Map<string, number>();
    for (let index = 0; index < renderable.materialSubsets.length; ++index) {
      const subset = renderable.materialSubsets[index];
      const key = this.getSubsetMaterialKey(subset.material, subset.path);
      if (!slots.has(key)) {
        slots.set(key, slots.size);
      }
      geo.addGroup(subset.start, subset.count, slots.get(key) ?? 0);
    }
  }

  private getUniqueSubsetMaterials(renderable: RenderableMesh): (RenderableMaterial | undefined)[] {
    const materials: (RenderableMaterial | undefined)[] = [];
    const seen = new Set<string>();
    for (const subset of renderable.materialSubsets ?? []) {
      const key = this.getSubsetMaterialKey(subset.material, subset.path);
      if (seen.has(key)) continue;
      seen.add(key);
      materials.push(subset.material);
    }
    return materials;
  }

  private getSubsetMaterialKey(material: RenderableMaterial | undefined, fallbackPath: string): string {
    return material?.path ?? fallbackPath;
  }

  private setExpandedVertexNormals(
    geo: BufferGeometry,
    points: ArrayLike<number>,
    indices: ArrayLike<number>
  ): void {
    const normals = this.buildIndexedVertexNormals(points, indices);
    geo.setAttribute("normal", new Float32BufferAttribute(this.faceExpandAttr(normals, indices, 3), 3));
    geo.attributes.normal.needsUpdate = true;
  }

  private setExpandedVertexTangents(
    geo: BufferGeometry,
    renderable: RenderableMesh
  ): void {
    const tangentAttribute = this.buildExpandedVertexTangents(renderable);
    if (tangentAttribute) {
      geo.setAttribute("tangent", tangentAttribute);
      geo.attributes.tangent.needsUpdate = true;
      return;
    }

    if (geo.getAttribute("tangent")) {
      geo.deleteAttribute("tangent");
    }
  }

  private buildExpandedVertexTangents(renderable: RenderableMesh): Float32BufferAttribute | null {
    const { points, indices, uvs } = renderable;
    if (!uvs?.length) {
      return null;
    }

    const indexedGeometry = new BufferGeometry();
    try {
      indexedGeometry.setAttribute("position", new Float32BufferAttribute(new Float32Array(points), 3));

      const uvAttribute = new Float32BufferAttribute(new Float32Array(uvs), 2);
      indexedGeometry.setAttribute("uv", uvAttribute);
      indexedGeometry.setAttribute("normal", new Float32BufferAttribute(this.buildIndexedVertexNormals(points, indices), 3));
      indexedGeometry.setIndex(Array.from(indices, (value) => Number(value)));
      indexedGeometry.computeTangents();

      const tangent = indexedGeometry.getAttribute("tangent");
      if (!tangent) {
        return null;
      }

      return new Float32BufferAttribute(this.faceExpandAttr(tangent.array as ArrayLike<number>, indices, 4), 4);
    } catch (error) {
      console.warn("[USD WebView] Failed to compute tangents for mesh geometry", {
        path: renderable.path,
        error,
      });
      return null;
    } finally {
      indexedGeometry.dispose();
    }
  }

  private buildIndexedVertexNormals(
    points: ArrayLike<number>,
    indices: ArrayLike<number>
  ): Float32Array {
    const normals = new Float32Array(points.length);
    const weldedNormals = new Map<string, Vector3>();
    const weldedVertexIndices = new Map<string, number[]>();

    for (let i = 0; i + 2 < indices.length; i += 3) {
      const ia = Number(indices[i]);
      const ib = Number(indices[i + 1]);
      const ic = Number(indices[i + 2]);

      const ax = points[ia * 3];
      const ay = points[ia * 3 + 1];
      const az = points[ia * 3 + 2];
      const bx = points[ib * 3];
      const by = points[ib * 3 + 1];
      const bz = points[ib * 3 + 2];
      const cx = points[ic * 3];
      const cy = points[ic * 3 + 1];
      const cz = points[ic * 3 + 2];

      const abx = bx - ax;
      const aby = by - ay;
      const abz = bz - az;
      const acx = cx - ax;
      const acy = cy - ay;
      const acz = cz - az;

      const nx = aby * acz - abz * acy;
      const ny = abz * acx - abx * acz;
      const nz = abx * acy - aby * acx;

      for (const vertexIndex of [ia, ib, ic]) {
        const offset = vertexIndex * 3;
        const key = this.normalWeldKey(points[offset], points[offset + 1], points[offset + 2]);
        const accumulated = weldedNormals.get(key) ?? new Vector3();
        accumulated.x += nx;
        accumulated.y += ny;
        accumulated.z += nz;
        weldedNormals.set(key, accumulated);
        const indicesForKey = weldedVertexIndices.get(key) ?? [];
        indicesForKey.push(vertexIndex);
        weldedVertexIndices.set(key, indicesForKey);
      }
    }

    for (const [key, accumulated] of weldedNormals) {
      const length = accumulated.length();
      if (length > 0) {
        accumulated.divideScalar(length);
      } else {
        accumulated.set(0, 0, 1);
      }
      for (const vertexIndex of weldedVertexIndices.get(key) ?? []) {
        const offset = vertexIndex * 3;
        normals[offset] = accumulated.x;
        normals[offset + 1] = accumulated.y;
        normals[offset + 2] = accumulated.z;
      }
    }

    return normals;
  }

  private normalWeldKey(x: number, y: number, z: number): string {
    const precision = 1e5;
    return `${Math.round(x * precision)}:${Math.round(y * precision)}:${Math.round(z * precision)}`;
  }

  private geometryFingerprint(points: ArrayLike<number>): string {
    if (!points.length) return "0";
    const samples = 8;
    const last = points.length - 1;
    let hash = `${points.length}`;
    for (let i = 0; i < samples; i++) {
      const index = Math.min(last, Math.floor((last * i) / (samples - 1)));
      hash += `:${points[index].toPrecision(7)}`;
    }
    return hash;
  }

  private clearStage(): void {
    this.textureGeneration += 1;
    this.meshByPath.clear();
    this.pathByMesh.clear();
    this.highlightedMeshes.clear();
    this.selectedInstance = null;
    this.clearSelectedInstanceOverlays();
    this.revokeTextureUrls();
    this.stageRoot.rotation.set(0, 0, 0);
    this.stageRoot.traverse((object) => {
      if (object instanceof Mesh) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material)
          ? object.material
          : [object.material];
        for (const material of materials) {
          this.disposeMaterialTextures(material);
          material.dispose();
        }
      }
    });
    this.stageRoot.clear();
  }

  private applyViewUpAxis(): void {
    const upAxisQuaternion = new Quaternion().setFromEuler(
      new Euler(this.viewUpAxis === "z" ? -Math.PI / 2 : 0, 0, 0)
    );
    const correctionQuaternion = new Quaternion().setFromEuler(this.stageOrientationCorrection);
    this.stageRoot.setRotationFromQuaternion(upAxisQuaternion.multiply(correctionQuaternion));
    this.stageRoot.updateMatrixWorld(true);
  }

  private applyTexture(
    material: MeshPhysicalMaterial,
    slot: keyof MeshPhysicalMaterial,
    asset: RenderableTexture | undefined,
    sRGB: boolean
  ): Promise<void> {
    const materialRecord = material as unknown as Record<string, unknown>;
    const userData = material.userData as Record<string, unknown>;
    const textureKey = `texture:${String(slot)}`;

    if (!asset?.data?.length) {
      if (userData[textureKey] !== undefined) {
        userData[textureKey] = undefined;
      }
      const previous = materialRecord[slot as string];
      if (previous instanceof Texture && previous.userData.webviewManaged) {
        previous.dispose();
        this.managedTextures.delete(previous);
      }
      if (previous) {
        materialRecord[slot as string] = null;
        material.needsUpdate = true;
      }
      return Promise.resolve();
    }

    const previous = materialRecord[slot as string];
    const hasExpectedTexture =
      previous instanceof Texture &&
      previous.name === asset.path;

    if (userData[textureKey] === asset.path && hasExpectedTexture) {
      return Promise.resolve();
    }

    userData[textureKey] = asset.path;
    const generation = this.textureGeneration;

    return this.loadTextureAsset(asset).then((baseTexture) => {
      if (generation !== this.textureGeneration) {
        return;
      }
      if (!baseTexture) {
        userData[textureKey] = undefined;
        return;
      }

      const texture = baseTexture.clone();
      texture.name = asset.path;
      texture.colorSpace = sRGB ? SRGBColorSpace : LinearSRGBColorSpace;
      texture.needsUpdate = true;
      texture.userData.webviewManaged = true;
      this.managedTextures.add(texture);

      // When emissiveMap is applied, emissive must be non-black.
      if (slot === "emissiveMap" && material.emissive.getHex() === 0x000000) {
        material.emissive.set(0xffffff);
      }
      const nextPrevious = materialRecord[slot as string];
      if (nextPrevious instanceof Texture && nextPrevious.userData.webviewManaged) {
        nextPrevious.dispose();
        this.managedTextures.delete(nextPrevious);
      }
      materialRecord[slot as string] = texture;
      material.needsUpdate = true;
    });
  }

  private loadTextureAsset(asset: RenderableTexture): Promise<Texture | null> {
    const cached = this.textureCache.get(asset.path);
    if (cached) {
      return cached;
    }
    const generation = this.textureGeneration;

    const bytes = new ArrayBuffer(asset.data.byteLength);
    new Uint8Array(bytes).set(asset.data);
    const blob = new Blob([bytes], { type: asset.mimeType });
    const url = URL.createObjectURL(blob);
    this.textureUrls.push(url);

    const pending = new Promise<Texture | null>((resolve) => {
      const loader = this.isExrTexture(asset) ? this.exrLoader : this.textureLoader;
      loader.load(
        url,
        (texture: Texture) => {
          if (generation !== this.textureGeneration) {
            texture.dispose();
            resolve(null);
            return;
          }
          texture.name = asset.path;
          resolve(texture);
        },
        undefined,
        (error) => {
          console.warn(`Failed to load texture for ${asset.path}`, error);
          this.textureCache.delete(asset.path);
          resolve(null);
        }
      );
    });
    this.textureCache.set(asset.path, pending);
    return pending;
  }

  private isExrTexture(asset: RenderableTexture): boolean {
    return asset.path.toLowerCase().endsWith(".exr") || asset.mimeType === "image/x-exr";
  }

  private loadStageEnvironmentTexture(asset: RenderableTexture): Promise<Texture> {
    const bytes = new ArrayBuffer(asset.data.byteLength);
    new Uint8Array(bytes).set(asset.data);
    const blob = new Blob([bytes], { type: asset.mimeType });
    const url = URL.createObjectURL(blob);
    this.textureUrls.push(url);

    const lowerPath = asset.path.toLowerCase();
    const loader =
      lowerPath.endsWith(".exr") || asset.mimeType === "image/x-exr"
        ? this.exrLoader
        : lowerPath.endsWith(".hdr") || asset.mimeType === "image/vnd.radiance"
          ? this.hdrLoader
          : this.textureLoader;

    return loader.loadAsync(url).then((texture) => {
      texture.name = asset.path;
      texture.mapping = EquirectangularReflectionMapping;
      texture.colorSpace = LinearSRGBColorSpace;
      texture.needsUpdate = true;
      return texture;
    });
  }

  private clearStageLights(): void {
    this.stageLightsRoot.traverse((object) => {
      if ("dispose" in object && typeof object.dispose === "function") {
        object.dispose();
      }
    });
    this.stageLightsRoot.clear();

    if (this.stageEnvironmentTexture) {
      if (this.scene.environment === this.stageEnvironmentTexture) {
        this.scene.environment = null;
      }
      if (this.scene.background === this.stageEnvironmentTexture) {
        this.scene.background = this.defaultBackground;
      }
      this.stageEnvironmentTexture.dispose();
      this.stageEnvironmentTexture = null;
    }
    this.scene.environment = null;
    this.scene.environmentIntensity = 1;
    this.scene.backgroundIntensity = 1;
    this.stageEnvironmentQuaternion.identity();
    this.syncEnvironmentRotations();
  }

  private syncEnvironmentRotations(): void {
    const offsetQuaternion = new Quaternion().setFromEuler(this.environmentRotationOffset);
    const combinedRotation = new Euler().setFromQuaternion(
      this.stageEnvironmentQuaternion.clone().multiply(offsetQuaternion)
    );
    this.scene.environmentRotation.copy(combinedRotation);
    this.scene.backgroundRotation.copy(combinedRotation);
  }

  private disposeMaterialTextures(material: Material): void {
    const materialRecord = material as unknown as Record<string, unknown>;
    for (const slot of [
      "map",
      "roughnessMap",
      "metalnessMap",
      "normalMap",
      "aoMap",
      "emissiveMap",
      "clearcoatMap",
      "clearcoatRoughnessMap",
      "alphaMap",
    ]) {
      const texture = materialRecord[slot];
      if (texture instanceof Texture && texture.userData.webviewManaged) {
        texture.dispose();
        this.managedTextures.delete(texture);
        materialRecord[slot] = null;
      }
    }
  }

  private disposeMeshMaterials(mesh: Mesh): void {
    const materials = Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material];
    for (const material of materials) {
      this.disposeMaterialTextures(material);
      material.dispose();
    }
  }

  private revokeTextureUrls(): void {
    for (const texture of this.managedTextures) {
      texture.dispose();
    }
    this.managedTextures.clear();
    this.textureCache.clear();
    for (const url of this.textureUrls) {
      URL.revokeObjectURL(url);
    }
    this.textureUrls.length = 0;
  }

  pickPrim(clientX: number, clientY: number): string | null {
    this.selectedInstance = null;
    const rect = this.host.getBoundingClientRect();
    const ndc = new Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.stageRoot.children, true);
    for (const hit of hits) {
      if (hit.object instanceof Mesh) {
        const meshPath = this.pathByMesh.get(hit.object);
        if (!meshPath) continue;
        const ownerPath = hit.object.userData.instanceOwnerPath as string | undefined;
        const path = ownerPath ?? meshPath;
        this.selectedInstance = {
          path,
          instanceId: hit.object instanceof InstancedMesh && typeof hit.instanceId === "number"
            ? hit.instanceId
            : null,
        };
        if (path) return path;
      }
    }
    return null;
  }

  setSelectedPrim(primPath: string | null): void {
    if (!primPath || this.selectedInstance?.path !== primPath) {
      this.selectedInstance = null;
    }
    this.clearSelectedInstanceOverlays();
    for (const mesh of this.highlightedMeshes) {
      this.clearHighlight(mesh);
    }
    this.highlightedMeshes.clear();
    if (!primPath) return;
    const prefix = primPath + "/";
    for (const [path, mesh] of this.meshByPath) {
      if (path === primPath || path.startsWith(prefix)) {
        if (mesh instanceof InstancedMesh && mesh.userData.instanceOwnerPath === primPath) {
          this.addSelectedInstanceOverlay(mesh, primPath);
        } else {
          this.applyHighlight(mesh);
          this.highlightedMeshes.add(mesh);
        }
      }
    }
  }

  private addSelectedInstanceOverlay(mesh: InstancedMesh, primPath: string): void {
    const selected = this.selectedInstance;
    if (!selected || selected.path !== primPath || selected.instanceId === null) {
      return;
    }

    const overlay = new Mesh(
      mesh.geometry,
      new MeshBasicMaterial({
        color: 0xffb347,
        wireframe: true,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
      }),
    );
    const instanceMatrix = new Matrix4();
    mesh.getMatrixAt(selected.instanceId, instanceMatrix);
    overlay.matrix.copy(mesh.matrix).multiply(instanceMatrix);
    overlay.matrixAutoUpdate = false;
    this.scene.add(overlay);
    this.selectedInstanceOverlays.push(overlay);
  }

  private clearSelectedInstanceOverlays(): void {
    for (const overlay of this.selectedInstanceOverlays) {
      this.scene.remove(overlay);
      const materials = Array.isArray(overlay.material)
        ? overlay.material
        : [overlay.material];
      for (const material of materials) {
        material.dispose();
      }
    }
    this.selectedInstanceOverlays = [];
  }

  private applyHighlight(mesh: Mesh): void {
    const materials = this.getEmissiveMaterials(mesh);
    if (!materials.length) return;
    if (!mesh.userData.selEmissive) {
      mesh.userData.selEmissive = materials.map((mat) => mat.emissive.clone());
    }
    for (const mat of materials) {
      mat.emissive.set(0x3d1a00); // warm amber, visible on most materials
      mat.needsUpdate = true;
    }
  }

  private clearHighlight(mesh: Mesh): void {
    const materials = this.getEmissiveMaterials(mesh);
    const saved = mesh.userData.selEmissive as Color[] | undefined;
    if (saved) {
      for (let index = 0; index < materials.length; ++index) {
        if (saved[index]) {
          materials[index].emissive.copy(saved[index]);
          materials[index].needsUpdate = true;
        }
      }
      mesh.userData.selEmissive = null;
    }
  }

  private getEmissiveMaterials(mesh: Mesh): Array<Material & { emissive: Color; needsUpdate: boolean }> {
    const materials = Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material];
    return materials.filter((mat): mat is Material & { emissive: Color; needsUpdate: boolean } => {
      return "emissive" in mat && mat.emissive instanceof Color;
    });
  }

  framePrim(primPath: string): void {
    const instanceBox = this.getSelectedInstanceBox(primPath);
    if (instanceBox) {
      this.animateToBox(instanceBox, true);
      return;
    }
    const box = new Box3();
    const prefix = primPath + "/";
    for (const [path, mesh] of this.meshByPath) {
      if (path === primPath || path.startsWith(prefix)) {
        box.expandByObject(mesh);
      }
    }
    if (box.isEmpty()) return;
    this.animateToBox(box, true);
  }

  private getSelectedInstanceBox(primPath: string): Box3 | null {
    const selected = this.selectedInstance;
    if (!selected || selected.path !== primPath || selected.instanceId === null) {
      return null;
    }

    const box = new Box3();
    for (const mesh of this.meshByPath.values()) {
      if (!(mesh instanceof InstancedMesh) || mesh.userData.instanceOwnerPath !== primPath) {
        continue;
      }
      if (!mesh.geometry.boundingBox) {
        mesh.geometry.computeBoundingBox();
      }
      const bounds = mesh.geometry.boundingBox;
      if (!bounds) {
        return null;
      }
      const instanceMatrix = new Matrix4();
      mesh.getMatrixAt(selected.instanceId, instanceMatrix);
      const worldMatrix = new Matrix4().multiplyMatrices(mesh.matrixWorld, instanceMatrix);
      box.union(bounds.clone().applyMatrix4(worldMatrix));
    }

    return box.isEmpty() ? null : box;
  }

  private tickFrameAnim(): void {
    const a = this.frameAnim;
    if (!a) return;
    // ~18 frames at 60fps ≈ 300ms ease-out
    a.t = Math.min(1, a.t + 0.055);
    const ease = 1 - Math.pow(1 - a.t, 3);
    this.camera.position.lerpVectors(a.startPos, a.endPos, ease);
    this.controls.target.lerpVectors(a.startTarget, a.endTarget, ease);
    if (a.t >= 1) this.frameAnim = null;
  }

  private tickGameNavigation(): void {
    const now = performance.now();
    const deltaSeconds = Math.min((now - this.lastFrameTime) / 1000, 0.05);
    this.lastFrameTime = now;

    if (this.navigationMode !== "game" || !this.gamePointerActive) {
      return;
    }

    this.camera.getWorldDirection(this.gameForward);
    this.gameRight.crossVectors(this.gameForward, this.gameUp).normalize();
    this.gameMove.set(0, 0, 0);

    if (this.gameKeys.has("w")) this.gameMove.add(this.gameForward);
    if (this.gameKeys.has("s")) this.gameMove.sub(this.gameForward);
    if (this.gameKeys.has("d")) this.gameMove.add(this.gameRight);
    if (this.gameKeys.has("a")) this.gameMove.sub(this.gameRight);
    if (this.gameKeys.has("e")) this.gameMove.add(this.gameUp);
    if (this.gameKeys.has("q")) this.gameMove.sub(this.gameUp);

    if (this.gameMove.lengthSq() > 0) {
      this.gameMove.normalize().multiplyScalar(this.gameCameraSpeed * deltaSeconds);
      this.camera.position.add(this.gameMove);
      this.syncOrbitTargetToGameHeading();
    }
  }

  private installGameNavigationHandlers(): void {
    this.renderer.domElement.addEventListener("contextmenu", this.onGameContextMenu);
    this.renderer.domElement.addEventListener("mousedown", this.onGameMouseDown);
    window.addEventListener("mouseup", this.onGameMouseUp);
    window.addEventListener("mousemove", this.onGameMouseMove);
    window.addEventListener("keydown", this.onGameKeyDown);
    window.addEventListener("keyup", this.onGameKeyUp);
    this.renderer.domElement.addEventListener("wheel", this.onGameWheel, { passive: false });
  }

  private removeGameNavigationHandlers(): void {
    this.renderer.domElement.removeEventListener("contextmenu", this.onGameContextMenu);
    this.renderer.domElement.removeEventListener("mousedown", this.onGameMouseDown);
    window.removeEventListener("mouseup", this.onGameMouseUp);
    window.removeEventListener("mousemove", this.onGameMouseMove);
    window.removeEventListener("keydown", this.onGameKeyDown);
    window.removeEventListener("keyup", this.onGameKeyUp);
    this.renderer.domElement.removeEventListener("wheel", this.onGameWheel);
  }

  private readonly onGameContextMenu = (event: MouseEvent): void => {
    if (this.navigationMode === "game") {
      event.preventDefault();
    }
  };

  private readonly onGameMouseDown = (event: MouseEvent): void => {
    if (this.navigationMode !== "game" || event.button !== 2) return;
    event.preventDefault();
    this.gamePointerActive = true;
    this.controls.enabled = false;
  };

  private readonly onGameMouseUp = (event: MouseEvent): void => {
    if (event.button !== 2) return;
    this.gamePointerActive = false;
    this.gameKeys.clear();
    if (this.navigationMode === "orbital") {
      this.controls.enabled = true;
    }
  };

  private readonly onGameMouseMove = (event: MouseEvent): void => {
    if (this.navigationMode !== "game" || !this.gamePointerActive) return;
    event.preventDefault();

    this.camera.rotation.order = "YXZ";
    this.camera.rotation.y -= event.movementX * 0.002;
    this.camera.rotation.x = Math.max(
      -Math.PI / 2 + 0.01,
      Math.min(Math.PI / 2 - 0.01, this.camera.rotation.x - event.movementY * 0.002)
    );
    this.syncOrbitTargetToGameHeading();
  };

  private readonly onGameKeyDown = (event: KeyboardEvent): void => {
    if (this.navigationMode !== "game" || !this.gamePointerActive) return;
    const key = event.key.toLowerCase();
    if (!"wasdqe".includes(key)) return;
    event.preventDefault();
    this.gameKeys.add(key);
  };

  private readonly onGameKeyUp = (event: KeyboardEvent): void => {
    this.gameKeys.delete(event.key.toLowerCase());
  };

  private readonly onGameWheel = (event: WheelEvent): void => {
    if (this.navigationMode !== "game" || !this.gamePointerActive) return;
    event.preventDefault();
    const multiplier = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    this.setGameCameraSpeed(this.gameCameraSpeed * multiplier);
  };

  private syncOrbitTargetToGameHeading(): void {
    this.camera.getWorldDirection(this.gameForward);
    this.controls.target.copy(this.camera.position).add(this.gameForward);
  }

  private animateToBox(box: Box3, keepDirection: boolean): void {
    const center = new Vector3();
    const size = new Vector3();
    box.getCenter(center);
    box.getSize(size);
    const maxSize = Math.max(size.x, size.y, size.z, 0.001);
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const distance = (maxSize * 0.5) / Math.tan(fovRad * 0.5) * 1.6;

    const dir = keepDirection
      ? this.camera.position.clone().sub(this.controls.target).normalize()
      : new Vector3(1, 0.65, 1).normalize();

    const endPos = center.clone().addScaledVector(dir, distance);
    this.camera.near = Math.max(distance / 100, 0.001);
    this.camera.far = distance * 100;
    this.camera.updateProjectionMatrix();

    this.frameAnim = {
      startPos: this.camera.position.clone(),
      startTarget: this.controls.target.clone(),
      endPos,
      endTarget: center,
      t: 0,
    };
  }

  private frameStage(): void {
    const box = new Box3().setFromObject(this.stageRoot);
    if (box.isEmpty()) return;
    this.animateToBox(box, false);
  }

  private resize(): void {
    const width = Math.max(this.host.clientWidth, 1);
    const height = Math.max(this.host.clientHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }
}

function lightIntensity(light: StageLight): number {
  return (light.intensity ?? 1) * Math.pow(2, light.exposure ?? 0);
}

function colorFromLight(light: StageLight): Color {
  const [r = 1, g = 1, b = 1] = light.color ?? [];
  return new Color(r, g, b);
}

function applyMatrixToObject(object: Object3D, matrixValues: number[]): void {
  if (matrixValues.length !== 16) {
    return;
  }
  const matrix = new Matrix4();
  matrix.set(...(matrixValues as Parameters<typeof matrix.set>));
  matrix.transpose();
  object.matrixAutoUpdate = false;
  object.matrix.copy(matrix);
  object.matrix.decompose(object.position, object.quaternion, object.scale);
}

function rotationFromStageMatrix(matrixValues: number[]): { rotation: Euler; quaternion: Quaternion } {
  const matrix = new Matrix4();
  matrix.set(...(matrixValues as Parameters<typeof matrix.set>));
  matrix.transpose();
  const quaternion = new Quaternion().setFromRotationMatrix(matrix);
  return {
    rotation: new Euler().setFromQuaternion(quaternion),
    quaternion,
  };
}

function domeEnvironmentQuaternionFromStageQuaternion(stageQuaternion: Quaternion): Quaternion {
  // Raw USD dome-light orientation and Three's equirect environment orientation
  // do not share the same zero-angle frame. Keep this as a single explicit basis
  // rotation so we can adjust the sign in one place if needed.
  const basisQuaternion = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2);
  return basisQuaternion.multiply(stageQuaternion.clone());
}

function degToRad(value: number): number {
  return value * Math.PI / 180;
}

function radToDeg(value: number): number {
  return value * 180 / Math.PI;
}

function roundForLog(value: number): number {
  return Number(value.toFixed(6));
}

function quaternionToRoundedDegrees(quaternion: Quaternion): { x: number; y: number; z: number } {
  const rotation = new Euler().setFromQuaternion(quaternion);
  return {
    x: roundForLog(radToDeg(rotation.x)),
    y: roundForLog(radToDeg(rotation.y)),
    z: roundForLog(radToDeg(rotation.z)),
  };
}
