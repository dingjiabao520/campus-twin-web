import {
  BillboardCollection,
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Color,
  DistanceDisplayCondition,
  Intersect,
  NearFarScalar,
  type Viewer,
} from 'cesium';
import { flyToBox } from '../cesium/flyToBox';
import { STATUS_COLOR, type ResolvedDevice } from './types';

/**
 * 设备点图层。
 *
 * 性能约定：
 * - 不逐帧遍历设备；只在相机变化节流（250ms）后按「建筑包围球 + 距离」裁剪；
 * - 每台设备只是一个 billboard，按状态共享画布贴图，不额外加载资源；
 * - 首屏/拖拽期间不做任何同步计算，模型就绪后异步创建。
 */

const MAX_VISIBLE = 1500;
const NEAR = 30;
const FAR = 1400;
const CULL_DISTANCE = 3200;
const THROTTLE_MS = 250;

const ICON_SIZE = 34;

function makeIcon(color: string, ring: string): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = ICON_SIZE;
  canvas.height = ICON_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const c = ICON_SIZE / 2;
  // 外发光
  const glow = ctx.createRadialGradient(c, c, 2, c, c, c);
  glow.addColorStop(0, color);
  glow.addColorStop(0.55, `${color}66`);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(c, c, c, 0, Math.PI * 2);
  ctx.fill();
  // 实心点 + 白边
  ctx.beginPath();
  ctx.arc(c, c, 6.2, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = ring;
  ctx.stroke();
  return canvas;
}

