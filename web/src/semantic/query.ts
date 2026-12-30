import { parseFloor } from '../ai/intent';
import { llmReady, translateSemanticQuery } from '../ai/llm';
import { loadSemanticBaseplate, type SemanticBaseplate } from './baseplate';
import type {
  SemanticAnswerResult,
  SemanticBuilding,
  SemanticComponentRecord,
  SemanticDevice,
  SemanticEvidence,
  SemanticLocateTarget,
  SemanticPoi,
  SemanticQueryFilters,
  SemanticQuerySpec,
  SemanticRegistry,
  SemanticRoom,
  SemanticSystem,
  SemanticTarget,
} from './types';

const QUERY_SCHEMA = 'wsh.semantic.query.v1' as const;
const ALLOWED_OPERATIONS = ['count', 'list', 'find', 'describe', 'topology'] as const;
const ALLOWED_TARGETS: SemanticTarget[] = [
  'building',
  'storey',
  'room',
  'component',
  'device',
  'circuit',
  'pipeline',
  'system',
  'poi',
  'gis_footprint',
];
const ALLOWED_FILTER_KEYS = [
  'building',
  'model',
  'layerId',
  'storey',
  'floor',
  'room',
  'type',
  'category',
  'system',
  'status',
  'keyword',
  'code',
  'term',
];
const ALLOWED_MODELS = ['A1', 'A2', 'A11', 'DORM'];
const ALLOWED_STATUS = ['normal', 'alarm', 'offline'];

const TARGET_LABEL: Record<SemanticTarget, string> = {
  building: '楼栋',
  storey: '楼层',
  room: '房间',
  component: '构件',
  device: '设备',
  circuit: '回路',
  pipeline: '管线',
  system: '回路/管线',
  poi: 'POI 标注',
  gis_footprint: '总平面体块',
};

const STATUS_LABEL: Record<string, string> = {
  normal: '正常',
  alarm: '告警',
  offline: '离线',
};

interface ComponentTermRule {
  term: string;
  re: RegExp;
  types: string[];
  keywords: string[];
}

const COMPONENT_TERMS: ComponentTermRule[] = [
  { term: '幕墙', re: /幕墙/, types: ['IfcCurtainWall'], keywords: ['幕墙'] },
  {
    term: '楼梯',
    re: /楼梯|梯段/,
    types: ['IfcStair', 'IfcStairFlight', 'IfcRamp', 'IfcRampFlight'],
    keywords: ['楼梯', '梯段', '坡道'],
  },
  { term: '楼板', re: /楼板/, types: ['IfcSlab'], keywords: ['楼板'] },
  { term: '栏杆', re: /栏杆|扶手/, types: ['IfcRailing'], keywords: ['栏杆', '扶手'] },
  { term: '屋顶', re: /屋顶(?!层|机房)|屋面(?!层)/, types: ['IfcRoof'], keywords: ['屋顶', '屋面'] },
  {
    term: '基础',
    re: /基础|桩基|承台/,
    types: ['IfcFooting', 'IfcPile'],
    keywords: ['基础', '桩', '承台'],
  },
  { term: '柱', re: /柱/, types: ['IfcColumn'], keywords: ['柱'] },
  { term: '梁', re: /梁/, types: ['IfcBeam'], keywords: ['梁'] },
  { term: '墙', re: /墙/, types: ['IfcWall', 'IfcWallStandardCase'], keywords: ['墙'] },
  { term: '门', re: /门/, types: ['IfcDoor'], keywords: ['门'] },
  { term: '窗', re: /窗/, types: ['IfcWindow'], keywords: ['窗'] },
  { term: '构件', re: /构件/, types: [], keywords: [] },
];

const SYSTEM_BY_CATEGORY: Record<string, string> = {
  电气: 'ELEC',
  暖通: 'HVAC',
  给排水: 'PLUMB',
  消防: 'FIRE',
  安防: 'SEC',
  停车管理: 'PARK',
  供电: 'POWER',
  弱电: 'WEAK',
};

const SYSTEM_LABEL: Record<string, string> = {
  ELEC: '配电回路',
  HVAC: '暖通管路',
  PLUMB: '给排水管路',
  FIRE: '消防联动回路',
  SEC: '安防弱电回路',
  PARK: '停车管理回路',
  POWER: '供电回路',
  WEAK: '弱电回路',
};

