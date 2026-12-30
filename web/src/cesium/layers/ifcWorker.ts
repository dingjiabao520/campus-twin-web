/**
 * IFC 解析 Web Worker。
 *
 * 背景：A-1 / A-2 / 宿舍楼 IFC 文件体积大（103MB / 68MB / 36MB），
 * 在主线程用 web-ifc 解析会阻塞页面 5~10 秒，拖慢进入场景并造成卡顿。
 * 这里把下载与解析放进 Worker，结果以 Transferable 二进制回传主线程；
 * 主线程只负责贴图/几何封装与入库 IndexedDB，进入场景不再等待模型解析完成。
 */
import { IfcAPI } from 'web-ifc';

interface PlacedGeometryLike {
  color?: { x: number; y: number; z: number; w?: number };
  hasColor?: boolean;
  geomType?: number;
  geometryExpressID: number;
  flatTransformation: number[] | Float64Array;
}

interface FlatMeshLike {
  expressID: number;
  geometries: { size?: () => number; get?: (i: number) => PlacedGeometryLike; length?: number } | PlacedGeometryLike[];
}

interface IfcApiLike {
  SetWasmPath: (path: string, absolute?: boolean) => void;
  Init: () => Promise<void>;
  SetLogLevel: (level: number) => void;
  OpenModel: (data: Uint8Array) => number;
  CloseModel: (modelID: number) => void;
  StreamAllMeshes: (modelID: number, cb: (mesh: FlatMeshLike) => void) => void;
  GetGuidFromExpressId: (modelID: number, expressID: number) => string | number | undefined;
  GetGeometry: (modelID: number, geometryExpressID: number) => {
    GetVertexData: () => number;
    GetVertexDataSize: () => number;
    GetIndexData: () => number;
    GetIndexDataSize: () => number;
    delete: () => void;
  };
  GetVertexArray: (ptr: number, size: number) => Float32Array;
  GetIndexArray: (ptr: number, size: number) => Uint32Array;
}

interface ComponentJsonLike {
  source?: { centerLocal?: [number, number] };
  nodes?: Array<{ globalId?: string; nodeName?: string; ifcType?: string; children?: unknown[] }>;
}

interface WorkerRequest {
  id: number;
  url: string;
  componentsUrl?: string;
  wasmPath?: string;
}

interface ParsedIfcData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  cids: Uint16Array;
  indices: Uint32Array;
  cidNames: string[];
  cidMin: Float32Array;
  cidMax: Float32Array;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

let apiPromise: Promise<IfcApiLike> | null = null;
/** web-ifc WASM 目录（带部署基路径，由主线程随任务下发） */
let wasmBase = '/vendor/';

function getIfcApi(): Promise<IfcApiLike> {
  if (!apiPromise) {
    apiPromise = (async () => {
      const mod = (await import('web-ifc')) as unknown as { IfcAPI: new () => IfcApiLike };
      const api = new mod.IfcAPI();
      api.SetWasmPath(wasmBase, true);
      await api.Init();
      try {
        api.SetLogLevel(4);
      } catch {
        /* 忽略日志级别设置失败 */
      }
      return api;
    })();
    apiPromise.catch(() => {
      apiPromise = null;
    });
  }
  return apiPromise;
}

function growF32(arr: Float32Array, needed: number): Float32Array {
  if (needed <= arr.length) return arr;
  let cap = Math.max(1024, arr.length);
  while (cap < needed) cap = Math.ceil(cap * 1.8);
  const next = new Float32Array(cap);
  next.set(arr);
  return next;
}

function growU8(arr: Uint8Array, needed: number): Uint8Array {
  if (needed <= arr.length) return arr;
  let cap = Math.max(1024, arr.length);
  while (cap < needed) cap = Math.ceil(cap * 1.8);
  const next = new Uint8Array(cap);
  next.set(arr);
  return next;
}

function growU16(arr: Uint16Array, needed: number): Uint16Array {
  if (needed <= arr.length) return arr;
  let cap = Math.max(1024, arr.length);
  while (cap < needed) cap = Math.ceil(cap * 1.8);
  const next = new Uint16Array(cap);
  next.set(arr);
  return next;
}

function growU32(arr: Uint32Array, needed: number): Uint32Array {
  if (needed <= arr.length) return arr;
  let cap = Math.max(1024, arr.length);
  while (cap < needed) cap = Math.ceil(cap * 1.8);
  const next = new Uint32Array(cap);
  next.set(arr);
  return next;
}

function collectGuidNames(nodes: unknown[], map: Map<string, string>): void {
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') continue;
    const node = raw as { globalId?: string; nodeName?: string; ifcType?: string; children?: unknown[] };
    if (node.ifcType && node.globalId && node.nodeName) map.set(node.globalId, node.nodeName);
    if (Array.isArray(node.children) && node.children.length) collectGuidNames(node.children, map);
  }
}

