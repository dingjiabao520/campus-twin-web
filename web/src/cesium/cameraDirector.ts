import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Cartographic,
  defined,
  EasingFunction,
  Ellipsoid,
  HeadingPitchRange,
  Math as CesiumMath,
  Matrix4,
  Rectangle,
  type Viewer,
} from 'cesium';
import { terrainBaseElevation } from './terrain';
import type { CampusFrame } from './projection';

export type ViewKey = 'overview' | 'south' | 'teach' | 'top';

interface ViewPreset {
  position: [number, number, number];
  target: [number, number, number];
}

export interface GeoBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** 教学区取景中心（frame 局部坐标） */
export interface ViewFocus {
  x: number;
  y: number;
}

/** 南门中心（frame 局部坐标）及场地模型垂直偏移 */
export interface SouthGateFocus extends ViewFocus {
  zOffset?: number;
}

const M_PER_DEG_LAT = 110574;
/** 总览取景留边系数（1 = 贴边，越大越远） */
const OVERVIEW_MARGIN = 1.06;
/**
 * 校区总览 / 初始进入视角：镜头位于一期校园正上方垂直俯视（-90°），
 * 取景距离按视口宽高比算出刚好框住校园范围，竖屏自动退远。
 */
const OVERVIEW_PITCH = -90;
/** 相机高度下限（米）：约 110 m 只能看到单栋体量，进不到楼内（南门近景例外） */
const MIN_HEIGHT = 110;
/** 教学区视角：对 A-1/A-2 教学组团取景的俯角、包围尺度（米）与留边 */
const TEACH_PITCH_DEG = 50;
const TEACH_SPAN_WIDTH = 224;
const TEACH_SPAN_HEIGHT = 200;
const TEACH_MARGIN = 1.03;
const TEACH_TARGET_Z = 14;
/** 云端位姿未就绪时的教学组团中心（A-1/A-2 已校准落点的中点） */
const TEACH_FALLBACK_FOCUS: ViewFocus = { x: 446.7, y: 765.2 };
/** 南门视角：正对 B-17 大门近景（校名景石 + 两侧门楼 + 门区道路）的俯角与横向取景宽度 */
const SOUTH_PITCH_DEG = 15.5;
const SOUTH_SPAN_WIDTH = 84;
/** 南门目标点相对场坪的高度：大门真实地坪低于场坪基准（B17 场地标高 221m） */
const SOUTH_TARGET_Z = -6;
const SOUTH_FALLBACK_FOCUS: SouthGateFocus = { x: 839.7, y: 447.7 };
/** 南门近景相机贴地时的最低高度（相对场坪），低于通用 110m 下限 */
const SOUTH_MIN_HEIGHT = 14;
/** 低空下限只对南门周边生效，避免离开南门后仍可贴地穿楼 */
const SOUTH_LOW_ZONE_RADIUS = 260;
/**
 * 交给 Cesium 的「离地最小高度」。
 * Cesium 每帧会把相机高度钳到「地形高度 + minimumZoomDistance」，
 * 若这里放校园浏览下限（110 + 场坪 ≈ 320 m），俯视时近距离取景会被强行顶高，
 * 定位落点就会跑到画面下方。这里只保留一个防穿地的小值，
 * 校园的整体缩放范围仍由 CameraDirector 自己的 minHeight/maxHeight 约束。
 */
const MIN_COLLISION_HEIGHT = 12;
/** 相机高度上限相对总览高度的倍数：刚好看全校园再多一点 */
const MAX_HEIGHT_RATIO = 1.28;
/** 视线中心允许越出一期范围的比例，避免被拖走后找不到校园 */
const CLAMP_PAD = 0.35;
/** 边界回推的连续收敛速率（1/s）：越界后按指数逼近边界，不跳变、不粘滞 */
const CLAMP_RATE = 9;
/** 跟随目标发生大跳变（切换选中对象/复位）时的追赶时间常数（秒） */
const FOLLOW_GLIDE_TAU = 0.22;
/** 单帧位移不超过该值视为连续移动（拖拽/校准），直接 1:1 跟随无延迟 */
const FOLLOW_DIRECT_STEP = 2.5;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/**
 * 视角导演：预设立场由「一期总平面范围 + BIM 所在楼位」的包围盒推导。
 * 总览按视口宽高比算出刚好框住校园的距离（竖屏手机自动退远，不横向裁切），
 * 并对用户操作施加校园尺度的最小/最大距离与中心范围约束。
 */
