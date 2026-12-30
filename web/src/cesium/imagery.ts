import {
  Credit,
  UrlTemplateImageryProvider,
  WebMercatorTilingScheme,
  type ImageryLayer,
  type Viewer,
} from 'cesium';
import type { ImagerySourceKey } from '../config/imagery';

const ESRI_URL =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

const ESRI_CREDIT = 'Imagery © Esri, Maxar, Earthstar Geographics';
const TIANDITU_CREDIT = '影像 © 天地图 · 国家地理信息公共服务平台';

const TIANDITU_SUBDOMAINS = ['0', '1', '2', '3', '4', '5', '6', '7'];

/**
 * 天地图 WMTS（img 影像 / cia 注记）。
 * 采用 Web 墨卡托（EPSG:3857），`{z}/{y}/{x}` 与 TILEMATRIX/TILEROW/TILECOL 一一对应；
 * CGCS2000 与 WGS84 差异在厘米级，直接按 WGS84 经纬度定位即可，无需纠偏。
 */
function tiandituUrl(layer: 'img' | 'cia', key: string): string {
  return (
    `https://t{s}.tianditu.gov.cn/${layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0` +
    `&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles` +
    `&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${encodeURIComponent(key)}`
  );
}

interface Tone {
  brightness: number;
  contrast: number;
  saturation: number;
  gamma: number;
}

const DAY_TONE: Tone = { brightness: 0.62, contrast: 1.12, saturation: 0.28, gamma: 1.22 };
const NIGHT_TONE: Tone = { brightness: 0.38, contrast: 1.12, saturation: 0.18, gamma: 1.22 };
// 注记层只压暗一点，保证文字可读
const DAY_LABEL_TONE: Tone = { brightness: 1.0, contrast: 1.0, saturation: 0.5, gamma: 1.0 };
const NIGHT_LABEL_TONE: Tone = { brightness: 0.78, contrast: 1.0, saturation: 0.4, gamma: 1.0 };

export interface ImageryState {
  source: ImagerySourceKey;
  labels: boolean;
  hasTianditu: boolean;
  /** 是否由天地图瓦片失败触发的自动回退（区别于用户手动切换到 Esri） */
  fallback: boolean;
}

export interface ImageryControllerOptions {
  tiandituKey: string | null;
  onStateChange?: (state: ImageryState) => void;
  onFallback?: (message: string) => void;
}

export interface ImageryController {
  getState(): ImageryState;
  setSource(key: ImagerySourceKey): void;
  setLabels(on: boolean): void;
  setTone(night: boolean): void;
}

/**
 * 连续多少个瓦片在重试一次后仍失败，才判定天地图不可用。
 * 旧逻辑按“累计 3 次失败”回退：失败计数不衰减、不区分单块偶发失败，任何网络抖动
 * 都会把天地图永久换成 Esri，用户看到的现象就是“天地图影像用不了”。
 */
const FAIL_CONSECUTIVE = 6;
/** 单块瓦片失败后的重试间隔（毫秒）：429/5xx 多为一瞬间的限流，退避后即可恢复 */
const TILE_RETRY_DELAYS_MS = [400, 1200, 2500];
/**
 * 天地图所有子域共享的并发数与请求最小间隔。
 * 打开「对外通道」等操作会把镜头拉到远景，一次需要几十张新瓦片；
 * 若按子域各自并发，瞬间请求量会超出天地图 Key 的 QPS 限制并返回 429，
 * 表现为「天地图影像加载异常，已切换 Esri」。
 */
const TIANDITU_MAX_CONCURRENT = 4;
const TIANDITU_MIN_SPACING_MS = 60;
/** 回退 Esri 后，后台探测天地图是否恢复的间隔（毫秒） */
const RECOVERY_PROBE_MS = 12000;
/** 后台自动探测次数上限，超过后由用户手动重新选择「天地图影像」触发重试 */
const RECOVERY_PROBE_LIMIT = 30;

type TileRequestImage = UrlTemplateImageryProvider['requestImage'];
type TileImage = Awaited<NonNullable<ReturnType<TileRequestImage>>>;

/** 429、408 与 5xx 属于可恢复的临时失败；403/404 等确定性错误直接放弃 */
function isRetryableTileError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number') return status === 429 || status === 408 || status >= 500;
  }
  return true;
}

