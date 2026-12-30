import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Ellipsoid,
  Math as CesiumMath,
  Matrix4,
  type Viewer,
} from 'cesium';
import { cancelFlyToBox } from './flyToBox';
import { terrainBaseElevation } from './terrain';
import { DEFAULT_VIEW_PREFS, type ViewPrefs } from './viewSettings';

/**
 * 浏览态相机手感。
 *
 * 统一接管鼠标/触控/键盘（缩放回调）/手柄（rotateByPixels / panByPixels / zoomByHeight）的相机输入：
 * - 左键拖拽 / 单指拖拽：绕视线中心地面点旋转（保持目标点稳定），带短阻尼与惯性；
 * - Shift + 左键拖拽 / 双指平移：沿地面平移，保持姿态与高度；
 * - 滚轮 / 右键上下拖 / 双指捏合 / 按钮 / 键盘：按高度阻尼缩放，严格限制在 [minHeight, maxHeight]；
 * - 中键 / Ctrl + 左键：仅调整俯仰角；
 * - 旋转、平移、缩放均读取本机视角偏好（灵敏度 / 纵向反转）。
 *
 * 所有平滑都基于真实时间 dt 的指数逼近，低帧率下仍保持连续，不会因帧间隔抖动弹跳。
 */
export interface CameraHandParams {
  /** 滚轮一格（约 100 px）对应的目标高度比例 */
  zoomPerNotch: number;
  /** 阻尼时间常数（秒），越小越跟手、越大越柔和 */
  zoomTimeConstant: number;
  /** 软收敛带宽占 [最小高度, 最大高度] 的比例 */
  softBandRatio: number;
  inertiaSpin: number;
  inertiaTranslate: number;
  inertiaZoom: number;
  /** 双指/右键拖拽缩放倍率（保留给原生兼容） */
  zoomFactor: number;
  maximumMovementRatio: number;
}

export const CAMERA_HAND_PARAMS: CameraHandParams = {
  zoomPerNotch: 0.155,
  zoomTimeConstant: 0.085,
  softBandRatio: 0.05,
  inertiaSpin: 0.82,
  inertiaTranslate: 0.8,
  inertiaZoom: 0.72,
  zoomFactor: 4,
  maximumMovementRatio: 0.06,
};

export interface CameraControlsOptions {
  /** 实时读取视角偏好（灵敏度 / 纵向反转） */
  getPreferences?: () => ViewPrefs;
  /** 跟随选中对象时，旋转环绕中心由外部提供（世界坐标） */
  getOrbitPivot?: () => Cartesian3 | null;
}

export interface CameraControlsHandle {
  /** 相对当前高度推近/拉远（米），正值=推近，与「+ / -」按钮语义一致 */
  zoomByHeight(delta: number): void;
  /** 屏幕像素级平移（供键盘/手柄/自定义手势复用，内部按平移灵敏度缩放） */
  panByPixels(dx: number, dy: number): void;
  /** 屏幕像素级旋转（供手柄复用，内部按旋转灵敏度与纵向反转处理） */
  rotateByPixels(dx: number, dy: number): void;
  /** 中止正在进行的缓动/惯性/拖拽，飞行动画开始前调用 */
  cancel(): void;
  /** 是否处于拖拽/缩放缓动/旋转惯性等相机交互过程中（供 hover 拾取避让） */
  isInteracting(): boolean;
  dispose(): void;
}

const PAN_PITCH_FLOOR = 0.18;
const ROTATE_RAD_PER_PX = 0.0052;
const TILT_RAD_PER_PX = 0.0045;
const ROTATE_TAU = 0.045;
const INERTIA_TAU = 0.14;
const INERTIA_RELEASE_SCALE = 0.55;
const MAX_INERTIA_SPEED = 1.8;
const MIN_INERTIA_SPEED = 0.1;
const MIN_PITCH = CesiumMath.toRadians(-88.5);
const MAX_PITCH = CesiumMath.toRadians(-5);
const MIN_GROUND_CLEARANCE = 18;
const DRAG_ZOOM_K = 0.0055;
const GAMEPAD_HOLD_MS = 150;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 把角度差规约到 (-π, π]，避免航向跨 2π 时绕远路或抖动 */
const angleDelta = (target: number, current: number): number => {
  let d = (target - current) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
};

interface GroundPivot {
  point: Cartesian3;
  range: number;
}