function makeHalo(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 56;
  canvas.height = 56;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.beginPath();
  ctx.arc(28, 28, 22, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#5ee7ff';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(28, 28, 28, 0, Math.PI * 2);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(94,231,255,0.35)';
  ctx.stroke();
  return canvas;
}

interface DeviceBillboard {
  device: ResolvedDevice;
  billboard: ReturnType<BillboardCollection['add']>;
}

export type DeviceFilter = (device: ResolvedDevice) => boolean;

export class DeviceLayer {
  private readonly collection: BillboardCollection;
  private readonly halo: BillboardCollection;
  private readonly icons: Record<string, HTMLCanvasElement>;
  private readonly rows: DeviceBillboard[] = [];
  private readonly byId = new Map<string, DeviceBillboard>();
  private readonly groupOf = new Map<string, DeviceBillboard[]>();
  private readonly spheres = new Map<string, BoundingSphere>();
  private filter: DeviceFilter = () => true;
  private selectedId: string | null = null;
  private enabled = true;
  private destroyCamera: (() => void) | null = null;
  private timer = 0;
  private queued = false;

  constructor(
    private readonly viewer: Viewer,
    private readonly options: {
      getBuildingSphere?: (layerId: string) => BoundingSphere | null;
      isLayerEnabled?: (layerId: string) => boolean;
    } = {}
  ) {
    this.icons = {
      normal: makeIcon(STATUS_COLOR.normal, 'rgba(255,255,255,0.92)'),
      alarm: makeIcon(STATUS_COLOR.alarm, 'rgba(255,255,255,0.92)'),
      offline: makeIcon(STATUS_COLOR.offline, 'rgba(255,255,255,0.75)'),
    };
    this.collection = new BillboardCollection({ scene: viewer.scene });
    this.halo = new BillboardCollection({ scene: viewer.scene });
    viewer.scene.primitives.add(this.collection);
    viewer.scene.primitives.add(this.halo);

    const onCamera = () => this.schedule();
    viewer.camera.changed.addEventListener(onCamera);
    viewer.camera.moveEnd.addEventListener(onCamera);
    this.destroyCamera = () => {
      viewer.camera.changed.removeEventListener(onCamera);
      viewer.camera.moveEnd.removeEventListener(onCamera);
    };
  }

  setDevices(devices: ResolvedDevice[]): void {
    this.collection.removeAll();
    this.halo.removeAll();
    this.rows.length = 0;
    this.byId.clear();
    this.groupOf.clear();
    this.spheres.clear();

    let placed = 0;
    for (const device of devices) {
      if (!device.position) continue;
      if (placed >= MAX_VISIBLE) break;
      placed += 1;
      const billboard = this.collection.add({
        position: device.position,
        image: this.icons[device.status] ?? this.icons.normal,
        id: { __deviceId: device.id },
        width: 22,
        height: 22,
        verticalOrigin: 0,
        scaleByDistance: new NearFarScalar(NEAR, 1.15, FAR, 0.55),
        translucencyByDistance: new NearFarScalar(NEAR, 1, FAR, 0.35),
        distanceDisplayCondition: new DistanceDisplayCondition(NEAR * 0.6, FAR),
        // 设备在楼内/地下也要可见可点，否则负一层车位永远点不到
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
      const row = { device, billboard };
      this.rows.push(row);
      this.byId.set(device.id, row);
      const key = device.buildingId;
      const list = this.groupOf.get(key) ?? [];
      list.push(row);
      this.groupOf.set(key, list);
    }
    this.selectedId = null;
    this.refresh();
  }

  setFilter(filter: DeviceFilter): void {
    this.filter = filter;
    this.refresh();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.collection.show = enabled;
    this.halo.show = enabled;
    if (enabled) this.schedule();
  }

  select(id: string | null): ResolvedDevice | null {
    this.selectedId = id;
    const row = id ? this.byId.get(id) : null;
    if (!row) {
      this.halo.show = false;
      this.viewer.scene.requestRender();
      return null;
    }
    this.halo.removeAll();
    this.halo.show = this.enabled;
    const device = row.device;
    if (device.position) {
      this.halo.add({
        position: device.position,
        image: makeHalo(),
        width: 42,
        height: 42,
        scaleByDistance: new NearFarScalar(NEAR, 1, FAR, 0.5),
        distanceDisplayCondition: new DistanceDisplayCondition(NEAR * 0.6, FAR),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
    this.viewer.scene.requestRender();
    return device;
  }

  /** 点选：先 drillPick，避免建筑面片挡住被遮挡的设备点；只读，不动相机 */
  pick(position: Cartesian2): ResolvedDevice | null {
    if (!this.enabled) return null;
    const picked = this.viewer.scene.drillPick(position, 8);
    for (const item of picked) {
      const id = (item?.id as { __deviceId?: string } | undefined)?.__deviceId;
      if (!id) continue;
      const row = this.byId.get(id);
      if (row?.billboard.show) return row.device;
    }
    return null;
  }

  /** 显式定位：只有用户点「定位」或列表时才调用 */
  flyTo(device: ResolvedDevice): void {
    if (!device.position) return;
    flyToBox(this.viewer, device.position, 3.2, { minRange: 26, duration: 0.9 });
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    this.timer = window.setTimeout(() => {
      this.queued = false;
      this.refresh();
    }, THROTTLE_MS);
  }

  /** 按建筑分组做视锥 / 距离 / 图层显隐 / 筛选裁剪，避免逐台计算 */
  private refresh(): void {
    if (!this.enabled) {
      this.collection.show = false;
      this.halo.show = false;
      return;
    }
    this.collection.show = true;
    if (this.selectedId) this.halo.show = true;

    const camera = this.viewer.camera;
    const culling = camera.frustum.computeCullingVolume(
      camera.positionWC,
      camera.directionWC,
      camera.upWC
    );

    for (const [buildingId, list] of this.groupOf) {
      const first = list[0]?.device;
      if (!first) continue;
      let sphere = this.spheres.get(buildingId);
      if (!sphere) {
        const provided = this.options.getBuildingSphere?.(first.modelLayerId ?? '');
        if (provided) {
          sphere = provided;
        } else {
          const center = Cartesian3.clone(first.position ?? Cartesian3.ZERO);
          let radius = 1;
          for (const row of list) {
            if (row.device.position) radius = Math.max(radius, Cartesian3.distance(center, row.device.position));
          }
          sphere = new BoundingSphere(center, radius + 6);
        }
        this.spheres.set(buildingId, sphere);
      }
      const distance = Cartesian3.distance(camera.positionWC, sphere.center);
      const layerOn = first.modelLayerId ? this.options.isLayerEnabled?.(first.modelLayerId) !== false : true;
      const visible =
        layerOn && distance < CULL_DISTANCE && culling.computeVisibility(sphere) !== Intersect.OUTSIDE;
      for (const row of list) {
        row.billboard.show = visible && Boolean(row.device.position) && this.filter(row.device);
      }
    }
    // 选中点自身也参与筛选（取消筛掉时隐藏高亮）
    if (this.selectedId) {
      const row = this.byId.get(this.selectedId);
      if (row && !this.filter(row.device)) {
        this.halo.show = false;
      }
    }
    this.viewer.scene.requestRender();
  }

  /** 位姿 / 数据变化后重算落点 */
  applyPositions(devices: ResolvedDevice[]): void {
    // 上图状态发生变化（例如模型就绪后由未上图变为可定位）时整体重建，避免旧 null 行无法补点
    const needsRebuild = devices.some((device) => this.byId.has(device.id) !== Boolean(device.position));
    if (needsRebuild) {
      const selected = this.selectedId;
      this.setDevices(devices);
      if (selected) this.select(selected);
      return;
    }
    for (const device of devices) {
      const row = this.byId.get(device.id);
      if (!row || !device.position) continue;
      row.device.position = device.position;
      row.device.resolvedBasis = device.resolvedBasis;
      row.device.resolutionNote = device.resolutionNote;
      row.billboard.position = device.position;
    }
    this.spheres.clear();
    this.refresh();
  }

  destroy(): void {
    this.destroyCamera?.();
    window.clearTimeout(this.timer);
    this.viewer.scene.primitives.remove(this.collection);
    this.viewer.scene.primitives.remove(this.halo);
  }

  get count(): number {
    return this.rows.length;
  }
}
