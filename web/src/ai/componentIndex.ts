import { loadJson } from '../config/manifest';
import type { ComponentManifest, ComponentNode } from '../ui/componentTree';

/**
 * A-1 新 IFC 模型构件索引。
 *
 * 数据来自 public/models/A1/a1-components.json：每条叶子都有 globalId、名称、
 * IfcType、ObjectType、楼层、尺寸、标高和 glTF 节点名（nodeName），因此可以
 * 真正定位到渲染网格并做构件级高亮。方位不在源数据里，由渲染网格的构件
 * 几何中心相对楼栋中心（模型局部坐标 X 向东、Y 向北）实时计算。
 */
export interface IndexedComponent {
  nodeName: string;
  globalId: string;
  name: string;
  ifcType: string;
  category: string;
  storey: string;
  size: [number, number, number] | null;
  bottomElevation: number | null;
  topElevation: number | null;
  triangles: number;
  psetCount: number;
}

interface TermRule {
  term: string;
  mode?: 'any' | 'keyword' | 'type';
  types?: string[];
  keywords?: string[];
}

/** 新 IFC 的 ObjectType/名称与 IfcType 并不总是一致（如圆桩被标成 IfcSlab），
 *  所以类别匹配同时看 IfcType 与名称/ObjectType，并向关键字规则倾斜。 */
const TERM_RULES: TermRule[] = [
  { term: '门窗', mode: 'type', types: ['IfcDoor', 'IfcWindow'] },
  { term: '幕墙', mode: 'any', types: ['IfcCurtainWall', 'IfcPlate'], keywords: ['幕墙'] },
  { term: '楼板', mode: 'keyword', types: ['IfcSlab'], keywords: ['楼板'] },
  { term: '楼梯', mode: 'any', types: ['IfcStair', 'IfcStairFlight'], keywords: ['楼梯', '梯段'] },
  { term: '梯段', mode: 'any', types: ['IfcStairFlight'], keywords: ['梯段'] },
  { term: '栏杆', mode: 'any', types: ['IfcRailing'], keywords: ['栏杆', '扶手'] },
  { term: '扶手', mode: 'any', types: ['IfcRailing'], keywords: ['扶手', '栏杆'] },
  { term: '屋顶', mode: 'any', types: ['IfcRoof'], keywords: ['屋顶', '屋面'] },
  { term: '屋面', mode: 'any', types: ['IfcRoof'], keywords: ['屋面', '屋顶'] },
  { term: '承台', mode: 'keyword', types: ['IfcSlab'], keywords: ['承台'] },
  { term: '基础', mode: 'any', types: ['IfcFooting'], keywords: ['基础', '承台', '桩承台'] },
  { term: '桩', mode: 'any', types: ['IfcPile'], keywords: ['桩'] },
  { term: '支撑', mode: 'any', types: ['IfcMember'], keywords: ['支撑', '斜撑'] },
  { term: '坡道', mode: 'any', types: ['IfcRamp', 'IfcRampFlight'], keywords: ['坡道'] },
  {
    term: '设备',
    mode: 'any',
    types: ['IfcBuildingElementProxy', 'IfcFlowTerminal', 'IfcDistributionElement'],
    keywords: ['设备', '机组', '水泵', '风机'],
  },
  { term: '防水', mode: 'keyword', keywords: ['防水'] },
  { term: '保温', mode: 'keyword', keywords: ['保温'] },
  { term: '散水', mode: 'keyword', keywords: ['散水'] },
  { term: '台阶', mode: 'keyword', keywords: ['台阶'] },
  { term: '雨棚', mode: 'keyword', keywords: ['雨棚'] },
  { term: '梁', mode: 'any', types: ['IfcBeam'], keywords: ['梁'] },
  { term: '柱', mode: 'any', types: ['IfcColumn'], keywords: ['柱'] },
  { term: '墙', mode: 'any', types: ['IfcWall', 'IfcWallStandardCase'], keywords: ['墙'] },
  { term: '板', mode: 'keyword', keywords: ['板'] },
  { term: '门', mode: 'any', types: ['IfcDoor'], keywords: ['门'] },
  { term: '窗', mode: 'any', types: ['IfcWindow'], keywords: ['窗'] },
];

const RULE_BY_TERM = new Map(TERM_RULES.map((rule) => [rule.term, rule]));
const TERM_ORDER = [...TERM_RULES].sort((a, b) => b.term.length - a.term.length);

export function detectComponentTerms(text: string): string[] {
  let remain = text.replace(/\s+/g, '');
  const hits: string[] = [];
  for (const rule of TERM_ORDER) {
    if (!remain.includes(rule.term)) continue;
    hits.push(rule.term);
    remain = remain.split(rule.term).join(' ');
  }
  return hits;
}

