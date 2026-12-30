import type { AssistantCapability } from './types';

/** 会话状态：当前模式 / 是否具备编辑能力，属于只读问答 */
export const statusCapability: AssistantCapability = {
  id: 'status',
  order: 1,
  answer(text, snapshot) {
    if (!/当前.*模式|现在是.*模式|演示模式吗|编辑模式吗/.test(text)) return null;
    const state = snapshot.ui;
    if (!state) return { text: '模式状态暂不可用。', polish: false };
    const editing = state.mode === 'edit';
    return {
      text: `当前是${editing ? '编辑' : '演示'}模式。`,
      polish: false,
    };
  },
};
