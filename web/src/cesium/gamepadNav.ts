import type { Viewer } from 'cesium';
import type { CameraControlsHandle } from './cameraControls';
import type { CameraDirector } from './cameraDirector';

export interface GamepadNavHandle {
  dispose(): void;
}

/** 手柄摇杆死区与速度（像素/秒；像素会经相机高度换算为地面/角度位移） */
const STICK_DEADZONE = 0.16;
const PAN_PIXELS_PER_SEC = 430;
const ROTATE_PIXELS_PER_SEC = 430;
const ZOOM_HEIGHT_RATIO_PER_SEC = 1.25;

const deadzone = (value: number): number => {
  const abs = Math.abs(value);
  if (abs <= STICK_DEADZONE) return 0;
  const scaled = (abs - STICK_DEADZONE) / (1 - STICK_DEADZONE);
  return Math.sign(value) * Math.min(1, scaled);
};

const buttonValue = (pad: Gamepad, index: number): number => {
  const button = pad.buttons[index];
  if (!button) return 0;
  return button.value > 0 ? button.value : button.pressed ? 1 : 0;
};

/**
 * 标准映射手柄（Gamepad API）浏览控制：
 * - 左摇杆：沿地面平移（与键盘方向键同向，推右→相机向右）
 * - 右摇杆：旋转视角（推右→向右转，推上→抬高视线；受「反转纵向」影响）
 * - RT / LT：拉近 / 拉远（受缩放灵敏度影响）
 * 与鼠标/键盘/触控共用同一个 cameraControls 状态机与视角偏好，因此边界、阻尼、灵敏度一致。
 */
export function installGamepadNav(
  viewer: Viewer,
  _director: CameraDirector,
  isActive: () => boolean,
  controls: CameraControlsHandle
): GamepadNavHandle {
  let raf = 0;
  let last = performance.now();
  let activePadIndex: number | null = null;

  const getPad = (): Gamepad | null => {
    if (typeof navigator.getGamepads !== 'function') return null;
    const pads = navigator.getGamepads();
    if (activePadIndex !== null) {
      const current = pads[activePadIndex];
      if (current && current.connected) return current;
      activePadIndex = null;
    }
    for (const pad of pads) {
      if (pad && pad.connected) {
        activePadIndex = pad.index;
        return pad;
      }
    }
    return null;
  };

  const tick = (now: number): void => {
    raf = 0;
    const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
    last = now;
    if (!isActive()) return;
    const pad = getPad();
    if (pad) {
      const axes = pad.axes;
      const panX = deadzone(axes[0] ?? 0);
      const panY = deadzone(axes[1] ?? 0);
      const rotX = deadzone(axes[2] ?? 0);
      const rotY = deadzone(axes[3] ?? 0);

      // 左摇杆：推右→相机向右（panByPixels 正 dx 是相机向左，所以取负；灵敏度由控制器统一应用）
      if (panX || panY) {
        controls.panByPixels(
          -panX * PAN_PIXELS_PER_SEC * dt,
          -panY * PAN_PIXELS_PER_SEC * dt
        );
      }
      // 右摇杆：推右→向右转（航向增大），推上（轴值负）→抬高视线
      if (rotX || rotY) {
        controls.rotateByPixels(
          rotX * ROTATE_PIXELS_PER_SEC * dt,
          rotY * ROTATE_PIXELS_PER_SEC * dt
        );
      }
      const rt = buttonValue(pad, 7);
      const lt = buttonValue(pad, 6);
      const h = viewer.camera.positionCartographic.height;
      if (rt > 0.08 || lt > 0.08) {
        const delta = h * ZOOM_HEIGHT_RATIO_PER_SEC * dt * (rt - lt);
        controls.zoomByHeight(delta);
      }
    }
    start();
  };

  const start = (): void => {
    if (raf) return;
    raf = requestAnimationFrame(tick);
  };

  const onConnect = (): void => {
    activePadIndex = null;
    if (isActive()) start();
  };

  // 无手柄/非浏览态时不跑 rAF 轮询，低端/笔记本后台不增加额外开销
  const pollTimer = window.setInterval(() => {
    if (raf || !isActive()) return;
    if (getPad()) start();
  }, 500);

  window.addEventListener('gamepadconnected', onConnect);
  window.addEventListener('gamepaddisconnected', onConnect);

  return {
    dispose() {
      window.clearInterval(pollTimer);
      window.removeEventListener('gamepadconnected', onConnect);
      window.removeEventListener('gamepaddisconnected', onConnect);
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
