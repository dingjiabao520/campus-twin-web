import { BoundingSphere, type Viewer } from 'cesium';
import { DeviceLayer } from './deviceLayer';
import { DevicePanel } from './devicePanel';
import { resolvePositions, type DeviceAnchorHandle } from './positioning';
import { createDeviceSource } from './source';
import type { DeviceDataset, ResolvedDevice } from './types';

export type { ResolvedDevice } from './types';

export interface DeviceRuntimeOptions {
  viewer: Viewer;
  /** manifest.modelLayers[].id → 模型 handle */
  modelHandles: Map<string, DeviceAnchorHandle>;
  /** 图层显隐：设备点跟随所属建筑模型 */
  isLayerEnabled?: (layerId: string) => boolean;
  /** 建筑世界包围球：用于视锥裁剪 */
  getBuildingSphere?: (layerId: string) => BoundingSphere | null;
  onToast?: (message: string) => void;
}

export interface DeviceRuntime {
  /** 点选命中：只读，不动相机 */
  pick(position: import('cesium').Cartesian2): ResolvedDevice | null;
  select(id: string | null): ResolvedDevice | null;
  locate(id: string): void;
  setMode(mode: 'demo' | 'edit'): void;
  debugInfo(): {
    total: number;
    located: number;
    unlocated: number;
    component: number;
    room: number;
    floor: number;
    source: string;
    visible: number;
  };
  /** 自动化验收用：逐台落点（只读） */
  debugDevices(): Array<{
    id: string;
    name: string;
    buildingId: string;
    floorId: string | null;
    locateBasis: string;
    resolvedBasis: string;
    status: string;
    componentNodeName: string | null;
    modelLayerId: string;
    anchorLocal: [number, number, number] | null;
    position: { x: number; y: number; z: number } | null;
  }>;
  destroy(): void;
}

/**
 * 初始化设备台账（P0）：
 * 模型就绪后异步加载数据 → 解析真实落点 → 建点图层 + 左侧面板。
 * 任何一步失败只降级（面板提示），不影响模型、相机与既有交互。
 */
