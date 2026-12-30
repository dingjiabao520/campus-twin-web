import type { CapabilityRegistry } from './registry';
import type { AssistantCapability } from './types';

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
const HELP_RE = /功能|能做什么|支持什么|怎么用|使用说明|帮助|有哪些能力|有哪些功能/;
/** 命中具体主题时交给知识能力，避免「构件树怎么用」被泛化帮助吞掉 */
const SPECIFIC_RE = /构件树|构件清单|校准|画质|图层|构件|楼栋|面积|位置|来源|模型|编辑模式/;

/**
 * 帮助清单：内容完全由注册表当前的可用能力生成。
 * 能力删除或不可用后，这里不会再出现已下线的口径。
 */
export function createHelpCapability(getRegistry: () => CapabilityRegistry): AssistantCapability {
  return {
    id: 'help',
    order: 45,

    answer(text, snapshot, ctx) {
      if (!HELP_RE.test(text) || SPECIFIC_RE.test(text)) return null;
      const lines = getRegistry().describe(snapshot, ctx);
      const body = lines
        .map((line, index) => `${CIRCLED[index] ?? `${index + 1}.`} ${line}`)
        .join('\n');
      return {
        text: ['当前可用能力：', body].join('\n'),
        polish: false,
      };
    },
  };
}
