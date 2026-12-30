import {
  LOCATE_BASIS_LABEL,
  STATUS_LABEL,
  type DeviceDataset,
  type DeviceStatus,
  type ResolvedDevice,
} from './types';

type BasisFilter = 'all' | DeviceStatus;

export interface DevicePanelOptions {
  onSelect: (device: ResolvedDevice | null) => void;
  onLocate: (device: ResolvedDevice) => void;
  onFilterChange: () => void;
}

const LIST_LIMIT = 200;

/**
 * 左侧「设备台账」面板：建筑 / 楼层 / 状态筛选 + 列表 + 详情。
 * 全部复用现有卡片样式，只增加少量 .device-* 类，不新增悬浮层。
 */
export class DevicePanel {
  private readonly root: HTMLElement;
  private readonly els: {
    buildings: HTMLElement;
    floors: HTMLElement;
    legend: HTMLElement;
    list: HTMLElement;
    empty: HTMLElement;
    detail: HTMLElement;
    hint: HTMLElement;
  };
  private readonly devices: ResolvedDevice[];
  private readonly rooms = new Map<string, string>();
  private readonly floors = new Map<string, string>();
  private readonly floorIndex = new Map<string, number>();
  private readonly buildingNames = new Map<string, string>();
  buildingId = 'all';
  floorId = 'all';
  status: BasisFilter = 'all';
  selectedId: string | null = null;
  private disabled = false;

  constructor(
    root: HTMLElement,
    dataset: DeviceDataset,
    devices: ResolvedDevice[],
    private readonly options: DevicePanelOptions
  ) {
    this.root = root;
    this.devices = devices;
    for (const room of dataset.rooms) this.rooms.set(room.id, room.name);
    for (const building of dataset.buildings) this.buildingNames.set(building.id, building.name);
    for (const floor of dataset.floors) {
      this.floors.set(floor.id, floor.name);
      this.floorIndex.set(floor.id, floor.level ?? 0);
    }
    const pick = (id: string) => {
      const el = root.querySelector(`#${id}`);
      if (!(el instanceof HTMLElement)) throw new Error(`设备面板缺少 #${id}`);
      return el;
    };
    this.els = {
      buildings: pick('deviceBuildings'),
      floors: pick('deviceFloors'),
      legend: pick('deviceLegend'),
      list: pick('deviceList'),
      empty: pick('deviceEmpty'),
      detail: pick('deviceDetail'),
      hint: pick('deviceHint'),
    };
    this.renderTabs();
    this.renderList();
  }

  private get buildingDevices(): ResolvedDevice[] {
    return this.buildingId === 'all'
      ? this.devices
      : this.devices.filter((device) => device.buildingId === this.buildingId);
  }

  private filtered(): ResolvedDevice[] {
    return this.buildingDevices.filter((device) => {
      if (this.floorId !== 'all' && device.floorId !== this.floorId) return false;
      if (this.status !== 'all' && device.status !== this.status) return false;
      return true;
    });
  }

  private renderTabs(): void {
    // 建筑
    const buildings = new Map<string, string>();
    buildings.set('all', '全部');
    for (const device of this.devices) {
      if (!buildings.has(device.buildingId)) buildings.set(device.buildingId, device.buildingId);
    }
    const nameOf = (id: string): string => this.buildingNames.get(id) ?? id;
    this.els.buildings.replaceChildren();
    for (const [id, label] of buildings) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'device-tab';
      button.dataset.building = id;
      button.textContent = id === 'all' ? label : nameOf(id);
      button.setAttribute('aria-pressed', String(this.buildingId === id));
      if (this.buildingId === id) button.classList.add('is-active');
      button.addEventListener('click', () => {
        this.buildingId = id;
        this.floorId = 'all';
        this.renderTabs();
        this.renderList();
        this.options.onFilterChange();
      });
      this.els.buildings.append(button);
    }

