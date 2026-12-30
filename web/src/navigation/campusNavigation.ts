/**
 * 校内步行导航（真实道路中心线路网）。
 *
 * 路网来源：《ACAD-S1-03 道路平面图》道路中线与「道路名称」标注图层（30 条命名道路），
 * 经交叉打断、断口短接并补充南门门区接入段（图纸「南门路」图层 / 标注名「前门路」）后导出为 roadNetwork.json（见 work/dwg-terrain/build_nav_network.py）。
 * 地点优先取真实来源：校正后的总平面 POI 与模型当前位姿（实时读取 modelPose）。
 * 路线在道路网络上用 Dijkstra 求最短路，路径折线完全沿道路中线；起终点不在道路上时，
 * 仅在两端补短距离步行接入段。距离为路径几何长度，耗时按 1.25 m/s 估算，不作为测绘或无障碍导航依据。
 */

import roadNetworkData from './roadNetwork.json';

export interface NavPoint {
  x: number;
  y: number;
}

export interface NavPlace extends NavPoint {
  id: string;
  name: string;
  group: string;
  kind: 'poi' | 'model';
}

export interface NavStep {
  text: string;
  distance: number;
}

export interface NavRoute {
  from: NavPlace;
  to: NavPlace;
  path: NavPoint[];
  /** 路径几何总长度（米，含两端短距离步行接入） */
  distance: number;
  /** 沿道路中线的长度（米） */
  roadDistance: number;
  /** 起点步行接入最近道路的距离（米） */
  accessFrom: number;
  /** 终点从最近道路步行接入的距离（米） */
  accessTo: number;
  /** 按 1.25 m/s 估算的步行分钟数 */
  minutes: number;
  steps: NavStep[];
  /** 路线依据（道路中线来源），便于界面与调试展示 */
  roadNetwork: string;
  /** 仍为简化/参考路线：道路中线来自设计图纸，非实时实测路况 */
  schematic: true;
}

interface RawRoadEdge {
  a: number;
  b: number;
  road: string;
  length: number;
  pts: number[][];
}

interface RoadNetworkData {
  version: string;
  source: string;
  supplement?: string;
  crs?: string;
  offset?: number[];
  nodes: number[][];
  edges: RawRoadEdge[];
}

interface RoadEdge {
  id: number;
  a: number;
  b: number;
  road: string;
  points: NavPoint[];
  /** 每个折线顶点对应的累计里程（米） */
  cum: number[];
  length: number;
}

interface AdjEntry {
  to: number;
  cost: number;
  edgeId: number;
  fromS: number;
  toS: number;
}

interface RoadSnap {
  edgeId: number;
  s: number;
  point: NavPoint;
  distance: number;
}

interface PathHop {
  edgeId: number;
  fromS: number;
  toS: number;
}

const NETWORK = roadNetworkData as RoadNetworkData;
const ROAD_NETWORK_LABEL = 'S1-03 道路平面图 · 道路中线';

const NODES: NavPoint[] = NETWORK.nodes.map(([x, y]) => ({ x, y }));

