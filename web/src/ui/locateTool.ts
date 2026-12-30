import {
  Cartographic,
  Math as CesiumMath,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  type Cartesian2,
  type Viewer,
} from 'cesium';
import type { CampusOrigin } from '../config/manifest';

export interface LocateToolOptions {
  viewer: Viewer;
  /** 目标建筑编码，用于提示与复制 JSON */
  code: string;
  initial: CampusOrigin;
  onApply(origin: CampusOrigin): void;
  onReset(): void;
  onHint?(text: string): void;
}

export interface LocateToolHandle {
  isArmed(): boolean;
  /** 外部（例如恢复配置坐标）改变锚点后同步读数 */
  setOrigin(origin: CampusOrigin): void;
  destroy(): void;
}

const fmt = (value: number, digits: number): string => value.toFixed(digits);

/**
 * 通用「点选定位」工具：
 * 开启后点击三维球上任意点，读取该点 WGS84 经纬度（椭球面高程），
 * 立即回调 onApply 让模型重定位，并在面板上显示当前坐标，可复制为 manifest 片段。
 */
export function initLocateTool(options: LocateToolOptions): LocateToolHandle {
  const { viewer, code, onApply, onReset, onHint } = options;

  const armBtn = document.getElementById('locateArm') as HTMLButtonElement | null;
  const copyBtn = document.getElementById('locateCopy') as HTMLButtonElement | null;
  const resetBtn = document.getElementById('locateReset') as HTMLButtonElement | null;
  const lngEl = document.getElementById('locateLng');
  const latEl = document.getElementById('locateLat');
  const heightEl = document.getElementById('locateHeight');
  if (!armBtn || !copyBtn || !resetBtn || !lngEl || !latEl || !heightEl) {
    return { isArmed: () => false, setOrigin: () => {}, destroy: () => {} };
  }

  let current: CampusOrigin = { ...options.initial };
  let armed = false;

  const render = () => {
    lngEl.textContent = fmt(current.lng, 6);
    latEl.textContent = fmt(current.lat, 6);
    heightEl.textContent = fmt(current.height, 1);
  };
  render();

  const setArmed = (next: boolean) => {
    armed = next;
    armBtn.classList.toggle('is-on', armed);
    armBtn.textContent = armed ? '点选中…' : '点选定位';
    viewer.scene.canvas.style.cursor = armed ? 'crosshair' : '';
    onHint?.(armed ? '点击目标位置' : '点击场景取坐标');
  };

  /** 屏幕坐标 → WGS84 经纬度（先打椭球，再打地形/模型表面） */
  const pickDegrees = (position: Cartesian2): CampusOrigin | null => {
    const scene = viewer.scene;
    const ray = viewer.camera.getPickRay(position);
    const cartesian =
      viewer.camera.pickEllipsoid(position, scene.globe.ellipsoid) ??
      (ray ? scene.globe.pick(ray, scene) : undefined);
    if (!cartesian) return null;
    const carto = Cartographic.fromCartesian(cartesian);
    if (!carto) return null;
    return {
      lng: Number(CesiumMath.toDegrees(carto.longitude).toFixed(6)),
      lat: Number(CesiumMath.toDegrees(carto.latitude).toFixed(6)),
      height: Number(carto.height.toFixed(1)),
      heading: current.heading,
    };
  };

  const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((movement: { position: Cartesian2 }) => {
    if (!armed) return;
    const origin = pickDegrees(movement.position);
    if (!origin) return;
    current = origin;
    render();
    onApply(origin);
    onHint?.(`已应用 ${code} → ${fmt(origin.lng, 6)}, ${fmt(origin.lat, 6)}`);
  }, ScreenSpaceEventType.LEFT_CLICK);

  armBtn.addEventListener('click', () => setArmed(!armed));

  copyBtn.addEventListener('click', () => {
    const snippet = JSON.stringify(
      { origin: { lng: current.lng, lat: current.lat, height: current.height, heading: current.heading } },
      null,
      2
    );
    void navigator.clipboard
      ?.writeText(snippet)
      .then(() => onHint?.('已复制'))
      .catch(() => onHint?.(snippet));
  });

  resetBtn.addEventListener('click', () => {
    onReset();
    setArmed(false);
  });

  setArmed(false);

  return {
    isArmed: () => armed,
    setOrigin(origin) {
      current = { ...origin };
      render();
    },
    destroy() {
      handler.destroy();
    },
  };
}
