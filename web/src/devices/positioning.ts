import { Cartesian3 } from 'cesium';
import type { DeviceDataset, ResolvedDevice } from './types';

/** 定位只需要模型 handle 的这两项只读能力，不依赖具体实现 */
export interface DeviceAnchorHandle {
  getComponentWorldPosition?(name: string): Cartesian3 | null;
  localToWorld?(local: [number, number, number]): Cartesian3;
  /** 设备聚焦：只保留目标构件正常显示，所属建筑其余构件弱化为 80% 透明 */
  focusComponents?(names: string[], dimOpacity?: number): boolean;
  /** 将相机对准构件真实几何包围盒中心（可指定俯角并抬高机位避免室内遮挡） */
  locateComponents?(names: string[], options?: { pitch?: number; minRange?: number; raiseAboveRoof?: boolean }): boolean;
  clearComponentFocus?(): void;
}

const toLocal = (value: unknown): [number, number, number] | null => {
  if (!Array.isArray(value) || value.length < 3) return null;
  const [x, y, z] = value.map(Number);
  return [x, y, z].every(Number.isFinite) ? [x, y, z] : null;
};

/**
 * 逐台解析真实落点。
 * 优先级：构件 → 房间 → 楼层；任一环节缺数据就如实降级并写明原因，不硬编坐标。
 */
export function resolvePositions(
  dataset: DeviceDataset,
  handles: Map<string, DeviceAnchorHandle>
): ResolvedDevice[] {
  const buildingById = new Map(dataset.buildings.map((building) => [building.id, building]));
  const roomById = new Map(dataset.rooms.map((room) => [room.id, room]));
  const floorById = new Map(dataset.floors.map((floor) => [floor.id, floor]));

  return dataset.devices.map((device) => {
    const building = buildingById.get(device.buildingId);
    const handle = building ? handles.get(building.modelLayerId) : undefined;
    const floor = device.floorId ? floorById.get(device.floorId) : undefined;
    const room = device.roomId ? roomById.get(device.roomId) : undefined;
    const base = { ...device, modelLayerId: building?.modelLayerId ?? '' };

    if (device.locateBasis === 'component') {
      const name = device.componentNodeName;
      const position = name && handle?.getComponentWorldPosition ? handle.getComponentWorldPosition(name) : null;
      if (position) return { ...base, resolvedBasis: 'component', position };
      // 构件缺失：退到房间，再退到楼层
      const roomLocal = toLocal(room?.centerLocal);
      if (roomLocal && handle?.localToWorld) {
        return {
          ...base,
          resolvedBasis: 'room',
          position: handle.localToWorld(roomLocal),
          resolutionNote: '构件不可用，已降级为房间定位',
        };
      }
    }

    if (device.locateBasis === 'room' || device.locateBasis === 'component') {
      const local = toLocal(device.anchorLocal) ?? toLocal(room?.centerLocal);
      if (local && handle?.localToWorld) {
        return {
          ...base,
          resolvedBasis: 'room',
          position: handle.localToWorld(local),
          resolutionNote:
            device.locateBasis === 'component' ? '构件不可用，已降级为房间定位' : undefined,
        };
      }
    }

    if (device.locateBasis !== 'unlocated') {
      const elevation = floor?.elevation;
      const anchor = toLocal(device.anchorLocal);
      const local: [number, number, number] | null =
        anchor ?? (elevation === null || elevation === undefined ? null : [0, 0, elevation + 1.2]);
      if (local && handle?.localToWorld) {
        return {
          ...base,
          resolvedBasis: 'floor',
          position: handle.localToWorld(local),
          resolutionNote:
            device.locateBasis === 'component' || device.locateBasis === 'room'
              ? '房间缺失，已降级为楼层定位'
              : undefined,
        };
      }
    }

    return {
      ...base,
      resolvedBasis: 'unlocated',
      position: null,
      resolutionNote:
        device.locateBasis === 'unlocated'
          ? typeof device.attrs?.note === 'string' && device.attrs.note
            ? device.attrs.note
            : '缺少楼层 / 房间信息，暂未定位'
          : '模型未就绪，暂不上图',
    };
  });
}
