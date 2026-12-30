/**
 * 语义底板（Semantic Baseplate）构建脚本。
 *
 * 把 BIM 构件清单、GIS 总平面/标注、IoT 设备台账统一到 WSH-SEM-v1 分类编码，
 * 并生成楼层—房间—构件、设备—管线—回路等拓扑关系与证据链索引。
 *
 * 输出（web/public/data/semantic/）：
 *   registry.json            编码注册表、实体清单、数据口径与限制
 *   topology.json            拓扑关系边（构件级边通过 components/*.json 的 storeyCode 派生）
 *   components/<KEY>.json    A1 / A2 / A11 / DORM 逐构件语义编码索引
 *
 * 只读现有产物，不修改任何模型位姿、manifest 或原始数据；版本化发布，可重复生成。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, '..');
const PUB = path.join(WEB, 'public');
const OUT = path.join(PUB, 'data', 'semantic');
const OUT_COMPONENTS = path.join(OUT, 'components');

const SCHEMA_REGISTRY = 'wsh.semantic.registry.v1';
const SCHEMA_TOPOLOGY = 'wsh.semantic.topology.v1';
const SCHEMA_COMPONENTS = 'wsh.semantic.components.v1';
const CODING_SCHEME = 'WSH-SEM-v1';
const VERSION = '2026.12.19-semantic.2';
const PUBLISHED_AT = new Date().toISOString();

const readText = (file) => fs.readFileSync(file, 'utf8');
const readJson = (file) => JSON.parse(readText(file));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const compact = (value) => JSON.stringify(value);
const sanitize = (text) => String(text ?? '').replace(/[^A-Za-z0-9]+/g, '').toUpperCase();

function round(value, digits = 3) {
  if (!Number.isFinite(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

/** 楼层名称 → 统一编码段；无法归类的标高用稳定短哈希避免碰撞。 */
function storeySegment(name) {
  const raw = String(name ?? '').trim();
  if (raw === '-1F' || raw === 'B1') return 'B1';
  if (raw === '屋顶层') return 'RF';
  if (raw === '屋面层') return 'ROOF';
  if (raw === '屋顶机房层') return 'RF-MACHINE';
  const zone = raw.match(/^(\d+)F（([CD])区）$/);
  if (zone) return `${zone[2]}${String(zone[1]).padStart(2, '0')}F`;
  const zone2 = raw.match(/^([CD])区\s*(\d+)F$/);
  if (zone2) return `${zone2[1]}${String(zone2[2]).padStart(2, '0')}F`;
  const plain = raw.match(/^(\d{1,2})F$/);
  if (plain) return `${String(plain[1]).padStart(2, '0')}F`;
  return `SL${sha256(raw).slice(0, 4).toUpperCase()}`;
}

/** 辅助标高（基础/结构层/中间结构层）编码段：统一带 AUX- 前缀，避免与主楼层编码冲突。 */
function auxStoreySegment(name) {
  const raw = String(name ?? '').trim();
  const special = {
    基础: 'FDN',
    基础顶: 'FDN-TOP',
    基础底: 'FDN-BOT',
    楼梯间屋面: 'STAIR-ROOF',
    楼梯间顶: 'STAIR-TOP',
    机房顶: 'MACHINE-TOP',
    屋顶: 'ROOF-AUX',
  };
  if (special[raw]) return special[raw];
  const str = raw.match(/^结构\s*(\d{1,2})\s*F$/);
  if (str) return `STR-${String(Number(str[1])).padStart(2, '0')}F`;
  const f = raw.match(/^F(\d{1,2})$/i);
  if (f) return `F${Number(f[1])}`;
  const clean = sanitize(raw);
  return clean || `H${sha256(raw).slice(0, 4).toUpperCase()}`;
}

function storeyFromLabel(label) {
  const m = String(label ?? '').match(/^\s*(.+?)\s*·\s*(-?[\d.]+)\s*m\s*$/);
  if (m) return { name: m[1].trim(), elevation: Number(m[2]) };
  return { name: String(label ?? '').split(' · ')[0].trim(), elevation: null };
}

function parseLocalFromOrigin(layer, campusOrigin) {
  if (!layer?.origin || !campusOrigin) return null;
  const kx = 111320 * Math.cos((campusOrigin.lat * Math.PI) / 180);
  const ky = 110574;
  return {
    x: round((layer.origin.lng - campusOrigin.lng) * kx, 1),
    y: round((layer.origin.lat - campusOrigin.lat) * ky, 1),
  };
}

// ---------------- 输入数据 ----------------

