import type {
  DroppedAssetTransform,
  UsdWebViewBindings,
  HydraSyncDriver,
  ReferenceHydraDriver,
  PrimAttribute,
  PrimTransform,
  RenderableMesh,
  RuntimeStatus,
  SceneGraphPrim,
  StageCamera,
  StageLight,
  StageLoadRequest,
  StageLoadResult,
  StageSummary,
} from "./types";

const WASM_BUILD_NAME = "domelight-family-2026-06-15";
const RUNTIME_ENTRYPOINT = `/usd-webview-bindings/usdWebViewBindings.js?v=${WASM_BUILD_NAME}`;
const RUNTIME_ASSET_ROOT = "/usd-webview-bindings/";

export class UsdWebViewRuntime {
  private bindings: UsdWebViewBindings | null = null;
  private hydraSyncDriver: HydraSyncDriver | null = null;
  private referenceHydraDriver: ReferenceHydraDriver | null = null;
  private useHydraSyncDriver = true;
  currentStagePath: string | null = null;

  status: RuntimeStatus = {
    state: "idle",
    source: RUNTIME_ENTRYPOINT,
    detail: "Not loaded",
  };

  async load(): Promise<RuntimeStatus> {
    this.status = {
      state: "loading",
      source: RUNTIME_ENTRYPOINT,
      detail: "Looking for USD Web View bindings",
    };

    try {
      await loadRuntimeEntrypoint(RUNTIME_ENTRYPOINT);

      if (!window.UsdWebViewBindings?.createRuntime) {
        this.status = {
          state: "unavailable",
          source: RUNTIME_ENTRYPOINT,
          detail:
            "Bindings entrypoint loaded, but window.UsdWebViewBindings.createRuntime was not registered",
        };
        return this.status;
      }

      this.bindings = await window.UsdWebViewBindings.createRuntime({
        locateFile: (path) => `${RUNTIME_ASSET_ROOT}${path}`,
      });
      await this.bindings.ready;

      this.status = {
        state: "ready",
        source: RUNTIME_ENTRYPOINT,
        detail: `USD Web View bindings ready (${WASM_BUILD_NAME})`,
      };
      console.info(`[USD WebView] runtime ready on WASM build ${WASM_BUILD_NAME}`);
      return this.status;
    } catch (error) {
      this.status = {
        state: "unavailable",
        source: RUNTIME_ENTRYPOINT,
        detail: describeError(error),
      };
      return this.status;
    }
  }

  async loadStage(request: StageLoadRequest): Promise<StageLoadResult> {
    const rootFile = request.rootFile ?? request.files[0];

    if (!rootFile) {
      return { summary: null };
    }

    if (!this.bindings?.createDataFile || !this.bindings.openStage) {
      return {
        summary: {
          rootFile: rootFile.webkitRelativePath || rootFile.name,
        },
      };
    }

    this.referenceHydraDriver?.delete?.();
    this.referenceHydraDriver = null;
    this.hydraSyncDriver?.delete?.();
    this.hydraSyncDriver = null;

    for (const file of request.files) {
      const path = file.webkitRelativePath || file.name;
      const data = new Uint8Array(await file.arrayBuffer());
      this.bindings.createDataFile(path, data);
    }

    const rootPath = rootFile.webkitRelativePath || rootFile.name;
    const summary = await this.bindings.openStage(rootPath, request.loadAllPayloads ?? true);
    const normalizedSummary = normalizeStageSummary(rootPath, summary);

    if (normalizedSummary.error) {
      return { summary: normalizedSummary, renderables: [] };
    }

    this.currentStagePath = rootPath;
    const startTime = normalizedSummary.startTimeCode ?? 0;
    const endTime = normalizedSummary.endTimeCode ?? startTime;
    const hasAnimationRange = Number.isFinite(startTime) && endTime > startTime;

    if (
      hasAnimationRange &&
      request.referenceHydraRenderInterface &&
      this.bindings.createReferenceHydraDriver
    ) {
      this.referenceHydraDriver = this.bindings.createReferenceHydraDriver(
        rootPath,
        request.referenceHydraRenderInterface
      );
      if (this.referenceHydraDriver) {
        this.referenceHydraDriver.SetTime(startTime);
        this.referenceHydraDriver.Draw();
        return {
          summary: normalizedSummary,
          renderables: [],
          usedReferenceHydraDriver: true,
        };
      }
      console.warn("[USD WebView] reference hydra load path unavailable; falling back");
    }

    this.hydraSyncDriver = this.bindings.createHydraSyncDriver?.(rootPath) ?? null;
    const hydraRenderables = this.extractHydraRenderablesAtTime(startTime);

    // Use Hydra for initial geometry — same path as animation frames, avoids
    // the legacy extractor which produces wrong topology for complex assets.
    // Fall back to legacy only if Hydra gives nothing (e.g. no Hydra support).
    let renderables = hydraRenderables;
    if (renderables.length === 0) {
      renderables = this.bindings.extractRenderables?.(rootPath) ?? [];
    }

    return { summary: normalizedSummary, renderables };
  }

