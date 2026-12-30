/**
 * 平台后端 API 客户端。
 *
 * 设计原则：后端是可选增强。
 * - 探测不到 /api/health 时全部短路，前端行为与纯本地版本完全一致；
 * - 密钥不写进代码，跨域地址由 VITE_API_BASE 控制，生产同域时留空。
 */
import { clearEnrollCode, getDeviceId, peekEnrollCode } from '../ui/mode';

const BASE = String(import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');
const TOKEN_KEY = 'campus.apiToken';
const TIMEOUT = 6000;
/**
 * 探测失败只短期生效：
 * 手机上首屏常因弱网或刚好撞上服务实例重启而失败，若把失败永久缓存，
 * 这一整次会话都不会再拉云端，表现就是「手机永远停在旧位置」。
 */
const REPROBE_MS = 8000;

let token: string | null = readToken();
let writable = false;
let reachable: boolean | null = null;
let probedAt = 0;

function readToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function saveToken(value: string | null): void {
  token = value;
  try {
    if (value) window.localStorage.setItem(TOKEN_KEY, value);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** HTTP 结果：status 为 0 表示网络失败 / 超时，拿不到响应 */
interface HttpResult<T> {
  status: number;
  data: T | null;
}

async function requestDetailed<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean; timeout?: number } = {}
): Promise<HttpResult<T>> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), options.timeout ?? TIMEOUT);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Device-Id': getDeviceId(),
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.auth && token) headers.Authorization = `Bearer ${token}`;
  try {
    const response = await fetch(`${BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      // 场景真值每次都必须问服务器：任何 HTTP / SW 缓存命中的旧响应
      // 都会让不同浏览器看到不同位置。
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return { status: response.status, data: null };
    if (response.status === 204) return { status: 204, data: null };
    return { status: response.status, data: (await response.json()) as T };
  } catch {
    return { status: 0, data: null };
  } finally {
    window.clearTimeout(timer);
  }
}

async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; auth?: boolean; timeout?: number } = {}
): Promise<T | null> {
  return (await requestDetailed<T>(path, options)).data;
}

export interface ServerPlan {
  id: string;
  name: string;
  calibration: PlanCalibration | null;
}

export interface PlanCalibration {
  lng: number;
  lat: number;
  widthM: number;
  heightM: number;
  rotation: number;
}

export interface ServerModel {
  id: string;
  name: string;
  pose: {
    lng: number;
    lat: number;
    rotation: number;
    scale: number;
    heightOffset: number;
  } | null;
}

export interface ServerScene {
  revision: string;
  /** 线上静态包版本（assets/index-xxx.js），用于让长期开着的旧页面自动更新 */
  build?: string;
  plans: ServerPlan[];
  modelLayers: ServerModel[];
  /** 编辑模式下改过的模型名称，按模型 ID 覆盖 manifest 里的默认名称 */
  names?: Record<string, string>;
  componentCounts: Record<string, number>;
}

export interface ApiConnection {
  reachable: boolean;
  canEdit: boolean;
  /**
   * 授权判定状态。
   * - ok：服务端已确认令牌可写；
   * - invalid：服务端明确返回 401（令牌无效/过期），本机已清令牌；
   * - unknown：这次没验成（网络失败 / 实例重启 / 5xx），令牌必须保留，稍后自动重试。
   * 只有 invalid 才允许清本机令牌、禁止编辑，避免部署重启把编辑权限误删。
   */
  authState: 'ok' | 'invalid' | 'unknown';
}

/** 最近一次授权判定，供界面区分「真的失效」和「这次没验成」 */
let authState: 'ok' | 'invalid' | 'unknown' = 'unknown';

export function getAuthState(): 'ok' | 'invalid' | 'unknown' {
  return authState;
}

/** 探测后端；可达时顺带完成设备注册 / 会话校验 */
export async function connectCampusApi(): Promise<ApiConnection> {
  // 失败结果只在 REPROBE_MS 内复用，之后重新探测，保证实例重启/弱网后能自愈
  if (reachable === false && Date.now() - probedAt < REPROBE_MS) {
    return { reachable: false, canEdit: false, authState: 'unknown' };
  }
  const health = await request<{ ok: boolean }>('/api/health', { timeout: TIMEOUT });
  probedAt = Date.now();
  if (!health?.ok) {
    reachable = false;
    return { reachable: false, canEdit: false, authState: 'unknown' };
  }
  reachable = true;

  const code = peekEnrollCode();
  if (code) {
    const enrolled = await requestDetailed<{ token: string }>('/api/auth/enroll', {
      method: 'POST',
      body: { code, fingerprint: getDeviceId(), label: '本机浏览器' },
    });
    if (enrolled.data?.token) {
      saveToken(enrolled.data.token);
      writable = true;
      authState = 'ok';
      clearEnrollCode();
    } else if (enrolled.status === 401) {
      // 口令本身不对：清掉，避免每次探测都重提
      clearEnrollCode();
    }
  }

  if (token) {
    const session = await requestDetailed<{ canEdit: boolean }>('/api/auth/session', {
      method: 'POST',
      body: { fingerprint: getDeviceId() },
      auth: true,
    });
    if (session.status === 401) {
      // 只有服务端明确判定令牌无效才清；部署重启、弱网、5xx 一律保留令牌
      saveToken(null);
      writable = false;
      authState = 'invalid';
    } else if (session.data) {
      writable = Boolean(session.data.canEdit);
      authState = 'ok';
    } else {
      // 没验成：保留令牌与已有写权限判断，下一轮再验
      authState = 'unknown';
    }
  } else {
    writable = false;
    authState = 'invalid';
  }
  return { reachable: true, canEdit: writable, authState };
}

export async function fetchCampusScene(): Promise<ServerScene | null> {
  // 只有确认可达才发请求；未探测（null）与不可达一律短路，避免无谓请求
  if (reachable !== true) return null;
  const scene = await request<ServerScene>('/api/scene');
  // 服务端明确失败（存储不可用 / 实例重启）时立刻标记不可达：
  // 下一次轮询会重新探测，期间前端按「云端不可达」提示并使用本机缓存。
  if (!scene) {
    reachable = false;
    probedAt = Date.now();
  }
  return scene;
}

/**
 * 用编辑口令重新注册本机：
 * 令牌丢失、清过缓存或密钥更换后，点界面角标即可恢复写权限，不用记住绑定链接。
 */
export async function enrollDevice(code: string): Promise<boolean> {
  const enrolled = await request<{ token: string; canEdit: boolean }>('/api/auth/enroll', {
    method: 'POST',
    body: { code, fingerprint: getDeviceId(), label: '本机浏览器' },
  });
  if (!enrolled?.token) return false;
  saveToken(enrolled.token);
  writable = Boolean(enrolled.canEdit);
  authState = 'ok';
  reachable = true;
  probedAt = Date.now();
  return writable;
}

/** 本机当前是否具备写权限（供界面提示与诊断上报） */
export function hasWriteAccess(): boolean {
  return writable;
}

let writeCheck: Promise<boolean> | null = null;

/* ------------------------- 服务端回读校验 ------------------------- */

/** 数值逐位比较容差：与服务端 readPose/readCalibration 的存储精度一致 */
const EPS = 1e-9;
const near = (a: number, b: number, eps = EPS): boolean =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;

type ModelPosePayload = { lng: number; lat: number; rotation: number; scale: number; heightOffset: number };

function samePose(sent: ModelPosePayload, got: ModelPosePayload | null | undefined): boolean {
  if (!got) return false;
  return (
    near(sent.lng, got.lng, 1e-9) &&
    near(sent.lat, got.lat, 1e-9) &&
    near(sent.rotation, got.rotation, 1e-6) &&
    near(sent.scale, got.scale, 1e-9) &&
    near(sent.heightOffset, got.heightOffset, 1e-6)
  );
}

function samePlan(sent: PlanCalibration, got: PlanCalibration | null | undefined): boolean {
  if (!got) return false;
  return (
    near(sent.lng, got.lng, 1e-9) &&
    near(sent.lat, got.lat, 1e-9) &&
    near(sent.widthM, got.widthM, 1e-6) &&
    near(sent.heightM, got.heightM, 1e-6) &&
    near(sent.rotation, got.rotation, 1e-6)
  );
}

interface PoseAck {
  pose?: ModelPosePayload | null;
  revision?: string;
  verified?: boolean;
}

interface PlanAck {
  calibration?: PlanCalibration | null;
  revision?: string;
  verified?: boolean;
}

interface NameAck {
  name?: string | null;
  revision?: string;
  verified?: boolean;
}

/**
 * 保存前确保写权限：
 * 令牌失效、探测失败或实例重启后，这里主动重连一次，
 * 不需要用户刷新页面就恢复「电脑改完 → 云端 → 手机」的链路。
 */
async function ensureWritable(): Promise<boolean> {
  if (writable) return true;
  if (!writeCheck) {
    writeCheck = connectCampusApi()
      .then((connection) => connection.canEdit)
      .finally(() => {
        writeCheck = null;
      });
  }
  return writeCheck;
}

/**
 * 写请求：服务端明确返回 401 时才判定令牌失效并清除；
 * 网络失败 / 5xx 保持令牌不变，交给补传与下一轮探测恢复。
 */
async function authRequest<T>(
  path: string,
  options: { method?: string; body?: unknown } = {}
): Promise<HttpResult<T>> {
  const result = await requestDetailed<T>(path, { ...options, auth: true });
  if (result.status === 401) {
    saveToken(null);
    writable = false;
    authState = 'invalid';
  }
  return result;
}

export async function savePlanCalibration(id: string, params: PlanCalibration): Promise<boolean> {
  if (!(await ensureWritable())) return false;
  const ack = await authRequest<PlanAck>(`/api/plans/${encodeURIComponent(id)}/calibration`, {
    method: 'PUT',
    body: params,
  });
  // 服务端必须明确回传 verified=true，且回读值与原值逐位一致，才算保存成功
  return ack.data?.verified === true && samePlan(params, ack.data.calibration);
}

export async function resetPlanCalibration(id: string): Promise<boolean> {
  if (!(await ensureWritable())) return false;
  const ack = await authRequest<PlanAck>(`/api/plans/${encodeURIComponent(id)}/calibration`, {
    method: 'DELETE',
  });
  return ack.data?.verified === true && ack.data.calibration === null;
}

export async function saveModelPose(id: string, pose: ModelPosePayload): Promise<boolean> {
  if (!(await ensureWritable())) return false;
  const ack = await authRequest<PoseAck>(`/api/models/${encodeURIComponent(id)}/pose`, {
    method: 'PUT',
    body: pose,
  });
  return ack.data?.verified === true && samePose(pose, ack.data.pose);
}

export async function resetModelPose(id: string): Promise<boolean> {
  if (!(await ensureWritable())) return false;
  const ack = await authRequest<PoseAck>(`/api/models/${encodeURIComponent(id)}/pose`, {
    method: 'DELETE',
  });
  return ack.data?.verified === true && ack.data.pose === null;
}

export async function saveModelName(id: string, name: string): Promise<boolean> {
  if (!(await ensureWritable())) return false;
  const ack = await authRequest<NameAck>(`/api/models/${encodeURIComponent(id)}/name`, {
    method: 'PUT',
    body: { name },
  });
  return ack.data?.verified === true && ack.data.name === name;
}

/** 页面访问上报：不阻塞界面，失败静默 */
export function logCampusAccess(event: string, meta?: Record<string, unknown>): void {
  if (!reachable) return;
  const payload = JSON.stringify({
    event,
    page: window.location.pathname,
    meta: meta ?? null,
  });
  try {
    if (navigator.sendBeacon) {
      const blob = new Blob([payload], { type: 'application/json' });
      navigator.sendBeacon(`${BASE}/api/logs/access`, blob);
      return;
    }
  } catch {
    /* 回退 fetch */
  }
  void fetch(`${BASE}/api/logs/access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': getDeviceId() },
    body: payload,
    keepalive: true,
  }).catch(() => undefined);
}