const manifestPath = path.join(PUB, 'data', 'manifest.json');
const devicesPath = path.join(PUB, 'data', 'devices.json');
const geoPath = path.join(PUB, 'data', 'campus-buildings.geojson');
const planTsPath = path.join(WEB, 'src', 'data', 'campusPlan.ts');

const manifestText = readText(manifestPath);
const devicesText = readText(devicesPath);
const geoText = readText(geoPath);
const planTsText = readText(planTsPath);
const manifest = JSON.parse(manifestText);
const devices = JSON.parse(devicesText);
const geo = JSON.parse(geoText);
const campusOrigin = manifest.campus?.origin ?? { lng: 113.345596, lat: 34.702891 };

const modelByLayer = new Map(manifest.modelLayers.map((layer) => [layer.id, layer]));
const ifcLayers = manifest.modelLayers.filter((layer) => layer.type === 'ifc');

const COMPONENT_MODELS = [
  {
    modelKey: 'A1',
    bld: 'A1',
    layerId: 'a1',
    componentsUrl: '/models/A1/a1-components.json',
    name: 'A-1 文科教学楼',
  },
  {
    modelKey: 'A2',
    bld: 'A2',
    layerId: 'a2',
    componentsUrl: '/models/A2/a2-comprehensive-components.json',
    name: 'A-2 文科综合楼',
  },
  {
    modelKey: 'A11',
    bld: 'A11',
    layerId: 'a11',
    componentsUrl: '/models/A11/a11-components.json',
    name: 'A-11 风雨操场',
  },
  {
    modelKey: 'DORM',
    bld: 'DORM',
    layerId: 'ifc-dorm',
    componentsUrl: '/models/IFC/dormitory-components.json',
    name: 'A-5-1 宿舍楼（共享构件类型）',
  },
];

const dormLayerIds = ifcLayers
  .filter((layer) => layer.url && /dormitory\.ifc/i.test(layer.url))
  .map((layer) => layer.id);

const dormInstances = dormLayerIds.map((layerId, index) => {
  const layer = modelByLayer.get(layerId);
  const num = String(index + 1).padStart(2, '0');
  return {
    code: `WSH-BIM-BLD-DORM-${num}`,
    layerId,
    name: layer?.name ?? `宿舍楼${index + 1}`,
    origin: layer?.origin ?? null,
    rotation: layer?.rotation ?? 0,
    scale: layer?.scale ?? 1,
    heightOffset: layer?.heightOffset ?? 0,
    size: layer?.size ?? null,
    local: parseLocalFromOrigin(layer, campusOrigin),
    modelKey: 'DORM',
  };
});

const sourceChecksums = {
  'data/manifest.json': sha256(manifestText),
  'data/devices.json': sha256(devicesText),
  'data/campus-buildings.geojson': sha256(geoText),
  'src/data/campusPlan.ts': sha256(planTsText),
};

// ---------------- 构件语义索引 ----------------

fs.mkdirSync(OUT_COMPONENTS, { recursive: true });

const componentIndexByModel = {};
const modelStoreysByKey = {};
const componentFiles = [];
const allModelStats = {};