interface OrbitState extends GroundPivot {
  /** 本次环视允许的最低相机绝对高度（正常为 minHeight；低角度定位时沿用当前较低高度避免跳变） */
  minAlt: number;
  pointerId: number | null;
  mode: 'rotate' | 'tilt';
  dragging: boolean;
  holdUntil: number;
  targetHeading: number;
  targetPitch: number;
  currentHeading: number;
  currentPitch: number;
  vHeading: number;
  vPitch: number;
  lastT: number;
  lastMoveT: number;
}

interface PointerInfo {
  x: number;
  y: number;
  type: string;
  button: number;
}

export function installCameraControls(
  viewer: Viewer,
  params: CameraHandParams = CAMERA_HAND_PARAMS,
  getLimits?: () => { lo: number; hi: number },
  options: CameraControlsOptions = {}
): CameraControlsHandle {
  const scene = viewer.scene;
  const canvas = scene.canvas;
  const controller = scene.screenSpaceCameraController;
  const camera = viewer.camera;

  const prefs = (): ViewPrefs => options.getPreferences?.() ?? DEFAULT_VIEW_PREFS;

  controller.inertiaSpin = params.inertiaSpin;
  controller.inertiaTranslate = params.inertiaTranslate;
  controller.inertiaZoom = params.inertiaZoom;
  controller.zoomFactor = params.zoomFactor;
  controller.maximumMovementRatio = params.maximumMovementRatio;
  // 全部相机手势统一由本控制器处理，避免与 Cesium 原生手势叠加/打架；
  // ScreenSpaceEventHandler 的点选、手柄编辑仍照常接收事件。
  controller.rotateEventTypes = undefined;
  controller.translateEventTypes = undefined;
  controller.tiltEventTypes = undefined;
  controller.lookEventTypes = undefined;
  controller.zoomEventTypes = undefined;

  const limits = (): { lo: number; hi: number } => {
    const fallback = { lo: controller.minimumZoomDistance, hi: controller.maximumZoomDistance };
    const { lo, hi } = getLimits ? getLimits() : fallback;
    return { lo: Math.min(lo, hi), hi: Math.max(lo, hi) };
  };

  const height = (): number => camera.positionCartographic.height;

  const stopFlightBeforeInput = (): void => {
    cancelFlyToBox();
    camera.cancelFlight();
  };

  // ────────────────────────────── 缩放（滚轮 / 按钮 / 键盘 / 右键 / 捏合 / 手柄） ──────────────────────────────
  let zoomTarget: number | null = null;
  let zoomRaf = 0;
  let zoomLast = 0;

  const stopZoom = (): void => {
    if (zoomRaf) {
      cancelAnimationFrame(zoomRaf);
      zoomRaf = 0;
    }
    zoomTarget = null;
  };

  const tickZoom = (now: number): void => {
    zoomRaf = 0;
    if (zoomTarget === null) return;
    if ((camera as unknown as { _currentFlight?: unknown })._currentFlight) {
      zoomTarget = null;
      return;
    }
    const { lo, hi } = limits();
    const target = clamp(zoomTarget, lo, hi);
    const current = height();
    const dt = clamp((now - zoomLast) / 1000, 0.001, 0.05);
    zoomLast = now;
    const eased = current + (target - current) * (1 - Math.exp(-dt / params.zoomTimeConstant));
    const next = clamp(eased, lo, hi);
    const diff = next - current;
    if (Math.abs(target - current) < 0.25 || Math.abs(diff) < 0.01) {
      zoomTarget = null;
      return;
    }
    const sinPitch = Math.max(0.3, Math.abs(Math.sin(camera.pitch)));
    const distance = -diff / sinPitch;
    if (distance > 0) camera.moveForward(distance);
    else camera.moveBackward(-distance);
    // 极端情况下 Cesium 碰撞或边界可能让高度略偏出区间，再做一次安全收敛
    const after = height();
    if (after < lo - 0.05 || after > hi + 0.05) {
      const pos = camera.positionCartographic;
      camera.setView({
        destination: Cartesian3.fromRadians(pos.longitude, pos.latitude, clamp(after, lo, hi)),
        orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll },
        endTransform: Matrix4.IDENTITY,
      });
    }
    scene.requestRender();
    zoomRaf = requestAnimationFrame(tickZoom);
  };

  const startZoom = (): void => {
    if (zoomRaf) return;
    zoomLast = performance.now();
    zoomRaf = requestAnimationFrame(tickZoom);
  };

  const setZoomTarget = (value: number): void => {
    const { lo, hi } = limits();
    zoomTarget = clamp(value, lo, hi);
    stopFlightBeforeInput();
    startZoom();
  };

  const zoomByFactor = (factor: number): void => {
    if (!Number.isFinite(factor) || factor === 1) return;
    const base = zoomTarget ?? height();
    setZoomTarget(base * factor);
  };

  const zoomByHeight = (delta: number): void => {
    if (!Number.isFinite(delta) || delta === 0) return;
    // 按钮「+ / −」每次固定 70m：缩放灵敏度同步作用于按钮与键盘，保证输入一致
    const scaled = delta * prefs().zoomSensitivity;
    const base = zoomTarget ?? height();
    setZoomTarget(base - scaled);
  };

  const onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (controller.enableInputs === false) return;
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? canvas.clientHeight : 1;
    const px = clamp(event.deltaY * unit, -600, 600);
    if (!px) return;
    const sensitivity = (event.ctrlKey ? 0.0045 : 0.00125) * prefs().zoomSensitivity;
    // 滚轮缩放时停止旋转惯性，避免两股动画同时写相机
    cancelOrbitMotion();
    zoomByFactor(Math.exp(px * sensitivity));
  };

  // ────────────────────────────── 真值点与约束 ──────────────────────────────
  /**
   * 快速求屏幕点对应的地面落点：相机射线与水平面求交 + 用真实地形高度迭代修正。
   * 不用 scene.globe.pick：它在 DEM 地形上单次可达数百毫秒，会拖慢拖拽启动；
   * globe.getHeight 单次约 0.2ms，两轮迭代即可达到米级精度。
   */
  const pickGround = (clientX: number, clientY: number): Cartesian3 | null => {
    const rect = canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * canvas.clientWidth;
    const y = ((clientY - rect.top) / Math.max(1, rect.height)) * canvas.clientHeight;
    const ray = camera.getPickRay(new Cartesian2(x, y));
    if (!ray) return null;
    const camCarto = camera.positionCartographic;
    let planePoint = Cartesian3.fromRadians(camCarto.longitude, camCarto.latitude, terrainBaseElevation());
    let normal = Ellipsoid.WGS84.geodeticSurfaceNormal(planePoint, new Cartesian3());
    let denom = Cartesian3.dot(normal, ray.direction);
    if (Math.abs(denom) < 1e-6) return null;
    let t = Cartesian3.dot(normal, Cartesian3.subtract(planePoint, ray.origin, new Cartesian3())) / denom;
    if (!(t > 0) || !Number.isFinite(t)) return null;
    const hit = Cartesian3.add(
      Cartesian3.clone(ray.origin, new Cartesian3()),
      Cartesian3.multiplyByScalar(ray.direction, t, new Cartesian3()),
      new Cartesian3()
    );
    let carto = Cartographic.fromCartesian(hit);
    for (let i = 0; i < 2; i++) {
      const ground = scene.globe.getHeight(carto);
      if (typeof ground !== 'number' || !Number.isFinite(ground)) break;
      planePoint = Cartesian3.fromRadians(carto.longitude, carto.latitude, ground);
      normal = Ellipsoid.WGS84.geodeticSurfaceNormal(hit, new Cartesian3());
      denom = Cartesian3.dot(normal, ray.direction);
      if (Math.abs(denom) < 1e-6) break;
      t = Cartesian3.dot(normal, Cartesian3.subtract(planePoint, ray.origin, new Cartesian3())) / denom;
      if (!(t > 0) || !Number.isFinite(t)) break;
      Cartesian3.add(
        Cartesian3.clone(ray.origin, new Cartesian3()),
        Cartesian3.multiplyByScalar(ray.direction, t, new Cartesian3()),
        hit
      );
      carto = Cartographic.fromCartesian(hit);
    }
    return hit;
  };

  const groundBelowCamera = (): Cartesian3 => {
    const pos = camera.positionCartographic;
    const ground = scene.globe.getHeight(pos);
    const h = typeof ground === 'number' && Number.isFinite(ground) ? ground : 0;
    return Cartesian3.fromRadians(pos.longitude, pos.latitude, h);
  };

  const resolvePivot = (clientX: number, clientY: number): GroundPivot => {
    const follow = options.getOrbitPivot?.() ?? null;
    let point: Cartesian3 | null = follow;
    if (!point) {
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      point = pickGround(cx, cy) ?? pickGround(clientX, clientY) ?? groundBelowCamera();
    }
    const range = Math.max(15, Cartesian3.distance(camera.positionWC, point));
    return { point, range };
  };

  /** 保持环视距离 range 时，受高度上下限约束的可用俯仰区间 */
  const pitchBoundsFor = (
    pivot: Cartesian3,
    range: number,
    minAlt?: number
  ): { minPitch: number; maxPitch: number } => {
    const { lo, hi } = limits();
    const low = minAlt ?? lo;
    const pivotAlt = Cartographic.fromCartesian(pivot).height;
    // 相机高度 = pivotAlt + sin(|pitch|) * range
    const sinNeededLo = (low - pivotAlt) / range;
    const sinAllowedHi = (hi - pivotAlt) / range;
    const shallow = Math.asin(clamp(sinNeededLo, 0, 0.995));
    const steep = Math.asin(clamp(sinAllowedHi, 0.02, 0.995));
    const maxPitch = -Math.max(CesiumMath.toRadians(5), shallow, -MAX_PITCH);
    const minPitch = -Math.min(CesiumMath.toRadians(88.5), steep, -MIN_PITCH);
    if (minPitch > maxPitch) return { minPitch: maxPitch, maxPitch };
    return { minPitch, maxPitch };
  };

  // ────────────────────────────── 旋转（左键 / 单指 / 中键 / Ctrl+左键 / 手柄） ──────────────────────────────
  let orbit: OrbitState | null = null;
  let orbitRaf = 0;

  const stopOrbitRaf = (): void => {
    if (orbitRaf) {
      cancelAnimationFrame(orbitRaf);
      orbitRaf = 0;
    }
  };

  const clearOrbit = (): void => {
    stopOrbitRaf();
    orbit = null;
  };

  const cancelOrbitMotion = (): void => {
    clearOrbit();
  };

  const writeOrbitCamera = (state: OrbitState): void => {
    const cosP = Math.cos(state.currentPitch);
    const sinP = Math.sin(state.currentPitch);
    const pivot = state.point;
    const up = Ellipsoid.WGS84.geodeticSurfaceNormal(pivot, new Cartesian3());
    const east = Cartesian3.normalize(Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3()), new Cartesian3());
    const north = Cartesian3.cross(up, east, new Cartesian3());
    const offsetEast = -cosP * Math.sin(state.currentHeading) * state.range;
    const offsetNorth = -cosP * Math.cos(state.currentHeading) * state.range;
    const offsetUp = -sinP * state.range;
    const dest = Cartesian3.clone(pivot, new Cartesian3());
    Cartesian3.add(dest, Cartesian3.multiplyByScalar(east, offsetEast, new Cartesian3()), dest);
    Cartesian3.add(dest, Cartesian3.multiplyByScalar(north, offsetNorth, new Cartesian3()), dest);
    Cartesian3.add(dest, Cartesian3.multiplyByScalar(up, offsetUp, new Cartesian3()), dest);

    const { hi } = limits();
    const carto = Cartographic.fromCartesian(dest);
    // 俯仰区间已由 pitchBoundsFor 按高度上下限求解，这里只做 O(1) 安全钳制；
    // 不在旋转热路径里逐帧采样地形，避免主线程抖动。
    const floor = Math.max(state.minAlt, MIN_GROUND_CLEARANCE);
    const heightNow = clamp(carto.height, floor, Math.max(floor, hi));
    if (Math.abs(heightNow - carto.height) > 0.01) {
      Cartesian3.fromRadians(carto.longitude, carto.latitude, heightNow, Ellipsoid.WGS84, dest);
    }
    camera.setView({
      destination: dest,
      orientation: { heading: state.currentHeading, pitch: state.currentPitch, roll: 0 },
      endTransform: Matrix4.IDENTITY,
    });
    scene.requestRender();
  };

  const tickOrbit = (now: number): void => {
    orbitRaf = 0;
    const state = orbit;
    if (!state) return;
    if (controller.enableInputs === false || (camera as unknown as { _currentFlight?: unknown })._currentFlight) {
      clearOrbit();
      return;
    }
    const dt = clamp((now - state.lastT) / 1000, 0.001, 0.05);
    state.lastT = now;

    if (!state.dragging && now >= state.holdUntil) {
      const speed = Math.hypot(state.vHeading, state.vPitch);
      if (speed > MIN_INERTIA_SPEED) {
        state.targetHeading += state.vHeading * dt;
        state.targetPitch += state.vPitch * dt;
        const decay = Math.exp(-dt / INERTIA_TAU);
        state.vHeading *= decay;
        state.vPitch *= decay;
      } else {
        state.vHeading = 0;
        state.vPitch = 0;
      }
    }

    const bounds = pitchBoundsFor(state.point, state.range, state.minAlt);
    state.targetPitch = clamp(state.targetPitch, bounds.minPitch, bounds.maxPitch);
    if (!state.dragging && now < state.holdUntil) {
      // 手柄持续输入期间直接跟随目标，保证操作明确且无残影
      state.currentHeading = state.targetHeading;
      state.currentPitch = state.targetPitch;
    } else {
      const alpha = 1 - Math.exp(-dt / ROTATE_TAU);
      state.currentHeading += angleDelta(state.targetHeading, state.currentHeading) * alpha;
      state.currentPitch += (state.targetPitch - state.currentPitch) * alpha;
    }
    writeOrbitCamera(state);

    const settled =
      !state.dragging &&
      now >= state.holdUntil &&
      Math.hypot(state.vHeading, state.vPitch) <= MIN_INERTIA_SPEED &&
      Math.abs(angleDelta(state.targetHeading, state.currentHeading)) < 1e-4 &&
      Math.abs(state.targetPitch - state.currentPitch) < 1e-4;
    if (settled) {
      orbit = null;
      return;
    }
    orbitRaf = requestAnimationFrame(tickOrbit);
  };

  const ensureOrbitRaf = (): void => {
    if (orbitRaf) return;
    orbitRaf = requestAnimationFrame(tickOrbit);
  };

  const beginOrbit = (
    pointerId: number | null,
    mode: 'rotate' | 'tilt',
    clientX: number,
    clientY: number
  ): OrbitState => {
    stopFlightBeforeInput();
    stopZoom();
    const { point, range } = resolvePivot(clientX, clientY);
    const { lo } = limits();
    const pivotAlt = Cartographic.fromCartesian(point).height;
    const currentAlt = camera.positionCartographic.height;
    const minAlt = Math.min(lo, Math.max(currentAlt, pivotAlt + MIN_GROUND_CLEARANCE));
    const bounds = pitchBoundsFor(point, range, minAlt);
    const currentPitch = clamp(camera.pitch, bounds.minPitch, bounds.maxPitch);
    const now = performance.now();
    const state: OrbitState = {
      point,
      range,
      minAlt,
      pointerId,
      mode,
      dragging: pointerId !== null,
      holdUntil: pointerId === null ? now + GAMEPAD_HOLD_MS : 0,
      targetHeading: camera.heading,
      targetPitch: currentPitch,
      currentHeading: camera.heading,
      currentPitch,
      vHeading: 0,
      vPitch: 0,
      lastT: now,
      lastMoveT: now,
    };
    orbit = state;
    cancelFlyToBox();
    ensureOrbitRaf();
    return state;
  };

  const applyOrbitDelta = (dx: number, dy: number, now: number): void => {
    const state = orbit;
    if (!state) return;
    const p = prefs();
    const sens = p.rotateSensitivity;
    const inv = p.invertY ? -1 : 1;
    let dH = 0;
    let dP = 0;
    if (state.mode === 'rotate') {
      // 与常见 3D 相机/触屏方向一致：右滑/右拖向右看（航向增大），上滑/上拖抬高视线（俯仰增大）
      dH = dx * ROTATE_RAD_PER_PX * sens;
      dP = -dy * ROTATE_RAD_PER_PX * sens * inv;
    } else {
      dP = -dy * TILT_RAD_PER_PX * sens * inv;
    }
    const bounds = pitchBoundsFor(state.point, state.range, state.minAlt);
    const beforePitch = state.targetPitch;
    state.targetHeading += dH;
    state.targetPitch = clamp(state.targetPitch + dP, bounds.minPitch, bounds.maxPitch);
    const appliedP = state.targetPitch - beforePitch;
    const dt = Math.max(0.008, (now - state.lastMoveT) / 1000);
    state.lastMoveT = now;
    const blend = 1 - Math.exp(-dt / 0.06);
    state.vHeading = clamp(state.vHeading + (dH / dt - state.vHeading) * blend, -MAX_INERTIA_SPEED, MAX_INERTIA_SPEED);
    state.vPitch = clamp(state.vPitch + (appliedP / dt - state.vPitch) * blend, -MAX_INERTIA_SPEED, MAX_INERTIA_SPEED);
  };

  const releaseOrbit = (): void => {
    const state = orbit;
    if (!state) return;
    const now = performance.now();
    state.dragging = false;
    state.pointerId = null;
    state.holdUntil = now;
    // 按住停顿后再松手不产生惯性，避免“松手后自己漂一段”
    if (now - state.lastMoveT > 90 || Math.hypot(state.vHeading, state.vPitch) < MIN_INERTIA_SPEED) {
      state.vHeading = 0;
      state.vPitch = 0;
    } else {
      // 松手惯性适度衰减，避免一次拖拽后滑出几十度
      state.vHeading *= INERTIA_RELEASE_SCALE;
      state.vPitch *= INERTIA_RELEASE_SCALE;
    }
    ensureOrbitRaf();
  };

  const rotateByPixels = (dx: number, dy: number): void => {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
    const now = performance.now();
    if (orbit?.dragging) return;
    if (controller.enableInputs === false) return;
    if (orbit && now - orbit.lastMoveT > 400) {
      // 手柄重新开始操作时按当前视角重新取环绕中心
      clearOrbit();
    }
    const state = orbit ?? beginOrbit(null, 'rotate', canvas.getBoundingClientRect().left + canvas.clientWidth / 2, canvas.getBoundingClientRect().top + canvas.clientHeight / 2);
    state.holdUntil = now + GAMEPAD_HOLD_MS;
    state.vHeading = 0;
    state.vPitch = 0;
    applyOrbitDelta(dx, dy, now);
    // 手柄属于持续可控输入：松开即停，不保留拖拽惯性，避免视角继续滑走
    state.vHeading = 0;
    state.vPitch = 0;
    state.currentHeading = state.targetHeading;
    state.lastMoveT = now;
    ensureOrbitRaf();
  };

  // ────────────────────────────── 平移 ──────────────────────────────
  const panByPixels = (dx: number, dy: number): void => {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
    if (controller.enableInputs === false) return;
    const h = Math.max(1, camera.positionCartographic.height);
    const canvasH = Math.max(1, canvas.clientHeight);
    const fovyRaw = (camera.frustum as unknown as { fovy?: number }).fovy;
    const fovy = typeof fovyRaw === 'number' && Number.isFinite(fovyRaw) ? fovyRaw : Math.PI / 3;
    const pitch = Math.max(PAN_PITCH_FLOOR, Math.abs(camera.pitch));
    const slant = h / Math.sin(pitch);
    const metersPerPixel = ((2 * slant * Math.tan(fovy / 2)) / canvasH) * prefs().panSensitivity;

    const normal = Ellipsoid.WGS84.geodeticSurfaceNormal(camera.position, new Cartesian3());
    const right = Cartesian3.normalize(Cartesian3.clone(camera.right, new Cartesian3()), new Cartesian3());
    const upDot = Cartesian3.dot(camera.up, normal);
    const upHoriz = Cartesian3.subtract(
      camera.up,
      Cartesian3.multiplyByScalar(normal, upDot, new Cartesian3()),
      new Cartesian3()
    );
    if (Cartesian3.magnitude(upHoriz) < 1e-6) {
      Cartesian3.clone(camera.direction, upHoriz);
    }
    Cartesian3.normalize(upHoriz, upHoriz);

    const delta = Cartesian3.add(
      Cartesian3.multiplyByScalar(right, -dx * metersPerPixel, new Cartesian3()),
      Cartesian3.multiplyByScalar(upHoriz, dy * metersPerPixel, new Cartesian3()),
      new Cartesian3()
    );
    const destination = Cartesian3.add(Cartesian3.clone(camera.position, new Cartesian3()), delta, new Cartesian3());
    camera.setView({
      destination,
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll },
      endTransform: Matrix4.IDENTITY,
    });
    scene.requestRender();
  };

  // ────────────────────────────── 指针手势统一状态机 ──────────────────────────────
  const pointers = new Map<number, PointerInfo>();
  let pending: { id: number; x: number; y: number; button: number; shift: boolean; ctrl: boolean; alt: boolean } | null = null;
  let gesture: 'orbit' | 'pan' | 'zoom' | 'tilt' | null = null;
  let gesturePointerId: number | null = null;
  let gestureLastX = 0;
  let gestureLastY = 0;
  let prevCursor = '';
  let pinch: {
    id1: number;
    id2: number;
    dist0: number;
    midX: number;
    midY: number;
    startHeight: number;
  } | null = null;

  const setDraggingCursor = (cursor: string): void => {
    if (!prevCursor) prevCursor = canvas.style.cursor;
    canvas.style.cursor = cursor;
  };

  const restoreCursor = (): void => {
    if (!prevCursor) return;
    canvas.style.cursor = prevCursor;
    prevCursor = '';
  };

  const capturePointer = (id: number): void => {
    try {
      if (!canvas.hasPointerCapture(id)) canvas.setPointerCapture(id);
    } catch {
      /* ignore */
    }
  };
  void capturePointer;

  const releasePointer = (id: number): void => {
    try {
      if (canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    } catch {
      /* ignore */
    }
  };

  const beginPinch = (): void => {
    const touchEntries = [...pointers.entries()].filter(([, p]) => p.type === 'touch');
    if (touchEntries.length < 2) return;
    const [first, second] = touchEntries.slice(0, 2);
    pinch = {
      id1: first[0],
      id2: second[0],
      dist0: Math.max(12, Math.hypot(first[1].x - second[1].x, first[1].y - second[1].y)),
      midX: (first[1].x + second[1].x) / 2,
      midY: (first[1].y + second[1].y) / 2,
      startHeight: zoomTarget ?? height(),
    };
    clearOrbit();
    stopZoom();
    stopFlightBeforeInput();
    gesture = null;
    pending = null;
    restoreCursor();
  };

  const endPinch = (): void => {
    pinch = null;
    if (gesture) gesture = null;
    restoreCursor();
  };

  const dropPointers = (): void => {
    for (const id of pointers.keys()) releasePointer(id);
    pointers.clear();
    pending = null;
    gesture = null;
    gesturePointerId = null;
    pinch = null;
    restoreCursor();
  };

  const cancelActiveGesture = (): void => {
    if (orbit && orbit.dragging) {
      releaseOrbit();
    }
    gesture = null;
    gesturePointerId = null;
    pending = null;
    pinch = null;
    restoreCursor();
  };

  const onPointerDown = (event: PointerEvent): void => {
    pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      type: event.pointerType || 'mouse',
      button: event.button,
    });
    if (controller.enableInputs === false) return;

    if ((event.pointerType || 'mouse') === 'touch' && pointers.size >= 2) {
      for (const id of pointers.keys()) capturePointer(id);
      beginPinch();
      return;
    }
    if (pinch || gesture) return;
    pending = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      button: event.button,
      shift: event.shiftKey,
      ctrl: event.ctrlKey,
      alt: event.altKey,
    };
  };

  const beginGestureFromPending = (event: PointerEvent, p: NonNullable<typeof pending>): void => {
    const type = event.pointerType || 'mouse';
    if (type === 'touch') capturePointer(p.id);
    if (type === 'touch') {
      stopFlightBeforeInput();
      stopZoom();
      // 单指拖拽：绕屏幕中心旋转
      beginOrbit(p.id, 'rotate', p.x, p.y);
      gesture = 'orbit';
      gesturePointerId = p.id;
      setDraggingCursor('grabbing');
      return;
    }
    if (p.button === 2) {
      stopFlightBeforeInput();
      cancelOrbitMotion();
      gesture = 'zoom';
      gesturePointerId = p.id;
      setDraggingCursor('ns-resize');
      return;
    }
    if (p.button === 1 || (p.button === 0 && p.ctrl)) {
      stopFlightBeforeInput();
      stopZoom();
      beginOrbit(p.id, 'tilt', p.x, p.y);
      gesture = 'tilt';
      gesturePointerId = p.id;
      setDraggingCursor('grabbing');
      return;
    }
    if (p.button !== 0) return;
    if (p.shift) {
      stopFlightBeforeInput();
      cancelOrbitMotion();
      gesture = 'pan';
      gesturePointerId = p.id;
      setDraggingCursor('grabbing');
      return;
    }
    stopFlightBeforeInput();
    stopZoom();
    beginOrbit(p.id, 'rotate', p.x, p.y);
    gesture = 'orbit';
    gesturePointerId = p.id;
    setDraggingCursor('grabbing');
  };

  const onPointerMove = (event: PointerEvent): void => {
    const info = pointers.get(event.pointerId);
    if (info) {
      info.x = event.clientX;
      info.y = event.clientY;
    }
    if (controller.enableInputs === false) {
      if (gesture || pinch || pending) cancelActiveGesture();
      return;
    }

    if (pinch) {
      const a = pointers.get(pinch.id1);
      const b = pointers.get(pinch.id2);
      if (!a || !b) return;
      const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const p = prefs();
      const ratio = dist / pinch.dist0;
      const { lo, hi } = limits();
      const startH = pinch.startHeight;
      const desired = startH / Math.pow(Math.max(0.05, ratio), p.zoomSensitivity);
      zoomTarget = clamp(desired, lo, hi);
      stopFlightBeforeInput();
      startZoom();

      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const dx = midX - pinch.midX;
      const dy = midY - pinch.midY;
      if (dx || dy) panByPixels(dx, dy);
      pinch.midX = midX;
      pinch.midY = midY;
      return;
    }

    if (!gesture && pending && pending.id === event.pointerId) {
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < 2) return;
      const p = pending;
      pending = null;
      beginGestureFromPending(event, p);
      const now = performance.now();
      const dx0 = event.clientX - p.x;
      const dy0 = event.clientY - p.y;
      if (gesture === 'orbit' || gesture === 'tilt') {
        if (orbit) applyOrbitDelta(dx0, dy0, now);
      } else if (gesture === 'pan') {
        panByPixels(dx0, dy0);
      } else if (gesture === 'zoom' && dy0) {
        zoomByFactor(Math.exp(dy0 * DRAG_ZOOM_K * prefs().zoomSensitivity));
      }
      gestureLastX = event.clientX;
      gestureLastY = event.clientY;
      return;
    }

    if (!gesture || event.pointerId !== gesturePointerId) return;
    const dx = event.clientX - gestureLastX;
    const dy = event.clientY - gestureLastY;
    gestureLastX = event.clientX;
    gestureLastY = event.clientY;
    if (!dx && !dy) return;
    if (gesture === 'orbit' || gesture === 'tilt') {
      if (orbit) applyOrbitDelta(dx, dy, performance.now());
    } else if (gesture === 'pan') {
      panByPixels(dx, dy);
    } else if (gesture === 'zoom') {
      zoomByFactor(Math.exp(dy * DRAG_ZOOM_K * prefs().zoomSensitivity));
    }
  };

  const onPointerUp = (event: PointerEvent): void => {
    pointers.delete(event.pointerId);
    releasePointer(event.pointerId);
    if (pinch) {
      if (event.pointerId === pinch.id1 || event.pointerId === pinch.id2) {
        const remaining = [...pointers.entries()].find(([, item]) => item.type === 'touch');
        endPinch();
        if (remaining && controller.enableInputs !== false) {
          gestureLastX = remaining[1].x;
          gestureLastY = remaining[1].y;
          beginOrbit(remaining[0], 'rotate', remaining[1].x, remaining[1].y);
          gesture = 'orbit';
          gesturePointerId = remaining[0];
          setDraggingCursor('grabbing');
        }
      }
      return;
    }
    if (pending && pending.id === event.pointerId) {
      pending = null;
      return;
    }
    if (gesture && event.pointerId === gesturePointerId) {
      if (gesture === 'orbit' || gesture === 'tilt') releaseOrbit();
      gesture = null;
      gesturePointerId = null;
      restoreCursor();
    }
  };

  const onPointerCancel = (event: PointerEvent): void => {
    pointers.delete(event.pointerId);
    releasePointer(event.pointerId);
    if (pinch) {
      endPinch();
      return;
    }
    if (pending && pending.id === event.pointerId) {
      pending = null;
      return;
    }
    if (gesture && event.pointerId === gesturePointerId) {
      if (gesture === 'orbit' || gesture === 'tilt') {
        clearOrbit();
      }
      gesture = null;
      gesturePointerId = null;
      restoreCursor();
    }
  };

  const onContextMenu = (event: Event): void => event.preventDefault();

  const cancel = (): void => {
    stopZoom();
    clearOrbit();
    dropPointers();
  };

  const dispose = (): void => {
    cancel();
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerCancel, true);
    canvas.removeEventListener('contextmenu', onContextMenu);
  };

  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
  canvas.addEventListener('contextmenu', onContextMenu);

  return {
    zoomByHeight(delta) {
      zoomByHeight(delta);
    },
    panByPixels(dx, dy) {
      if (controller.enableInputs === false) return;
      stopFlightBeforeInput();
      cancelOrbitMotion();
      panByPixels(dx, dy);
    },
    rotateByPixels(dx, dy) {
      rotateByPixels(dx, dy);
    },
    cancel,
    isInteracting() {
      return Boolean(
        pending ||
          gesture ||
          pinch ||
          orbit ||
          zoomRaf ||
          (camera as unknown as { _currentFlight?: unknown })._currentFlight
      );
    },
    dispose,
  };
}
