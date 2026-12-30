import type { AssistantCapability } from './types';
import type { Intent } from '../intent';
import { applySemanticLocate, runSemanticQuestion } from '../../semantic/query';

const SEMANTIC_KEYWORD =
  /语义|统一编码|编码|拓扑|证据链?|回路|管线|管路|房间|区域|设备|传感器|终端|台账|告警|报警|离线|属于|关联|映射|数据范围|provenance|配电|空调|新风|水泵|风机|机组|控制箱|控制柜|弱电箱|车位|停车|门禁|热水器|集热器|交换机|水箱|变电站|主机/i;

const OTHER_BIM = /A\s*-?\s*2(?![0-9])|A\s*-?\s*11(?![0-9])|文科综合楼|风雨操场|宿舍|DORM/i;
const A1_BUILDING = /A\s*-?\s*1(?![0-9])|文科教学楼|文教楼/i;
const COMPONENT_TERMS = /柱|梁|墙|门|窗|板|楼梯|栏杆|屋顶|幕墙|基础|构件/;
const DATA_INTENT = /层|楼层|构件|柱|梁|墙|门|窗|板|楼梯|多少|哪些|几|定位|高亮|清单|列出|有什么|哪一/;
const SIDE_FILTER = /(东|西|南|北)(侧|边|面)/;
const POI_NAME = /南门|图书馆|学生公寓|体育馆|食堂/;

export const semanticCapability: AssistantCapability = {
  id: 'semantic',
  order: 15,
  describeOrder: 8,
  matchIntent(text: string): Intent | null {
    const q = text.trim();
    if (!q) return null;
    // 直接粘贴统一编码
    if (/WSH-(?:BIM|GIS|SEM|IOT)-[A-Za-z0-9-]+/i.test(q)) {
      return { kind: 'semantic', question: q };
    }
    // 语义/设备/拓扑/回路/房间等明确语义查询
    if (SEMANTIC_KEYWORD.test(q)) {
      // 纯图层/画质/视角/主题控制不拦截
      if (
        /^(打开|关闭|切换|显示|隐藏|设置|调成|换个).*(图层|画质|视角|主题|夜间|日间|总平面)/.test(q) &&
        !/编码|设备|回路|拓扑|房间|语义|证据/.test(q)
      ) {
        return null;
      }
      return { kind: 'semantic', question: q };
    }
    // A-2 / A-11 / 宿舍楼 的构件/楼层数据查询（旧构件能力只索引 A-1）
    if (OTHER_BIM.test(q) && DATA_INTENT.test(q)) {
      return { kind: 'semantic', question: q };
    }
    // GIS 标注点定位/编码（避免被旧构件能力里的“门/窗”等单字误拦）
    // 综合楼即 B-4 教育综合楼（已接入 IFC 逐构件模型），由知识库 B-4 分支回答
    const mentionsPoi = POI_NAME.test(q);
    if (mentionsPoi && /定位|高亮|编码|坐标|在哪|位置|POI|标注|语义/.test(q)) {
      return { kind: 'semantic', question: q };
    }
    // A-1 的构件查询（保留带方位筛选的旧构件能力）
    if (A1_BUILDING.test(q) && !SIDE_FILTER.test(q) && COMPONENT_TERMS.test(q)) {
      return { kind: 'semantic', question: q };
    }
    // A-1 的楼层清单/数量查询
    if (A1_BUILDING.test(q) && /楼层|有几层|多少层|哪些层|标高/.test(q)) {
      return { kind: 'semantic', question: q };
    }
    return null;
  },
  async execute(intent, ctx) {
    if (intent.kind !== 'semantic') return null;
    const result = await runSemanticQuestion(intent.question);
    if (!result) return null;
    let text = result.answer;
    let meta = result.meta;
    if (result.locate) {
      const applied = await applySemanticLocate(result, ctx.hooks.locateSemantic);
      if (applied.appendText) text += applied.appendText;
      if (applied.ok) meta = `${meta} · 已三维定位`;
    }
    return { text, meta, polish: false };
  },
  async answer(text) {
    // 用户如果绕过 matchIntent（例如从其他能力 fallback），仍尝试语义底板查询
    if (!/WSH-|语义|编码|拓扑|回路|管线|设备|房间|告警|离线/.test(text)) return null;
    const result = await runSemanticQuestion(text);
    if (!result) return null;
    return { text: result.answer, meta: result.meta, polish: false };
  },
  quickAsks() {
    return [
      'A-1 地下一层配电箱属于哪个回路',
      'A-2 C区 8层有几根柱',
      'A-11 1F 有哪些门',
      '宿舍楼01 有哪些告警设备',
      '南门的统一编码是什么',
    ];
  },
  describe() {
    return '语义底板：统一编码查询与三维高亮定位（设备为演示数据）；';
  },
  fallbackText: '语义底板暂不可用，请稍后再试。',
};
