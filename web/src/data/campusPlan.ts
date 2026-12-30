/**
 * 一期校园总平面（局部坐标，单位：米）。
 * 原点：局部坐标零点的地理锚点（113.345596, 34.702891），X 东 / Y 北。
 * 场景只保留 BIM 精模（B01 文科教学楼），DWG 提取的其余 11 个体块已移除；
 * 其余楼位由「一期总平面」栅格叠加层呈现（见 config/planOverlay.ts）。
 */

export interface BuildingPlan {
  code: string;
  name: string;
  type: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  height: number;
  floors: number;
  area: number;
  color: string;
}

export const BUILDINGS: BuildingPlan[] = [
  { code: 'B01', name: 'A-1 文科教学楼', type: '教学建筑', x0: 554.5, y0: 782.3, x1: 642.5, y1: 838.3, height: 24, floors: 6, area: 14200, color: '#1b5c85' },
];

/** 道路：一期道路由总平面底图呈现，这里不再叠加示意线 */
export const ROADS: Array<{ name: string; points: Array<[number, number]>; width: number }> = [];

/** 绿地：同上，避免示意图形压盖真实总平面 */
export const GREENS: Array<{ name: string; polygon: Array<[number, number]> }> = [];

export const WATER: Array<{ name: string; polygon: Array<[number, number]> }> = [];

export interface PoiPlan {
  name: string;
  category: string;
  x: number;
  y: number;
}

/**
 * 地标 POI（CampusFrame 局部坐标，X 东 / Y 北，单位米）。
 * 2026-12-18 按当前场地/道路图纸（zongtu_t8、S1-03、buildings_design）与线上模型位姿校正：
 * 原 POI 来自旧布局（zt0306），整体偏东约 120~140 m。
 * - 南门：B-1 大门 B17 中心 (936.07, 226.29) site → frame (839.7, 447.7)
 * - 图书馆：B-2 图书馆所在 B03 中心 (935.68, 498.04) → frame (839.3, 719.4)
 * - 综合楼：B-4 综合楼所在 B01 中心 (1026.92, 329.19) → frame (930.5, 550.6)
 * - 学生公寓：西区宿舍组团（原 A-5 文科组团宿舍新布局）site (199.9, 534.3) → frame (103.5, 755.7)
 * - 体育馆：A-11 风雨操场线上模型/总图 B22 落点 frame (295.6, 554.3)
 * - A-1 文科教学楼：线上 IFC 模型当前落点 (436.2, 730.4)
 */
export const POIS: PoiPlan[] = [
  { name: '南门', category: '出入口', x: 839.7, y: 447.7 },
  { name: '图书馆', category: '学习', x: 839.3, y: 719.4 },
  { name: '综合楼', category: '行政', x: 930.5, y: 550.6 },
  { name: 'A-1 文科教学楼', category: '教学', x: 436.2, y: 730.4 },
  { name: '学生公寓', category: '住宿', x: 103.5, y: 755.7 },
  { name: '体育馆', category: '运动', x: 295.6, y: 554.3 },
];

/** 校区中心（局部坐标，场地红线范围中心），用于方位描述与视角计算 */
export const CAMPUS_CENTER: [number, number] = [427.1, 717.4];
