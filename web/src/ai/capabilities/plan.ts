import type { AssistantCapability } from './types';

const normalize = (text: string) => text.replace(/\s/g, '').toLowerCase();

/** 总平面透明度：必须带明确数值，避免「透明度有什么用」被当成动作 */
export const planCapability: AssistantCapability = {
  id: 'plan',
  order: 16,

  matchIntent(raw) {
    const text = normalize(raw);
    const match =
      text.match(
        /(?:总平面|总图|图纸|叠层)[^0-9]{0,10}(?:透明度|不透明度|alpha)[^0-9]{0,8}(\d{1,3})/
      ) ?? text.match(/(?:透明度|不透明度|alpha)[^0-9]{0,8}(\d{1,3})/);
    if (!match) return null;
    const value = Number(match[1]);
    if (value < 0 || value > 100) return null;
    return { kind: 'planAlpha', alpha: value / 100 };
  },

  execute(intent, ctx) {
    if (intent.kind !== 'planAlpha') return null;
    ctx.hooks.setPlanAlpha(intent.alpha);
    return {
      text: `已把总平面透明度调到 ${Math.round(intent.alpha * 100)}%。`,
      polish: false,
    };
  },
};
