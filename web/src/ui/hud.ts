import type { LayerKey } from '../cesium/layers/campusLayer';
import type { ViewKey } from '../cesium/cameraDirector';
import type { ModelPose } from '../cesium/layers/pose';
import type { ImagerySourceKey } from '../config/imagery';
import type { UiMode } from './mode';
import { DEFAULT_VIEW_PREFS, type ViewPrefs } from '../cesium/viewSettings';

export interface SelectionInfo {
  name: string;
  sub: string;
  /** 右上角标签，如「GLB 模型」「建筑」 */
  tag: string;
  /** 详情卡字段（按真实可得数据生成） */
  fields: Array<{ label: string; value: string }>;
  /** 数据不全时的补充说明 */
  note?: string;
}

export interface ObjectChip {
  id: string;
  name: string;
  active: boolean;
}

export interface ImageryUiState {
  source: ImagerySourceKey;
  labels: boolean;
  hasTianditu: boolean;
  fallback: boolean;
}

/** 位姿来源：服务端共享 / 本机草稿 / 离线缓存 / manifest 配置 */
export type PoseSource = 'server' | 'draft' | 'offline' | 'config';

const POSE_SOURCE_LABEL: Record<PoseSource, string> = {
  server: '云端',
  draft: '草稿',
  offline: '离线',
  config: '默认',
};

export interface HudCallbacks {
  onView(key: ViewKey): void;
  onTheme(night: boolean): void;
  onLayer(key: LayerKey, visible: boolean): void;
  /** 对外通道图层（天地图驾车规划）显隐 */
  onExternalRoutesVisible(visible: boolean): void;
  onPlanVisible(id: string, visible: boolean): void;
  onPlanAlpha(id: string, alpha: number): void;
  /** 模型图层（GLB / IFC / 倾斜摄影）独立开关与透明度 */
  onModelLayer(id: string, visible: boolean): void;
  onModelOpacity(id: string, alpha: number): void;
  /** 模型浏览器：选择 / Ctrl（⌘）多选、定位与筛选结果批量显隐 */
  onModelSelect(id: string, additive: boolean): void;
  onModelLocate(id: string): void;
  onModelBulkVisible(ids: string[], visible: boolean): void;
  /** 编辑模式：重命名模型（name 已去除首尾空白），由外层负责本机缓存与云端同步 */
  onModelRename(id: string, name: string): void;
  /** 右侧对象切换：快速跳到另一个已接入模型 */
  onObjectSelect(id: string): void;
  /** 校准面板实时改位姿 */
  onModelPose(id: string, pose: ModelPose): void;
  /** 恢复 manifest 初始位姿并清掉本地缓存 */
  onModelPoseReset(id: string): void;
  /** 底部 dock：打开校内导航 / 开始或结束场景漫游 */
  onNav(): void;
  onTour(): void;
  onZoom(delta: number): void;
  onReset(): void;
  onImagerySource(key: ImagerySourceKey): void;
  onImageryLabels(on: boolean): void;
  /** 右上角「编辑」入口：演示/编辑模式切换 */
  onModeToggle(): void;
  /** 右上角「流畅」入口：低配降级开关 */
  onQualityToggle(): void;
  /** 视角手感设置（灵敏度 / 纵向反转）变化，由外层持久化并下发到相机控制器 */
  onViewPrefsChange(prefs: ViewPrefs): void;
  /** 右下角「跟随选中对象」开关 */
  onFollowToggle(): void;
  /** 图层面板「调整」：选中/取消选中某张图纸，控制该图手柄显隐 */
  onPlanAdjust(id: string, on: boolean): void;
  /** 图纸校准：数值输入 / 手柄拖动，commit=true 表示落本机缓存 */
  onPlanParams(id: string, params: PlanParams, commit: boolean): void;
  onPlanReset(id: string): void;
  /** 复制参数：由外层拼好可直接回填 manifest 的 JSON 片段 */
  onPlanCopy(id: string, text: string): void;
}

export interface PlanParams {
  lng: number;
  lat: number;
  widthM: number;
  heightM: number;
  rotation: number;
}

/** 图层面板里的一行图纸：manifest 配几张就渲染几行 */
export interface PlanLayerUiState {
  id: string;
  name: string;
  available: boolean;
  visible: boolean;
  /** 0~1 */
  alpha: number;
  note?: string;
}

export interface ModelLayerUiState {
  id: string;
  name: string;
  type: 'bim' | 'glb' | 'ifc' | '3dtiles';
  buildingCode?: string;
  /** 同源实例分组依据，通常为 mesh 或 url */
  resourceKey?: string;
  /** manifest 中的可选界面分组标签 */
  group?: string;
  /** 数据是否已接入；false 时开关置灰并显示「未接入」 */
  available: boolean;
  enabled: boolean;
  /** 0~1 */
  opacity: number;
  /** 未接入 / 加载失败时给用户的一句说明 */
  note?: string;
  /** 是否显示构件数（台账计数） */
  showCount?: boolean;
  /** 位姿来源：云端共享 / 本机草稿（仅编辑态）/ manifest 配置 */
  poseSource?: PoseSource;
  /** glb 图层可展开「模型校准」：当前位姿 + manifest 默认值 */
  calibration?: { pose: ModelPose; defaults: ModelPose; stored: boolean };
}

export type DockMode = 'overview' | 'nav' | 'tour';

