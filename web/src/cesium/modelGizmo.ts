import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  ConstantPositionProperty,
  Math as CesiumMath,
  Matrix4,
  SceneTransforms,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  Transforms,
  type Viewer,
} from 'cesium';
import { modelMatrixFor } from './layers/suLayer';
import type { ModelPose } from './layers/pose';

type DragMode = 'move' | 'rotate' | 'scale' | 'height';

interface DragState {
  mode: DragMode;
  start: ModelPose;
  startPointer: Cartesian2;
  ground0: Cartesian3 | null;
  angle0: number | null;
  dist0: number | null;
  mpp: number;
  moved: boolean;
}

export interface ModelGizmoOptions {
  /** 目标 glb 图层的 primitive id（manifest modelLayers[].id） */
  targetId: string;
  /** 额外可拾取的 id（分块模型的 id 是楼栋编码，不是图层 id） */
  pickIds?: string[];
  getPose(): ModelPose;
  /** 模型自身包围球半径（未缩放，米），用于画选中框与手柄 */
  localRadius: number;
  /** 选中框的局部半宽/半深/高度（米）；缺省按包围球估算 */
  frameExtent?: { halfX: number; halfY: number; top: number };
  /** commit=true 表示一次拖动结束，需要落盘 */
  onChange(pose: ModelPose, commit: boolean): void;
  onSelect?(selected: boolean): void;
}

export interface ModelGizmoHandle {
  select(): void;
  deselect(): void;
  isSelected(): boolean;
  setPose(pose: ModelPose): void;
  /** 供自动化验证：当前各手柄的屏幕坐标 */
  screenHandles(): {
    center: Cartesian2 | null;
    ring: Cartesian2 | null;
    corner: Cartesian2 | null;
    height: Cartesian2 | null;
    ringRadius: number | null;
  };
  destroy(): void;
}

const CYAN = Color.fromCssColorString('#8ef6ff');
const AMBER = Color.fromCssColorString('#ffd166');
const WHITE = Color.fromCssColorString('#ffffff');
const RING_SEGMENTS = 72;
/** 选中框与圆环抬离地面一点，避免和地表共面被深度测试吞掉 */
const FRAME_LIFT = 0.45;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number, digits: number) => Number(value.toFixed(digits));

const samePose = (a: ModelPose, b: ModelPose) =>
  a.lng === b.lng &&
  a.lat === b.lat &&
  a.rotation === b.rotation &&
  a.scale === b.scale &&
  a.heightOffset === b.heightOffset;

/**
 * IFC 宿舍楼场景内操作手柄：选中框 + 平移/旋转/缩放/高度。
 *
 * - 拖动本体或中心点：射线与地表求交，换算经纬度增量
 * - 拖动圆环：按地表方位角旋转
 * - 拖动角点：以底部中心为基准等比缩放（模型缩放围绕锚点，底面始终贴地）
 * - 拖动顶部点：上下调整离地高度
 *
 * 拖动期间关闭 Cesium 相机输入，松手恢复；触屏与鼠标共用同一套事件。
 */
