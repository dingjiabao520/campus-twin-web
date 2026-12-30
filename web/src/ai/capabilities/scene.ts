import { buildNarration } from '../knowledge';
import type { AssistantCapability } from './types';

const normalize = (text: string) => text.replace(/\s/g, '').toLowerCase();

/**
 * 场景能力：昼夜、解说词、画质。
 * 顺序沿用原解析链（昼夜 > 解说 > 画质），保证「夜间解说」仍按夜间处理。
 */
export const sceneCapability: AssistantCapability = {
  id: 'scene',
  order: 10,
  describeOrder: 40,

  matchIntent(raw) {
    const text = normalize(raw);
    if (/夜间|夜晚|夜景|晚上|黑天/.test(text)) return { kind: 'theme', night: true };
    if (/日间|白天|日景|天亮/.test(text)) return { kind: 'theme', night: false };
    if (/解说|讲解|播报|导览|介绍(一下|当前|这段)/.test(text)) return { kind: 'narration' };
    if (/切到流畅|切换到流畅|流畅模式|低画质|性能模式|省电模式/.test(text)) {
      return { kind: 'quality', tier: 'smooth' };
    }
    if (/切到高清|切换到高清|高清模式|高画质|清晰模式/.test(text)) {
      return { kind: 'quality', tier: 'high' };
    }
    return null;
  },

  execute(intent, ctx) {
    if (intent.kind === 'theme') {
      ctx.hooks.setTheme(intent.night);
      return {
        text: `已切换到${intent.night ? '夜间' : '日间'}模式。`,
        polish: false,
      };
    }

    if (intent.kind === 'narration') {
      const scene = ctx.snapshot().scene;
      return {
        text: buildNarration({
          view: scene.view ?? 'overview',
          night: scene.night,
          selection: scene.selection,
          cameraHeight: scene.cameraHeight,
          bimLoaded: scene.bimLoaded,
        }),
        polish: true,
      };
    }

    if (intent.kind === 'quality') {
      ctx.hooks.setQuality(intent.tier);
      return {
        text: intent.tier === 'smooth' ? '已切换到流畅。' : '已切换到高清。',
        polish: false,
      };
    }

    return null;
  },

  quickAsks(snapshot) {
    const state = snapshot.ui;
    return [
      state?.night ? '切换到日间' : '切换到夜间',
      state?.quality === 'smooth' ? '切到高清' : '切到流畅',
      '讲解当前视角',
    ];
  },

  describe() {
    return '场景与解说：昼夜切换、画质与视角解说；';
  },
};
