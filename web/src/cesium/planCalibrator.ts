import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Color,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryInstance,
  IntersectionTests,
  Math as CesiumMath,
  Matrix3,
  Matrix4,
  Material,
  MaterialAppearance,
  Plane,
  Primitive,
  PrimitiveType,
  SceneTransforms,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  Transforms,
  type Viewer,
} from 'cesium';
import { PLAN_OVERLAY } from '../config/planOverlay';
import { terrainBaseElevation } from './terrain';

/**
 * 一期总平面叠层：从 ImageryLayer 改为可变换的纹理平面。
 *
 * 影像图层只能表达轴对齐的经纬度矩形，旋转根本无法表达；这里用一块
 * 局部 ENU 平面 + 纹理，中心点/宽高/旋转都进 modelMatrix，
 * 拖动时只改矩阵，不重建几何，跟手不滞后。
 */

export interface PlanParams {
  lng: number;
  lat: number;
  /** 图纸在地面的实际宽度（米，含比例） */
  widthM: number;
  /** 图纸在地面的实际高度（米，含比例） */
  heightM: number;
  /** 顺时针为正，单位度 */
  rotation: number;
}

export interface PlanOverlayHandle {
  setVisible(visible: boolean): void;
  setAlpha(alpha: number): void;
  getParams(): PlanParams;
  setParams(params: PlanParams): void;
  destroy(): void;
}

export interface PlanBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** 每张图纸独立缓存；第一张沿用旧 key，保证已有本机校准不丢 */
export const PLAN_STORE_KEY = 'campus.planOverlay.v1';
/** 抬离地表 1 米：既避免与地表共面闪烁，又不影响楼栋遮挡关系 */
const LIFT = 1.0;

const metersPerDegreeLat = 110574;
const metersPerDegreeLng = (latDeg: number) => 111320 * Math.cos((latDeg * Math.PI) / 180);

/** 四至 → 中心点 + 实际米制尺寸（按中心纬度换算） */
export function planDefaultsFromBounds(bounds: PlanBounds, rotation = 0): PlanParams {
  const lng = (bounds.west + bounds.east) / 2;
  const lat = (bounds.south + bounds.north) / 2;
  const west = Cartesian3.fromDegrees(bounds.west, lat);
  const east = Cartesian3.fromDegrees(bounds.east, lat);
  const south = Cartesian3.fromDegrees(lng, bounds.south);
  const north = Cartesian3.fromDegrees(lng, bounds.north);
  return {
    lng,
    lat,
    widthM: Cartesian3.distance(west, east),
    heightM: Cartesian3.distance(south, north),
    rotation,
  };
}

export const PLAN_DEFAULTS: PlanParams = planDefaultsFromBounds(PLAN_OVERLAY);
export const PLAN_BASE = {
  lng: PLAN_DEFAULTS.lng,
  lat: PLAN_DEFAULTS.lat,
  widthM: PLAN_DEFAULTS.widthM,
  heightM: PLAN_DEFAULTS.heightM,
};

/** 本机图纸缓存同时记录它对应的 manifest 基准，基准变了就自动失效 */
interface StoredPlanParams {
  base: PlanParams;
  params: PlanParams;
}

function validPlanParams(value: unknown): value is PlanParams {
  const parsed = value as Partial<PlanParams> | null;
  return Boolean(
    parsed &&
      Number.isFinite(parsed.lng) &&
      Number.isFinite(parsed.lat) &&
      Number.isFinite(parsed.widthM) &&
      Number.isFinite(parsed.heightM)
  );
}

function samePlanParams(a: PlanParams, b: PlanParams): boolean {
  return (
    Math.abs(a.lng - b.lng) < 1e-6 &&
    Math.abs(a.lat - b.lat) < 1e-6 &&
    Math.abs(a.widthM - b.widthM) < 1e-3 &&
    Math.abs(a.heightM - b.heightM) < 1e-3 &&
    Math.abs(a.rotation - b.rotation) < 1e-4
  );
}

/**
 * 读取本机图纸校准。基准与当前 manifest 参数不一致时不生效，
 * 保证修改 manifest 后所有设备同步到新参数。
 */
