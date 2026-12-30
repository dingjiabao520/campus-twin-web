/** 语义底板运行时类型（与 scripts/build-semantic-baseplate.mjs 输出对应）。 */

export interface SemanticStorey {
  code: string;
  name: string;
  elevation: number | null;
  /** 辅助标高（基础/结构层/中间结构层），编码带 -SL-AUX- 段 */
  auxiliary?: boolean;
  componentCount?: number;
}

export interface SemanticBuilding {
  code: string;
  name: string;
  domain: 'BIM';
  modelKey: 'A1' | 'A2' | 'A11' | 'DORM';
  layerId: string;
  componentNamespace: string;
  componentsUrl: string;
  standards: string[];
  componentCount: number;
  triangleCount: number;
  size: number[] | null;
  origin: { lng: number; lat: number; height?: number; heading?: number } | null;
  rotation: number;
  scale: number;
  heightOffset: number;
  local: { x: number; y: number } | null;
  storeys: SemanticStorey[];
  metadata?: Record<string, unknown>;
}

export interface SemanticGisBuilding {
  code: string;
  name: string;
  sourceCode: string;
  domain: 'GIS';
  type?: string;
  area?: number;
  floors?: number;
  height?: number;
  local?: { x: number; y: number } | null;
  provenance: string;
  sameAs: string[];
}

export interface SemanticFootprint {
  code: string;
  name: string;
  sourceCode: string;
  area: number | null;
  width: number | null;
  height: number | null;
  buildingHeight: number | string | null;
  levels: number | string | null;
  domain: 'GIS';
  provenance: string;
  sameAs: string[];
}

export interface SemanticPoi {
  code: string;
  name: string;
  category: string;
  x: number;
  y: number;
  domain: 'GIS';
  provenance: string;
}

export interface SemanticFloor {
  code: string;
  sourceId: string;
  name: string;
  buildingId: string;
  buildingCode: string | null;
  modelLayerId: string | null;
  storey: string;
  level: number | null;
  elevation: number | null;
  sameAsBimStoreyCode: string | null;
  provenance: string;
}

export interface SemanticRoom {
  code: string;
  sourceId: string;
  name: string;
  buildingId: string;
  buildingCode: string | null;
  floorId: string;
  floorCode: string | null;
  centerLocal: number[] | null;
  approx: boolean;
  provenance: string;
}

export interface SemanticDevice {
  code: string;
  sourceId: string;
  name: string;
  type: string;
  category: string;
  status: 'normal' | 'alarm' | 'offline' | string;
  locateBasis: 'component' | 'room' | 'floor' | 'unlocated' | string;
  buildingId: string;
  buildingCode: string | null;
  modelLayerId: string | null;
  floorId: string | null;
  floorCode: string | null;
  floorName: string | null;
  roomId: string | null;
  roomCode: string | null;
  roomName: string | null;
  componentNodeName: string | null;
  componentCode: string | null;
  anchorLocal: number[] | null;
  updatedAt: string | null;
  attrs: Record<string, unknown>;
  provenance: string;
}

export interface SemanticSystem {
  code: string;
  kind: 'circuit' | 'pipeline';
  system: string;
  systemLabel: string;
  name: string;
  buildingId: string;
  buildingCode: string | null;
  floorId: string | null;
  floorCode: string | null;
  floorName: string | null;
  provenance: string;
  inferred: boolean;
  note: string;
  deviceCodes: string[];
}

export interface SemanticRegistry {
  schema: string;
  version: string;
  publishedAt: string;
  campus: { code: string; name: string; origin: { lng: number; lat: number } };
  codingScheme: {
    id: string;
    rule: string;
    domains: Record<string, string>;
    patterns: Record<string, string>;
    examples: string[];
  };
  standards: Array<{ id: string; reference: string; usage: string }>;
  datasets: Array<Record<string, unknown>>;
  sourceChecksums: Record<string, string>;
  provenance: Record<string, string>;
  limitations: string[];
  buildings: SemanticBuilding[];
  gisBuildings: SemanticGisBuilding[];
  gisFootprints: SemanticFootprint[];
  pois: SemanticPoi[];
  floors: SemanticFloor[];
  rooms: SemanticRoom[];
  devices: SemanticDevice[];
  systems: SemanticSystem[];
  stats: Record<string, number>;
  modelStats: Record<string, Record<string, unknown>>;
  componentFiles: Array<{ modelKey: string; url: string; count: number; bytes: number; checksum: string }>;
}

