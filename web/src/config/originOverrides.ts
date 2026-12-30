import type { CampusOrigin } from './manifest';

const STORAGE_KEY = 'campus.originOverrides.v1';

/** 本机锚点缓存同时记录它对应的 manifest 基准 */
interface StoredOrigin {
  base: CampusOrigin;
  origin: CampusOrigin;
}

type OriginStore = Record<string, StoredOrigin>;

function readStore(): OriginStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as OriginStore;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveOriginOverride(code: string, origin: CampusOrigin, base: CampusOrigin): void {
  const store = readStore();
  store[code] = { base, origin };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* 隐私模式或存储配额不足时忽略 */
  }
}

export function clearOriginOverride(code: string): void {
  const store = readStore();
  delete store[code];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* 忽略 */
  }
}
