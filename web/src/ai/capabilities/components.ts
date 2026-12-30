import { detectComponentTerms } from '../componentIndex';
import { parseFloor, parseSide } from '../intent';
import type { AssistantCapability, CapabilityContext, CapabilityReply } from './types';
import type { Intent } from '../intent';

/**
 * 新 IFC 模型用 22 位 GlobalId，glTF 节点名形如 el-11875；
 * 两者都直接对应渲染网格，可用于单构件定位与高亮。
 */
const IFC_GUID_RE = /(?:^|[^0-9a-z_$])([0-9a-z_$]{22})(?![0-9a-z_$])/i;
const NODE_NAME_RE = /\bel-\d{4,6}\b/i;

const COMPONENT_META = '来源：A-1 IFC 构件索引（15,332 条，含楼层与构件节点名）';

function formatNumber(value: number): string {
  return value.toLocaleString('zh-CN');
}

async function handleComponents(
  intent: Extract<Intent, { kind: 'components' }>,
  ctx: CapabilityContext
): Promise<CapabilityReply> {
  const index = await ctx.getIndex();
  const label = intent.terms.length ? intent.terms.join(' / ') : '全部构件';
  const result = index.query({
    terms: intent.terms,
    floor: intent.floor,
    side: intent.side,
    centerOf: ctx.hooks.getComponentCenter,
  });
  const named = Math.round(index.nodeCoverage * index.total);

  if (intent.terms.length && !result.termTotal) {
    return {
      text: `新 IFC 构件索引里没有「${label}」。可统计的类别有：${index
        .availableTerms(10)
        .join('、')} 等。`,
      plain: `没有找到“${label}”这类构件，下面列出可查询类别。`,
      meta: COMPONENT_META,
      polish: false,
    };
  }

  const lines: string[] = [];
  if (!intent.terms.length) {
    lines.push(
      `A-1 新 IFC 构件索引共 ${formatNumber(index.total)} 条；可显示几何节点 ${formatNumber(
        named
      )}/${formatNumber(index.total)}（${Math.round(index.nodeCoverage * 100)}%）。`
    );
  } else {
    lines.push(
      `A-1 新 IFC 构件索引共 ${formatNumber(index.total)} 条；「${label}」命中 ${formatNumber(
        result.termTotal
      )} 个。`
    );
  }

  if (intent.floor !== null) {
    if (!result.floorStoreys.length) {
      lines.push(
        `索引里没有 ${intent.floor} 层这个标高。可用楼层包括 F1~F5、2F/3F、基础/地下层和屋面层等。`
      );
    } else {
      lines.push(
        `${intent.floor} 层对应标高 ${result.floorStoreys.join('、')}，命中 ${formatNumber(
          result.floorTotal
        )} 个。`
      );
    }
  }
  if (intent.side) {
    if (!result.sideAvailable) {
      lines.push('三维模型尚未加载完成，暂时无法按方位筛选；模型加载后再问一次即可。');
    } else if (result.sideApplied) {
      lines.push(
        `按「${intent.side}」筛选（构件几何中心相对楼栋中心，模型局部 X 东 / Y 北）后剩 ${formatNumber(
          result.finalTotal
        )} 个。`
      );
    }
  }

  if (result.finalTotal) {
    const sample = result.matches
      .slice(0, 6)
      .map(
        (entry) => `${entry.name || '未命名'}（${entry.storey || '未标注楼层'}，${entry.nodeName}）`
      );
    lines.push(`示例：${sample.join('；')}${result.finalTotal > sample.length ? ' 等' : ''}。`);
    if (intent.floor === null && result.storeyCounts.length > 1) {
      const distribution = result.storeyCounts
        .slice(0, 6)
        .map((item) => `${item.storey} ${formatNumber(item.count)}`)
        .join(' · ');
      lines.push(`楼层分布：${distribution}${result.storeyCounts.length > 6 ? ' 等' : ''}。`);
    }
  }

  let locatedOk = false;
  if (result.finalTotal && intent.locate) {
    const located = ctx.hooks.locateComponents?.(
      result.matches.map((entry) => entry.nodeName),
      { highlight: true }
    );
    locatedOk = Boolean(located?.ok);
    if (located?.ok) {
      lines.push(
        `已在模型中高亮 ${formatNumber(located.count)} 个构件，并把镜头定位到这些构件的包围盒。`
      );
    } else {
      lines.push('构件索引已命中，但三维模型尚未加载完成，暂时无法在场景里高亮定位。');
    }
  } else if (result.finalTotal) {
    lines.push('要直接看的话，问「定位这些构件」或贴一个构件 GlobalId，我可以在模型里高亮并飞过去。');
  }

  lines.push(
    `可显示几何节点：${formatNumber(named)}/${formatNumber(
      index.total
    )}（${Math.round(index.nodeCoverage * 100)}%），每个命中结果都带 nodeName，可逐构件显隐和定位。`
  );
  const where = `A-1${intent.floor !== null ? ` ${intent.floor} 层` : ''}${intent.side ? ` ${intent.side}侧` : ''}`;
  const what = intent.terms.length ? label : '全部构件';
  const whereLabel = where === 'A-1' ? 'A-1 的' : `${where}的`;
  const plain = result.finalTotal
    ? `${whereLabel}${what}共有 ${formatNumber(result.finalTotal)} 个${locatedOk ? '，已在模型中高亮定位' : ''}。`
    : `${whereLabel}${what}没有找到符合条件的构件。`;
  return { text: lines.join('\n'), plain, meta: COMPONENT_META, polish: true };
}