for (const model of COMPONENT_MODELS) {
  const compPath = path.join(PUB, model.componentsUrl.replace(/^\//, ''));
  const compText = readText(compPath);
  const compJson = JSON.parse(compText);
  sourceChecksums[model.componentsUrl.replace(/^\//, '')] = sha256(compText);

  const storeys = [];
  const storeyByName = new Map();
  const components = [];

  const walk = (nodes, inheritedStorey) => {
    for (const node of nodes ?? []) {
      if (node.nodeName) {
        const storeyName = node.storey || inheritedStorey || null;
        components.push({ node, storeyName });
        continue;
      }
      if (node.ifcType === 'IfcBuildingStorey' || String(node.id ?? '').startsWith('st-')) {
        const parsed = storeyFromLabel(node.label);
        const name = node.storey || parsed.name;
        if (!storeyByName.has(name)) {
          const seg = storeySegment(name);
          const entry = {
            code: `WSH-BIM-BLD-${model.bld}-SL-${seg}`,
            seg,
            name,
            elevation: parsed.elevation,
            componentCount: 0,
            componentCodes: [],
          };
          storeyByName.set(name, entry);
          storeys.push(entry);
        }
        if (node.children?.length) walk(node.children, name);
        continue;
      }
      if (node.children?.length) walk(node.children, inheritedStorey);
    }
  };
  walk(compJson.nodes ?? [], null);

  // 把「其他标高（基础与中间结构层）」里的叶子楼层名也纳入注册表（标记 auxiliary），
  // 保证每个构件都有非空 storeyCode，同时把主楼层与辅助标高区分开。
  const auxCounts = new Map();
  for (const { storeyName } of components) {
    if (!storeyName || storeyByName.has(storeyName)) continue;
    auxCounts.set(storeyName, (auxCounts.get(storeyName) ?? 0) + 1);
  }
  for (const [name, count] of auxCounts) {
    const seg = auxStoreySegment(name);
    const elevation = /^-?\d+(?:\.\d+)?$/.test(name) ? Number(name) : null;
    const entry = {
      code: `WSH-BIM-BLD-${model.bld}-SL-AUX-${seg}`,
      seg: `AUX-${seg}`,
      name,
      elevation,
      auxiliary: true,
      componentCount: count,
      componentCodes: [],
    };
    storeyByName.set(name, entry);
    storeys.push(entry);
  }

  const records = components.map(({ node, storeyName }, index) => {
    const seq = String(index + 1).padStart(5, '0');
    const code = `WSH-BIM-CMP-${model.bld}-${seq}`;
    const storey = storeyByName.get(storeyName) ?? null;
    if (storey) {
      storey.componentCount += 1;
      storey.componentCodes.push(code);
    }
    return {
      code,
      buildingCode: model.modelKey === 'DORM' ? 'WSH-BIM-BLD-DORM' : `WSH-BIM-BLD-${model.bld}`,
      modelKey: model.modelKey,
      layerId: model.layerId,
      nodeName: node.nodeName,
      globalId: node.globalId ?? null,
      name: node.name ?? node.label ?? '',
      ifcType: node.ifcType ?? '',
      category: node.category ?? null,
      storey: storeyName,
      storeyCode: storey?.code ?? null,
      triangles: node.triangles ?? 0,
      size: node.size ?? null,
      bottomElevation: node.bottomElevation ?? null,
      topElevation: node.topElevation ?? null,
    };
  });

  const outFile = path.join(OUT_COMPONENTS, `${model.modelKey}.json`);
  const outObj = {
    schema: SCHEMA_COMPONENTS,
    version: VERSION,
    codingScheme: CODING_SCHEME,
    modelKey: model.modelKey,
    buildingCode: model.modelKey === 'DORM' ? 'WSH-BIM-BLD-DORM' : `WSH-BIM-BLD-${model.bld}`,
    layerIds:
      model.modelKey === 'DORM'
        ? dormLayerIds
        : [model.layerId],
    sourceUrl: model.componentsUrl,
    sourceSchema: compJson.schema ?? null,
    sourceFile: compJson.source?.fileName ?? null,
    sourceChecksum: sourceChecksums[model.componentsUrl.replace(/^\//, '')],
    notes: model.modelKey === 'DORM'
      ? 'DORM 为共享构件类型：20 栋宿舍楼实例共用同一套构件编码（WSH-BIM-CMP-DORM-xxxxx），实例编码见 registry.buildings 的 WSH-BIM-BLD-DORM-01…20。'
      : '构件编码按构件清单顺序分配并在本版本固化，GlobalId/nodeName 作为溯源字段保留。',
    storeys: storeys.map(({ componentCodes, ...rest }) => ({ ...rest, auxiliary: Boolean(rest.auxiliary) })),
    componentCount: records.length,
    components: records,
  };
  fs.writeFileSync(outFile, compact(outObj));
  componentFiles.push({
    modelKey: model.modelKey,
    url: `/data/semantic/components/${model.modelKey}.json`,
    count: records.length,
    bytes: fs.statSync(outFile).size,
    checksum: sha256(readText(outFile)),
  });
  componentIndexByModel[model.modelKey] = { records, storeys, storeyByName, byNodeName: new Map(records.map((r) => [r.nodeName, r])) };
  modelStoreysByKey[model.modelKey] = storeys;
  allModelStats[model.modelKey] = {
    objects: records.length,
    triangles: records.reduce((sum, item) => sum + (item.triangles ?? 0), 0),
    storeys: storeys.length,
    sourceFile: compJson.source?.fileName ?? null,
    sourceSchema: compJson.source?.ifcSchema ?? null,
    size: compJson.source?.size ?? null,
  };
}

// ---------------- BIM 楼栋实体 ----------------

const b01Manifest = (manifest.buildings ?? []).find((b) => b.code === 'B01') ?? null;
const buildings = [];

function storeyListForModel(modelKey, namespaceCode) {
  const storeys = modelStoreysByKey[modelKey] ?? [];
  return storeys.map((s) => ({
    code: s.code,
    name: s.name,
    elevation: s.elevation,
    auxiliary: Boolean(s.auxiliary),
    componentCount: s.componentCount,
  }));
}

for (const model of COMPONENT_MODELS) {
  if (model.modelKey === 'DORM') continue;
  const layer = modelByLayer.get(model.layerId);
  if (!layer) continue;
  const code = `WSH-BIM-BLD-${model.bld}`;
  buildings.push({
    code,
    name: layer.name,
    domain: 'BIM',
    modelKey: model.modelKey,
    layerId: model.layerId,
    componentNamespace: model.modelKey,
    componentsUrl: `/data/semantic/components/${model.modelKey}.json`,
    standards: ['IFC 2X3', 'ISO 16739-1 / GB/T 25507'],
    componentCount: allModelStats[model.modelKey].objects,
    triangleCount: allModelStats[model.modelKey].triangles,
    size: layer.size ?? null,
    origin: layer.origin ?? null,
    rotation: layer.rotation ?? 0,
    scale: layer.scale ?? 1,
    heightOffset: layer.heightOffset ?? 0,
    local: parseLocalFromOrigin(layer, campusOrigin),
    storeys: storeyListForModel(model.modelKey),
    metadata:
      model.modelKey === 'A1' && b01Manifest
        ? {
            type: b01Manifest.type,
            floors: b01Manifest.floors,
            height: b01Manifest.height,
            areaPlan: b01Manifest.area,
            source: 'manifest.json buildings[code=B01]',
          }
        : { type: null, floors: null, height: null, areaPlan: null, source: 'manifest.json modelLayers' },
  });
}

for (const instance of dormInstances) {
  buildings.push({
    code: instance.code,
    name: instance.name,
    domain: 'BIM',
    modelKey: 'DORM',
    layerId: instance.layerId,
    componentNamespace: 'DORM',
    componentsUrl: '/data/semantic/components/DORM.json',
    standards: ['IFC 2X3', 'ISO 16739-1 / GB/T 25507'],
    componentCount: allModelStats.DORM.objects,
    triangleCount: allModelStats.DORM.triangles,
    size: instance.size,
    origin: instance.origin,
    rotation: instance.rotation,
    scale: instance.scale,
    heightOffset: instance.heightOffset,
    local: instance.local,
    storeys: storeyListForModel('DORM'),
    metadata: {
      type: '学生公寓',
      floors: 6,
      height: instance.size?.height ?? null,
      areaPlan: null,
      source: 'manifest.json modelLayers（与 WSH-BIM-BLD-DORM-01 共用 A-5-1 宿舍楼 IFC）',
      sharedType: 'WSH-BIM-BLD-DORM-01',
    },
  });
}

// ---------------- GIS 实体 ----------------

const gisBuildings = [];
if (b01Manifest) {
  gisBuildings.push({
    code: 'WSH-GIS-BLD-B01',
    name: b01Manifest.name,
    sourceCode: b01Manifest.code,
    domain: 'GIS',
    type: b01Manifest.type,
    area: b01Manifest.area,
    floors: b01Manifest.floors,
    height: b01Manifest.height,
    local: b01Manifest.local ?? null,
    provenance: 'manifest.json buildings（总平面栅格/矢量 B01 台账）',
    sameAs: ['WSH-BIM-BLD-A1'],
  });
}

const gisFootprints = [];
const fpCounters = new Map();
for (const feature of geo.features ?? []) {
  const p = feature.properties ?? {};
  const rawCode = String(p.code ?? 'UNK');
  const idx = (fpCounters.get(rawCode) ?? 0) + 1;
  fpCounters.set(rawCode, idx);
  gisFootprints.push({
    code: `WSH-GIS-FP-${sanitize(rawCode)}-${String(idx).padStart(2, '0')}`,
    name: p.name ?? '未命名体块',
    sourceCode: rawCode,
    area: round(p.area, 1),
    width: round(p.w, 1),
    height: round(p.h, 1),
    buildingHeight: p.height ?? null,
    levels: p.levels ?? null,
    domain: 'GIS',
    provenance: 'campus-buildings.geojson（DWG 总平面提取体块，仅几何轮廓，不含构件）',
    sameAs: [],
  });
}

const pois = [];
const poiBlock = planTsText.match(/export const POIS: PoiPlan\[\] = \[([\s\S]*?)\];/);
if (poiBlock) {
  const re = /\{\s*name:\s*'([^']+)',\s*category:\s*'([^']+)',\s*x:\s*([\d.]+),\s*y:\s*([\d.]+)\s*\}/g;
  let m;
  let i = 0;
  while ((m = re.exec(poiBlock[1]))) {
    i += 1;
    pois.push({
      code: `WSH-GIS-POI-${String(i).padStart(2, '0')}`,
      name: m[1],
      category: m[2],
      x: Number(m[3]),
      y: Number(m[4]),
      domain: 'GIS',
      provenance: 'campusPlan.ts POIS（DWG 标注点，校园局部坐标 X 东 / Y 北）',
    });
  }
}

// ---------------- IoT 设备 / 房间 / 系统 ----------------

const deviceBuildingBim = {
  B01: 'WSH-BIM-BLD-A1',
  DORM01: 'WSH-BIM-BLD-DORM-01',
};
const deviceBuildingModel = {
  B01: { modelKey: 'A1', layerId: 'a1' },
  DORM01: { modelKey: 'DORM', layerId: 'ifc-dorm' },
};

const floorByStoreyKey = new Map();
const floors = [];
for (const f of devices.floors ?? []) {
  const buildingCode = deviceBuildingBim[f.buildingId] ?? null;
  const modelInfo = deviceBuildingModel[f.buildingId];
  const storeyName = normalizeDeviceStorey(f.storey);
  const compModel = modelInfo ? componentIndexByModel[modelInfo.modelKey] : null;
  const storeyRecord = compModel?.storeyByName.get(storeyName) ?? null;
  const entry = {
    code: `WSH-SEM-FLR-${f.id}`,
    sourceId: f.id,
    name: f.name,
    buildingId: f.buildingId,
    buildingCode,
    modelLayerId: modelInfo?.layerId ?? null,
    storey: f.storey,
    level: f.level,
    elevation: f.elevation,
    sameAsBimStoreyCode: storeyRecord?.code ?? null,
    provenance: 'devices.json floors（演示台账楼层；与 BIM 楼层按层号对齐）',
  };
  floors.push(entry);
  floorByStoreyKey.set(`${f.buildingId}|${storeyName}`, entry);
}

function normalizeDeviceStorey(storey) {
  const value = String(storey ?? '').trim();
  const m = value.match(/^F(\d+)$/i);
  if (m) return `${Number(m[1])}F`;
  return value;
}

const rooms = [];
const roomById = new Map();
for (const r of devices.rooms ?? []) {
  const floor = floors.find((item) => item.sourceId === r.floorId) ?? null;
  const entry = {
    code: `WSH-SEM-ROOM-${r.id}`,
    sourceId: r.id,
    name: r.name,
    buildingId: r.buildingId,
    buildingCode: deviceBuildingBim[r.buildingId] ?? null,
    floorId: r.floorId,
    floorCode: floor?.code ?? null,
    centerLocal: r.centerLocal ?? null,
    approx: true,
    provenance: `devices.json rooms（source=${r.source ?? 'footprint-quadrant'}，按建筑外框四象限推算，不是真实房间轮廓）`,
  };
  rooms.push(entry);
  roomById.set(r.id, entry);
}

const SYS_MAP = {
  电气: { kind: 'circuit', system: 'ELEC', label: '配电回路' },
  暖通: { kind: 'pipeline', system: 'HVAC', label: '暖通管路' },
  给排水: { kind: 'pipeline', system: 'PLUMB', label: '给排水管路' },
  消防: { kind: 'circuit', system: 'FIRE', label: '消防联动回路' },
  安防: { kind: 'circuit', system: 'SEC', label: '安防弱电回路' },
  停车管理: { kind: 'circuit', system: 'PARK', label: '停车管理回路' },
  供电: { kind: 'circuit', system: 'POWER', label: '供电回路' },
  弱电: { kind: 'circuit', system: 'WEAK', label: '弱电回路' },
};

const floorById = new Map(floors.map((f) => [f.sourceId, f]));
const buildingNameById = new Map((devices.buildings ?? []).map((b) => [b.id, b.name]));
const systemMap = new Map();
const deviceEntries = [];
const deviceSystemLinks = [];
const deviceMountedOn = [];
const edgeFloorRooms = [];
const edgeRoomDevices = [];

for (const room of rooms) {
  if (room.floorCode) edgeFloorRooms.push({ floor: room.floorCode, room: room.code, relation: 'hasRoom' });
}

for (const d of devices.devices ?? []) {
  const buildingCode = deviceBuildingBim[d.buildingId] ?? null;
  const modelInfo = deviceBuildingModel[d.buildingId];
  const floor = d.floorId ? floorById.get(d.floorId) ?? null : null;
  const room = d.roomId ? roomById.get(d.roomId) ?? null : null;
  let componentCode = null;
  if (d.componentNodeName && modelInfo) {
    const comp = componentIndexByModel[modelInfo.modelKey]?.byNodeName.get(d.componentNodeName) ?? null;
    if (comp) componentCode = comp.code;
  }
  const sysInfo = SYS_MAP[d.category] ?? null;
  const code = `WSH-IOT-DEV-${d.id}`;
  const entry = {
    code,
    sourceId: d.id,
    name: d.name,
    type: d.type,
    category: d.category,
    status: d.status,
    locateBasis: d.locateBasis,
    buildingId: d.buildingId,
    buildingCode,
    modelLayerId: modelInfo?.layerId ?? null,
    floorId: d.floorId ?? null,
    floorCode: floor?.code ?? null,
    floorName: floor?.name ?? null,
    roomId: d.roomId ?? null,
    roomCode: room?.code ?? null,
    roomName: room?.name ?? null,
    componentNodeName: d.componentNodeName ?? null,
    componentCode,
    anchorLocal: d.anchorLocal ?? null,
    updatedAt: d.updatedAt ?? null,
    attrs: d.attrs ?? {},
    provenance: `devices.json (source=${d.source ?? devices.source ?? 'demo'}${d.source === 'ledger' ? '' : '，演示数据，非校方真实设备台账'})`,
  };
  deviceEntries.push(entry);
  if (room) edgeRoomDevices.push({ room: room.code, device: code, relation: 'hasDevice' });
  if (componentCode && d.componentNodeName) {
    deviceMountedOn.push({
      device: code,
      component: componentCode,
      componentNodeName: d.componentNodeName,
      modelLayerId: modelInfo?.layerId ?? null,
      relation: 'mountedOn',
      provenance: 'devices.json componentNodeName → IFC 构件索引（nodeName 匹配）',
    });
  }
  if (sysInfo) {
    const floorSeg = floor
      ? floor.level !== null && floor.level < 0
        ? `B${Math.abs(floor.level)}`
        : sanitize(floor.storey || floor.sourceId.split('-').pop())
      : 'ALL';
    const sysCode = `WSH-IOT-${sysInfo.kind === 'circuit' ? 'CIR' : 'PIPE'}-${sanitize(d.buildingId)}-${floorSeg}-${sysInfo.system}`;
    if (!systemMap.has(sysCode)) {
      systemMap.set(sysCode, {
        code: sysCode,
        kind: sysInfo.kind,
        system: sysInfo.system,
        systemLabel: sysInfo.label,
        name: `${buildingNameById.get(d.buildingId) ?? d.buildingId}${floor ? floor.name : '全楼'}${sysInfo.label}`,
        buildingId: d.buildingId,
        buildingCode,
        floorId: floor?.sourceId ?? null,
        floorCode: floor?.code ?? null,
        floorName: floor?.name ?? null,
        provenance: 'derived:demo-grouped',
        inferred: true,
        note: '按设备类别 + 楼层分组推导的演示系统/回路/管线，未接入校方真实回路或管线台账；仅用于演示拓扑查询链路。',
        deviceCodes: [],
      });
    }
    const sys = systemMap.get(sysCode);
    sys.deviceCodes.push(code);
    deviceSystemLinks.push({
      device: code,
      system: sysCode,
      systemKind: sysInfo.kind,
      relation: sysInfo.kind === 'circuit' ? 'fedBy' : 'connectedTo',
      provenance: 'derived:demo-grouped',
    });
  }
}

const systems = [...systemMap.values()];

// ---------------- 输出 registry.json ----------------

const totalComponents = Object.values(allModelStats).reduce((sum, item) => sum + item.objects, 0);
const totalTriangles = Object.values(allModelStats).reduce((sum, item) => sum + item.triangles, 0);

const registry = {
  schema: SCHEMA_REGISTRY,
  version: VERSION,
  publishedAt: PUBLISHED_AT,
  campus: {
    code: 'WSH',
    name: manifest.campus?.name ?? '万山湖校区',
    origin: campusOrigin,
  },
  codingScheme: {
    id: CODING_SCHEME,
    rule: 'WSH-{DOMAIN}-{CLASS}-{NAMESPACE}-{SEQ/SEG}',
    domains: {
      BIM: '建筑信息模型（IFC 构件 / 楼层 / 楼栋实例）',
      GIS: '地理信息与总平面（楼栋台账 / 体块轮廓 / 标注 POI）',
      IOT: '物联网设备与系统（设备台账 / 演示回路与管线）',
      SEM: '语义公共实体（楼层 / 房间等跨源对齐对象）',
    },
    patterns: {
      bimBuilding: 'WSH-BIM-BLD-{BUILDING}',
      bimStorey: 'WSH-BIM-BLD-{MODEL}-SL-{SEG}',
      bimComponent: 'WSH-BIM-CMP-{MODEL}-{SEQ5}',
      gisBuilding: 'WSH-GIS-BLD-{CODE}',
      gisFootprint: 'WSH-GIS-FP-{CODE}-{NN}',
      gisPoi: 'WSH-GIS-POI-{NN}',
      semanticFloor: 'WSH-SEM-FLR-{SOURCE_ID}',
      semanticRoom: 'WSH-SEM-ROOM-{SOURCE_ID}',
      iotDevice: 'WSH-IOT-DEV-{SOURCE_ID}',
      iotCircuit: 'WSH-IOT-CIR-{BUILDING}-{FLOOR}-{SYSTEM}',
      iotPipeline: 'WSH-IOT-PIPE-{BUILDING}-{FLOOR}-{SYSTEM}',
    },
    examples: [
      'WSH-BIM-BLD-A1',
      'WSH-BIM-BLD-A2',
      'WSH-BIM-BLD-DORM-12',
      'WSH-BIM-BLD-A1-SL-03F',
      'WSH-BIM-CMP-A1-00001',
      'WSH-SEM-FLR-B01-F3',
      'WSH-SEM-ROOM-B01-F3-NW',
      'WSH-IOT-DEV-B01-DEV-0001',
      'WSH-IOT-CIR-B01-F3-ELEC',
      'WSH-GIS-BLD-B01',
      'WSH-GIS-POI-01',
    ],
  },
  standards: [
    { id: 'IFC', reference: 'ISO 16739-1 / GB/T 25507', usage: '构件几何、类别、楼层、GlobalId 溯源' },
    { id: 'OGC 3D Tiles', reference: '1.1', usage: '校园地形/倾斜摄影流式加载图层' },
    { id: 'CityGML', reference: '3.0', usage: 'GIS 楼栋体块与城市级语义分工参考' },
    { id: 'ISO 23247', reference: 'Digital Twin framework', usage: '面向运维用途、保持同步的数字表示与可追溯数据口径' },
  ],
  datasets: [
    { id: 'bim-components', description: 'IFC 逐构件清单（A-1/A-2/A-11/DORM）', files: componentFiles, version: VERSION },
    { id: 'gis-plan', description: '总平面体块 / 建筑台账 / POI 标注', checksum: sourceChecksums['data/campus-buildings.geojson'] },
    { id: 'iot-devices', description: '设备台账（演示数据）', file: '/data/devices.json', checksum: sourceChecksums['data/devices.json'], provenance: devices.source ?? 'demo' },
  ],
  sourceChecksums,
  provenance: {
    bim: 'IFC2X3 构件索引（a1/a2/a11/dorm components JSON），构件编码由语义底板固化，GlobalId 与 nodeName 保留溯源',
    gis: 'manifest.json（B01 建筑台账）+ campus-buildings.geojson（DWG 总平面体块）+ campusPlan.ts POIS（DWG 标注点）',
    iot: `devices.json（source=${devices.source ?? 'demo'}，演示设备台账）`,
    systems: 'derived:demo-grouped —— 按设备类别 + 楼层推导的演示回路/管线分组，未接入校方真实台账',
  },
  limitations: [
    '设备台账为演示数据（devices.json source=demo），非校方真实设备台账。',
    '房间为建筑外框四象限推算（source=footprint-quadrant），不是真实房间轮廓或房间面积；宿舍楼楼层标高与房间中心已按当前 IFC 楼层标高与建筑外框重算。',
    '设备—回路/管线关系为 derived:demo-grouped 演示推导，不代表真实配电/给排水/暖通拓扑。',
    'DORM 构件为共享类型：20 栋宿舍楼实例共用同一套构件编码；实例只作为拓扑中的建筑节点。',
    'GIS 总平面体块仅表示轮廓与层数示意，不含构件；当前只建立了 B01 ↔ WSH-BIM-BLD-A1 一条同物关联。',
    '构件与房间之间除设备挂载（device→component）外，尚未从 IFC 空间边界提取逐构件房间归属。',
    '设备点位（2026-12-19 重绑定）：53/54 台演示设备绑定当前 IFC 真实构件，其中 8 台停车检测终端绑定 -1F 真实停车位构件（IfcBuildingElementProxy），其余 45 台按楼层与房间方位就近匹配真实柱 / 墙 / 板作为演示安装宿主；点位取宿主构件几何中心并随模型位姿实时解析。室外箱变因当前 BIM 不含室外设备/场地构件暂未上图。',
  ],
  buildings,
  gisBuildings,
  gisFootprints,
  pois,
  floors,
  rooms,
  devices: deviceEntries,
  systems,
  stats: {
    bimBuildings: buildings.length,
    bimModels: COMPONENT_MODELS.length,
    bimStoreys: COMPONENT_MODELS.reduce((sum, m) => sum + modelStoreysByKey[m.modelKey].length, 0),
    components: totalComponents,
    triangles: totalTriangles,
    gisBuildings: gisBuildings.length,
    gisFootprints: gisFootprints.length,
    pois: pois.length,
    floors: floors.length,
    rooms: rooms.length,
    devices: deviceEntries.length,
    circuits: systems.filter((s) => s.kind === 'circuit').length,
    pipelines: systems.filter((s) => s.kind === 'pipeline').length,
    deviceComponentLinks: deviceMountedOn.length,
  },
  modelStats: allModelStats,
  componentFiles,
};

// ---------------- 输出 topology.json ----------------

const buildingStoreys = {};
for (const b of buildings) {
  const modelKey = b.componentNamespace;
  const storeys = modelStoreysByKey[modelKey] ?? [];
  buildingStoreys[b.code] = storeys.map((s) => s.code);
}

const storeyComponents = {};
for (const model of COMPONENT_MODELS) {
  const storeys = modelStoreysByKey[model.modelKey] ?? [];
  for (const s of storeys) storeyComponents[s.code] = s.componentCount;
}

const topology = {
  schema: SCHEMA_TOPOLOGY,
  version: VERSION,
  codingScheme: CODING_SCHEME,
  publishedAt: PUBLISHED_AT,
  note: '构件级楼层—构件边通过 components/<KEY>.json 的 storeyCode 字段关联，文件内已逐构件写入，不在本文件重复展开 3 万余条边；其余跨源拓扑边在本文件列明。',
  relationTypes: {
    hasStorey: 'BIM 楼栋 → 楼层（WSH-BIM-BLD-* → WSH-BIM-BLD-*-SL-*）',
    hasComponent: '楼层 → 构件（见 components/*.json storeyCode）',
    hasFloor: '语义楼层（演示台账楼层，sameAsBimStoreyCode 对齐 BIM 楼层）',
    hasRoom: '楼层 → 房间（四象限推算）',
    hasDevice: '房间 → IoT 设备',
    mountedOn: 'IoT 设备 → BIM 构件（componentNodeName 匹配）',
    fedBy: '设备 → 配电/消防/安防/停车管理回路（derived:demo-grouped）',
    connectedTo: '设备 → 暖通/给排水管路（derived:demo-grouped）',
    sameAs: 'GIS 建筑 ↔ BIM 楼栋同物关联',
  },
  summary: {
    nodes: {
      bimBuildings: buildings.length,
      bimStoreys: Object.keys(storeyComponents).length,
      components: totalComponents,
      floors: floors.length,
      rooms: rooms.length,
      devices: deviceEntries.length,
      systems: systems.length,
      gisBuildings: gisBuildings.length,
      gisFootprints: gisFootprints.length,
      pois: pois.length,
    },
    edges: {
      buildingStoreys: Object.values(buildingStoreys).reduce((sum, arr) => sum + arr.length, 0),
      storeyComponents: totalComponents,
      floorRooms: edgeFloorRooms.length,
      roomDevices: edgeRoomDevices.length,
      deviceMountedOn: deviceMountedOn.length,
      deviceSystemLinks: deviceSystemLinks.length,
    },
  },
  buildingStoreys,
  storeyComponents,
  floorRooms: edgeFloorRooms,
  roomDevices: edgeRoomDevices,
  deviceMountedOn,
  deviceSystemLinks,
  sameAs: gisBuildings
    .filter((g) => g.sameAs?.length)
    .flatMap((g) => g.sameAs.map((bim) => ({ gis: g.code, bim, basis: '总平面 B01 与 BIM a1 名称/编号对照' }))),
  componentsFile: {
    directory: '/data/semantic/components/',
    edgeField: 'storeyCode',
    files: componentFiles.map(({ modelKey, url, count }) => ({ modelKey, url, count })),
  },
};

fs.writeFileSync(path.join(OUT, 'registry.json'), compact(registry));
fs.writeFileSync(path.join(OUT, 'topology.json'), compact(topology));

console.log(
  JSON.stringify(
    {
      ok: true,
      version: VERSION,
      dir: OUT,
      stats: registry.stats,
      files: {
        registryBytes: fs.statSync(path.join(OUT, 'registry.json')).size,
        topologyBytes: fs.statSync(path.join(OUT, 'topology.json')).size,
        componentFiles: componentFiles.map((f) => ({ modelKey: f.modelKey, count: f.count, bytes: f.bytes })),
      },
    },
    null,
    2
  )
);