export function storeyMatchesFloor(storey: string, floor: number): boolean {
  const value = storey.trim().toLowerCase().replace(/\s+/g, '');
  if (!value) return false;
  if (floor < 0) {
    return value === `${floor}f` || value === `b${-floor}` || value === `负${-floor}层`;
  }
  return (
    value === `f${floor}` ||
    value === `${floor}f` ||
    value === `${floor}层` ||
    value === `${floor}楼`
  );
}

export function sideOfPoint(
  center: [number, number, number],
  origin: [number, number, number] | null,
  size: [number, number, number] | null
): string {
  if (!origin) return '方位待模型加载后计算';
  const dx = center[0] - origin[0];
  const dy = center[1] - origin[1];
  const tx = Math.max(0.5, (size?.[0] ?? 0) * 0.04);
  const ty = Math.max(0.5, (size?.[1] ?? 0) * 0.04);
  const ns = dy > ty ? '北' : dy < -ty ? '南' : '';
  const ew = dx > tx ? '东' : dx < -tx ? '西' : '';
  if (!ns && !ew) return '楼栋中部';
  // 中文习惯先说东西再说南北（东北 / 西北 / 东南 / 西南）
  return `楼栋${ew}${ns}侧`;
}

export interface ComponentQueryOptions {
  terms: string[];
  floor: number | null;
  side: string | null;
  centerOf?: (nodeName: string) => [number, number, number] | null;
}

export interface ComponentQueryResult {
  matches: IndexedComponent[];
  /** 类别命中数（未按楼层/方位过滤） */
  termTotal: number;
  /** 按楼层过滤后的数量 */
  floorTotal: number;
  /** 最终数量（再按方位过滤） */
  finalTotal: number;
  /** 楼层数字对应的标高名，如 3 → F3 / 3F */
  floorStoreys: string[];
  /** 类别命中的楼层分布 */
  storeyCounts: Array<{ storey: string; count: number }>;
  sideApplied: boolean;
  sideAvailable: boolean;
}

export class CampusComponentIndex {
  readonly entries: IndexedComponent[] = [];
  readonly total: number;
  readonly nodeCoverage: number;
  readonly storeys: string[];
  readonly typeCounts: Array<{ name: string; count: number }>;
  readonly buildingCenter: [number, number, number] | null;
  readonly buildingSize: [number, number, number] | null;

  private readonly byNode = new Map<string, IndexedComponent>();
  private readonly byGlobalId = new Map<string, IndexedComponent>();
  private readonly centerCache = new Map<string, [number, number, number]>();