export interface SemanticTopology {
  schema: string;
  version: string;
  codingScheme: string;
  publishedAt: string;
  relationTypes: Record<string, string>;
  summary: {
    nodes: Record<string, number>;
    edges: Record<string, number>;
  };
  buildingStoreys: Record<string, string[]>;
  storeyComponents: Record<string, number>;
  floorRooms: Array<{ floor: string; room: string; relation: string }>;
  roomDevices: Array<{ room: string; device: string; relation: string }>;
  deviceMountedOn: Array<{
    device: string;
    component: string;
    componentNodeName: string;
    modelLayerId: string | null;
    relation: string;
    provenance: string;
  }>;
  deviceSystemLinks: Array<{
    device: string;
    system: string;
    systemKind: string;
    relation: string;
    provenance: string;
  }>;
  sameAs: Array<{ gis: string; bim: string; basis: string }>;
}

export interface SemanticComponentRecord {
  code: string;
  buildingCode: string;
  modelKey: 'A1' | 'A2' | 'A11' | 'DORM';
  layerId: string;
  nodeName: string;
  globalId: string | null;
  name: string;
  ifcType: string;
  category: string | null;
  storey: string | null;
  storeyCode: string | null;
  triangles: number;
  size: number[] | null;
  bottomElevation: number | null;
  topElevation: number | null;
}

export interface SemanticComponentFile {
  schema: string;
  version: string;
  codingScheme: string;
  modelKey: string;
  buildingCode: string;
  layerIds: string[];
  sourceUrl: string;
  sourceFile: string | null;
  notes: string;
  storeys: Array<{ code: string; name: string; elevation: number | null; auxiliary?: boolean; componentCount: number }>;
  componentCount: number;
  components: SemanticComponentRecord[];
}

export type SemanticTarget =
  | 'building'
  | 'storey'
  | 'room'
  | 'component'
  | 'device'
  | 'circuit'
  | 'pipeline'
  | 'system'
  | 'poi'
  | 'gis_footprint';

export interface SemanticQueryFilters {
  building?: string;
  model?: 'A1' | 'A2' | 'A11' | 'DORM';
  layerId?: string;
  storey?: string;
  floor?: string;
  room?: string;
  type?: string;
  category?: string;
  system?: string;
  status?: 'normal' | 'alarm' | 'offline';
  keyword?: string;
  code?: string;
  term?: string;
}

export interface SemanticQuerySpec {
  schema: 'wsh.semantic.query.v1';
  operation: 'count' | 'list' | 'find' | 'describe' | 'topology';
  target: SemanticTarget;
  filters: SemanticQueryFilters;
  locate?: boolean;
  limit?: number;
  /** 仅由本地解析器内部使用：设备→回路/管线链路 */
  traceSystem?: boolean;
}

export type SemanticLocateTarget =
  | { kind: 'component'; layerId: string; nodeNames: string[]; label: string }
  | { kind: 'device'; id: string; label: string }
  | { kind: 'building'; layerId?: string; local?: { x: number; y: number } | null; label: string }
  | { kind: 'poi'; x: number; y: number; label: string };

export interface SemanticEvidence {
  code: string;
  kind: string;
  label: string;
  source: string;
  provenance?: string;
  detail?: string;
}

export interface SemanticAnswerResult {
  queryId: string;
  spec: SemanticQuerySpec;
  source: 'llm' | 'deterministic';
  version: string;
  total: number;
  items: SemanticEvidence[];
  evidence: string[];
  answer: string;
  meta: string;
  warnings: string[];
  locate?: SemanticLocateTarget;
  focus?: { x: number; y: number; height: number };
}