const TYPE_ALIASES: Array<[RegExp, string]> = [
  [/车位检测|停车检测|车位/, '车位检测终端'],
  [/箱式变电站|变电站/, '箱式变电站'],
  [/配电箱/, '配电箱'],
  [/配电柜/, '配电柜'],
  [/照明控制箱|照明控制/, '照明控制箱'],
  [/空调外机/, '空调外机'],
  [/空调机组/, '空调机组'],
  [/新风机组|新风/, '新风机组'],
  [/弱电箱/, '弱电箱'],
  [/排烟风机|排烟/, '排烟风机'],
  [/门禁控制器|门禁/, '门禁控制器'],
  [/报警主机/, '报警主机'],
  [/网络交换机|交换机/, '网络交换机'],
  [/控制柜/, '控制柜'],
  [/管理主机|主机/, '管理主机'],
  [/水泵/, '水泵'],
  [/热水器/, '热水器'],
  [/集热器/, '集热器'],
  [/水箱/, '水箱'],
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function joinCodes(codes: string[], limit = 6): string {
  if (codes.length <= limit) return codes.join('、');
  return `${codes.slice(0, limit).join('、')} 等 ${codes.length} 项`;
}

function dormBuildingCode(num: number): string {
  return `WSH-BIM-BLD-DORM-${String(num).padStart(2, '0')}`;
}

function dormLayerId(num: number): string {
  return num === 1 ? 'ifc-dorm' : `ifc-dorm-${String(num).padStart(2, '0')}`;
}

function normalizeDormText(text: string): number | null {
  const direct =
    text.match(/DORM\s*-?\s*(\d{1,2})/i) ??
    text.match(/宿舍(?:楼)?\s*(?:第)?\s*(\d{1,2})\s*(?:栋|号楼|号|#)?/i) ??
    text.match(/(\d{1,2})\s*(?:号|栋)\s*宿舍(?:楼)?/i);
  if (!direct) return null;
  const n = Number(direct[1]);
  return Number.isFinite(n) ? n : null;
}

function buildQuerySummary(spec: SemanticQuerySpec): string {
  const parts = [`target=${spec.target}`, `operation=${spec.operation}`];
  for (const [key, value] of Object.entries(spec.filters)) {
    if (value !== undefined && value !== null && value !== '') parts.push(`${key}=${String(value)}`);
  }
  if (spec.locate) parts.push('locate=true');
  return parts.join(' · ');
}

function baseAnswer(spec: SemanticQuerySpec, source: 'llm' | 'deterministic'): string {
  return `结构化查询：${buildQuerySummary(spec)}（${source === 'llm' ? 'LLM 输出经白名单校验' : '本地确定性解析'}）`;
}

// ---------------- LLM 约束与校验 ----------------

function buildLlmPrompt(registry: SemanticRegistry): string {
  const types = [...new Set(registry.devices.map((d) => d.type))];
  const categories = [...new Set(registry.devices.map((d) => d.category))];
  const systems = [...new Set(registry.systems.map((s) => s.system))];
  return JSON.stringify({
    instruction:
      '你是校园语义底板查询翻译器。只把用户问题翻译为一个 JSON QuerySpec，不得编造数据、不得输出解释文字。' +
      '只能使用白名单字段；无法映射时输出 {"reject":true}。building 只能取 buildings 里的编码或 WSH-BIM-BLD-DORM-01..20；' +
      'storey 取楼栋 storeys 中的名称（如 3F、8F（C区））；target/operation 只能取枚举。',
    schema: {
      schema: QUERY_SCHEMA,
      operation: ALLOWED_OPERATIONS,
      target: ALLOWED_TARGETS,
      filters: ALLOWED_FILTER_KEYS,
      locate: 'boolean',
      limit: 'integer 1-50',
    },
    enums: {
      models: ALLOWED_MODELS,
      status: ALLOWED_STATUS,
      deviceTypes: types,
      deviceCategories: categories,
      systems,
      buildings: registry.buildings.map((b) => ({ code: b.code, name: b.name, model: b.modelKey })),
      storeysByModel: registry.componentFiles.map((file) => {
        const b = registry.buildings.find((item) => item.componentNamespace === file.modelKey);
        return { model: file.modelKey, storeys: b?.storeys.map((s) => s.name) ?? [] };
      }),
    },
    codingScheme: registry.codingScheme.id,
    version: registry.version,
    limits: registry.limitations,
  });
}

export function validateSemanticQuerySpec(
  raw: unknown,
  registry: SemanticRegistry
): SemanticQuerySpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if ('reject' in obj && obj.reject) return null;
  if (obj.schema !== undefined && obj.schema !== QUERY_SCHEMA) return null;
  if (obj.schema === undefined) obj.schema = QUERY_SCHEMA;
  const operation = obj.operation;
  if (typeof operation !== 'string' || !(ALLOWED_OPERATIONS as readonly string[]).includes(operation)) {
    return null;
  }
  const target = obj.target;
  if (typeof target !== 'string' || !ALLOWED_TARGETS.includes(target as SemanticTarget)) return null;
  const rawFilters = obj.filters;
  if (!rawFilters || typeof rawFilters !== 'object' || Array.isArray(rawFilters)) return null;
  const filters: SemanticQueryFilters = {};
  for (const [key, value] of Object.entries(rawFilters as Record<string, unknown>)) {
    if (!ALLOWED_FILTER_KEYS.includes(key)) return null;
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value).trim();
    if (!text) continue;
    if (key === 'model' && !ALLOWED_MODELS.includes(text)) return null;
    if (key === 'status' && !ALLOWED_STATUS.includes(text)) return null;
    if (key === 'building') {
      const exists = registry.buildings.some((b) => b.code === text) ||
        registry.gisBuildings.some((b) => b.code === text) ||
        registry.gisFootprints.some((b) => b.code === text) ||
        registry.pois.some((b) => b.code === text) ||
        text === 'WSH-BIM-BLD-DORM' ||
        /^WSH-BIM-BLD-DORM-(0[1-9]|1\d|20)$/.test(text);
      if (!exists) return null;
    }
    if (key === 'code' && !/^WSH-[A-Za-z0-9-]+$/.test(text)) return null;
    if (key === 'layerId' && !/^[A-Za-z0-9-]+$/.test(text)) return null;
    if (key === 'term' && !COMPONENT_TERMS.some((rule) => rule.term === text)) return null;
    if (key === 'limit') {
      const n = Number(text);
      if (!Number.isInteger(n) || n < 1 || n > 50) return null;
    }
    (filters as Record<string, string>)[key] = text;
  }
  let limit: number | undefined;
  if (obj.limit !== undefined) {
    const n = Number(obj.limit);
    if (!Number.isInteger(n) || n < 1 || n > 50) return null;
    limit = n;
  }
  let locate = false;
  if (obj.locate !== undefined) {
    if (typeof obj.locate !== 'boolean') return null;
    locate = obj.locate;
  }
  const spec: SemanticQuerySpec = {
    schema: QUERY_SCHEMA,
    operation: operation as SemanticQuerySpec['operation'],
    target: target as SemanticTarget,
    filters,
    locate,
    limit,
  };
  return spec;
}

// ---------------- 本地确定性解析 ----------------

function detectBuildingScope(text: string): {
  mentioned: boolean;
  model?: 'A1' | 'A2' | 'A11' | 'DORM';
  building?: string;
  layerId?: string;
  invalidDorm?: number;
} {
  if (/A\s*-?\s*2(?![0-9])|文科综合楼/i.test(text)) {
    return { mentioned: true, model: 'A2', building: 'WSH-BIM-BLD-A2', layerId: 'a2' };
  }
  if (/A\s*-?\s*1(?![0-9])|文科教学楼|文教楼/i.test(text)) {
    return { mentioned: true, model: 'A1', building: 'WSH-BIM-BLD-A1', layerId: 'a1' };
  }
  if (/A\s*-?\s*11(?![0-9])|风雨操场/i.test(text)) {
    return { mentioned: true, model: 'A11', building: 'WSH-BIM-BLD-A11', layerId: 'a11' };
  }
  if (/宿舍|DORM/i.test(text)) {
    const num = normalizeDormText(text);
    if (num !== null) {
      if (num >= 1 && num <= 20) {
        return {
          mentioned: true,
          model: 'DORM',
          building: dormBuildingCode(num),
          layerId: dormLayerId(num),
        };
      }
      return { mentioned: true, model: 'DORM', invalidDorm: num };
    }
    return { mentioned: true, model: 'DORM' };
  }
  return { mentioned: false };
}

function detectComponentTerm(text: string): string | null {
  for (const rule of COMPONENT_TERMS) {
    if (rule.re.test(text)) return rule.term;
  }
  const ifc = text.match(/Ifc(Column|Beam|Wall|WallStandardCase|Door|Window|Slab|Stair|StairFlight|Railing|Roof|CurtainWall|Footing|Pile)/i);
  if (ifc) {
    const map: Record<string, string> = {
      column: '柱',
      beam: '梁',
      wall: '墙',
      wallstandardcase: '墙',
      door: '门',
      window: '窗',
      slab: '楼板',
      stair: '楼梯',
      stairflight: '楼梯',
      railing: '栏杆',
      roof: '屋顶',
      curtainwall: '幕墙',
      footing: '基础',
      pile: '基础',
    };
    return map[ifc[1].toLowerCase()] ?? null;
  }
  return null;
}

function detectStoreyToken(text: string): string | undefined {
  const zoneA = text.match(/([CD])区\s*(?:第)?\s*(\d{1,2})\s*(?:F|层)/i);
  if (zoneA) return `${Number(zoneA[2])}F（${zoneA[1].toUpperCase()}区）`;
  const zoneB = text.match(/(\d{1,2})\s*(?:F|层)\s*[（(]?\s*([CD])区\s*[）)]?/i);
  if (zoneB) return `${Number(zoneB[1])}F（${zoneB[2].toUpperCase()}区）`;
  if (/屋顶机房层|屋顶机房/.test(text)) return '屋顶机房层';
  if (/屋顶层|屋面层/.test(text)) return /屋面层/.test(text) ? '屋面层' : '屋顶层';
  const auxStruct = text.match(/结构\s*(\d{1,2})\s*F/i);
  if (auxStruct) return `结构${Number(auxStruct[1])}F`;
  for (const name of ['楼梯间屋面', '楼梯间顶', '基础顶', '基础底', '机房顶', '基础']) {
    if (text.includes(name)) return name;
  }
  const floor = parseFloor(text);
  if (floor === null) return undefined;
  if (floor === -1) return '-1F';
  if (floor < -1) return `${floor}F`;
  return `${floor}F`;
}

function detectRoomToken(text: string): string | undefined {
  const roomCode = text.match(/WSH-SEM-ROOM-[A-Za-z0-9-]+/i);
  if (roomCode) return roomCode[0].toUpperCase();
  const quadrant = text.match(/(西北|东北|西南|东南)(?:区|侧|角)?/);
  if (quadrant) return `${quadrant[1]}区`;
  const named = text.match(/([一二三四五六七八九十\d]{1,3}层)(西北|东北|西南|东南)/);
  if (named) return `${named[2]}区`;
  return undefined;
}

function detectPoi(text: string, registry: SemanticRegistry): SemanticPoi | null {
  const sorted = [...registry.pois].sort((a, b) => b.name.length - a.name.length);
  for (const poi of sorted) {
    if (poi.name.includes('A-1')) continue;
    // 「文科综合楼」是 A-2 楼栋，不能被子串「综合楼」的 POI 抢先命中
    if (poi.name === '综合楼' && /文科综合楼|A\s*-?\s*2/i.test(text)) continue;
    if (text.includes(poi.name)) return poi;
  }
  if (/综合楼/.test(text) && !/文科综合楼|A\s*-?\s*2/i.test(text)) {
    return registry.pois.find((p) => p.name === '综合楼') ?? null;
  }
  return null;
}

function detectDeviceType(text: string, registry: SemanticRegistry): string | undefined {
  for (const [re, type] of TYPE_ALIASES) {
    if (re.test(text) && registry.devices.some((d) => d.type === type)) return type;
  }
  const types = [...new Set(registry.devices.map((d) => d.type))].sort((a, b) => b.length - a.length);
  for (const type of types) {
    if (type.length >= 2 && text.includes(type)) return type;
  }
  return undefined;
}

function detectDeviceCategory(text: string, registry: SemanticRegistry): string | undefined {
  const categories = [...new Set(registry.devices.map((d) => d.category))].sort((a, b) => b.length - a.length);
  for (const category of categories) {
    if (text.includes(category)) return category;
  }
  return undefined;
}

function detectSystemFilter(text: string): string | undefined {
  if (/强电|配电|电气/.test(text)) return 'ELEC';
  if (/弱电/.test(text)) return 'WEAK';
  if (/供电/.test(text)) return 'POWER';
  if (/暖通|空调|新风|排烟/.test(text)) return 'HVAC';
  if (/给排水|给水|排水|水泵|水管/.test(text)) return 'PLUMB';
  if (/消防|排烟防火/.test(text)) return 'FIRE';
  if (/安防|门禁|视频监控/.test(text)) return 'SEC';
  if (/停车|车位/.test(text)) return 'PARK';
  return undefined;
}

function parseExplicitCode(text: string, registry: SemanticRegistry): SemanticQuerySpec | null {
  const match = text.match(/WSH-(?:BIM-(?:BLD|CMP)|GIS-(?:BLD|FP|POI)|SEM-(?:FLR|ROOM)|IOT-(?:DEV|CIR|PIPE))-[A-Za-z0-9-]+/i);
  if (!match) return null;
  const code = match[0].toUpperCase().replace(/-+$/, '');
  const isDescribe = /是什么|哪个|哪一|详情|属性|信息|介绍|属于|含义|编码/.test(text);
  const base: SemanticQuerySpec = {
    schema: QUERY_SCHEMA,
    operation: isDescribe ? 'describe' : 'find',
    target: 'component',
    filters: { code },
    locate: /定位|高亮|标出|带我去|看看/.test(text),
    limit: 8,
  };
  if (code.startsWith('WSH-BIM-CMP-')) {
    const modelMatch = code.match(/^WSH-BIM-CMP-(A1|A2|A11|DORM)-/);
    const model = modelMatch?.[1] as SemanticQuerySpec['filters']['model'];
    base.target = 'component';
    base.filters.model = model;
    if (model && model !== 'DORM') base.filters.building = `WSH-BIM-BLD-${model}`;
    if (model === 'DORM') base.filters.building = 'WSH-BIM-BLD-DORM';
    return base;
  }
  if (code.startsWith('WSH-IOT-DEV-')) {
    base.target = 'device';
    return base;
  }
  if (code.startsWith('WSH-IOT-CIR-')) {
    base.target = 'circuit';
    return base;
  }
  if (code.startsWith('WSH-IOT-PIPE-')) {
    base.target = 'pipeline';
    return base;
  }
  if (code.startsWith('WSH-SEM-FLR-')) {
    base.target = 'storey';
    return base;
  }
  if (code.startsWith('WSH-SEM-ROOM-')) {
    base.target = 'room';
    return base;
  }
  if (code.startsWith('WSH-GIS-POI-')) {
    base.target = 'poi';
    return base;
  }
  if (code.startsWith('WSH-GIS-FP-')) {
    base.target = 'gis_footprint';
    return base;
  }
  if (code.startsWith('WSH-GIS-BLD-')) {
    base.target = 'building';
    return base;
  }
  if (code.startsWith('WSH-BIM-BLD-')) {
    const storeyMatch = code.match(/-SL-([A-Z0-9-]+)$/);
    if (storeyMatch) {
      base.target = 'storey';
      return base;
    }
    base.target = 'building';
    const model = code.match(/^WSH-BIM-BLD-(A1|A2|A11|DORM)/)?.[1];
    if (model) base.filters.model = model as SemanticQuerySpec['filters']['model'];
    if (model === 'DORM') {
      const num = code.match(/DORM-(\d{2})$/)?.[1];
      if (num) base.filters.layerId = dormLayerId(Number(num));
    }
    return base;
  }
  void registry;
  return null;
}

export function parseSemanticQuery(text: string, registry: SemanticRegistry): SemanticQuerySpec | null {
  const raw = text.trim();
  if (!raw) return null;
  const normalized = raw.replace(/\s+/g, ' ');
  const locate = /定位|高亮|标出|带我去|看看|在哪|在哪里/.test(normalized);

  const explicit = parseExplicitCode(normalized, registry);
  if (explicit) return explicit;

  const scope = detectBuildingScope(normalized);
  const storey = detectStoreyToken(normalized);
  const room = detectRoomToken(normalized);
  const poi = detectPoi(normalized, registry);
  const deviceType = detectDeviceType(normalized, registry);
  const deviceCategory = detectDeviceCategory(normalized, registry);
  const status: SemanticQueryFilters['status'] = /告警|报警|超限|异常|alarm/i.test(normalized)
    ? 'alarm'
    : /离线|掉线|通信中断|offline/i.test(normalized)
      ? 'offline'
      : /正常|normal/i.test(normalized)
        ? 'normal'
        : undefined;
  const systemFilter = detectSystemFilter(normalized);
  const isCount = /几个|多少|几台|几根|几扇|几块|数量|统计|共多少/.test(normalized);
  const isList = /哪些|列出|清单|明细|有什么|有哪些|分布|所有|全部/.test(normalized);
  const isTopology = /拓扑|关系链|链路|证据链|结构关系/.test(normalized);
  const hasSystemWord = /回路|管线|管路|属于哪|连接到|连接哪|系统拓扑/.test(normalized) || isTopology;
  const hasDeviceWord =
    /设备|传感器|终端|台账|告警|离线|状态|主机|控制箱|控制柜|配电箱|配电柜|空调|新风|水泵|风机|机组|弱电箱|车位|停车|门禁|报警|热水器|集热器|交换机|水箱|变电站/.test(
      normalized
    ) || Boolean(deviceType);
  const hasRoomWord = /房间|区域|哪间|哪个房间|(?:西北|东北|西南|东南)(?:区|侧|角)?/.test(normalized);
  const componentTerm = detectComponentTerm(normalized);
  const hasComponentWord =
    Boolean(componentTerm) || /Ifc[A-Za-z]+/.test(normalized) || /构件/.test(normalized);
  const hasPoiWord = Boolean(poi);
  const hasGisWord = /GIS|体块|轮廓|总平面|地理|标注/i.test(normalized);
  const hasFloorWord = Boolean(storey) || /层|楼层|标高|地下/.test(normalized);
  const hasBuildingWord = scope.mentioned || Boolean(poi);

  const filters: SemanticQueryFilters = {};
  if (scope.model) filters.model = scope.model;
  if (scope.building) filters.building = scope.building;
  if (scope.layerId) filters.layerId = scope.layerId;
  if (scope.invalidDorm !== undefined) {
    filters.building = `WSH-BIM-BLD-DORM-${String(scope.invalidDorm).padStart(2, '0')}`;
  }
  if (storey) filters.storey = storey;
  if (room) filters.room = room;
  if (status) filters.status = status;

  let target: SemanticTarget | null = null;
  let traceSystem = false;

  if (hasDeviceWord) {
    target = 'device';
    if (deviceType) filters.type = deviceType;
    if (deviceCategory && !(systemFilter && hasSystemWord)) filters.category = deviceCategory;
    if (systemFilter && hasSystemWord) filters.system = systemFilter;
    if (/空调/.test(normalized) && !deviceType) filters.keyword = '空调';
    traceSystem = hasSystemWord || /拓扑|关系|链路/.test(normalized);
  } else if (hasSystemWord || (systemFilter && /回路|管|系统|拓扑|哪些|多少|几/.test(normalized))) {
    if (isTopology && storey && !/回路|管线|管路/.test(normalized)) {
      target = 'storey';
    } else {
      target =
        /管线|管路/.test(normalized) && !/回路/.test(normalized)
          ? 'pipeline'
          : /回路|配电|消防|安防|停车|供电|弱电/.test(normalized) && !/管线|管路/.test(normalized)
            ? 'circuit'
            : 'system';
      if (systemFilter) filters.system = systemFilter;
    }
  } else if (hasPoiWord) {
    target = 'poi';
    if (poi) filters.keyword = poi.name;
  } else if (hasRoomWord && !hasComponentWord) {
    target = 'room';
  } else if (hasComponentWord) {
    target = 'component';
    if (componentTerm) filters.term = componentTerm;
  } else if (hasFloorWord && (scope.mentioned || /楼层|标高|拓扑/.test(normalized))) {
    target = 'storey';
    if (isTopology) filters.keyword = undefined;
  } else if (hasGisWord) {
    target = /体块|轮廓|总平面/.test(normalized) ? 'gis_footprint' : 'building';
  } else if (/建筑|楼栋|楼宇/.test(normalized) && !hasFloorWord) {
    target = 'building';
  } else if (isTopology && hasBuildingWord) {
    target = 'storey';
  } else if (/存了哪些|有哪些数据|数据范围|语义底板|统一编码|编码规则/.test(normalized)) {
    target = 'building';
  }

  if (!target) return null;

  // 设备查询中提到 POI/其他建筑但未提 BIM 楼栋：作为范围限定保留，执行时给出未覆盖说明
  if (target === 'device' && !scope.building && !scope.model && poi) {
    filters.building = poi.code;
  }

  let operation: SemanticQuerySpec['operation'] = isCount
    ? 'count'
    : isList
      ? 'list'
      : /是什么|哪一|详情|属性|介绍|属于/.test(normalized)
        ? 'describe'
        : 'list';
  if (target === 'storey' && isTopology) operation = 'topology';
  if (target === 'storey' && !storey && !isCount && !isList) {
    operation = /拓扑/.test(normalized) ? 'topology' : 'list';
  }

  const limit =
    target === 'component' || target === 'device'
      ? isCount
        ? 6
        : 10
      : 12;

  return {
    schema: QUERY_SCHEMA,
    operation,
    target,
    filters,
    locate,
    limit,
    traceSystem,
  };
}

// ---------------- 执行与证据链 ----------------

function findBuildingsByFilters(registry: SemanticRegistry, filters: SemanticQueryFilters): SemanticBuilding[] {
  if (filters.code?.startsWith('WSH-BIM-BLD-')) {
    const exact = registry.buildings.filter((b) => b.code === filters.code);
    if (exact.length) return exact;
    const storeyMatch = filters.code.match(/^WSH-BIM-BLD-(A1|A2|A11|DORM)-/);
    if (storeyMatch) {
      if (storeyMatch[1] === 'DORM') return registry.buildings.filter((b) => b.modelKey === 'DORM').slice(0, 1);
      return registry.buildings.filter((b) => b.code === `WSH-BIM-BLD-${storeyMatch[1]}`);
    }
  }
  if (filters.building) {
    if (filters.building === 'WSH-BIM-BLD-DORM') {
      return filters.layerId
        ? registry.buildings.filter((b) => b.layerId === filters.layerId)
        : registry.buildings.filter((b) => b.modelKey === 'DORM').slice(0, 1);
    }
    const exact = registry.buildings.filter((b) => b.code === filters.building);
    if (exact.length) return exact;
    const dorm = filters.building.match(/^WSH-BIM-BLD-DORM-(\d{2})$/);
    if (dorm) {
      const num = Number(dorm[1]);
      return registry.buildings.filter((b) => b.layerId === dormLayerId(num));
    }
  }
  if (filters.layerId) return registry.buildings.filter((b) => b.layerId === filters.layerId);
  if (filters.model) {
    const list = registry.buildings.filter((b) => b.modelKey === filters.model);
    return filters.model === 'DORM' ? list.slice(0, 1) : list;
  }
  return [];
}

function resolveStoreyNames(
  building: SemanticBuilding,
  token: string | undefined
): { names: string[]; warning?: string; available: string } {
  const mainStoreys = building.storeys.filter((s) => !s.auxiliary);
  const auxStoreys = building.storeys.filter((s) => s.auxiliary);
  const available =
    mainStoreys.map((s) => s.name).join('、') +
    (auxStoreys.length
      ? `；另有 ${auxStoreys.length} 个辅助标高（${auxStoreys.slice(0, 5).map((s) => s.name).join('、')} 等）`
      : '');
  if (!token) return { names: [], available };
  const exactByCode = building.storeys.find((s) => s.code.toUpperCase() === token.toUpperCase());
  if (exactByCode) return { names: [exactByCode.name], available };
  const exactByName = building.storeys.find((s) => s.name === token);
  if (exactByName) return { names: [exactByName.name], available };
  const zone = token.match(/^(\d{1,2})F（([CD])区）$/);
  if (zone) {
    const name = `${Number(zone[1])}F（${zone[2]}区）`;
    if (building.storeys.some((s) => s.name === name)) return { names: [name], available };
    return { names: [], warning: `楼栋 ${building.code} 无楼层 ${name}（可用：${available}）`, available };
  }
  const plain = token.match(/^(\d{1,2})F$/);
  if (plain) {
    const n = Number(plain[1]);
    if (building.storeys.some((s) => s.name === `${n}F`)) return { names: [`${n}F`], available };
    const zoned = building.storeys.filter((s) => s.name.startsWith(`${n}F`));
    if (zoned.length) {
      return {
        names: zoned.map((s) => s.name),
        warning:
          zoned.length > 1
            ? `楼栋 ${building.code} 的 ${n}F 分为 ${zoned.map((s) => s.name).join(' / ')}，已按两区合并统计`
            : undefined,
        available,
      };
    }
  }
  if (token === '-1F' || token === 'B1') {
    if (building.storeys.some((s) => s.name === '-1F')) return { names: ['-1F'], available };
  }
  const fuzzy = building.storeys.filter((s) => s.name.includes(token)).map((s) => s.name);
  if (fuzzy.length) return { names: fuzzy, available };
  return { names: [], warning: `楼栋 ${building.code} 无楼层「${token}」（可用：${available}）`, available };
}

function deviceScopeFor(
  registry: SemanticRegistry,
  filters: SemanticQueryFilters
): { buildingIds: string[]; uncovered: string[] } {
  const covered = new Map<string, string>();
  for (const d of registry.devices) {
    if (d.buildingCode && !covered.has(d.buildingCode)) covered.set(d.buildingCode, d.buildingId);
  }
  if (filters.code?.startsWith('WSH-IOT-DEV-')) return { buildingIds: [...new Set(covered.values())], uncovered: [] };
  if (filters.building) {
    if (covered.has(filters.building)) return { buildingIds: [covered.get(filters.building)!], uncovered: [] };
    if (filters.building === 'WSH-BIM-BLD-DORM') {
      const ids = [...new Set(registry.devices.filter((d) => d.buildingId === 'DORM01').map((d) => d.buildingId))];
      return { buildingIds: ids, uncovered: [] };
    }
    const dorm = filters.building.match(/^WSH-BIM-BLD-DORM-(\d{2})$/);
    if (dorm) {
      const code = dormBuildingCode(Number(dorm[1]));
      return { buildingIds: covered.has(code) ? [covered.get(code)!] : [], uncovered: covered.has(code) ? [] : [code] };
    }
    return { buildingIds: [], uncovered: [filters.building] };
  }
  if (filters.layerId) {
    const b = registry.buildings.find((item) => item.layerId === filters.layerId);
    if (b && covered.has(b.code)) return { buildingIds: [covered.get(b.code)!], uncovered: [] };
    return { buildingIds: [], uncovered: b ? [b.code] : [filters.layerId] };
  }
  if (filters.model) {
    const codes = registry.buildings.filter((b) => b.modelKey === filters.model).map((b) => b.code);
    const ids = [...new Set(codes.map((c) => covered.get(c)).filter((v): v is string => Boolean(v)))];
    if (ids.length) return { buildingIds: ids, uncovered: [] };
    return { buildingIds: [], uncovered: codes.slice(0, 2) };
  }
  return { buildingIds: [...new Set(covered.values())], uncovered: [] };
}

function coverageText(registry: SemanticRegistry, uncovered: string[]): string {
  const coveredCodes = [...new Set(registry.devices.map((d) => d.buildingCode).filter(Boolean))];
  const names = uncovered
    .map((code) => {
      const poi = registry.pois.find((p) => p.code === code);
      const b = registry.buildings.find((item) => item.code === code) ?? registry.gisBuildings.find((item) => item.code === code);
      return `${b?.name ?? poi?.name ?? code}（${code}）`;
    })
    .join('、');
  return `设备台账当前仅覆盖 ${coveredCodes.join('、')}（B01 与 DORM01 共 ${registry.devices.length} 台演示设备）；${names || '该范围'} 未接入设备台账，无法给出设备编码/状态，未编造结果。`;
}

function describeDeviceChain(
  registry: SemanticRegistry,
  device: SemanticDevice
): { text: string; systemCodes: string[]; componentCode: string | null } {
  const systems = registry.systems.filter((s) => s.deviceCodes.includes(device.code));
  const sysText = systems.length
    ? systems.map((s) => `${s.code}（${s.systemLabel}，provenance=${s.provenance}）`).join('、')
    : '未归入任何回路/管线（语义底板未生成该设备的系统分组）';
  const componentText = device.componentCode
    ? `${device.componentCode}${device.componentNodeName ? `（nodeName=${device.componentNodeName}）` : ''}`
    : device.componentNodeName
      ? `无可靠挂载编码（componentNodeName=${device.componentNodeName} 未在当前 IFC 构件索引中匹配）`
      : '未挂载到具体 BIM 构件';
  const roomText = device.roomCode
    ? `${device.roomCode}（${device.roomName}，四象限近似）`
    : '未关联房间';
  return {
    text: `楼层 ${device.floorCode ?? '—'}${device.floorName ? `（${device.floorName}）` : ''}｜房间 ${roomText}｜挂载构件 ${componentText}｜系统 ${sysText}`,
    systemCodes: systems.map((s) => s.code),
    componentCode: device.componentCode,
  };
}

interface ExecOutcome {
  total: number;
  items: SemanticEvidence[];
  evidence: string[];
  answer: string;
  warnings: string[];
  locate?: SemanticLocateTarget;
  focus?: { x: number; y: number; height: number };
}

function emptyOutcome(answer: string, warnings: string[] = []): ExecOutcome {
  return { total: 0, items: [], evidence: [], answer, warnings };
}

function evidenceMeta(registry: SemanticRegistry, spec: SemanticQuerySpec, total: number, evidenceCount: number): string {
  return `语义底板 v${registry.version} · ${registry.codingScheme.id} · ${TARGET_LABEL[spec.target]}查询 · 命中 ${total} 条 · 证据 ${evidenceCount} 条`;
}

async function executeBuilding(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry } = bp;
  const f = spec.filters;
  const ids = f.code ?? (f.building && !f.building.startsWith('WSH-BIM-BLD-') ? f.building : undefined);
  if (ids) {
    const gis = registry.gisBuildings.filter((b) => b.code === ids);
    if (gis.length) {
      const items: SemanticEvidence[] = gis.map((g) => ({
        code: g.code,
        kind: 'gis-building',
        label: `${g.name}｜${g.type ?? '—'}｜层数 ${g.floors ?? '—'}｜面积 ${g.area ?? '—'}㎡`,
        source: 'manifest.json buildings',
        provenance: g.provenance,
        detail: g.sameAs.length ? `sameAs: ${g.sameAs.join('、')}` : undefined,
      }));
      return {
        total: items.length,
        items,
        evidence: gis.flatMap((g) => [`${g.code} —sameAs→ ${g.sameAs.join('、') || '（暂无 BIM 同物关联）'}`, `来源：${g.provenance}`]),
        answer: `GIS 楼栋 ${gis[0].code}（${gis[0].name}）\n· ${gis[0].code} ${gis[0].name}｜类型 ${gis[0].type ?? '—'}｜层数 ${gis[0].floors ?? '—'}｜高度 ${gis[0].height ?? '—'} m｜面积 ${gis[0].area ?? '—'} ㎡\n同物关联：${gis[0].sameAs.length ? `${gis[0].code} —sameAs→ ${gis[0].sameAs.join('、')}` : '暂无 BIM 同物关联'}\n数据来源：${gis[0].provenance}`,
        warnings: [],
      };
    }
    const fps = registry.gisFootprints.filter((b) => b.code === ids);
    if (fps.length) {
      const fp = fps[0];
      return {
        total: 1,
        items: [{ code: fp.code, kind: 'gis-footprint', label: `${fp.name}｜${fp.area ?? '—'}㎡｜${fp.levels ?? '—'} 层`, source: 'campus-buildings.geojson', provenance: fp.provenance }],
        evidence: [`${fp.code} 来源：${fp.provenance}`],
        answer: `GIS 总平面体块 ${fp.code}（${fp.name}）：面积 ${fp.area ?? '—'} ㎡，宽 ${fp.width ?? '—'} m，高 ${fp.height ?? '—'} m，层数 ${fp.levels ?? '—'}。\n数据来源：${fp.provenance}`,
        warnings: [],
      };
    }
    const pois = registry.pois.filter((p) => p.code === ids);
    if (pois.length) {
      const p = pois[0];
      return {
        total: 1,
        items: [{ code: p.code, kind: 'gis-poi', label: `${p.name}｜${p.category}｜(${p.x}, ${p.y})`, source: 'campusPlan.ts POIS', provenance: p.provenance }],
        evidence: [`${p.code} 来源：${p.provenance}`],
        answer: `GIS 标注 POI ${p.code}（${p.name}）：类别 ${p.category}，校园局部坐标 (${p.x}, ${p.y}) m。\n数据来源：${p.provenance}`,
        warnings: [],
        locate: spec.locate ? { kind: 'poi', x: p.x, y: p.y, label: `${p.code} ${p.name}` } : undefined,
      };
    }
  }

  const list = findBuildingsByFilters(registry, f);
  if (!list.length) {
    const wanted = f.building ?? f.model ?? f.code ?? '未指定楼栋';
    const available = registry.buildings.map((b) => `${b.code}（${b.name}）`).slice(0, 26);
    return emptyOutcome(
      `语义底板中没有找到楼栋范围「${wanted}」。当前楼栋：${available.join('、')}。未编造结果。`,
      [f.building ? `楼栋 ${f.building} 不存在于注册表` : '未指定楼栋']
    );
  }
  const items: SemanticEvidence[] = [];
  const lines: string[] = [];
  for (const b of list) {
    const mainStoreys = b.storeys.filter((s) => !s.auxiliary);
    const auxCount = b.storeys.length - mainStoreys.length;
    items.push({
      code: b.code,
      kind: 'bim-building',
      label: `${b.name}｜构件 ${b.componentCount} 个｜主楼层 ${mainStoreys.length} 层${auxCount ? ` + 辅助标高 ${auxCount} 个` : ''}`,
      source: 'semantic/registry.json + components JSON',
      provenance: 'IFC2X3 构件索引 / manifest.json modelLayers',
      detail: `layerId=${b.layerId}｜componentNamespace=${b.componentNamespace}`,
    });
    lines.push(
      `· ${b.code} ${b.name}｜模型 ${b.modelKey}（图层 ${b.layerId}）｜构件 ${b.componentCount} 个｜主楼层 ${mainStoreys.length} 层（${mainStoreys.map((s) => s.name).join('、')}）${auxCount ? `｜另有 ${auxCount} 个辅助标高（基础/结构层，编码含 -SL-AUX-）` : ''}`
    );
  }
  const evidence = list.map(
    (b) => `${b.code} —hasStorey→ ${b.storeys.map((s) => s.code).join('、')}`
  );
  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：命中 ${list.length} 个 BIM 楼栋（构件编码命名空间 ${list.map((b) => `WSH-BIM-CMP-${b.componentNamespace}-*`).join('、')}）。`,
    ...lines,
    list.length === 20 || list.some((b) => b.modelKey === 'DORM')
      ? '说明：19 栋宿舍楼共用同一套 IFC 构件类型（WSH-BIM-CMP-DORM-*），实例通过 WSH-BIM-BLD-DORM-01…20（不含 07）区分。'
      : '',
    `证据：${evidence.join('；')}`,
  ]
    .filter(Boolean)
    .join('\n');
  const first = list[0];
  return {
    total: list.length,
    items,
    evidence,
    answer,
    warnings: [],
    locate: spec.locate
      ? { kind: 'building', layerId: first.layerId, local: first.local, label: `${first.code} ${first.name}` }
      : undefined,
    focus: spec.locate && first.local ? { x: first.local.x, y: first.local.y, height: 30 } : undefined,
  };
}

async function executeStorey(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry, topology } = bp;
  const f = spec.filters;

  // 显式语义楼层编码 WSH-SEM-FLR-...
  if (f.code?.startsWith('WSH-SEM-FLR-')) {
    const floor = registry.floors.find((item) => item.code === f.code);
    if (!floor) {
      return emptyOutcome(`语义底板中未找到楼层编码 ${f.code}。当前已接入演示楼层：${registry.floors.map((x) => x.code).join('、')}。未编造结果。`);
    }
    const bimStoreyCode = floor.sameAsBimStoreyCode;
    let bimDetail = '';
    if (bimStoreyCode) {
      const b = registry.buildings.find((item) => item.storeys.some((s) => s.code === bimStoreyCode));
      const s = b?.storeys.find((item) => item.code === bimStoreyCode);
      if (b && s) bimDetail = `；同属 BIM 楼层 ${s.code}（${b.name} ${s.name}，构件 ${s.componentCount ?? '—'} 个）`;
    }
    const roomCount = registry.rooms.filter((r) => r.floorCode === floor.code).length;
    const deviceCount = registry.devices.filter((d) => d.floorId === floor.sourceId).length;
    const answer = [
      baseAnswer(spec, 'deterministic'),
      `结果：${floor.code} = ${floor.buildingCode} ${floor.name}（storey=${floor.storey}，level=${floor.level}）${bimDetail}。`,
      `关联：房间 ${roomCount} 个（四象限近似）｜演示设备 ${deviceCount} 台。`,
      `证据：${floor.code} —sameAs→ ${bimStoreyCode ?? '（无 BIM 楼层对齐）'}；来源：${floor.provenance}`,
    ].join('\n');
    return {
      total: 1,
      items: [{ code: floor.code, kind: 'semantic-floor', label: `${floor.name}`, source: 'semantic/registry.json', provenance: floor.provenance, detail: `sameAsBimStoreyCode=${bimStoreyCode ?? '—'}` }],
      evidence: [`${floor.code} —sameAs→ ${bimStoreyCode ?? '—'}`],
      answer,
      warnings: [],
    };
  }

  // 显式 BIM 楼层编码 WSH-BIM-BLD-*-SL-*
  if (f.code?.startsWith('WSH-BIM-BLD-') && f.code.includes('-SL-')) {
    for (const b of registry.buildings) {
      const s = b.storeys.find((item) => item.code === f.code);
      if (!s) continue;
      const answer = [
        baseAnswer(spec, 'deterministic'),
        `结果：${s.code} = ${b.name} ${s.name}（标高 ${s.elevation ?? '—'} m，构件 ${s.componentCount ?? 0} 个）。`,
        `证据：${b.code} —hasStorey→ ${s.code}；构件明细见 semantic/components/${b.componentNamespace}.json 中 storeyCode=${s.code} 的记录。`,
      ].join('\n');
      return {
        total: 1,
        items: [{
          code: s.code,
          kind: 'bim-storey',
          label: `${b.name} ${s.name}｜构件 ${s.componentCount ?? 0} 个`,
          source: `semantic/components/${b.componentNamespace}.json`,
          provenance: 'IFC 构件索引楼层分组',
        }],
        evidence: [`${b.code} —hasStorey→ ${s.code}`, `${s.code} —hasComponent→ ${s.componentCount ?? 0} 个构件`],
        answer,
        warnings: [],
        locate: spec.locate ? { kind: 'building', layerId: b.layerId, local: b.local, label: `${b.code} ${b.name}` } : undefined,
      };
    }
    return emptyOutcome(`语义底板中未找到 BIM 楼层编码 ${f.code}。未编造结果。`);
  }

  const list = findBuildingsByFilters(registry, f);
  if (!list.length) {
    return emptyOutcome('请指定楼栋范围（A-1 / A-2 / A-11 / 宿舍楼01-20）后再查询楼层或楼层拓扑；语义底板未编造楼层。', ['未指定楼栋']);
  }

  const items: SemanticEvidence[] = [];
  const lines: string[] = [];
  const evidence: string[] = [];
  const warnings: string[] = [];
  let total = 0;
  let locate: SemanticLocateTarget | undefined;

  for (const b of list) {
    const resolved = resolveStoreyNames(b, f.storey);
    if (resolved.warning) warnings.push(resolved.warning);
    const mainStoreys = b.storeys.filter((s) => !s.auxiliary);
    const auxCount = b.storeys.length - mainStoreys.length;
    const defaultStoreys = spec.operation === 'topology' ? b.storeys : mainStoreys;
    const storeys = resolved.names.length
      ? b.storeys.filter((s) => resolved.names.includes(s.name))
      : defaultStoreys;
    if (!resolved.names.length && auxCount && spec.operation !== 'topology') {
      warnings.push(`该楼栋另有 ${auxCount} 个辅助标高（基础/结构层，如 结构1F~5F、基础顶，编码含 -SL-AUX-），可在问题中直接写标高名查询。`);
    }
    if (!storeys.length) {
      lines.push(`· ${b.code} ${b.name} 未匹配楼层「${f.storey ?? '—'}」（可用：${resolved.available}）`);
      continue;
    }
    if (spec.operation === 'topology') {
      const scopeText = storeys.length === 1 ? `楼层 ${storeys[0].name}` : `${storeys.length} 个楼层`;
      // 读取与演示楼层对齐关系
      const floorMatches = registry.floors.filter((floor) =>
        storeys.some((s) => s.code === floor.sameAsBimStoreyCode)
      );
      const floorIds = new Set(floorMatches.map((x) => x.sourceId));
      const rooms = registry.rooms.filter((r) => r.floorId && floorIds.has(r.floorId));
      const devices = registry.devices.filter((d) => d.floorId && floorIds.has(d.floorId));
      const systemCodes = new Set<string>();
      for (const link of topology.deviceSystemLinks) {
        if (devices.some((d) => d.code === link.device)) systemCodes.add(link.system);
      }
      const compTotal = storeys.reduce((sum, s) => sum + (s.componentCount ?? 0), 0);
      const sampleComp = (storeys[0].componentCount ?? 0) > 0 ? `WSH-BIM-CMP-${b.componentNamespace}-*` : '—';
      items.push({
        code: storeys[0].code,
        kind: 'bim-storey',
        label: `${b.name} ${storeys.map((s) => s.name).join('/')}`,
        source: 'semantic/topology.json',
        provenance: 'BIM 构件索引 + devices.json（演示设备） + derived:demo-grouped 系统',
        detail: `构件 ${compTotal}｜房间 ${rooms.length}｜设备 ${devices.length}｜系统 ${systemCodes.size}`,
      });
      total += 1;
      lines.push(
        `· 拓扑链（${b.code} ${b.name} ${scopeText}）：` +
          `楼栋 ${b.code} → 楼层 ${storeys.map((s) => `${s.name}(${s.code})`).join(' / ')} → 构件 ${compTotal} 个（编码前缀 ${sampleComp}，逐构件编码见 semantic/components/${b.componentNamespace}.json）` +
          (floorMatches.length
            ? ` → 演示楼层 ${floorMatches.map((x) => x.code).join('、')}（sameAs BIM 楼层）→ 房间 ${rooms.length} 个 → 设备 ${devices.length} 台（${joinCodes(devices.map((d) => d.code), 4)}）→ 回路/管线 ${systemCodes.size} 个（${joinCodes([...systemCodes], 4)}，provenance=derived:demo-grouped）`
            : `；该楼层暂无演示设备楼层对齐（设备台账仅覆盖 B01/DORM01）。`)
      );
      lines.push(
        `  示例构件编码：${sampleComp}｜示例设备编码：${joinCodes(devices.map((d) => d.code), 3)}｜示例系统编码：${joinCodes([...systemCodes], 3)}`
      );
      evidence.push(
        `${b.code} —hasStorey→ ${storeys.map((s) => s.code).join('、')}`,
        ...storeys.map((s) => `${s.code} —hasComponent→ ${s.componentCount ?? 0} 个构件（components/${b.componentNamespace}.json 的 storeyCode 边，初始编码示例 ${sampleComp}）`),
        ...floorMatches.map((x) => `${x.code} —sameAs→ ${x.sameAsBimStoreyCode}`),
        ...(devices.length ? [`设备样例：${devices.slice(0, 3).map((d) => `${d.code} —mountedOn→ ${d.componentCode ?? '无可靠挂载'}`).join('；')}`] : [])
      );
      if (devices.length) {
        warnings.push('设备—回路/管线为 derived:demo-grouped 演示推导；房间为四象限近似，未从 IFC 提取逐构件房间归属。');
      }
      if (spec.locate && !locate) {
        locate = { kind: 'building', layerId: b.layerId, local: b.local, label: `${b.code} ${b.name}` };
      }
      continue;
    }
    for (const s of storeys) {
      total += 1;
      items.push({
        code: s.code,
        kind: 'bim-storey',
        label: `${b.name} ${s.name}${s.elevation !== null ? `（${s.elevation} m）` : ''}｜构件 ${s.componentCount ?? 0} 个`,
        source: `semantic/components/${b.componentNamespace}.json`,
        provenance: 'IFC 构件索引楼层分组',
      });
      evidence.push(`${b.code} —hasStorey→ ${s.code}`);
      lines.push(`· ${s.code} ${s.name}｜标高 ${s.elevation ?? '—'} m｜构件 ${s.componentCount ?? 0} 个`);
    }
    if (spec.locate && !locate) {
      locate = { kind: 'building', layerId: b.layerId, local: b.local, label: `${b.code} ${b.name}` };
    }
  }

  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：命中 ${total} 个楼层（BIM 楼层编码 WSH-BIM-BLD-*-SL-*）。`,
    ...lines,
    evidence.length ? `证据：${evidence.slice(0, 6).join('；')}` : '',
    ...warnings.map((w) => `提示：${w}`),
  ]
    .filter(Boolean)
    .join('\n');
  return { total, items, evidence, answer, warnings, locate };
}