export class CameraDirector {
  private readonly presets: Record<Exclude<ViewKey, 'overview'>, ViewPreset>;
  private teachFocusProvider: (() => ViewFocus | null) | null = null;
  private southGateFocusProvider: (() => SouthGateFocus | null) | null = null;
  private readonly overviewSphere: BoundingSphere;
  /** 一期范围的实际东西 / 南北尺度（米），总览按宽向取景 */
  private readonly spanWidth: number;
  private readonly spanHeight: number;
  /** 视线中心允许活动的范围（校园时为一期范围四周外扩；对外通道打开时临时扩大） */
  private limitRect: Rectangle;
  private minHeight = MIN_HEIGHT;
  private maxHeight = 1600;
  /** 只看校园时的最大高度（对外通道关闭后恢复用） */
  private campusMaxHeight = 1600;
  /** 校园浏览的视线中心钳制范围（对外通道关闭后恢复用） */
  private readonly baseLimitRect: Rectangle;
  /** 同上，经纬度（度）版本，便于与路线外接范围的度值比较 */
  private readonly baseBounds: GeoBounds;
  /** 当前是否处于「对外通道」大范围视图（放宽最大高度与中心范围） */
  private routeView = false;
  /** 地形场坪高程：相机的绝对高度约束要叠加这个基准 */
  private readonly base = terrainBaseElevation();
  /** 视线中心落点求交的初始水平面（校园中心、场坪高度） */
  private readonly groundOrigin: Cartesian3;
  private readonly groundNormal: Cartesian3;
  private suppressing = false;
  private constrainRaf = 0;
  private constrainLast = 0;
  private flightDrive = 0;
  private flightDriving = false;
  private followEnabled = false;
  private followTargetProvider: (() => Cartesian3 | null) | null = null;
  private followRaf = 0;
  private followPrevTarget: Cartesian3 | null = null;
  private followLag = new Cartesian3(0, 0, 0);
  private followLastT = 0;

  constructor(
    private readonly viewer: Viewer,
    private readonly frame: CampusFrame,
    bounds: GeoBounds
  ) {
    const { origin } = frame;
    const mPerLng = 111320 * Math.cos(CesiumMath.toRadians(origin.lat));
    const cx = ((bounds.west + bounds.east) / 2 - origin.lng) * mPerLng;
    const cy = ((bounds.south + bounds.north) / 2 - origin.lat) * M_PER_DEG_LAT;
    const w = (bounds.east - bounds.west) * mPerLng;
    const h = (bounds.north - bounds.south) * M_PER_DEG_LAT;
    const span = Math.max(w, h, 120);

    this.presets = {
      // 南门与教学区在 flyTo 时按当前视口宽高比实时计算（窄屏自动退远），这里仅保留静态正俯视
      south: {
        position: [SOUTH_FALLBACK_FOCUS.x, SOUTH_FALLBACK_FOCUS.y - 70, 14],
        target: [SOUTH_FALLBACK_FOCUS.x, SOUTH_FALLBACK_FOCUS.y, SOUTH_TARGET_Z],
      },
      teach: {
        position: [TEACH_FALLBACK_FOCUS.x, TEACH_FALLBACK_FOCUS.y - 140, 183],
        target: [TEACH_FALLBACK_FOCUS.x, TEACH_FALLBACK_FOCUS.y, TEACH_TARGET_Z],
      },
      top: {
        position: [cx, cy - 0.01, span * 1.15],
        target: [cx, cy, 0],
      },
    };

    // 总览包围球：一期总平面范围（叠层矩形）的对角线球，抬到地形场坪高度
    const rect = Rectangle.fromDegrees(bounds.west, bounds.south, bounds.east, bounds.north);
    this.overviewSphere = BoundingSphere.fromRectangle3D(rect, Ellipsoid.WGS84, this.base);
    this.spanWidth = w;
    this.spanHeight = h;
    const centerLng = (bounds.west + bounds.east) / 2;
    const centerLat = (bounds.south + bounds.north) / 2;
    this.groundOrigin = Cartesian3.fromDegrees(centerLng, centerLat, this.base);
    this.groundNormal = Ellipsoid.WGS84.geodeticSurfaceNormal(this.groundOrigin, new Cartesian3());
    this.minHeight = MIN_HEIGHT + this.base;
    this.maxHeight = 1600 + this.base;

    // 中心钳制范围：一期范围外扩 35%
    const padLng = (bounds.east - bounds.west) * CLAMP_PAD;
    const padLat = (bounds.north - bounds.south) * CLAMP_PAD;
    this.baseBounds = {
      west: bounds.west - padLng,
      east: bounds.east + padLng,
      south: bounds.south - padLat,
      north: bounds.north + padLat,
    };
    this.limitRect = Rectangle.fromDegrees(
      this.baseBounds.west,
      this.baseBounds.south,
      this.baseBounds.east,
      this.baseBounds.north
    );
    this.baseLimitRect = this.limitRect.clone();

    viewer.camera.changed.addEventListener(() => {
      if (this.suppressing) return;
      this.requestConstrain();
    });
  }

