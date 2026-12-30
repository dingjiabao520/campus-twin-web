import './cesium/workerRetry';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/components.css';
import './styles/refresh.css';

import {
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  CustomDataSource,
  defined,
  HorizontalOrigin,
  KeyboardEventModifier,
  LabelStyle,
  Math as CesiumMath,
  Model,
  PolylineGlowMaterialProperty,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  VerticalOrigin,
} from 'cesium';
import { loadJson, type CampusOrigin, type Manifest, type Metrics, type ModelLayer, type PlanLayer } from './config/manifest';
import { withBase } from './config/base';
import { PLAN_OVERLAY } from './config/planOverlay';
import {
  PLAN_DEFAULTS,
  PLAN_STORE_KEY,
  clearPlanParams,
  createPlanCalibrator,
  createPlanOverlay,
  loadPlanParams,
  planBounds,
  planDefaultsFromBounds,
  planScale,
  savePlanParams,
  type PlanParams,
} from './cesium/planCalibrator';
import { CampusFrame } from './cesium/projection';
import { createScene, isCompactViewport, isTouchDevice } from './cesium/viewer';
import { createExternalRoutesLayer, type ExternalRoutesLayer } from './cesium/layers/externalRoutes';
import { installCameraControls } from './cesium/cameraControls';
import { installKeyboardNav } from './cesium/keyboardNav';
import { installGamepadNav } from './cesium/gamepadNav';
import { installCameraPerfGuard } from './cesium/cameraPerf';
import { loadViewPrefs, normalizeViewPrefs, saveViewPrefs, type ViewPrefs } from './cesium/viewSettings';
import { boxFromCorners, flyToBox, setFlyToBoxStartHook } from './cesium/flyToBox';
import { createModelNameLabels } from './cesium/modelNameLabels';
import { installCampusTerrain, terrainBaseElevation } from './cesium/terrain';
import { createImageryController } from './cesium/imagery';
import { loadImageryConfig } from './config/imagery';
import { buildCampus } from './cesium/layers/campusLayer';
import { type GlbLayerHandle } from './cesium/layers/suLayer';
import { loadBatchedModel } from './cesium/layers/batchedModel';
import { createMassingGhosts, type MassingGhosts } from './cesium/layers/massingGhosts';
import { loadTilesLayer } from './cesium/layers/tilesLayer';
import { createModelPerfGuard } from './cesium/modelPerf';
import { createModelGizmo, type ModelGizmoHandle } from './cesium/modelGizmo';
import {
  clearStoredPose,
  loadStoredPoseState,
  poseFromLayer,
  pruneLegacyStoredPose,
  storePose,
  type ModelPose,
} from './cesium/layers/pose';
import { CameraDirector, headingDegrees, type ViewKey } from './cesium/cameraDirector';
import { initHud, type ModelLayerUiState, type ObjectChip, type PoseSource, type SelectionInfo } from './ui/hud';
import {
  initComponentTree,
  COMPONENT_TREE_OTHER_TRANSPARENCY_DEFAULT,
  type ComponentManifest,
  type ComponentNode,
} from './ui/componentTree';
import { initAutoPanels } from './ui/panels';
import { initLocateTool } from './ui/locateTool';
import { initJudgeMode } from './ui/judgeMode';
import { getDeviceId, isEditUnlocked, loadMode, saveMode, unlockEditDevice, type UiMode } from './ui/mode';
import { clearOriginOverride, saveOriginOverride } from './config/originOverrides';
import { BUILDINGS, POIS } from './data/campusPlan';
import { buildNavPlaces, type NavPlace, type NavRoute } from './navigation/campusNavigation';
import { initNavigationPanel, type NavigationPanelHandle } from './navigation/navigationPanel';
import { initSceneTour, type SceneTourHandle, type SceneTourStop } from './tour/sceneTour';
import { initAssistant } from './ai/assistant';
import { getLastSemanticResult, semanticDebugAsk } from './semantic/query';
import { semanticBaseplateInfo } from './semantic/baseplate';
import { initDevices, type DeviceRuntime } from './devices';
import type { DeviceAnchorHandle } from './devices/positioning';
import {
  connectCampusApi,
  fetchCampusScene,
  getAuthState,
  logCampusAccess,
  resetModelPose,
  resetPlanCalibration,
  saveModelName,
  saveModelPose,
  savePlanCalibration,
  hasWriteAccess,
  enrollDevice,
  type ServerScene,
} from './api/campusApi';

const FALLBACK_METRICS: Metrics = {
  summary: { areaWan: 28.6, buildings: 12, rooms: 1240, deviceOnline: 96.8 },
};