function matchComponentRule(record: SemanticComponentRecord, term: string): boolean {
  const rule = COMPONENT_TERMS.find((r) => r.term === term);
  if (!rule) return true;
  const type = (record.ifcType ?? '').toLowerCase();
  const name = `${record.name ?? ''} ${record.category ?? ''}`;
  if (rule.types.some((t) => type === t.toLowerCase() || type.includes(t.toLowerCase()))) return true;
  if (rule.types.length === 0) return true;
  return rule.keywords.some((k) => name.includes(k));
}

async function executeComponent(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry } = bp;
  const f = spec.filters;
  type ModelKey = 'A1' | 'A2' | 'A11' | 'DORM';
  let modelKey: ModelKey | undefined = f.model as ModelKey | undefined;
  let selectedBuilding: SemanticBuilding | undefined;
  const byFilters = findBuildingsByFilters(registry, f);
  if (byFilters.length) {
    selectedBuilding = byFilters[0];
    if (!modelKey) modelKey = selectedBuilding.componentNamespace as ModelKey;
  }
  if (f.code?.startsWith('WSH-BIM-CMP-')) {
    const m = f.code.match(/^WSH-BIM-CMP-(A1|A2|A11|DORM)-/);
    if (m) modelKey = m[1] as ModelKey;
  }
  if (!modelKey) {
    return emptyOutcome(
      `未指定楼栋，无法确定构件索引范围。请在问题中带上 A-1 / A-2 / A-11 / 宿舍楼01-20，或直接给出构件编码（如 WSH-BIM-CMP-A1-00001）。未编造结果。`,
      ['未指定楼栋']
    );
  }
  const info = registry.componentFiles.find((x) => x.modelKey === modelKey);
  if (!info) {
    return emptyOutcome(`语义底板没有模型 ${modelKey} 的构件文件。`, [`未知模型 ${modelKey}`]);
  }
  let file;
  try {
    file = await bp.loadComponents(modelKey);
  } catch (error) {
    return emptyOutcome(`构件语义索引 /data/semantic/components/${modelKey}.json 加载失败：${error instanceof Error ? error.message : String(error)}`, ['构件索引加载失败']);
  }
  const canonicalBuilding = registry.buildings.find((b) => b.componentNamespace === modelKey);
  const storeys = canonicalBuilding?.storeys ?? file.storeys;

  let storeyNames: string[] = [];
  let storeyWarning: string | undefined;
  if (f.storey) {
    const resolved = resolveStoreyNames(
      {
        ...(selectedBuilding ?? canonicalBuilding ?? ({} as SemanticBuilding)),
        storeys,
      } as SemanticBuilding,
      f.storey
    );
    storeyNames = resolved.names;
    storeyWarning = resolved.warning;
    if (!storeyNames.length) {
      return emptyOutcome(
        `${resolved.warning ?? `未找到楼层「${f.storey}」`}。未匹配到构件，未编造结果。`,
        [resolved.warning ?? `楼层 ${f.storey} 未匹配`]
      );
    }
  }

  const term = f.term;
  let records = file.components;
  if (f.code) records = records.filter((r) => r.code === f.code);
  if (storeyNames.length) records = records.filter((r) => r.storey && storeyNames.includes(r.storey));
  if (term) records = records.filter((r) => matchComponentRule(r, term));
  if (f.keyword) {
    const kw = f.keyword.toLowerCase();
    records = records.filter((r) =>
      `${r.name} ${r.ifcType} ${r.category ?? ''} ${r.nodeName} ${r.globalId ?? ''}`.toLowerCase().includes(kw)
    );
  }
  // 主楼层分组无该类结构构件时，回退匹配同名辅助结构层（如 3F → 结构3F 的柱/梁/板），并显式标注
  let auxAlias: string | undefined;
  if (records.length === 0 && term && storeyNames.length === 1 && !f.code) {
    const plain = storeyNames[0].match(/^(\d{1,2})F$/);
    const auxName = plain ? `结构${Number(plain[1])}F` : '';
    if (auxName && storeys.some((s) => s.name === auxName)) {
      const auxRecords = file.components
        .filter((r) => r.storey === auxName)
        .filter((r) => matchComponentRule(r, term))
        .filter((r) => {
          if (!f.keyword) return true;
          const kw = f.keyword.toLowerCase();
          return `${r.name} ${r.ifcType} ${r.category ?? ''} ${r.nodeName} ${r.globalId ?? ''}`.toLowerCase().includes(kw);
        });
      if (auxRecords.length) {
        records = auxRecords;
        auxAlias = auxName;
      }
    }
  }
  const layerId = selectedBuilding?.layerId ?? file.layerIds[0];
  const buildingLabel = selectedBuilding
    ? `${selectedBuilding.code} ${selectedBuilding.name}`
    : modelKey === 'DORM'
      ? '宿舍楼（共享类型 WSH-BIM-BLD-DORM）'
      : `WSH-BIM-BLD-${modelKey}`;
  const total = records.length;
  let auxHint = '';
  if (total === 0 && storeyNames.length === 1 && !f.code) {
    const plain = storeyNames[0].match(/^(\d{1,2})F$/);
    const auxName = plain ? `结构${Number(plain[1])}F` : '';
    if (auxName && storeys.some((s) => s.name === auxName)) {
      const auxMatches = file.components
        .filter((r) => r.storey === auxName)
        .filter((r) => (!term || matchComponentRule(r, term)))
        .filter((r) => {
          if (!f.keyword) return true;
          const kw = f.keyword.toLowerCase();
          return `${r.name} ${r.ifcType} ${r.nodeName}`.toLowerCase().includes(kw);
        });
      if (auxMatches.length) {
        auxHint = `未找到匹配，但辅助结构层「${auxName}」另有 ${auxMatches.length} 个${term ?? '构件'}（示例编码 ${auxMatches[0].code}，${auxMatches[0].ifcType}）。可改问「${buildingLabel.split(' ')[0]} ${auxName} 有哪些${term ?? '构件'}」查询。`;
      }
    }
  }
  if (auxHint) {
    return emptyOutcome(
      [
        baseAnswer(spec, 'deterministic'),
        `结果：${buildingLabel} ${storeyNames.join('/')}${term ? ` ${term}` : ''} 主楼层分组 0 条。`,
        auxHint,
      ].join('\n'),
      [`主楼层 ${storeyNames.join('/')} 无匹配，存在辅助结构层同名构件`]
    );
  }
  const limit = Math.min(spec.limit ?? 8, 20);
  const sample = records.slice(0, limit);

  const items: SemanticEvidence[] = sample.map((r) => ({
    code: r.code,
    kind: 'bim-component',
    label: `${r.name || '(未命名)'}｜${r.ifcType || 'IfcProduct'}｜楼层 ${r.storey ?? '—'}`,
    source: `/data/semantic/components/${modelKey}.json`,
    provenance: `IFC 构件索引；nodeName=${r.nodeName}；GlobalId=${r.globalId ?? '—'}`,
    detail: `storeyCode=${r.storeyCode ?? '—'}｜triangles=${r.triangles}`,
  }));
  const evidence = sample.slice(0, 5).map(
    (r) => `${r.code} —hasStorey→ ${r.storeyCode ?? '—'}（nodeName=${r.nodeName}，GlobalId=${r.globalId ?? '—'}）`
  );

  if (total === 0) {
    const filterText = [
      `楼栋 ${buildingLabel}`,
      f.storey ? `楼层 ${f.storey}` : '',
      term ? `类别 ${term}` : '',
      f.keyword ? `关键字 ${f.keyword}` : '',
      f.code ? `编码 ${f.code}` : '',
    ]
      .filter(Boolean)
      .join('、');
    return emptyOutcome(
      [
        baseAnswer(spec, 'deterministic'),
        `结果：在 ${filterText} 下未匹配到任何构件（0 条）。`,
        `可用楼层：${storeys.map((s) => s.name).join('、')}；构件索引文件 semantic/components/${modelKey}.json 共 ${file.componentCount} 条。未编造构件编码。`,
      ].join('\n'),
      storeyWarning ? [storeyWarning] : ['构件过滤无命中']
    );
  }

  const lines: string[] = [];
  if (f.code && total === 1) {
    const r = sample[0];
    lines.push(
      `· ${r.code} ${r.name || '(未命名)'}｜类型 ${r.ifcType}｜楼层 ${r.storey}（${r.storeyCode}）｜GlobalId ${r.globalId ?? '—'}｜nodeName ${r.nodeName}｜三角面 ${r.triangles}`
    );
  } else {
    for (const r of sample) {
      lines.push(`· ${r.code}｜${r.name || '(未命名)'}｜${r.ifcType}｜楼层 ${r.storey ?? '—'}（${r.storeyCode ?? '—'}）`);
    }
  }
  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：${buildingLabel}${storeyNames.length ? ` ${storeyNames.join('/')}` : ''}${term ? ` ${term}` : ''}${f.keyword ? `（${f.keyword}）` : ''}${auxAlias ? `（已回退至辅助结构层「${auxAlias}」）` : ''} 共 ${total} 个构件。`,
    `匹配构件编码（前 ${sample.length} / 共 ${total}）：`,
    ...lines,
    `证据链：${evidence.join('；')}`,
    `数据口径：构件编码由语义底板 ${registry.version} 固化，nodeName / GlobalId 用于回溯 IFC 构件；${modelKey === 'DORM' ? '宿舍楼 19 栋共用该构件类型编码。' : `来源 semantic/components/${modelKey}.json`}`,
    auxAlias
      ? `提示：主楼层 ${storeyNames.join('/')} 分组没有${term ?? '该'}类构件，已按 IFC 构件所属辅助结构层「${auxAlias}」匹配（storeyCode 保留 -SL-AUX- 编码，可追溯）。`
      : storeyWarning
        ? `提示：${storeyWarning}`
        : '',
  ]
    .filter(Boolean)
    .join('\n');

  const locate: SemanticLocateTarget | undefined =
    spec.locate && total > 0
      ? {
          kind: 'component',
          layerId,
          nodeNames: sample.slice(0, 40).map((r) => r.nodeName),
          label: `${buildingLabel} ${storeyNames.join('/')} ${term ?? ''} 共 ${Math.min(total, 40)} 个构件`.trim(),
        }
      : undefined;

  return {
    total,
    items,
    evidence,
    answer,
    warnings: auxAlias
      ? [`按辅助结构层「${auxAlias}」回退匹配`]
      : storeyWarning
        ? [storeyWarning]
        : [],
    locate,
  };
}

function resolveDeviceFloors(
  registry: SemanticRegistry,
  buildingIds: string[],
  token: string | undefined
): { floorIds: string[] | null; warning?: string } {
  const floors = registry.floors.filter((f) => buildingIds.includes(f.buildingId));
  if (!floors.length) return { floorIds: [] };
  if (!token) return { floorIds: null };
  const zone = token.match(/^(\d{1,2})F（([CD])区）$/);
  if (zone) {
    return {
      floorIds: [],
      warning: `演示楼层（${floors.map((x) => x.name).join('、')}）未做 ${zone[2]} 区划分，无法按 ${token} 过滤设备；未编造结果。`,
    };
  }
  const fm = token.match(/^-?(\d{1,2})F$/);
  const level = fm ? Number(token.replace('F', '')) : null;
  const matched = floors.filter((f) => {
    if (level !== null && f.level === level) return true;
    return f.storey === token || f.name === token || f.sourceId.endsWith(token);
  });
  if (!matched.length) {
    return {
      floorIds: [],
      warning: `演示楼层无「${token}」（可用：${floors.map((x) => x.name).join('、')}）；未编造结果。`,
    };
  }
  return { floorIds: matched.map((f) => f.sourceId) };
}

async function executeDevice(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry, topology } = bp;
  const f = spec.filters;
  let devices: SemanticDevice[] = registry.devices;
  const warnings: string[] = [];
  const coverage = deviceScopeFor(registry, f);
  if (f.code) {
    devices = devices.filter((d) => d.code === f.code);
    if (!devices.length) {
      return emptyOutcome(
        `语义底板设备台账中没有编码 ${f.code}。当前设备编码前缀 WSH-IOT-DEV-，共 ${registry.devices.length} 台（source=demo）。未编造结果。`
      );
    }
  } else {
    if (!coverage.buildingIds.length) {
      const note = coverageText(registry, coverage.uncovered);
      return emptyOutcome(`${baseAnswer(spec, 'deterministic')}\n结果：0 台。${note}`, ['设备台账未覆盖该楼栋']);
    }
    devices = devices.filter((d) => coverage.buildingIds.includes(d.buildingId));
  }

  const floorRes = f.storey ? resolveDeviceFloors(registry, coverage.buildingIds.length ? coverage.buildingIds : [...new Set(devices.map((d) => d.buildingId))], f.storey) : { floorIds: null };
  if (floorRes.warning) warnings.push(floorRes.warning);
  if (floorRes.floorIds) {
    if (!floorRes.floorIds.length) {
      devices = [];
    } else {
      const set = new Set(floorRes.floorIds);
      devices = devices.filter((d) => d.floorId && set.has(d.floorId));
    }
  }

  if (f.room) {
    const token = f.room;
    const roomMatches = registry.rooms.filter((r) => {
      if (token.startsWith('WSH-SEM-ROOM-')) return r.code === token;
      return r.name.includes(token) || r.sourceId.includes(token.replace(/区$/, ''));
    });
    const roomCodes = new Set(roomMatches.map((r) => r.code));
    if (!roomCodes.size) {
      warnings.push(`语义底板未找到房间/区域「${token}」（房间为四象限近似：西北区/东北区/西南区/东南区）`);
      devices = [];
    } else {
      devices = devices.filter((d) => d.roomCode && roomCodes.has(d.roomCode));
    }
  }
  if (f.type) devices = devices.filter((d) => d.type === f.type);
  if (f.category) devices = devices.filter((d) => d.category === f.category);
  if (f.status) devices = devices.filter((d) => d.status === f.status);
  if (f.keyword) {
    const kw = f.keyword.toLowerCase();
    devices = devices.filter((d) =>
      `${d.name} ${d.type} ${d.category} ${d.code} ${d.sourceId} ${d.componentNodeName ?? ''} ${d.roomName ?? ''}`
        .toLowerCase()
        .includes(kw)
    );
  }
  if (f.system) {
    const allowedDevices = new Set(
      topology.deviceSystemLinks
        .filter((link) => {
          const sys = registry.systems.find((s) => s.code === link.system);
          return sys?.system === f.system;
        })
        .map((link) => link.device)
    );
    devices = devices.filter((d) => allowedDevices.has(d.code));
  }

  const total = devices.length;
  const limit = Math.min(spec.limit ?? 10, 20);
  const sample = devices.slice(0, limit);

  if (total === 0) {
    const filterText = [
      f.type ?? '',
      f.category ?? '',
      f.status ? STATUS_LABEL[f.status] ?? f.status : '',
      f.storey ?? '',
      f.room ?? '',
      f.building ?? f.model ?? '',
    ]
      .filter(Boolean)
      .join('、');
    const note = coverage.uncovered.length ? coverageText(registry, coverage.uncovered) : '';
    return emptyOutcome(
      [
        baseAnswer(spec, 'deterministic'),
        `结果：在设备台账中未匹配到 ${filterText || '该条件'} 的设备（0 台）。${note}`,
        `口径：设备台账共 ${registry.devices.length} 台（source=${(registry.provenance.iot.match(/source=([^，)]+)/) ?? [])[1] ?? 'demo'}，演示数据）；覆盖 ${[...new Set(registry.devices.map((d) => d.buildingCode))].join('、')}。未编造设备或编码。`,
      ].join('\n'),
      warnings
    );
  }

  const items: SemanticEvidence[] = [];
  const lines: string[] = [];
  for (const d of sample) {
    const chain = describeDeviceChain(registry, d);
    const sysCodes = chain.systemCodes;
    const mounted = topology.deviceMountedOn.find((edge) => edge.device === d.code);
    items.push({
      code: d.code,
      kind: 'iot-device',
      label: `${d.name}｜${d.type}｜状态 ${STATUS_LABEL[d.status] ?? d.status}｜${d.roomName ?? d.floorName ?? ''}`,
      source: 'data/devices.json + semantic/registry.json',
      provenance: d.provenance,
      detail: `${chain.text}${mounted ? `；mountedOn=${mounted.component}（${mounted.provenance}）` : ''}`,
    });
    lines.push(`· ${d.code}｜${d.name}（${d.type}）｜状态 ${STATUS_LABEL[d.status] ?? d.status}｜${chain.text}`);
  }
  const evidence = sample.slice(0, 4).map((d) => {
    const sys = registry.systems.filter((s) => s.deviceCodes.includes(d.code)).map((s) => s.code);
    const chain = [
      `${d.code} —locatedInRoom→ ${d.roomCode ?? '—'}`,
      d.floorCode ? `—onFloor→ ${d.floorCode}` : '',
      d.componentCode ? `—mountedOn→ ${d.componentCode}${d.componentNodeName ? `（${d.componentNodeName}）` : ''}` : '',
      sys.length ? `—fedBy/connectedTo→ ${sys.join('、')}（provenance=derived:demo-grouped）` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return chain;
  });

  if (coverage.uncovered.length) warnings.push(coverageText(registry, coverage.uncovered));
  if (sample.some((d) => registry.systems.some((s) => s.deviceCodes.includes(d.code)))) {
    warnings.push('设备—回路/管线为 derived:demo-grouped（按设备类别 + 楼层推导的演示分组），非校方真实回路/管线台账。');
  }
  if (f.storey && /（[CD]区）/.test(f.storey)) warnings.push('演示楼层未分区，无法按 C/D 区进一步过滤。');
  if ((registry.provenance.iot ?? '').includes('demo')) {
    warnings.push('设备台账为演示数据（source=demo），非校方真实设备台账；状态与名称仅用于演示语义查询链路。');
  }

  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：命中 ${total} 台设备（${sample.length < total ? `列出前 ${sample.length} 台，` : ''}设备编码 WSH-IOT-DEV-*）。`,
    ...lines,
    `证据链：${evidence.join('；')}`,
    f.system || spec.traceSystem
      ? `系统归属：${sample
          .map((d) => {
            const sys = registry.systems.filter((s) => s.deviceCodes.includes(d.code));
            return sys.length ? `${d.code} → ${sys.map((s) => `${s.code}（${s.systemLabel}）`).join('、')}` : `${d.code} → 未归入系统`;
          })
          .join('；')}`
      : '',
    ...Array.from(new Set(warnings)).map((w) => `口径/限制：${w}`),
  ]
    .filter(Boolean)
    .join('\n');

  const firstLocatable = sample.find((d) => d.locateBasis !== 'unlocated') ?? sample[0];
  const locate: SemanticLocateTarget | undefined = spec.locate
    ? { kind: 'device', id: firstLocatable.sourceId, label: `${firstLocatable.code} ${firstLocatable.name}` }
    : undefined;

  return { total, items, evidence, answer, warnings: Array.from(new Set(warnings)), locate };
}

