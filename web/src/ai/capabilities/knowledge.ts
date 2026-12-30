import { answerCampusQuestion } from '../knowledge';
import { isJudgeMode, redactOrgNames } from '../../ui/judgeMode';
import type { AssistantCapability } from './types';

/**
 * 为知识类回答生成一句放在最前面的通俗结论；
 * 具体数据、坐标与口径仍保留在下方明细中。
 */
function plainKnowledgeLead(question: string, answer: string): string {
  const q = question.replace(/\s/g, '');
  if (/研究方向|项目介绍|什么项目|项目是做什么|项目研究|技术路线|研究目标|预期成果|成果进展|轻孪/.test(q)) {
    return '“轻孪智校”把校园多源数据统一打通，并做成轻量化的三维数字孪生校园。';
  }
  if (/创新点|创新特色|创新机制|机制创新|项目创新/.test(q)) {
    return '项目有 3 个机制创新：语义融合可审计、轻量化保留语义、跨端真值同步。';
  }
  if (/对外通道|对外路线|对外联系|校际联系|荥阳城区|怎么去|最近.*(道路|主干道|路)/.test(q)) {
    return '校区在荥阳万山湖，从南门出发去马寨校区约 25 分钟、去荥阳城区约 18 分钟。';
  }
  if (/校区|学校|校园|在哪里|位置|地址/.test(q) && /万山湖|荥阳/.test(answer)) {
    return '校区位于河南荥阳万山湖，东侧临近陇海西路，南门为主出入口。';
  }
  const clean = answer.replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '');
  const name = answer.match(/^(A-1 文科教学楼|A-2 文科综合楼|A-11 风雨操场|B-3 教育组团|B-4 教育综合楼|宿舍楼)/)?.[1];
  if (name) {
    if (/几层|多少层|层数|层高|楼层|标高/.test(q)) {
      const m = answer.match(/共?\s*(\d+)\s*个(?:使用|主)?楼层|列出\s*(\d+)\s*个/);
      if (m) return `${name}共 ${m[1] ?? m[2]} 个使用楼层，具体楼层见下方明细。`;
    }
    if (/构件|多少条|节点/.test(q)) {
      const m = answer.match(/([\d,]+)\s*个独立构件/);
      if (m) {
        const count = Number(m[1].replace(/,/g, '')).toLocaleString('zh-CN');
        return `${name}共有 ${count} 个构件，可在模型中按楼层查看与定位。`;
      }
      return `${name}的构件可在「模型浏览」中展开构件树查看。`;
    }
    if (/面积|多大|平方米|平米|房间/.test(q)) {
      const m = clean.match(/平面(?:尺寸)?约?\s*([\d.]+\s*[×x]\s*[\d.]+)\s*m/);
      return `${name}${m ? `平面约 ${m[1].replace(/\s/g, '')} m` : '已接入三维模型'}，房间面积见下方明细。`;
    }
    if (/哪|位置|在哪|坐标|地址|怎么走/.test(q)) {
      const m =
        clean.match(/位于([^，。；]{2,24})/) ??
        clean.match(new RegExp(`${name}(?:在|位于)(?:总平面)?([^，。；]{2,20})`));
      const rawDir = m?.[1] ?? '';
      const dir = rawDir
        .replace(/北东/g, '东北')
        .replace(/南东/g, '东南')
        .replace(/北西/g, '西北')
        .replace(/南西/g, '西南');
      const bareDir = dir.replace(/^校园/, '');
      const place = /^(东北|西北|东南|西南|东|西|南|北)部$/.test(bareDir) ? `校园${bareDir}` : dir;
      return `${name}${place ? `位于${place}` : '位于校园内'}，可在模型中一键定位。`;
    }
    return `${name}已接入三维逐构件模型，关键数据见下方明细。`;
  }
  if (/模型地址|数据来源|来源|口径/.test(q)) {
    return '平台数据来自 DWG 总平面、IFC 模型与公开地理数据，演示设备不是校方真实台账。';
  }
  const first = clean.split(/[。；]/)[0]?.trim() ?? '';
  if (first.length >= 8) return first.length > 68 ? `${first.slice(0, 66)}…` : `${first}。`;
  return '下面给出平台现有资料中的准确信息。';
}

/**
 * 校园知识与数据来源：只回答工程内已有的确定事实，
 * 未命中时返回 null 交给助手兜底，不编造数据。
 */
export const knowledgeCapability: AssistantCapability = {
  id: 'knowledge',
  order: 60,
  describeOrder: 50,
  fallbackText: '本地知识库暂时读取失败，请稍后重试。',

  answer(text, _snapshot, ctx) {
    const answer = answerCampusQuestion(text, ctx.knowledge);
    if (!answer) return null;
    return {
      text: isJudgeMode() ? redactOrgNames(answer.text) : answer.text,
      plain: plainKnowledgeLead(text, answer.text),
      polish: true,
      focus: answer.focus,
    };
  },

  quickAsks(snapshot) {
    const asks = ['研究方向', '创新点有哪些', '文科教学楼在哪'];
    const state = snapshot.ui;
    if (state?.layers.some((layer) => layer.key === 'a11' && layer.available)) {
      asks.push('风雨操场在哪');
    }
    if (state?.editAvailable) {
      asks.push(state.mode === 'edit' ? '总平面怎么校准' : '怎么进入编辑模式');
    }
    return asks;
  },

  describe(_snapshot, ctx) {
    const lines = [
      '构件树：逐层显隐、搜索与标高筛选；',
    ];
    if (ctx.knowledge.editAvailable) {
      lines.push('编辑模式：双击右上角「编辑」或添加 ?mode=edit 开启；');
    }
    lines.push('校园知识：项目研究方向（三个机制创新点、技术路线、成果进展），楼栋、面积、位置与地址、对外通道、数据来源说明，以及当前模式/画质/图层状态查询。');
    return lines;
  },
};
