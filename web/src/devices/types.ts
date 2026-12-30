/**
 * 设备台账（园区-建筑-楼层-房间-设备）类型定义。
 * 与 data/devices.json / GET /api/devices 同一口径，字段可扩展（attrs / 新增可选字段）。
 */

export type LocateBasis = 'component' | 'room' | 'floor' | 'unlocated';
export type DeviceStatus = 'normal' | 'alarm' | 'offline';
export type DeviceDataSource = 'demo' | 'ledger';

export interface DeviceBuilding {
  id: string;
  name: string;
  /** 对应 manifest.modelLayers[].id，设备定位与显隐跟随该模型 */
  modelLayerId: string;
  componentManifest?: string | null;
  /** 模型局部坐标（mesh 系）外框中心 */
  centerLocal: [number, number, number] | null;
  size: [number, number, number] | null;
  source?: DeviceDataSource;
}

export interface DeviceFloor {
  id: string;
  buildingId: string;
  storey: string;
  level: number | null;
  name: string;
  /** 模型局部坐标下的楼层标高（米） */
  elevation: number | null;
  source?: string;
}

export interface DeviceRoom {
  id: string;
  buildingId: string;
  floorId: string;
  name: string;
  /** 房间锚点（模型局部坐标），由真实外框推算时 source=footprint-quadrant */
  centerLocal: [number, number, number] | null;
  source?: string;
}

export interface Device {
  id: string;
  name: string;
  type: string;
  category: string;
  buildingId: string;
  floorId: string | null;
  roomId: string | null;
  /** 真实构件节点名（batchedModel 的 cid 名称）；locateBasis=component 时必填 */
  componentNodeName: string | null;
  locateBasis: LocateBasis;
  status: DeviceStatus;
  updatedAt: string;
  source: DeviceDataSource;
  /** room / floor 档的模型局部落点；component 档为空，运行时按构件实时解析 */
  anchorLocal: [number, number, number] | null;
  attrs?: Record<string, unknown>;
}

export interface DeviceCounts {
  total: number;
  locatable: number;
  ratio: number;
  component: number;
  room: number;
  floor: number;
  unlocated: number;
}

export interface DeviceDataset {
  schema: string;
  generatedAt?: string;
  source: DeviceDataSource;
  buildings: DeviceBuilding[];
  floors: DeviceFloor[];
  rooms: DeviceRoom[];
  devices: Device[];
  meta?: {
    counts?: Record<string, DeviceCounts>;
    notes?: string[];
    total?: number;
    filters?: unknown;
  };
}

/** 运行时解析结果：真实落点与最终定位依据（可能因构件缺失而降级） */
export interface ResolvedDevice extends Device {
  /** 所属建筑对应的模型图层 id（设备点跟随该模型显隐） */
  modelLayerId: string;
  resolvedBasis: LocateBasis;
  position: import('cesium').Cartesian3 | null;
  /** 降级 / 无法上图的原因，展示在详情里 */
  resolutionNote?: string;
}

export const LOCATE_BASIS_LABEL: Record<LocateBasis, string> = {
  component: '构件绑定',
  room: '房间（推算）',
  floor: '仅楼层',
  unlocated: '未上图',
};

export const STATUS_LABEL: Record<DeviceStatus, string> = {
  normal: '正常',
  alarm: '告警',
  offline: '离线',
};

export const STATUS_COLOR: Record<DeviceStatus, string> = {
  normal: '#22d3a6',
  alarm: '#ff5a6a',
  offline: '#8ea3b8',
};