async function executeSystem(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry } = bp;
  const f = spec.filters;
  const wantedKind =
    spec.target === 'circuit' ? 'circuit' : spec.target === 'pipeline' ? 'pipeline' : null;
  let systems: SemanticSystem[] = registry.systems;
  const warnings: string[] = [];

  if (f.code) {
    systems = systems.filter((s) => s.code === f.code);
    if (!systems.length) {
      return emptyOutcome(
        `语义底板系统中未找到编码 ${f.code}。当前系统编码前缀 WSH-IOT-CIR-* / WSH-IOT-PIPE-*，共 ${registry.systems.length} 个（provenance=derived:demo-grouped）。未编造结果。`
      );
    }
  }
  if (wantedKind) systems = systems.filter((s) => s.kind === wantedKind);
  if (f.system) systems = systems.filter((s) => s.system === f.system);

  if (!f.code) {
    // 需按楼栋/模型/图层范围过滤
    if (f.building || f.model || f.layerId) {
      const coveredCodes = new Set(registry.systems.map((s) => s.buildingCode));
      let targetCodes: string[] = [];
      if (f.building === 'WSH-BIM-BLD-DORM') {
        targetCodes = ['WSH-BIM-BLD-DORM-01'];
      } else if (f.building) {
        targetCodes = [f.building];
      } else if (f.model) {
        targetCodes = registry.buildings.filter((b) => b.modelKey === f.model).map((b) => b.code);
        if (f.model === 'DORM') targetCodes = ['WSH-BIM-BLD-DORM-01'];
      } else if (f.layerId) {
        const b = registry.buildings.find((item) => item.layerId === f.layerId);
        targetCodes = b ? [b.code] : [];
      }
      const hasCoverage = targetCodes.some((c) => coveredCodes.has(c));
      if (!hasCoverage) {
        const uncovered = targetCodes[0] ?? f.model ?? f.layerId ?? f.building ?? '未知范围';
        const covered = [...coveredCodes].join('、');
        return emptyOutcome(
          [
            baseAnswer(spec, 'deterministic'),
            `结果：0 个回路/管线。${uncovered} 未接入回路/管线资料。`,
            `口径：当前仅基于 devices.json 的演示设备（覆盖 ${covered}）按类别 + 楼层推导了 ${registry.systems.length} 个演示系统（provenance=derived:demo-grouped），不是校方真实管线/回路台账；对该楼栋不编造系统编码。`,
          ].join('\n'),
          ['该系统仅覆盖演示设备楼栋']
        );
      }
      const codeSet = new Set(targetCodes);
      systems = systems.filter((s) => s.buildingCode && codeSet.has(s.buildingCode));
    }
    if (f.storey) {
      const floors = registry.floors.filter((fl) => {
        const fm = f.storey?.match(/^-?(\d{1,2})F$/);
        const level = fm ? Number(f.storey!.replace('F', '')) : null;
        if (level !== null && fl.level === level) return true;
        return fl.storey === f.storey || fl.name === f.storey || fl.sourceId.endsWith(f.storey ?? '');
      });
      const floorCodes = new Set(floors.map((fl) => fl.code));
      if (!floors.length) {
        warnings.push(`演示楼层无「${f.storey}」，无系统匹配。`);
        systems = [];
      } else {
        systems = systems.filter((s) => s.floorCode && floorCodes.has(s.floorCode));
      }
    }
  }

  const total = systems.length;
  if (total === 0) {
    return emptyOutcome(
      [
        baseAnswer(spec, 'deterministic'),
        `结果：未匹配到回路/管线（0 个）。`,
        `口径：语义底板当前系统分组来自 devices.json 演示设备按类别 + 楼层推导（derived:demo-grouped），覆盖 ${[...new Set(registry.systems.map((s) => s.buildingCode))].join('、')}；未接入校方真实管线/回路台账，不编造管线连接。`,
        warnings.length ? `提示：${warnings.join('；')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      warnings
    );
  }
  const limit = Math.min(spec.limit ?? 10, 20);
  const sample = systems.slice(0, limit);
  const items: SemanticEvidence[] = sample.map((s) => ({
    code: s.code,
    kind: s.kind === 'circuit' ? 'iot-circuit' : 'iot-pipeline',
    label: `${s.name}｜${s.systemLabel}｜设备 ${s.deviceCodes.length} 台`,
    source: 'semantic/registry.json systems（derived）',
    provenance: s.provenance,
    detail: `devices: ${joinCodes(s.deviceCodes, 6)}｜${s.note}`,
  }));
  const lines = sample.map(
    (s) =>
      `· ${s.code}｜${s.name}（${s.systemLabel}）｜楼层 ${s.floorCode ?? '—'}｜设备 ${s.deviceCodes.length} 台（${joinCodes(s.deviceCodes, 5)}）`
  );
  warnings.push('回路/管线为 derived:demo-grouped 演示推导（按设备类别 + 楼层分组），不是真实配电/给排水/暖通拓扑。');
  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：命中 ${total} 个${wantedKind === 'pipeline' ? '管线' : wantedKind === 'circuit' ? '回路' : '回路/管线'}（编码 WSH-IOT-CIR-* / WSH-IOT-PIPE-*，provenance=derived:demo-grouped）。`,
    ...lines,
    `证据：${sample.slice(0, 4).map((s) => `${s.code} —hasDevice→ ${s.deviceCodes.join('、')}`).join('；')}`,
    `数据口径：${Array.from(new Set(warnings)).join('；')}`,
  ].join('\n');
  const firstSystemDevice = registry.devices.find((d) => sample[0]?.deviceCodes.includes(d.code));
  const locate: SemanticLocateTarget | undefined =
    spec.locate && firstSystemDevice
      ? { kind: 'device', id: firstSystemDevice.sourceId, label: `${firstSystemDevice.code}（${sample[0].code} 示例设备）` }
      : undefined;
  return { total, items, evidence: sample.slice(0, 4).map((s) => `${s.code} —hasDevice→ ${joinCodes(s.deviceCodes, 6)}`), answer, warnings: Array.from(new Set(warnings)), locate };
}

async function executeRoom(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry } = bp;
  const f = spec.filters;
  if (f.code?.startsWith('WSH-SEM-ROOM-')) {
    const room = registry.rooms.find((r) => r.code === f.code);
    if (!room) return emptyOutcome(`语义底板未找到房间编码 ${f.code}。房间编码前缀 WSH-SEM-ROOM-，共 ${registry.rooms.length} 个（四象限近似，source=footprint-quadrant）。未编造结果。`);
    const devices = registry.devices.filter((d) => d.roomCode === room.code);
    const answer = [
      baseAnswer(spec, 'deterministic'),
      `结果：${room.code} = ${room.name}（楼层 ${room.floorCode}，建筑 ${room.buildingCode}）。`,
      `近似说明：${room.provenance}`,
      `房间内演示设备 ${devices.length} 台：${devices.length ? devices.map((d) => `${d.code}（${d.type}）`).join('、') : '无'}`,
    ].join('\n');
    return {
      total: 1,
      items: [{ code: room.code, kind: 'semantic-room', label: `${room.name}｜设备 ${devices.length} 台`, source: 'semantic/registry.json', provenance: room.provenance }],
      evidence: [`${room.code} —hasDevice→ ${devices.map((d) => d.code).join('、') || '—'}`],
      answer,
      warnings: ['房间为建筑外框四象限推算，不是真实房间轮廓。'],
    };
  }
  let rooms: SemanticRoom[] = registry.rooms;
  const warnings: string[] = [];
  if (f.building || f.model || f.layerId) {
    const codes = new Set<string>();
    if (f.building === 'WSH-BIM-BLD-DORM') codes.add('WSH-BIM-BLD-DORM-01');
    else if (f.building) codes.add(f.building);
    else if (f.model) {
      registry.buildings.filter((b) => b.modelKey === f.model).forEach((b) => codes.add(b.code));
      if (f.model === 'DORM') {
        codes.clear();
        codes.add('WSH-BIM-BLD-DORM-01');
      }
    } else if (f.layerId) {
      const b = registry.buildings.find((x) => x.layerId === f.layerId);
      if (b) codes.add(b.code);
    }
    const before = rooms.length;
    rooms = rooms.filter((r) => r.buildingCode && codes.has(r.buildingCode));
    if (before === 0 || (rooms.length === 0 && codes.size)) {
      return emptyOutcome(
        [
          baseAnswer(spec, 'deterministic'),
          `结果：0 个房间。${[...codes].join('、')} 未接入房间/四象限台账。`,
          `口径：语义底板房间仅来自 devices.json（B01 与 DORM01 共 ${registry.rooms.length} 个四象限近似房间，source=footprint-quadrant），未接入真实房间轮廓；不编造房间编码。`,
        ].join('\n'),
        ['房间台账未覆盖该楼栋']
      );
    }
  }
  if (f.storey) {
    const floors = registry.floors.filter((fl) => {
      const m = f.storey?.match(/^-?(\d{1,2})F$/);
      const level = m ? Number(f.storey!.replace('F', '')) : null;
      if (level !== null && fl.level === level) return true;
      return fl.storey === f.storey || fl.name === f.storey;
    });
    const floorCodes = new Set(floors.map((fl) => fl.code));
    rooms = rooms.filter((r) => r.floorCode && floorCodes.has(r.floorCode));
    if (!floors.length || !rooms.length) {
      warnings.push(`未找到楼层 ${f.storey} 对应的房间（演示楼层未分区；可用楼层见 floors）。`);
    }
  }
  if (f.room) rooms = rooms.filter((r) => r.name.includes(f.room!) || r.code === f.room);
  if (f.keyword) rooms = rooms.filter((r) => `${r.name} ${r.code} ${r.floorCode}`.includes(f.keyword!));
  const total = rooms.length;
  const sample = rooms.slice(0, Math.min(spec.limit ?? 10, 20));
  warnings.push('房间为建筑外框四象限推算（source=footprint-quadrant），不是真实房间轮廓。');
  if (total === 0) {
    return emptyOutcome(
      [
        baseAnswer(spec, 'deterministic'),
        `结果：未匹配到房间/区域（0 个）。`,
        `可用范围：${[...new Set(registry.rooms.map((r) => r.buildingCode))].join('、')}，每个演示楼层 4 个象限（西北区/东北区/西南区/东南区）。未编造房间编码。`,
        `提示：${warnings.join('；')}`,
      ].join('\n'),
      warnings
    );
  }
  const items: SemanticEvidence[] = sample.map((r) => ({
    code: r.code,
    kind: 'semantic-room',
    label: `${r.name}｜楼层 ${r.floorCode}`,
    source: 'data/devices.json rooms + semantic/registry.json',
    provenance: r.provenance,
  }));
  const answer = [
    baseAnswer(spec, 'deterministic'),
    `结果：命中 ${total} 个房间（编码 WSH-SEM-ROOM-*）。`,
    ...sample.map((r) => `· ${r.code}｜${r.name}｜楼层 ${r.floorCode}`),
    `数据口径：${warnings[0]}`,
  ].join('\n');
  const firstFloor = registry.floors.find((fl) => fl.code === sample[0]?.floorCode);
  const firstBuilding = registry.buildings.find((b) => b.code === firstFloor?.buildingCode);
  return {
    total,
    items,
    evidence: sample.slice(0, 4).map((r) => `${r.code} —onFloor→ ${r.floorCode}`),
    answer,
    warnings,
    locate: spec.locate && firstBuilding?.local ? { kind: 'building', layerId: firstBuilding.layerId, local: firstBuilding.local, label: `${firstBuilding.code} ${firstBuilding.name}` } : undefined,
  };
}