export interface HudHandle {
  setLoading(progress: number, text?: string): void;
  hideLoading(): void;
  toast(message: string, duration?: number): void;
  setMetrics(summary: { areaWan: number; buildings: number }): void;
  setSelection(info: SelectionInfo): void;
  /** 右侧当前对象下拉框：只列已接入的模型 */
  setObjects(objects: ObjectChip[]): void;
  setCounts(counts: Record<LayerKey, number>): void;
  setCompass(degrees: number): void;
  setSceneStat(text: string): void;
  setImagerySource(state: ImageryUiState): void;
  /** 渲染可搜索、可折叠的模型浏览器 */
  setModelLayers(layers: ModelLayerUiState[]): void;
  /** 同步多选集合与当前活动模型，并刷新右侧模型设置 */
  setModelSelection(selectedIds: string[], activeId: string | null): void;
  /** AI / 指令修改显隐时同步缓存，折叠行重新展开也不会读到旧状态 */
  setModelLayerVisible(id: string, visible: boolean): void;
  /** 场景手柄拖动后回填校准面板数值，保持面板与场景一致 */
  setModelPose(id: string, pose: ModelPose, source: PoseSource): void;
  /** 演示/编辑模式：隐藏调试工具入口，保持面板不出现空洞；未授权设备不显示编辑入口 */
  setMode(mode: UiMode, editAvailable?: boolean): void;
  /** 供指令控制同步昼夜状态（会同时更新头部开关） */
  setTheme(night: boolean): void;
  /** 低配降级开关的视觉状态 */
  setQuality(tier: 'high' | 'smooth'): void;
  /** 同步视角手感设置控件显示（初始化与恢复默认时调用，不触发回调） */
  setViewPrefs(prefs: ViewPrefs): void;
  /** 指令 / 漫游切换预设视角时同步「底图与视角」按钮选中态 */
  setActiveView(key: ViewKey): void;
  /** 同步「跟随选中对象」按钮状态 */
  setFollow(on: boolean): void;
  /** 底部 dock 当前激活的专题入口：总览 / 导航 / 漫游 */
  setDockMode(mode: DockMode): void;
  /** 同步对外通道图层开关（供 AI 指令或加载失败时回退使用） */
  setExternalRoutesVisible(on: boolean): void;
  /** 按 manifest 渲染图纸图层行（总平面 / 其他栅格图） */
  setPlanLayers(layers: PlanLayerUiState[]): void;
  /** 某张图纸的校准面板显隐：编辑模式才显示 */
  setPlanCalibVisible(id: string, on: boolean): void;
  /** 某张图纸透明度滑块同步（只改控件显示，不触发回调） */
  setPlanAlpha(id: string, alpha: number): void;
  /** 某张图纸「调整」按钮的选中态 */
  setPlanAdjust(id: string, on: boolean): void;
  setPlanParams(
    id: string,
    params: PlanParams,
    bounds: { west: number; south: number; east: number; north: number },
    scale: number,
    source?: PoseSource
  ): void;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`缺少元素 ${sel}`);
  return el as T;
};

