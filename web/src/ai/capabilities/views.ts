import type { ViewKey } from '../../cesium/cameraDirector';
import type { AssistantCapability } from './types';

const normalize = (text: string) => text.replace(/\s/g, '').toLowerCase();
const has = (text: string, words: string[]) => words.some((word) => text.includes(word));

const VIEW_TERMS: Array<{ view: ViewKey; words: string[] }> = [
  { view: 'teach', words: ['教学区', '教学楼视角', '教学组团'] },
  { view: 'south', words: ['南门', '南侧视角', '南面视角'] },
  { view: 'top', words: ['正俯视', '俯视', '顶视', '上帝视角', '平面视角'] },
  { view: 'overview', words: ['总览', '全貌', '全局', '复位', '恢复视角', '回正'] },
];

const VIEW_LABEL: Record<ViewKey, string> = {
  overview: '校区总览',
  south: '南门视角',
  teach: '教学区',
  top: '正俯视',
};

/** 视角预设与楼栋跳转（文科教学楼 → A-1） */
export const viewsCapability: AssistantCapability = {
  id: 'views',
  // 排在校舍构件（20）之前：「南门视角」里的「门」不能被构件查询误拦成门构件统计
  order: 18,
  describeOrder: 30,

  matchIntent(raw) {
    const text = normalize(raw);
    if (/文科教学楼|文科楼|b01/.test(text) && /飞|定位|带我|看看|查看|聚焦|过去|到这/.test(text)) {
      return { kind: 'fly', code: 'B01' };
    }
    if (/风雨操场|a-11|a11/.test(text) && /飞|定位|带我|看看|查看|聚焦|过去|到这/.test(text)) {
      return { kind: 'fly', code: 'a11' };
    }
    if (/b\s*-?\s*4(?![0-9])|教育综合楼/i.test(raw) && /飞|定位|带我|看看|查看|聚焦|过去|到这/.test(text)) {
      return { kind: 'fly', code: 'b4' };
    }
    if (/b\s*-?\s*3(?![0-9])|教育组团(?!食堂)/i.test(raw) && /飞|定位|带我|看看|查看|聚焦|过去|到这/.test(text)) {
      return { kind: 'fly', code: 'b3' };
    }
    for (const item of VIEW_TERMS) {
      if (has(text, item.words)) return { kind: 'view', view: item.view };
    }
    return null;
  },

  execute(intent, ctx) {
    if (intent.kind === 'fly') {
      ctx.hooks.flyBuilding(intent.code);
      ctx.hooks.select(intent.code);
      const target =
        intent.code === 'a11'
          ? 'A-11 风雨操场'
          : intent.code === 'b4'
            ? 'B-4 教育综合楼'
            : intent.code === 'b3'
              ? 'B-3 教育组团'
              : 'A-1 文科教学楼';
      return {
        text: `镜头已飞到 ${target}，右侧详情同步切换到对应模型。`,
        polish: false,
      };
    }
    if (intent.kind === 'view') {
      ctx.hooks.flyView(intent.view);
      return {
        text: `已切换到「${VIEW_LABEL[intent.view]}」视角。`,
        polish: false,
      };
    }
    return null;
  },

  describe() {
    return '视角：预设视角、楼栋定位与视角设置；';
  },
};