async function executePoiOrGis(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  const { registry } = bp;
  const f = spec.filters;
  if (spec.target === 'gis_footprint') {
    let fps = registry.gisFootprints;
    if (f.code) fps = fps.filter((x) => x.code === f.code);
    if (f.keyword) fps = fps.filter((x) => `${x.name} ${x.code} ${x.sourceCode}`.includes(f.keyword!));
    const total = fps.length;
    if (!total) return emptyOutcome(`语义底板未匹配到总平面体块（GIS footprints 共 ${registry.gisFootprints.length} 个）。未编造结果。`);
    const sample = fps.slice(0, Math.min(spec.limit ?? 10, 20));
    const items: SemanticEvidence[] = sample.map((x) => ({
      code: x.code,
      kind: 'gis-footprint',
      label: `${x.name}｜${x.area ?? '—'}㎡｜${x.levels ?? '—'} 层`,
      source: 'campus-buildings.geojson',
      provenance: x.provenance,
    }));
    return {
      total,
      items,
      evidence: sample.slice(0, 3).map((x) => `${x.code} 来源：${x.provenance}`),
      answer: [
        baseAnswer(spec, 'deterministic'),
        `结果：命中 ${total} 个总平面体块（编码 WSH-GIS-FP-*）。`,
        ...sample.map((x) => `· ${x.code}｜${x.name}｜面积 ${x.area ?? '—'}㎡｜层数 ${x.levels ?? '—'}`),
        '说明：体块来自 DWG 总平面提取，仅几何轮廓，不含 BIM 构件；当前仅 B01 与 A-1 精模建立了同物关联。',
      ].join('\n'),
      warnings: [],
    };
  }

  let pois: SemanticPoi[] = registry.pois;
  if (f.code) pois = pois.filter((p) => p.code === f.code);
  if (f.keyword) pois = pois.filter((p) => `${p.name} ${p.category} ${p.code}`.includes(f.keyword!));
  if (!pois.length && f.keyword) {
    const fps = registry.gisFootprints.filter((x) => `${x.name} ${x.sourceCode}`.includes(f.keyword!));
    if (fps.length) {
      return executePoiOrGis(bp, { ...spec, target: 'gis_footprint', filters: { keyword: f.keyword } });
    }
  }
  if (!pois.length) {
    return emptyOutcome(`语义底板未匹配到 POI 标注（共 ${registry.pois.length} 个：${registry.pois.map((p) => p.name).join('、')}）。未编造结果。`);
  }
  const sample = pois.slice(0, Math.min(spec.limit ?? 10, 20));
  const items: SemanticEvidence[] = sample.map((p) => ({
    code: p.code,
    kind: 'gis-poi',
    label: `${p.name}｜${p.category}｜(${p.x}, ${p.y})`,
    source: 'campusPlan.ts POIS',
    provenance: p.provenance,
  }));
  const loc = spec.locate ? sample[0] : null;
  return {
    total: pois.length,
    items,
    evidence: sample.slice(0, 4).map((p) => `${p.code} 来源：${p.provenance}`),
    answer: [
      baseAnswer(spec, 'deterministic'),
      `结果：命中 ${pois.length} 个 GIS 标注点。`,
      ...sample.map((p) => `· ${p.code}｜${p.name}（${p.category}）｜局部坐标 (${p.x}, ${p.y})`),
      `数据口径：${sample[0].provenance}`,
    ].join('\n'),
    warnings: [],
    locate: loc ? { kind: 'poi', x: loc.x, y: loc.y, label: `${loc.code} ${loc.name}` } : undefined,
  };
}