const EDGES: RoadEdge[] = NETWORK.edges.map((edge, id) => {
  const points = edge.pts.map(([x, y]) => ({ x, y }));
  const cum = [0];
  for (let i = 1; i < points.length; i += 1) {
    cum.push(cum[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  }
  return { id, a: edge.a, b: edge.b, road: edge.road, points, cum, length: cum[cum.length - 1] };
});

const ADJACENCY: AdjEntry[][] = NODES.map(() => []);
for (const edge of EDGES) {
  ADJACENCY[edge.a].push({ to: edge.b, cost: edge.length, edgeId: edge.id, fromS: 0, toS: edge.length });
  if (edge.b !== edge.a) {
    ADJACENCY[edge.b].push({ to: edge.a, cost: edge.length, edgeId: edge.id, fromS: edge.length, toS: 0 });
  }
}

const distanceOf = (a: NavPoint, b: NavPoint): number => Math.hypot(a.x - b.x, a.y - b.y);

function pointAt(edge: RoadEdge, s: number): NavPoint {
  const total = edge.length;
  const clamped = Math.max(0, Math.min(total, s));
  for (let i = 0; i < edge.points.length - 1; i += 1) {
    if (clamped <= edge.cum[i + 1] || i === edge.points.length - 2) {
      const segment = edge.cum[i + 1] - edge.cum[i];
      const t = segment > 1e-9 ? (clamped - edge.cum[i]) / segment : 0;
      const a = edge.points[i];
      const b = edge.points[i + 1];
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
  }
  return { ...edge.points[edge.points.length - 1] };
}

/** 取道路折线 [fromS, toS] 之间的几何（自动保留途经折点与方向） */
function sampleEdge(edge: RoadEdge, fromS: number, toS: number): NavPoint[] {
  const lo = Math.min(fromS, toS);
  const hi = Math.max(fromS, toS);
  const result: NavPoint[] = [pointAt(edge, fromS)];
  const inner: NavPoint[] = [];
  for (let i = 1; i < edge.points.length - 1; i += 1) {
    const s = edge.cum[i];
    if (s > lo + 0.05 && s < hi - 0.05) inner.push(edge.points[i]);
  }
  if (toS >= fromS) result.push(...inner);
  else result.push(...inner.reverse());
  result.push(pointAt(edge, toS));
  return result;
}

function snapToRoad(point: NavPoint): RoadSnap {
  let best: RoadSnap | null = null;
  for (const edge of EDGES) {
    for (let i = 0; i < edge.points.length - 1; i += 1) {
      const a = edge.points[i];
      const b = edge.points[i + 1];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const segLen = edge.cum[i + 1] - edge.cum[i];
      if (segLen < 1e-6) continue;
      const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (segLen * segLen)));
      const qx = a.x + dx * t;
      const qy = a.y + dy * t;
      const d = Math.hypot(point.x - qx, point.y - qy);
      if (!best || d < best.distance) {
        best = { edgeId: edge.id, s: edge.cum[i] + segLen * t, point: { x: qx, y: qy }, distance: d };
      }
    }
  }
  if (!best) throw new Error('道路网络为空，无法吸附起终点');
  return best;
}

function shortestRoadPath(
  startSnap: RoadSnap,
  endSnap: RoadSnap
): { hops: PathHop[]; length: number } | null {
  const count = NODES.length;
  const S = count;
  const T = count + 1;
  const total = count + 2;
  const startEdge = EDGES[startSnap.edgeId];
  const endEdge = EDGES[endSnap.edgeId];

  const dist = new Array<number>(total).fill(Number.POSITIVE_INFINITY);
  const visited = new Array<boolean>(total).fill(false);
  const prevNode = new Array<number>(total).fill(-1);
  const prevHop = new Array<PathHop | null>(total).fill(null);
  dist[S] = 0;

  const relax = (from: number, to: number, cost: number, hop: PathHop): void => {
    const candidate = dist[from] + cost;
    if (candidate < dist[to]) {
      dist[to] = candidate;
      prevNode[to] = from;
      prevHop[to] = hop;
    }
  };

  for (let iter = 0; iter < total; iter += 1) {
    let u = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < total; i += 1) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u < 0) break;
    if (u === T) break;
    visited[u] = true;

    if (u === S) {
      if (startEdge.id === endEdge.id) {
        const directCost = Math.abs(endSnap.s - startSnap.s);
        if (dist[S] + directCost < dist[T]) {
          dist[T] = dist[S] + directCost;
          prevNode[T] = S;
          prevHop[T] = { edgeId: startEdge.id, fromS: startSnap.s, toS: endSnap.s };
        }
      }
      relax(S, startEdge.a, startSnap.s, { edgeId: startEdge.id, fromS: startSnap.s, toS: 0 });
      relax(S, startEdge.b, startEdge.length - startSnap.s, {
        edgeId: startEdge.id,
        fromS: startSnap.s,
        toS: startEdge.length,
      });
      continue;
    }

    if (u >= count) continue;

    for (const adj of ADJACENCY[u]) {
      relax(u, adj.to, adj.cost, { edgeId: adj.edgeId, fromS: adj.fromS, toS: adj.toS });
    }
    if (u === endEdge.a) {
      relax(u, T, endSnap.s, { edgeId: endEdge.id, fromS: 0, toS: endSnap.s });
    }
    if (endEdge.b !== endEdge.a && u === endEdge.b) {
      relax(u, T, endEdge.length - endSnap.s, { edgeId: endEdge.id, fromS: endEdge.length, toS: endSnap.s });
    }
  }

  if (!Number.isFinite(dist[T])) return null;
  const hops: PathHop[] = [];
  let cursor = T;
  while (cursor !== S) {
    const hop = prevHop[cursor];
    const previous = prevNode[cursor];
    if (!hop || previous < 0) return null;
    hops.push(hop);
    cursor = previous;
  }
  hops.reverse();
  return { hops, length: dist[T] };
}

const DIRECTIONS = ['北', '东北', '东', '东南', '南', '西南', '西', '西北'];

function directionLabel(from: NavPoint, to: NavPoint): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.hypot(dx, dy) < 1) return '';
  const deg = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
  return DIRECTIONS[Math.round(deg / 45) % 8];
}

function roadActionLabel(road: string): string {
  if (road === '道路连接段') return '经道路连接段';
  if (road === '校园道路') return '沿校园道路';
  return `沿「${road}」`;
}

