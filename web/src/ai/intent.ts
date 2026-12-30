import type { ViewKey } from '../cesium/cameraDirector';

/**
 * 意图与图层键的公共定义。
 * 具体解析规则分散在 ai/capabilities/* 里，由注册表按 order 统一调度。
 */

export type SceneLayerKey =
  | 'plan'
  | 'bim'
  | 'a11'
  | 'dorm'
  | 'terrain'
  | 'external';

export type Intent =
  | { kind: 'theme'; night: boolean }
  | { kind: 'narration' }
  | { kind: 'quality'; tier: 'high' | 'smooth' }
  | { kind: 'planAlpha'; alpha: number }
  | {
      kind: 'components';
      terms: string[];
      floor: number | null;
      side: string | null;
      /** 用户是否明确要求“定位/高亮/看看”，用于决定是否把镜头飞到构件上 */
      locate: boolean;
    }
  | { kind: 'componentId'; id: string }
  | { kind: 'layer'; layer: SceneLayerKey; visible: boolean }
  | { kind: 'fly'; code: string }
  | { kind: 'view'; view: ViewKey }
  | { kind: 'semantic'; question: string }
  | { kind: 'knowledge' }
  | { kind: 'none' };

const CN_DIGIT: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

/** 「三层 / 3 层 / 3F / F3 / 三楼 / 地下一层」→ 楼层数字；识别不到返回 null */
export function parseFloor(text: string): number | null {
  if (/地下(一|1)层|负一层|负1层|b1/i.test(text)) return -1;
  if (/地下二层|负二层|负2层|b2/i.test(text)) return -2;
  const negative = text.match(/-\s*(\d{1,3})\s*f/i);
  if (negative) return -Number(negative[1]);
  const match =
    text.match(/(负?[一二两三四五六七八九十\d]{1,3})\s*(?:层楼|层|楼|f)/i) ??
    text.match(/f\s*(-?\d{1,3})/i);
  if (!match) return null;
  const raw = match[1];
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (raw === '负一') return -1;
  if (raw.length === 1) return CN_DIGIT[raw] ?? null;
  // 十一 ~ 十九
  if (raw[0] === '十') return 10 + (CN_DIGIT[raw[1]] ?? 0);
  if (raw[1] === '十') return (CN_DIGIT[raw[0]] ?? 0) * 10 + (CN_DIGIT[raw[2]] ?? 0);
  return null;
}

/** 「东侧 / 西边 / 南面」→ 方位词；方位由构件几何中心实时计算 */
export function parseSide(text: string): string | null {
  if (/东侧|东边|东面|东向|靠东/.test(text)) return '东侧';
  if (/西侧|西边|西面|西向|靠西/.test(text)) return '西侧';
  if (/南侧|南边|南面|南向|靠南/.test(text)) return '南侧';
  if (/北侧|北边|北面|北向|靠北/.test(text)) return '北侧';
  return null;
}