/** 并发 + 最小间隔限流器：所有子域共用，避免成批请求触发器端限流 */
function createRequestGate(maxConcurrent: number, minSpacingMs: number) {
  let active = 0;
  let lastStart = 0;
  let timer: number | null = null;
  const waiting: Array<() => void> = [];
  const pump = () => {
    timer = null;
    while (waiting.length && active < maxConcurrent) {
      const wait = lastStart + minSpacingMs - Date.now();
      if (wait > 0) {
        timer = window.setTimeout(pump, wait);
        return;
      }
      const release = waiting.shift() as () => void;
      active += 1;
      lastStart = Date.now();
      release();
    }
  };
  return async function schedule<T>(task: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (timer === null) pump();
    });
    try {
      return await task();
    } finally {
      active -= 1;
      if (timer === null) pump();
    }
  };
}

export function createImageryController(
  viewer: Viewer,
  options: ImageryControllerOptions
): ImageryController {
  const key = options.tiandituKey;
  const hasTianditu = Boolean(key);

  let source: ImagerySourceKey = hasTianditu ? 'tianditu' : 'esri';
  let labels = true;
  let night = false;
  let base: ImageryLayer | null = null;
  let annotation: ImageryLayer | null = null;
  let consecutiveFailures = 0;
  let fellBack = false;
  let autoFallback = false;
  let userSelectedEsri = false;
  let lastErrorText = '';
  let probeTimer: number | null = null;
  let probeAttempts = 0;
  let probeInFlight = false;
  /** 天地图影像与注记共用同一限流器 */
  const scheduleTianditu = createRequestGate(TIANDITU_MAX_CONCURRENT, TIANDITU_MIN_SPACING_MS);

  const toneOf = (layer: ImageryLayer, isLabel: boolean) => {
    const tone = isLabel
      ? night ? NIGHT_LABEL_TONE : DAY_LABEL_TONE
      : night ? NIGHT_TONE : DAY_TONE;
    layer.brightness = tone.brightness;
    layer.contrast = tone.contrast;
    layer.saturation = tone.saturation;
    layer.gamma = tone.gamma;
    viewer.scene.requestRender();
  };

  const getState = (): ImageryState => ({
    source,
    labels: source === 'tianditu' && labels,
    hasTianditu,
    fallback: source !== 'tianditu' && autoFallback,
  });

  const notify = () => options.onStateChange?.(getState());

  const stopProbe = () => {
    if (probeTimer !== null) {
      window.clearTimeout(probeTimer);
      probeTimer = null;
    }
    probeAttempts = 0;
    probeInFlight = false;
  };

  const describeTileError = (err: unknown): string => {
    if (err && typeof err === 'object') {
      const e = err as { statusCode?: number; statusText?: string; message?: string };
      if (typeof e.statusCode === 'number') {
        return `HTTP ${e.statusCode}${e.statusText ? ` ${e.statusText}` : ''}`;
      }
      if (typeof e.message === 'string' && e.message) return e.message;
    }
    return typeof err === 'string' && err ? err : '连续瓦片请求失败';
  };

  const scheduleRecoveryProbe = () => {
    if (probeTimer !== null || !hasTianditu || !fellBack || userSelectedEsri) return;
    if (probeAttempts >= RECOVERY_PROBE_LIMIT) return;
    probeTimer = window.setTimeout(() => {
      probeTimer = null;
      void runRecoveryProbe();
    }, RECOVERY_PROBE_MS);
  };

  const recoverToTianditu = () => {
    if (!fellBack || userSelectedEsri || source === 'tianditu') return;
    stopProbe();
    fellBack = false;
    autoFallback = false;
    consecutiveFailures = 0;
    source = 'tianditu';
    rebuild();
    options.onFallback?.('天地图影像已恢复，已自动切回天地图');
  };

  async function runRecoveryProbe(): Promise<void> {
    if (!hasTianditu || !fellBack || probeInFlight || userSelectedEsri) return;
    if (probeAttempts >= RECOVERY_PROBE_LIMIT) return;
    probeAttempts += 1;
    probeInFlight = true;
    try {
      // 探测一张固定的低层级瓦片：能拿到图片即认为天地图链路恢复
      const probeUrl = tiandituUrl('img', key as string)
        .replace('{s}', '0')
        .replace('{z}', '1')
        .replace('{y}', '0')
        .replace('{x}', '1');
      const res = await fetch(probeUrl, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.startsWith('image/')) throw new Error('返回内容不是影像瓦片');
      recoverToTianditu();
    } catch {
      if (fellBack && !userSelectedEsri) scheduleRecoveryProbe();
    } finally {
      probeInFlight = false;
    }
  }

  const fallbackToEsri = () => {
    if (fellBack || source !== 'tianditu') return;
    fellBack = true;
    autoFallback = true;
    consecutiveFailures = 0;
    source = 'esri';
    stopProbe();
    rebuild();
    options.onFallback?.(
      `天地图影像加载异常（${lastErrorText || '连续瓦片请求失败'}），已临时切换 Esri 影像并在后台自动重试`
    );
    scheduleRecoveryProbe();
  };

  const onTileSuccess = () => {
    if (source !== 'tianditu' || fellBack) return;
    consecutiveFailures = 0;
  };

  const onTileFailure = (err: unknown) => {
    if (source !== 'tianditu' || fellBack) return;
    consecutiveFailures += 1;
    lastErrorText = describeTileError(err);
    if (consecutiveFailures >= FAIL_CONSECUTIVE) fallbackToEsri();
  };

  /**
   * 包装 requestImage：所有天地图瓦片经共享限流器排队，失败按退避重试多次；
   * 只有一块瓦片在重试耗尽后仍失败才计入“连续失败”，偶发限流不再误触发整层回退。
   */
  const watchProvider = (provider: UrlTemplateImageryProvider) => {
    const original = provider.requestImage.bind(provider);
    const delay = (ms: number) =>
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, ms);
      });
    const attempt = (
      x: number,
      y: number,
      level: number,
      request: Parameters<TileRequestImage>[3],
      retry: number
    ): Promise<TileImage | undefined> =>
      scheduleTianditu(async () => {
        const result = original(x, y, level, request);
        return result ? await result : undefined;
      }).then(
        (image) => {
          if (image) onTileSuccess();
          return image;
        },
        (error: unknown) => {
          if (retry < TILE_RETRY_DELAYS_MS.length && isRetryableTileError(error)) {
            // 重试不再携带原请求（可能已被取消），按当前镜头需要重新取瓦片
            return delay(TILE_RETRY_DELAYS_MS[retry]).then(() =>
              attempt(x, y, level, undefined, retry + 1)
            );
          }
          onTileFailure(error);
          throw error;
        }
      );
    provider.requestImage = (x, y, level, request) =>
      attempt(x, y, level, request, 0) as Promise<TileImage>;
  };

  const tiandituProvider = (layer: 'img' | 'cia'): UrlTemplateImageryProvider => {
    const provider = new UrlTemplateImageryProvider({
      url: tiandituUrl(layer, key as string),
      subdomains: TIANDITU_SUBDOMAINS,
      tilingScheme: new WebMercatorTilingScheme(),
      minimumLevel: 1,
      maximumLevel: 18,
      enablePickFeatures: false,
      credit: new Credit(TIANDITU_CREDIT),
    });
    watchProvider(provider);
    return provider;
  };

  const addBase = (): ImageryLayer => {
    const provider =
      source === 'tianditu'
        ? tiandituProvider('img')
        : new UrlTemplateImageryProvider({
            url: ESRI_URL,
            maximumLevel: 19,
            credit: new Credit(ESRI_CREDIT),
          });
    const layer = viewer.imageryLayers.addImageryProvider(provider);
    toneOf(layer, false);
    return layer;
  };

  const addAnnotation = (): ImageryLayer => {
    const layer = viewer.imageryLayers.addImageryProvider(tiandituProvider('cia'));
    toneOf(layer, true);
    return layer;
  };

  const clearLayers = () => {
    if (annotation) {
      viewer.imageryLayers.remove(annotation, true);
      annotation = null;
    }
    if (base) {
      viewer.imageryLayers.remove(base, true);
      base = null;
    }
  };

  function rebuild() {
    clearLayers();
    consecutiveFailures = 0;
    base = addBase();
    if (source === 'tianditu' && labels) annotation = addAnnotation();
    notify();
  }

  // 初始图层（不回调用方，由调用方在创建后自行读取状态渲染 UI）
  clearLayers();
  base = addBase();
  if (source === 'tianditu' && labels) annotation = addAnnotation();

  return {
    getState,
    setSource(next) {
      if (next === 'tianditu' && !hasTianditu) return;
      if (next === source && !fellBack) return;
      stopProbe();
      fellBack = false;
      autoFallback = false;
      consecutiveFailures = 0;
      userSelectedEsri = next === 'esri';
      source = next;
      if (next === 'tianditu') labels = true;
      rebuild();
    },
    setLabels(on) {
      if (labels === on) return;
      labels = on;
      if (source === 'tianditu') {
        if (on && !annotation) annotation = addAnnotation();
        if (!on && annotation) {
          viewer.imageryLayers.remove(annotation, true);
          annotation = null;
        }
      }
      notify();
    },
    setTone(nextNight) {
      night = nextNight;
      if (base) toneOf(base, false);
      if (annotation) toneOf(annotation, true);
    },
  };
}
