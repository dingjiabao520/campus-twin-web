import type { Intent } from '../intent';
import type {
  AssistantCapability,
  AssistantSnapshot,
  CapabilityContext,
  CapabilityReply,
} from './types';

/**
 * 能力注册表：意图解析、动作执行、知识回答、快捷问题与帮助清单都从这里派生。
 * 新增功能只注册能力，不改助手面板本身。
 */

export interface ResolvedIntent {
  capability: AssistantCapability;
  intent: Intent;
}

export class CapabilityRegistry {
  private readonly capabilities: AssistantCapability[];

  constructor(capabilities: AssistantCapability[]) {
    this.capabilities = [...capabilities].sort((a, b) => a.order - b.order);
  }

  private available(
    capability: AssistantCapability,
    snapshot: AssistantSnapshot,
    ctx: CapabilityContext
  ): boolean {
    return capability.isAvailable ? capability.isAvailable(snapshot, ctx) : true;
  }

  /** 按 order 解析，未命中返回 null 交给知识型能力 */
  resolve(text: string, snapshot: AssistantSnapshot, ctx: CapabilityContext): ResolvedIntent | null {
    for (const capability of this.capabilities) {
      if (!capability.matchIntent || !this.available(capability, snapshot, ctx)) continue;
      const intent = capability.matchIntent(text, snapshot, ctx);
      if (intent && intent.kind !== 'none') return { capability, intent };
    }
    return null;
  }

  /** 执行动作型意图；异步失败按能力自己的兜底话术回复 */
  async execute(
    resolved: ResolvedIntent,
    ctx: CapabilityContext
  ): Promise<CapabilityReply | null> {
    const { capability, intent } = resolved;
    if (!capability.execute) return null;
    try {
      return await capability.execute(intent, ctx);
    } catch (err) {
      console.warn(`[AI] 能力 ${capability.id} 执行失败`, err);
      return {
        text: capability.fallbackText ?? '暂时执行不了，请稍后再试。',
        polish: false,
      };
    }
  }

  /** 依次询问知识 / 数据型能力；支持异步与外部接口失败兜底 */
  async answer(
    text: string,
    snapshot: AssistantSnapshot,
    ctx: CapabilityContext
  ): Promise<CapabilityReply | null> {
    for (const capability of this.capabilities) {
      if (!capability.answer || !this.available(capability, snapshot, ctx)) continue;
      try {
        const reply = await capability.answer(text, snapshot, ctx);
        if (reply) return reply;
      } catch (err) {
        console.warn(`[AI] 能力 ${capability.id} 取数失败`, err);
        return {
          text: capability.fallbackText ?? '暂时取不到，请稍后再试。',
          polish: false,
        };
      }
    }
    return null;
  }

  /** 快捷问题只来自当前可用能力，按能力顺序聚合 */
  quickAsks(snapshot: AssistantSnapshot, ctx: CapabilityContext): string[] {
    const asks: string[] = [];
    for (const capability of this.capabilities) {
      if (!capability.quickAsks || !this.available(capability, snapshot, ctx)) continue;
      for (const question of capability.quickAsks(snapshot, ctx)) {
        if (question && !asks.includes(question)) asks.push(question);
      }
    }
    return asks.slice(0, 10);
  }

  /** 帮助清单：能力新增 / 下线时自动同步，不再手写文案 */
  describe(snapshot: AssistantSnapshot, ctx: CapabilityContext): string[] {
    const items = this.capabilities
      .filter((capability) => capability.describe && this.available(capability, snapshot, ctx))
      .sort((a, b) => (a.describeOrder ?? a.order) - (b.describeOrder ?? b.order));
    const lines: string[] = [];
    for (const capability of items) {
      const value = capability.describe!(snapshot, ctx);
      if (!value) continue;
      if (Array.isArray(value)) lines.push(...value.filter(Boolean));
      else lines.push(value);
    }
    return lines;
  }
}