  /**
   * 场景开启了 requestRenderMode（静止不重绘），而 Cesium 的相机飞行动画依赖逐帧渲染推进。
   * 空闲状态下启动飞机会卡在起点，这里在飞行期间用 rAF 主动请求渲染，动画结束自动停止。
   */
  private driveFlight(durationSec: number): void {
    this.flightDrive += 1;
    if (this.flightDriving) return;
    this.flightDriving = true;
    const startedAt = performance.now();
    const limitMs = Math.max(0, durationSec) * 1000 + 2500;
    const tick = () => {
      this.viewer.scene.requestRender();
      const flying = Boolean(
        (this.viewer.camera as unknown as { _currentFlight?: unknown })._currentFlight
      );
      if (flying && performance.now() - startedAt < limitMs) {
        requestAnimationFrame(tick);
      } else {
        this.flightDriving = false;
        this.viewer.scene.requestRender();
      }
    };
    requestAnimationFrame(tick);
  }

  /** 注册教学区取景中心提供者（云端校准后的 A-1/A-2 位姿中点） */
  setTeachFocusProvider(provider: (() => ViewFocus | null) | null): void {
    this.teachFocusProvider = provider;
  }

  /** 注册南门中心提供者（场地模型位姿 + B17 大门场地落点） */
  setSouthGateFocusProvider(provider: (() => SouthGateFocus | null) | null): void {
    this.southGateFocusProvider = provider;
  }

  /** 当前视口下相机水平/垂直半视角（弧度） */
  private fovHalves(): { hHalf: number; vHalf: number } {
    const canvas = this.viewer.scene.canvas;
    // 首屏在布局完成前调用时 canvas 可能为 0，退回窗口尺寸，避免算出无穷远
    const width = Math.max(1, canvas.clientWidth || window.innerWidth || 1280);
    const height = Math.max(1, canvas.clientHeight || window.innerHeight || 800);
    const aspect = width / height;
    const frustum = this.viewer.camera.frustum;
    const fov = ('fov' in frustum ? frustum.fov : undefined) ?? CesiumMath.toRadians(60);
    // Cesium 的 PerspectiveFrustum.fov：宽屏时当水平视场，竖屏时当垂直视场
    return {
      hHalf: aspect >= 1 ? fov / 2 : Math.atan(Math.tan(fov / 2) * aspect),
      vHalf: aspect >= 1 ? Math.atan(Math.tan(fov / 2) / aspect) : fov / 2,
    };
  }