async function executeSpec(
  bp: SemanticBaseplate,
  spec: SemanticQuerySpec
): Promise<ExecOutcome> {
  switch (spec.target) {
    case 'building':
      return executeBuilding(bp, spec);
    case 'storey':
      return executeStorey(bp, spec);
    case 'component':
      return executeComponent(bp, spec);
    case 'device':
      return executeDevice(bp, spec);
    case 'circuit':
    case 'pipeline':
    case 'system':
      return executeSystem(bp, spec);
    case 'room':
      return executeRoom(bp, spec);
    case 'poi':
    case 'gis_footprint':
      return executePoiOrGis(bp, spec);
    default:
      return emptyOutcome('不支持的语义查询目标。');
  }
}

function readableEvidenceLabel(label: string): string {
  return label.replace(/｜/g, '，').replace(/，\s*/g, '，').replace(/\s+，/g, '，').trim();
}

function resolveScopeBuildingName(registry: SemanticRegistry, f: SemanticQueryFilters): string {
  if (f.building) {
    const hit =
      registry.buildings.find((x) => x.code === f.building || x.name === f.building) ??
      registry.gisBuildings.find((x) => x.code === f.building || x.name === f.building);
    if (hit) return hit.name;
    if (/DORM/i.test(f.building)) return '宿舍楼';
    return f.building;
  }
  if (f.model) {
    if (f.model === 'DORM') return '宿舍楼';
    const hit = registry.buildings.find((x) => x.modelKey === f.model);
    return hit?.name ?? f.model;
  }
  return '';
}

