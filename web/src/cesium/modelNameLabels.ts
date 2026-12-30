import {
  Cartesian2,
  Cartesian3,
  Color,
  DistanceDisplayCondition,
  HorizontalOrigin,
  Label,
  LabelCollection,
  LabelStyle,
  NearFarScalar,
  VerticalOrigin,
  type Viewer,
} from 'cesium';

export interface ModelNameLabelHandle {
  /** 名称取图层现有 name 字段；位置为楼顶锚点（世界坐标）；priority 越大越优先显示 */
  setLabel(id: string, name: string, position: Cartesian3, priority?: number): void;
  setVisible(id: string, visible: boolean): void;
  remove(id: string): void;
  destroy(): void;
}

const FONT_PX = 15;
const FONT = `600 ${FONT_PX}px "Microsoft YaHei", "PingFang SC", sans-serif`;
/** 与下面 scaleByDistance 保持一致，用于按距离估算屏幕字号 */
const NEAR = 250;
const FAR = 7000;
const NEAR_SCALE = 1.12;
const FAR_SCALE = 0.62;
/** 标签在楼顶锚点上的像素偏移（与 pixelOffset 一致） */
const OFFSET_Y = -10;
/** 文字外框留白（背景内边距 + 相邻留隙） */
const PAD_X = 10;
const PAD_Y = 6;

function scaleAt(distance: number): number {
  if (distance <= NEAR) return NEAR_SCALE;
  if (distance >= FAR) return FAR_SCALE;
  const t = (distance - NEAR) / (FAR - NEAR);
  return NEAR_SCALE + (FAR_SCALE - NEAR_SCALE) * t;
}

/**
 * 模型名称标签层：一栋模型一枚标签，浮在楼顶上方。
 *
 * - 屏幕对齐（Label 本身就是 billboard），始终朝向镜头；
 * - disableDepthTestDistance = ∞，被楼体遮挡时仍绘制在最前；
 * - scaleByDistance 在大范围距离下保留最小 0.62 倍字号，远处仍可读；
 * - 每帧做一次屏幕矩形去重叠：远处的多栋楼标签挤在一起时只保留更重要的几枚，
 *   避免叠成一团不可读（A-1 这类体量大的楼优先）；
 * - 与模型几何完全解耦，不写回 glb / .mesh，位姿与配准参数不受影响。
 */
export function createModelNameLabels(viewer: Viewer): ModelNameLabelHandle {
  const collection = new LabelCollection({ scene: viewer.scene });
  viewer.scene.primitives.add(collection);

  interface Entry {
    label: Label;
    position: Cartesian3;
    baseVisible: boolean;
    priority: number;
  }
  const entries = new Map<string, Entry>();

  const template = () => ({
    font: FONT,
    style: LabelStyle.FILL_AND_OUTLINE,
    fillColor: Color.fromCssColorString('#eaf7ff'),
    outlineColor: Color.fromCssColorString('#04121e'),
    outlineWidth: 4,
    showBackground: true,
    backgroundColor: Color.fromCssColorString('#04121e').withAlpha(0.72),
    backgroundPadding: new Cartesian2(PAD_X, PAD_Y),
    horizontalOrigin: HorizontalOrigin.CENTER,
    verticalOrigin: VerticalOrigin.BOTTOM,
    pixelOffset: new Cartesian2(0, OFFSET_Y),
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
    distanceDisplayCondition: new DistanceDisplayCondition(0, 30000),
    scaleByDistance: new NearFarScalar(NEAR, NEAR_SCALE, FAR, FAR_SCALE),
  });

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  const widthCache = new Map<string, number>();
  const textWidth = (text: string): number => {
    const hit = widthCache.get(text);
    if (hit != null) return hit;
    let w = text.length * FONT_PX;
    if (measureCtx) {
      measureCtx.font = FONT;
      w = measureCtx.measureText(text).width;
    }
    widthCache.set(text, w);
    return w;
  };

  let needsRender = false;
  const setShow = (entry: Entry, show: boolean): void => {
    if (entry.label.show === show) return;
    entry.label.show = show;
    needsRender = true;
  };

  // 屏幕去重叠：按「体量优先级 → 距离近」排序，贪心放置，后到且相交的隐藏
  const declutter = (): void => {
    needsRender = false;
    if (!entries.size) return;
    const scene = viewer.scene;
    const width = scene.canvas.clientWidth;
    const height = scene.canvas.clientHeight;
    const camera = scene.camera.positionWC;
    const visible: Array<{ entry: Entry; x: number; y: number; w: number; h: number; d: number }> = [];
    for (const entry of entries.values()) {
      if (!entry.baseVisible) {
        setShow(entry, false);
        continue;
      }
      const p = scene.cartesianToCanvasCoordinates(entry.position, new Cartesian2());
      if (!p || p.x < -200 || p.y < -200 || p.x > width + 200 || p.y > height + 200) {
        setShow(entry, false);
        continue;
      }
      const d = Cartesian3.distance(camera, entry.position);
      const s = scaleAt(d);
      visible.push({
        entry,
        x: p.x,
        y: p.y + OFFSET_Y,
        w: textWidth(entry.label.text) * s + PAD_X * 2,
        h: FONT_PX * 1.45 * s + PAD_Y * 2,
        d,
      });
    }
    visible.sort((a, b) => b.entry.priority - a.entry.priority || a.d - b.d);
    const placed: Array<[number, number, number, number]> = [];
    for (const item of visible) {
      const x0 = item.x - item.w / 2;
      const x1 = item.x + item.w / 2;
      const y0 = item.y - item.h;
      const y1 = item.y;
      // 贴边被裁掉一半的标签同样不可读，一并让位
      if (x0 < -8 || y0 < -8 || x1 > width + 8 || y1 > height + 8) {
        setShow(item.entry, false);
        continue;
      }
      const clash = placed.some(([a0, b0, a1, b1]) => x0 < a1 && x1 > a0 && y0 < b1 && y1 > b0);
      setShow(item.entry, !clash);
      if (!clash) placed.push([x0, y0, x1, y1]);
    }
    if (needsRender) viewer.scene.requestRender();
  };
  viewer.scene.preRender.addEventListener(declutter);

  return {
    setLabel(id: string, name: string, position: Cartesian3, priority = 0): void {
      const text = name.trim();
      if (!text) return;
      const existing = entries.get(id);
      if (existing) {
        existing.label.text = text;
        existing.label.position = position;
        existing.position = position;
        existing.priority = priority;
        viewer.scene.requestRender();
        return;
      }
      const label = collection.add({ ...template(), text, position, show: false });
      entries.set(id, { label, position, baseVisible: true, priority });
      viewer.scene.requestRender();
    },
    setVisible(id: string, visible: boolean): void {
      const entry = entries.get(id);
      if (!entry || entry.baseVisible === visible) return;
      entry.baseVisible = visible;
      viewer.scene.requestRender();
    },
    remove(id: string): void {
      const entry = entries.get(id);
      if (!entry) return;
      collection.remove(entry.label);
      entries.delete(id);
      viewer.scene.requestRender();
    },
    destroy(): void {
      viewer.scene.preRender.removeEventListener(declutter);
      viewer.scene.primitives.remove(collection);
      entries.clear();
    },
  };
}