async function handleComponentId(id: string, ctx: CapabilityContext): Promise<CapabilityReply> {
  const index = await ctx.getIndex();
  const entry = index.entry(id);
  if (!entry) {
    return {
      text: `新 IFC 构件索引里没有 ${id}。请粘贴 22 位 GlobalId（如 1qJ5GrFu1CBADZCcezw1h3）或节点名（如 el-11875）。`,
      plain: `没有找到编号 ${id} 的构件，请核对 GlobalId 或节点名。`,
      meta: COMPONENT_META,
      polish: false,
    };
  }
  const side = index.describeSide(entry, ctx.hooks.getComponentCenter);
  const size = entry.size
    ? `${entry.size.map((value) => value.toFixed(2)).join(' × ')} m`
    : '未记录';
  const lines = [
    `构件记录：${entry.name || '未命名'}`,
    `GlobalId：${entry.globalId || '未记录'}`,
    `IfcType / ObjectType：${entry.ifcType || '—'} / ${entry.category || '—'}`,
    `所属楼层：${entry.storey || '未标注'}`,
    `方位：${side}`,
    `包围盒尺寸：${size}`,
    `底 / 顶标高：${entry.bottomElevation ?? '—'} / ${entry.topElevation ?? '—'} m`,
    `几何节点：${entry.nodeName}（可显示、可定位）`,
    `属性集：${entry.psetCount} 项；三角面：${formatNumber(entry.triangles)}`,
  ];
  const located = ctx.hooks.locateComponents?.([entry.nodeName], { highlight: true });
  lines.push(
    located?.ok
      ? '已在模型中高亮并定位到该构件。'
      : '三维模型尚未加载完成，暂时无法在场景中定位。'
  );
  const plain = `找到构件“${entry.name || '未命名'}”，位于${entry.storey || '未标注楼层'}，${
    located?.ok ? '已在模型中高亮定位' : '模型加载后可在场景中定位'
  }。`;
  return { text: lines.join('\n'), plain, polish: false };
}

/** 构件查询与定位：命中后可真正高亮到渲染网格 */
export const componentsCapability: AssistantCapability = {
  id: 'components',
  order: 20,
  describeOrder: 10,
  fallbackText: '构件索引读取失败，请稍后重试。',

  matchIntent(raw) {
    const text = raw.replace(/\s/g, '').toLowerCase();
    if (!text) return null;

    const nodeMatch = raw.match(NODE_NAME_RE);
    if (nodeMatch) return { kind: 'componentId', id: nodeMatch[0].toLowerCase() };
    const guidMatch = raw.match(IFC_GUID_RE);
    if (guidMatch) return { kind: 'componentId', id: guidMatch[1].toLowerCase() };

    // B-3 教育组团、B-4 教育综合楼（含总平面「综合楼」点位）不是 A-1 构件索引范围，交给知识库回答
    // 用原始文本判断：去空格后「B-4 1F」会变成 b-41f，被误当成 B-41
    if (
      /b\s*-?\s*3(?![0-9])|b\s*-?\s*4(?![0-9])|教育组团|教育综合楼|综合楼/i.test(raw) &&
      !/文科综合楼|a\s*-?\s*2(?![0-9])/i.test(raw)
    ) {
      return null;
    }

    const terms = detectComponentTerms(text);
    const componentQuery =
      terms.length > 0 ||
      (/构件|台账/.test(text) && /索引|清单|台账|总量|总数|覆盖|多少|几个|哪些|有什么|全部|所有/.test(text));
    if (!componentQuery) return null;
    const locate = /定位|找到|高亮|标出|指出|看看|在哪|哪些|有什么|列出|显示/.test(text);
    return {
      kind: 'components',
      terms,
      floor: parseFloor(text),
      side: parseSide(text),
      locate,
    };
  },

  execute(intent, ctx) {
    if (intent.kind === 'components') return handleComponents(intent, ctx);
    if (intent.kind === 'componentId') return handleComponentId(intent.id, ctx);
    return null;
  },

  quickAsks(snapshot) {
    return snapshot.ui?.componentsReady ? ['有多少根梁', '三层东侧有哪些柱'] : [];
  },

  describe() {
    return '构件查询：按类别、楼层和方位统计，支持 GlobalId / 节点名定位高亮；';
  },
};