  extractTransformsAtTime(timeCode: number): PrimTransform[] {
    if (!this.bindings?.extractTransformsAtTime || !this.currentStagePath) {
      return [];
    }
    return this.bindings.extractTransformsAtTime(this.currentStagePath, timeCode);
  }

  extractRenderablesAtTime(timeCode: number): RenderableMesh[] {
    if (!this.bindings?.extractRenderablesAtTime || !this.currentStagePath) {
      return [];
    }
    return this.bindings.extractRenderablesAtTime(this.currentStagePath, timeCode);
  }

  extractHydraRenderablesAtTime(timeCode: number): RenderableMesh[] {
    if (this.referenceHydraDriver) {
      this.referenceHydraDriver.SetTime(timeCode);
      this.referenceHydraDriver.Draw();
      return [];
    }
    if (this.useHydraSyncDriver && this.hydraSyncDriver) {
      this.hydraSyncDriver.SetTime(timeCode);
      return this.hydraSyncDriver.Draw();
    }
    if (!this.bindings?.extractHydraRenderablesAtTime || !this.currentStagePath) {
      return [];
    }
    return this.bindings.extractHydraRenderablesAtTime(this.currentStagePath, timeCode);
  }

  extractHydraRenderableSnapshotAtTime(timeCode: number): RenderableMesh[] | null {
    if (!this.bindings?.extractHydraRenderableSnapshotAtTime || !this.currentStagePath) {
      return null;
    }
    const renderables = this.bindings.extractHydraRenderableSnapshotAtTime(this.currentStagePath, timeCode);
    return renderables;
  }

  extractHydraRenderableSubtreeAtTime(primPath: string, timeCode: number): RenderableMesh[] | null {
    if (!this.bindings?.extractHydraRenderableSubtreeAtTime || !this.currentStagePath) {
      return null;
    }
    const renderables = this.bindings.extractHydraRenderableSubtreeAtTime(this.currentStagePath, primPath, timeCode);
    return renderables;
  }

  getStageTiming(): { start: number; end: number; fps: number } | null {
    if (this.referenceHydraDriver) {
      const start = this.referenceHydraDriver.GetStartTimeCode?.() ?? 0;
      const end = this.referenceHydraDriver.GetEndTimeCode?.() ?? 0;
      const fps = this.referenceHydraDriver.GetTimeCodesPerSecond?.() ?? 24;
      return { start, end, fps };
    }
    if (!this.hydraSyncDriver) return null;
    const start = this.hydraSyncDriver.GetStartTimeCode?.() ?? 0;
    const end = this.hydraSyncDriver.GetEndTimeCode?.() ?? 0;
    const fps = this.hydraSyncDriver.GetTimeCodesPerSecond?.() ?? 24;
    return { start, end, fps };
  }

  setHydraSyncDriverEnabled(enabled: boolean): void {
    this.useHydraSyncDriver = enabled;
  }

  resetHydraDrivers(): void {
    this.referenceHydraDriver?.delete?.();
    this.referenceHydraDriver = null;
    this.hydraSyncDriver?.delete?.();
    this.hydraSyncDriver = null;
    if (this.currentStagePath) {
      this.hydraSyncDriver = this.bindings?.createHydraSyncDriver?.(this.currentStagePath) ?? null;
    }
  }

  getSceneGraph(): SceneGraphPrim[] {
    if (!this.bindings?.getSceneGraph || !this.currentStagePath) return [];
    return this.bindings.getSceneGraph(this.currentStagePath);
  }

  getPrimAttributes(primPath: string): PrimAttribute[] {
    if (!this.bindings?.getPrimAttributes || !this.currentStagePath) return [];
    return this.bindings.getPrimAttributes(this.currentStagePath, primPath);
  }

  extractStageLights(): StageLight[] {
    if (!this.bindings?.extractStageLights || !this.currentStagePath) return [];
    return this.bindings.extractStageLights(this.currentStagePath);
  }

