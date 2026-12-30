import { withBase } from './base';

export interface CampusOrigin {
  lng: number;
  lat: number;
  height: number;
  heading: number;
}

export interface BimConfig {
  targetHeight: number;
  bbox?: { min: [number, number, number]; max: [number, number, number] };
  groundY?: number;
  chunks: string[];
  data: string;
  components: number;
}

/** 场景模型图层类型：GLB 模型 / 通用 glb / IFC 直读 / 倾斜摄影 3D Tiles */
export type ModelLayerType = 'bim' | 'glb' | 'ifc' | '3dtiles';

/**
 * 模型图层配置：代码只读这里，接新数据时只改 manifest.json。
 * - bim：分块 glb，资源沿用 buildings[].bim（分块、包围盒、台账），此处只控制开关、透明度与位姿修正
 * - glb：单个 glb 文件（如 IFC 导出的 glb），锚点与位姿可实时校准
 * - ifc：直接加载 .ifc，浏览器端用 web-ifc 解析几何并接入构件树/逐构件显隐；
 *   若同时提供 mesh 仍优先使用合批网格快路径，解析结果按 IFC 版本缓存到 IndexedDB
 * - 3dtiles：倾斜摄影的 tileset.json
 */
export interface ModelLayer {
  id: string;
  name: string;
  type: ModelLayerType;
  /** 初始是否显示；数据未接入时强制关闭并置灰 */
  enabled: boolean;
  /** 可选的界面分组标签，不影响模型加载、位姿或运行时 ID */
  group?: string;
  /** bim 类型必填：关联楼栋编码，取该楼栋的 bim 资源定义 */
  buildingCode?: string;
  /** glb / ifc / 3dtiles 资源地址；为空视为未接入 */
  url?: string;
  /**
   * 合批后的紧凑网格（离线流水线产物，可选）。
   * 存在时优先加载，单个 draw call 渲染且保留逐构件显隐；缺失时回退解析 url 指向的 glb。
   */
  mesh?: string;
  /** 模型锚点经纬度；缺省时沿用关联楼栋的 origin */
  origin?: CampusOrigin;
  /** 模型实际尺寸（米，本地坐标、未乘 scale）：长 × 宽 × 高 */
  size?: { length: number; width: number; height: number };
  /** 构件清单 JSON：有则在该图层详情里渲染通用构件树并支持逐节点显隐 */
  components?: string;
  /** 水平旋转角（度），叠加在锚点 heading 之上 */
  rotation?: number;
  /** 统一缩放系数（glb 默认 1，即按米） */
  scale?: number;
  /** 贴地高度偏移（米），用于多层模型叠放时避免穿模 */
  heightOffset?: number;
  /** 图层透明度 0~1 */
  opacity?: number;
  /** 数据未接入时给用户的一句说明 */
  note?: string;
}

/**
 * 栅格图纸图层（总平面 / 分期规划图 / 地下管线图等）。
 *
 * 代码不写死任何一张图：manifest 里加一条配置即可出现图层行、可调透明度，
 * 编辑模式下可点选、拖动、缩放、旋转，参数存本机并支持复制回填。
 * 位置可用「四至」或「中心 + 实际尺寸（米）」二选一，rotation 为顺时针角度。
 */
export interface PlanLayer {
  id: string;
  name: string;
  /** 桌面端图片地址；为空视为未接入 */
  url?: string;
  /** 移动端图片地址，缺省回退 url */
  urlMobile?: string;
  /** 初始是否显示 */
  enabled?: boolean;
  /** 初始透明度 0~1 */
  alpha?: number;
  west?: number;
  south?: number;
  east?: number;
  north?: number;
  center?: { lng: number; lat: number };
  /** 图纸落地后的实际宽度 / 高度（米） */
  widthM?: number;
  heightM?: number;
  /** 顺时针旋转角（度） */
  rotation?: number;
  note?: string;
}

export interface BuildingManifest {
  code: string;
  name: string;
  type: string;
  floors: number;
  height: number;
  area: number;
  local: { x: number; y: number };
  origin: CampusOrigin;
  modelVersion: string;
  bim?: BimConfig;
}

export interface Manifest {
  campus: {
    code: string;
    name: string;
    origin: CampusOrigin;
    crs: string;
    note: string;
  };
  buildings: BuildingManifest[];
  /** 场景模型图层（GLB 模型 / IFC 模型 / 倾斜摄影），缺省时按空数组处理 */
  modelLayers?: ModelLayer[];
  /** 栅格图纸图层；缺省时回退到内置的一期总平面 */
  plans?: PlanLayer[];
}

export interface Metrics {
  summary: {
    areaWan: number;
    buildings: number;
    rooms: number;
    deviceOnline: number;
  };
}

export async function loadJson<T>(url: string): Promise<T> {
  // manifest 是位姿兜底基准：必须拿到随包最新版本，不能被 HTTP 缓存粘住
  const res = await fetch(withBase(url), { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} 加载失败: ${res.status}`);
  return (await res.json()) as T;
}