/** 基于 S1-03 道路中线网络计算两地点间的步行路线；起终点相同或过近时返回 null */
export function buildCampusRoute(from: NavPlace, to: NavPlace): NavRoute | null {
  if (from.id === to.id) return null;
  if (distanceOf(from, to) < 3) return null;

  const startSnap = snapToRoad(from);
  const endSnap = snapToRoad(to);
  const solve = shortestRoadPath(startSnap, endSnap);
  if (!solve) return null;

  // 拼接路线：起点 → 最近道路点 → 沿道路中线 → 终点
  const path: NavPoint[] = [{ x: from.x, y: from.y }];
  const appendPoint = (point: NavPoint): void => {
    const last = path[path.length - 1];
    if (!last || distanceOf(last, point) > 0.08) path.push({ x: point.x, y: point.y });
  };
  appendPoint(startSnap.point);
  const groups: Array<{ road: string; length: number; start: NavPoint; end: NavPoint; points: NavPoint[] }> = [];
  for (const hop of solve.hops) {
    const edge = EDGES[hop.edgeId];
    const segment = sampleEdge(edge, hop.fromS, hop.toS);
    for (const point of segment) appendPoint(point);
    const segmentLength = Math.abs(hop.toS - hop.fromS);
    if (segmentLength < 0.2) continue;
    const segStart = pointAt(edge, hop.fromS);
    const segEnd = pointAt(edge, hop.toS);
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.road === edge.road) {
      lastGroup.length += segmentLength;
      lastGroup.end = segEnd;
      lastGroup.points.push(...segment, segEnd);
    } else {
      groups.push({
        road: edge.road,
        length: segmentLength,
        start: segStart,
        end: segEnd,
        points: [segStart, ...segment, segEnd],
      });
    }
  }
  appendPoint({ x: to.x, y: to.y });

  const accessFrom = startSnap.distance;
  const accessTo = endSnap.distance;
  const roadDistance = groups.reduce((sum, group) => sum + group.length, 0);
  const total = accessFrom + roadDistance + accessTo;

  const steps: NavStep[] = [];
  if (accessFrom >= 1) {
    steps.push({ text: `从「${from.name}」步行至最近道路`, distance: accessFrom });
  }
  for (const group of groups) {
    const dir = directionLabel(group.start, group.end);
    const action = roadActionLabel(group.road);
    const dirText = dir && group.road !== '道路连接段' ? `向${dir}` : '';
    steps.push({
      text: `${action}${dirText}前行`,
      distance: group.length,
    });
  }
  if (accessTo >= 1) {
    steps.push({ text: `从道路步行至「${to.name}」`, distance: accessTo });
  } else {
    steps.push({ text: `到达「${to.name}」`, distance: 0 });
  }

  if (!steps.length) return null;

  return {
    from,
    to,
    path,
    distance: Math.round(total),
    roadDistance: Math.round(roadDistance),
    accessFrom: Math.round(accessFrom),
    accessTo: Math.round(accessTo),
    minutes: Math.max(1, Math.round(total / 1.25 / 60)),
    steps,
    roadNetwork: ROAD_NETWORK_LABEL,
    schematic: true,
  };
}

/** 模型位姿（经纬度）→ 校园局部坐标（与 CampusFrame 使用同一套近似换算） */
export function localFromLngLat(
  origin: { lng: number; lat: number },
  lng: number,
  lat: number
): NavPoint {
  const metersPerDegLat = 110574;
  const metersPerDegLng = 111320 * Math.cos((origin.lat * Math.PI) / 180);
  return {
    x: (lng - origin.lng) * metersPerDegLng,
    y: (lat - origin.lat) * metersPerDegLat,
  };
}

export interface NavModelInput {
  id: string;
  name: string;
  lng: number;
  lat: number;
}

/**
 * 组装导航地点表：
 * - POI 来自校正后的总平面/图纸标注点；
 * - 建筑/宿舍来自模型当前位姿（云端共享位姿优先），跳过与 POI 重复的 A-1。
 */
export function buildNavPlaces(
  pois: Array<{ name: string; x: number; y: number }>,
  models: NavModelInput[],
  origin: { lng: number; lat: number }
): NavPlace[] {
  const places: NavPlace[] = [];
  const seen = new Set<string>();
  for (const poi of pois) {
    const id = `poi:${poi.name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    places.push({
      id,
      name: poi.name,
      group: '校门与地标',
      kind: 'poi',
      x: poi.x,
      y: poi.y,
    });
  }
  for (const model of models) {
    if (model.id === 'a1') continue; // 已有同名 POI（A-1 文科教学楼）
    const id = `model:${model.id}`;
    const local = localFromLngLat(origin, model.lng, model.lat);
    places.push({
      id,
      name: model.name,
      group: model.id.startsWith('ifc-dorm') ? '宿舍生活区' : '教学与场馆',
      kind: 'model',
      x: local.x,
      y: local.y,
    });
  }
  return places;
}