  constructor(manifest: ComponentManifest) {
    const walk = (nodes: ComponentNode[]): void => {
      for (const node of nodes) {
        if (node.nodeName) this.entries.push(this.toEntry(node));
        else if (node.children?.length) walk(node.children);
      }
    };
    walk(manifest.nodes ?? []);
    this.total = this.entries.length;
    let named = 0;
    const storeys = new Set<string>();
    const types = new Map<string, number>();
    for (const entry of this.entries) {
      if (entry.nodeName) named += 1;
      if (entry.storey) storeys.add(entry.storey);
      const type = entry.ifcType || '未分类';
      types.set(type, (types.get(type) ?? 0) + 1);
      this.byNode.set(entry.nodeName, entry);
      if (entry.globalId) this.byGlobalId.set(entry.globalId.toLowerCase(), entry);
    }
    this.nodeCoverage = this.total ? named / this.total : 0;
    this.storeys = [...storeys];
    this.typeCounts = [...types.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
    const center = manifest.source?.centerLocal;
    const bbox = manifest.source?.bboxWorld;
    this.buildingCenter = center
      ? [
          center[0],
          center[1],
          bbox ? (bbox.min[2] + bbox.max[2]) / 2 : 0,
        ]
      : null;
    this.buildingSize =
      manifest.source?.size && manifest.source.size.length >= 3
        ? [manifest.source.size[0], manifest.source.size[1], manifest.source.size[2]]
        : null;
  }

  private toEntry(node: ComponentNode): IndexedComponent {
    return {
      nodeName: node.nodeName ?? '',
      globalId: node.globalId ?? '',
      name: node.name ?? node.label ?? '',
      ifcType: node.ifcType ?? '',
      category: node.category ?? '',
      storey: node.storey ?? '',
      size: node.size ?? null,
      bottomElevation: node.bottomElevation ?? null,
      topElevation: node.topElevation ?? null,
      triangles: node.triangles ?? 0,
      psetCount: node.psetCount ?? node.psetNames?.length ?? 0,
    };
  }

  entry(id: string): IndexedComponent | undefined {
    const key = id.trim();
    return this.byNode.get(key) ?? this.byGlobalId.get(key.toLowerCase());
  }

  termCount(term: string): number {
    const rule = RULE_BY_TERM.get(term);
    if (!rule) return 0;
    let count = 0;
    for (const entry of this.entries) if (matchesRule(entry, rule)) count += 1;
    return count;
  }

  availableTerms(limit = 12): string[] {
    return TERM_RULES.map((rule) => rule.term)
      .filter((term) => this.termCount(term) > 0)
      .slice(0, limit);
  }

  query(options: ComponentQueryOptions): ComponentQueryResult {
    const rules = options.terms
      .map((term) => RULE_BY_TERM.get(term))
      .filter((rule): rule is TermRule => Boolean(rule));
    const termMatches = rules.length
      ? this.entries.filter((entry) => rules.some((rule) => matchesRule(entry, rule)))
      : [...this.entries];
    const storeyCountMap = new Map<string, number>();
    for (const entry of termMatches) {
      const key = entry.storey || '未标注楼层';
      storeyCountMap.set(key, (storeyCountMap.get(key) ?? 0) + 1);
    }
    const storeyCounts = [...storeyCountMap.entries()]
      .map(([storey, count]) => ({ storey, count }))
      .sort((a, b) => b.count - a.count);

    let matches = termMatches;
    const floorStoreys =
      options.floor === null
        ? []
        : this.storeys.filter((storey) => storeyMatchesFloor(storey, options.floor!));
    if (options.floor !== null) {
      matches = matches.filter((entry) => floorStoreys.includes(entry.storey));
    }
    const floorTotal = matches.length;

    let sideApplied = false;
    let sideAvailable = false;
    if (options.side && options.centerOf) {
      sideAvailable = matches.some((entry) => this.center(entry.nodeName, options.centerOf!) !== null);
      if (sideAvailable) {
        matches = matches.filter((entry) => {
          const center = this.center(entry.nodeName, options.centerOf!);
          if (!center || !this.buildingCenter) return false;
          return matchesSide(options.side!, center, this.buildingCenter);
        });
        sideApplied = true;
      }
    }

    return {
      matches,
      termTotal: termMatches.length,
      floorTotal,
      finalTotal: matches.length,
      floorStoreys,
      storeyCounts,
      sideApplied,
      sideAvailable,
    };
  }

  describeSide(entry: IndexedComponent, centerOf?: (name: string) => [number, number, number] | null): string {
    if (!centerOf) return '方位待模型加载后计算';
    const center = this.center(entry.nodeName, centerOf);
    if (!center) return '方位待模型加载后计算';
    return sideOfPoint(center, this.buildingCenter, this.buildingSize);
  }

  private center(
    nodeName: string,
    resolver: (name: string) => [number, number, number] | null
  ): [number, number, number] | null {
    const cached = this.centerCache.get(nodeName);
    if (cached) return cached;
    const value = resolver(nodeName);
    if (value) this.centerCache.set(nodeName, value);
    return value;
  }
}

function matchesRule(entry: IndexedComponent, rule: TermRule): boolean {
  const haystack = `${entry.name} ${entry.category}`;
  const typeHit = rule.types?.includes(entry.ifcType) ?? false;
  const keywordHit = rule.keywords?.some((keyword) => haystack.includes(keyword)) ?? false;
  if (rule.mode === 'keyword') return keywordHit;
  if (rule.mode === 'type') return typeHit;
  return typeHit || keywordHit;
}

function matchesSide(
  side: string,
  center: [number, number, number],
  origin: [number, number, number]
): boolean {
  const dx = center[0] - origin[0];
  const dy = center[1] - origin[1];
  if (side.includes('东')) return dx > 0;
  if (side.includes('西')) return dx < 0;
  if (side.includes('北')) return dy > 0;
  if (side.includes('南')) return dy < 0;
  return true;
}

const indexCache = new Map<string, Promise<CampusComponentIndex>>();

export function loadComponentIndex(
  url: string,
  provider?: () => ComponentManifest | null | undefined
): Promise<CampusComponentIndex> {
  const cached = indexCache.get(url);
  if (cached) return cached;
  const ready = provider?.();
  const task = (ready ? Promise.resolve(ready) : loadJson<ComponentManifest>(url)).then(
    (manifest) => new CampusComponentIndex(manifest)
  );
  indexCache.set(url, task);
  task.catch(() => indexCache.delete(url));
  return task;
}