export function loadPlanParams(storeKey: string, base: PlanParams): PlanParams | null {
  try {
    const raw = window.localStorage.getItem(storeKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPlanParams>;
    // 旧版本只存了参数、没有基准，直接忽略
    if (!parsed || typeof parsed !== 'object' || !parsed.base || !parsed.params) return null;
    if (!validPlanParams(parsed.base) || !validPlanParams(parsed.params)) return null;
    if (!samePlanParams(parsed.base, base)) return null;
    const params = parsed.params;
    return {
      lng: params.lng,
      lat: params.lat,
      widthM: params.widthM,
      heightM: params.heightM,
      rotation: Number.isFinite(params.rotation) ? params.rotation : 0,
    };
  } catch {
    /* 损坏的本地参数直接忽略 */
  }
  return null;
}

export function savePlanParams(params: PlanParams, storeKey: string, base: PlanParams): void {
  try {
    const payload: StoredPlanParams = { base, params };
    window.localStorage.setItem(storeKey, JSON.stringify(payload));
  } catch {
    /* 隐私模式或存储配额不足时忽略，界面仍可继续使用 */
  }
}

export function clearPlanParams(storeKey = PLAN_STORE_KEY): void {
  try {
    window.localStorage.removeItem(storeKey);
  } catch {
    /* 忽略 */
  }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits: number) => Number(value.toFixed(digits));

export function planMatrix(params: PlanParams): Matrix4 {
  // 图纸也随地形场坪整体抬高，LIFT 仍是相对地面的 1m
  const center = Cartesian3.fromDegrees(params.lng, params.lat, terrainBaseElevation());
  const enu = Transforms.eastNorthUpToFixedFrame(center);
  const rotation = Matrix4.fromRotationTranslation(
    Matrix3.fromRotationZ(CesiumMath.toRadians(-params.rotation))
  );
  return Matrix4.multiply(enu, rotation, new Matrix4());
}

/** 纹理平面几何（局部 ENU 米，z=LIFT） */
function planeGeometry(width: number, height: number): Geometry {
  const hw = width / 2;
  const hh = height / 2;
  const positions = new Float32Array([
    -hw, -hh, LIFT, // 西南
    hw, -hh, LIFT, // 东南
    hw, hh, LIFT, // 东北
    -hw, hh, LIFT, // 西北
  ]);
  // flipY 后 (0,0) 对应图片左下角，也就是西南角
  const st = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  return new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: positions,
      }),
      normal: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: normals,
      }),
      st: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 2,
        values: st,
      }),
    } as Geometry['attributes'],
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: new BoundingSphere(
      new Cartesian3(0, 0, LIFT),
      Math.hypot(width, height) / 2
    ),
  });
}

export interface PlanOverlayOptions {
  url: string;
  alpha: number;
  params: PlanParams;
  image?: HTMLImageElement;
}

export function createPlanOverlay(
  viewer: Viewer,
  options: PlanOverlayOptions
): PlanOverlayHandle {
  const material = Material.fromType('Image', {
    image: options.image ?? options.url,
    color: Color.WHITE.withAlpha(options.alpha),
  });
  const appearance = new MaterialAppearance({
    material,
    translucent: true,
    closed: false,
    faceForward: false,
    // 图纸不做光照，保持与原始 PDF 一致的亮度
    flat: true,
  });
  let params = { ...options.params };
  const geometry = planeGeometry(params.widthM, params.heightM);
  const primitive = new Primitive({
    geometryInstances: new GeometryInstance({ geometry, id: 'plan-overlay' }),
    appearance,
    modelMatrix: planMatrix(params),
    // 单实例 + 3D-only：用局部坐标（position）渲染，避免 GPU RTE 的高低位属性
    rtcCenter: Cartesian3.ZERO,
    asynchronous: false,
    allowPicking: false,
    shadows: 0,
    releaseGeometryInstances: true,
    // rtcCenter 是 Primitive 的内部选项，公开类型未声明
  } as unknown as ConstructorParameters<typeof Primitive>[0]);
  viewer.scene.primitives.add(primitive);

  return {
    setVisible(visible) {
      primitive.show = visible;
      viewer.scene.requestRender();
    },
    setAlpha(alpha) {
      // 透明度是 Material 的 uniform，直接挂 color 属性不会生效
      material.uniforms.color = Color.WHITE.withAlpha(clamp(alpha, 0, 1));
      viewer.scene.requestRender();
    },
    getParams() {
      return { ...params };
    },
    setParams(next) {
      params = { ...next };
      primitive.modelMatrix = planMatrix(params);
      viewer.scene.requestRender();
    },
    destroy() {
      viewer.scene.primitives.remove(primitive);
    },
  };
}