  extractStageCameras(): StageCamera[] {
    if (!this.bindings?.extractStageCameras || !this.currentStagePath) return [];
    return this.bindings.extractStageCameras(this.currentStagePath);
  }

  extractRenderables(): RenderableMesh[] {
    if (!this.bindings?.extractRenderables || !this.currentStagePath) return [];
    return this.bindings.extractRenderables(this.currentStagePath);
  }

  extractRenderablesWithMaterials(): RenderableMesh[] {
    if (!this.bindings?.extractRenderablesWithMaterials || !this.currentStagePath) return [];
    return this.bindings.extractRenderablesWithMaterials(this.currentStagePath);
  }

  extractRenderablesWithMaterialsUnderRoot(primPath: string): RenderableMesh[] {
    if (!this.bindings?.extractRenderablesWithMaterialsUnderRoot || !this.currentStagePath) {
      return this.extractRenderablesWithMaterials();
    }
    return this.bindings.extractRenderablesWithMaterialsUnderRoot(this.currentStagePath, primPath);
  }

  setVariantSelection(primPath: string, variantSetName: string, selection: string): boolean {
    if (!this.bindings?.setVariantSelection || !this.currentStagePath) return false;
    return this.bindings.setVariantSelection(this.currentStagePath, primPath, variantSetName, selection);
  }

  setPayloadLoaded(primPath: string, loaded: boolean): boolean {
    if (!this.bindings?.setPayloadLoaded || !this.currentStagePath) return false;
    return this.bindings.setPayloadLoaded(this.currentStagePath, primPath, loaded);
  }

  setAllPayloadsLoaded(loaded: boolean): void {
    if (!this.bindings?.setAllPayloadsLoaded || !this.currentStagePath) return;
    this.bindings.setAllPayloadsLoaded(this.currentStagePath, loaded);
  }

  setPrimScale(primPath: string, scale: number): boolean {
    if (!this.bindings?.setPrimScale || !this.currentStagePath) return false;
    return this.bindings.setPrimScale(this.currentStagePath, primPath, scale);
  }

  setPrimTransform(
    primPath: string,
    scale: number,
    height: number,
    upAxis: "y" | "z"
  ): boolean {
    if (!this.bindings?.setPrimTransform || !this.currentStagePath) return false;
    return this.bindings.setPrimTransform(this.currentStagePath, primPath, scale, height, upAxis);
  }

  setPrimTRS(primPath: string, transform: DroppedAssetTransform): boolean {
    if (!this.bindings?.setPrimTRS || !this.currentStagePath) return false;
    return this.bindings.setPrimTRS(
      this.currentStagePath,
      primPath,
      transform.position[0],
      transform.position[1],
      transform.position[2],
      radiansToDegrees(transform.rotation[0]),
      radiansToDegrees(transform.rotation[1]),
      radiansToDegrees(transform.rotation[2]),
      transform.scale[0],
      transform.scale[1],
      transform.scale[2]
    );
  }

  setPrimUpAxis(primPath: string, axis: "y" | "z"): boolean {
    if (!this.bindings?.setPrimUpAxis || !this.currentStagePath) return false;
    return this.bindings.setPrimUpAxis(this.currentStagePath, primPath, axis);
  }

}

function radiansToDegrees(value: number): number {
  return value * 180 / Math.PI;
}

function loadRuntimeEntrypoint(source: string): Promise<void> {
  const existingScript = document.querySelector<HTMLScriptElement>(
    `script[data-usd-webview-runtime="${source}"]`
  );

  if (existingScript?.dataset.loaded === "true") {
    return Promise.resolve();
  }

  if (existingScript) {
    return new Promise((resolve, reject) => {
      existingScript.addEventListener("load", () => resolve(), { once: true });
      existingScript.addEventListener(
        "error",
        () => reject(new Error(`Failed to load ${source}`)),
        {
          once: true,
        }
      );
    });
  }

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.type = "module";
    script.src = source;
    script.dataset.usdWebviewRuntime = source;

    script.addEventListener(
      "load",
      () => {
        script.dataset.loaded = "true";
        resolve();
      },
      { once: true }
    );
    script.addEventListener(
      "error",
      () => reject(new Error(`Failed to load ${source}`)),
      {
        once: true,
      }
    );

    document.head.append(script);
  });
}

function normalizeStageSummary(
  rootFile: string,
  summary: StageSummary | null
): StageSummary {
  return {
    rootFile,
    ...summary,
  };
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
