/** 视角控制偏好（本机记忆，不参与跨设备场景真值） */
export interface ViewPrefs {
  /** 旋转/俯仰灵敏度倍率，0.4 ~ 2.0 */
  rotateSensitivity: number;
  /** 平移灵敏度倍率，0.4 ~ 2.0 */
  panSensitivity: number;
  /** 缩放灵敏度倍率，0.4 ~ 2.0 */
  zoomSensitivity: number;
  /** 反转纵向（俯仰/倾斜），不改变水平方向 */
  invertY: boolean;
}

export const VIEW_PREFS_KEY = 'campus.viewPrefs.v1';
export const VIEW_PREFS_MIN = 0.4;
export const VIEW_PREFS_MAX = 2;

export const DEFAULT_VIEW_PREFS: ViewPrefs = {
  rotateSensitivity: 1,
  panSensitivity: 1,
  zoomSensitivity: 1,
  invertY: false,
};

const clampRange = (value: unknown, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(VIEW_PREFS_MAX, Math.max(VIEW_PREFS_MIN, Math.round(n * 10) / 10));
};

export function normalizeViewPrefs(raw: Partial<ViewPrefs> | null | undefined): ViewPrefs {
  return {
    rotateSensitivity: clampRange(raw?.rotateSensitivity, DEFAULT_VIEW_PREFS.rotateSensitivity),
    panSensitivity: clampRange(raw?.panSensitivity, DEFAULT_VIEW_PREFS.panSensitivity),
    zoomSensitivity: clampRange(raw?.zoomSensitivity, DEFAULT_VIEW_PREFS.zoomSensitivity),
    invertY: Boolean(raw?.invertY),
  };
}

export function loadViewPrefs(): ViewPrefs {
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_KEY);
    if (!raw) return { ...DEFAULT_VIEW_PREFS };
    return normalizeViewPrefs(JSON.parse(raw) as Partial<ViewPrefs>);
  } catch {
    return { ...DEFAULT_VIEW_PREFS };
  }
}

export function saveViewPrefs(prefs: ViewPrefs): void {
  try {
    window.localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(normalizeViewPrefs(prefs)));
  } catch {
    /* localStorage 不可用时仅本次会话生效 */
  }
}