  /** 南门/教学区预设在每次飞行时按当前视口与最新校准位姿实时计算 */
  private presetFor(key: Exclude<ViewKey, 'overview'>): ViewPreset {
    if (key === 'top') return this.presets.top;
    if (key === 'south') {
      const focus = this.southGateFocusProvider?.() ?? SOUTH_FALLBACK_FOCUS;
      const pitch = CesiumMath.toRadians(SOUTH_PITCH_DEG);
      const range = SOUTH_SPAN_WIDTH / 2 / Math.tan(this.fovHalves().hHalf);
      const targetZ = SOUTH_TARGET_Z + (focus.zOffset ?? 0);
      return {
        position: [
          focus.x,
          focus.y - range * Math.cos(pitch),
          targetZ + range * Math.sin(pitch),
        ],
        target: [focus.x, focus.y, targetZ],
      };
    }
    const center = this.teachFocusProvider?.() ?? TEACH_FALLBACK_FOCUS;
    const pitch = CesiumMath.toRadians(TEACH_PITCH_DEG);
    const { hHalf, vHalf } = this.fovHalves();
    // 横向按教学组团东西宽度取景；纵向按南北进深在俯角下的投影取景（竖屏自动退远）
    const widthRange = TEACH_SPAN_WIDTH / 2 / Math.tan(hHalf);
    const heightRange = ((TEACH_SPAN_HEIGHT / 2) * Math.sin(pitch)) / Math.tan(vHalf);
    const range = Math.max(widthRange, heightRange) * TEACH_MARGIN;
    return {
      position: [
        center.x,
        center.y - range * Math.cos(pitch),
        TEACH_TARGET_Z + range * Math.sin(pitch),
      ],
      target: [center.x, center.y, TEACH_TARGET_Z],
    };
  }

  /** 当前允许的最低相机高度：南门近景在门区附近放宽，离开门区恢复通用下限 */
  private floorHeight(): number {
    const carto = this.viewer.camera.positionCartographic;
    if (carto.height >= this.minHeight) return this.minHeight;
    const gate = this.southGateFocusProvider?.() ?? SOUTH_FALLBACK_FOCUS;
    const { origin } = this.frame;
    const mPerLng = 111320 * Math.cos(CesiumMath.toRadians(origin.lat));
    const x = (CesiumMath.toDegrees(carto.longitude) - origin.lng) * mPerLng;
    const y = (CesiumMath.toDegrees(carto.latitude) - origin.lat) * M_PER_DEG_LAT;
    const nearGate = Math.hypot(x - gate.x, y - gate.y) <= SOUTH_LOW_ZONE_RADIUS;
    return nearGate ? this.base + SOUTH_MIN_HEIGHT : this.minHeight;
  }

  flyTo(key: ViewKey, duration = 1.6): void {
    if (key === 'overview') {
      // 距离自己算：Cesium 的自动取景只看 fov、不看视口宽高比，竖屏会横向裁切
      const range = this.overviewRange();
      this.viewer.camera.flyToBoundingSphere(this.overviewSphere, {
        offset: new HeadingPitchRange(0, CesiumMath.toRadians(OVERVIEW_PITCH), range),
        duration,
        easingFunction: EasingFunction.QUADRATIC_IN_OUT,
        complete: () => {
          this.applyHeightLimits();
          this.requestConstrain();
        },
      });
      if (duration <= 0) this.applyHeightLimits();
      else this.driveFlight(duration);
      return;
    }

    const { position, target } = this.presetFor(key);
    const dx = target[0] - position[0];
    const dy = target[1] - position[1];
    const dz = target[2] - position[2];
    const horizontal = Math.sqrt(dx * dx + dy * dy);

    this.viewer.camera.flyTo({
      destination: this.frame.point(...position),
      orientation: {
        heading: Math.atan2(dx, dy),
        pitch: Math.atan2(dz, Math.max(0.0001, horizontal)),
        roll: 0,
      },
      duration,
      easingFunction: EasingFunction.QUADRATIC_IN_OUT,
      complete: () => this.requestConstrain(),
    });
    if (duration > 0) this.driveFlight(duration);
  }

  /**
   * 按钮缩放：沿视线方向推进，但高度夹在 [minHeight, maxHeight]，
   * 避免把镜头拉出校园或贴进单栋楼里。
   */
  zoom(delta: number): void {
    const camera = this.viewer.camera;
    const height = camera.positionCartographic.height;
    const next = clamp(height - delta, this.floorHeight(), this.maxHeight);
    const dh = next - height;
    if (Math.abs(dh) < 1) return;

    // 视线与水平面的夹角决定推进距离：俯角越小，同样的高度变化需要移动更远。
    // 沿视线前进 d 米会下降 d*sin|pitch|，所以 d = -dh / sin|pitch|
    const sinPitch = Math.max(0.35, Math.abs(Math.sin(camera.pitch)));
    const distance = -dh / sinPitch;
    if (distance > 0) camera.moveForward(distance);
    else camera.moveBackward(-distance);
  }

  /** 按视口宽高比计算刚好框住一期范围的距离，保证竖屏也不横向裁切 */
  private overviewRange(): number {
    return this.rangeForSpan(this.spanWidth, this.spanHeight);
  }

