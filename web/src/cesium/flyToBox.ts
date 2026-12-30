import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  Math as CesiumMath,
  Matrix4,
  type Viewer,
} from 'cesium';

export interface FlyToBoxOptions {
  /** 取景余量，1.06 = 四周留 6% */
  margin?: number;
  duration?: number;
  minRange?: number;
  /** 可选：覆盖终点的俯仰角（弧度）；不传则保持当前俯仰 */
  pitch?: number;
  /** 可选：覆盖终点的航向角（弧度）；不传则保持当前航向 */
  heading?: number;
}

const scratchUp = new Cartesian3();
const scratchEast = new Cartesian3();
const scratchNorth = new Cartesian3();
const scratchDest = new Cartesian3();
const scratchOffset = new Cartesian3();

/** 当前正在播放的定位动画的取消入口（同一时刻只允许一个） */
let activeCancel: (() => void) | null = null;
let onStartHook: (() => void) | null = null;

/** 注册定位飞行开始前的清理回调（相机控制器据此中止滚轮缓动/旋转惯性） */
export function setFlyToBoxStartHook(hook: (() => void) | null): void {
  onStartHook = hook;
}

/** 中断进行中的定位飞行（滚轮缩放、按下拖拽、重新定位时调用） */
export function cancelFlyToBox(): void {
  const cancel = activeCancel;
  activeCancel = null;
  cancel?.();
}

/** 视口较短一侧的半视角（弧度），竖屏手机也按窄边取景 */
function halfFov(viewer: Viewer): number {
  const canvas = viewer.scene.canvas;
  const aspect = (canvas.clientWidth || 1280) / Math.max(1, canvas.clientHeight || 800);
  const frustum = viewer.camera.frustum as { fov?: number };
  const fov = frustum.fov ?? CesiumMath.toRadians(60);
  const hHalf = aspect >= 1 ? fov / 2 : Math.atan(Math.tan(fov / 2) * aspect);
  const vHalf = aspect >= 1 ? Math.atan(Math.tan(fov / 2) / aspect) : fov / 2;
  return Math.max(0.12, Math.min(hHalf, vHalf));
}

/**
 * 平移到包围盒中心并拉近（走近式定位），全程保持进入时的航向与俯角。
 *
 * 与旧版的区别：不再旋转到「正南俯瞰」的固定机位，也不做高度弧线。
 * 相机沿当前视线方向的反方向平移到目标上方，距离按包围盒自适应收缩，
 * 因此 heading / pitch / roll 在动画前后完全一致，只有位置与高度变化。
 *
 * 取舍：俯角固定时背立面可能看不全，这里不自动转向补救，保持用户角度。
 */
export function flyToBox(
  viewer: Viewer,
  center: Cartesian3,
  radius: number,
  options: FlyToBoxOptions = {}
): void {
  const camera = viewer.camera;
  // 先锁定视角：默认保持当前 heading / pitch / roll；调用方可显式指定俯仰/航向
  const heading = options.heading ?? camera.heading;
  const pitch = options.pitch ?? camera.pitch;
  const roll = camera.roll;
  const margin = options.margin ?? 1.06;
  const minRange = options.minRange ?? 24;
  const r = Math.max(radius, 1);
  let range = Math.max((r / Math.sin(halfFov(viewer))) * margin, minRange);

  // Cesium 每帧会把相机高度钳到「地形高度 + minimumZoomDistance」。
  // 俯角不可改，只能靠调整距离保证相机落在地面以上；满足不了才继续拉远。
  const centerCarto = Ellipsoid.WGS84.cartesianToCartographic(center) as Cartographic;
  const ground = viewer.scene.globe.getHeight(centerCarto);
  const collisionMin = viewer.scene.screenSpaceCameraController.minimumZoomDistance;
  if (typeof ground === 'number' && Number.isFinite(ground)) {
    const floor = ground + collisionMin + 2;
    const sinAbs = Math.sin(Math.abs(pitch));
    if (sinAbs > 0.05 && floor > centerCarto.height) {
      const needed = (floor - centerCarto.height) / sinAbs;
      if (Number.isFinite(needed) && needed > range) range = needed;
    }
  }

  const up = Ellipsoid.WGS84.geodeticSurfaceNormal(center, scratchUp);
  const east = Cartesian3.normalize(
    Cartesian3.cross(Cartesian3.UNIT_Z, up, scratchEast),
    scratchEast
  );
  const north = Cartesian3.cross(up, east, scratchNorth);

  // 相机 → 目标的方向矢量（ENU）：heading 为绕法线顺时针，pitch 负值向下
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const dest = Cartesian3.clone(center, new Cartesian3());
  Cartesian3.add(
    dest,
    Cartesian3.multiplyByScalar(east, -cosP * Math.sin(heading) * range, scratchOffset),
    dest
  );
  Cartesian3.add(
    dest,
    Cartesian3.multiplyByScalar(north, -cosP * Math.cos(heading) * range, scratchOffset),
    dest
  );
  Cartesian3.add(
    dest,
    Cartesian3.multiplyByScalar(up, -sinP * range, scratchOffset),
    dest
  );

  onStartHook?.();
  cancelFlyToBox();
  // 取消可能还在进行的 Cesium 自带飞行（例如总览入场），避免两套动画打架
  camera.cancelFlight();

  const orientation = { heading, pitch, roll };
  const duration = Math.max(0, options.duration ?? 1.15) * 1000;
  if (duration <= 0) {
    // endTransform 显式给单位矩阵：相机若被别处留了局部坐标系，位姿会整体偏移
    camera.setView({ destination: dest, orientation, endTransform: Matrix4.IDENTITY });
    viewer.scene.requestRender();
    return;
  }

  const start = Cartesian3.clone(camera.positionWC, new Cartesian3());

  let frame = 0;
  const abort = () => {
    cancelAnimationFrame(frame);
    if (activeCancel === abort) activeCancel = null;
  };
  activeCancel = abort;

  const t0 = performance.now();
  const step = () => {
    if (activeCancel !== abort) return;
    const raw = Math.min(1, (performance.now() - t0) / duration);
    const t = raw < 0.5 ? 2 * raw * raw : 1 - 2 * (1 - raw) * (1 - raw);
    // 直线平移（不走高度弧线）：视线方向全程不变，观感就是「走近」
    Cartesian3.lerp(start, dest, t, scratchDest);
    camera.setView({
      destination: scratchDest,
      orientation,
      endTransform: Matrix4.IDENTITY,
    });
    if (raw < 1) {
      frame = requestAnimationFrame(step);
    } else {
      camera.setView({ destination: dest, orientation, endTransform: Matrix4.IDENTITY });
      viewer.scene.requestRender();
      abort();
    }
  };
  frame = requestAnimationFrame(step);
}

/** 包围盒角点的包围球（中心为 AABB 中心，半径取角点最远距离） */
export function boxFromCorners(points: Cartesian3[]): { center: Cartesian3; radius: number } | null {
  if (!points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
  }
  const center = new Cartesian3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
  let radius = 0;
  for (const p of points) radius = Math.max(radius, Cartesian3.distance(p, center));
  if (!Number.isFinite(radius) || radius <= 0) return null;
  return { center, radius };
}
