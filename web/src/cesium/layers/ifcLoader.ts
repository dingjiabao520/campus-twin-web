import type { MeshData } from './batchedModel';
import { withBase } from '../../config/base';

/**
 * IFC 浏览器直读（web-ifc WASM，运行在 Web Worker）。
 *
 * 解析与合批逻辑见 ifcWorker.ts；本模块负责：
 * - 版本校验（HEAD）与 IndexedDB 解析结果缓存（再次访问直接命中，不重复下载/解析）；
 * - 2 个 Worker 的解析任务池（避免大 IFC 在主线程阻塞首屏，同时并行解析 A-1/A-2/宿舍）；
 * - 解析结果二进制 Transferable 回传后组装为 MeshData。
 */

const CACHE_DB = 'campus-ifc-cache-v2';
const CACHE_STORE = 'meshes';
const MAX_WORKERS = 2;
const WORKER_STALL_MS = 180000;

interface IfcCacheRecord {
  key: string;
  version: string;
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
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open(CACHE_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE, { keyPath: 'key' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function readCache(key: string, version: string): Promise<IfcCacheRecord | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as IfcCacheRecord | undefined;
        if (!rec || rec.version !== version || !(rec.positions instanceof Float32Array) || !Array.isArray(rec.cidNames)) {
          resolve(null);
          return;
        }
        resolve(rec);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCache(record: IfcCacheRecord): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(CACHE_STORE, 'readwrite');
      tx.objectStore(CACHE_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** 用 HEAD 取 IFC 版本标识（ETag / Last-Modified / 大小），用于本地缓存失效判断 */
async function fetchIfcVersion(url: string): Promise<string> {
  try {
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) return '';
    const parts = [
      res.headers.get('etag') ?? '',
      res.headers.get('last-modified') ?? '',
      res.headers.get('content-length') ?? '',
    ].filter(Boolean);
    return parts.join('|');
  } catch {
    return '';
  }
}

interface WorkerResult {
  id: number;
  ok: boolean;
  data?: {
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
  };
  error?: string;
}

interface WorkerJob {
  url: string;
  componentsUrl?: string;
  resolve: (data: MeshData) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  jobId: number;
  timer: number;
  resolve: ((data: MeshData) => void) | null;
  reject: ((error: Error) => void) | null;
}

const slots: WorkerSlot[] = [];
const jobQueue: WorkerJob[] = [];
let nextJobId = 1;

function handleWorkerMessage(slot: WorkerSlot, raw: unknown): void {
  const res = raw as WorkerResult;
  if (!slot.busy || res.id !== slot.jobId) return;
  window.clearTimeout(slot.timer);
  const resolve = slot.resolve;
  const reject = slot.reject;
  slot.busy = false;
  slot.resolve = null;
  slot.reject = null;
  if (res.ok && res.data) {
    resolve?.(res.data);
  } else {
    reject?.(new Error(res.error || 'IFC Worker 解析失败'));
  }
  pumpWorkerQueue();
}

function createSlot(): WorkerSlot {
  const slot: WorkerSlot = {
    worker: null as unknown as Worker,
    busy: false,
    jobId: 0,
    timer: 0,
    resolve: null,
    reject: null,
  };
  const attach = (worker: Worker): void => {
    slot.worker = worker;
    worker.onmessage = (event: MessageEvent<WorkerResult>) => handleWorkerMessage(slot, event.data);
    worker.onerror = (event: ErrorEvent) => {
      window.clearTimeout(slot.timer);
      const reject = slot.reject;
      const jobId = slot.jobId;
      slot.busy = false;
      slot.resolve = null;
      slot.reject = null;
      try {
        worker.terminate();
      } catch {
        /* ignore */
      }
      reject?.(new Error(event.message || 'IFC Worker 运行失败'));
      if (slot.busy || slot.jobId === jobId) attach(createWorkerInstance());
      pumpWorkerQueue();
    };
  };
  attach(createWorkerInstance());
  return slot;
}

function createWorkerInstance(): Worker {
  return new Worker(new URL('./ifcWorker.ts', import.meta.url), { type: 'module' });
}

function acquireSlot(): WorkerSlot | null {
  if (slots.length < MAX_WORKERS) {
    const slot = createSlot();
    slots.push(slot);
    return slot;
  }
  return slots.find((slot) => !slot.busy) ?? null;
}

function pumpWorkerQueue(): void {
  while (jobQueue.length > 0) {
    const slot = acquireSlot();
    if (!slot) break;
    const job = jobQueue.shift()!;
    slot.busy = true;
    slot.jobId = nextJobId++;
    slot.resolve = job.resolve;
    slot.reject = job.reject;
    slot.timer = window.setTimeout(() => {
      if (!slot.busy) return;
      const reject = slot.reject;
      slot.busy = false;
      slot.resolve = null;
      slot.reject = null;
      reject?.(new Error('IFC 解析超时'));
      pumpWorkerQueue();
    }, WORKER_STALL_MS);
    slot.worker.postMessage({
      id: slot.jobId,
      url: job.url,
      componentsUrl: job.componentsUrl,
      wasmPath: withBase('/vendor/'),
    });
  }
}

function parseIfcInWorker(url: string, componentsUrl?: string): Promise<MeshData> {
  return new Promise<MeshData>((resolve, reject) => {
    jobQueue.push({ url, componentsUrl, resolve, reject });
    pumpWorkerQueue();
  });
}

/**
 * 解析 .ifc 为合批网格（与 `.mesh`/glb 同一份 MeshData，ENU：X 东 / Y 北 / Z 上）。
 * 解析结果按 IFC 文件版本缓存在 IndexedDB：首次在 Worker 解析，之后直接命中缓存。
 */
export async function loadIfcMeshData(url: string, componentsUrl?: string): Promise<MeshData> {
  const version = await fetchIfcVersion(url);
  if (version) {
    const cached = await readCache(url, version);
    if (cached) {
      console.info(
        `[IFC] ${url} 命中本地缓存：${cached.cidNames.length} 个构件 / ${(cached.indices.length / 3).toLocaleString()} 面`
      );
      return {
        positions: cached.positions,
        normals: cached.normals,
        colors: cached.colors,
        cids: cached.cids,
        indices: cached.indices,
        cidNames: cached.cidNames,
        cidMin: cached.cidMin,
        cidMax: cached.cidMax,
        bboxMin: cached.bboxMin,
        bboxMax: cached.bboxMax,
      };
    }
  }

  if (!componentsUrl) throw new Error('IFC 直读缺少构件清单（components），无法映射构件节点名');
  const t0 = performance.now();
  const data = await parseIfcInWorker(url, componentsUrl);
  console.info(
    `[IFC] ${url} Worker 回传完成：${data.cidNames.length} 个构件 / ${(data.indices.length / 3).toLocaleString()} 面 / ${(
      data.positions.length / 3
    ).toLocaleString()} 顶点，主线程等待 ${Math.round(performance.now() - t0)} ms`
  );

  if (version) {
    const tCache = performance.now();
    await writeCache({
      key: url,
      version,
      positions: data.positions,
      normals: data.normals,
      colors: data.colors,
      cids: data.cids,
      indices: data.indices,
      cidNames: data.cidNames,
      cidMin: data.cidMin,
      cidMax: data.cidMax,
      bboxMin: data.bboxMin,
      bboxMax: data.bboxMax,
      savedAt: Date.now(),
    });
    console.info(`[IFC] 写入本地缓存 ${Math.round(performance.now() - tCache)} ms`);
  }

  return data;
}