export async function initDevices(options: DeviceRuntimeOptions): Promise<DeviceRuntime | null> {
  const root = document.getElementById('groupDevices');
  if (!root) {
    console.warn('[devices] 页面缺少 #groupDevices，设备台账未启用');
    return null;
  }

  let dataset: DeviceDataset;
  try {
    dataset = await createDeviceSource().load();
  } catch (error) {
    console.warn('[devices] 设备数据加载失败', error);
    options.onToast?.('设备台账暂不可用');
    return null;
  }

  let resolved: ResolvedDevice[] = resolvePositions(dataset, options.modelHandles);
  const layer = new DeviceLayer(options.viewer, {
    getBuildingSphere: options.getBuildingSphere,
    isLayerEnabled: options.isLayerEnabled,
  });
  layer.setDevices(resolved);

  let selectedDeviceId: string | null = null;
  let focusedHandle: DeviceAnchorHandle | null = null;
  /** 清除选中设备造成的建筑半透明聚焦 */
  const clearModelFocus = (): void => {
    focusedHandle?.clearComponentFocus?.();
    focusedHandle = null;
    options.viewer.scene.requestRender();
  };
  /**
   * 选中设备时聚焦所属建筑：有绑定构件则仅高亮该构件，其余构件 80% 透明；
   * 房间/楼层级设备无独立构件时整栋弱化，保证内部设备点位可见。
   */
  const applyModelFocus = (device: ResolvedDevice | null): void => {
    clearModelFocus();
    if (!device || !device.modelLayerId) return;
    const handle = options.modelHandles.get(device.modelLayerId);
    if (!handle?.focusComponents) return;
    const componentName =
      device.resolvedBasis === 'component' && device.componentNodeName ? device.componentNodeName : null;
    let ok = componentName ? handle.focusComponents([componentName], 0.08) : false;
    if (!ok) ok = handle.focusComponents([], 0.2);
    if (ok) {
      focusedHandle = handle;
      options.viewer.scene.requestRender();
    }
  };

  /** 定位相机：构件绑定设备直接对准宿主构件真实几何包围盒，其余退回点位飞行 */
  const locateDevice = (device: ResolvedDevice): void => {
    const handle = options.modelHandles.get(device.modelLayerId);
    if (
      device.resolvedBasis === 'component' &&
      device.componentNodeName &&
      handle?.locateComponents?.([device.componentNodeName], {
        pitch: -Math.PI / 3,
        minRange: 22,
        raiseAboveRoof: true,
      })
    ) {
      return;
    }
    layer.flyTo(device);
  };

  const panel = new DevicePanel(root, dataset, resolved, {
    onSelect: (device) => {
      if (!device) return;
      selectedDeviceId = device.id;
      layer.select(device.id);
      panel.setSelected(device.id, { scroll: false, reveal: false });
      applyModelFocus(device);
    },
    onLocate: (device) => {
      selectedDeviceId = device.id;
      layer.select(device.id);
      panel.setSelected(device.id, { scroll: false, reveal: false });
      applyModelFocus(device);
      locateDevice(device);
    },
    onFilterChange: () => applyFilter(),
  });

  const applyFilter = (): void => {
    layer.setFilter((device) => {
      if (panel.buildingId !== 'all' && device.buildingId !== panel.buildingId) return false;
      if (panel.floorId !== 'all' && device.floorId !== panel.floorId) return false;
      if (panel.status !== 'all' && device.status !== panel.status) return false;
      return true;
    });
  };

  const reposition = (): void => {
    resolved = resolvePositions(dataset, options.modelHandles);
    layer.applyPositions(resolved);
    panel.refreshDevices(resolved);
    if (selectedDeviceId) {
      const selected = resolved.find((row) => row.id === selectedDeviceId);
      if (selected) {
        layer.select(selected.id);
        applyModelFocus(selected);
      }
    }
  };

  let mode: 'demo' | 'edit' = 'demo';
  const setMode = (next: 'demo' | 'edit'): void => {
    if (mode === next) return;
    mode = next;
    const enabled = next === 'demo';
    if (!enabled) clearModelFocus();
    layer.setEnabled(enabled);
    panel.setDisabled(!enabled);
    if (enabled) {
      reposition();
      if (selectedDeviceId) {
        applyModelFocus(resolved.find((row) => row.id === selectedDeviceId) ?? null);
      }
    }
  };

  applyFilter();

  return {
    pick: (position) => layer.pick(position),
    select: (id) => {
      if (id === null) {
        selectedDeviceId = null;
        layer.select(null);
        panel.setSelected(null, { reveal: false });
        applyModelFocus(null);
        return null;
      }
      const device = resolved.find((row) => row.id === id) ?? null;
      if (!device) return null;
      selectedDeviceId = id;
      panel.open();
      panel.setSelected(id, { scroll: true });
      layer.select(id);
      applyModelFocus(device);
      return device;
    },
    locate: (id) => {
      const device = resolved.find((row) => row.id === id);
      if (device) {
        selectedDeviceId = id;
        layer.select(id);
        applyModelFocus(device);
        locateDevice(device);
      }
    },
    setMode,
    debugInfo: () => {
      const located = resolved.filter((device) => device.position);
      return {
        total: resolved.length,
        located: located.length,
        unlocated: resolved.length - located.length,
        component: resolved.filter((device) => device.resolvedBasis === 'component').length,
        room: resolved.filter((device) => device.resolvedBasis === 'room').length,
        floor: resolved.filter((device) => device.resolvedBasis === 'floor').length,
        source: dataset.source,
        visible: layer.count,
      };
    },
    debugDevices: () =>
      resolved.map((device) => ({
        id: device.id,
        name: device.name,
        buildingId: device.buildingId,
        floorId: device.floorId,
        locateBasis: device.locateBasis,
        resolvedBasis: device.resolvedBasis,
        status: device.status,
        componentNodeName: device.componentNodeName,
        modelLayerId: device.modelLayerId,
        anchorLocal: device.anchorLocal,
        position: device.position
          ? { x: device.position.x, y: device.position.y, z: device.position.z }
          : null,
      })),
    destroy: () => {
      layer.destroy();
      panel.setDisabled(true);
    },
  };
}