/* ------------------------------ 编辑期拖拽手柄 ----------------------------- */

type DragMode = 'move' | 'rotate' | 'scale';

interface DragState {
  mode: DragMode;
  start: PlanParams;
  /** 拖动开始时的平面矩阵：整段手势都在这套固定坐标系里算，避免边拖边换算导致跟手漂移 */
  matrix0: Matrix4;
  startPointer: Cartesian2;
  /** 拖动开始时指针在平面内的局部坐标 */
  local0: Cartesian2 | null;
  angle0: number | null;
  dist0: number | null;
  moved: boolean;
}

export interface PlanCalibratorOptions {
  /** 松手时 commit=true，用于落 localStorage */
  onChange(params: PlanParams, commit: boolean): void;
}

export interface PlanCalibratorHandle {
  setEnabled(on: boolean): void;
  /** 外部改数值后同步手柄 */
  refresh(params: PlanParams): void;
  /** 供自动化验证：当前手柄屏幕坐标 */
  screenHandles(): {
    corners: Cartesian2[];
    edges: Cartesian2[];
    center: Cartesian2 | null;
  };
  /** 调试/验证：给定屏幕点会命中哪种手势 */
  hitTestPoint(x: number, y: number): DragMode | null;
  isDragging(): boolean;
  destroy(): void;
}