/** 先给出一句通俗结论，随后再展示结构化查询明细 */
function buildPlainLead(spec: SemanticQuerySpec, outcome: ExecOutcome, registry: SemanticRegistry): string {
  const f = spec.filters;
  const total = outcome.total;
  const first = outcome.items[0];
  const firstLabel = first ? readableEvidenceLabel(first.label) : '';
  const targetName = TARGET_LABEL[spec.target] ?? '记录';
  if (total === 0) {
    if (spec.target === 'component') {
      const aux = outcome.answer.match(/辅助结构层「([^」]+)」另有 (\d+) 个/);
      if (aux) {
        const b = resolveScopeBuildingName(registry, f);
        return `${b ? `${b} ` : ''}${f.storey ?? ''} 没有匹配的${f.term ?? '构件'}，但辅助结构层「${aux[1]}」另有 ${aux[2]} 个，可改问那一层。`;
      }
      const b = resolveScopeBuildingName(registry, f);
      const scope = [b, f.storey, f.term ?? '构件'].filter(Boolean).join(' ');
      return `${scope}没有找到匹配的构件。`;
    }
    if (spec.target === 'device') return '没有找到符合条件的设备，可换个楼栋、楼层或类型再试。';
    return `没有找到符合条件的${targetName}，可选项和原因见下方明细。`;
  }
  switch (spec.target) {
    case 'building':
      if (total === 1) {
        return f.code ? `统一编码 ${first.code} 对应 ${firstLabel}。` : `${firstLabel}。`;
      }
      return `共找到 ${total} 栋楼栋，例如：${firstLabel}。`;
    case 'storey':
      if (spec.operation === 'topology' && first?.detail) {
        return `${firstLabel} 的关联关系：${readableEvidenceLabel(first.detail)}。`;
      }
      if (total === 1) {
        return f.code ? `统一编码 ${first.code} 对应 ${firstLabel}。` : `${firstLabel}。`;
      }
      const b = resolveScopeBuildingName(registry, f);
      return `${b ? `${b}的` : ''}楼层共有 ${total} 个，具体楼层见下方明细。`;
    case 'component': {
      const b = resolveScopeBuildingName(registry, f);
      const where = [b, f.storey].filter(Boolean).join(' ');
      const what = f.term ?? '构件';
      if (total === 1) {
        return f.code ? `构件编码 ${first.code}：${firstLabel}。` : `在 ${where ? `${where}的` : ''}${what}中找到 1 个构件：${firstLabel}。`;
      }
      return `${where ? `${where}的` : ''}${what}共有 ${total.toLocaleString('zh-CN')} 个${f.keyword ? `（含“${f.keyword}”）` : ''}。`;
    }
    case 'device': {
      const sysMatch = outcome.answer.match(/系统归属：[^→\n]*→\s*([^\s（]+)（([^）]+)）/);
      if (total === 1 && first) {
        const [name, type, status, place] = first.label.split('｜').map((x) => x.trim());
        const statusText = (status ?? '').replace(/^状态\s*/, '');
        const placeClean = place && place !== '—' ? `，位于${place}` : '';
        const sysText =
          sysMatch && (spec.traceSystem || f.system)
            ? `，属于${sysMatch[2]} ${sysMatch[1]}`
            : '';
        return `${name || '该设备'}${type ? `（${type}）` : ''}${
          sysMatch && (spec.traceSystem || f.system)
            ? `${sysText}（演示推导）`
            : `${statusText ? `当前${statusText}` : ''}${placeClean}（演示设备）`
        }。`;
      }
      const b = resolveScopeBuildingName(registry, f);
      const scope = [
        b,
        f.storey,
        f.room,
        f.type || f.category,
        f.status ? STATUS_LABEL[f.status] ?? f.status : '',
        '设备',
      ]
        .filter(Boolean)
        .join(' ');
      return `${scope || '设备台账'}共找到 ${total} 台（演示数据）${
        spec.traceSystem || f.system ? '，回路/管线归属见下方明细' : ''
      }。`;
    }
    case 'circuit':
    case 'pipeline':
    case 'system': {
      const kind =
        first?.kind === 'iot-pipeline' || spec.target === 'pipeline'
          ? '管线'
          : spec.target === 'circuit'
            ? '回路'
            : '回路/管线';
      return `共查到 ${total} 个${kind}（演示数据），例如：${firstLabel}。`;
    }
    case 'room':
      if (total === 1) {
        return f.code ? `统一编码 ${first.code} 对应 ${firstLabel}。` : `${firstLabel}。`;
      }
      return `共查到 ${total} 个房间，例如：${firstLabel}。`;
    case 'poi':
    case 'gis_footprint':
      return total === 1
        ? `统一编码是 ${first.code}：${firstLabel}。`
        : `共查到 ${total} 个${targetName}，例如：${first.code}（${firstLabel}）。`;
    default:
      return `共查到 ${total} 条${targetName}记录，例如：${firstLabel}。`;
  }
}

