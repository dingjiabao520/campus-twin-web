import type { ModelLayer } from '../../config/manifest';

/** 模型图层的可校准位姿（实时生效，不重载模型） */
export interface ModelPose {
  lng: number;
  lat: number;
  /** 绕竖轴旋转角（度） */
  rotation: number;
  /** 整体缩放系数 */
  scale: number;
  /** 离地高度（米） */
  heightOffset: number;
}

export function poseFromLayer(layer: ModelLayer): ModelPose {
  return {
    lng: layer.origin?.lng ?? 0,
    lat: layer.origin?.lat ?? 0,
    rotation: (layer.origin?.heading ?? 0) + (layer.rotation ?? 0),
    scale: layer.scale && layer.scale > 0 ? layer.scale : 1,
    heightOffset: layer.heightOffset ?? 0,
  };
}

const KEY_PREFIX = 'campus.modelPose.';
/** 本机草稿结构版本：旧版本草稿一律失效，避免历史残留覆盖云端真值 */
const STORED_VERSION = 2;

/** 本机缓存同时记录它对应的 manifest 基准，基准变了就自动失效 */
interface StoredPose {
  v?: number;
  base: ModelPose;
  pose: ModelPose;
  /** true 表示这次调整还没被服务端确认（断网 / 令牌失效） */
  pending?: boolean;
}

const EPS = 1e-6;

function samePose(a: ModelPose, b: ModelPose): boolean {
  return (
    Math.abs(a.lng - b.lng) < EPS &&
    Math.abs(a.lat - b.lat) < EPS &&
    Math.abs(a.rotation - b.rotation) < 1e-4 &&
    Math.abs(a.scale - b.scale) < 1e-4 &&
    Math.abs(a.heightOffset - b.heightOffset) < 1e-3
  );
}

/**
 * 读取本机校准缓存及「是否未同步到服务端」标记。
 * 只有缓存记录时使用的 manifest 基准与当前基准一致才生效：
 * manifest 里的位姿一旦调整，旧缓存即自动失效，所有设备回到同一口径。
 */
export function loadStoredPoseState(
  layerId: string,
  base: ModelPose
): { pose: Partial<ModelPose>; pending: boolean } | null {
  try {
    const raw = window.localStorage.getItem(KEY_PREFIX + layerId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredPose>;
    if (!parsed || typeof parsed !== 'object') return null;
    // 旧版本结构（没有 v 或版本不符）无法确认语义，直接判废
    if (parsed.v !== STORED_VERSION) return null;
    // 旧版本缓存只存了位姿、没有基准，无法确认对应哪版 manifest，直接忽略
    if (!parsed.base || !parsed.pose) return null;
    if (!samePose(parsed.base, base)) return null;
    return { pose: parsed.pose, pending: parsed.pending === true };
  } catch {
    return null;
  }
}

export function storePose(
  layerId: string,
  pose: ModelPose,
  base: ModelPose,
  pending = false
): void {
  try {
    const payload: StoredPose = { v: STORED_VERSION, base, pose, pending };
    window.localStorage.setItem(KEY_PREFIX + layerId, JSON.stringify(payload));
  } catch {
    /* 隐私模式下不可写，忽略 */
  }
}

export function clearStoredPose(layerId: string): void {
  try {
    window.localStorage.removeItem(KEY_PREFIX + layerId);
  } catch {
    /* 忽略 */
  }
}

/**
 * 清掉结构已失效的本机缓存（旧版本 / 缺字段）。
 * 返回 true 表示确实删除了一条失效数据。
 */
export function pruneLegacyStoredPose(layerId: string): boolean {
  try {
    const raw = window.localStorage.getItem(KEY_PREFIX + layerId);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as Partial<StoredPose> | null;
    if (parsed && parsed.v === STORED_VERSION) return false;
    window.localStorage.removeItem(KEY_PREFIX + layerId);
    return true;
  } catch {
    return false;
  }
}
