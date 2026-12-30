import type { SceneLayerKey } from '../intent';
import type { AssistantCapability, AssistantSnapshot } from './types';

const normalize = (text: string) => text.replace(/\s/g, '').toLowerCase();
const has = (text: string, words: string[]) => words.some((word) => text.includes(word));

const LAYER_LABEL: Record<SceneLayerKey, string> = {
  plan: '一期总平面',
  bim: 'A-1 文科教学楼',
  a11: 'A-11 风雨操场',
  dorm: '宿舍楼',
  terrain: '校园地形（DWG重建）',
  external: '对外通道',
};

/**
 * 内置图层同义词。新图层（例如能耗热力、设备分布）只要出现在
 * getUiState().layers 里，就会按标签自动补词，无需改这里。
 */
const LAYER_TERMS: Array<{ key: SceneLayerKey; words: string[] }> = [
  { key: 'plan', words: ['总平面', '总图', '平面图', '图纸', '红线图', '叠层'] },
  { key: 'dorm', words: ['ifc宿舍', '宿舍楼', '宿舍', '公寓模型'] },
  { key: 'bim', words: ['a-1模型', 'a1模型', 'bim模型', '精模', '精细模型', 'bim', '教学模型'] },
  { key: 'a11', words: ['a-11模型', 'a11模型', '风雨操场模型', '风雨操场'] },
  { key: 'terrain', words: ['校园地形', '地形模型', 'dwg地形', 'dwg重建', '地形'] },
  { key: 'external', words: ['对外通道', '对外路线', '对外联系', '校际通道', '城区通道', '对外交通', '驾车通道'] },
];

type LayerSnapshot = AssistantSnapshot;

/** 当前场景里存在、但内置词表没覆盖的图层，用标签派生同义词 */
function layerTerms(snapshot: LayerSnapshot) {
  const terms = LAYER_TERMS.map((item) => ({ ...item, words: [...item.words] }));
  const known = new Set(terms.map((item) => item.key));
  for (const layer of snapshot.ui?.layers ?? []) {
    if (known.has(layer.key)) continue;
    const label = layer.label.trim();
    if (!label) continue;
    const short = label.replace(/(图层|模型|点位|分布|热力)$/g, '');
    terms.push({ key: layer.key, words: short && short !== label ? [label, short] : [label] });
  }
  return terms;
}

/** 图层与模型显隐：总平面、A-1、宿舍楼及新增图层共用一套开关口径 */
export const layersCapability: AssistantCapability = {
  id: 'layers',
  order: 30,
  describeOrder: 20,

  matchIntent(raw, snapshot) {
    const text = normalize(raw);
    const action = /打开|关闭|关掉|显示|隐藏|开启|展示|收起|切换/.test(text);
    const question = /什么|怎么|为什么|哪些|是否|如何|吗/.test(text);
    if (!action || question) return null;
    for (const item of layerTerms(snapshot)) {
      if (!has(text, item.words)) continue;
      const visible = !/关掉|关闭|隐藏|不显示|取消|收起/.test(text);
      return { kind: 'layer', layer: item.key, visible };
    }
    return null;
  },

  execute(intent, ctx) {
    if (intent.kind !== 'layer') return null;
    ctx.hooks.setLayer(intent.layer, intent.visible);
    return {
      text: `已${intent.visible ? '打开' : '关闭'}「${LAYER_LABEL[intent.layer]}」图层。`,
      polish: false,
    };
  },

  quickAsks(snapshot) {
    const asks: string[] = [];
    const find = (key: SceneLayerKey) => snapshot.ui?.layers.find((layer) => layer.key === key);
    const plan = find('plan');
    if (!snapshot.ui || plan?.available !== false) {
      asks.push(plan?.visible === false ? '打开一期总平面' : '关闭一期总平面');
    }
    const bim = find('bim');
    if (bim?.available) asks.push(bim.visible ? '关闭A-1模型' : '打开A-1模型');
    const dorm = find('dorm');
    if (dorm?.available) asks.push(dorm.visible ? '关闭宿舍楼' : '打开宿舍楼');
    const a11 = find('a11');
    if (a11?.available) asks.push(a11.visible ? '关闭风雨操场' : '打开风雨操场');
    const terrain = find('terrain');
    if (terrain?.available) asks.push(terrain.visible ? '关闭地形模型' : '打开地形模型');
    const external = find('external');
    if (external?.available) asks.push(external.visible ? '关闭对外通道' : '打开对外通道');
    return asks;
  },

  describe() {
    return '图层与模型：总平面、模型与地形显隐及透明度；';
  },
};
