export type UiMode = 'demo' | 'edit';

const MODE_KEY = 'campus.uiMode';
/** 本机授权标记：只在这台设备上显式开启过编辑能力才存在 */
const DEVICE_KEY = 'campus.editDevice';
/** 本机设备指纹：注册编辑令牌时与服务端绑定，不随会话变化 */
const DEVICE_ID_KEY = 'campus.deviceId';
/** 一次性口令在注册完成前暂存，交给 API 客户端使用一次即清 */
const ENROLL_CODE_KEY = 'campus.enrollCode';
/** 本机首次授权参数：?ops=<口令>，仅用于当前机器，用完即从地址栏移除 */
const OPS_PARAM = 'ops';
/** 口令的 FNV-1a 摘要，避免在公开源码里出现明文 */
const OPS_SECRET_HASH = '3d00688a';

/** 本机稳定设备指纹：首次访问生成，之后一直复用 */
export function getDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[A-Za-z0-9_-]{16,128}$/.test(existing)) return existing;
    let random = '';
    if (window.crypto?.randomUUID) {
      random = window.crypto.randomUUID();
    } else if (window.crypto?.getRandomValues) {
      const bytes = new Uint8Array(24);
      window.crypto.getRandomValues(bytes);
      random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    } else {
      random = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random()
        .toString(36)
        .slice(2)}`;
    }
    localStorage.setItem(DEVICE_ID_KEY, random);
    return random;
  } catch {
    return `anonymous-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  }
}

/** 读取待注册口令（不消费：注册成功后或服务端明确拒绝时才清） */
export function peekEnrollCode(): string {
  try {
    return sessionStorage.getItem(ENROLL_CODE_KEY) ?? '';
  } catch {
    return '';
  }
}

/** 清除待注册口令，避免口令错误或已成功后反复提交 */
export function clearEnrollCode(): void {
  try {
    sessionStorage.removeItem(ENROLL_CODE_KEY);
  } catch {
    /* 隐私模式忽略 */
  }
}

/** 服务端注册成功后，把本机标记为已授权设备 */
export function unlockEditDevice(): void {
  try {
    localStorage.setItem(DEVICE_KEY, '1');
  } catch {
    /* 隐私模式忽略 */
  }
}

function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * 本机是否具备编辑能力。
 * 修复前已在这台浏览器里进入过编辑模式的设备直接继承，其余设备一律没有。
 */
export function isEditUnlocked(): boolean {
  try {
    if (localStorage.getItem(DEVICE_KEY) === '1') return true;
    if (localStorage.getItem(MODE_KEY) === 'edit') {
      localStorage.setItem(DEVICE_KEY, '1');
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function provisionFromUrl(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    const code = params.get(OPS_PARAM);
    if (!code) return false;
    const ok = hash(code) === OPS_SECRET_HASH;
    params.delete(OPS_PARAM);
    const query = params.toString();
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
    );
    // 口令先交给 API 客户端做服务端注册；本机摘要校验只作为离线兜底
    try {
      sessionStorage.setItem(ENROLL_CODE_KEY, code);
    } catch {
      /* 隐私模式忽略 */
    }
    if (!ok) return false;
    localStorage.setItem(DEVICE_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/**
 * 默认演示模式：只有本机已授权时才可能进入编辑模式。
 * - 首次授权：?ops=<口令>，授权后写入本机并立即进入编辑模式
 * - 已授权设备：?edit=1 / ?mode=edit 进入编辑，?mode=demo 回到演示
 */
export function loadMode(): UiMode {
  try {
    if (provisionFromUrl()) return 'edit';
    if (!isEditUnlocked()) return 'demo';
    const params = new URLSearchParams(window.location.search);
    const param = params.get('mode');
    if (param === 'edit' || params.get('edit') === '1') return 'edit';
    if (param === 'demo') return 'demo';
    // 每次打开都从演示态起步，保证各设备首屏统一按 manifest 渲染；
    // 需要校准时再点「编辑」或带 ?mode=edit 进入。
    return 'demo';
  } catch {
    return 'demo';
  }
}

export function saveMode(mode: UiMode): void {
  try {
    if (mode === 'edit' && !isEditUnlocked()) return;
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // 隐私模式等场景下忽略
  }
}