    // 楼层
    const floors = [...this.floors.entries()]
      .filter(([id]) => {
        if (this.buildingId === 'all') return true;
        return this.devices.some((device) => device.floorId === id && device.buildingId === this.buildingId);
      })
      .sort((a, b) => (this.floorIndex.get(a[0]) ?? 0) - (this.floorIndex.get(b[0]) ?? 0));
    this.els.floors.replaceChildren();
    const allButton = document.createElement('button');
    allButton.type = 'button';
    allButton.className = 'device-chip-btn';
    allButton.textContent = '全部楼层';
    allButton.setAttribute('aria-pressed', String(this.floorId === 'all'));
    if (this.floorId === 'all') allButton.classList.add('is-active');
    allButton.addEventListener('click', () => {
      this.floorId = 'all';
      this.renderTabs();
      this.renderList();
      this.options.onFilterChange();
    });
    this.els.floors.append(allButton);
    for (const [id, name] of floors) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'device-chip-btn';
      button.textContent = name;
      button.dataset.floor = id;
      button.setAttribute('aria-pressed', String(this.floorId === id));
      if (this.floorId === id) button.classList.add('is-active');
      button.addEventListener('click', () => {
        this.floorId = id;
        this.renderTabs();
        this.renderList();
        this.options.onFilterChange();
      });
      this.els.floors.append(button);
    }

    // 状态图例（可点选筛选）
    const counts: Record<DeviceStatus, number> = { normal: 0, alarm: 0, offline: 0 };
    for (const device of this.buildingDevices) counts[device.status] += 1;
    this.els.legend.replaceChildren();
    for (const status of ['normal', 'alarm', 'offline'] as DeviceStatus[]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `device-legend__item device-legend__item--${status}`;
      button.setAttribute('aria-pressed', String(this.status === status));
      if (this.status === status) button.classList.add('is-active');
      const dot = document.createElement('span');
      dot.className = `device-dot device-dot--${status}`;
      const text = document.createElement('span');
      text.textContent = `${STATUS_LABEL[status]} ${counts[status]}`;
      button.append(dot, text);
      button.addEventListener('click', () => {
        this.status = this.status === status ? 'all' : status;
        this.renderTabs();
        this.renderList();
        this.options.onFilterChange();
      });
      this.els.legend.append(button);
    }
  }

  private renderList(): void {
    const rows = this.filtered();
    this.els.list.replaceChildren();
    this.els.empty.hidden = rows.length > 0;
    const total = this.buildingDevices.length;
    const bound = this.buildingDevices.filter((device) => device.resolvedBasis === 'component').length;
    this.els.hint.textContent = `${rows.length}/${total} 台 · 构件绑定 ${bound} 台`;

    for (const device of rows.slice(0, LIST_LIMIT)) {
      const item = document.createElement('li');
      item.className = 'device-item';
      item.dataset.id = device.id;
      if (device.id === this.selectedId) item.classList.add('is-active');

      const dot = document.createElement('span');
      dot.className = `device-dot device-dot--${device.status}`;

      const main = document.createElement('span');
      main.className = 'device-item__main';
      const name = document.createElement('b');
      name.textContent = device.name;
      const meta = document.createElement('small');
      const roomName = device.roomId ? this.rooms.get(device.roomId) : '';
      const floorName = device.floorId ? this.floors.get(device.floorId) : '';
      meta.textContent = [floorName, roomName].filter(Boolean).join(' · ') || '位置待补充';
      main.append(name, meta);

      const tags = document.createElement('span');
      tags.className = 'device-item__tags';
      const badge = document.createElement('span');
      badge.className = `device-badge device-badge--${device.locateBasis === 'unlocated' ? 'unlocated' : 'ok'}`;
      badge.textContent = device.locateBasis === 'unlocated' ? '未上图' : LOCATE_BASIS_LABEL[device.resolvedBasis];
      const demo = document.createElement('span');
      demo.className = 'device-demo device-demo--sm';
      demo.textContent = '演示';
      tags.append(badge, demo);

      item.append(dot, main, tags);
      item.addEventListener('click', () => {
        this.setSelected(device.id, { scroll: false });
        this.options.onSelect(device);
      });
      this.els.list.append(item);
    }

    if (rows.length > LIST_LIMIT) {
      const more = document.createElement('li');
      more.className = 'device-more';
      more.textContent = `另有 ${rows.length - LIST_LIMIT} 台，请用上方筛选查看`;
      this.els.list.append(more);
    }
    this.renderDetail();
  }

  private renderDetail(): void {
    const device = this.devices.find((row) => row.id === this.selectedId);
    if (!device) {
      this.els.detail.hidden = true;
      this.els.detail.replaceChildren();
      return;
    }
    this.els.detail.hidden = false;
    this.els.detail.replaceChildren();

    const head = document.createElement('div');
    head.className = 'device-detail__hd';
    const title = document.createElement('b');
    title.textContent = device.name;
    const demo = document.createElement('span');
    demo.className = 'device-demo';
    demo.textContent = '演示数据';
    head.append(title, demo);

    const dl = document.createElement('dl');
    const add = (key: string, value: string) => {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dl.append(dt, dd);
    };
    add('类型', `${device.type}${device.category ? ` · ${device.category}` : ''}`);
    add('所属房间', (device.roomId && this.rooms.get(device.roomId)) || '未登记');
    add('楼层', (device.floorId && this.floors.get(device.floorId)) || '未登记');
    add('状态', STATUS_LABEL[device.status]);
    add('更新时间', device.updatedAt ? new Date(device.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '—');
    const hostLabel = typeof device.attrs?.hostLabel === 'string' ? device.attrs.hostLabel : '';
    const hostIfcType = typeof device.attrs?.hostIfcType === 'string' ? device.attrs.hostIfcType : '';
    if (device.componentNodeName) {
      add(
        '绑定构件',
        `${device.componentNodeName}${hostLabel ? ` · ${hostLabel}` : ''}${hostIfcType ? `（${hostIfcType}）` : ''}`
      );
    }
    add(
      '定位依据',
      device.resolvedBasis === 'component'
        ? '构件几何中心'
        : LOCATE_BASIS_LABEL[device.resolvedBasis]
    );
    if (device.resolutionNote) {
      add(
        '说明',
        device.resolutionNote.startsWith('演示绑定')
          ? '演示数据，位置待确认'
          : device.resolutionNote
      );
    }

    const actions = document.createElement('div');
    actions.className = 'device-detail__actions';
    const locate = document.createElement('button');
    locate.type = 'button';
    locate.className = 'device-locate';
    locate.textContent = device.position ? '定位到设备' : '暂不可定位';
    locate.disabled = !device.position;
    locate.addEventListener('click', () => this.options.onLocate(device));
    actions.append(locate);

    this.els.detail.append(head, dl, actions);
  }

  setSelected(id: string | null, options: { scroll?: boolean; reveal?: boolean } = {}): void {
    this.selectedId = id;
    if (id && options.reveal !== false) {
      const device = this.devices.find((row) => row.id === id);
      if (device) {
        let changed = false;
        if (this.buildingId !== 'all' && this.buildingId !== device.buildingId) {
          this.buildingId = device.buildingId;
          this.floorId = 'all';
          changed = true;
        }
        if (this.floorId !== 'all' && this.floorId !== device.floorId) {
          this.floorId = 'all';
          changed = true;
        }
        if (this.status !== 'all' && this.status !== device.status) {
          this.status = 'all';
          changed = true;
        }
        if (changed) {
          this.renderTabs();
          this.options.onFilterChange();
        }
      }
    }
    this.renderList();
    if (id && options.scroll) {
      const row = this.els.list.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
      row?.scrollIntoView({ block: 'nearest' });
    }
  }

  /** 位姿变化后替换为最新解析结果（对象引用保持，面板选中态不丢） */
  refreshDevices(devices: ResolvedDevice[]): void {
    this.devices.splice(0, this.devices.length, ...devices);
    this.renderTabs();
    this.renderList();
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    this.root.classList.toggle('is-disabled', disabled);
    if (disabled) this.els.hint.textContent = '编辑模式已隐藏';
    else this.renderList();
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  open(): void {
    const details = this.root as HTMLDetailsElement;
    if (details.tagName === 'DETAILS') details.open = true;
  }
}