export function createPlanCalibrator(
  viewer: Viewer,
  overlay: PlanOverlayHandle,
  options: PlanCalibratorOptions
): PlanCalibratorHandle {
  const scene = viewer.scene;
  const canvas = scene.canvas;
  const hitRadius = window.matchMedia('(pointer: coarse)').matches ? 30 : 18;

  let enabled = false;
  let drag: DragState | null = null;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const wrap = document.createElement('div');
  wrap.className = 'model-gizmo-overlay plan-calib-overlay';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.style.display = 'none';
  const outline = document.createElementNS(SVG_NS, 'polygon');
  outline.setAttribute('fill', 'none');
  outline.setAttribute('stroke', 'rgba(142, 246, 255, 0.85)');
  outline.setAttribute('stroke-width', '1.6');
  outline.setAttribute('stroke-dasharray', '6 4');
  svg.appendChild(outline);
  const cornerDots = [0, 1, 2, 3].map(() => {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', '11');
    rect.setAttribute('height', '11');
    rect.setAttribute('x', '-5.5');
    rect.setAttribute('y', '-5.5');
    rect.setAttribute('fill', '#ffffff');
    rect.setAttribute('stroke', '#8ef6ff');
    rect.setAttribute('stroke-width', '2');
    svg.appendChild(rect);
    return rect;
  });
  const edgeDots = [0, 1, 2, 3].map(() => {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('r', '6.5');
    circle.setAttribute('fill', '#ffd166');
    circle.setAttribute('stroke', '#ffffff');
    circle.setAttribute('stroke-width', '2');
    svg.appendChild(circle);
    return circle;
  });
  wrap.appendChild(svg);
  viewer.container.appendChild(wrap);

  const project = (world: Cartesian3): Cartesian2 | null => {
    const p = SceneTransforms.worldToWindowCoordinates(scene, world);
    return p ? new Cartesian2(p.x, p.y) : null;
  };

  /** 参数 → 四个角点 / 四条边的中点（世界坐标） */
  const handleWorld = (params: PlanParams) => {
    const matrix = planMatrix(params);
    const hw = params.widthM / 2;
    const hh = params.heightM / 2;
    const at = (x: number, y: number) =>
      Matrix4.multiplyByPoint(matrix, new Cartesian3(x, y, LIFT), new Cartesian3());
    return {
      corners: [at(-hw, -hh), at(hw, -hh), at(hw, hh), at(-hw, hh)],
      edges: [at(0, -hh), at(hw, 0), at(0, hh), at(-hw, 0)],
      center: at(0, 0),
    };
  };

  const draw = () => {
    if (!enabled) {
      svg.style.display = 'none';
      return;
    }
    svg.style.display = '';
    const params = overlay.getParams();
    const shapes = handleWorld(params);
    const corners = shapes.corners.map(project);
    if (corners.every(Boolean)) {
      outline.setAttribute(
        'points',
        corners.map((p) => `${p!.x.toFixed(1)},${p!.y.toFixed(1)}`).join(' ')
      );
      outline.setAttribute('visibility', 'visible');
      corners.forEach((p, index) => {
        cornerDots[index].setAttribute('visibility', 'visible');
        cornerDots[index].setAttribute('transform', `translate(${p!.x.toFixed(1)} ${p!.y.toFixed(1)})`);
      });
    } else {
      outline.setAttribute('visibility', 'hidden');
      cornerDots.forEach((dot) => dot.setAttribute('visibility', 'hidden'));
    }
    shapes.edges.forEach((world, index) => {
      const p = project(world);
      if (!p) {
        edgeDots[index].setAttribute('visibility', 'hidden');
        return;
      }
      edgeDots[index].setAttribute('visibility', 'visible');
      edgeDots[index].setAttribute('cx', p.x.toFixed(1));
      edgeDots[index].setAttribute('cy', p.y.toFixed(1));
    });
  };

  /** 屏幕点 → 指定总图平面上的局部坐标（米） */
  const localAt = (pointer: Cartesian2, matrix: Matrix4): Cartesian2 | null => {
    const ray = scene.camera.getPickRay(pointer);
    if (!ray) return null;
    const origin = Matrix4.multiplyByPoint(matrix, Cartesian3.ZERO, new Cartesian3());
    const normal = Matrix3.multiplyByVector(
      Matrix4.getMatrix3(matrix, new Matrix3()),
      Cartesian3.UNIT_Z,
      new Cartesian3()
    );
    const plane = Plane.fromPointNormal(origin, normal);
    const hit = IntersectionTests.rayPlane(ray, plane);
    if (!hit) return null;
    const local = Matrix4.multiplyByPoint(
      Matrix4.inverseTransformation(matrix, new Matrix4()),
      hit,
      new Cartesian3()
    );
    return new Cartesian2(local.x, local.y);
  };

  const insidePolygon = (pointer: Cartesian2, corners: Array<Cartesian2 | null>): boolean => {
    if (!corners.every(Boolean)) return false;
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const a = corners[i]!;
      const b = corners[j]!;
      const intersect =
        a.y > pointer.y !== b.y > pointer.y &&
        pointer.x < ((b.x - a.x) * (pointer.y - a.y)) / (b.y - a.y + 1e-9) + a.x;
      if (intersect) inside = !inside;
    }
    return inside;
  };

  const screenHandles = () => {
    const shapes = handleWorld(overlay.getParams());
    return {
      corners: shapes.corners.map((p) => project(p)).filter((p): p is Cartesian2 => Boolean(p)),
      edges: shapes.edges.map((p) => project(p)).filter((p): p is Cartesian2 => Boolean(p)),
      center: project(shapes.center),
    };
  };

  const hitTest = (pointer: Cartesian2): DragMode | null => {
    const handles = screenHandles();
    const near = (points: Cartesian2[]) =>
      points.some((point) => Cartesian2.distance(point, pointer) <= hitRadius);
    if (near(handles.corners)) return 'scale';
    if (near(handles.edges)) return 'rotate';
    const shapes = handleWorld(overlay.getParams());
    const corners = shapes.corners.map(project);
    return insidePolygon(pointer, corners) ? 'move' : null;
  };

  const beginDrag = (mode: DragMode, pointer: Cartesian2) => {
    const params = overlay.getParams();
    const matrix0 = planMatrix(params);
    const local = localAt(pointer, matrix0);
    drag = {
      mode,
      start: { ...params },
      matrix0,
      startPointer: new Cartesian2(pointer.x, pointer.y),
      local0: local,
      angle0: local ? CesiumMath.toDegrees(Math.atan2(local.x, local.y)) : null,
      dist0: local ? Math.hypot(local.x, local.y) : null,
      moved: false,
    };
    scene.screenSpaceCameraController.enableInputs = false;
    canvas.style.cursor = mode === 'rotate' ? 'crosshair' : mode === 'scale' ? 'nwse-resize' : 'grabbing';
  };

  const updateDrag = (pointer: Cartesian2) => {
    if (!drag) return;
    const state = drag;
    if (Cartesian2.distance(state.startPointer, pointer) < 3) return;
    const local = localAt(pointer, state.matrix0);
    if (!local) return;
    let next: PlanParams | null = null;

    if (state.mode === 'move' && state.local0) {
      const dx = local.x - state.local0.x;
      const dy = local.y - state.local0.y;
      next = {
        ...state.start,
        lng: round(state.start.lng + dx / metersPerDegreeLng(state.start.lat), 7),
        lat: round(state.start.lat + dy / metersPerDegreeLat, 7),
      };
    } else if (state.mode === 'rotate' && state.angle0 !== null) {
      let delta = CesiumMath.toDegrees(Math.atan2(local.x, local.y)) - state.angle0;
      while (delta > 180) delta -= 360;
      while (delta < -180) delta += 360;
      let rotation = state.start.rotation - delta;
      while (rotation > 180) rotation -= 360;
      while (rotation < -180) rotation += 360;
      next = { ...state.start, rotation: round(rotation, 2) };
    } else if (state.mode === 'scale' && state.dist0 && state.dist0 > 1) {
      const ratio = clamp(Math.hypot(local.x, local.y) / state.dist0, 0.2, 5);
      next = {
        ...state.start,
        widthM: round(state.start.widthM * ratio, 1),
        heightM: round(state.start.heightM * ratio, 1),
      };
    }

    if (!next) return;
    state.moved = true;
    overlay.setParams(next);
    draw();
    options.onChange({ ...next }, false);
  };

  const endDrag = () => {
    if (!drag) return;
    const state = drag;
    drag = null;
    scene.screenSpaceCameraController.enableInputs = true;
    canvas.style.cursor = '';
    if (state.moved) options.onChange(overlay.getParams(), true);
  };

  const handler = new ScreenSpaceEventHandler(canvas);
  handler.setInputAction((event: { position: Cartesian2 }) => {
    if (!enabled || drag) return;
    const mode = hitTest(event.position);
    if (!mode) return;
    beginDrag(mode, event.position);
  }, ScreenSpaceEventType.LEFT_DOWN);
  handler.setInputAction((event: { endPosition: Cartesian2 }) => {
    if (drag) updateDrag(event.endPosition);
  }, ScreenSpaceEventType.MOUSE_MOVE);
  handler.setInputAction(() => {
    if (drag) endDrag();
  }, ScreenSpaceEventType.LEFT_UP);

  const onPostRender = () => {
    if (enabled) draw();
  };
  scene.postRender.addEventListener(onPostRender);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && drag) endDrag();
  };
  window.addEventListener('keydown', onKeyDown);
  // 指针在画布外松开时也要结束拖动，避免相机输入一直锁死
  const onWindowPointerUp = () => {
    if (drag) endDrag();
  };
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('blur', onWindowPointerUp);

  return {
    setEnabled(on) {
      enabled = on;
      if (!on) {
        if (drag) endDrag();
        canvas.style.cursor = '';
        svg.style.display = 'none';
      } else {
        draw();
      }
      viewer.scene.requestRender();
    },
    refresh() {
      if (enabled) draw();
    },
    screenHandles,
    hitTestPoint(x, y) {
      // 不依赖 enabled：主场景点选需要判断是否点在总图上，再决定要不要进入调整态
      return hitTest(new Cartesian2(x, y));
    },
    isDragging() {
      return Boolean(drag);
    },
    destroy() {
      enabled = false;
      // 拖拽中被销毁时必须恢复相机输入，否则整页会失去缩放/旋转能力
      endDrag();
      svg.style.display = 'none';
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerup', onWindowPointerUp);
      window.removeEventListener('blur', onWindowPointerUp);
      scene.postRender.removeEventListener(onPostRender);
      handler.destroy();
      wrap.remove();
    },
  };
}

/** 便于面板显示：比例（相对该图层的配置尺寸） */
export function planScale(params: PlanParams, base = PLAN_BASE): number {
  return params.widthM / base.widthM;
}

/** 便于面板显示：等效轴对齐四至（未旋转外接框，仅供对照） */
export function planBounds(params: PlanParams): {
  west: number;
  south: number;
  east: number;
  north: number;
} {
  const halfLng = params.widthM / 2 / metersPerDegreeLng(params.lat);
  const halfLat = params.heightM / 2 / metersPerDegreeLat;
  return {
    west: round(params.lng - halfLng, 7),
    south: round(params.lat - halfLat, 7),
    east: round(params.lng + halfLng, 7),
    north: round(params.lat + halfLat, 7),
  };
}