  /** 给定东西/南北尺度（米），按当前视口宽高比算并留边系数 */
  private rangeForSpan(spanWidth: number, spanHeight: number): number {
    const { hHalf, vHalf } = this.fovHalves();
    const pitch = Math.abs(CesiumMath.toRadians(OVERVIEW_PITCH));
    // 横向：东西向半幅 / tan(水平半视角)；纵向：南北向半幅在俯视下的投影 / tan(垂直半视角)
    const widthRange = spanWidth / 2 / Math.tan(hHalf);
    const heightRange = (spanHeight / 2) * Math.sin(pitch) / Math.tan(vHalf);
    return Math.max(widthRange, heightRange, MIN_HEIGHT) * OVERVIEW_MARGIN;
  }

  /** 总览取景完成后按理论高度定死最小/最大距离 */
  private applyHeightLimits(): void {
    const height =
      this.overviewRange() * Math.sin(Math.abs(CesiumMath.toRadians(OVERVIEW_PITCH))) + this.base;
    if (!Number.isFinite(height) || height < this.base + 50) return;
    this.campusMaxHeight = Math.max(height * MAX_HEIGHT_RATIO, this.base + MIN_HEIGHT * 4);
    this.maxHeight = this.routeView ? Math.max(this.campusMaxHeight, this.maxHeight) : this.campusMaxHeight;

    const controller = this.viewer.scene.screenSpaceCameraController;
    controller.minimumZoomDistance = MIN_COLLISION_HEIGHT;
    controller.maximumZoomDistance = this.maxHeight;
  }

  /**
   * 打开「对外通道」图层：放宽相机最大缩放高度与中心钳制范围到路线外接矩形，
   * 并飞到一个能看全所有对外通道的视角（否则 14–18km 的通道大部分在校园取景范围外）。
   */
  enableRouteView(bounds: GeoBounds, duration = 1.5): void {
    const padLng = (bounds.east - bounds.west) * 0.12;
    const padLat = (bounds.north - bounds.south) * 0.12;
    const west = Math.min(bounds.west - padLng, this.baseBounds.west);
    const east = Math.max(bounds.east + padLng, this.baseBounds.east);
    const south = Math.min(bounds.south - padLat, this.baseBounds.south);
    const north = Math.max(bounds.north + padLat, this.baseBounds.north);
    this.routeView = true;
    this.limitRect = Rectangle.fromDegrees(west, south, east, north);

    const mPerLng = 111320 * Math.cos(CesiumMath.toRadians(this.frame.origin.lat));
    const spanW = (east - west) * mPerLng;
    const spanH = (north - south) * M_PER_DEG_LAT;
    const range = this.rangeForSpan(spanW, spanH);
    const height = range * Math.sin(Math.abs(CesiumMath.toRadians(OVERVIEW_PITCH))) + this.base;
    if (Number.isFinite(height) && height > this.maxHeight) {
      this.maxHeight = height;
      this.viewer.scene.screenSpaceCameraController.maximumZoomDistance = this.maxHeight;
    }

    const sphere = BoundingSphere.fromRectangle3D(
      Rectangle.fromDegrees(bounds.west, bounds.south, bounds.east, bounds.north),
      Ellipsoid.WGS84,
      this.base
    );
    this.viewer.camera.flyToBoundingSphere(sphere, {
      offset: new HeadingPitchRange(0, CesiumMath.toRadians(OVERVIEW_PITCH), range),
      duration,
      easingFunction: EasingFunction.QUADRATIC_IN_OUT,
      complete: () => this.requestConstrain(),
    });
    if (duration > 0) this.driveFlight(duration);
  }

  /** 关闭「对外通道」图层：恢复校园取景的缩放上限与中心范围，并回到总览 */
  disableRouteView(duration = 1.2): void {
    if (!this.routeView) return;
    this.routeView = false;
    this.limitRect = this.baseLimitRect.clone();
    this.maxHeight = this.campusMaxHeight;
    this.viewer.scene.screenSpaceCameraController.maximumZoomDistance = this.maxHeight;
    this.flyTo('overview', duration);
  }

  /** 校园浏览用的缩放高度区间（绝对高度，米），供滚轮/按钮软收敛使用 */
  heightLimits(): { lo: number; hi: number } {
    return { lo: this.floorHeight(), hi: this.maxHeight };
  }