function computeCidBounds(
  positions: Float32Array,
  cids: Uint16Array,
  cidCount: number
): { cidMin: Float32Array; cidMax: Float32Array } {
  const cidMin = new Float32Array(cidCount * 3).fill(Infinity);
  const cidMax = new Float32Array(cidCount * 3).fill(-Infinity);
  for (let i = 0; i < cids.length; i += 1) {
    const cid = cids[i];
    if (cid >= cidCount) continue;
    const vb = i * 3;
    const cb = cid * 3;
    for (let k = 0; k < 3; k += 1) {
      const v = positions[vb + k];
      if (v < cidMin[cb + k]) cidMin[cb + k] = v;
      if (v > cidMax[cb + k]) cidMax[cb + k] = v;
    }
  }
  for (let cid = 0; cid < cidCount; cid += 1) {
    const cb = cid * 3;
    if (!Number.isFinite(cidMin[cb])) {
      cidMin[cb] = cidMin[cb + 1] = cidMin[cb + 2] = 0;
      cidMax[cb] = cidMax[cb + 1] = cidMax[cb + 2] = 0;
    }
  }
  return { cidMin, cidMax };
}

async function parseIfc(url: string, componentsUrl?: string): Promise<ParsedIfcData> {
  if (!componentsUrl) throw new Error('IFC 直读缺少构件清单（components），无法映射构件节点名');
  const compRes = await fetch(componentsUrl, { cache: 'no-store' });
  if (!compRes.ok) throw new Error(`构件清单 ${componentsUrl} 加载失败 ${compRes.status}`);
  const comp = (await compRes.json()) as ComponentJsonLike;
  const guidToName = new Map<string, string>();
  collectGuidNames(comp.nodes ?? [], guidToName);
  const center = comp.source?.centerLocal;
  if (!center || center.length < 2) throw new Error('构件清单缺少 source.centerLocal（pivot）');
  const CX = center[0];
  const CY = center[1];

  const ifcRes = await fetch(url, { cache: 'no-store' });
  if (!ifcRes.ok) throw new Error(`IFC 下载失败 ${ifcRes.status}`);
  const ifcBuf = await ifcRes.arrayBuffer();
  const tFetch = performance.now();
  const t0 = tFetch;

  const api = await getIfcApi();
  const modelID = api.OpenModel(new Uint8Array(ifcBuf));
  let positions = new Float32Array(1536 * 1024 * 3);
  let normals = new Float32Array(1536 * 1024 * 3);
  let colors = new Uint8Array(1536 * 1024 * 4);
  let cids = new Uint16Array(1536 * 1024);
  let indices = new Uint32Array(3072 * 1024);
  let vCount = 0;
  let iCount = 0;
  const cidNames: string[] = [];
  const bboxMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bboxMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let unmatched = 0;
  let meshCount = 0;

  const POS_BASE = 131072;
  const OFFSET = 65536;
  const tmpMapIndex = new Map<number, number>();
  let srcToGlobal = new Int32Array(4096);

  try {
    api.StreamAllMeshes(modelID, (mesh) => {
      const geoms = mesh.geometries;
      const gcount = geoms && typeof (geoms as { size?: () => number }).size === 'function'
        ? (geoms as { size: () => number }).size()
        : (geoms as PlacedGeometryLike[]).length;
      if (!gcount) return;

      const guid = String(api.GetGuidFromExpressId(modelID, mesh.expressID) ?? '');
      let nodeName = guidToName.get(guid);
      if (!nodeName) {
        unmatched += 1;
        nodeName = `ifc-${mesh.expressID}`;
      }
      const cid = cidNames.length;
      if (cid > 65534) throw new Error('构件数超出 Uint16 上限');
      cidNames.push(nodeName);

      const firstVert = vCount;
      tmpMapIndex.clear();

      for (let gi = 0; gi < gcount; gi += 1) {
        const pg: PlacedGeometryLike = (geoms as { get?: (i: number) => PlacedGeometryLike }).get
          ? (geoms as { get: (i: number) => PlacedGeometryLike }).get(gi)
          : (geoms as PlacedGeometryLike[])[gi];
        if ((pg.geomType ?? 0) !== 0) continue;
        const g = api.GetGeometry(modelID, pg.geometryExpressID);
        const va = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize());
        const ia = api.GetIndexArray(g.GetIndexData(), g.GetIndexDataSize());
        const nv = va.length / 6;
        if (!nv || !ia.length) {
          g.delete();
          continue;
        }
        const m = pg.flatTransformation;
        const col = pg.hasColor === false || !pg.color
          ? [230, 230, 232]
          : [
              Math.max(0, Math.min(255, Math.round(pg.color.x * 255))),
              Math.max(0, Math.min(255, Math.round(pg.color.y * 255))),
              Math.max(0, Math.min(255, Math.round(pg.color.z * 255))),
            ];
        if (nv > srcToGlobal.length) srcToGlobal = new Int32Array(Math.ceil(nv * 1.5));

        for (let i = 0; i < nv; i += 1) {
          const x = va[i * 6];
          const y = va[i * 6 + 1];
          const z = va[i * 6 + 2];
          const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
          const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
          const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
          const lx = wx - CX;
          const ly = -wz - CY;
          const lz = wy;
          const nx = va[i * 6 + 3];
          const ny = va[i * 6 + 4];
          const nz = va[i * 6 + 5];
          const tnx0 = m[0] * nx + m[4] * ny + m[8] * nz;
          const tny0 = m[1] * nx + m[5] * ny + m[9] * nz;
          const tnz0 = m[2] * nx + m[6] * ny + m[10] * nz;
          const tnx = tnx0;
          const tny = -tnz0;
          const tnz = tny0;

          const key =
            (Math.round(lx * 1000) + OFFSET) * POS_BASE * POS_BASE +
            (Math.round(ly * 1000) + OFFSET) * POS_BASE +
            (Math.round(lz * 1000) + OFFSET);
          let gv = tmpMapIndex.get(key);
          if (gv === undefined) {
            gv = vCount;
            tmpMapIndex.set(key, gv);
            positions = growF32(positions, (vCount + 1) * 3);
            normals = growF32(normals, (vCount + 1) * 3);
            colors = growU8(colors, (vCount + 1) * 4);
            cids = growU16(cids, vCount + 1);
            positions[vCount * 3] = lx;
            positions[vCount * 3 + 1] = ly;
            positions[vCount * 3 + 2] = lz;
            normals[vCount * 3] = 0;
            normals[vCount * 3 + 1] = 0;
            normals[vCount * 3 + 2] = 0;
            colors[vCount * 4] = col[0];
            colors[vCount * 4 + 1] = col[1];
            colors[vCount * 4 + 2] = col[2];
            colors[vCount * 4 + 3] = 255;
            cids[vCount] = cid;
            if (lx < bboxMin[0]) bboxMin[0] = lx;
            if (ly < bboxMin[1]) bboxMin[1] = ly;
            if (lz < bboxMin[2]) bboxMin[2] = lz;
            if (lx > bboxMax[0]) bboxMax[0] = lx;
            if (ly > bboxMax[1]) bboxMax[1] = ly;
            if (lz > bboxMax[2]) bboxMax[2] = lz;
            vCount += 1;
          }
          normals[gv * 3] += tnx;
          normals[gv * 3 + 1] += tny;
          normals[gv * 3 + 2] += tnz;
          srcToGlobal[i] = gv;
        }

        indices = growU32(indices, iCount + ia.length);
        for (let k = 0; k < ia.length; k += 1) {
          indices[iCount + k] = srcToGlobal[ia[k]];
        }
        iCount += ia.length;
        g.delete();
      }

      for (let v = firstVert; v < vCount; v += 1) {
        const nx = normals[v * 3];
        const ny = normals[v * 3 + 1];
        const nz = normals[v * 3 + 2];
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-8) {
          normals[v * 3] = nx / len;
          normals[v * 3 + 1] = ny / len;
          normals[v * 3 + 2] = nz / len;
        } else {
          normals[v * 3] = 0;
          normals[v * 3 + 1] = 1;
          normals[v * 3 + 2] = 0;
        }
      }
      meshCount += 1;
    });
  } finally {
    try {
      api.CloseModel(modelID);
    } catch {
      /* 忽略关闭失败 */
    }
  }

  if (!cidNames.length || !iCount) throw new Error('IFC 未解析到任何三角网格');

  const positionsOut = positions.slice(0, vCount * 3);
  const normalsOut = normals.slice(0, vCount * 3);
  const colorsOut = colors.slice(0, vCount * 4);
  const cidsOut = cids.slice(0, vCount);
  const indicesOut = indices.slice(0, iCount);
  const { cidMin, cidMax } = computeCidBounds(positionsOut, cidsOut, cidNames.length);

  console.info(
    `[IFC-Worker] ${url} 解析完成：${meshCount} 个构件 / ${(iCount / 3).toLocaleString()} 面 / ${vCount.toLocaleString()} 顶点` +
      `${unmatched ? `（${unmatched} 个未匹配构件名）` : ''}，解析 ${Math.round(performance.now() - t0)} ms`
  );

  return {
    positions: positionsOut,
    normals: normalsOut,
    colors: colorsOut,
    cids: cidsOut,
    indices: indicesOut,
    cidNames,
    cidMin,
    cidMax,
    bboxMin,
    bboxMax,
  };
}

let chain: Promise<void> = Promise.resolve();

(self as any).onmessage = (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  if (req.wasmPath) wasmBase = req.wasmPath;
  chain = chain
    .then(async () => {
      try {
        const data = await parseIfc(req.url, req.componentsUrl);
        (self as any).postMessage({ id: req.id, ok: true, data }, [
          data.positions.buffer,
          data.normals.buffer,
          data.colors.buffer,
          data.cids.buffer,
          data.indices.buffer,
          data.cidMin.buffer,
          data.cidMax.buffer,
        ]);
      } catch (err) {
        (self as any).postMessage({
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })
    .catch(() => {
      /* 保证队列继续 */
    });
};