async function bootstrap(): Promise<void> {
  const app = document.getElementById('app');
  const panels = app ? initAutoPanels(app) : null;
  // 展示脱敏始终生效：统一隐藏学院与团队名称，不再提供评委模式按钮
  const judgeMode = initJudgeMode();

  // 校内导航与场景漫游在模型就绪后初始化；先声明供 HUD / 调试句柄按需引用
  let navigationRuntime: NavigationPanelHandle | null = null;
  let tourRuntime: SceneTourHandle | null = null;
  let tourStops: SceneTourStop[] = [];

  // 栅格图纸运行时：manifest.plans 配几张就建几个，各自独立位姿与本机缓存。
  // 地块 / 分期图 / 管线图等后续插入的图都走这一套，不再写死单张总平面。
  interface PlanRuntime {
    id: string;
    name: string;
    url: string;
    storeKey: string;
    defaults: PlanParams;
    params: PlanParams;
    visible: boolean;
    alpha: number;
    enabled: boolean;
    available: boolean;
    note?: string;
    overlay: ReturnType<typeof createPlanOverlay> | null;
    calibrator: ReturnType<typeof createPlanCalibrator> | null;
  }
  const planRuntimes: PlanRuntime[] = [];
  const planById = new Map<string, PlanRuntime>();
  /** 后端共享校准：可达且已保存时优先于本机缓存与 manifest */
  const serverPlanParams = new Map<string, PlanParams>();
  const serverModelPoses = new Map<string, ModelPose>();
  /**
   * 云端是否可达。
   * true：服务端是唯一真值；
   * false：用最近一次云端快照（本机缓存）兜底，界面必须持续显示「离线 · 本机缓存」。
   */
  let serverReachable = false;
  /** 最近一次成功读取的云端快照，只在校验失败 / 不可达时兜底显示 */
  const offlinePlanParams = new Map<string, PlanParams>();
  const offlineModelPoses = new Map<string, ModelPose>();
  /** 当前处于「调整」态的图纸 id；null 表示没有任何图纸被选中 */
  let activePlanId: string | null = null;
  const primaryPlan = (): PlanRuntime | null => planRuntimes[0] ?? null;

  /** 配置 → 初始图纸参数：四至或「中心 + 米制尺寸」二选一 */
  const planDefaultsOf = (cfg: PlanLayer): PlanParams => {
    const rotation = cfg.rotation ?? 0;
    if (
      Number.isFinite(cfg.west) &&
      Number.isFinite(cfg.south) &&
      Number.isFinite(cfg.east) &&
      Number.isFinite(cfg.north)
    ) {
      return planDefaultsFromBounds(
        {
          west: cfg.west as number,
          south: cfg.south as number,
          east: cfg.east as number,
          north: cfg.north as number,
        },
        rotation
      );
    }
    if (cfg.center && Number.isFinite(cfg.widthM) && Number.isFinite(cfg.heightM)) {
      return {
        lng: cfg.center.lng,
        lat: cfg.center.lat,
        widthM: cfg.widthM as number,
        heightM: cfg.heightM as number,
        rotation,
      };
    }
    return { ...PLAN_DEFAULTS, rotation };
  };

  // 场景状态（供 AI 助手的指令与解说词读取）
  let currentView: ViewKey = 'overview';
  let nightMode = false;
  /** 视角手感偏好（本机记忆）：灵敏度倍率与纵向反转 */
  let viewPrefs: ViewPrefs = loadViewPrefs();
  /** 低性能自适应分辨率倍率（不改用户的画质档位偏好） */
  let adaptiveScale = 1;
  /** 是否开启「跟随选中对象」 */
  let followOn = false;
  /** 后置引用：CameraDirector 在场景/模型初始化后创建 */
  let directorRef: CameraDirector | null = null;
  let selectedCode = 'B01';
  /** 演示模式（默认）/ 编辑模式：只有编辑模式才出现校准、手柄与调试工具 */
  let uiMode: UiMode = loadMode();
  /** 编辑能力只在本机生效：未授权设备永远只呈现演示模式，也不出现编辑入口 */
  // 手机/窄屏不提供编辑能力：避免移动端套用本机校准，与电脑端显示不一致
  let editAvailable = !isCompactViewport() && isEditUnlocked();
  let editArm = 0;
  /** 助手在 HUD 之后初始化；模式 / 图层变化时通知它刷新快捷问题 */
  let assistantRef: ReturnType<typeof initAssistant> | null = null;
  /** 对外通道图层（天地图驾车规划数据，按需加载） */
  let externalRoutes: ExternalRoutesLayer | null = null;
  let externalRoutesVisible = false;
  /** 是否正处于对外通道的大范围相机视图（关闭图层时恢复校园取景约束） */
  let routeViewOn = false;
  /** 画质档位（本机记忆）：高清 / 流畅，各自落到真实渲染参数 */
  type QualityTier = 'high' | 'smooth';
  const QUALITY_KEY = 'campus.quality';
  const QUALITY_LEGACY_KEY = 'campus.lowSpec';
  const QUALITY_PRESETS: Record<
    QualityTier,
    {
      label: string;
      resolutionScale: number;
      msaa: number;
      fxaa: boolean;
      sse: number;
      tileCache: number;
      minPixels: number;
      maxDistance: number;
    }
  > = {
    high: {
      label: '高清',
      resolutionScale: 1,
      msaa: 4,
      fxaa: false,
      sse: 2,
      tileCache: 120,
      minPixels: 3,
      maxDistance: 12000,
    },
    smooth: {
      label: '流畅',
      resolutionScale: 0.7,
      msaa: 1,
      // 实测：0.7 分辨率下再加 FXAA 后处理反而比 4x MSAA 更慢，流畅档直接关掉
      fxaa: false,
      sse: 8,
      tileCache: 40,
      minPixels: 10,
      maxDistance: 3000,
    },
  };
  const loadQuality = (): QualityTier => {
    const saved = window.localStorage.getItem(QUALITY_KEY);
    if (saved === 'high' || saved === 'smooth') return saved;
    // 兼容旧的「流畅」开关
    return window.localStorage.getItem(QUALITY_LEGACY_KEY) === '1' ? 'smooth' : 'high';
  };
  let quality: QualityTier = loadQuality();

  /** 演示端轮询云端校准间隔：电脑保存后手机最迟这么久刷新 */
  const SCENE_POLL_MS = 15_000;
  /** 保存失败项的补传间隔 */
  const PENDING_RETRY_MS = 20_000;
  /** 同步失败提示的节流窗口，避免断网期间反复弹提示 */
  const SYNC_WARN_THROTTLE_MS = 20_000;
  /** 旧页面按版本重载的一次性标记（sessionStorage，仅本标签页有效） */
  const RELOAD_MARK_KEY = 'campus.reloadedFor';

  /** 蓝图体块占位：进入场景先给完整校园体量，精模解析完成后按批淡入替换 */
  let massingGhosts: MassingGhosts | null = null;

  const hud = initHud({
    onView: (key) => {
      currentView = key;
      if (followOn) setFollowOn(false, true);
      cameraControls.cancel();
      director.flyTo(key);
    },
    onTheme: (night) => applyTheme(night),
    onLayer: (key, visible) => {
      if (key === 'bim') {
        modelHandles.get(A1_LAYER_ID)?.setVisible(visible);
        syncModelToggle(A1_LAYER_ID, visible);
        assistantRef?.refresh();
        return;
      }
      campus.sources[key].show = visible;
      viewer.scene.requestRender();
      assistantRef?.refresh();
    },
    onExternalRoutesVisible: (visible) => setExternalRoutesVisible(visible),
    onPlanVisible: (id, visible) => {
      const plan = planById.get(id);
      if (!plan) return;
      plan.visible = visible;
      plan.overlay?.setVisible(visible);
      // 隐藏正在调整的图纸时同步取消选中，避免手柄悬在空处
      if (!visible && activePlanId === id) setPlanAdjust(false);
      viewer.scene.requestRender();
      assistantRef?.refresh();
    },
    onPlanAlpha: (id, alpha) => {
      const plan = planById.get(id);
      if (!plan) return;
      plan.alpha = alpha;
      plan.overlay?.setAlpha(alpha);
      viewer.scene.requestRender();
      assistantRef?.refresh();
    },
    onPlanAdjust: (id, on) => setPlanAdjust(on, id),
    // 图纸校准：拖动/手柄/数字输入实时生效，commit 时落本机缓存并同步服务端
    onPlanParams: (id, params, commit) => {
      const plan = planById.get(id);
      if (!plan) return;
      applyPlanParams(id, params);
      if (commit) {
        savePlanParams(plan.params, plan.storeKey, plan.defaults);
        void savePlanCalibration(id, params).then((ok) => {
          if (ok) {
            pendingPlanSaves.delete(id);
            // 回读确认成功：立刻记为共享真值，避免下一次重套退回旧服务端值
            serverPlanParams.set(id, params);
          } else if (getAuthState() === 'invalid') {
            // 令牌明确失效：撤回本机参数并收回编辑态，避免和云端长期不一致
            pendingPlanSaves.delete(id);
            clearPlanParams(plan.storeKey);
            const resolved = resolvePlanParams(plan);
            applyPlanParams(id, resolved.params, resolved.source);
            revokeEditAuth();
            return;
          } else if (serverReachable) {
            // 服务端可达却写入失败：撤回本机参数，按云端值显示
            pendingPlanSaves.delete(id);
            clearPlanParams(plan.storeKey);
            const resolved = resolvePlanParams(plan);
            applyPlanParams(id, resolved.params, resolved.source);
          } else {
            pendingPlanSaves.set(id, params);
          }
          notifySync(ok);
        });
      }
    },
    onPlanReset: (id) => {
      const plan = planById.get(id);
      if (!plan) return;
      clearPlanParams(plan.storeKey);
      serverPlanParams.delete(id);
      applyPlanParams(id, plan.defaults);
      void resetPlanCalibration(id);
      hud.toast('已重置');
    },
    onPlanCopy: (id, text) => {
      navigator.clipboard?.writeText(text).then(
        () => hud.toast('已复制'),
        () => hud.toast('复制失败')
      );
    },
    onModelLayer: (id, visible) => {
      const layer = modelLayers.find((item) => item.id === id);
      if (layer) layer.enabled = visible;
      modelHandles.get(id)?.setVisible(visible);
      massingGhosts?.setVisible(id, visible);
      if (!visible) gizmos.get(id)?.deselect();
      hud.setModelLayerVisible(id, visible);
      refreshModelNameLabel(id);
      viewer.scene.requestRender();
      assistantRef?.refresh();
    },
    onModelSelect: (id, additive) => {
      selectModel(id, { additive, openPanel: false });
    },
    onModelLocate: (id) => {
      selectModel(id, { fly: true, openPanel: false });
      if (isCompactViewport()) panels?.closeAll();
    },
    onModelBulkVisible: (ids, visible) => {
      for (const id of ids) {
        const layer = modelLayers.find((item) => item.id === id);
        if (layer) layer.enabled = visible;
        modelHandles.get(id)?.setVisible(visible);
        massingGhosts?.setVisible(id, visible);
        if (!visible) gizmos.get(id)?.deselect();
      }
      renderModelLayers();
      viewer.scene.requestRender();
      assistantRef?.refresh();
    },
    // 编辑模式改名：本机立即可见，授权设备同步写入云端场景快照
    onModelRename: (id, name) => {
      const layer = modelLayers.find((item) => item.id === id);
      if (!layer) return;
      layer.name = name;
      modelNameCache[id] = name;
      storeModelNames();
      renderModelLayers();
      refreshSelection();
      assistantRef?.refresh();
      if (!serverReachable) {
        hud.toast('离线 · 仅本机');
        return;
      }
      if (!serverCanEdit) {
        hud.toast('无编辑权 · 仅本机', 5200);
        return;
      }
      pendingNameSaves.set(id, name);
      void saveModelName(id, name).then((ok) => {
        if (ok) {
          pendingNameSaves.delete(id);
          hud.toast('已同步');
        } else {
          hud.toast('保存失败 · 将重试', 5200);
        }
      });
    },
    onModelOpacity: (id, alpha) => {
      const layer = modelLayers.find((item) => item.id === id);
      if (layer) layer.opacity = alpha;
      modelHandles.get(id)?.setOpacity(alpha);
      massingGhosts?.setOpacity(id, alpha);
    },
    // 校准面板：只改 modelMatrix / scale，不重载模型；同时落到本机缓存
    onModelPose: (id, pose) => {
      applyModelPose(id, { ...pose }, true);
    },
    onModelPoseReset: (id) => {
      resetModelToManifest(id);
    },
    // 右侧「当前对象」下拉：切换选中对象，不移动相机
    onObjectSelect: (id) => selectModel(id, { openPanel: false }),
    onNav: () => {
      if (navigationRuntime?.isOpen()) {
        navigationRuntime.close();
        return;
      }
      openNavigation();
    },
    onTour: () => toggleTour(),
    onZoom: (delta) => cameraControls.zoomByHeight(delta),
    onReset: () => {
      tourRuntime?.stop();
      currentView = 'overview';
      if (followOn) setFollowOn(false, true);
      cameraControls.cancel();
      director.flyTo('overview');
      hud.setDockMode('overview');
      // 手机上点「总览」只复位镜头，不弹出详情抽屉盖住场景
      select('B01', { openPanel: false });
    },
    onImagerySource: (key) => {
      imagery.setSource(key);
      raisePlan();
    },
    onImageryLabels: (on) => {
      imagery.setLabels(on);
      raisePlan();
    },
    onModeToggle: () => {
      if (!editAvailable) return;
      if (uiMode === 'edit') {
        // 退出编辑重新套用共享真值：已写入云端的改动保持不变；
        // 云端不可达时本机改动继续显示并标为未同步，绝不静默回到配置值。
        applyUiMode('demo', true);
        logCampusAccess('mode.demo');
        const drafts = countLocalDrafts();
        hud.toast(
          serverReachable
            ? drafts
              ? `已退出编辑 · ${drafts} 项待补传`
              : '已退出编辑'
            : '已退出编辑 · 仅本机',
          4200
        );
        return;
      }
      // 防误触：3 秒内二次点击才真正进入编辑模式
      if (Date.now() - editArm > 3000) {
        editArm = Date.now();
        hud.toast('再点一次进入编辑', 3200);
        return;
      }
      editArm = 0;
      applyUiMode('edit', false);
      logCampusAccess('mode.edit');
      hud.toast('已进入编辑');
    },
    onQualityToggle: () => {
      quality = quality === 'high' ? 'smooth' : 'high';
      applyQuality();
      hud.toast(quality === 'smooth' ? '流畅' : '高清');
      assistantRef?.refresh();
    },
    onViewPrefsChange: (next) => {
      viewPrefs = normalizeViewPrefs(next);
      saveViewPrefs(viewPrefs);
      hud.setViewPrefs(viewPrefs);
    },
    onFollowToggle: () => setFollowOn(!followOn),
  });
  hud.setViewPrefs(viewPrefs);

  /** 保存失败的对象：网络或令牌恢复后自动补传，避免“调完只在本机、过一会又回原位” */
  const pendingModelSaves = new Map<string, ModelPose>();
  /**
   * 本次页面会话产生的位姿草稿（拖动中 / 已提交待服务端回读）。
   * 只影响本设备显示：历史残留草稿仍由 pruneStaleDrafts 清掉，绝不参与。
   */
  const sessionDrafts = new Map<string, ModelPose>();
  /** 同一模型的保存串行执行，避免并发 PUT 乱序把旧值写到最后 */
  const poseSaveChains = new Map<string, Promise<void>>();
  const pendingPlanSaves = new Map<string, PlanParams>();

  /** 云端保存失败时给一次可见提示，避免“以为同步了、其实只在本机” */
  let lastSyncWarnAt = 0;
  const notifySync = (ok: boolean, meta?: Record<string, unknown>): void => {
    if (ok) {
      setSyncChip('已同步');
      return;
    }
    logCampusAccess('save.failed', { canEdit: serverCanEdit, ...meta });
    // 同步失败必须一直可见：只弹一次 toast，用户看到角标就知道「只在本机」
    setSyncChip('未保存', true);
    const now = Date.now();
    if (now - lastSyncWarnAt < SYNC_WARN_THROTTLE_MS) return;
    lastSyncWarnAt = now;
    hud.toast('保存失败 · 仅本机，将自动重试', 3600);
  };

  /** 同步状态角标：把「电脑改了但云端没收到」直接摆在界面上，避免两端悄悄不一致 */
  const syncChip = document.createElement('div');
  // 稳定的可定位 id：自动化验证与用户排查都直接读这里的状态文案
  syncChip.id = 'syncStatusChip';
  syncChip.style.cssText = [
    'position:fixed',
    'left:12px',
    'bottom:68px',
    'z-index:70',
    'padding:3px 9px',
    'border-radius:999px',
    'font-size:12px',
    'line-height:1.6',
    'color:#8fd3ff',
    'background:rgba(4,18,30,.66)',
    'border:1px solid rgba(143,211,255,.22)',
    'pointer-events:none',
    'white-space:nowrap',
    'opacity:0',
    'transition:opacity .3s',
  ].join(';');
  // 挂到 #app 内：面板展开时可用 .app.is-left-open / is-right-open 让状态胶囊同步避让
  (app ?? document.body).appendChild(syncChip);
  let chipHideTimer = 0;
  /** 授权失效待重新绑定：此状态下角标必须常驻可点，不能被「已同步」覆盖 */
  let rebindPending = false;
  const setSyncChip = (text: string, bad = false): void => {
    // 授权失效时角标是唯一的重新绑定入口，任何同步提示都不能盖掉它
    if (rebindPending) return;
    window.clearTimeout(chipHideTimer);
    syncChip.textContent = text;
    syncChip.style.color = bad ? '#ffb27a' : '#8fd3ff';
    syncChip.style.borderColor = bad ? 'rgba(255,178,122,.42)' : 'rgba(143,211,255,.22)';
    syncChip.style.opacity = '1';
    syncChip.style.pointerEvents = 'none';
    syncChip.style.cursor = 'default';
    syncChip.onclick = null;
    // 正常态几秒后淡出，失败态常驻
    if (!bad) chipHideTimer = window.setTimeout(() => (syncChip.style.opacity = '0'), 4000);
  };

  /**
   * 云端不可达横幅：常驻显示，不能只靠会自动淡出的角标，
   * 否则用户会把「本机缓存」误认为共享配置值。
   */
  const offlineBanner = document.createElement('div');
  offlineBanner.className = 'offline-banner';
  offlineBanner.hidden = true;
  document.body.appendChild(offlineBanner);
  const setOfflineBanner = (on: boolean, text = ''): void => {
    offlineBanner.hidden = !on;
    offlineBanner.textContent = on ? text : '';
    app?.classList.toggle('has-offline-banner', on);
  };

  /**
   * 编辑授权失效时把角标变成可点入口：
   * 之前绑定过的电脑点一下、输入口令即可恢复写权限，并把本机未同步的调整补传上去。
   */
  const offerRebind = (): void => {
    if (isCompactViewport() || !isEditUnlocked() || serverCanEdit) return;
    rebindPending = true;
    window.clearTimeout(chipHideTimer);
    syncChip.textContent = '无编辑权 · 重新绑定';
    syncChip.style.color = '#ffb27a';
    syncChip.style.borderColor = 'rgba(255,178,122,.42)';
    syncChip.style.opacity = '1';
    syncChip.style.pointerEvents = 'auto';
    syncChip.style.cursor = 'pointer';
    syncChip.onclick = async () => {
      const code = window.prompt('输入编辑口令');
      if (!code) return;
      syncChip.textContent = '绑定中…';
      const ok = await enrollDevice(code.trim());
      if (!ok) {
        hud.toast('口令错误');
        return;
      }
      unlockEditDevice();
      serverCanEdit = true;
      editAvailable = true;
      rebindPending = false;
      syncChip.onclick = null;
      setSyncChip('已绑定 · 补传中');
      await retryPendingSaves();
      await syncScene();
      logCampusAccess('rebind.ok', { device: getDeviceId().slice(0, 10) });
    };
  };

  hud.setLoading(0.05, '加载校区配置…');

  let manifest: Manifest;
  let metrics: Metrics;
  try {
    [manifest, metrics] = await Promise.all([
      loadJson<Manifest>('/data/manifest.json'),
      loadJson<Metrics>('/data/metrics.json').catch(() => FALLBACK_METRICS),
    ]);
  } catch (err) {
    console.error(err);
    hud.toast('配置加载失败');
    return;
  }

  hud.setLoading(0.12, '初始化三维引擎…');

  const container = document.getElementById('cesiumContainer');
  if (!container) throw new Error('缺少 cesiumContainer');

  const { viewer } = createScene(container);
  massingGhosts = createMassingGhosts(viewer);
  /** 对外通道图层：首次打开时按需读取 data/gis/tdt-external-routes.geojson */
  externalRoutes = createExternalRoutesLayer(viewer);
  function setExternalRoutesVisible(visible: boolean): void {
    if (!externalRoutes) return;
    externalRoutesVisible = visible;
    hud.setExternalRoutesVisible(visible);
    if (!visible && routeViewOn) {
      // 关闭图层：相机上限与中心钳制恢复到校园范围，并回到总览
      routeViewOn = false;
      director.disableRouteView();
    }
    void externalRoutes.setVisible(visible).then((ok) => {
      if (!ok) {
        externalRoutesVisible = false;
        hud.setExternalRoutesVisible(false);
        hud.toast('对外通道数据加载失败，请稍后重试');
        if (routeViewOn) {
          routeViewOn = false;
          director.disableRouteView();
        }
      } else if (visible) {
        // 打开图层：放宽相机缩放上限并飞到能看全所有对外通道的视角
        const bounds = externalRoutes?.getBounds() ?? null;
        if (bounds) {
          routeViewOn = true;
          director.enableRouteView(bounds);
        }
      }
      assistantRef?.refresh();
    });
  }
  /** 浏览态相机手感：统一旋转/平移/缩放/阻尼与边界，读取视角偏好与跟随目标 */
  const cameraControls = installCameraControls(viewer, undefined, () => director.heightLimits(), {
    getPreferences: () => viewPrefs,
    getOrbitPivot: () => directorRef?.followPivot() ?? null,
  });

  // 地形：总图标高 + SRTM 融合的本地 DEM，加载失败自动回退平面场景
  hud.setLoading(0.16, '加载校园地形…');
  await installCampusTerrain(viewer);
  hud.setLoading(0.26, '准备总平面与路网…');

  // FPS 指示：按真实渲染帧统计；相机静止时保持上次读数并降透明度
  const fpsEl = document.getElementById('fps');
  const fpsValueEl = document.getElementById('fpsValue');
  if (fpsEl && fpsValueEl) {
    let frames = 0;
    let last = performance.now();
    viewer.scene.postRender.addEventListener(() => {
      frames += 1;
    });
    window.setInterval(() => {
      const now = performance.now();
      if (frames > 0) {
        const fps = Math.round((frames * 1000) / (now - last));
        fpsValueEl.textContent = String(fps);
        fpsEl.dataset.level = fps >= 50 ? 'good' : fps >= 30 ? 'mid' : 'low';
        fpsEl.classList.remove('is-idle');
      } else {
        fpsEl.classList.add('is-idle');
      }
      frames = 0;
      last = now;
    }, 1000);
  }

  /** 运行时防卡：远景或屏幕占比过小的模型直接不渲染，近距离自动恢复 */
  const perfGuard = createModelPerfGuard(viewer, { minPixels: 6, maxDistance: 6000 });

  /** 画质档位：落到分辨率、MSAA/FXAA、影像瓦片精度与模型剔除阈值 */
  function applyQuality(): void {
    const preset = QUALITY_PRESETS[quality];
    const scene = viewer.scene;
    viewer.resolutionScale = preset.resolutionScale * adaptiveScale;
    scene.msaaSamples = preset.msaa;
    scene.postProcessStages.fxaa.enabled = preset.fxaa;
    scene.globe.maximumScreenSpaceError = preset.sse;
    scene.globe.tileCacheSize = preset.tileCache;
    perfGuard.setOptions({ minPixels: preset.minPixels, maxDistance: preset.maxDistance });
    window.localStorage.setItem(QUALITY_KEY, quality);
    hud.setQuality(quality);
    scene.requestRender();
  }
  applyQuality();
  /** 低性能自动降级：仅在相机持续操作且连续低帧率时临时降低渲染分辨率，静止后恢复 */
  const cameraPerf = installCameraPerfGuard(viewer, {
    onScaleChange: (scale) => {
      adaptiveScale = scale;
      viewer.resolutionScale = QUALITY_PRESETS[quality].resolutionScale * adaptiveScale;
      viewer.scene.requestRender();
    },
  });

  const imagery = createImageryController(viewer, {
    tiandituKey: loadImageryConfig().tiandituKey,
    onStateChange: (state) => hud.setImagerySource(state),
    onFallback: (message) => {
      hud.toast(message, 4200);
      raisePlan();
    },
  });
  hud.setImagerySource(imagery.getState());

  // 栅格图纸：manifest.plans 为主，缺省回退到内置的一期总平面。
  // 后续插入新图纸只需在 manifest 里追加一条，代码无需改动。
  const compactView = isCompactViewport();
  const planConfigs: PlanLayer[] =
    manifest.plans && manifest.plans.length > 0
      ? manifest.plans
      : [
          {
            id: 'plan',
            name: '一期总平面',
            url: PLAN_OVERLAY.url,
            urlMobile: PLAN_OVERLAY.urlMobile,
            enabled: true,
            alpha: PLAN_OVERLAY.defaultAlpha,
            west: PLAN_OVERLAY.west,
            south: PLAN_OVERLAY.south,
            east: PLAN_OVERLAY.east,
            north: PLAN_OVERLAY.north,
            rotation: 0,
          },
        ];

  planConfigs.forEach((cfg, index) => {
    const defaults = planDefaultsOf(cfg);
    // 第一张沿用旧 key，已存在的本机校准不丢；其余按图层 id 独立存储
    const storeKey = index === 0 ? PLAN_STORE_KEY : `${PLAN_STORE_KEY}:${cfg.id}`;
    const url = withBase((compactView && cfg.urlMobile) || cfg.url || '');
    const runtime: PlanRuntime = {
      id: cfg.id,
      name: cfg.name,
      url,
      storeKey,
      defaults,
      // 图纸参数：首屏只按 manifest，服务端值稍后由 syncScene 覆盖
      params: { ...defaults },
      visible: cfg.enabled !== false,
      alpha: cfg.alpha ?? PLAN_OVERLAY.defaultAlpha,
      enabled: cfg.enabled !== false,
      available: Boolean(url),
      note: cfg.note,
      overlay: null,
      calibrator: null,
    };
    planRuntimes.push(runtime);
    planById.set(runtime.id, runtime);
  });

  // 所有图纸贴图就绪后才允许进入场景，避免进入后图纸才慢慢浮现
  const loadPlan = (plan: PlanRuntime): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!plan.url) {
        plan.available = false;
        resolve();
        return;
      }
      const timer = window.setTimeout(() => resolve(), 8000);
      const image = new Image();
      image.decoding = 'async';
      image.onload = () => {
        window.clearTimeout(timer);
        const overlay = createPlanOverlay(viewer, {
          url: plan.url,
          alpha: plan.alpha,
          params: plan.params,
          image,
        });
        overlay.setVisible(plan.visible);
        plan.overlay = overlay;
        plan.calibrator = createPlanCalibrator(viewer, overlay, {
          onChange: (next, commit) => {
            applyPlanParams(plan.id, next);
            if (commit) {
              savePlanParams(plan.params, plan.storeKey, plan.defaults);
              void savePlanCalibration(plan.id, next).then((ok) => {
                if (ok) pendingPlanSaves.delete(plan.id);
                else pendingPlanSaves.set(plan.id, next);
                notifySync(ok);
              });
            }
          },
        });
        plan.calibrator.setEnabled(false);
        plan.available = true;
        applyPlanParams(plan.id, plan.params);
        renderPlanLayers();
        resolve();
      };
      image.onerror = () => {
        window.clearTimeout(timer);
        plan.available = false;
        renderPlanLayers();
        resolve();
      };
      image.src = plan.url;
    });
  const planReady = Promise.all(planRuntimes.map(loadPlan)).then(() => undefined);
  const raisePlan = () => {
    viewer.scene.requestRender();
  };
  const campusOrigin = manifest.campus.origin;
  // 局部坐标系原点整体抬到地形场坪高程，模型/图纸的位姿数据本身不变
  const frame = new CampusFrame({
    ...campusOrigin,
    height: campusOrigin.height + terrainBaseElevation(),
  });
  const campus = buildCampus(viewer, frame);
  const director = new CameraDirector(viewer, frame, PLAN_OVERLAY);
  directorRef = director;
  // 浏览态键盘导航（方向键/WASD 平移、+/- 缩放、Home/R 回总览）；编辑态自动让位给手柄
  installKeyboardNav(
    viewer,
    director,
    () => uiMode === 'demo',
    (delta) => cameraControls.zoomByHeight(delta),
    () => viewPrefs
  );
  // 标准手柄：左摇杆平移、右摇杆旋转、LT/RT 缩放，与鼠标/键盘共用偏好与边界
  installGamepadNav(viewer, director, () => uiMode === 'demo', cameraControls);
  // 任意定位飞行开始时取消正在进行的滚轮缓动/旋转惯性
  setFlyToBoxStartHook(() => cameraControls.cancel());
  const manifestByCode = new Map(manifest.buildings.map((b) => [b.code, b]));

  // B01 的真实落位：manifest 为主，编辑模式改过的位姿随后由统一机制覆盖
  const b01 = manifest.buildings.find((item) => item.code === 'B01');
  const manifestOrigin: CampusOrigin | null = b01 ? { ...b01.origin } : null;

  let ifcGlb: GlbLayerHandle | null = null;

  /** 模型图层共用「显隐 + 透明度 + 选中描边 + 位姿」能力 */
  interface ModelHandle {
    setVisible(visible: boolean): void;
    setOpacity(alpha: number): void;
    setHighlight?(on: boolean): void;
    applyPose?(pose: ModelPose): void;
  }
  const modelLayers: ModelLayer[] = manifest.modelLayers ?? [];
  /**
   * 编辑模式下改过的模型名称：本机先落缓存保证刷新/离线可见，
   * 服务端场景快照里的 names 再覆盖，实现跨设备同步。
   */
  const MODEL_NAME_CACHE_KEY = 'campus.modelNames';
  const modelNameCache: Record<string, string> = {};
  const pendingNameSaves = new Map<string, string>();
  const storeModelNames = (): void => {
    try {
      window.localStorage.setItem(MODEL_NAME_CACHE_KEY, JSON.stringify(modelNameCache));
    } catch {
      /* 隐私模式忽略 */
    }
  };
  try {
    const raw = window.localStorage.getItem(MODEL_NAME_CACHE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    for (const [id, value] of Object.entries(parsed ?? {})) {
      if (typeof value !== 'string' || !value.trim()) continue;
      modelNameCache[id] = value;
      const layer = modelLayers.find((entry) => entry.id === id);
      if (layer) layer.name = value;
    }
  } catch {
    /* 本机名称缓存损坏时回退到 manifest 默认名称 */
  }
  const A1_LAYER_ID = 'a1';
  const A11_LAYER_ID = 'a11';
  const IFC_LAYER_ID = 'ifc-dorm';
  /** 校园地形（DWG 重建 3D Tiles）图层 id，manifest 末尾追加 */
  const TERRAIN_LAYER_ID = 'terrain-site';
  /**
   * 宿舍楼实例图层：manifest 里一条楼 = 一个实例（ifc-dorm、ifc-dorm-02…ifc-dorm-20）。
   * 它们共用同一份 IFC 文件，替换 IFC 后全部同步更新；位姿、显隐、透明度各自独立。
   */
  const DORM_LAYER_IDS = modelLayers
    .filter((layer) => layer.id === IFC_LAYER_ID || layer.id.startsWith(`${IFC_LAYER_ID}-`))
    .map((layer) => layer.id);
  const modelHandles = new Map<string, ModelHandle>();
  /** 模型名称标签层：独立于模型几何，浮在楼顶、始终朝向镜头 */
  const modelNameLabels = createModelNameLabels(viewer);
  const failedLayers = new Map<string, string>();
  /** manifest 里的初始位姿，供校准面板「重置」使用（不随后续调整变化） */
  const modelPoseDefaults = new Map<string, ModelPose>();
  /** 各模型当前位姿：经纬度 / 旋转 / 缩放 / 离地高度，各自独立缓存 */
  const modelPose = new Map<string, ModelPose>();

  /**
   * 位姿来源（唯一真值链）：
   * - server：服务端共享校准，所有设备相同；
   * - draft：编辑态下尚未被服务端确认的本机草稿；
   * - offline：云端不可达时的本机缓存（最近一次云端快照 / 未同步草稿），必须持续提示；
   * - config：manifest 正式配置（云端可达但无校准，或不可达且无任何本机缓存）。
   */
  type CalibrationSource = PoseSource;
  /** 各模型当前实际生效的来源，供 HUD 标注与自动化验证读取 */
  const poseSources = new Map<string, CalibrationSource>();

  /** 本机还有多少模型草稿没写入服务端（退出编辑时提示用） */
  const countLocalDrafts = (): number => {
    let count = 0;
    for (const [id, base] of modelPoseDefaults) {
      if (loadStoredPoseState(id, base)?.pending) count += 1;
    }
    return count;
  };

  /**
   * 模型位姿统一取值。
   * 本会话正在编辑/待回读的草稿优先（该设备正在操作，轮询不得把它拉回旧值）；
   * 其余情况：云端可达 → 服务端 > manifest；云端不可达 → 未同步草稿 > 云端快照 > manifest。
   * 历史残留草稿永远不参与显示（由 pruneStaleDrafts 清理）。
   */
  const resolveModelPose = (
    layerId: string
  ): { pose: ModelPose; source: CalibrationSource } | null => {
    const defaults = modelPoseDefaults.get(layerId);
    if (!defaults) return null;
    // 本次页面会话里用户刚拖/刚提交的位置：仅编辑态保持显示，
    // 否则 15 秒轮询重套服务端真值会把正在编辑的模型拉回原位；
    // 一旦退出编辑，本机草稿立即停止参与显示，其他设备仍只读服务端。
    const draft = uiMode === 'edit' ? sessionDrafts.get(layerId) : null;
    if (draft) return { pose: { ...defaults, ...draft }, source: 'draft' };
    // 服务端可达：服务端是唯一真值
    if (serverReachable) {
      const server = serverModelPoses.get(layerId);
      if (server) return { pose: { ...defaults, ...server }, source: 'server' };
      return { pose: { ...defaults }, source: 'config' };
    }
    // 仅云端不可达时才允许兜底：未同步草稿 > 最近一次云端快照 > manifest
    const local = loadStoredPoseState(layerId, defaults);
    if (local?.pending) {
      return { pose: { ...defaults, ...local.pose }, source: 'offline' };
    }
    const cached = offlineModelPoses.get(layerId);
    if (cached) return { pose: { ...defaults, ...cached }, source: 'offline' };
    return { pose: { ...defaults }, source: 'config' };
  };

  /** 图纸参数同一套真值链：服务端可达时只认服务端 / manifest */
  const resolvePlanParams = (
    plan: PlanRuntime
  ): { params: PlanParams; source: CalibrationSource } => {
    if (serverReachable) {
      const server = serverPlanParams.get(plan.id);
      if (server) return { params: { ...server }, source: 'server' };
      return { params: { ...plan.defaults }, source: 'config' };
    }
    const pending = pendingPlanSaves.get(plan.id);
    if (pending) return { params: { ...pending }, source: 'offline' };
    const local = loadPlanParams(plan.storeKey, plan.defaults);
    if (local) return { params: { ...local }, source: 'offline' };
    const cached = offlinePlanParams.get(plan.id);
    if (cached) return { params: { ...cached }, source: 'offline' };
    return { params: { ...plan.defaults }, source: 'config' };
  };

  for (const layer of modelLayers) {
    let defaults: ModelPose | null = null;
    if (layer.type === 'bim') {
      const building = manifestByCode.get(layer.buildingCode ?? 'B01');
      defaults = {
        lng: building?.origin.lng ?? campusOrigin.lng,
        lat: building?.origin.lat ?? campusOrigin.lat,
        rotation: (building?.origin.heading ?? 0) + (layer.rotation ?? 0),
        scale: layer.scale ?? 1,
        heightOffset: layer.heightOffset ?? 0,
      };
    } else if ((layer.type === 'glb' || layer.type === 'ifc' || layer.type === '3dtiles') && layer.origin) {
      // glb 与 3D Tiles 共用同一套位姿：后续新增倾斜摄影也能直接选中并调整
      defaults = poseFromLayer(layer);
    }
    if (!defaults) continue;
    modelPoseDefaults.set(layer.id, defaults);
    // 首屏按共享真值（服务端 > manifest）渲染
    const resolved = resolveModelPose(layer.id);
    modelPose.set(layer.id, resolved ? resolved.pose : { ...defaults });
    poseSources.set(layer.id, resolved?.source ?? 'config');
  }

  /** 位姿经纬度 → frame 局部坐标（米） */
  const frameLocalOfPose = (pose: ModelPose): [number, number] => {
    const mPerLng = 111320 * Math.cos(CesiumMath.toRadians(campusOrigin.lat));
    return [
      (pose.lng - campusOrigin.lng) * mPerLng,
      (pose.lat - campusOrigin.lat) * 110574,
    ];
  };
  // 教学区视角跟随云端校准后的 A-1/A-2 实际落点取景（取两栋中心的中点）
  director.setTeachFocusProvider(() => {
    const poses = [modelPose.get(A1_LAYER_ID), modelPose.get('a2')].filter(
      (pose): pose is ModelPose => Boolean(pose)
    );
    if (!poses.length) return null;
    let x = 0;
    let y = 0;
    for (const pose of poses) {
      const [px, py] = frameLocalOfPose(pose);
      x += px;
      y += py;
    }
    return { x: x / poses.length, y: y / poses.length };
  });
  // 南门视角跟随场地模型位姿 + B-17 大门场地局部坐标 (936.07, 226.29)
  director.setSouthGateFocusProvider(() => {
    const pose = modelPose.get(TERRAIN_LAYER_ID);
    if (!pose) return null;
    const [ox, oy] = frameLocalOfPose(pose);
    return { x: ox + 936.07, y: oy + 226.29, zOffset: pose.heightOffset ?? 0 };
  });

  /**
   * 模型位姿变化后同步对应楼栋的锚点与名称标签。
   * 任何带 buildingCode 的模型（A-1、宿舍楼以及后续新增）都走这一套。
   */
  const syncBuildingAnchor = (layerId: string, pose: ModelPose): void => {
    const code = modelLayers.find((layer) => layer.id === layerId)?.buildingCode;
    if (!code) return;
    const building = manifestByCode.get(code);
    if (building) {
      building.origin.lng = pose.lng;
      building.origin.lat = pose.lat;
    }
    refreshModelNameLabel(layerId);
  };

  type SceneSelection =
    | { kind: 'model'; layerId: string }
    | { kind: 'building'; code: string }
    | null;
  /** 当前选中的场景对象：最近一次点选的一栋（构件树与手柄跟随它） */
  let selection: SceneSelection = null;
  /** 编辑模式多选：按点选顺序保存，最后一项为「当前」 */
  const selectedOrder: string[] = [];
  const selectedSet = new Set<string>();
  /** Ctrl/⌘ 按下状态：Cesium 的点选事件不带修饰键，单独跟踪 */
  let ctrlDown = false;
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Control' || event.key === 'Meta') ctrlDown = true;
  });
  window.addEventListener('keyup', (event) => {
    if (event.key === 'Control' || event.key === 'Meta') ctrlDown = false;
  });
  window.addEventListener('blur', () => {
    ctrlDown = false;
  });
  /** 点选切换手势：每个模型独立一个实例，只在编辑模式创建 */
  const gizmos = new Map<string, ModelGizmoHandle>();
  const gizmoFrames = new Map<
    string,
    { pickIds: string[]; frameExtent?: { halfX: number; halfY: number; top: number } }
  >();

  /** 构件清单：按图层缓存，同一份数据不重复重置树内显隐状态 */
  const componentData = new Map<string, ComponentManifest>();
  /** 构件树定位时其余构件的透明程度：默认 90%（即 10% 不透明），可在工具区切换为 80% */
  let treeOtherTransparency = COMPONENT_TREE_OTHER_TRANSPARENCY_DEFAULT;
  /** 当前构件树高亮定位状态，用于切换不透明度时实时重套 */
  let lastTreeFocus: { layerId: string; names: string[] } | null = null;
  const collectComponentNames = (node: ComponentNode): string[] => {
    const names: string[] = [];
    const walk = (item: ComponentNode): void => {
      if (item.nodeName) names.push(item.nodeName);
      item.children?.forEach(walk);
    };
    walk(node);
    return names;
  };
  const componentTree = initComponentTree({
    onVisibility: (nodeName, visible) => {
      if (selection?.kind !== 'model') return;
      const handle = modelHandles.get(selection.layerId) as GlbLayerHandle | undefined;
      if (!handle?.setNodeVisible) return;
      if (!handle.setNodeVisible(nodeName, visible)) {
        console.warn(`[构件树] glb 中找不到节点 ${nodeName}`);
      }
    },
    /**
     * 构件树点击节点：定位到构件并高亮，同时把同一模型的其余构件统一淡化透明
     * （默认 90% 透明，可配置 80% 透明）；选中的构件在着色器里强制置前，不被其他构件遮挡。
     */
    onFocus: (node) => {
      if (!node || selection?.kind !== 'model') return;
      const layerId = selection.layerId;
      const handle = modelHandles.get(layerId) as GlbLayerHandle | undefined;
      if (!handle?.focusComponents) return;
      const names = collectComponentNames(node);
      if (!names.length) return;
      const layer = layerOf(layerId);
      if (layer && !layer.enabled) {
        layer.enabled = true;
        handle.setVisible(true);
        syncModelToggle(layerId, true);
      }
      // 着色器参数是「不透明度」：透明度 90% → 不透明度 10%
      const othersOpacity = Math.max(0, Math.min(1, 1 - treeOtherTransparency));
      handle.focusComponents(names, othersOpacity);
      lastTreeFocus = { layerId, names };
      // 构件聚焦定位时隐藏楼栋名称标签，避免浮在画面中央挡住选中的构件
      modelNameLabels.setVisible(layerId, false);
      if (followOn) setFollowOn(false, true);
      cameraControls.cancel();
      const isGroup = Boolean(node.children?.length);
      handle.locateComponents?.(names, {
        pitch: -Math.PI / 3,
        minRange: isGroup ? 16 : 10,
        raiseAboveRoof: true,
      });
      viewer.scene.requestRender();
    },
    onOtherOpacityChange: (transparency) => {
      treeOtherTransparency = transparency;
      if (lastTreeFocus && selection?.kind === 'model' && selection.layerId === lastTreeFocus.layerId) {
        const handle = modelHandles.get(lastTreeFocus.layerId) as GlbLayerHandle | undefined;
        const othersOpacity = Math.max(0, Math.min(1, 1 - treeOtherTransparency));
        handle?.focusComponents?.(lastTreeFocus.names, othersOpacity);
        viewer.scene.requestRender();
      }
    },
  });
  treeOtherTransparency = componentTree.getOtherTransparency();
  /** 离开某图层时把它的逐对象显隐恢复为全显，避免树状态与模型状态脱节 */
  let treeLayerId: string | null = null;
  const restoreLayerNodes = (layerId: string): void => {
    const data = componentData.get(layerId);
    const handle = modelHandles.get(layerId) as GlbLayerHandle | undefined;
    if (!data || !handle?.setNodeVisible) return;
    const walk = (nodes: ComponentManifest['nodes']): void => {
      nodes.forEach((node) => {
        if (node.nodeName) handle.setNodeVisible(node.nodeName, true);
        if (node.children) walk(node.children);
      });
    };
    walk(data.nodes);
  };

  const layerAvailable = (layer: ModelLayer): boolean => {
    if (failedLayers.has(layer.id)) return false;
    if (layer.type === 'bim') return Boolean(manifestByCode.get(layer.buildingCode ?? '')?.bim);
    return Boolean(layer.url && layer.url.trim());
  };

  /**
   * 楼顶名称标签：锚点取模型包围盒顶面中心再抬 6 m。
   * 名称始终读图层现有 name 字段（改名后同步），不写死文案。
   */
  const refreshModelNameLabel = (layerId: string): void => {
    const layer = modelLayers.find((item) => item.id === layerId);
    const handle = modelHandles.get(layerId) as GlbLayerHandle | undefined;
    if (!layer) {
      modelNameLabels.remove(layerId);
      return;
    }
    // 优先用模型局部包围盒的顶面中心：正对楼顶、不会被 ECEF 轴对齐盒拉高或偏移
    // 体量越大优先级越高：远处标签互相挤占时先保留 A-1 这类主楼
    const priority = layer.size ? Math.hypot(layer.size.length, layer.size.width) : 0;
    // 构件聚焦定位期间隐藏该楼栋标签，避免遮挡选中的构件
    const labelAllowed = lastTreeFocus?.layerId !== layerId && layer.enabled !== false && layerAvailable(layer);
    const anchor = handle?.getTopCenter?.(6) ?? null;
    if (anchor) {
      modelNameLabels.setLabel(layerId, layer.name, anchor, priority);
      modelNameLabels.setVisible(layerId, labelAllowed);
      return;
    }
    const corners = handle?.getWorldCorners?.() ?? null;
    if (!corners?.length) {
      modelNameLabels.remove(layerId);
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const p of corners) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
      if (p.z > maxZ) maxZ = p.z;
    }
    if (![minX, minY, maxX, maxY, maxZ].every((value) => Number.isFinite(value))) return;
    const top = new Cartesian3((minX + maxX) / 2, (minY + maxY) / 2, maxZ);
    const carto = Cartographic.fromCartesian(top);
    if (!carto) return;
    modelNameLabels.setLabel(
      layerId,
      layer.name,
      Cartesian3.fromRadians(carto.longitude, carto.latitude, carto.height + 6),
      priority
    );
    modelNameLabels.setVisible(layerId, labelAllowed);
  };

  const syncModelNameLabels = (): void => {
    for (const layer of modelLayers) refreshModelNameLabel(layer.id);
  };

  const renderModelLayers = (): void => {
    // 演示模式不摆「未接入」占位行，也不出现校准入口
    const shown = uiMode === 'edit' ? modelLayers : modelLayers.filter((layer) => layerAvailable(layer));
    hud.setModelLayers(
      shown.map<ModelLayerUiState>((layer) => {
        const available = layerAvailable(layer);
        const resolved = resolveModelPose(layer.id);
        const current = resolved?.pose ?? modelPose.get(layer.id);
        const defaults = modelPoseDefaults.get(layer.id);
        const isDraft = resolved?.source === 'draft';
        // 可调位姿的模型（GLB / 3D Tiles）在编辑模式下展开校准面板
        let calibration: ModelLayerUiState['calibration'];
        if (uiMode === 'edit' && available && current && defaults) {
          calibration = {
            pose: current,
            defaults,
            stored: isDraft,
          };
        }
        return {
          id: layer.id,
          name: layer.name,
          type: layer.type,
          buildingCode: layer.buildingCode,
          resourceKey: layer.mesh || layer.url || '',
          group: layer.group,
          available,
          enabled: layer.enabled && available,
          opacity: layer.opacity ?? 1,
          note: failedLayers.get(layer.id) ?? layer.note,
          showCount: layer.type === 'bim',
          poseSource: resolved?.source,
          calibration,
        };
      })
    );
    syncModelNameLabels();
  };

  let modelLayersFrame = 0;
  const scheduleModelLayers = (): void => {
    if (modelLayersFrame) return;
    modelLayersFrame = window.requestAnimationFrame(() => {
      modelLayersFrame = 0;
      renderModelLayers();
    });
  };

  /** 指令控制/AI 关掉 BIM 时，面板里的开关也要跟着变 */
  const syncModelToggle = (id: string, visible: boolean): void => {
    const layer = modelLayers.find((item) => item.id === id);
    if (layer) layer.enabled = visible;
    hud.setModelLayerVisible(id, visible);
    massingGhosts?.setVisible(id, visible);
    refreshModelNameLabel(id);
  };

  // 每个可调模型各自一个手柄实例；只在编辑模式按需创建，切回演示模式立即销毁（含 DOM 叠加层）
  const ensureGizmo = (layerId: string): ModelGizmoHandle | null => {
    if (uiMode !== 'edit') return null;
    const existing = gizmos.get(layerId);
    if (existing) return existing;
    const handle = modelHandles.get(layerId);
    const pose = modelPose.get(layerId);
    if (!handle?.applyPose || !pose) return null;
    const frame = gizmoFrames.get(layerId);
    const radius = frame?.frameExtent
      ? Math.max(frame.frameExtent.halfX, frame.frameExtent.halfY)
      : (handle as GlbLayerHandle).localRadius ?? 12;
    const gizmo = createModelGizmo(viewer, {
      targetId: layerId,
      pickIds: frame?.pickIds,
      frameExtent: frame?.frameExtent,
      localRadius: radius,
      getPose: () => modelPose.get(layerId) ?? pose,
      onChange: (next, commit) => {
        applyModelPose(layerId, next, commit, 'draft');
      },
      onSelect: (on) => {
        // 手柄自选中会回传 selectModel，多选时不能把已选中的其他模型顶掉
        if (on && !selectedSet.has(layerId)) selectModel(layerId);
      },
    });
    gizmos.set(layerId, gizmo);
    return gizmo;
  };

  const disposeGizmos = (): void => {
    gizmos.forEach((gizmo) => gizmo.destroy());
    gizmos.clear();
  };

  /** 各图纸当前实际生效的来源（与模型同一套真值链） */
  const planSources = new Map<string, CalibrationSource>();

  /** 应用某张图纸参数：场景与面板状态一起更新 */
  const applyPlanParams = (
    id: string,
    next: PlanParams,
    source: CalibrationSource = 'draft'
  ): void => {
    const plan = planById.get(id);
    if (!plan) return;
    plan.params = { ...next };
    planSources.set(id, source);
    plan.overlay?.setParams(plan.params);
    plan.calibrator?.refresh(plan.params);
    hud.setPlanParams(
      id,
      plan.params,
      planBounds(plan.params),
      planScale(plan.params, plan.defaults),
      source
    );
  };

  /** 按 manifest 重建图纸行，并同步开关 / 调整态 / 校准面板 */
  const renderPlanLayers = (): void => {
    hud.setPlanLayers(
      planRuntimes.map((plan) => ({
        id: plan.id,
        name: plan.name,
        available: plan.available,
        visible: plan.visible,
        alpha: plan.alpha,
        note: plan.note,
      }))
    );
    planRuntimes.forEach((plan) => {
      hud.setPlanAlpha(plan.id, plan.alpha);
      hud.setPlanAdjust(plan.id, plan.id === activePlanId);
      hud.setPlanCalibVisible(plan.id, uiMode === 'edit');
      hud.setPlanParams(
        plan.id,
        plan.params,
        planBounds(plan.params),
        planScale(plan.params, plan.defaults),
        planSources.get(plan.id) ?? 'config'
      );
    });
  };

  /**
   * 图纸「调整」态：只有显式点某张图的「调整」或在场景里点中它才为 true。
   * 同一时刻最多一张图处于调整态，保证场景里只有一组手柄。
   */
  const setPlanAdjust = (on: boolean, planId?: string): void => {
    // 演示模式（含未授权设备）不出现任何校准手柄
    if (on && uiMode !== 'edit') return;
    if (!on) {
      activePlanId = null;
      planRuntimes.forEach((plan) => {
        plan.calibrator?.setEnabled(false);
        hud.setPlanAdjust(plan.id, false);
      });
      viewer.scene.requestRender();
      return;
    }
    const target =
      (planId ? planById.get(planId) : undefined) ??
      (activePlanId ? planById.get(activePlanId) : undefined) ??
      primaryPlan();
    if (!target || !target.available || !target.visible) return;
    if (selection) clearSelection();
    // 图纸与模型互斥：清掉模型手柄
    gizmos.forEach((gizmo) => gizmo.deselect());
    activePlanId = target.id;
    planRuntimes.forEach((plan) => {
      const active = plan.id === target.id;
      plan.calibrator?.setEnabled(active);
      hud.setPlanAdjust(plan.id, active);
    });
    viewer.scene.requestRender();
  };

  /** 设备台账运行时：模型就绪后异步创建，失败不影响主场景 */
  let deviceRuntime: DeviceRuntime | null = null;
  /** 场景就绪耗时（ms），仅 ?debug=1 角标使用 */
  let sceneReadyMs = 0;
  /** 诊断开关：?nodevices=1 关闭设备台账，用于对照首屏与帧率 */
  const devicesEnabled = !new URLSearchParams(location.search).has('nodevices');

  /**
   * 切换演示/编辑模式。
   * 重套真值链：云端可达时按服务端（已持久化，退出编辑不会回退）；
   * 云端不可达时按本机缓存并标注「未同步」。
   */
  const applyUiMode = (mode: UiMode, applyCalibration = true): void => {
    uiMode = mode === 'edit' && !editAvailable ? 'demo' : mode;
    saveMode(uiMode);
    hud.setMode(uiMode, editAvailable);
    if (uiMode === 'demo') {
      // 退出编辑：本机预览草稿立即失效，界面回到共享真值；
      // 已排队的补传仍会继续，成功后其他设备自动跟随。
      sessionDrafts.clear();
    }
    if (applyCalibration) {
      modelLayers.forEach((layer) => {
        const resolved = resolveModelPose(layer.id);
        if (!resolved) return;
        writePoseToScene(layer.id, resolved.pose, resolved.source);
      });
      planRuntimes.forEach((plan) => {
        const resolved = resolvePlanParams(plan);
        applyPlanParams(plan.id, resolved.params, resolved.source);
      });
    }
    // 图层行要按模式重绘（编辑态才出现「校准」展开项），与是否套用位姿无关
    renderModelLayers();
    if (uiMode === 'edit') {
      // 进编辑模式不选中任何对象、不显示任何手柄；点模型或点「调整」才出现
      if (selection) clearSelection();
      disposeGizmos();
      setPlanAdjust(false);
    } else {
      disposeGizmos();
      setPlanAdjust(false);
    }
    // 编辑模式不显示设备点，避免与校准手柄抢点击；回到演示模式时重算落点跟随最新位姿
    deviceRuntime?.setMode(uiMode);
    renderPlanLayers();
    assistantRef?.refresh();
  };

  applyUiMode(uiMode);

  /**
   * 服务端明确判定本机编辑令牌失效（401）：
   * 收回编辑入口、退出编辑并回到云端真值，避免本机长期停留在别人看不到的位置。
   * 只有 invalid 才走这里；网络失败 / 实例重启必须保留令牌与编辑能力，稍后自动恢复。
   */
  const revokeEditAuth = (): void => {
    serverCanEdit = false;
    serverAuth = 'invalid';
    editAvailable = false;
    logCampusAccess('save.failed', { canEdit: false, reason: 'auth.invalid' });
    if (uiMode === 'edit') applyUiMode('demo');
    offerRebind();
    hud.toast('无编辑权 · 已回云端位置', 6000);
  };

  const applyTheme = (night: boolean) => {
    nightMode = night;
    imagery.setTone(night);
    viewer.scene.globe.baseColor = Color.fromCssColorString(night ? '#03080e' : '#071320');
    viewer.scene.backgroundColor = Color.fromCssColorString(night ? '#02060c' : '#040a12');
    viewer.scene.requestRender();
    assistantRef?.refresh();
  };

  const layerOf = (id: string): ModelLayer | undefined =>
    modelLayers.find((layer) => layer.id === id);

  const objectName = (layerId: string): string => {
    if (layerId === A1_LAYER_ID) {
      return manifestByCode.get(layerOf(layerId)?.buildingCode ?? 'B01')?.name ?? 'A-1 文科教学楼';
    }
    return layerOf(layerId)?.name ?? layerId;
  };

  /** 详情卡：只写真实可得的数据，缺什么就如实说明 */
  const buildModelInfo = (layerId: string): SelectionInfo | null => {
    const layer = layerOf(layerId);
    const pose = modelPose.get(layerId);
    if (!layer || !pose) return null;
    const anchor = `${pose.lng.toFixed(6)}, ${pose.lat.toFixed(6)}`;
    const scale = pose.scale;

    if (layerId === A1_LAYER_ID) {
      const src = componentData.get(A1_LAYER_ID)?.source;
      const size = layer.size
        ? `${(layer.size.length * scale).toFixed(1)} × ${(layer.size.width * scale).toFixed(1)} × ${(layer.size.height * scale).toFixed(1)} m`
        : '未提取到';
      const objects = src?.objectCount;
      const storeys = src?.storeyCount;
      return {
        name: 'A-1 文科教学楼',
        sub: `IFC 2x3 · ${storeys ?? 7} 层 · ${objects ? objects.toLocaleString() : '15,332'} 构件`,
        tag: 'IFC 模型',
        fields: [
          { label: '模型格式', value: 'IFC 2x3 · 浏览器直读' },
          { label: '实际尺寸 长×宽×高', value: size },
          { label: '锚点经纬度', value: anchor },
          {
            label: '楼层',
            value: `${storeys ?? 7} 个主楼层 · 共 ${src?.allStoreyCount ?? 27} 个标高`,
          },
          {
            label: '构件 / 节点',
            value: src?.triangleCount
              ? `${objects ? objects.toLocaleString() : '15,332'} 个构件 · ${src.triangleCount.toLocaleString()} 个三角面`
              : '15,332 个构件',
          },
          {
            label: '属性 / 空间',
            value: src
              ? `${src.colorCount ?? 25} 种原色 · IfcSpace ${src.excludedSpaceCount ?? 0} 间`
              : 'IFC 原色',
          },
          {
            label: '语义底板',
            value: 'WSH-SEM-v1（编码 / 楼层 / 房间）',
          },
        ],
        note: '构件树按 楼层 → 类型 → 构件 组织，可逐节点显隐。',
      };
    }

    if (layer.type === '3dtiles') {
      const size = layer.size
        ? `${(layer.size.length * scale).toFixed(1)} × ${(layer.size.width * scale).toFixed(1)} × ${(layer.size.height * scale).toFixed(1)} m`
        : '未提取到';
      return {
        name: layer.name,
        sub: '3D Tiles 1.1 · Draco 压缩',
        tag: '地形模型',
        fields: [
          { label: '模型格式', value: 'GLB → 3D Tiles 1.1（Draco）' },
          { label: '场地尺寸 东西×南北×高差', value: size },
          { label: '锚点经纬度', value: anchor },
          { label: '平面基准', value: 'EPSG:4526 · 1:1（X 东 / Y 北）' },
          { label: '高程基准', value: '绝对海拔 186.1–282.9 m' },
          { label: '模型内容', value: '地形、道路、绿化、水系、操场与南门' },
        ],
        note: '地形模型不含建筑单体，编辑模式可校准位姿。',
      };
    }

    if (layer.type === 'glb' || layer.type === 'ifc') {
      const src = componentData.get(layerId)?.source;
      const objects = src?.objectCount;
      const size = layer.size
        ? `${(layer.size.length * scale).toFixed(1)} × ${(layer.size.width * scale).toFixed(1)} × ${(layer.size.height * scale).toFixed(1)} m`
        : '—';
      const ownAssetKey = layer.mesh || layer.url || '';
      const sameAsset = DORM_LAYER_IDS.filter((id) => {
        const other = layerOf(id);
        return Boolean(other) && (other!.mesh || other!.url || '') === ownAssetKey;
      }).length;
      // 带楼层/属性集语义的 IFC 模型（如 A-11 风雨操场）：按真实构件清单展示
      if (src?.storeys?.length) {
        return {
          name: layer.name,
          sub: `IFC 2x3 · ${src.storeys.length} 层 · ${objects ? objects.toLocaleString() : '—'} 构件`,
          tag: 'IFC 模型',
          fields: [
            {
              label: '模型格式',
              value: layer.type === 'ifc' ? 'IFC 2x3 · 浏览器直读' : 'IFC 2x3 → GLB',
            },
            { label: '实际尺寸 长×宽×高', value: size },
            { label: '锚点经纬度', value: anchor },
            {
              label: '楼层',
              value: `${src.storeys.join('、')}（共 ${src.storeys.length} 层）`,
            },
            {
              label: '构件 / 节点',
              value: src.triangleCount
                ? `${objects ? objects.toLocaleString() : '—'} 个构件 · ${src.triangleCount.toLocaleString()} 个三角面`
                : `${objects ?? '—'} 个构件`,
            },
            {
              label: '属性 / 空间',
              value: `${src.colorCount ?? '—'} 种原色 · IfcSpace ${src.excludedSpaceCount ?? 0} 间`,
            },
          ],
          note: '构件树按 楼层 → 类型 → 构件 组织，可逐节点显隐。',
        };
      }
      return {
        name: layer.name,
        sub: `IFC · ${objects ?? 5211} 构件`,
        tag: 'IFC 模型',
        fields: [
          { label: '模型格式', value: 'IFC · 浏览器直读' },
          { label: '实际尺寸 长×宽×高', value: size },
          { label: '锚点经纬度', value: anchor },
          { label: '楼层', value: '1F–6F、屋顶层（7 层）' },
          { label: '构件', value: `${objects ?? 5211} 个构件` },
        ],
        note:
          sameAsset > 1
            ? `与其余 ${sameAsset - 1} 栋共用同一模型，位姿与显隐独立。`
            : '构件树按 楼层 → 类型 → 构件 组织，可逐节点显隐。',
      };
    }
    return null;
  };

  /** 普通规划体块（未接模型）的详情 */
  const buildBuildingInfo = (code: string): SelectionInfo | null => {
    const plan = BUILDINGS.find((b) => b.code === code);
    if (!plan) return null;
    const item = manifestByCode.get(code);
    return {
      name: plan.name,
      sub: `${code} · ${plan.type} · ${plan.floors} 层`,
      tag: plan.type,
      fields: [
        { label: '楼层', value: `${plan.floors} 层` },
        { label: '建筑面积', value: `${plan.area.toLocaleString()} ㎡` },
        { label: '建筑高度', value: `${plan.height} m` },
        { label: '模型版本', value: item?.modelVersion ?? '—' },
      ],
      note: '规划体块，未接入模型。',
    };
  };

  const objectChips = (): ObjectChip[] =>
    modelLayers
      .filter((layer) => (layer.type === 'bim' || layer.type === 'glb' || layer.type === 'ifc') && layerAvailable(layer))
      .map((layer) => ({
        id: layer.id,
        name: objectName(layer.id),
        active: selection?.kind === 'model' && selection.layerId === layer.id,
      }));

  const refreshSelection = (): void => {
    // 构件树切换对象或清空选择时，同步清掉上一个模型的构件高亮 / 弱化状态
    const clearTreeLayer = (): void => {
      if (!treeLayerId) return;
      if (componentTree.state().hidden > 0) restoreLayerNodes(treeLayerId);
      const oldHandle = modelHandles.get(treeLayerId) as GlbLayerHandle | undefined;
      oldHandle?.clearComponentHighlight?.();
      oldHandle?.clearComponentFocus?.();
      const oldLayerId = treeLayerId;
      lastTreeFocus = null;
      // 取消构件聚焦后恢复楼栋名称标签
      refreshModelNameLabel(oldLayerId);
    };
    if (selection?.kind === 'model') {
      if (treeLayerId && treeLayerId !== selection.layerId) clearTreeLayer();
      treeLayerId = selection.layerId;
      // 详情卡：多选时列出全部选中对象，不只显示最后一个
      hud.setSelection(selectedOrder.length > 1 ? multiInfo() : buildModelInfo(selection.layerId) ?? emptyInfo());
      // 构件树跟随最后点选的一栋
      componentTree.setData(componentData.get(selection.layerId) ?? null);
    } else if (selection?.kind === 'building') {
      clearTreeLayer();
      treeLayerId = null;
      const info = buildBuildingInfo(selection.code);
      if (info) hud.setSelection(info);
      componentTree.setData(null);
    } else {
      clearTreeLayer();
      treeLayerId = null;
      hud.setSelection(emptyInfo());
      componentTree.setData(null);
    }
    hud.setObjects(objectChips());
    hud.setModelSelection(
      [...selectedOrder],
      selection?.kind === 'model' ? selection.layerId : null
    );
  };

  /** 多选详情：逐栋列出名称与真实规模 */
  function multiInfo(): SelectionInfo {
    const fields = selectedOrder.map((layerId, index) => {
      const layer = layerOf(layerId);
      const pose = modelPose.get(layerId);
      const size = layer?.size;
      const scale = pose?.scale ?? 1;
      const dims = size
        ? `${(size.length * scale).toFixed(1)} × ${(size.width * scale).toFixed(1)} × ${(size.height * scale).toFixed(1)} m`
        : '尺寸未提取到';
      const objects = componentData.get(layerId)?.source?.objectCount;
      return {
        label: `对象 ${index + 1}`,
        value: `${objectName(layerId)} · ${dims}${objects ? ` · ${objects.toLocaleString()} 个构件` : ''}`,
      };
    });
    return {
      name: `已选中 ${selectedOrder.length} 栋模型`,
      sub: selectedOrder.map((id) => objectName(id)).join('、'),
      tag: '多选',
      fields,
      note: 'Ctrl 可多选。',
    };
  }

  function emptyInfo(): SelectionInfo {
    return {
      name: '未选中对象',
      sub: '点击场景或列表选择',
      tag: '无选中',
      fields: [],
    };
  }

  /**
   * 位姿落到场景的最小集合：矩阵、手柄、HUD 标注、楼栋锚点一处写全。
   * 编辑提交与「按真值链重套」都走这里，避免两处顺序/字段漂移。
   */
  function writePoseToScene(id: string, pose: ModelPose, source: CalibrationSource): void {
    modelPose.set(id, pose);
    poseSources.set(id, source);
    modelHandles.get(id)?.applyPose?.(pose);
    massingGhosts?.applyPose(id, pose);
    gizmos.get(id)?.setPose(pose);
    hud.setModelPose(id, pose, source);
    syncBuildingAnchor(id, pose);
  }

  /** 场景 / 面板 / 手柄共用同一位姿入口，保证三处永远一致 */
  const applyModelPose = (
    id: string,
    pose: ModelPose,
    persist: boolean,
    source: CalibrationSource = persist ? 'draft' : 'config'
  ): void => {
    writePoseToScene(id, pose, source);
    // 拖动中的位置也记为本会话草稿：轮询重套真值时不能把正在拖的模型拉回服务端旧值
    if (source === 'draft') sessionDrafts.set(id, pose);
    const base = modelPoseDefaults.get(id);
    if (persist && base) {
      // 先写本机 pending：服务端回读确认前，任何刷新都不能假装已同步
      sessionDrafts.set(id, pose);
      storePose(id, pose, base, true);
      // 串行保存同一模型：连续调整时后一次一定排在前一次之后到达服务端
      const prev = poseSaveChains.get(id) ?? Promise.resolve();
      const task = prev
        .catch(() => {})
        .then(() => saveModelPose(id, pose))
        .then((ok) => {
          // 期间又产生了更新的编辑：这次结果不更新界面，等最新一次保存回读
          if (sessionDrafts.get(id) !== pose) return;
          if (ok) {
            sessionDrafts.delete(id);
            pendingModelSaves.delete(id);
            serverModelPoses.set(id, pose);
            storePose(id, pose, base, false);
            poseSources.set(id, 'server');
            hud.setModelPose(id, pose, 'server');
          } else if (getAuthState() === 'invalid') {
            // 服务端明确判定令牌无效：收回编辑态并回到云端真值，不再显示别人看不到的位置
            revokeEditAuth();
            return;
          } else {
            // 失败不回弹：保留本次草稿并排队补传，否则用户一松手位置就跳回去
            pendingModelSaves.set(id, pose);
          }
          notifySync(ok);
        })
        .catch(() => {
          if (sessionDrafts.get(id) !== pose) return;
          if (getAuthState() === 'invalid') {
            revokeEditAuth();
            return;
          }
          pendingModelSaves.set(id, pose);
          notifySync(false);
        });
      poseSaveChains.set(id, task);
    }
    if (selection?.kind === 'model' && selection.layerId === id) refreshSelection();
  };

  /**
   * 恢复某个模型到 manifest 初始位姿：清本机草稿 + 服务端记录，按配置显示。
   * 校准面板「恢复默认」与定位工具「恢复 manifest 坐标」共用这一条路径。
   */
  const resetModelToManifest = (id: string): void => {
    sessionDrafts.delete(id);
    pendingModelSaves.delete(id);
    clearStoredPose(id);
    serverModelPoses.delete(id);
    const defaults = modelPoseDefaults.get(id);
    if (!defaults) return;
    applyModelPose(id, { ...defaults }, false);
    // 排在已发出的保存之后执行，避免「保存旧值」晚于「删除」落库
    const prev = poseSaveChains.get(id) ?? Promise.resolve();
    poseSaveChains.set(
      id,
      prev.catch(() => {}).then(() => {
        void resetModelPose(id);
      })
    );
  };

  /** 取模型真实网格的 8 个世界角点；合批模型没有时退回 Cesium 包围球 */
  const layerCorners = (layerId: string): Cartesian3[] | null => {
    const glb = modelHandles.get(layerId) as GlbLayerHandle | undefined;
    const real = glb?.getWorldCorners?.();
    if (real?.length) return real;
    const tiles = modelHandles.get(layerId) as unknown as
      | { tileset?: { boundingSphere?: BoundingSphere } }
      | undefined;
    const sphere = glb?.model?.boundingSphere ?? tiles?.tileset?.boundingSphere;
    if (!sphere || !Number.isFinite(sphere.radius)) return null;
    // 3D Tiles 只有包围球：用半对角线等于半径的等效立方体，避免定位取景被放大 √3 倍
    const r = glb?.model ? sphere.radius : sphere.radius / Math.sqrt(3);
    const corners: Cartesian3[] = [];
    for (const dx of [-r, r]) {
      for (const dy of [-r, r]) {
        for (const dz of [-r, r]) {
          corners.push(
            new Cartesian3(sphere.center.x + dx, sphere.center.y + dy, sphere.center.z + dz)
          );
        }
      }
    }
    return corners;
  };

  /**
   * 定位到一组模型的联合包围盒。
   * 中心取真实网格 AABB 的中心（不是球心，也不是 manifest 占位框），
   * 多选时取所选集合的整体包围盒。
   */
  const flyToLayers = (layerIds: string[]): void => {
    const points: Cartesian3[] = [];
    layerIds.forEach((id) => layerCorners(id)?.forEach((p) => points.push(p)));
    const box = boxFromCorners(points);
    if (!box) return;
    cameraControls.cancel();
    flyToBox(viewer, box.center, box.radius);
  };

  // 跟随选中对象：目标中心取当前活动选中模型的真实世界包围盒中心
  director.setFollowTargetProvider(() => {
    if (!selectedOrder.length) return null;
    const activeId = selectedOrder[selectedOrder.length - 1];
    const box = boxFromCorners(layerCorners(activeId) ?? []);
    return box?.center ?? null;
  });

  function setFollowOn(on: boolean, silent = false): void {
    if (on && !selectedOrder.length) {
      followOn = false;
      director.setFollowEnabled(false);
      hud.setFollow(false);
      if (!silent) hud.toast('请先选中对象');
      return;
    }
    if (followOn === on) return;
    followOn = on;
    director.setFollowEnabled(on);
    hud.setFollow(on);
    if (!silent) hud.toast(on ? '跟随选中对象' : '已取消跟随');
  }

  /** 点选 / 对象胶囊统一入口：标准多选语义（单击替换、Ctrl 追加/取消、空白清空） */
  const codeOfLayer = (layerId: string): string => {
    const layer = layerOf(layerId);
    if (layerId === A1_LAYER_ID) return layer?.buildingCode ?? 'B01';
    // 宿舍楼多实例：每栋用图层 id 作为唯一编码，避免共用 'IFC' 后无法区分
    return layer?.buildingCode ?? layerId;
  };

  const selectModel = (
    layerId: string,
    options: { fly?: boolean; additive?: boolean; openPanel?: boolean } = {}
  ): void => {
    const layer = layerOf(layerId);
    if (!layer) return;
    // 切换到建筑/构件选中时，退出设备聚焦并恢复整栋透明度
    deviceRuntime?.select(null);
    // 点模型即切换选中对象：图纸手柄要让位
    if (activePlanId) setPlanAdjust(false);

    if (options.additive) {
      const at = selectedOrder.indexOf(layerId);
      if (at >= 0) {
        selectedOrder.splice(at, 1);
        selectedSet.delete(layerId);
      } else {
        selectedOrder.push(layerId);
        selectedSet.add(layerId);
      }
    } else {
      selectedOrder.length = 0;
      selectedSet.clear();
      selectedOrder.push(layerId);
      selectedSet.add(layerId);
    }

    const activeId = selectedOrder[selectedOrder.length - 1] ?? null;
    selection = activeId ? { kind: 'model', layerId: activeId } : null;
    if (activeId) {
      selectedCode = codeOfLayer(activeId);
    } else {
      selectedCode = '';
    }
    modelHandles.forEach((handle, id) => {
      handle.setHighlight?.(selectedSet.has(id));
      // 取消选中的模型清掉构件级高亮，避免高亮残留
      if (!selectedSet.has(id)) {
        (handle as GlbLayerHandle).clearComponentHighlight?.();
        (handle as GlbLayerHandle).clearComponentFocus?.();
      }
    });
    // 多选时不单独点亮某一栋的规划轮廓，避免让人以为只选中一栋
    campus.setActive(selectedSet.size === 1 && activeId ? codeOfLayer(activeId) : null);
    refreshSelection();
    if (uiMode === 'edit') {
      gizmos.forEach((gizmo, id) => {
        if (id === activeId) gizmo.select();
        else gizmo.deselect();
      });
      if (activeId) ensureGizmo(activeId)?.select();
    }
    // 显式定位飞行会改变镜头，先取消跟随避免两套相机位移叠加
    if (options.fly && followOn) setFollowOn(false, true);
    // 多选时定位到所选集合的整体包围盒；单选即该栋本体中心
    if (options.fly && selectedOrder.length) flyToLayers([...selectedOrder]);
    // 手机与触屏平板点选楼栋后都直接打开「详情」面板，便于继续展开构件树
    const touchTablet = window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    if (options.openPanel !== false && (isCompactViewport() || touchTablet)) panels?.open('right');
  };

  /** 清空全部选择：点空白 / 取消最后一栋时调用 */
  const clearSelection = (): void => {
    deviceRuntime?.select(null);
    if (selectedOrder.length === 0 && !selection) return;
    if (followOn) setFollowOn(false, true);
    selectedOrder.length = 0;
    selectedSet.clear();
    selection = null;
    selectedCode = '';
    modelHandles.forEach((handle) => {
      handle.setHighlight?.(false);
      (handle as GlbLayerHandle).clearComponentHighlight?.();
      (handle as GlbLayerHandle).clearComponentFocus?.();
    });
    gizmos.forEach((gizmo) => gizmo.deselect());
    campus.setActive(null);
    refreshSelection();
  };

  const selectBuilding = (code: string): void => {
    const plan = BUILDINGS.find((b) => b.code === code);
    if (!plan) return;
    deviceRuntime?.select(null);
    selectedOrder.length = 0;
    selectedSet.clear();
    selection = { kind: 'building', code };
    selectedCode = code;
    modelHandles.forEach((handle) => {
      handle.setHighlight?.(false);
      (handle as GlbLayerHandle).clearComponentHighlight?.();
      (handle as GlbLayerHandle).clearComponentFocus?.();
    });
    gizmos.forEach((gizmo) => gizmo.deselect());
    campus.setActive(code);
    refreshSelection();
  };

  /** 兼容旧入口：传楼栋编码或图层 id 都能选中 */
  const select = (code: string, options: { openPanel?: boolean } = {}): void => {
    const modelLayer = modelLayers.find(
      (layer) => layer.id === code || (layer.type === 'bim' && layer.buildingCode === code)
    );
    if (modelLayer) {
      selectModel(modelLayer.id, options);
      return;
    }
    // 楼栋编码（如 B01）优先落到带该 buildingCode 的模型图层
    const byBuilding = modelLayers.find(
      (layer) => (layer.type === 'glb' || layer.type === 'ifc') && layer.buildingCode === code && layerAvailable(layer)
    );
    if (byBuilding) {
      selectModel(byBuilding.id, options);
      return;
    }
    selectBuilding(code);
  };

  /**
   * 把 A-1 的锚点应用到场景：模型位姿重算 + 名称标签跟随。
   * persist=true 时写入 localStorage，作为本机的可编辑配置。
   */
  const applyOrigin = (origin: CampusOrigin, persist: boolean) => {
    if (!b01) return;
    b01.origin = origin;
    const pose = modelPose.get(A1_LAYER_ID);
    // 位姿入口会顺带同步楼栋锚点与名称标签，这里不再单独处理
    if (pose) applyModelPose(A1_LAYER_ID, { ...pose, lng: origin.lng, lat: origin.lat }, persist, 'draft');
    if (persist && manifestOrigin) saveOriginOverride(b01.code, origin, manifestOrigin);
  };

  // 通用点选定位工具（后续所有建筑对齐都可复用）
  const locate = b01
    ? initLocateTool({
        viewer,
        code: b01.code,
        initial: b01.origin,
        onApply: (origin) => applyOrigin(origin, true),
        onReset: () => {
          if (!manifestOrigin || !modelPoseDefaults.get(A1_LAYER_ID)) return;
          // 与校准面板「恢复默认」同源：清本机缓存 + 服务端，回到 manifest
          resetModelToManifest(A1_LAYER_ID);
          clearOriginOverride('B01');
          locate?.setOrigin(manifestOrigin);
          hud.toast('已重置');
        },
        onHint: (text) => hud.toast(text, 3200),
      })
    : null;


  // 校园智能助手：意图解析、构件索引检索、场景动作均为本地确定性逻辑；
  // 仅在配置了 VITE_AI_PROXY_URL 时把结论交给后端代理润色。
  const assistant = initAssistant({
    componentIndexUrl:
      modelLayers.find((layer) => layer.id === A1_LAYER_ID)?.components ?? '/models/A1/a1-components.json',
    knowledge: {
      campusName: manifest.campus.name,
      buildings: manifest.buildings,
      areaWan: metrics.summary.areaWan,
      editAvailable,
    },
    hooks: {
      flyView: (view) => {
        currentView = view;
        if (followOn) setFollowOn(false, true);
        cameraControls.cancel();
        director.flyTo(view);
        hud.setActiveView(view);
      },
      flyBuilding: (code) => {
        // 有三维模型的楼栋按真实包围盒定位；没有模型的楼位只有底图，不做假包围盒
        const layer = modelLayers.find(
          (item) => (item.id === code || item.buildingCode === code) && layerAvailable(item)
        );
        if (layer) {
          currentView = 'teach';
          selectModel(layer.id, { fly: true, openPanel: false });
          return;
        }
        if (BUILDINGS.some((b) => b.code === code)) {
          currentView = 'teach';
          director.flyTo('teach');
        }
      },
      flyTo: (x, y, height) => {
        // 助手定位到 POI：显式落点保证该点落在画面中心；保持当前航向/俯角
        if (followOn) setFollowOn(false, true);
        cameraControls.cancel();
        flyToBox(viewer, frame.point(x, y, 0), 18, {
          minRange: Math.max(height * 4, 90),
          duration: 1.4,
        });
      },
      select: (code) => select(code),
      setLayer: (key, visible) => {
        if (key === 'plan') {
          const plan = primaryPlan();
          if (plan) {
            plan.visible = visible;
            plan.overlay?.setVisible(visible);
            if (!visible && activePlanId === plan.id) setPlanAdjust(false);
          }
          viewer.scene.requestRender();
          assistantRef?.refresh();
          return;
        }
        if (key === 'bim') {
          modelHandles.get(A1_LAYER_ID)?.setVisible(visible);
          syncModelToggle(A1_LAYER_ID, visible);
          assistantRef?.refresh();
          return;
        }
        if (key === 'dorm') {
          // 宿舍楼多实例：助手/指令里的「宿舍楼」是整组开关
          for (const id of DORM_LAYER_IDS) {
            const layer = layerOf(id);
            if (layer) layer.enabled = visible;
            modelHandles.get(id)?.setVisible(visible);
            massingGhosts?.setVisible(id, visible);
          }
          renderModelLayers();
          viewer.scene.requestRender();
          assistantRef?.refresh();
          return;
        }
        if (key === 'a11') {
          modelHandles.get(A11_LAYER_ID)?.setVisible(visible);
          syncModelToggle(A11_LAYER_ID, visible);
          viewer.scene.requestRender();
          assistantRef?.refresh();
          return;
        }
        if (key === 'terrain') {
          modelHandles.get(TERRAIN_LAYER_ID)?.setVisible(visible);
          syncModelToggle(TERRAIN_LAYER_ID, visible);
          viewer.scene.requestRender();
          assistantRef?.refresh();
          return;
        }
        if (key === 'external') {
          setExternalRoutesVisible(visible);
          return;
        }
        // 兜底：所有已接入 SceneLayerKey 都在上面 return 了，这里留给未来新增图层
        viewer.scene.requestRender();
        assistantRef?.refresh();
      },
      setPlanAlpha: (alpha) => {
        const plan = primaryPlan();
        if (plan) {
          plan.alpha = alpha;
          plan.overlay?.setAlpha(alpha);
          hud.setPlanAlpha(plan.id, alpha);
        }
        viewer.scene.requestRender();
      },
      setQuality: (tier) => {
        quality = tier;
        applyQuality();
        hud.setQuality(tier);
        assistantRef?.refresh();
      },
      setTheme: (night) => hud.setTheme(night),
      getSceneContext: () => ({
        view: currentView,
        night: nightMode,
        selection: selectedCode,
        cameraHeight: viewer.camera.positionCartographic.height,
        bimLoaded: modelHandles.has(A1_LAYER_ID),
        planVisible: planRuntimes.some((plan) => plan.visible),
      }),
      closePanels: () => {
        panels?.closeAll();
        navigationRuntime?.close();
      },
      toast: (text) => hud.toast(text),
      getUiState: () => {
        const a1 = layerOf(A1_LAYER_ID);
        const dormLayers = DORM_LAYER_IDS.map((id) => layerOf(id)).filter(
          (layer): layer is ModelLayer => Boolean(layer)
        );
        const terrainLayer = layerOf(TERRAIN_LAYER_ID);
        const a11 = layerOf(A11_LAYER_ID);
        return {
          mode: uiMode,
          editAvailable,
          night: nightMode,
          quality,
          planAlpha: primaryPlan()?.alpha ?? 0,
          componentsReady: componentData.has(A1_LAYER_ID),
          layers: [
            {
              key: 'plan',
              label: primaryPlan()?.name ?? '一期总平面',
              visible: primaryPlan()?.visible ?? false,
              available: primaryPlan()?.available ?? false,
            },
            {
              key: 'bim',
              label: 'A-1 模型',
              visible: a1?.enabled ?? true,
              available: Boolean(a1 && layerAvailable(a1)),
            },
            {
              key: 'a11',
              label: 'A-11 风雨操场',
              visible: a11?.enabled ?? true,
              available: Boolean(a11 && layerAvailable(a11)),
            },
            {
              key: 'dorm',
              label: `宿舍楼（${DORM_LAYER_IDS.length} 栋）`,
              visible: dormLayers.some((layer) => layer.enabled && layerAvailable(layer)),
              available: dormLayers.some((layer) => layerAvailable(layer)),
            },
            {
              key: 'terrain',
              label: '校园地形',
              visible: terrainLayer?.enabled ?? true,
              available: Boolean(terrainLayer && layerAvailable(terrainLayer)),
            },
            {
              key: 'external',
              label: '对外通道',
              visible: externalRoutesVisible,
              available: Boolean(externalRoutes),
            },
          ],
        };
      },
      getComponentManifest: () => componentData.get(A1_LAYER_ID) ?? null,
      getComponentCenter: (nodeName) =>
        (modelHandles.get(A1_LAYER_ID) as GlbLayerHandle | undefined)?.getComponentCenter?.(
          nodeName
        ) ?? null,
      locateComponents: (names, locateOptions) => {
        const handle = modelHandles.get(A1_LAYER_ID) as GlbLayerHandle | undefined;
        if (!handle?.locateComponents) return { ok: false, count: 0 };
        const layer = layerOf(A1_LAYER_ID);
        if (layer && !layer.enabled) {
          layer.enabled = true;
          handle.setVisible(true);
          syncModelToggle(A1_LAYER_ID, true);
        }
        selectModel(A1_LAYER_ID, { openPanel: false });
        if (locateOptions?.highlight !== false) handle.highlightComponents?.(names);
        const ok = handle.locateComponents(names);
        viewer.scene.requestRender();
        return { ok, count: names.length };
      },
      locateSemantic: (target) => {
        if (target.kind === 'component') {
          const layer = layerOf(target.layerId);
          const handle = modelHandles.get(target.layerId) as GlbLayerHandle | undefined;
          if (!handle || !layer) {
            return { ok: false, count: 0, note: `图层 ${target.layerId} 尚未加载完成或不存在` };
          }
          if (!layer.enabled) {
            layer.enabled = true;
            handle.setVisible(true);
            syncModelToggle(target.layerId, true);
          }
          selectModel(target.layerId, { openPanel: false });
          if (!target.nodeNames.length) {
            viewer.scene.requestRender();
            return { ok: true, count: 0, note: '目标构件列表为空' };
          }
          if (!handle.locateComponents) {
            return { ok: false, count: 0, note: `模型 ${target.layerId} 不支持构件定位` };
          }
          handle.highlightComponents?.(target.nodeNames);
          const ok = handle.locateComponents(target.nodeNames);
          viewer.scene.requestRender();
          return {
            ok,
            count: ok ? target.nodeNames.length : 0,
            note: ok ? undefined : '构件节点未在当前 IFC 模型中找到（可能模型仍在加载）',
          };
        }
        if (target.kind === 'device') {
          if (!deviceRuntime) {
            return { ok: false, count: 0, note: '设备台账尚未加载完成' };
          }
          const selectedDevice = deviceRuntime.select(target.id);
          if (!selectedDevice) {
            return { ok: false, count: 0, note: `设备 ${target.id} 未在设备台账中找到` };
          }
          deviceRuntime.locate(target.id);
          viewer.scene.requestRender();
          return { ok: true, count: 1 };
        }
        if (target.kind === 'building') {
          if (target.layerId) {
            const layer = layerOf(target.layerId);
            const handle = modelHandles.get(target.layerId);
            if (layer && handle) {
              if (!layer.enabled) {
                layer.enabled = true;
                handle.setVisible(true);
                syncModelToggle(target.layerId, true);
              }
              currentView = 'teach';
              selectModel(target.layerId, { fly: true, openPanel: false });
              return { ok: true, count: 1 };
            }
          }
          if (target.local) {
            if (followOn) setFollowOn(false, true);
            cameraControls.cancel();
            flyToBox(viewer, frame.point(target.local.x, target.local.y, 0), 18, {
              minRange: 120,
              duration: 1.4,
            });
            return { ok: true, count: 1 };
          }
          return { ok: false, count: 0, note: '该楼栋暂无可用三维模型或落点坐标' };
        }
        if (target.kind === 'poi') {
          if (followOn) setFollowOn(false, true);
          cameraControls.cancel();
          flyToBox(viewer, frame.point(target.x, target.y, 0), 18, {
            minRange: 120,
            duration: 1.4,
          });
          return { ok: true, count: 1 };
        }
        return { ok: false, count: 0, note: '未知的语义定位目标类型' };
      },
    },
  });
  assistantRef = assistant;

  // 手机端助手入口并入底栏；打开数据/详情抽屉时收起助手，避免两层浮层叠在一起
  app?.addEventListener('campus:panel-open', () => assistantRef?.close());
  document.getElementById('dockAssistant')?.addEventListener('click', () => assistant.toggle());

  const resolveCode = (picked: unknown): string | null => {
    if (!defined(picked)) return null;
    const anyPicked = picked as { id?: unknown; primitive?: unknown };
    const target = anyPicked.id;

    if (typeof target === 'string') {
      if (target.startsWith('ghost-')) return null;
      if (target.startsWith('label-')) return target.slice(6);
      return target;
    }

    if (target && typeof target === 'object' && 'id' in target) {
      const id = (target as { id?: unknown }).id;
      if (typeof id === 'string') {
        if (id.startsWith('ghost-')) return null;
        if (id.startsWith('label-')) return id.slice(6);
        if (/^B\d{2}$/.test(id)) return id;
      }
    }

    // 3D Tiles 点选返回 Cesium3DTileFeature，通过 tileset.id 反查图层
    const tilesetId = (picked as { tileset?: { id?: unknown } }).tileset?.id;
    if (typeof tilesetId === 'string') return tilesetId;

    if (anyPicked.primitive instanceof Model) {
      const id = (anyPicked.primitive as Model & { id?: string }).id;
      if (id) return id;
    }
    return null;
  };

  // 建筑标签与 POI 点会盖在模型前面，单次 pick 只会拿到标签；
  // 点击时穿透一次，优先命中可解析的整栋模型
  const pickCodeAt = (position: Cartesian2): string | null => {
    const first = resolveCode(viewer.scene.pick(position));
    if (first) return first;
    const all = viewer.scene.drillPick(position, 8);
    for (const item of all) {
      const code = resolveCode(item);
      if (code) return code;
    }
    return null;
  };

  const handler = new ScreenSpaceEventHandler(viewer.scene.canvas);
  const onSceneLeftClick = (movement: { position: Cartesian2 }): void => {
    // 定位工具处于「待点选」状态时，点击只用于取坐标，不触发建筑选中
    if (locate?.isArmed()) return;
    // 设备点优先：命中就打开详情，相机一律不动（显式「定位」才飞）
    if (deviceRuntime) {
      const device = deviceRuntime.pick(movement.position);
      if (device) {
        deviceRuntime.select(device.id);
        if (isCompactViewport()) panels?.open('left');
        return;
      }
    }
    const code = pickCodeAt(movement.position);
    if (!code) {
      // 编辑模式：点中哪张图就选中哪张（与图层面板「调整」等价）；
      // 逆序命中，后插入的图纸在上层。点空白则清空全部选择与手柄。
      if (uiMode === 'edit') {
        let hitPlanId: string | null = null;
        for (let i = planRuntimes.length - 1; i >= 0; i -= 1) {
          const plan = planRuntimes[i];
          if (!plan.visible || !plan.available || !plan.calibrator) continue;
          if (plan.calibrator.hitTestPoint(movement.position.x, movement.position.y) !== null) {
            hitPlanId = plan.id;
            break;
          }
        }
        if (hitPlanId) {
          if (activePlanId !== hitPlanId) setPlanAdjust(true, hitPlanId);
        } else {
          setPlanAdjust(false);
          clearSelection();
        }
      } else {
        // 浏览态点空白：只清空选择，相机保持不动
        clearSelection();
      }
      return;
    }
    const modelLayer = modelLayers.find(
      (layer) =>
        layer.id === code ||
        ((layer.type === 'bim' || layer.type === 'glb' || layer.type === 'ifc' || layer.type === '3dtiles') &&
          layer.buildingCode === code)
    );
    if (modelLayer) {
      // 点选只做选中：高亮、详情卡、构件树跟随；相机一律不动（定位只走显式入口）
      // Ctrl/⌘ 追加选择在浏览态同样可用，不触发任何镜头动作
      const additive = ctrlDown;
      selectModel(modelLayer.id, { additive });
    } else {
      if (activePlanId) setPlanAdjust(false);
      select(code);
    }
    // 手机上点选建筑后直接推出「详情」抽屉，避免看不出选中了什么
    if (isCompactViewport()) panels?.open('right');
  };
  handler.setInputAction(onSceneLeftClick, ScreenSpaceEventType.LEFT_CLICK);
  // Cesium 对按住 Ctrl 的点击只派发带 CTRL 修饰键的动作，不注册就收不到 Ctrl 多选
  handler.setInputAction(
    onSceneLeftClick,
    ScreenSpaceEventType.LEFT_CLICK,
    KeyboardEventModifier.CTRL
  );

  // 双击（触屏为双击轻点）：重新按真实包围盒聚焦当前楼栋，编辑态不打断拖拽
  handler.setInputAction((movement: { position: Cartesian2 }) => {
    if (locate?.isArmed() || uiMode !== 'demo') return;
    const code = pickCodeAt(movement.position);
    if (!code) return;
    const modelLayer = modelLayers.find(
      (layer) => layer.id === code || (layer.type !== 'bim' && layer.buildingCode === code)
    );
    if (!modelLayer) return;
    selectModel(modelLayer.id, { fly: true, openPanel: false });
  }, ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

  // 触屏没有 hover，跳过逐帧 pick，省掉移动端的持续拾取开销
  if (!isTouchDevice()) {
    let hoverRaf = 0;
    let hoverPos: Cartesian2 | null = null;
    handler.setInputAction((movement: { endPosition: Cartesian2 }) => {
      // 相机旋转/平移/缩放/惯性期间不做逐帧场景拾取：复杂模型+地形的 pick 会阻塞主线程，
      // 是连续拖拽掉帧的主要来源；同时避免 hover 把拖拽光标覆盖成 default/pointer。
      if (cameraControls.isInteracting()) {
        hoverPos = null;
        return;
      }
      hoverPos = movement.endPosition;
      if (hoverRaf) return;
      hoverRaf = requestAnimationFrame(() => {
        hoverRaf = 0;
        if (!hoverPos || cameraControls.isInteracting()) return;
        const code = resolveCode(viewer.scene.pick(hoverPos));
        if (cameraControls.isInteracting()) return;
        campus.setHover(code);
        viewer.scene.canvas.style.cursor = code ? 'pointer' : 'default';
      });
    }, ScreenSpaceEventType.MOUSE_MOVE);
  }

  // 生产构建下加 ?debug=1 可拿到内部句柄，供自动化验证使用。
  // 提前暴露：GLB 分块可能加载较慢，截图/脚本不应等它完成。
  if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) {
    (window as unknown as Record<string, unknown>).__campus = {
      viewer,
      camera: director,
      cameraControls,
      cameraPerf,
      get cameraDebug() {
        const pos = viewer.camera.positionCartographic;
        return {
          prefs: { ...viewPrefs },
          adaptiveScale,
          perf: cameraPerf.state(),
          following: director.isFollowing(),
          followPivot: Boolean(director.followPivot()),
          camera: {
            lng: CesiumMath.toDegrees(pos.longitude),
            lat: CesiumMath.toDegrees(pos.latitude),
            height: pos.height,
            heading: viewer.camera.heading,
            pitch: viewer.camera.pitch,
          },
          limits: director.heightLimits(),
        };
      },
      campus,
      imagery,
      panels,
      select,
      selectTarget: selectModel,
      assistant,
      semantic: {
        ask: (text: string) => semanticDebugAsk(text),
        info: () => semanticBaseplateInfo(),
        get last() {
          return getLastSemanticResult();
        },
      },
      get navigation() {
        if (!navigationRuntime) return null;
        return {
          open: () => openNavigation(),
          close: () => navigationRuntime?.close(),
          route: (fromId?: string, toId?: string) => navigationRuntime?.startRoute(fromId, toId) ?? null,
          clear: () => navigationRuntime?.clear(),
          state: () => navigationRuntime?.getState() ?? null,
        };
      },
      get tour() {
        return tourRuntime;
      },
      get bim() {
        return null;
      },
      get a1Glb() {
        return modelHandles.get(A1_LAYER_ID) as GlbLayerHandle | undefined;
      },
      get ifcGlb() {
        return ifcGlb;
      },
      modelLayers,
      get modelHandles() {
        return modelHandles;
      },
      get devices() {
        return deviceRuntime?.debugInfo() ?? null;
      },
      get deviceRuntime() {
        return deviceRuntime;
      },
      get modelPose() {
        return modelPose;
      },
      componentTree,
      judgeMode,
      get componentData() {
        return componentData;
      },
      get selection() {
        return {
          layers: [...selectedOrder],
          active: selection?.kind === 'model' ? selection.layerId : null,
          kind: selection?.kind ?? null,
          code: selectedCode,
        };
      },
      get gizmo() {
        return selection?.kind === 'model' ? gizmos.get(selection.layerId) ?? null : null;
      },
      get gizmos() {
        return gizmos;
      },
      get mode() {
        return uiMode;
      },
      setMode: (mode: UiMode) => applyUiMode(mode),
      /** 自动化验证用：走真实编辑提交路径（先本机 pending，再写云端并服务端回读校验） */
      commitPose: (id: string, patch: Partial<ModelPose>) => {
        const current = modelPose.get(id) ?? modelPoseDefaults.get(id);
        if (!current) return null;
        const next = { ...current, ...patch };
        applyModelPose(id, next, true, 'draft');
        return next;
      },
      /** 自动化验证用：手柄拖动中（未松手、未落盘）的位姿 */
      previewPose: (id: string, patch: Partial<ModelPose>) => {
        const current = modelPose.get(id) ?? modelPoseDefaults.get(id);
        if (!current) return null;
        const next = { ...current, ...patch };
        applyModelPose(id, next, false, 'draft');
        return next;
      },
      /** 当前连接与兜底状态，供验收脚本读取 */
      get connectivity() {
        return {
          reachable: serverReachable,
          canEdit: serverCanEdit,
          authState: serverAuth,
          editAvailable,
          banner: offlineBanner.hidden ? '' : offlineBanner.textContent ?? '',
          source: poseSources.get(A1_LAYER_ID) ?? null,
        };
      },
      /** 实际世界坐标（模型包围球中心 ECEF → 经纬度）+ 生效来源，用于跨设备一致性验证 */
      worldPose: (id: string) => {
        const handle = modelHandles.get(id) as GlbLayerHandle | undefined;
        const tiles = modelHandles.get(id) as unknown as
          | { tileset?: { boundingSphere?: BoundingSphere } }
          | undefined;
        const sphere = handle?.model?.boundingSphere ?? tiles?.tileset?.boundingSphere;
        const center = sphere?.center;
        let geo: { lng: number; lat: number; height: number } | null = null;
        if (center) {
          const carto = Cartographic.fromCartesian(center);
          geo = {
            lng: CesiumMath.toDegrees(carto.longitude),
            lat: CesiumMath.toDegrees(carto.latitude),
            height: carto.height,
          };
        }
        return {
          geo,
          radius: sphere?.radius ?? null,
          pose: modelPose.get(id) ?? null,
          source: poseSources.get(id) ?? null,
          mode: uiMode,
          viewport: [window.innerWidth, window.innerHeight],
        };
      },
      clearSelection,
      perfGuard,
      get quality() {
        return quality;
      },
      setQuality: (tier: QualityTier) => {
        quality = tier;
        applyQuality();
      },
      get qualityState() {
        const scene = viewer.scene;
        const ctx = (scene as unknown as { context: { drawingBufferWidth: number; drawingBufferHeight: number } }).context;
        const preset = QUALITY_PRESETS[quality];
        return {
          tier: quality,
          preset,
          resolutionScale: viewer.resolutionScale,
          msaa: scene.msaaSamples,
          fxaa: scene.postProcessStages.fxaa.enabled,
          sse: scene.globe.maximumScreenSpaceError,
          tileCache: scene.globe.tileCacheSize,
          drawingBuffer: [ctx.drawingBufferWidth, ctx.drawingBufferHeight],
          canvas: [viewer.canvas.clientWidth, viewer.canvas.clientHeight],
          modelCull: perfGuard.state(),
        };
      },
      get planParams() {
        const plan = (activePlanId ? planById.get(activePlanId) : undefined) ?? primaryPlan();
        return plan ? { ...plan.params } : { ...PLAN_DEFAULTS };
      },
      /** 所有已配置图纸：id / 显隐 / 透明度 / 位姿 / 是否调整中 */
      get plans() {
        return planRuntimes.map((plan) => ({
          id: plan.id,
          name: plan.name,
          available: plan.available,
          visible: plan.visible,
          alpha: plan.alpha,
          active: plan.id === activePlanId,
          params: { ...plan.params },
        }));
      },
      planScreenHandles: () => {
        const plan = (activePlanId ? planById.get(activePlanId) : undefined) ?? primaryPlan();
        return plan?.calibrator?.screenHandles() ?? null;
      },
      planHit: (x: number, y: number) => {
        const plan = (activePlanId ? planById.get(activePlanId) : undefined) ?? primaryPlan();
        return plan?.calibrator?.hitTestPoint(x, y) ?? null;
      },
      planDragging: () => planRuntimes.some((plan) => plan.calibrator?.isDragging()),
      /** 当前手柄状态：模型手柄数量 + 正在调整的图纸及其手柄数 */
      get handles() {
        const plan = activePlanId ? planById.get(activePlanId) : undefined;
        const screen = plan?.calibrator?.screenHandles() ?? null;
        return {
          modelGizmos: gizmos.size,
          planAdjust: Boolean(plan),
          planId: plan?.id ?? null,
          planCorners: plan ? (screen?.corners.length ?? 0) : 0,
          planHandles: plan
            ? (screen?.corners.length ?? 0) + (screen?.edges.length ?? 0)
            : 0,
        };
      },
      /** 图纸调整态开关（自动化验证用，与面板按钮同源） */
      setPlanAdjust: (on: boolean, planId?: string) => setPlanAdjust(on, planId),
      selectPlan: (id: string) => setPlanAdjust(true, id),
    };

    // 验收角标：设备数 / 帧率 / 场景就绪耗时（仅 debug 参数下出现）
    const badge = document.createElement('div');
    badge.id = 'campusDebugBadge';
    badge.className = 'debug-badge';
    badge.textContent = 'debug';
    document.body.append(badge);
    let frames = 0;
    let fps = 0;
    let windowStart = performance.now();
    viewer.scene.postRender.addEventListener(() => {
      frames += 1;
      const now = performance.now();
      if (now - windowStart >= 1000) {
        fps = (frames * 1000) / (now - windowStart);
        frames = 0;
        windowStart = now;
      }
    });
    window.setInterval(() => {
      const info = deviceRuntime?.debugInfo();
      badge.textContent = `devices ${info ? `${info.visible}/${info.total}` : 'off'} · fps ${fps.toFixed(0)} · ready ${
        sceneReadyMs ? sceneReadyMs.toFixed(0) : '--'
      } ms`;
    }, 800);
  }

  director.flyTo('overview', 0);
  // 编辑模式进来默认什么都不选；演示模式保留默认的 B01 概览（手机端不自动弹出详情抽屉，避免一进页面就盖住场景）
  if (uiMode === 'demo') select('B01', { openPanel: false });
  else refreshSelection();
  hud.setMetrics({ ...metrics.summary, buildings: BUILDINGS.length });
  hud.setCounts({
    ...campus.counts,
    bim: modelLayers.filter((layer) => (layer.type === 'glb' || layer.type === 'ifc') && layerAvailable(layer)).length,
  });

  let lastCompass = 0;
  viewer.camera.changed.addEventListener(() => {
    const now = performance.now();
    if (now - lastCompass < 80) return;
    lastCompass = now;
    hud.setCompass(headingDegrees(viewer));
  });

  const updateSceneStat = () =>
    hud.setSceneStat(
      `建筑 ${BUILDINGS.length} / 模型 ${modelLayers.filter((layer) => (layer.type === 'glb' || layer.type === 'ifc') && layerAvailable(layer)).length} 栋`
    );

  // 其余模型图层（A-1 glb / A-11 与宿舍楼 IFC 直读 / 倾斜摄影 3D Tiles）：未配置 url 的保持「未接入」
  // 20 栋宿舍楼共用同一份 .ifc / 构件清单：并行加载，下载与解析各只做一次
  const componentJsonCache = new Map<string, Promise<ComponentManifest | null>>();
  const fetchComponents = (url: string): Promise<ComponentManifest | null> => {
    const cached = componentJsonCache.get(url);
    if (cached) return cached;
    const job = fetch(withBase(url))
      .then(async (res) => {
        if (!res.ok) return null;
        const json = (await res.json()) as ComponentManifest;
        return Array.isArray(json.nodes) ? json : null;
      })
      .catch(() => null);
    componentJsonCache.set(url, job);
    return job;
  };

  /** 精模正式可见后：补楼顶名称标签、注册视距剔除、刷新选中态与构件树 */
  const activateLoadedModel = (layer: ModelLayer, handle: ModelHandle): void => {
    refreshModelNameLabel(layer.id);
    // 远景/小屏占比剔除：不渲染，但用户手动开关与选中态优先
    perfGuard.register({
      id: layer.id,
      getSphere: () => {
        const glb = handle as GlbLayerHandle;
        if (glb.model) return glb.model.boundingSphere;
        const tiles = handle as unknown as { tileset?: { boundingSphere: BoundingSphere } };
        return tiles.tileset?.boundingSphere ?? null;
      },
      isSelected: () => selection?.kind === 'model' && selection.layerId === layer.id,
      onCull: (culled) => {
        const target = modelLayers.find((item) => item.id === layer.id);
        handle.setVisible(!culled && (target?.enabled ?? true));
      },
    });
    console.info(`[模型图层] ${layer.name} 已接入`);
    if (selection?.kind === 'model' && selection.layerId === layer.id) {
      refreshSelection();
      if (uiMode === 'edit') ensureGizmo(layer.id)?.select();
    }
  };

  /** 占位体块淡出与真实模型淡入同帧推进；同一批（如 20 栋宿舍）整批同时显影 */
  const revealModelLayers = (ids: string[], durationMs = 620): void => {
    const entries = ids
      .map((id) => ({ layer: modelLayers.find((item) => item.id === id), handle: modelHandles.get(id) }))
      .filter((entry): entry is { layer: ModelLayer; handle: ModelHandle } =>
        Boolean(entry.layer && entry.handle)
      );
    if (!entries.length) return;
    for (const { layer, handle } of entries) {
      const visible = layer.enabled !== false;
      handle.setVisible(visible);
      handle.setOpacity(visible ? 0 : layer.opacity ?? 1);
    }
    const finish = () => {
      for (const { layer, handle } of entries) {
        handle.setOpacity(layer.opacity ?? 1);
        handle.setVisible(layer.enabled !== false);
        activateLoadedModel(layer, handle);
      }
      viewer.scene.requestRender();
    };
    if (!massingGhosts) {
      finish();
      return;
    }
    massingGhosts.reveal(
      entries.map((entry) => entry.layer.id),
      durationMs,
      (t) => {
        for (const { layer, handle } of entries) {
          if (layer.enabled === false) continue;
          handle.setOpacity((layer.opacity ?? 1) * t);
        }
      },
      finish
    );
  };

  const loadModelLayer = async (layer: ModelLayer, options?: { staged?: boolean }): Promise<void> => {
    const staged = options?.staged === true;
    try {
      let handle: ModelHandle;
      if (layer.type === 'glb' || layer.type === 'ifc') {
        const pose = modelPose.get(layer.id) ?? poseFromLayer(layer);
        const glb = await loadBatchedModel(viewer, layer, pose);
        console.info(
          `[模型图层] ${layer.name} 合批：${glb.info.components} 个构件 / ` +
            `${glb.info.triangles.toLocaleString()} 面 / ${glb.info.drawCalls} draw call`
        );
        handle = glb;
        gizmoFrames.set(layer.id, {
          pickIds: [layer.id],
          frameExtent: layer.size
            ? {
                halfX: layer.size.length / 2,
                halfY: layer.size.width / 2,
                top: layer.size.height,
              }
            : undefined,
        });
        if (layer.id === IFC_LAYER_ID) ifcGlb = glb;
        glb.setHighlight(selection?.kind === 'model' && selection.layerId === layer.id);
        // 构件清单：有则后台加载，不阻塞「场景就绪」；就绪后回填构件树。
        // 逐节点显隐依赖 glb 里的节点名，数据未到位前构件树保持隐藏。
        if (layer.components) {
          void fetchComponents(layer.components).then((json) => {
            if (json) {
              componentData.set(layer.id, json);
              if (selection?.kind === 'model' && selection.layerId === layer.id) {
                componentTree.setData(json);
              }
              assistantRef?.refresh();
            } else {
              console.warn(`[构件树] ${layer.name} 构件清单加载失败`);
            }
          });
        }
      } else {
        const pose = modelPose.get(layer.id) ?? poseFromLayer(layer);
        const tiles = await loadTilesLayer(viewer, layer, pose);
        handle = tiles;
        gizmoFrames.set(layer.id, {
          pickIds: [layer.id],
          frameExtent: layer.size
            ? {
                halfX: layer.size.length / 2,
                halfY: layer.size.width / 2,
                top: layer.size.height,
              }
            : {
                halfX: tiles.localRadius,
                halfY: tiles.localRadius,
                top: Math.max(6, tiles.localRadius * 0.35),
              },
        });
      }
      modelHandles.set(layer.id, handle);
      if (staged) {
        // 精模先在后台就绪但不显示，由占位体块淡入流程统一显影，避免逐个蹦出
        handle.setOpacity(0);
        handle.setVisible(false);
      } else {
        handle.setOpacity(layer.opacity ?? 1);
        handle.setVisible(layer.enabled);
        activateLoadedModel(layer, handle);
      }
    } catch (err) {
      console.warn(`[模型图层] ${layer.name} 加载失败`, err instanceof Error ? err.stack ?? err.message : err);
      failedLayers.set(layer.id, `${layer.name} 加载失败，已跳过`);
      if (staged && massingGhosts?.has(layer.id)) massingGhosts.discard([layer.id], 280);
    }
    scheduleModelLayers();
  };

  /** 地形底图（3D Tiles）单独优先加载，进入场景不等 IFC 单体模型 */
  const loadBaseTerrainLayers = async () => {
    const base = modelLayers.filter((layer) => layer.type === '3dtiles' && Boolean(layer.url?.trim()));
    await Promise.all(base.map((layer) => loadModelLayer(layer)));
  };

  let startDevicesRuntime: (() => void) | null = null;

  const loadExtraModelLayers = async () => {
    // IFC 解析已在 Worker 中进行；主线程只负责封装 Primitive。
    // 资产顺序：A-1 → A-11 → A-2 → 宿舍共享资产 → 其余 19 栋宿舍实例，
    // 避免队列里先排满宿舍实例而拖到很晚才开始下载/解析 A-11、A-2。
    const assetPriority = (layer: ModelLayer): number => {
      if (layer.id === A1_LAYER_ID) return 0;
      if (layer.id === A11_LAYER_ID) return 1;
      if (layer.id === IFC_LAYER_ID) return 3;
      if (DORM_LAYER_IDS.includes(layer.id)) return 4;
      if (/\/A2\//i.test(layer.url ?? '')) return 2;
      return 2;
    };
    const queue = modelLayers
      .filter((layer) => (layer.type === 'glb' || layer.type === 'ifc') && Boolean(layer.url?.trim()))
      .sort((a, b) => assetPriority(a) - assetPriority(b));
    const total = queue.length;
    let done = 0;
    const chip = document.getElementById('modelLoadChip');
    const chipText = document.getElementById('modelLoadText');
    const updateChip = (): void => {
      if (!chip) return;
      chip.hidden = false;
      if (chipText) chipText.textContent = `建筑精模融合中 ${Math.min(done, total)}/${total}`;
    };
    if (total > 0) updateChip();

    // 先按真实位姿/尺寸铺满全部建筑蓝图体块，精模就绪后再按批替换体块
    for (const layer of queue) {
      const pose = modelPose.get(layer.id) ?? poseFromLayer(layer);
      massingGhosts?.ensure(layer, pose);
    }
    viewer.scene.requestRender();

    const dormIds = new Set(DORM_LAYER_IDS);
    const dormTotal = queue.filter((layer) => dormIds.has(layer.id)).length;
    let dormProcessed = 0;
    let dormRevealed = false;
    const dormReady: string[] = [];
    // 限并发 3：A-1 与 20 栋宿舍楼同时创建 Primitive、上传顶点缓冲会在低配机上造成明显卡顿
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length > 0) {
        const layer = queue.shift();
        if (!layer) break;
        await loadModelLayer(layer, { staged: true });
        const loaded = modelHandles.has(layer.id);
        if (dormIds.has(layer.id)) {
          dormProcessed += 1;
          if (loaded) dormReady.push(layer.id);
          // 20 栋宿舍共享同一份 IFC 资产：全部就绪后同帧统一淡入，避免逐栋冒出
          if (!dormRevealed && dormTotal > 0 && dormProcessed >= dormTotal) {
            dormRevealed = true;
            if (dormReady.length) revealModelLayers(dormReady, 680);
          }
        } else if (loaded) {
          revealModelLayers([layer.id], 620);
        }
        done += 1;
        updateChip();
      }
    });
    await Promise.all(workers);
    if (chip) {
      chip.classList.add('is-done');
      window.setTimeout(() => {
        chip.hidden = true;
        chip.classList.remove('is-done');
      }, 650);
    }
    // 构件索引 / 模型图层就绪后，快捷问题同步补上构件查询与图层开关
    assistantRef?.refresh();
    // 设备台账锚点依赖模型句柄，等建筑模型就绪后再挂载
    startDevicesRuntime?.();
  };

  // 等当前视角的影像瓦片与地形瓦片就绪；进度条随剩余瓦片数量持续推进
  const waitForTiles = async (timeoutMs = 1500) => {
    const globe = viewer.scene.globe;
    let remaining = -1;
    const onProgress = (count: number) => {
      remaining = count;
    };
    globe.tileLoadProgressEvent.addEventListener(onProgress);

    const deadline = performance.now() + timeoutMs;
    let progress = 0.95;
    let stable = 0;
    await new Promise((resolve) => window.setTimeout(resolve, 300));
    try {
      while (performance.now() < deadline) {
        if (globe.tilesLoaded) {
          stable += 1;
          if (stable >= 2) return;
        } else {
          stable = 0;
        }
        progress = Math.min(0.99, progress + 0.0015);
        hud.setLoading(
          progress,
          remaining > 0 ? `加载影像与地形…剩余 ${remaining} 块` : '加载影像与地形…'
        );
        await new Promise((resolve) => window.setTimeout(resolve, 300));
      }
    } finally {
      globe.tileLoadProgressEvent.removeEventListener(onProgress);
    }
  };

  const waitRenderFrame = () =>
    new Promise<void>((resolve) => {
      const remove = viewer.scene.postRender.addEventListener(() => {
        remove();
        resolve();
      });
      viewer.scene.requestRender();
    });

  /**
   * 服务端场景快照。
   * 云端可达时它是唯一真值；不可达时最近一次成功读取的快照会写入本机缓存，
   * 作为兜底显示并明确标注「离线 · 本机缓存」。
   */
  interface SceneSnapshot {
    revision: string;
    plans: ServerScene['plans'];
    modelLayers: ServerScene['modelLayers'];
    names?: ServerScene['names'];
  }

  const SERVER_CACHE_KEY = 'campus.serverCache.v1';
  /** 快照结构版本：真值口径变化即升版本，旧快照自动失效 */
  const SERVER_CACHE_VERSION = 2;

  /** manifest 基准签名：随包配置变了，旧离线缓存自动失效，避免套用过期坐标 */
  function modelBaseSignature(): string {
    return JSON.stringify([...modelPoseDefaults.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  function readServerCache(): SceneSnapshot | null {
    try {
      const raw = window.localStorage.getItem(SERVER_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SceneSnapshot> & { bases?: string; v?: number };
      if (!parsed || !Array.isArray(parsed.plans) || !Array.isArray(parsed.modelLayers)) return null;
      if (parsed.v !== SERVER_CACHE_VERSION) return null;
      if (parsed.bases !== modelBaseSignature()) return null;
      return {
        revision: typeof parsed.revision === 'string' ? parsed.revision : '',
        plans: parsed.plans,
        modelLayers: parsed.modelLayers,
        names: parsed.names && typeof parsed.names === 'object' ? parsed.names : {},
      };
    } catch {
      return null;
    }
  }

  function writeServerCache(scene: SceneSnapshot): void {
    try {
      window.localStorage.setItem(
        SERVER_CACHE_KEY,
        JSON.stringify({
          v: SERVER_CACHE_VERSION,
          ...scene,
          bases: modelBaseSignature(),
          savedAt: new Date().toISOString(),
        })
      );
    } catch {
      /* 配额不足忽略：本机缓存只是兜底 */
    }
  }

  function clearServerCache(): void {
    try {
      window.localStorage.removeItem(SERVER_CACHE_KEY);
    } catch {
      /* 忽略 */
    }
  }

  /** 把服务端快照写入内存（名称、位姿、图纸），具体显示统一交给 applySharedTruth */
  const adoptServerScene = (scene: SceneSnapshot): void => {
    const names = scene.names ?? {};
    for (const [id, name] of Object.entries(names)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      const layer = modelLayers.find((item) => item.id === id);
      if (!layer) continue;
      modelNameCache[id] = name;
      layer.name = name;
    }
    if (Object.keys(names).length) storeModelNames();
    serverPlanParams.clear();
    serverModelPoses.clear();
    for (const plan of scene.plans) {
      if (plan.calibration) serverPlanParams.set(plan.id, plan.calibration);
    }
    for (const model of scene.modelLayers) {
      if (model.pose) serverModelPoses.set(model.id, model.pose);
    }
  };

  /** 按当前真值链重套所有模型与图纸（server/offline/config 各自标注） */
  const applySharedTruth = (): void => {
    modelLayers.forEach((layer) => {
      const resolved = resolveModelPose(layer.id);
      if (!resolved) return;
      applyModelPose(layer.id, resolved.pose, false, resolved.source);
    });
    planRuntimes.forEach((plan) => {
      const resolved = resolvePlanParams(plan);
      applyPlanParams(plan.id, resolved.params, resolved.source);
    });
    renderPlanLayers();
    renderModelLayers();
    viewer.scene.requestRender();
  };

  /** 云端不可达：把最近一次云端快照装入本机缓存映射，用于兜底显示 */
  const loadOfflineCache = (): boolean => {
    offlineModelPoses.clear();
    offlinePlanParams.clear();
    const cache = readServerCache();
    if (!cache) return false;
    for (const plan of cache.plans) {
      if (plan.calibration) offlinePlanParams.set(plan.id, plan.calibration);
    }
    for (const model of cache.modelLayers) {
      if (model.pose) offlineModelPoses.set(model.id, model.pose);
    }
    return true;
  };

  let serverCanEdit = false;
  /** 服务端授权判定：unknown = 这次没验成（网络/重启），不能据此清令牌或收回编辑权限 */
  let serverAuth: 'ok' | 'invalid' | 'unknown' = 'unknown';

  /** 把保存失败的本机调整补传到服务端；成功后手机端下一轮轮询即可看到 */
  const retryPendingSaves = async (): Promise<void> => {
    // 只要求真实写权限：退出编辑后后端仍会补传，保证排队的改动最终落到云端
    if (!serverCanEdit) return;
    let pushed = 0;
    for (const [id, pose] of [...pendingModelSaves]) {
      // 有更新的编辑还在队列里：等它自己保存，别用旧的 pending 覆盖
      if (sessionDrafts.get(id) && sessionDrafts.get(id) !== pose) continue;
      if (await saveModelPose(id, pose)) {
        pendingModelSaves.delete(id);
        sessionDrafts.delete(id);
        serverModelPoses.set(id, pose);
        poseSources.set(id, 'server');
        hud.setModelPose(id, pose, 'server');
        const base = modelPoseDefaults.get(id);
        if (base) storePose(id, pose, base, false);
        pushed += 1;
      }
    }
    for (const [id, params] of [...pendingPlanSaves]) {
      if (await savePlanCalibration(id, params)) {
        pendingPlanSaves.delete(id);
        pushed += 1;
      }
    }
    for (const [id, name] of [...pendingNameSaves]) {
      if (await saveModelName(id, name)) {
        pendingNameSaves.delete(id);
        pushed += 1;
      }
    }
    if (pushed > 0) {
      hud.toast('已同步');
    }
  };

  /**
   * 服务端可达后，清掉本机残留的历史 pending 草稿（不属于本次会话的调整）。
   * 它们既不参与显示，也不允许在下次断网兜底或补传时再次覆盖服务端真值。
   */
  const pruneStaleDrafts = (): void => {
    for (const [id, base] of modelPoseDefaults) {
      if (pendingModelSaves.has(id) || sessionDrafts.has(id)) continue;
      if (loadStoredPoseState(id, base)?.pending) clearStoredPose(id);
      // 结构失效的历史缓存（无版本号的旧草稿）也一并清掉，避免日后被任何路径拾起
      pruneLegacyStoredPose(id);
    }
  };

  /** 当前页面实际加载的包文件名，用于和服务端线上包比对 */
  const SELF_BUILD = (() => {
    try {
      const name = new URL(import.meta.url).pathname.split('/').pop() ?? '';
      return /^index-[A-Za-z0-9_-]+\.js$/.test(name) ? name : '';
    } catch {
      return '';
    }
  })();

  /**
   * 页面跑的旧包一律失效。
   * 只要服务端换了包（缓存版本变化），本页就不再继续用旧 bundle / 旧 manifest：
   * 先清掉 Service Worker 的 campus-* 静态缓存，再带 ?v=<build> 强制重载。
   * 只用 sessionStorage 记录「本页已为该版本重载过」，防止循环刷新。
   */
  const reloadForNewBuild = (build?: string): void => {
    if (!build || !SELF_BUILD || build === SELF_BUILD) return;
    try {
      if (sessionStorage.getItem(RELOAD_MARK_KEY) === build) return;
      sessionStorage.setItem(RELOAD_MARK_KEY, build);
    } catch {
      return;
    }
    const go = () => {
      const url = new URL(window.location.href);
      url.searchParams.set('v', build);
      window.location.replace(url.toString());
    };
    if (typeof caches === 'undefined') {
      go();
      return;
    }
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key.startsWith('campus-')).map((key) => caches.delete(key)))
      )
      .then(go, go);
  };

  /**
   * 同步规则（跨设备唯一真值）：
   * 1. 服务端可达 → 所有设备一律按服务端渲染；本机草稿（含历史残留）不参与显示，
   *    并在同步成功后清除残留 pending 草稿，禁止它们日后覆盖云端；
   * 2. 服务端为空 → 一律按 manifest 渲染；
   * 3. 只有云端不可达时才允许本机兜底：未同步草稿 > 最近一次云端快照 > manifest，
   *    且必须常驻横幅标注未同步。
   */
  /** 已上报过的云端版本，避免每 15 秒轮询都写一遍诊断事件 */
  let reportedRevision = '';

  const reportScene = (
    scene: ServerScene,
    source: 'server' | 'empty'
  ): void => {
    if (source === 'server' && scene.revision === reportedRevision) return;
    reportedRevision = scene.revision;
    logCampusAccess('scene.apply', {
      source,
      build: SELF_BUILD,
      buildServer: scene.build ?? '',
      revision: scene.revision,
      canEdit: serverCanEdit,
      writable: hasWriteAccess(),
      models: scene.modelLayers.map((item) => [
        item.id,
        item.pose?.lng,
        item.pose?.lat,
        item.pose?.heightOffset,
      ]),
    });
  };

  const syncScene = async (): Promise<boolean> => {
    const scene = await fetchCampusScene();
    if (!scene) {
      // 拉取失败：立即切到本机缓存并显示未同步横幅，不等下一轮
      applyOfflineFallback();
      return false;
    }
    reloadForNewBuild(scene.build);
    serverReachable = true;
    setOfflineBanner(false);
    const serverHasData =
      scene.plans.length > 0 ||
      scene.modelLayers.length > 0 ||
      Object.keys(scene.names ?? {}).length > 0;
    // 服务端可达时它是唯一真值：先清空离线兜底，再按最新快照重套
    offlineModelPoses.clear();
    offlinePlanParams.clear();
    adoptServerScene(scene);
    pruneStaleDrafts();
    applySharedTruth();
    reportScene(scene, serverHasData ? 'server' : 'empty');
    if (serverHasData) {
      writeServerCache(scene);
      setSyncChip('已同步');
    } else {
      // 服务端明确为空：清掉旧缓存，避免下次离线时显示已被删除的校准
      clearServerCache();
      setSyncChip('默认');
    }
    return true;
  };

  /** 云端不可达：本机缓存兜底，并用常驻横幅明确说明「未同步」 */
  const applyOfflineFallback = (): void => {
    serverReachable = false;
    const hasCache = loadOfflineCache();
    applySharedTruth();
    const message = hasCache ? '离线 · 本机缓存' : '离线 · 默认位置';
    setOfflineBanner(true, message);
    setSyncChip(message, true);
  };

  /** 后端可达时建立共享校准：服务端 > manifest（本机草稿只在编辑态可见） */
  const syncSceneFromServer = async (): Promise<void> => {
    const connection = await connectCampusApi();
    serverReachable = connection.reachable;
    serverCanEdit = connection.canEdit;
    serverAuth = connection.authState;
    if (!connection.reachable) {
      applyOfflineFallback();
      return;
    }
    // 只有服务端明确判定令牌无效（401）才收回编辑入口；
    // 网络失败 / 实例重启（unknown）保留入口与令牌，写请求恢复后自动补传。
    const localEdit = !isCompactViewport() && isEditUnlocked();
    const editAllowed = localEdit && connection.authState !== 'invalid';
    if (editAvailable !== editAllowed) {
      editAvailable = editAllowed;
      if (!editAllowed && uiMode === 'edit') {
        // 授权确实失效：退出编辑、回到云端真值，避免本机一直停留在别人看不到的位置
        applyUiMode('demo');
        hud.toast('无编辑权 · 已退出编辑', 5600);
      }
    }
    if (connection.authState === 'invalid') offerRebind();
    else rebindPending = false;
    if (connection.canEdit && !editAvailable && !isCompactViewport()) {
      // 本机首次用服务端口令注册成功：补上本机标记并进入编辑模式
      editAvailable = true;
      unlockEditDevice();
      applyUiMode('edit');
      hud.toast('已进入编辑');
    }
    await syncScene();
  };

  /**
   * 演示端（手机）定时拉取云端校准：
   * 电脑保存后最多 15 秒，或手机切回前台时立即刷新，无需手动重载。
   * 断网/实例重启后也会自动重连，不要求刷新页面。
   */
  const startSceneSyncLoop = (): void => {
    const refresh = async (): Promise<void> => {
      if (uiMode === 'edit') return;
      if (document.visibilityState !== 'visible') return;
      // 未确认授权（部署窗口 / 断网恢复）时重新探测，避免一次失败就让编辑入口一直失效；
      // 只读设备没有本机编辑标记，仍走轻量的场景轮询。
      if (!serverReachable || (isEditUnlocked() && (!serverCanEdit || serverAuth !== 'ok'))) {
        await syncSceneFromServer();
        return;
      }
      const ok = await syncScene();
      if (!ok) {
        // 拉取失败（实例重启 / 弱网）：下一轮重新探测，手机不会卡在旧画面
        serverReachable = false;
        return;
      }
      await retryPendingSaves();
    };
    window.setInterval(() => void refresh(), SCENE_POLL_MS);
    // 编辑模式下也持续补传失败项，避免编辑过程中断网造成的校准丢失
    window.setInterval(() => void retryPendingSaves(), PENDING_RETRY_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void refresh();
    });
    window.addEventListener('online', () => void refresh());
  };

  // 首屏同步优先：先确定云端真值（或确认云端不可达并落入兜底），再创建模型。
  // 模型第一次出现在场景里就已经是最终位姿，不会先按随包配置摆一版再跳到云端值。
  hud.setLoading(0.45, '同步校准数据…');
  await syncSceneFromServer();
  hud.setLoading(0.56, '加载总平面与底图…');
  // 首屏只等总平面与地形底图（进入场景必需）；A-1/A-2/A-11/宿舍 IFC 由 Worker 后台解析、渐进接入，不再阻塞进入场景
  await Promise.all([planReady, loadBaseTerrainLayers()]);
  hud.setLoading(0.88, '准备场景…');
  // 底图与总平面就绪后立刻启动 IFC 后台加载（Worker 解析，不阻塞主线程与后续进入场景）
  void loadExtraModelLayers();

  /** 在 requestRenderMode 下让相机飞行期间持续出帧 */
  const keepRendering = (durationMs: number): void => {
    const start = performance.now();
    const loop = () => {
      viewer.scene.requestRender();
      if (performance.now() - start < durationMs) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  };

  // ---------------- 校内导航（沿 S1-03 道路中线求最短路，基于校正 POI 与模型位姿） ----------------
  const navSource = new CustomDataSource('campus-navigation');
  void viewer.dataSources.add(navSource);

  const buildNavigationPlaces = (): NavPlace[] =>
    buildNavPlaces(
      POIS.filter((poi) => poi.name !== '图书馆'),
      modelLayers
        .filter(
          (layer) =>
            layerAvailable(layer) &&
            (layer.type === 'glb' || layer.type === 'ifc') &&
            modelPose.has(layer.id)
        )
        .map((layer) => {
          const pose = modelPose.get(layer.id)!;
          return { id: layer.id, name: layer.name, lng: pose.lng, lat: pose.lat };
        }),
      manifest.campus.origin
    );

  const clearNavigationRoute = (): void => {
    navSource.entities.removeAll();
    viewer.scene.requestRender();
  };

  const fitRouteView = (route: NavRoute): void => {
    if (followOn) setFollowOn(false, true);
    cameraControls.cancel();
    const xs = route.path.map((point) => point.x);
    const ys = route.path.map((point) => point.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const span = Math.max(maxX - minX, maxY - minY, 180);
    // 以路线中心为基准取景，并为桌面大页面导航 / 移动端底部浮层让出可视空间
    const desktop = window.innerWidth > 900;
    const pitch = CesiumMath.toRadians(-42);
    const range = Math.max(desktop ? 470 : 420, span * (desktop ? 2.05 : 1.95));
    const horizontal = range * Math.cos(Math.abs(pitch));
    const vertical = range * Math.sin(Math.abs(pitch));
    let shiftX = 0;
    let shiftY = 0;
    if (desktop) {
      // 根据导航大页面右边界与右侧面板左边界，计算剩余地图可视条带的中心
      const navPanel = document.getElementById('groupNav');
      const rect = navPanel && !navPanel.hidden ? navPanel.getBoundingClientRect() : null;
      let mapLeft = rect && rect.right < window.innerWidth * 0.86 ? rect.right : 0;
      let mapRight = window.innerWidth;
      if (document.getElementById('app')?.classList.contains('is-right-open')) {
        const rightPanel = document.querySelector<HTMLElement>('.panel--right');
        const rightRect = rightPanel?.getBoundingClientRect();
        if (rightRect) {
          if (rightRect.left - mapLeft >= 140) {
            mapRight = rightRect.left;
          } else {
            // 导航页面嵌满左右面板之间时没有独立地图条带，路线按常规居中，关闭导航后即可看到
            mapLeft = 0;
            mapRight = window.innerWidth;
          }
        }
      }
      const visibleCenter = (mapLeft + mapRight) / 2;
      const screenFraction = (visibleCenter - window.innerWidth / 2) / window.innerWidth;
      shiftX = -horizontal * screenFraction * 1.55;
    } else {
      // 手机端路线收起后浮层只占底部，镜头把路线整体上移到上半屏可视区
      shiftY = -horizontal * 0.34;
    }
    viewer.camera.flyTo({
      destination: frame.point(cx + shiftX, cy - horizontal + shiftY, vertical),
      orientation: {
        heading: 0,
        pitch,
        roll: 0,
      },
      duration: 1.8,
      complete: () => viewer.scene.requestRender(),
    });
    keepRendering(2100);
  };

  const drawNavigationRoute = (route: NavRoute): void => {
    navSource.entities.removeAll();
    const positions = route.path.map((point) => frame.point(point.x, point.y, 2.8));
    navSource.entities.add({
      id: 'nav-route',
      polyline: {
        positions,
        width: 8,
        material: new PolylineGlowMaterialProperty({
          glowPower: 0.28,
          color: Color.fromCssColorString('#3ee8ff').withAlpha(0.95),
        }),
      },
    });

    const addMarker = (point: { x: number; y: number }, name: string, color: string): void => {
      navSource.entities.add({
        position: frame.point(point.x, point.y, 5),
        point: {
          pixelSize: 11,
          color: Color.fromCssColorString(color),
          outlineColor: Color.fromCssColorString('#03101e'),
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: name,
          font: '600 13px "Microsoft YaHei", sans-serif',
          fillColor: Color.fromCssColorString('#eafcff'),
          outlineColor: Color.fromCssColorString('#03101e'),
          outlineWidth: 3,
          style: LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: HorizontalOrigin.LEFT,
          verticalOrigin: VerticalOrigin.BOTTOM,
          pixelOffset: new Cartesian2(10, -6),
          showBackground: true,
          backgroundColor: Color.fromCssColorString('rgba(4, 18, 32, 0.82)'),
          backgroundPadding: new Cartesian2(7, 4),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
    };
    addMarker(route.path[0], route.from.name, '#3ff2b8');
    addMarker(route.path[route.path.length - 1], route.to.name, '#ffb85c');
    viewer.scene.requestRender();
    fitRouteView(route);
  };

  navigationRuntime = initNavigationPanel({
    places: buildNavigationPlaces(),
    onRoute: (route) => drawNavigationRoute(route),
    onClear: () => clearNavigationRoute(),
    onError: (message) => hud.toast(message, 2600),
    onClose: () => hud.setDockMode(navigationRuntime?.getRoute() ? 'nav' : 'overview'),
  });

  function openNavigation(): void {
    if (!navigationRuntime) {
      hud.toast('场景仍在加载，请稍候');
      return;
    }
    if (tourRuntime?.isActive()) tourRuntime.stop();
    // 桌面端保持左右面板原有开合状态，导航大页面以浮层方式避让右侧面板，关闭后无需重新点开
    if (isCompactViewport()) panels?.closeAll();
    assistantRef?.close();
    navigationRuntime.focus();
    hud.setDockMode('nav');
  }

  // ---------------- 场景漫游（多站点自动播放，可暂停 / 切换 / ESC 退出） ----------------
  const visitTourLayer = (layerId: string): void => {
    const layer = layerOf(layerId);
    if (!layer || !layerAvailable(layer)) {
      hud.toast(`${layer?.name ?? '该建筑'} 模型未接入`, 2600);
      return;
    }
    if (layer.enabled === false) {
      layer.enabled = true;
      modelHandles.get(layerId)?.setVisible(true);
      massingGhosts?.setVisible(layerId, true);
      renderModelLayers();
      assistantRef?.refresh();
    }
    if (followOn) setFollowOn(false, true);
    cameraControls.cancel();
    selectModel(layerId, { fly: true, openPanel: false });
    keepRendering(2500);
  };

  const flyTourPoint = (x: number, y: number, range = 160): void => {
    if (followOn) setFollowOn(false, true);
    cameraControls.cancel();
    flyToBox(viewer, frame.point(x, y, 2), 12, { minRange: range, duration: 2.0 });
    keepRendering(2500);
  };

  tourStops = [
    {
      id: 'overview',
      title: '校区总览',
      subtitle: '万山湖校区一期',
      narration: '地形、总平面、6 类 IFC 模型与 54 台演示设备叠加在同一校园基准上。',
      duration: 7600,
      enter: () => {
        if (followOn) setFollowOn(false, true);
        cameraControls.cancel();
        currentView = 'overview';
        director.flyTo('overview', 1.8);
        hud.setActiveView('overview');
        keepRendering(2300);
      },
    },
    {
      id: 'south-gate',
      title: '南门入口',
      subtitle: '南门出入口 · B-1 大门',
      narration: '从南门进入校园，沿前门路可直达图书馆与教学区。',
      duration: 6800,
      enter: () => {
        if (followOn) setFollowOn(false, true);
        cameraControls.cancel();
        currentView = 'south';
        director.flyTo('south', 1.8);
        hud.setActiveView('south');
        keepRendering(2300);
      },
    },
    {
      id: 'a1',
      title: 'A-1 文科教学楼',
      subtitle: 'IFC 2x3 · 7 层 · 15,332 构件',
      narration: 'IFC 浏览器直读，支持构件树逐节点显隐与语义编码查询。',
      duration: 7200,
      enter: () => visitTourLayer('a1'),
    },
    {
      id: 'a2',
      title: 'A-2 文科综合楼',
      subtitle: 'IFC 2x3 · 7,319 构件',
      narration: '支持构件树逐层展开与校园助手查询。',
      duration: 7000,
      enter: () => visitTourLayer('a2'),
    },
    {
      id: 'a11',
      title: 'A-11 风雨操场',
      subtitle: 'IFC 2x3 · 3,157 构件',
      narration: '覆盖运动空间，支持构件定位与语义查询。',
      duration: 6800,
      enter: () => visitTourLayer('a11'),
    },
    {
      id: 'b4',
      title: 'B-4 教育综合楼',
      subtitle: 'IFC 2x3 · 10 层 · 12,904 构件',
      narration: '地下 1 层 + 地上 5 层，构件树按楼层逐层展开。',
      duration: 7000,
      enter: () => visitTourLayer('b4'),
    },
    {
      id: 'b3',
      title: 'B-3 教育组团',
      subtitle: 'IFC 2x3 · 11 层 · 5,476 构件',
      narration: '地上 5 层，无地下室，支持按楼层与类型查看构件。',
      duration: 7000,
      enter: () => visitTourLayer('b3'),
    },
    {
      id: 'dorm',
      title: '宿舍生活区',
      subtitle: '19 栋同源实例 · 5,211 构件',
      narration: '19 栋共用同一份 IFC，位姿、显隐与透明度各自独立。',
      duration: 7200,
      enter: () => visitTourLayer('ifc-dorm'),
    },
    {
      id: 'library',
      title: '图书馆',
      subtitle: 'B-2 图书馆（B03）',
      narration: '位于校园东侧、综合楼北侧，为校内导航定位落点。',
      duration: 6600,
      enter: () => flyTourPoint(839.3, 719.4, 180),
    },
    {
      id: 'end',
      title: '漫游结束',
      subtitle: '继续探索：导航 · 问答 · 构件检索',
      narration: '可打开校内导航规划步行路线，或在校园助手中查询构件与设备。',
      duration: 5200,
      enter: () => {
        if (followOn) setFollowOn(false, true);
        cameraControls.cancel();
        currentView = 'overview';
        director.flyTo('overview', 1.8);
        hud.setActiveView('overview');
        keepRendering(2300);
      },
    },
  ];

  tourRuntime = initSceneTour({
    stops: tourStops,
    onStateChange: (state) => {
      if (state.active) hud.setDockMode('tour');
    },
    onExit: (reason) => {
      if (reason === 'complete') hud.toast('漫游结束', 2600);
      hud.setDockMode(navigationRuntime?.getRoute() ? 'nav' : 'overview');
    },
  });

  function toggleTour(): void {
    if (!tourRuntime) {
      hud.toast('场景仍在加载，请稍候');
      return;
    }
    if (tourRuntime.isActive()) {
      tourRuntime.stop();
      return;
    }
    if (navigationRuntime?.getRoute()) navigationRuntime.clear();
    navigationRuntime?.close();
    panels?.closeAll();
    assistantRef?.close();
    tourRuntime.start(0);
    hud.setDockMode('tour');
  }

  // 用户拖动 / 缩放场景时自动暂停漫游，避免与相机操作抢夺控制权
  const pauseTourOnInteract = (): void => {
    if (tourRuntime?.isActive() && tourRuntime.isPlaying()) tourRuntime.pause();
  };
  viewer.canvas.addEventListener('pointerdown', pauseTourOnInteract, { passive: true });
  viewer.canvas.addEventListener('wheel', pauseTourOnInteract, { passive: true });

  // 设备台账：后台模型就绪后再异步加载，不阻塞首屏、不参与模型位姿
  startDevicesRuntime = () => {
    if (!devicesEnabled || deviceRuntime) return;
    void initDevices({
      viewer,
      modelHandles: modelHandles as unknown as Map<string, DeviceAnchorHandle>,
      isLayerEnabled: (layerId) => modelLayers.find((layer) => layer.id === layerId)?.enabled !== false,
      getBuildingSphere: (layerId) => {
        const handle = modelHandles.get(layerId) as GlbLayerHandle | undefined;
        return handle?.model?.boundingSphere ?? null;
      },
      onToast: (message) => hud.toast(message),
    })
      .then((runtime) => {
        deviceRuntime = runtime;
        if (runtime) runtime.setMode(uiMode);
        logCampusAccess('devices.ready', runtime ? runtime.debugInfo() : { ok: false });
      })
      .catch((error) => console.warn('[devices] 初始化失败', error));
  };
  // 启动即上报一次本机身份与权限，便于排查哪台设备没在跟云端
  logCampusAccess('boot', {
    build: SELF_BUILD,
    canEdit: serverCanEdit,
    writable: hasWriteAccess(),
    device: getDeviceId().slice(0, 10),
    mode: uiMode,
  });
  startSceneSyncLoop();
  logCampusAccess('view', { mode: uiMode });
  updateSceneStat();
  hud.setLoading(0.95, '加载影像与地形…');
  await waitForTiles();
  hud.setLoading(0.99, '初始化视角…');
  // 首屏取景在布局完成后重算一次：避免加载期间画布尺寸未定导致距离算偏
  // （若首屏期间已打开对外通道，则保留其大范围取景，不强制回总览）
  if (!routeViewOn) director.flyTo('overview', 0);
  await waitRenderFrame();
  hud.setLoading(1, '场景就绪');
  sceneReadyMs = performance.now();
  window.setTimeout(() => hud.hideLoading(), 350);
}

bootstrap();