let lastSemanticResult: SemanticAnswerResult | null = null;

export function getLastSemanticResult(): SemanticAnswerResult | null {
  return lastSemanticResult;
}

export interface SemanticAskOptions {
  /** 仅在调试/测试时显式允许或跳过 LLM；默认走 llmReady 判断 */
  allowLlm?: boolean;
}

export async function runSemanticQuestion(
  question: string,
  options: SemanticAskOptions = {}
): Promise<SemanticAnswerResult | null> {
  const raw = question.trim();
  if (!raw) return null;
  let bp: SemanticBaseplate;
  try {
    bp = await loadSemanticBaseplate();
  } catch (error) {
    const result: SemanticAnswerResult = {
      queryId: `SQ-ERR-${fnv1a(raw)}`,
      spec: { schema: QUERY_SCHEMA, operation: 'find', target: 'building', filters: {} },
      source: 'deterministic',
      version: 'unavailable',
      total: 0,
      items: [],
      evidence: [],
      answer: `通俗理解：语义底板暂时不可用，请稍后再试。\n\n—— 结构化查询明细 ——\n语义底板加载失败（${error instanceof Error ? error.message : String(error)}），无法执行可追溯查询。未编造结果。`,
      meta: '语义底板不可用',
      warnings: ['semantic baseplate fetch failed'],
    };
    lastSemanticResult = result;
    return result;
  }
  const { registry } = bp;

  let spec: SemanticQuerySpec | null = null;
  let source: 'llm' | 'deterministic' = 'deterministic';
  if (options.allowLlm !== false && llmReady()) {
    const rawSpec = await translateSemanticQuery(raw, buildLlmPrompt(registry));
    const valid = validateSemanticQuerySpec(rawSpec, registry);
    if (valid) {
      spec = valid;
      source = 'llm';
    }
  }
  if (!spec) {
    spec = parseSemanticQuery(raw, registry);
    source = 'deterministic';
  }
  if (!spec) return null;

  const outcome = await executeSpec(bp, spec);
  const queryId = `SQ-${fnv1a(raw + JSON.stringify(spec))}`;
  const answerHeader = `${baseAnswer(spec, source)}\n查询编号：${queryId}\n`;
  const body = outcome.answer.startsWith('结构化查询：')
    ? outcome.answer.replace(/^结构化查询：.*\n?/, '')
    : outcome.answer;
  const plainLead = buildPlainLead(spec, outcome, registry);
  const finalAnswer = `通俗理解：${plainLead}\n\n—— 结构化查询明细 ——\n${answerHeader}${body}`;
  const warnings = Array.from(new Set(outcome.warnings));
  const metaParts = [
    `语义底板 v${registry.version}`,
    registry.codingScheme.id,
    source === 'llm' ? 'LLM→QuerySpec→白名单校验' : '本地确定性 QuerySpec',
    `命中 ${outcome.total}`,
    outcome.evidence.length ? `证据 ${outcome.evidence.length} 条` : '',
    outcome.locate ? '可三维定位' : '',
  ].filter(Boolean);

  const result: SemanticAnswerResult = {
    queryId,
    spec,
    source,
    version: registry.version,
    total: outcome.total,
    items: outcome.items,
    evidence: outcome.evidence,
    answer: finalAnswer,
    meta: metaParts.join(' · '),
    warnings,
    locate: outcome.locate,
    focus: outcome.focus,
  };
  lastSemanticResult = result;
  return result;
}

/** 将语义查询结果中的定位目标交给场景 hook；返回给用户的追加回执。 */
export async function applySemanticLocate(
  result: SemanticAnswerResult,
  locate: ((target: SemanticLocateTarget) => { ok: boolean; count: number; note?: string }) | undefined
): Promise<{ ok: boolean; appendText: string }> {
  if (!result.locate) return { ok: false, appendText: '' };
  if (!locate) return { ok: false, appendText: '\n【定位】当前场景未提供语义定位接口，未执行高亮/定位。' };
  try {
    const res = locate(result.locate);
    if (res.ok) {
      const label =
        result.locate.kind === 'component'
          ? `已高亮并定位 ${result.locate.label}（${res.count} 个构件，图层 ${result.locate.layerId}）。`
          : result.locate.kind === 'device'
            ? `已在三维场景定位设备 ${result.locate.label}。`
            : result.locate.kind === 'building'
              ? `已飞行定位楼栋 ${result.locate.label}。`
              : `已定位标注点 ${result.locate.label}。`;
      return { ok: true, appendText: `\n【定位】${label}` };
    }
    return {
      ok: false,
      appendText: `\n【定位】未能定位：${res.note ?? '目标未就绪或图层不可用'}。`,
    };
  } catch (error) {
    return { ok: false, appendText: `\n【定位】执行异常：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 供调试 / 无头验证：直接跑语义查询但不走 UI。 */
export async function semanticDebugAsk(question: string): Promise<SemanticAnswerResult | null> {
  return runSemanticQuestion(question, { allowLlm: false });
}

export function semanticRegistrySummary(registry: SemanticRegistry): string {
  const s = registry.stats;
  return (
    `语义底板 ${registry.version}（${registry.codingScheme.id}）：BIM ${s.bimModels} 类模型 / ${s.components} 构件 / ${s.bimStoreys} 楼层；` +
    `GIS ${s.gisBuildings} 楼栋台账 + ${s.gisFootprints} 体块 + ${s.pois} POI；IoT ${s.devices} 台演示设备 / ${s.rooms} 个近似房间 / ${s.circuits} 回路 + ${s.pipelines} 管线（demo-grouped 推导）。`
  );
}
