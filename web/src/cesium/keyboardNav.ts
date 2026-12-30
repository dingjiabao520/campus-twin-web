import { Cartesian3, Ellipsoid, Matrix4, type Viewer } from 'cesium';
import type { CameraDirector } from './cameraDirector';
import { DEFAULT_VIEW_PREFS, type ViewPrefs } from './viewSettings';

export interface KeyboardNavHandle {
  dispose(): void;
}

/**
 * 浏览态键盘导航：
 * - 方向键 / WASD：沿地面平移（步长按当前相机高度取 12%，近景小步、远景大步）
 * - + / = / PageUp：推近；- / PageDown：拉远（走滚轮同一套缓动，不硬跳）
 * - Home / R：回到校园总览
 * 编辑态不启用，避免和拖拽手柄抢键盘；输入框/可编辑元素内一律不拦截。
 */
export function installKeyboardNav(
  viewer: Viewer,
  director: CameraDirector,
  isActive: () => boolean,
  onZoom: (delta: number) => void,
  getPreferences?: () => ViewPrefs
): KeyboardNavHandle {
  const camera = viewer.camera;
  const prefs = (): ViewPrefs => getPreferences?.() ?? DEFAULT_VIEW_PREFS;

  const isEditable = (el: EventTarget | null): boolean => {
    if (!(el instanceof HTMLElement)) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  };

  /** 在相机所在位置的局部 ENU 里，把整个视野沿地面平移 (前后, 左右) 米 */
  const pan = (forward: number, right: number): void => {
    const carto = camera.positionCartographic;
    const normal = Ellipsoid.WGS84.geodeticSurfaceNormalCartographic(carto, new Cartesian3());
    const east = Cartesian3.normalize(
      Cartesian3.cross(Cartesian3.UNIT_Z, normal, new Cartesian3()),
      new Cartesian3()
    );
    const north = Cartesian3.cross(normal, east, new Cartesian3());
    const h = camera.heading;
    // 航向角 heading：正北为 0、顺时针为正；前向/右向在地面的分量
    const e = forward * Math.sin(h) + right * Math.cos(h);
    const n = forward * Math.cos(h) - right * Math.sin(h);
    const delta = Cartesian3.add(
      Cartesian3.multiplyByScalar(east, e, new Cartesian3()),
      Cartesian3.multiplyByScalar(north, n, new Cartesian3()),
      new Cartesian3()
    );
    const dest = Cartesian3.add(camera.position, delta, new Cartesian3());
    camera.setView({
      destination: dest,
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll },
      endTransform: Matrix4.IDENTITY,
    });
    viewer.scene.requestRender();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!isActive()) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (isEditable(event.target)) return;

    const height = Math.max(60, camera.positionCartographic.height);
    // 与鼠标/触控/手柄共用同一份视角偏好：平移灵敏度直接作用于键盘步长
    const step = Math.max(6, height * 0.12) * prefs().panSensitivity;
    const zoomStep = Math.max(10, height * 0.18);
    let handled = true;

    switch (event.code) {
      case 'ArrowUp':
      case 'KeyW':
        pan(step, 0);
        break;
      case 'ArrowDown':
      case 'KeyS':
        pan(-step, 0);
        break;
      case 'ArrowLeft':
      case 'KeyA':
        pan(0, -step);
        break;
      case 'ArrowRight':
      case 'KeyD':
        pan(0, step);
        break;
      case 'Equal':
      case 'NumpadAdd':
      case 'PageUp':
        onZoom(zoomStep);
        break;
      case 'Minus':
      case 'NumpadSubtract':
      case 'PageDown':
        onZoom(-zoomStep);
        break;
      case 'Home':
      case 'KeyR':
        director.flyTo('overview');
        break;
      default:
        handled = false;
    }

    if (handled) event.preventDefault();
  };

  window.addEventListener('keydown', onKeyDown);

  return {
    dispose() {
      window.removeEventListener('keydown', onKeyDown);
    },
  };
}
