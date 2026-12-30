import type { Viewer } from 'cesium';

export interface CameraPerfDebugState {
  avgFps: number;
  adaptiveScale: number;
  degraded: boolean;
  active: boolean;
}

export interface CameraPerfGuard {
  state(): CameraPerfDebugState;
  dispose(): void;
}

export interface CameraPerfOptions {
  /** 降至该比例后不再继续降 */
  minScale?: number;
  /** 低于该帧率视为低性能 */
  lowFps?: number;
  /** 静止恢复后高于该帧率才逐步恢复清晰度 */
  recoverFps?: number;
  /** 连续多少个采样窗口低帧率才降档 */
  lowWindows?: number;
  /** 应用新的自适应分辨率倍率（基础倍率仍由画质档位管理） */
  onScaleChange: (scale: number) => void;
}

/**
 * 低性能环境下的相机平滑降级：
 * - 仅在有相机操作（camera.changed 持续触发）时统计真实 rAF 帧率；
 * - 连续低帧率时逐步降低渲染分辨率（不改变用户的画质档位偏好，不改相机手感与阻尼）；
 * - 操作停稳后自动逐级恢复，兼顾流畅与静止画质。
 */
export function installCameraPerfGuard(viewer: Viewer, options: CameraPerfOptions): CameraPerfGuard {
  const minScale = options.minScale ?? 0.58;
  const lowFps = options.lowFps ?? 40;
  const recoverFps = options.recoverFps ?? 50;
  const lowWindowsNeeded = options.lowWindows ?? 2;

  let adaptiveScale = 1;
  let raf = 0;
  let windowStart = 0;
  let frames = 0;
  let lastMotion = 0;
  let lowWindows = 0;
  let stableWindows = 0;
  let lastFps = 0;
  let disposed = false;

  const applyScale = (next: number): void => {
    const clamped = Math.min(1, Math.max(minScale, Math.round(next * 100) / 100));
    if (clamped === adaptiveScale) return;
    adaptiveScale = clamped;
    options.onScaleChange(adaptiveScale);
  };

  const startLoop = (): void => {
    if (raf || disposed) return;
    windowStart = performance.now();
    frames = 0;
    raf = requestAnimationFrame(tick);
  };

  const tick = (now: number): void => {
    raf = 0;
    if (disposed) return;
    frames += 1;
    const elapsed = now - windowStart;
    if (elapsed >= 450) {
      const fps = (frames * 1000) / Math.max(1, elapsed);
      lastFps = fps;
      const moving = now - lastMotion < 700;
      if (moving) {
        stableWindows = 0;
        if (fps < lowFps) lowWindows += 1;
        else if (fps >= recoverFps) lowWindows = Math.max(0, lowWindows - 1);
        if (lowWindows >= lowWindowsNeeded && adaptiveScale > minScale) {
          applyScale(Math.max(minScale, adaptiveScale - 0.16));
          lowWindows = 0;
        }
      } else {
        lowWindows = 0;
        if (adaptiveScale < 1) {
          if (fps >= recoverFps || now - lastMotion > 2200) {
            stableWindows += 1;
            if (stableWindows >= 2) {
              applyScale(adaptiveScale + 0.12);
              stableWindows = 0;
            }
          }
        } else {
          stableWindows = 0;
        }
      }
      frames = 0;
      windowStart = now;
      // 静止且已恢复清晰度后停止采样，下一次相机变化会重新唤醒
      if (!moving && adaptiveScale >= 1) {
        return;
      }
    }
    raf = requestAnimationFrame(tick);
  };

  const onCameraChanged = (): void => {
    if (disposed) return;
    lastMotion = performance.now();
    startLoop();
  };

  viewer.camera.changed.addEventListener(onCameraChanged);

  return {
    state() {
      return {
        avgFps: Math.round(lastFps * 10) / 10,
        adaptiveScale,
        degraded: adaptiveScale < 1,
        active: Boolean(raf),
      };
    },
    dispose() {
      disposed = true;
      viewer.camera.changed.removeEventListener(onCameraChanged);
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
