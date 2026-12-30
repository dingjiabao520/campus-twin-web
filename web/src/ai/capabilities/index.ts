import { componentsCapability } from './components';
import { createHelpCapability } from './help';
import { knowledgeCapability } from './knowledge';
import { layersCapability } from './layers';
import { planCapability } from './plan';
import { CapabilityRegistry } from './registry';
import { sceneCapability } from './scene';
import { semanticCapability } from './semantic';
import { statusCapability } from './status';
import { viewsCapability } from './views';

export type { AssistantCapability, CapabilityContext, CapabilityReply, AssistantSnapshot } from './types';
export { CapabilityRegistry } from './registry';

/**
 * 组装默认能力集。新功能接入顺序：
 * 1. 新建 capabilities/<name>.ts 实现 AssistantCapability；
 * 2. 在这里加入数组（order 决定解析优先级）；
 * 3. 快捷问题、帮助清单、兜底提示自动跟随，无需改助手面板。
 */
export function createAssistantRegistry(): CapabilityRegistry {
  let registry: CapabilityRegistry;
  const help = createHelpCapability(() => registry);
  registry = new CapabilityRegistry([
    statusCapability,
    sceneCapability,
    semanticCapability,
    planCapability,
    componentsCapability,
    layersCapability,
    viewsCapability,
    help,
    knowledgeCapability,
  ]);
  return registry;
}