  /** 相机变化后按 rAF 连续做边界收敛（中心范围 / 高度 / 俯仰），避免节流造成的阶梯跳变 */
  private requestConstrain(): void {
    if (this.suppressing || this.constrainRaf) return;
    this.constrainLast = performance.now();
    this.constrainRaf = requestAnimationFrame(this.constrainTick);
  }

  /**
   * 视线中心落点（画面中心射线与地形求交）。
   * 用「水平面求交 + getHeight 修正」替代 scene.globe.pick：
   * 后者在 DEM 地形上单次可达数百毫秒，逐帧调用会让连续拖拽掉到十几帧；
   * getHeight 约 0.2ms，两轮平面修正即可达到米级精度。
   */
  private pickGroundFast(): Cartographic | undefined {
    const camera = this.viewer.camera;
    const canvas = this.viewer.scene.canvas;
    const ray = camera.getPickRay(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
    if (!ray) return undefined;
    let planePoint = this.groundOrigin;
    let normal = this.groundNormal;
    let denom = Cartesian3.dot(normal, ray.direction);
    if (Math.abs(denom) < 1e-6) return undefined;
    let t = Cartesian3.dot(normal, Cartesian3.subtract(planePoint, ray.origin, new Cartesian3())) / denom;
    if (!(t > 0) || !Number.isFinite(t)) return undefined;
    const hit = Cartesian3.add(
      Cartesian3.clone(ray.origin, new Cartesian3()),
      Cartesian3.multiplyByScalar(ray.direction, t, new Cartesian3()),
      new Cartesian3()
    );
    let carto = Cartographic.fromCartesian(hit);
    for (let i = 0; i < 2; i++) {
      const ground = this.viewer.scene.globe.getHeight(carto);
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
    return carto;
  }

  private readonly constrainTick = (now: number): void => {
    this.constrainRaf = 0;
    if (this.suppressing) return;
    const camera = this.viewer.camera;
    if ((camera as unknown as { _currentFlight?: unknown })._currentFlight) {
      // 飞行期间由 Cesium 驱动，结束后的 changed/complete 会再次触发约束
      return;
    }
    const dt = clamp((now - this.constrainLast) / 1000, 0.001, 0.05);
    this.constrainLast = now;
    const factor = 1 - Math.exp(-dt * CLAMP_RATE);
    const pos = camera.positionCartographic;
    let lng = pos.longitude;
    let lat = pos.latitude;
    let needMore = false;

    // 视线中心钳制：使用快速地面求交，避免逐帧 globe.pick 造成低帧率。
    // 高度/俯仰边界由各输入通道（统一相机控制器/预设/定位飞行）自行平滑限制，
    // 这里不强制改写外部定位或低角度视角，避免破坏既有的楼栋定位与特定视角截图。
    const ground = this.pickGroundFast();
    if (ground) {
      const errLng =
        clamp(ground.longitude, this.limitRect.west, this.limitRect.east) - ground.longitude;
      const errLat =
        clamp(ground.latitude, this.limitRect.south, this.limitRect.north) - ground.latitude;
      if (Math.abs(errLng) > 1e-9 || Math.abs(errLat) > 1e-9) {
        lng += errLng * factor;
        lat += errLat * factor;
        if (Math.abs(errLng) * (1 - factor) > 2e-9 || Math.abs(errLat) * (1 - factor) > 2e-9) {
          needMore = true;
        }
      }
    } else {
      // 看向天空时没有落地点，退化为钳制相机自身位置
      const errLng = clamp(lng, this.limitRect.west, this.limitRect.east) - lng;
      const errLat = clamp(lat, this.limitRect.south, this.limitRect.north) - lat;
      if (Math.abs(errLng) > 1e-9 || Math.abs(errLat) > 1e-9) {
        lng += errLng * factor;
        lat += errLat * factor;
        if (Math.abs(errLng) * (1 - factor) > 2e-9 || Math.abs(errLat) * (1 - factor) > 2e-9) {
          needMore = true;
        }
      }
    }

    const changed =
      Math.abs(lng - pos.longitude) > 1e-12 || Math.abs(lat - pos.latitude) > 1e-12;
    if (changed) {
      this.suppressing = true;
      camera.setView({
        destination: Cartesian3.fromRadians(lng, lat, pos.height, Ellipsoid.WGS84),
        orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll },
        endTransform: Matrix4.IDENTITY,
      });
      this.suppressing = false;
      this.viewer.scene.requestRender();
    }
    if (needMore && !this.suppressing) {
      this.constrainLast = performance.now();
      this.constrainRaf = requestAnimationFrame(this.constrainTick);
    }
  };

  // ────────────────────────────── 跟随选中对象 ──────────────────────────────

  /** 设置跟随目标提供者（返回目标世界中心；null 表示暂无目标） */
  setFollowTargetProvider(provider: (() => Cartesian3 | null) | null): void {
    this.followTargetProvider = provider;
    if (!provider && this.followEnabled) this.setFollowEnabled(false);
  }

  setFollowEnabled(on: boolean): void {
    if (this.followEnabled === on) return;
    this.followEnabled = on;
    this.followPrevTarget = null;
    Cartesian3.clone(Cartesian3.ZERO, this.followLag);
    this.followLastT = performance.now();
    if (on) {
      this.startFollowLoop();
    } else if (this.followRaf) {
      cancelAnimationFrame(this.followRaf);
      this.followRaf = 0;
    }
  }

  isFollowing(): boolean {
    return this.followEnabled;
  }

  /** 跟随开启时返回当前跟随目标中心，供旋转手势作为环绕轴心 */
  followPivot(): Cartesian3 | null {
    if (!this.followEnabled) return null;
    return this.followTargetProvider?.() ?? null;
  }

  private translateCameraBy(delta: Cartesian3): void {
    const camera = this.viewer.camera;
    const destination = Cartesian3.add(
      Cartesian3.clone(camera.position, new Cartesian3()),
      delta,
      new Cartesian3()
    );
    camera.setView({
      destination,
      orientation: { heading: camera.heading, pitch: camera.pitch, roll: camera.roll },
      endTransform: Matrix4.IDENTITY,
    });
  }

  private startFollowLoop(): void {
    if (this.followRaf) return;
    const tick = (now: number): void => {
      this.followRaf = 0;
      if (!this.followEnabled) return;
      const target = this.followTargetProvider?.() ?? null;
      if (!target) {
        // 无目标（未选中/未就绪）时保持待命，不移动相机
        this.followPrevTarget = null;
        Cartesian3.clone(Cartesian3.ZERO, this.followLag);
        this.followRaf = requestAnimationFrame(tick);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - this.followLastT) / 1000));
      this.followLastT = now;
      if (!this.followPrevTarget) {
        this.followPrevTarget = Cartesian3.clone(target, new Cartesian3());
        Cartesian3.clone(Cartesian3.ZERO, this.followLag);
      } else {
        const delta = Cartesian3.subtract(target, this.followPrevTarget, new Cartesian3());
        const dist = Cartesian3.magnitude(delta);
        if (dist > 1e-4) {
          if (dist <= FOLLOW_DIRECT_STEP) {
            // 连续小位移（编辑拖动/位姿更新）：1:1 跟随，不产生拖尾与延迟
            this.translateCameraBy(delta);
            this.viewer.scene.requestRender();
          } else {
            // 选中切换/大跳变：平滑追赶，避免瞬移
            Cartesian3.add(this.followLag, delta, this.followLag);
          }
          Cartesian3.clone(target, this.followPrevTarget);
        }
      }
      const lagLen = Cartesian3.magnitude(this.followLag);
      if (lagLen > 0.05) {
        const alpha = 1 - Math.exp(-dt / FOLLOW_GLIDE_TAU);
        const step = Cartesian3.multiplyByScalar(this.followLag, alpha, new Cartesian3());
        this.translateCameraBy(step);
        Cartesian3.subtract(this.followLag, step, this.followLag);
        this.viewer.scene.requestRender();
      } else if (lagLen > 0) {
        Cartesian3.clone(Cartesian3.ZERO, this.followLag);
      }
      if (this.followEnabled) this.followRaf = requestAnimationFrame(tick);
    };
    this.followRaf = requestAnimationFrame(tick);
  }
}

export function headingDegrees(viewer: Viewer): number {
  return (CesiumMath.toDegrees(viewer.camera.heading) + 360) % 360;
}
