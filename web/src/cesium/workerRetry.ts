/**
 * Cesium worker 脚本在生产托管环境下偶发加载失败：浏览器报
 * "Failed to fetch dynamically imported module: /cesium/Workers/xxx.js"，
 * 一次抖动就会让 Cesium 渲染循环抛错并停止。
 *
 * 实测根因：站点按 QPS 限流，Cesium 启动时短时间并发创建十几个 worker
 * （每个还要再加载一个 chunk），瞬时请求量超过限额，边缘直接返回 HTTP 429，
 * 模块加载失败。本地静态服务无此限制，所以 dev/preview 正常。
 *
 * 两层防护（仅拦截 /cesium/Workers/ 下的脚本，其余 Worker 保持原生行为）：
 * 1. 启动节流：限制并发 worker 创建数并拉开间隔，削平启动瞬间的请求尖峰；
 * 2. 透明重试：加载失败（尚未收到任何消息）时按指数退避换新 worker，
 *    URL 加时间戳绕开浏览器对失败模块的缓存，并重放启动阶段投递的消息。
 */

const CESIUM_WORKER_PATH = '/cesium/Workers/';
const CESIUM_WORKER_ABS_PATH = `${String(import.meta.env.BASE_URL || '/').replace(/\/+$/, '')}${CESIUM_WORKER_PATH}`;
const MAX_RETRIES = 6;
const RETRY_BASE_DELAY = 200;
const MAX_RETRY_DELAY = 1600;

/** 同时进行的 worker 启动数上限与启动间隔（削峰，避免触发托管方 429） */
const MAX_CONCURRENT_SPAWNS = 2;
const SPAWN_GAP = 100;
/** 单个 worker 启动后占用槽位的兜底时长（收到首条消息或报错会提前释放） */
const SLOT_HOLD_TIMEOUT = 2500;

const NativeWorker = window.Worker;

interface WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null;
  onmessageerror: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  postMessage(data: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

/** worker 启动调度器：限并发 + 固定间隔 */
const spawnQueue: Array<() => void> = [];
let activeSpawns = 0;
let lastSpawnAt = 0;
let pumpTimer = 0;

function pump(): void {
  if (pumpTimer || activeSpawns >= MAX_CONCURRENT_SPAWNS) return;
  const task = spawnQueue.shift();
  if (!task) return;

  const wait = Math.max(0, lastSpawnAt + SPAWN_GAP - performance.now());
  if (wait > 0) {
    pumpTimer = window.setTimeout(() => {
      pumpTimer = 0;
      spawnQueue.unshift(task);
      pump();
    }, wait);
    return;
  }

  activeSpawns += 1;
  lastSpawnAt = performance.now();
  task();
  pump();
}

function scheduleSpawn(task: () => void): void {
  spawnQueue.push(task);
  pump();
}

function releaseSpawn(): void {
  activeSpawns = Math.max(0, activeSpawns - 1);
  pump();
}

class RetryWorker extends EventTarget implements WorkerLike {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;

  private readonly url: string;
  private readonly options?: WorkerOptions;
  private worker: Worker | null = null;
  private attempts = 0;
  private loaded = false;
  private replayable = true;
  private slotHeld = false;
  private slotTimer = 0;
  /** 启动阶段投递过的消息副本，用于 worker 重建后重放 */
  private readonly pending: unknown[] = [];

  constructor(url: string, options?: WorkerOptions) {
    super();
    this.url = url;
    this.options = options;
    this.queueSpawn(0);
  }

  private queueSpawn(delay: number): void {
    const enqueue = () => scheduleSpawn(() => this.spawn());
    if (delay > 0) window.setTimeout(enqueue, delay);
    else enqueue();
  }

  private holdSlot(): void {
    this.slotHeld = true;
    this.slotTimer = window.setTimeout(() => this.releaseSlot(), SLOT_HOLD_TIMEOUT);
  }

  private releaseSlot(): void {
    if (!this.slotHeld) return;
    this.slotHeld = false;
    window.clearTimeout(this.slotTimer);
    this.slotTimer = 0;
    releaseSpawn();
  }

  private spawn(): void {
    // 同一 URL 的模块加载失败可能被浏览器缓存，重试时加时间戳参数绕开
    const workerUrl =
      this.attempts === 0
        ? this.url
        : `${this.url}${this.url.includes('?') ? '&' : '?'}retry=${this.attempts}-${Date.now()}`;
    let worker: Worker;
    try {
      worker = new NativeWorker(workerUrl, this.options);
    } catch {
      // 构造即失败（如浏览器不支持 module worker）交给原生错误路径
      this.releaseSlot();
      this.onerror?.(new ErrorEvent('error', { message: 'Worker 创建失败' }));
      return;
    }
    this.worker = worker;
    this.holdSlot();

    worker.addEventListener('message', (ev) => {
      this.loaded = true;
      this.pending.length = 0;
      this.releaseSlot();
      this.onmessage?.(ev);
      this.dispatchEvent(new MessageEvent('message', { data: ev.data }));
    });

    worker.addEventListener('messageerror', (ev) => {
      this.onmessageerror?.(ev);
      this.dispatchEvent(new MessageEvent('messageerror', { data: ev.data }));
    });

    worker.addEventListener('error', (ev) => {
      this.releaseSlot();
      // 脚本尚未成功加载（没收到过任何消息）时视为网络/限流导致的加载失败，退避重试
      if (!this.loaded && this.attempts < MAX_RETRIES) {
        const attempt = (this.attempts += 1);
        try {
          worker.terminate();
        } catch {
          /* 已结束 */
        }
        this.worker = null;
        const delay = Math.min(RETRY_BASE_DELAY * 2 ** (attempt - 1), MAX_RETRY_DELAY);
        this.queueSpawn(delay + Math.round(Math.random() * 120));
        return;
      }
      this.onerror?.(ev);
      this.dispatchEvent(new ErrorEvent('error', { message: ev.message }));
    });

    // 补发启动阶段（含重试前）投递但尚未执行的消息副本
    if (this.pending.length > 0 && this.replayable) {
      for (const data of this.pending) worker.postMessage(data);
    }
  }

  postMessage(data: unknown, transfer?: Transferable[]): void {
    if (!this.loaded && this.replayable) {
      try {
        this.pending.push(structuredClone(data));
      } catch {
        // 含不可克隆对象时放弃重放，退化为原生行为
        this.replayable = false;
      }
    }
    this.worker?.postMessage(data, transfer ?? []);
  }

  terminate(): void {
    this.pending.length = 0;
    this.releaseSlot();
    try {
      this.worker?.terminate();
    } catch {
      /* 已结束 */
    }
    this.worker = null;
  }
}

const CesiumAwareWorker = function (
  url: string | URL,
  options?: WorkerOptions
): Worker {
  if (String(url).includes(CESIUM_WORKER_ABS_PATH)) {
    return new RetryWorker(String(url), options) as unknown as Worker;
  }
  return new NativeWorker(url, options);
} as unknown as typeof Worker;

window.Worker = CesiumAwareWorker;