export function initHud(callbacks: HudCallbacks): HudHandle {
  const app = $('.app');
  const clock = $('#clock');
  const themeToggle = $('#themeToggle');
  const themeLabel = $('#themeLabel');
  const modeToggle = $('#modeToggle') as HTMLButtonElement;
  const qualityToggle = $('#qualityToggle') as HTMLButtonElement;
  const followBtn = $('#followBtn') as HTMLButtonElement | null;
  const followToggle = $('#followToggle') as HTMLButtonElement | null;
  const viewPrefsEl = $('#viewPrefs');
  const viewPrefsReset = $('#viewPrefsReset') as HTMLButtonElement | null;
  const invertYToggle = $('#invertYToggle') as HTMLButtonElement | null;
  const layerList = $('#layerList');
  const modelLayerList = $('#modelLayerList');
  const modelLayerHint = $('#modelLayerHint');
  const modelLayerSearch = $('#modelLayerSearch') as HTMLInputElement;
  const modelLayerResult = $('#modelLayerResult');
  const modelLayerEmpty = $('#modelLayerEmpty');
  const modelLayerShowAll = $('#modelLayerShowAll') as HTMLButtonElement;
  const modelLayerHideAll = $('#modelLayerHideAll') as HTMLButtonElement;
  const objectSelect = $('#objectSelect') as HTMLSelectElement;
  const modelContext = $('#modelContext');
  const modelContextId = $('#modelContextId');
  const modelContextActive = $('#modelContextActive');
  const modelContextRename = $('#modelContextRename');
  const modelContextName = $('#modelContextName') as HTMLInputElement;
  const modelContextOpacity = $('#modelContextOpacity') as HTMLInputElement;
  const modelContextOpacityValue = $('#modelContextOpacityValue');
  const modelContextPose = $('#modelContextPose');
  const modelContextLocate = $('#modelContextLocate') as HTMLButtonElement;
  const modelContextCalib = $('#modelContextCalib') as HTMLDetailsElement;
  const modelContextCalibPanel = $('#modelContextCalibPanel');
  const selFields = $('#selFields');
  const selNote = $('#selNote');
  const presets = $('#viewPresets');
  const loading = $('#loading');
  const loadBar = $('#loadBar');
  const loadText = $('#loadText');
  const loadPercentValue = $('#loadPercentValue');
  const loadProgress = $('#loadProgress');
  const loadSteps = Array.from(document.querySelectorAll<HTMLElement>('#loadSteps [data-step]'));
  const toastEl = $('#toast');
  const compass = $('#compassNeedle');
  const imagerySource = $('#imagerySource') as HTMLSelectElement;
  const imageryLabels = $('#imageryLabels') as HTMLButtonElement;
  const imageryHint = $('#imageryHint');

  let modelLayerStates: ModelLayerUiState[] = [];
  let modelResourceCounts = new Map<string, number>();
  let modelQuery = '';
  let editMode = false;
  let modelSelectedIds: string[] = [];
  let activeModelId: string | null = null;
  const modelGroupOpen = new Map<string, boolean>();
  const renderedModelGroups = new Map<string, ModelLayerUiState[]>();
  const htmlEscapes: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  const escapeHtml = (value: string): string =>
    value.replace(/[&<>"']/g, (char) => htmlEscapes[char] ?? char);

  const modelGroupKey = (layer: ModelLayerUiState): string => {
    const label = layer.group?.trim();
    if (label) return `label:${label}`;
    const resource = layer.resourceKey?.trim();
    return resource && (modelResourceCounts.get(resource) ?? 0) > 1
      ? `resource:${resource}`
      : '';
  };

  const modelGroupTitle = (key: string, layers: ModelLayerUiState[]): string => {
    if (key.startsWith('label:')) return key.slice(6);
    const normalized = layers.map((layer) => layer.name.replace(/[\s-]*\d+$/, '').trim());
    return normalized[0] && normalized.every((name) => name === normalized[0])
      ? normalized[0]
      : '同源模型';
  };

  const filteredModelLayers = (): ModelLayerUiState[] => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return modelLayerStates;
    return modelLayerStates.filter((layer) =>
      [layer.name, layer.id, layer.buildingCode, layer.type, layer.group, layer.resourceKey]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query))
    );
  };

  const modelRowHtml = (layer: ModelLayerUiState): string => {
    const on = layer.available && layer.enabled;
    const selected = modelSelectedIds.includes(layer.id);
    const active = activeModelId === layer.id;
    const disabled = layer.available ? '' : ' disabled';
    const color = layer.id.startsWith('ifc-dorm')
      ? '#a78bfa'
      : layer.type === '3dtiles'
        ? '#ffd166'
        : '#00e5ff';
    return `
      <li class="layer layer--model${layer.available ? '' : ' is-unavailable'}${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}"
        data-model-layer="${escapeHtml(layer.id)}" data-note="${escapeHtml(layer.note ?? '')}">
        <div class="layer__main">
          <span class="layer__swatch" style="--c: ${color}"></span>
          <button class="layer__name model-row__select" type="button" data-model-select
            aria-pressed="${active}" title="点击选择${editMode ? '；双击改名' : ''}"${disabled}>
            ${escapeHtml(layer.name)}${layer.available ? '' : '<span class="layer__tag">未接入</span>'}
          </button>
          <button class="model-row__locate" type="button" data-model-locate aria-label="定位${escapeHtml(layer.name)}"${disabled}>定位</button>
          <button class="toggle${on ? ' is-on' : ''}" type="button" role="switch" aria-checked="${on}"
            aria-label="${escapeHtml(layer.name)}显隐"${disabled}></button>
        </div>
      </li>`;
  };

  const renderModelBrowser = (): void => {
    const previousScroll = modelLayerList.scrollTop;
    const filtered = filteredModelLayers();
    type BrowserEntry =
      | { kind: 'group'; key: string; layers: ModelLayerUiState[] }
      | { kind: 'single'; layer: ModelLayerUiState };
    const ordered: BrowserEntry[] = [];
    const groups = new Map<string, Extract<BrowserEntry, { kind: 'group' }>>();
    renderedModelGroups.clear();

    for (const layer of filtered) {
      const key = modelGroupKey(layer);
      if (!key) {
        ordered.push({ kind: 'single', layer });
        continue;
      }
      const existing = groups.get(key);
      if (existing) {
        existing.layers.push(layer);
      } else {
        const entry: Extract<BrowserEntry, { kind: 'group' }> = { kind: 'group', key, layers: [layer] };
        groups.set(key, entry);
        ordered.push(entry);
        renderedModelGroups.set(key, entry.layers);
      }
    }

    modelLayerList.innerHTML = ordered
      .map((entry) => {
        if (entry.kind === 'single') return modelRowHtml(entry.layer);
        const open = modelQuery.trim() ? true : (modelGroupOpen.get(entry.key) ?? false);
        const title = modelGroupTitle(entry.key, entry.layers);
        const available = entry.layers.filter((layer) => layer.available).length;
        const visible = entry.layers.filter((layer) => layer.available && layer.enabled).length;
        const allOn = available > 0 && visible === available;
        const mixed = visible > 0 && visible < available;
        return `
          <li class="model-group" data-model-group="${escapeHtml(entry.key)}">
            <div class="model-group__hd">
              <button class="model-group__toggle" type="button" data-model-group-toggle aria-expanded="${open}"${modelQuery.trim() ? ' disabled' : ''}>
                <span class="model-group__chev${open ? ' is-open' : ''}" aria-hidden="true"></span>
                <span class="model-group__name">${escapeHtml(title)}</span>
                <span class="model-group__count">${entry.layers.length} 个 · ${visible}/${available} 显示</span>
              </button>
              <button class="toggle${allOn ? ' is-on' : ''}${mixed ? ' is-mixed' : ''}" type="button"
                data-model-group-visible role="switch" aria-checked="${allOn}" aria-label="${escapeHtml(title)}组显隐"
                ${available ? '' : 'disabled'}></button>
            </div>
            ${open ? `<ul class="model-group__items">${entry.layers.map(modelRowHtml).join('')}</ul>` : ''}
          </li>`;
      })
      .join('');

    modelLayerHint.textContent = `${modelLayerStates.length} 个模型`;
    modelLayerResult.textContent = `显示 ${filtered.length} / ${modelLayerStates.length}`;
    modelLayerEmpty.hidden = filtered.length > 0;
    const hasAvailable = filtered.some((layer) => layer.available);
    modelLayerShowAll.disabled = !hasAvailable;
    modelLayerHideAll.disabled = !hasAvailable;
    modelLayerList.scrollTop = previousScroll;
  };

  const renderModelContext = (): void => {
    const layer = modelLayerStates.find((item) => item.id === activeModelId && item.available);
    modelContext.hidden = !layer;
    if (!layer) return;
    modelContextId.textContent = layer.id;
    modelContextActive.textContent = modelSelectedIds.length > 1
      ? `已选 ${modelSelectedIds.length} 个 · 当前 ${layer.name}`
      : `当前 ${layer.name}`;
    modelContextRename.hidden = !editMode;
    if (document.activeElement !== modelContextName) modelContextName.value = layer.name;
    const pct = Math.round(layer.opacity * 100);
    modelContextOpacity.value = String(pct);
    modelContextOpacityValue.textContent = `${pct}%`;
    const source: PoseSource = layer.poseSource ?? 'config';
    modelContextPose.textContent = POSE_SOURCE_LABEL[source];
    modelContextPose.classList.toggle('is-local', source === 'draft' || source === 'offline');
    modelContextLocate.disabled = !layer.available;

    const calib = layer.calibration;
    modelContextCalib.hidden = !calib;
    if (!calib) return;
    modelContextCalibPanel.dataset.defaults = JSON.stringify(calib.defaults);
    modelContextCalibPanel.querySelectorAll<HTMLInputElement>('[data-pose]').forEach((input) => {
      if (document.activeElement === input) return;
      const key = input.dataset.pose as keyof ModelPose;
      input.value = String(calib.pose[key]);
    });
  };

  const normalizeModelName = (value: string): string =>
    value
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .replace(/\s+/g, ' ');

  /** 编辑模式的模型改名：HUD 先更新显示，持久化交给外层 */
  const applyRename = (id: string, raw: string): void => {
    const layer = modelLayerStates.find((item) => item.id === id);
    if (!layer) return;
    const name = normalizeModelName(raw);
    if (!name) {
      hud.toast('模型名称不能为空', 3600);
      renderModelBrowser();
      renderModelContext();
      return;
    }
    if (name.length > 40) {
      hud.toast('模型名称不能超过 40 个字符', 3600);
      renderModelBrowser();
      renderModelContext();
      return;
    }
    if (name === layer.name) {
      renderModelBrowser();
      renderModelContext();
      return;
    }
    layer.name = name;
    renderModelBrowser();
    if (activeModelId === id) renderModelContext();
    callbacks.onModelRename(id, name);
  };

  /** 模型列表双击行内改名：用输入框替换名称按钮，Enter 提交、Esc 取消 */
  const beginInlineRename = (id: string, button: HTMLButtonElement): void => {
    const layer = modelLayerStates.find((item) => item.id === id);
    if (!layer || !layer.available) return;
    const input = document.createElement('input');
    input.className = 'model-row__rename';
    input.type = 'text';
    input.maxLength = 40;
    input.value = layer.name;
    input.setAttribute('aria-label', '模型名称');
    input.setAttribute('autocomplete', 'off');
    button.replaceWith(input);
    input.focus();
    input.select();
    let settled = false;
    const onBlur = (): void => close(true);
    const close = (commit: boolean): void => {
      if (settled) return;
      settled = true;
      input.removeEventListener('blur', onBlur);
      if (commit) applyRename(id, input.value);
      else renderModelBrowser();
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        close(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close(false);
      }
    });
    input.addEventListener('blur', onBlur);
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('pointerdown', (event) => event.stopPropagation());
  };

  /** 按图层 id 找到对应的图纸行（manifest 可配多张图） */
  const planRow = (id: string): HTMLElement | null =>
    layerList.querySelector<HTMLElement>(`.layer--plan[data-plan-layer="${id}"]`);

  /** 可直接交给 web/scripts/apply-calibration.mjs 的正式配置片段 */
  const planJson = (id: string, params: PlanParams): string =>
    JSON.stringify(
      {
        planParams: {
          [id]: {
            lng: Number(params.lng.toFixed(7)),
            lat: Number(params.lat.toFixed(7)),
            widthM: Number(params.widthM.toFixed(1)),
            heightM: Number(params.heightM.toFixed(1)),
            rotation: Number(params.rotation.toFixed(2)),
          },
        },
      },
      null,
      2
    );

  /** 读取某张图纸校准面板的当前数值 */
  const readPlanParams = (panel: HTMLElement | null): PlanParams | null => {
    if (!panel) return null;
    const value = (key: string) => {
      const num = Number(panel.querySelector<HTMLInputElement>(`[data-plan="${key}"]`)?.value);
      return Number.isFinite(num) ? num : NaN;
    };
    const params = {
      lng: value('lng'),
      lat: value('lat'),
      widthM: value('widthM'),
      heightM: value('heightM'),
      rotation: value('rotation'),
    };
    if (!Object.values(params).every((num) => Number.isFinite(num))) return null;
    return params;
  };

  const updateClock = () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    clock.textContent = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  };
  updateClock();
  window.setInterval(updateClock, 1000);

  let night = false;
  const applyNight = (value: boolean) => {
    night = value;
    app.dataset.theme = night ? 'night' : 'day';
    themeLabel.textContent = night ? '夜间' : '日间';
    callbacks.onTheme(night);
  };
  themeToggle.addEventListener('click', () => applyNight(!night));
  modeToggle.addEventListener('click', () => callbacks.onModeToggle());
  qualityToggle.addEventListener('click', () => callbacks.onQualityToggle());
  followBtn?.addEventListener('click', () => callbacks.onFollowToggle());
  followToggle?.addEventListener('click', () => callbacks.onFollowToggle());

  const readViewPrefs = (): ViewPrefs => {
    const read = (key: 'rotateSensitivity' | 'panSensitivity' | 'zoomSensitivity', fallback: number) => {
      const input = viewPrefsEl?.querySelector<HTMLInputElement>(`[data-pref="${key}"]`);
      const value = input ? Number(input.value) : NaN;
      return Number.isFinite(value) ? value : fallback;
    };
    return {
      rotateSensitivity: read('rotateSensitivity', DEFAULT_VIEW_PREFS.rotateSensitivity),
      panSensitivity: read('panSensitivity', DEFAULT_VIEW_PREFS.panSensitivity),
      zoomSensitivity: read('zoomSensitivity', DEFAULT_VIEW_PREFS.zoomSensitivity),
      invertY: invertYToggle?.classList.contains('is-on') ?? false,
    };
  };
  viewPrefsEl?.addEventListener('input', (event) => {
    const input = event.target as HTMLInputElement;
    if (!input.matches('input[type="range"][data-pref]')) return;
    const output = viewPrefsEl.querySelector<HTMLOutputElement>(`[data-pref-out="${input.dataset.pref}"]`);
    if (output) output.textContent = `${Number(input.value).toFixed(1)}×`;
    callbacks.onViewPrefsChange(readViewPrefs());
  });
  invertYToggle?.addEventListener('click', () => {
    const on = !invertYToggle.classList.contains('is-on');
    invertYToggle.classList.toggle('is-on', on);
    invertYToggle.setAttribute('aria-checked', String(on));
    callbacks.onViewPrefsChange(readViewPrefs());
  });
  viewPrefsReset?.addEventListener('click', () => {
    const apply = (prefs: ViewPrefs): void => {
      viewPrefsEl?.querySelectorAll<HTMLInputElement>('input[data-pref]').forEach((input) => {
        const key = input.dataset.pref as keyof ViewPrefs;
        const value = prefs[key];
        if (typeof value === 'number') input.value = String(value);
      });
      viewPrefsEl?.querySelectorAll<HTMLOutputElement>('output[data-pref-out]').forEach((output) => {
        const key = output.dataset.prefOut as 'rotateSensitivity' | 'panSensitivity' | 'zoomSensitivity';
        output.textContent = `${prefs[key].toFixed(1)}×`;
      });
      invertYToggle?.classList.toggle('is-on', prefs.invertY);
      invertYToggle?.setAttribute('aria-checked', String(prefs.invertY));
    };
    apply({ ...DEFAULT_VIEW_PREFS });
    callbacks.onViewPrefsChange({ ...DEFAULT_VIEW_PREFS });
  });

  let toastTimer = 0;

  // 加载界面：进度条宽度同步目标值，百分比数字缓动追平，四段阶段随真实进度点亮
  const loadStepThresholds = [0.16, 0.88, 0.99, 1];
  let loadPercentShown = 0;
  let loadPercentTarget = 0;
  let loadPercentRaf = 0;
  const paintLoadPercent = () => {
    if (loadPercentValue) {
      loadPercentValue.textContent = String(Math.round(loadPercentShown * 100)).padStart(2, '0');
    }
  };
  const paintLoadStages = (pct: number) => {
    if (!loadSteps.length) return;
    for (const el of loadSteps) {
      const step = Number(el.dataset.step);
      const doneAt = loadStepThresholds[step] ?? 1;
      const prevAt = step > 0 ? loadStepThresholds[step - 1] : 0;
      const state = pct >= doneAt ? 'done' : pct >= prevAt ? 'active' : 'pending';
      el.classList.toggle('is-active', state === 'active');
      el.classList.toggle('is-done', state === 'done');
      el.dataset.state = state;
    }
  };
  const animateLoadPercent = () => {
    if (loadPercentRaf) return;
    const tick = () => {
      const diff = loadPercentTarget - loadPercentShown;
      if (Math.abs(diff) < 0.002) {
        loadPercentShown = loadPercentTarget;
        paintLoadPercent();
        loadPercentRaf = 0;
        return;
      }
      loadPercentShown += diff * 0.2;
      paintLoadPercent();
      loadPercentRaf = window.requestAnimationFrame(tick);
    };
    loadPercentRaf = window.requestAnimationFrame(tick);
  };
  paintLoadPercent();
  paintLoadStages(0);

  const hud: HudHandle = {
    setLoading(progress, text) {
      const pct = Math.max(0, Math.min(1, progress));
      loadPercentTarget = pct;
      loadBar.style.width = `${Math.round(pct * 100)}%`;
      loadProgress.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
      paintLoadStages(pct);
      if (text) loadText.textContent = text;
      animateLoadPercent();
    },
    hideLoading() {
      if (loadPercentRaf) {
        window.cancelAnimationFrame(loadPercentRaf);
        loadPercentRaf = 0;
      }
      loadPercentTarget = 1;
      loadPercentShown = 1;
      loadBar.style.width = '100%';
      loadProgress.setAttribute('aria-valuenow', '100');
      paintLoadPercent();
      paintLoadStages(1);
      loading.classList.add('is-done');
      loading.setAttribute('aria-hidden', 'true');
    },
    toast(message, duration = 2400) {
      toastEl.textContent = message;
      toastEl.classList.add('is-show');
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => toastEl.classList.remove('is-show'), duration);
    },
    setMetrics(summary) {
      $('#mArea').innerHTML = `${summary.areaWan.toFixed(1)}<em>万㎡</em>`;
      $('#mBuildings').innerHTML = `${summary.buildings}<em>栋</em>`;
    },
    setSelection(info) {
      $('#selType').textContent = info.tag;
      $('#selName').textContent = info.name;
      $('#selSub').textContent = info.sub;
      selFields.innerHTML = info.fields
        .map((field) => `<div><dt>${field.label}</dt><dd>${field.value}</dd></div>`)
        .join('');
      selNote.hidden = !info.note;
      selNote.textContent = info.note ?? '';
    },
    setObjects(objects) {
      objectSelect.innerHTML = [
        '<option value="">未选中对象</option>',
        ...objects.map(
          (item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`
        ),
      ].join('');
      objectSelect.value = objects.find((item) => item.active)?.id ?? '';
      objectSelect.disabled = objects.length === 0;
    },
    setCounts(counts) {
      for (const [key, value] of Object.entries(counts)) {
        const el = document.querySelector(`[data-count="${key}"]`);
        if (el) el.textContent = String(value);
      }
    },
    setCompass(degrees) {
      compass.style.transform = `rotate(${-degrees}deg)`;
      compass.style.transformOrigin = '32px 32px';
    },
    setSceneStat(text) {
      $('#sceneStat').textContent = text;
    },
    setModelLayers(layers) {
      modelLayerStates = layers.map((layer) => ({
        ...layer,
        calibration: layer.calibration
          ? {
              pose: { ...layer.calibration.pose },
              defaults: { ...layer.calibration.defaults },
              stored: layer.calibration.stored,
            }
          : undefined,
      }));
      modelResourceCounts = new Map<string, number>();
      for (const layer of modelLayerStates) {
        const resource = layer.resourceKey?.trim();
        if (resource) modelResourceCounts.set(resource, (modelResourceCounts.get(resource) ?? 0) + 1);
      }
      renderModelBrowser();
      renderModelContext();
    },
    setModelSelection(selectedIds, activeId) {
      const previousActive = activeModelId;
      modelSelectedIds = [...selectedIds];
      activeModelId = activeId;
      const activeLayer = modelLayerStates.find((layer) => layer.id === activeId);
      if (activeLayer && previousActive !== activeId) {
        const key = modelGroupKey(activeLayer);
        if (key) modelGroupOpen.set(key, true);
      }
      renderModelBrowser();
      renderModelContext();
      if (activeId && previousActive !== activeId) {
        window.requestAnimationFrame(() => {
          const row = modelLayerList.querySelector<HTMLElement>(
            `.layer--model[data-model-layer="${activeId}"]`
          );
          if (!row) return;
          // 只滚动模型列表；scrollIntoView 会在抽屉关闭时连带滚动 #app，令场景和底栏上移。
          const listRect = modelLayerList.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          if (rowRect.top < listRect.top) {
            modelLayerList.scrollTop -= listRect.top - rowRect.top;
          } else if (rowRect.bottom > listRect.bottom) {
            modelLayerList.scrollTop += rowRect.bottom - listRect.bottom;
          }
        });
      }
    },
    setModelLayerVisible(id, visible) {
      const layer = modelLayerStates.find((item) => item.id === id);
      if (!layer) return;
      layer.enabled = visible;
      renderModelBrowser();
    },
    setModelPose(id, pose, source) {
      const layer = modelLayerStates.find((item) => item.id === id);
      if (!layer) return;
      layer.poseSource = source;
      if (layer.calibration) {
        layer.calibration.pose = { ...pose };
        layer.calibration.stored = source === 'draft';
      }
      if (activeModelId === id) renderModelContext();
    },
    setMode(mode, editAvailable = true) {
      app.dataset.mode = mode;
      const edit = mode === 'edit';
      editMode = edit;
      modelContextRename.hidden = !edit;
      renderModelBrowser();
      renderModelContext();
      // 编辑能力只在本机可用：未授权设备连入口都不出现
      modeToggle.hidden = !editAvailable;
      modeToggle.textContent = edit ? '退出编辑' : '编辑';
      modeToggle.title = edit ? '退出编辑模式' : '编辑模式：显示模型校准与调试工具';
      modeToggle.classList.toggle('is-on', edit);
      modeToggle.setAttribute('aria-pressed', String(edit));
      // 页头称呼随本机能力变化：授权机显示「编辑者」，其他设备显示「访客」
      const user = app.querySelector<HTMLElement>('.hdr__user');
      if (user) user.setAttribute('aria-label', editAvailable ? '编辑者' : '访客');
      const userName = app.querySelector<HTMLElement>('.hdr__user-name');
      if (userName) userName.textContent = editAvailable ? '编辑者' : '访客';
    },
    setQuality(tier: 'high' | 'smooth') {
      const smooth = tier === 'smooth';
      qualityToggle.textContent = smooth ? '流畅' : '高清';
      qualityToggle.classList.toggle('is-on', smooth);
      qualityToggle.setAttribute('aria-pressed', String(smooth));
      qualityToggle.title = smooth ? '切到高清' : '切到流畅';
    },
    setViewPrefs(prefs: ViewPrefs) {
      viewPrefsEl?.querySelectorAll<HTMLInputElement>('input[data-pref]').forEach((input) => {
        const key = input.dataset.pref as keyof ViewPrefs;
        const value = prefs[key];
        if (typeof value === 'number') input.value = String(value);
      });
      viewPrefsEl?.querySelectorAll<HTMLOutputElement>('output[data-pref-out]').forEach((output) => {
        const key = output.dataset.prefOut as 'rotateSensitivity' | 'panSensitivity' | 'zoomSensitivity';
        output.textContent = `${prefs[key].toFixed(1)}×`;
      });
      invertYToggle?.classList.toggle('is-on', prefs.invertY);
      invertYToggle?.setAttribute('aria-checked', String(prefs.invertY));
    },
    setActiveView(key: ViewKey) {
      presets.querySelectorAll<HTMLElement>('.view-btn').forEach((el) => {
        el.classList.toggle('is-active', el.dataset.view === key);
      });
    },
    setFollow(on: boolean) {
      if (followBtn) {
        followBtn.classList.toggle('is-active', on);
        followBtn.setAttribute('aria-pressed', String(on));
        followBtn.title = on ? '取消跟随选中对象' : '跟随选中对象';
      }
      followToggle?.classList.toggle('is-on', on);
      followToggle?.setAttribute('aria-checked', String(on));
    },
    setExternalRoutesVisible(on) {
      const btn = layerList.querySelector<HTMLButtonElement>('[data-external-routes] .toggle');
      if (!btn) return;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-checked', String(on));
    },
    setPlanLayers(layers) {
      // 每次按 manifest 重建图纸行：新增一张图只改配置，不改代码
      layerList.querySelectorAll('[data-plan-layer]').forEach((el) => el.remove());
      const hint = layerList.closest('details')?.querySelector<HTMLElement>('.card__hint');
      if (hint) hint.textContent = `${layers.length + 1} 项`;
      const html = layers
        .map((layer, index) => {
          const pct = Math.round(Math.min(1, Math.max(0, layer.alpha)) * 100);
          const on = layer.available && layer.visible;
          const disabled = layer.available ? '' : ' disabled';
          const tag = layer.available ? '' : '<span class="layer__tag">未接入</span>';
          const legacy = index === 0;
          const idAttr = (name: string) => (legacy ? ` id="${name}"` : '');
          return `
        <li class="layer layer--alpha layer--plan${layer.available ? '' : ' is-unavailable'}" data-plan-layer="${layer.id}" data-note="${layer.note ?? ''}">
          <div class="layer__main">
            <span class="layer__swatch" style="--c: #9fd3ff"></span>
            <span class="layer__name">${layer.name}${tag}</span>
            <span class="layer__count" data-count="plan">图</span>
            <button class="plan-adjust" data-plan-adjust${idAttr('planAdjust')} type="button" aria-pressed="false" title="调整图纸"${disabled}>调整</button>
            <button class="toggle${on ? ' is-on' : ''}" type="button" role="switch" aria-checked="${on}" aria-label="${layer.name}"${disabled}></button>
          </div>
          <div class="plan-alpha layer__alpha">
            <span class="plan-alpha__label">透明度</span>
            <input${idAttr('planAlpha')} data-plan-alpha type="range" min="0" max="100" step="1" value="${pct}" aria-label="${layer.name}透明度"${disabled} />
            <output${idAttr('planAlphaValue')}>${pct}%</output>
          </div>
          <div class="plan-calib-badge"${idAttr('planCalibBadge')}>默认</div>
          <div class="plan-calib"${idAttr('planCalib')} data-plan-calib hidden>
            <div class="plan-calib__head">
              <span>图纸校准</span>
              <span class="plan-calib__state"${idAttr('planCalibState')}>默认</span>
            </div>
            <div class="plan-calib__grid">
              <label>中心经度<input data-plan="lng" type="number" step="0.000001" /></label>
              <label>中心纬度<input data-plan="lat" type="number" step="0.000001" /></label>
              <label>宽度 m<input data-plan="widthM" type="number" min="10" step="1" /></label>
              <label>高度 m<input data-plan="heightM" type="number" min="10" step="1" /></label>
              <label>旋转 °<input data-plan="rotation" type="number" step="0.1" /></label>
              <label>比例<input data-plan="scale" type="text" readonly tabindex="-1" /></label>
            </div>
            <div class="layer__calib-actions">
              <button type="button" data-plan-act="copy">复制参数</button>
              <button type="button" data-plan-act="reset">重置</button>
              <button type="button" data-plan-act="apply">应用</button>
            </div>
            <p class="plan-calib__bounds"${idAttr('planCalibBounds')}></p>
          </div>
        </li>`;
        })
        .join('');
      layerList.insertAdjacentHTML('afterbegin', html);
    },
    setPlanCalibVisible(id, on) {
      const panel = planRow(id)?.querySelector<HTMLElement>('[data-plan-calib]');
      if (panel) panel.hidden = !on;
    },
    setPlanAlpha(id, alpha) {
      const row = planRow(id);
      if (!row) return;
      const pct = Math.round(Math.min(1, Math.max(0, alpha)) * 100);
      const input = row.querySelector<HTMLInputElement>('[data-plan-alpha]');
      if (input) input.value = String(pct);
      const output = row.querySelector('output');
      if (output) output.textContent = `${pct}%`;
    },
    setPlanAdjust(id, on) {
      const button = planRow(id)?.querySelector<HTMLButtonElement>('[data-plan-adjust]');
      if (!button) return;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', String(on));
      button.textContent = on ? '调整中' : '调整';
    },
    setPlanParams(id, params, bounds, scale, source) {
      const panel = planRow(id)?.querySelector<HTMLElement>('[data-plan-calib]');
      if (!panel) return;
      const set = (key: string, value: number, digits: number) => {
        const input = panel.querySelector<HTMLInputElement>(`[data-plan="${key}"]`);
        if (input) input.value = value.toFixed(digits);
      };
      set('lng', params.lng, 6);
      set('lat', params.lat, 6);
      set('widthM', params.widthM, 1);
      set('heightM', params.heightM, 1);
      set('rotation', params.rotation, 2);
      set('scale', scale, 4);
      const boundsEl = panel.querySelector('.plan-calib__bounds');
      if (boundsEl) {
        boundsEl.textContent =
          `西 ${bounds.west.toFixed(6)} · 南 ${bounds.south.toFixed(6)} · ` +
          `东 ${bounds.east.toFixed(6)} · 北 ${bounds.north.toFixed(6)}`;
      }
      panel.dataset.json = planJson(id, params);
      if (source) {
        const label = POSE_SOURCE_LABEL[source];
        const state = panel.querySelector('.plan-calib__state');
        if (state) state.textContent = label;
        const badge = planRow(id)?.querySelector('.plan-calib-badge');
        if (badge) {
          badge.textContent = label;
          badge.classList.toggle('is-local', source === 'draft' || source === 'offline');
        }
      }
    },
    setImagerySource(state) {
      const tdOption = imagerySource.querySelector<HTMLOptionElement>('option[value="tianditu"]');
      if (tdOption) {
        tdOption.disabled = !state.hasTianditu;
        tdOption.textContent = state.hasTianditu ? '天地图影像' : '天地图影像（未配置）';
      }
      imagerySource.value = state.source;

      const labelsOn = state.source === 'tianditu' && state.labels;
      imageryLabels.classList.toggle('is-on', labelsOn);
      imageryLabels.setAttribute('aria-checked', String(labelsOn));
      imageryLabels.disabled = state.source !== 'tianditu';

      // 标题右侧只留一行来源提示，不再占独立状态行
      imageryHint.textContent = state.source === 'tianditu' ? '天地图' : 'Esri';
    },
    setTheme(value) {
      if (value !== night) applyNight(value);
    },
    setDockMode(mode) {
      document.querySelectorAll<HTMLButtonElement>('.dock__item[data-mode]').forEach((button) => {
        const itemMode = button.dataset.mode;
        const overview = itemMode === 'overview';
        const active = overview ? mode === 'overview' : itemMode === mode;
        button.classList.toggle('is-active', overview && active);
        button.classList.toggle('is-on', !overview && active);
        button.setAttribute('aria-pressed', String(active));
      });
    },
  };

  // 当前对象下拉框与场景点选共用同一套选择状态
  objectSelect.addEventListener('change', () => {
    if (objectSelect.value) callbacks.onObjectSelect(objectSelect.value);
  });

  layerList.addEventListener('click', (event) => {
    const plan = (event.target as HTMLElement).closest<HTMLElement>('[data-plan-layer]');
    const planId = plan?.dataset.planLayer;
    if (plan && planId) {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.toggle');
      if (button && !button.disabled) {
        const on = !button.classList.contains('is-on');
        button.classList.toggle('is-on', on);
        button.setAttribute('aria-checked', String(on));
        callbacks.onPlanVisible(planId, on);
        return;
      }
      const adjust = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-plan-adjust]');
      if (adjust && !adjust.disabled) {
        callbacks.onPlanAdjust(planId, !adjust.classList.contains('is-on'));
        return;
      }
      const action = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-plan-act]');
      const panel = plan.querySelector<HTMLElement>('[data-plan-calib]');
      if (action) {
        const act = action.dataset.planAct;
        if (act === 'reset') {
          callbacks.onPlanReset(planId);
          return;
        }
        if (act === 'copy') {
          callbacks.onPlanCopy(planId, panel?.dataset.json ?? '');
          return;
        }
        const params = readPlanParams(panel);
        if (params) callbacks.onPlanParams(planId, params, true);
        const state = panel?.querySelector('.plan-calib__state');
        if (state) state.textContent = '本机';
        return;
      }
      return;
    }

    if ((event.target as HTMLElement).closest('[data-external-routes]')) {
      const extButton = (event.target as HTMLElement).closest<HTMLButtonElement>('.toggle');
      if (extButton && !extButton.disabled) {
        const on = !extButton.classList.contains('is-on');
        extButton.classList.toggle('is-on', on);
        extButton.setAttribute('aria-checked', String(on));
        callbacks.onExternalRoutesVisible(on);
      }
      return;
    }

    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.toggle');
    if (!button) return;
    const item = button.closest<HTMLElement>('.layer');
    const key = item?.dataset.layer;
    if (!key) return;
    const on = !button.classList.contains('is-on');
    button.classList.toggle('is-on', on);
    button.setAttribute('aria-checked', String(on));
    callbacks.onLayer(key as LayerKey, on);
  });

  // 模型浏览器：分组、选择、定位和显隐统一使用事件委托
  modelLayerList.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    const group = target.closest<HTMLElement>('[data-model-group]');
    const groupKey = group?.dataset.modelGroup;
    if (group && groupKey && target.closest('[data-model-group-toggle]')) {
      if (modelQuery.trim()) return;
      modelGroupOpen.set(groupKey, !(modelGroupOpen.get(groupKey) ?? false));
      renderModelBrowser();
      return;
    }
    if (group && groupKey && target.closest('[data-model-group-visible]')) {
      const layers = renderedModelGroups.get(groupKey) ?? [];
      const available = layers.filter((layer) => layer.available);
      const allOn = available.length > 0 && available.every((layer) => layer.enabled);
      callbacks.onModelBulkVisible(available.map((layer) => layer.id), !allOn);
      return;
    }

    const item = target.closest<HTMLElement>('.layer--model');
    const id = item?.dataset.modelLayer;
    if (!item || !id) return;
    const toggle = target.closest<HTMLButtonElement>('.toggle');
    if (toggle && !toggle.disabled) {
      callbacks.onModelLayer(id, !toggle.classList.contains('is-on'));
      return;
    }
    const locate = target.closest<HTMLButtonElement>('[data-model-locate]');
    if (locate && !locate.disabled) {
      callbacks.onModelLocate(id);
      return;
    }
    const select = target.closest<HTMLButtonElement>('[data-model-select]');
    if (select && !select.disabled) {
      callbacks.onModelSelect(id, event.ctrlKey || event.metaKey);
      return;
    }
    if (item.classList.contains('is-unavailable')) {
      hud.toast(item.dataset.note || '该图层数据尚未接入', 4200);
    }
  });

  modelLayerSearch.addEventListener('input', () => {
    modelQuery = modelLayerSearch.value;
    modelLayerList.scrollTop = 0;
    renderModelBrowser();
  });
  const setFilteredVisible = (visible: boolean): void => {
    const ids = filteredModelLayers().filter((layer) => layer.available).map((layer) => layer.id);
    if (ids.length) callbacks.onModelBulkVisible(ids, visible);
  };
  modelLayerShowAll.addEventListener('click', () => setFilteredVisible(true));
  modelLayerHideAll.addEventListener('click', () => setFilteredVisible(false));
  modelLayerList.addEventListener('dblclick', (event) => {
    if (!editMode) return;
    const target = event.target as HTMLElement;
    const select = target.closest<HTMLButtonElement>('[data-model-select]');
    const item = target.closest<HTMLElement>('[data-model-layer]');
    const id = item?.dataset.modelLayer;
    if (!select || !item || !id || select.disabled) return;
    event.preventDefault();
    beginInlineRename(id, select);
  });

  modelLayerList.addEventListener('pointerdown', (event) => event.stopPropagation());

  /** 读取当前对象校准面板参数 */
  const readPose = (panel: HTMLElement | null): ModelPose | null => {
    if (!panel) return null;
    const value = (key: string, fallback: number) => {
      const input = panel.querySelector<HTMLInputElement>(`[data-pose="${key}"]`);
      const num = Number(input?.value);
      return Number.isFinite(num) ? num : fallback;
    };
    return {
      lng: value('lng', 0),
      lat: value('lat', 0),
      rotation: value('rotation', 0),
      scale: Math.max(0.01, value('scale', 1)),
      heightOffset: value('heightOffset', 0),
    };
  };

  modelContext.addEventListener('click', (event) => {
    if (!activeModelId) return;
    const target = event.target as HTMLElement;
    if (target.closest('#modelContextLocate')) {
      callbacks.onModelLocate(activeModelId);
      return;
    }
    const action = target.closest<HTMLButtonElement>('[data-act]');
    if (!action) return;
    if (action.dataset.act === 'reset') {
      const defaults = modelContextCalibPanel.dataset.defaults
        ? (JSON.parse(modelContextCalibPanel.dataset.defaults) as ModelPose)
        : null;
      if (defaults) {
        modelContextCalibPanel.querySelectorAll<HTMLInputElement>('[data-pose]').forEach((input) => {
          const key = input.dataset.pose as keyof ModelPose;
          input.value = String(defaults[key]);
        });
      }
      callbacks.onModelPoseReset(activeModelId);
      hud.toast('已恢复 manifest 初始位姿');
      return;
    }
    if (action.dataset.act !== 'copy') return;
    const pose = readPose(modelContextCalibPanel);
    if (!pose) return;
    const id = activeModelId;
    const text = JSON.stringify(
      {
        modelPoses: {
          [id]: {
            lng: Number(pose.lng.toFixed(7)),
            lat: Number(pose.lat.toFixed(7)),
            rotation: Number(pose.rotation.toFixed(2)),
            scale: Number(pose.scale.toFixed(4)),
            heightOffset: Number(pose.heightOffset.toFixed(3)),
          },
        },
      },
      null,
      2
    );
    if (!navigator.clipboard) {
      hud.toast('当前浏览器不支持复制，请手动记录面板数值');
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => hud.toast('参数已复制，可运行 scripts/apply-calibration.mjs 写入 manifest'),
      () => hud.toast('复制失败，请手动记录面板数值')
    );
  });

  modelContext.addEventListener('input', (event) => {
    if (!activeModelId) return;
    const target = event.target as HTMLInputElement;
    if (target === modelContextOpacity) {
      const alpha = Number(target.value) / 100;
      modelContextOpacityValue.textContent = `${target.value}%`;
      const layer = modelLayerStates.find((item) => item.id === activeModelId);
      if (layer) layer.opacity = alpha;
      callbacks.onModelOpacity(activeModelId, alpha);
      return;
    }
    if (target.matches('[data-pose]')) {
      const pose = readPose(modelContextCalibPanel);
      if (pose) callbacks.onModelPose(activeModelId, pose);
    }
  });
  modelContext.addEventListener('pointerdown', (event) => event.stopPropagation());

  let cancelContextRename = false;
  modelContextName.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      // 直接提交，不依赖 blur（无焦点窗口或自动化环境下 blur 可能不触发）
      if (editMode && activeModelId) applyRename(activeModelId, modelContextName.value);
      modelContextName.blur();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelContextRename = true;
      const layer = modelLayerStates.find((item) => item.id === activeModelId);
      if (layer) modelContextName.value = layer.name;
      modelContextName.blur();
    }
  });
  modelContextName.addEventListener('blur', () => {
    if (cancelContextRename) {
      cancelContextRename = false;
      return;
    }
    if (!editMode || !activeModelId) return;
    applyRename(activeModelId, modelContextName.value);
  });

  // 图纸图层：透明度、校准数值、复制/重置/应用，全部按行委托（manifest 可配多张图）
  layerList.addEventListener('pointerdown', (event) => {
    if ((event.target as HTMLElement).closest('[data-plan-layer]')) event.stopPropagation();
  });
  layerList.addEventListener('input', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-plan-layer]');
    const id = row?.dataset.planLayer;
    if (!row || !id) return;
    const target = event.target as HTMLInputElement;
    if (target.matches('[data-plan-alpha]')) {
      const output = row.querySelector('output');
      if (output) output.textContent = `${target.value}%`;
      callbacks.onPlanAlpha(id, Number(target.value) / 100);
      return;
    }
    if (target.dataset.plan && target.dataset.plan !== 'scale') {
      const params = readPlanParams(row.querySelector('[data-plan-calib]'));
      if (!params) return;
      const state = row.querySelector('.plan-calib__state');
      if (state) state.textContent = '本地校准（未写入配置）';
      callbacks.onPlanParams(id, params, true);
    }
  });
  layerList.addEventListener('focusout', (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-plan-layer]');
    if (!row || !(event.target as HTMLElement).matches('[data-plan]')) return;
    const state = row.querySelector('.plan-calib__state');
    if (state) state.textContent = '本地校准（未写入配置）';
  });

  imagerySource.addEventListener('change', () => {
    callbacks.onImagerySource(imagerySource.value as ImagerySourceKey);
  });

  imageryLabels.addEventListener('click', () => {
    const on = !imageryLabels.classList.contains('is-on');
    imageryLabels.classList.toggle('is-on', on);
    imageryLabels.setAttribute('aria-checked', String(on));
    callbacks.onImageryLabels(on);
  });

  presets.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.view-btn');
    if (!button) return;
    presets.querySelectorAll('.view-btn').forEach((el) => el.classList.remove('is-active'));
    button.classList.add('is-active');
    callbacks.onView(button.dataset.view as ViewKey);
  });

  document.querySelector('.dock')?.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.dock__item');
    if (!button) return;
    const mode = button.dataset.mode;
    // 数据 / 详情 / 助手等入口由各自逻辑处理
    if (!mode) return;
    if (mode === 'overview') {
      callbacks.onReset();
      return;
    }
    if (mode === 'nav') {
      callbacks.onNav();
      return;
    }
    if (mode === 'tour') {
      callbacks.onTour();
      return;
    }
  });

  $('#zoomIn')?.addEventListener('click', () => callbacks.onZoom(70));
  $('#zoomOut')?.addEventListener('click', () => callbacks.onZoom(-70));
  $('#resetView')?.addEventListener('click', () => callbacks.onReset());

  $('#fullscreenBtn')?.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      hud.toast('当前浏览器不支持全屏');
    }
  });

  // 分组默认展开：桌面展开模型图层与场景图层，手机只展开模型图层，其余点开
  const compact = window.matchMedia('(max-width: 900px)').matches;
  document.querySelectorAll<HTMLDetailsElement>('.panel--left details.group').forEach((group) => {
    group.open = group.id === 'groupModel' || (!compact && group.id === 'groupScene');
  });

  return hud;
}