export function createModelGizmo(
  viewer: Viewer,
  options: ModelGizmoOptions
): ModelGizmoHandle {
  const scene = viewer.scene;
  const canvas = scene.canvas;
  const localRadius = Math.max(options.localRadius, 0.5);
  const halfX = Math.max(options.frameExtent?.halfX ?? localRadius * 0.8, 0.5);
  const halfY = Math.max(options.frameExtent?.halfY ?? localRadius * 0.8, 0.5);
  const ringRadiusLocal = Math.max(halfX, halfY) * 1.12;
  const topLocal = Math.max(options.frameExtent?.top ?? localRadius * 1.05, 1);
  const pickIds = new Set([options.targetId, ...(options.pickIds ?? [])]);
  const hitRadius = window.matchMedia('(pointer: coarse)').matches ? 26 : 16;

  let pose: ModelPose = { ...options.getPose() };
  let selected = false;
  let drag: DragState | null = null;
  let pendingBlank: Cartesian2 | null = null;

  // 选中框 / 圆环 / 高度引线用屏幕空间 SVG 叠加绘制：
  // 场景里贴地的 Polyline 在这个视角下会被地表深度吞掉，SVG 稳定且不影响拾取。
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const overlay = document.createElement('div');
  overlay.className = 'model-gizmo-overlay';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.style.display = 'none';
  const footShape = document.createElementNS(SVG_NS, 'polygon');
  footShape.setAttribute('fill', 'rgba(0, 229, 255, 0.08)');
  footShape.setAttribute('stroke', '#8ef6ff');
  footShape.setAttribute('stroke-width', '1.6');
  const ringShape = document.createElementNS(SVG_NS, 'polygon');
  ringShape.setAttribute('fill', 'none');
  ringShape.setAttribute('stroke', 'rgba(142, 246, 255, 0.6)');
  ringShape.setAttribute('stroke-width', '1.4');
  const dropLine = document.createElementNS(SVG_NS, 'line');
  dropLine.setAttribute('stroke', 'rgba(255, 209, 102, 0.9)');
  dropLine.setAttribute('stroke-width', '1.4');
  dropLine.setAttribute('stroke-dasharray', '4 4');
  svg.append(footShape, ringShape, dropLine);
  overlay.appendChild(svg);
  viewer.container.appendChild(overlay);

  const centerDot = viewer.entities.add({
    show: false,
    position: Cartesian3.ZERO,
    point: {
      pixelSize: 13,
      color: CYAN,
      outlineColor: WHITE,
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
  const heightDot = viewer.entities.add({
    show: false,
    position: Cartesian3.ZERO,
    point: {
      pixelSize: 13,
      color: AMBER,
      outlineColor: WHITE,
      outlineWidth: 2,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
  });
  const cornerDots = [0, 1, 2, 3].map(() =>
    viewer.entities.add({
      show: false,
      position: Cartesian3.ZERO,
      point: {
        pixelSize: 11,
        color: WHITE,
        outlineColor: CYAN,
        outlineWidth: 2,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    })
  );
  const allVisuals = [centerDot, heightDot, ...cornerDots];

  const toWorld = (matrix: Matrix4, x: number, y: number, z: number) =>
    Matrix4.multiplyByPoint(
      matrix,
      new Cartesian3(x * pose.scale, y * pose.scale, z * pose.scale),
      new Cartesian3()
    );

  const baseCenter = () => Matrix4.multiplyByPoint(modelMatrixFor(pose), Cartesian3.ZERO, new Cartesian3());

  const project = (world: Cartesian3): Cartesian2 | null => {
    const p = SceneTransforms.worldToWindowCoordinates(scene, world);
    return p ? new Cartesian2(p.x, p.y) : null;
  };

  /** 屏幕空间重绘选中框、圆环与高度引线（相机变化时也要跟着走） */
  const drawOverlay = () => {
    if (!selected) {
      svg.style.display = 'none';
      return;
    }
    svg.style.display = '';
    const matrix = modelMatrixFor(pose);

    const corners = (
      [
        [halfX, halfY],
        [halfX, -halfY],
        [-halfX, -halfY],
        [-halfX, halfY],
      ] as Array<[number, number]>
    ).map(([x, y]) => project(toWorld(matrix, x, y, FRAME_LIFT)));
    if (corners.every(Boolean)) {
      footShape.setAttribute(
        'points',
        corners.map((p) => `${p!.x.toFixed(1)},${p!.y.toFixed(1)}`).join(' ')
      );
      footShape.setAttribute('visibility', 'visible');
    } else {
      footShape.setAttribute('visibility', 'hidden');
    }

    const ringPoints: string[] = [];
    let ringOk = true;
    for (let i = 0; i < RING_SEGMENTS; i += 1) {
      const theta = (i / RING_SEGMENTS) * Math.PI * 2;
      const p = project(
        toWorld(
          matrix,
          Math.cos(theta) * ringRadiusLocal,
          Math.sin(theta) * ringRadiusLocal,
          FRAME_LIFT
        )
      );
      if (!p) {
        ringOk = false;
        break;
      }
      ringPoints.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    ringShape.setAttribute('visibility', ringOk ? 'visible' : 'hidden');
    if (ringOk) ringShape.setAttribute('points', ringPoints.join(' '));

    const center = project(toWorld(matrix, 0, 0, 0));
    const top = project(toWorld(matrix, 0, 0, topLocal));
    if (center && top) {
      dropLine.setAttribute('x1', center.x.toFixed(1));
      dropLine.setAttribute('y1', center.y.toFixed(1));
      dropLine.setAttribute('x2', top.x.toFixed(1));
      dropLine.setAttribute('y2', top.y.toFixed(1));
      dropLine.setAttribute('visibility', 'visible');
    } else {
      dropLine.setAttribute('visibility', 'hidden');
    }
  };

  /** 重算手柄位置（一次拖动/一次改值时调用） */
  const sync = () => {
    const matrix = modelMatrixFor(pose);
    const pts: Array<[number, number, number]> = [
      [halfX, halfY, FRAME_LIFT],
      [halfX, -halfY, FRAME_LIFT],
      [-halfX, -halfY, FRAME_LIFT],
      [-halfX, halfY, FRAME_LIFT],
    ];
    const center = toWorld(matrix, 0, 0, 0);
    const top = toWorld(matrix, 0, 0, topLocal);
    centerDot.position = new ConstantPositionProperty(center);
    heightDot.position = new ConstantPositionProperty(top);
    cornerDots.forEach((dot, index) => {
      const [x, y] = pts[index];
      dot.position = new ConstantPositionProperty(toWorld(matrix, x, y, FRAME_LIFT));
    });
    drawOverlay();
    viewer.scene.requestRender();
  };

  const setSelected = (value: boolean) => {
    if (selected === value) return;
    selected = value;
    allVisuals.forEach((entity) => {
      entity.show = value;
    });
    if (value) sync();
    else {
      if (drag) endDrag();
      pendingBlank = null;
      scene.screenSpaceCameraController.enableInputs = true;
      canvas.style.cursor = '';
      svg.style.display = 'none';
      viewer.scene.requestRender();
    }
    options.onSelect?.(value);
  };

  const pickTarget = (position: Cartesian2): boolean => {
    const picked = scene.pick(position) as
      | { id?: unknown; primitive?: { id?: unknown } }
      | undefined;
    if (!picked) return false;
    if (typeof picked.id === 'string' && pickIds.has(picked.id)) return true;
    const primitiveId = picked.primitive?.id;
    return typeof primitiveId === 'string' && pickIds.has(primitiveId);
  };

  const pickGround = (position: Cartesian2): Cartesian3 | null => {
    const ray = scene.camera.getPickRay(position);
    if (!ray) return null;
    return scene.globe.pick(ray, scene) ?? null;
  };

  /** 地表点相对模型底部中心的极坐标（方位角/距离） */
  const groundPolar = (ground: Cartesian3): { angle: number; dist: number } => {
    const enu = Transforms.eastNorthUpToFixedFrame(baseCenter());
    const local = Matrix4.multiplyByPoint(
      Matrix4.inverseTransformation(enu, new Matrix4()),
      ground,
      new Cartesian3()
    );
    return {
      angle: CesiumMath.toDegrees(Math.atan2(local.x, local.y)),
      dist: Math.hypot(local.x, local.y),
    };
  };

  const metersPerPixel = (): number => {
    const camera = scene.camera;
    const distance = Cartesian3.distance(camera.positionWC, baseCenter());
    const frustum = camera.frustum as { fovy?: number };
    const fovy = frustum.fovy ?? CesiumMath.toRadians(60);
    return (2 * Math.tan(fovy / 2) * distance) / Math.max(1, canvas.clientHeight);
  };

  const screenHandles = () => {
    const matrix = modelMatrixFor(pose);
    const ringPoint = toWorld(matrix, ringRadiusLocal, 0, 0);
    const center = project(baseCenter());
    const ringScreen = project(ringPoint);
    // 四个角点都绘制了手柄，命中判定必须与视觉一致
    const corners = (
      [
        [halfX, halfY],
        [halfX, -halfY],
        [-halfX, -halfY],
        [-halfX, halfY],
      ] as const
    ).map(([x, y]) => project(toWorld(matrix, x, y, FRAME_LIFT)));
    return {
      center,
      ring: ringScreen,
      corner: corners[0],
      corners,
      height: project(toWorld(matrix, 0, 0, topLocal)),
      ringRadius: center && ringScreen ? Cartesian2.distance(center, ringScreen) : null,
    };
  };

  const hitTest = (position: Cartesian2): DragMode | null => {
    const handles = screenHandles();
    const near = (point: Cartesian2 | null, radius = hitRadius) =>
      point ? Cartesian2.distance(point, position) <= radius : false;

    if (near(handles.height)) return 'height';
    if (handles.corners.some((point) => near(point))) return 'scale';
    if (near(handles.center, hitRadius + 2)) return 'move';
    if (handles.center && handles.ringRadius) {
      const distance = Cartesian2.distance(handles.center, position);
      if (Math.abs(distance - handles.ringRadius) <= hitRadius) return 'rotate';
    }
    return null;
  };

  const beginDrag = (mode: DragMode, position: Cartesian2) => {
    const ground = mode === 'height' ? null : pickGround(position);
    const polar = ground ? groundPolar(ground) : null;
    drag = {
      mode,
      start: { ...pose },
      startPointer: new Cartesian2(position.x, position.y),
      ground0: ground,
      angle0: polar?.angle ?? null,
      dist0: polar?.dist ?? null,
      mpp: metersPerPixel(),
      moved: false,
    };
    scene.screenSpaceCameraController.enableInputs = false;
    canvas.style.cursor = 'grabbing';
  };

  const updateDrag = (position: Cartesian2) => {
    if (!drag) return;
    const state = drag;
    // 单击（按下与抬起几乎同一点）不应触发位移，避免“点一下就挪楼”
    if (Cartesian2.distance(state.startPointer, position) < 3) return;
    let next: ModelPose | null = null;

    if (state.mode === 'height') {
      const dy = state.startPointer.y - position.y;
      next = {
        ...pose,
        heightOffset: round(state.start.heightOffset + dy * state.mpp, 2),
      };
    } else {
      const ground = pickGround(position);
      if (ground) {
        if (state.mode === 'move' && state.ground0) {
          const from = Cartographic.fromCartesian(state.ground0);
          const to = Cartographic.fromCartesian(ground);
          next = {
            ...pose,
            lng: round(state.start.lng + CesiumMath.toDegrees(to.longitude - from.longitude), 7),
            lat: round(state.start.lat + CesiumMath.toDegrees(to.latitude - from.latitude), 7),
          };
        } else if (state.mode === 'rotate' && state.angle0 !== null) {
          const polar = groundPolar(ground);
          let delta = polar.angle - state.angle0;
          while (delta > 180) delta -= 360;
          while (delta < -180) delta += 360;
          next = { ...pose, rotation: round(state.start.rotation + delta, 2) };
        } else if (state.mode === 'scale' && state.dist0 && state.dist0 > 0.5) {
          const polar = groundPolar(ground);
          next = {
            ...pose,
            scale: round(clamp(state.start.scale * (polar.dist / state.dist0), 0.1, 6), 3),
          };
        }
      }
    }

    if (!next || samePose(next, pose)) return;
    pose = next;
    state.moved = true;
    sync();
    options.onChange({ ...pose }, false);
  };

  const endDrag = () => {
    if (!drag) return;
    const state = drag;
    drag = null;
    scene.screenSpaceCameraController.enableInputs = true;
    canvas.style.cursor = '';
    if (state.moved) options.onChange({ ...pose }, true);
  };

  const handler = new ScreenSpaceEventHandler(canvas);

  handler.setInputAction((event: { position: Cartesian2 }) => {
    if (!selected) {
      if (!pickTarget(event.position)) return;
      setSelected(true);
      beginDrag('move', event.position);
      return;
    }
    const mode = hitTest(event.position);
    if (mode) {
      beginDrag(mode, event.position);
      return;
    }
    if (pickTarget(event.position)) {
      beginDrag('move', event.position);
      return;
    }
    pendingBlank = new Cartesian2(event.position.x, event.position.y);
  }, ScreenSpaceEventType.LEFT_DOWN);

  handler.setInputAction((event: { endPosition: Cartesian2 }) => {
    if (drag) {
      updateDrag(event.endPosition);
      return;
    }
    if (pendingBlank && Cartesian2.distance(pendingBlank, event.endPosition) > 4) {
      pendingBlank = null;
    }
  }, ScreenSpaceEventType.MOUSE_MOVE);

  handler.setInputAction((event: { position: Cartesian2 }) => {
    if (drag) {
      updateDrag(event.position);
      endDrag();
      return;
    }
    if (pendingBlank) {
      pendingBlank = null;
      setSelected(false);
    }
  }, ScreenSpaceEventType.LEFT_UP);

  // 相机移动/缩放时选中框与圆环要跟着投影更新
  const onPostRender = () => {
    if (selected) drawOverlay();
  };
  scene.postRender.addEventListener(onPostRender);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    if (drag) endDrag();
    if (selected) setSelected(false);
  };
  window.addEventListener('keydown', onKeyDown);

  return {
    select() {
      setSelected(true);
    },
    deselect() {
      setSelected(false);
    },
    isSelected() {
      return selected;
    },
    setPose(next) {
      if (drag) return;
      if (samePose(next, pose)) {
        if (selected) sync();
        return;
      }
      pose = { ...next };
      if (selected) sync();
    },
    screenHandles,
    destroy() {
      setSelected(false);
      window.removeEventListener('keydown', onKeyDown);
      scene.postRender.removeEventListener(onPostRender);
      handler.destroy();
      allVisuals.forEach((entity) => viewer.entities.remove(entity));
      overlay.remove();
    },
  };
}
