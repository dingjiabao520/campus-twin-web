import type { ViewKey } from '../../cesium/cameraDirector';
import type { ComponentManifest } from '../../ui/componentTree';
import type { CampusComponentIndex } from '../componentIndex';
import type { Intent, SceneLayerKey } from '../intent';
import type { KnowledgeContext } from '../knowledge';
import type { SemanticLocateTarget } from '../../semantic/types';

/**
 * AI 助手能力注册表的公共类型。
 *
 * 新功能接入时只需要新增一个 AssistantCapability：
 * - 意图型：实现 matchIntent + execute，按 order 参与解析；
 * - 知识型：实现 answer（可 async，meta 里标注数据来源）；
 * - 展示型：实现 quickAsks / describe，快捷问题与帮助清单自动跟着变。
 */

export interface AssistantSceneContext {
  view: ViewKey | null;
  night: boolean;
  selection: string;
  cameraHeight: number;
  bimLoaded: boolean;
  planVisible: boolean;
}

export interface AssistantLayerState {
  key: SceneLayerKey;
  label: string;
  visible: boolean;
  /** 该图层当前是否有实际内容可开关 */
  available: boolean;
}

export interface AssistantUiState {
  mode: 'demo' | 'edit';
  /** 本机是否具备编辑能力；未授权设备不出现编辑相关快捷问题 */
  editAvailable: boolean;
  night: boolean;
  quality: 'high' | 'smooth';
  planAlpha: number;
  /** A-1 构件索引是否已随模型加载 */
  componentsReady: boolean;
  layers: AssistantLayerState[];
}

export interface AssistantHooks {
  flyView(view: ViewKey): void;
  flyBuilding(code: string): void;
  flyTo(x: number, y: number, height: number): void;
  select(code: string): void;
  setLayer(key: SceneLayerKey, visible: boolean): void;
  /** 总平面透明度（0~1），与右侧滑块同源 */
  setPlanAlpha(alpha: number): void;
  /** 画质档位：高清 / 流畅，与右上角按钮同源 */
  setQuality(tier: 'high' | 'smooth'): void;
  setTheme(night: boolean): void;
  getSceneContext(): AssistantSceneContext;
  closePanels(): void;
  toast(text: string): void;
  /** 当前模式、画质、图层可见性，用于动态快捷问题 */
  getUiState?(): AssistantUiState;
  /** 已加载的 A-1 构件清单；为空时回退到 componentIndexUrl */
  getComponentManifest?(): ComponentManifest | null | undefined;
  /** 构件局部几何中心，用于方位判断 */
  getComponentCenter?(nodeName: string): [number, number, number] | null;
  /** 在三维场景里高亮并定位构件，返回实际是否成功 */
  locateComponents?(names: string[], options?: { highlight?: boolean }): { ok: boolean; count: number };
  /** 语义底板查询结果的广义三维定位：任意 BIM 图层构件 / 设备 / 楼栋 / POI */
  locateSemantic?(target: SemanticLocateTarget): { ok: boolean; count: number; note?: string };
}

export interface AssistantSnapshot {
  ui: AssistantUiState | null;
  scene: AssistantSceneContext;
}

export interface CapabilityContext {
  hooks: AssistantHooks;
  knowledge: KnowledgeContext;
  /** 构件索引按需加载；模型未就绪时回退到随包 JSON */
  getIndex(): Promise<CampusComponentIndex>;
  /** 每次处理前重新取一次 UI / 场景状态，避免能力里拿到过期快照 */
  snapshot(): AssistantSnapshot;
}

export interface CapabilityReply {
  text: string;
  /** 先用通俗语言给出的一句话结论，展示在结构化明细之前 */
  plain?: string;
  /** 回答来源或动作类型，显示在消息下方 */
  meta?: string;
  /** 是否允许交给模型润色（纯动作回执不润色） */
  polish: boolean;
  /** 命中设施点时的相机落点（校园局部坐标） */
  focus?: { x: number; y: number; height: number };
}

export interface AssistantCapability {
  id: string;
  /** 意图解析优先级，越小越先匹配 */
  order: number;
  /** 帮助清单中的排序；缺省同 order */
  describeOrder?: number;
  /** 能力在当前场景是否可用（模型未加载、设备无权限等） */
  isAvailable?(snapshot: AssistantSnapshot, ctx: CapabilityContext): boolean;
  /** 解析指令；返回 null 表示不处理 */
  matchIntent?(text: string, snapshot: AssistantSnapshot, ctx: CapabilityContext): Intent | null;
  /** 执行动作型意图；支持异步（外部系统取数），返回 null 表示未处理 */
  execute?(
    intent: Intent,
    ctx: CapabilityContext
  ): CapabilityReply | null | Promise<CapabilityReply | null>;
  /** 知识 / 业务数据回答；支持异步，命中返回回复 */
  answer?(
    text: string,
    snapshot: AssistantSnapshot,
    ctx: CapabilityContext
  ): CapabilityReply | null | Promise<CapabilityReply | null>;
  /** 随当前模式 / 图层 / 数据就绪状态动态生成的快捷问题 */
  quickAsks?(snapshot: AssistantSnapshot, ctx: CapabilityContext): string[];
  /** 帮助清单条目；返回多条时按顺序插入 */
  describe?(
    snapshot: AssistantSnapshot,
    ctx: CapabilityContext
  ): string | string[] | null;
  /** 执行或取数失败时的兜底话术 */
  fallbackText?: string;
}
