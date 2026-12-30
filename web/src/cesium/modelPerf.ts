import type { BoundingSphere, Scene, Viewer } from 'cesium';

/**
 * 运行时防卡：按屏幕占比与距离剔除模型。
 *
 * 合批后每栋楼只有 1 个 draw call，但三角面仍在百万级；当楼在屏幕里
 * 只剩几个像素（总览视角、远景）时继续提交整份几何纯属浪费，
 * 这里直接把它从渲染中摘掉，视线拉近后自动恢复。
 */

export interface ModelPerfEntry {
  id: string;
  /** 世界坐标包围球（位姿变化后要返回新值；瓦片尚未就绪时允许为空） */
  getSphere(): BoundingSphere | null;
  /** selected 的模型不做剔除，避免用户操作时对象突然消失 */
  isSelected?(): boolean;
  /** culled=true 表示当前应停止渲染 */
  onCull(culled: boolean): void;
}

export interface ModelPerfGuard {
  register(entry: ModelPerfEntry): void;
  setEnabled(on: boolean): void;
  /** 画质档切换时调整剔除阈值 */
  setOptions(next: ModelPerfOptions): void;
  /** 当前各模型是否被剔除（调试/验证用） */
  state(): Record<string, boolean>;
  destroy(): void;
}

export interface ModelPerfOptions {
  /** 屏幕上的包围球直径小于该像素数时剔除 */
  minPixels?: number;
  /** 相机距离超过该米数时剔除 */
  maxDistance?: number;
  /** 检查间隔（毫秒）；只在真正渲染帧里跑，且做时间节流 */
  intervalMs?: number;
}

export function createModelPerfGuard(
  viewer: Viewer,
  options: ModelPerfOptions = {}
): ModelPerfGuard {
  const intervalMs = options.intervalMs ?? 200;
  let minPixelsNow = options.minPixels ?? 6;
  let maxDistanceNow = options.maxDistance ?? 6000;
  const entries = new Map<string, ModelPerfEntry>();
  const culled = new Map<string, boolean>();
  let enabled = true;
  let last = 0;

  const evaluate = (entry: ModelPerfEntry): boolean => {
    if (!enabled || entry.isSelected?.()) return false;
    const sphere = entry.getSphere();
    if (!sphere || !Number.isFinite(sphere.radius) || sphere.radius <= 0) return false;
    const camera = viewer.camera;
    const distance = Math.hypot(
      camera.positionWC.x - sphere.center.x,
      camera.positionWC.y - sphere.center.y,
      camera.positionWC.z - sphere.center.z
    );
    if (distance > maxDistanceNow) return true;
    if (distance <= sphere.radius) return false;
    const scene = viewer.scene as Scene & { context: { drawingBufferHeight: number; drawingBufferWidth: number } };
    // getPixelSize 返回该距离下单像素对应的米数，换算成包围球的屏幕直径
    const metersPerPixel = camera.getPixelSize(
      sphere,
      scene.context.drawingBufferWidth,
      scene.context.drawingBufferHeight
    );
    const pixels = metersPerPixel > 0 ? (2 * sphere.radius) / metersPerPixel : Infinity;
    return pixels < minPixelsNow;
  };

  const onPreRender = (): void => {
    const now = performance.now();
    if (now - last < intervalMs) return;
    last = now;
    let changed = false;
    entries.forEach((entry, id) => {
      const next = evaluate(entry);
      if (culled.get(id) !== next) {
        culled.set(id, next);
        entry.onCull(next);
        changed = true;
      }
    });
    if (changed) viewer.scene.requestRender();
  };

  viewer.scene.preRender.addEventListener(onPreRender);

  return {
    register(entry) {
      entries.set(entry.id, entry);
      culled.set(entry.id, false);
    },
    setEnabled(on) {
      enabled = on;
      if (!on) {
        entries.forEach((entry, id) => {
          if (culled.get(id)) {
            culled.set(id, false);
            entry.onCull(false);
          }
        });
      }
      viewer.scene.requestRender();
    },
    setOptions(next) {
      if (typeof next.minPixels === 'number') minPixelsNow = next.minPixels;
      if (typeof next.maxDistance === 'number') maxDistanceNow = next.maxDistance;
      viewer.scene.requestRender();
    },
    state() {
      return Object.fromEntries(culled);
    },
    destroy() {
      viewer.scene.preRender.removeEventListener(onPreRender);
      entries.clear();
      culled.clear();
    },
  };
}
