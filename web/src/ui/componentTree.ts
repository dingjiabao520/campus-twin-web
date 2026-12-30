export interface ComponentNode {
  id: string;
  label: string;
  /** glTF 节点名；有该字段的节点才能逐对象显隐 */
  nodeName?: string;
  globalId?: string | null;
  ifcType?: string | null;
  name?: string | null;
  category?: string | null;
  storey?: string | null;
  psets?: Record<string, unknown> | null;
  /** 属性集名称（只存名字，避免清单体积失控） */
  psetNames?: string[] | null;
  psetCount?: number | null;
  size?: [number, number, number];
  bottomElevation?: number | null;
  topElevation?: number | null;
  volumeApprox?: number | null;
  triangles?: number | null;
  children?: ComponentNode[];
}

export interface ComponentManifest {
  schema?: string;
  layerId: string;
  note?: string;
  capabilities?: Record<string, boolean>;
  /** 转换产物的体检数据（构件数 / 面数 / 楼层 / 包围盒 / 颜色数） */
  source?: {
    format?: string;
    ifcSchema?: string;
    fileName?: string;
    objectCount?: number;
    excludedOpeningCount?: number;
    excludedSpaceCount?: number;
    excludedEmptyCount?: number;
    storeyCount?: number;
    allStoreyCount?: number;
    storeys?: string[];
    triangleCount?: number;
    vertexCount?: number;
    colorCount?: number;
    size?: number[];
    bboxWorld?: { min: number[]; max: number[] };
    /** 楼栋中心（模型局部坐标 X 东 / Y 北），用于构件方位判断 */
    centerLocal?: [number, number];
  };
  nodes: ComponentNode[];
}

/** 构件树定位时其余构件的默认透明程度（90%，即 10% 不透明）；可切换为 80%（20% 不透明） */
export const COMPONENT_TREE_OTHER_TRANSPARENCY_DEFAULT = 0.9;
export const COMPONENT_TREE_OTHER_TRANSPARENCY_OPTIONS = [0.9, 0.8] as const;
const OTHER_TRANSPARENCY_KEY = 'campus.componentTree.otherOpacity.v1';

export interface ComponentTreeCallbacks {
  /** 逐对象显隐；nodeName 来自数据，不在这里造名字 */
  onVisibility(nodeName: string, visible: boolean): void;
  /** 点节点后把该对象作为「选中构件」高亮定位（可由调用方忽略） */
  onFocus?(node: ComponentNode | null): void;
  /** 「其余构件透明度」切换（0.9 / 0.8），由调用方即时重套当前定位状态 */
  onOtherOpacityChange?(transparency: number): void;
}

export interface ComponentTreeHandle {
  /** 传入 null 隐藏整块构件树 */
  setData(data: ComponentManifest | null): void;
  /** 当前可见状态，供验证 */
  state(): { total: number; hidden: number; focused: string | null; otherTransparency: number };
  /** 其余构件透明度：0.9（默认，90% 透明）或 0.8（80% 透明） */
  getOtherTransparency(): number;
  setOtherTransparency(transparency: number): void;
}

const MISSING = '未提取到';

const normalizeOtherTransparency = (value: number): number =>
  Number.isFinite(value) && Math.abs(value - 0.8) < 1e-6 ? 0.8 : COMPONENT_TREE_OTHER_TRANSPARENCY_DEFAULT;

function readStoredOtherTransparency(): number {
  try {
    const param = new URLSearchParams(window.location.search).get('focusOpacity');
    if (param === '0.8' || param === '80' || param === '80%') return 0.8;
    if (param === '0.9' || param === '90' || param === '90%') return 0.9;
    const raw = Number(localStorage.getItem(OTHER_TRANSPARENCY_KEY));
    if (Number.isFinite(raw) && raw > 0) return normalizeOtherTransparency(raw);
  } catch {
    /* 隐私模式忽略 */
  }
  return COMPONENT_TREE_OTHER_TRANSPARENCY_DEFAULT;
}

const $ = <T extends HTMLElement>(root: ParentNode, sel: string): T | null =>
  root.querySelector<T>(sel);

const fmt = (value: number | null | undefined, digits = 1, unit = ''): string =>
  value === null || value === undefined || !Number.isFinite(value)
    ? MISSING
    : `${value.toFixed(digits)}${unit}`;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[char];
  });

/** 收集一棵子树里所有可显隐的节点名 */
const collectNodeNames = (node: ComponentNode, out: string[] = []): string[] => {
  if (node.nodeName) out.push(node.nodeName);
  node.children?.forEach((child) => collectNodeNames(child, out));
  return out;
};

const flatten = (nodes: ComponentNode[], out: ComponentNode[] = []): ComponentNode[] => {
  nodes.forEach((node) => {
    if (node.nodeName) out.push(node);
    if (node.children) flatten(node.children, out);
  });
  return out;
};

/** 子树里的可显隐对象数（分组节点显示这个数） */
const countLeaves = (node: ComponentNode): number => {
  if (node.nodeName) return 1;
  return (node.children ?? []).reduce((sum, child) => sum + countLeaves(child), 0);
};

/**
 * 通用构件树：
 * - 层级完全按数据里的 children 渲染，不假设楼层/类别；
 * - 每个有 nodeName 的节点可独立勾选显隐，父节点勾选等于整棵子树；
 * - 客观字段有则显示，无则统一写「未提取到」；
 * - 过滤按名称/GlobalId 文本与底面标高区间。
 */
export function initComponentTree(callbacks: ComponentTreeCallbacks): ComponentTreeHandle {
  const card = document.getElementById('componentTreeCard');
  if (!card) throw new Error('缺少元素 #componentTreeCard');
  const countEl = $(card, '#ctreeCount');
  const noteEl = $(card, '#ctreeNote');
  const searchEl = $(card, '#ctreeSearch') as HTMLInputElement | null;
  const minEl = $(card, '#ctreeMinZ') as HTMLInputElement | null;
  const maxEl = $(card, '#ctreeMaxZ') as HTMLInputElement | null;
  const listEl = $(card, '#ctreeList');
  const detailEl = $(card, '#ctreeDetail');
  const bulkEl = $(card, '#ctreeActions');
  const otherOpacityEl = $(card, '#ctreeOtherOpacity') as HTMLSelectElement | null;
  if (!countEl || !noteEl || !searchEl || !minEl || !maxEl || !listEl || !detailEl || !bulkEl) {
    throw new Error('构件树 DOM 不完整');
  }

  let data: ComponentManifest | null = null;
  let visible = new Map<string, boolean>();
  let focusedId: string | null = null;
  /** 展开的分组节点 id：默认全收起，避免两万个构件一次铺满面板 */
  let expanded = new Set<string>();
  let otherTransparency = readStoredOtherTransparency();
  if (otherOpacityEl) otherOpacityEl.value = otherTransparency.toFixed(1);

  const allLeaves = (): ComponentNode[] => (data ? flatten(data.nodes) : []);

  /** 按 id 在整棵树里找节点（含分组节点） */
  const findNode = (id: string | null): ComponentNode | null => {
    if (!id || !data) return null;
    const walk = (nodes: ComponentNode[]): ComponentNode | null => {
      for (const node of nodes) {
        if (node.id === id) return node;
        const hit = node.children ? walk(node.children) : null;
        if (hit) return hit;
      }
      return null;
    };
    return walk(data.nodes);
  };

  const applyVisibility = (node: ComponentNode, value: boolean, report = true): void => {
    const names = collectNodeNames(node);
    names.forEach((name) => {
      visible.set(name, value);
      if (report) callbacks.onVisibility(name, value);
    });
  };

  const syncCheckboxes = (): void => {
    listEl.querySelectorAll<HTMLElement>('.ctree__row').forEach((row) => {
      const input = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!input) return;
      const node = findNode(row.dataset.id ?? null);
      const names = node ? collectNodeNames(node) : [];
      input.checked = names.length ? names.some((name) => visible.get(name) !== false) : true;
      input.indeterminate =
        names.length > 1 &&
        names.some((name) => visible.get(name) !== false) &&
        names.some((name) => visible.get(name) === false);
    });
    const total = allLeaves().length;
    const hidden = allLeaves().filter((node) => visible.get(node.nodeName!) === false).length;
    countEl.textContent = `${total} 个对象${hidden ? ` · 已隐藏 ${hidden}` : ''}`;
  };

  const matches = (node: ComponentNode): boolean => {
    const query = searchEl.value.trim().toLowerCase();
    if (query) {
      const haystack = [node.label, node.nodeName, node.globalId, node.ifcType, node.name, node.category, node.storey]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    const min = Number(minEl.value);
    const max = Number(maxEl.value);
    const z = node.bottomElevation;
    if (Number.isFinite(min) && minEl.value !== '' && (z === null || z === undefined || z < min)) return false;
    if (Number.isFinite(max) && maxEl.value !== '' && (z === null || z === undefined || z > max)) return false;
    return true;
  };

  const renderDetail = (node: ComponentNode | null): void => {
    if (!node) {
      detailEl.hidden = true;
      detailEl.innerHTML = '';
      return;
    }
    const psetCount =
      node.psetCount ?? (node.psetNames ? node.psetNames.length : node.psets ? Object.keys(node.psets).length : null);
    const rows: Array<[string, string]> = [
      ['构件标识 GlobalId', node.globalId ?? MISSING],
      ['IFC 类型', node.ifcType ?? MISSING],
      ['构件名称', node.name ?? MISSING],
      ['类别', node.category ?? MISSING],
      ['所属楼层', node.storey ?? MISSING],
      ['属性集', psetCount === null ? MISSING : `${psetCount} 项`],
      [
        '包围盒尺寸 长×宽×高',
        node.size && node.size.length === 3
          ? `${node.size[0].toFixed(2)} × ${node.size[1].toFixed(2)} × ${node.size[2].toFixed(2)} m`
          : MISSING,
      ],
      ['底面标高', fmt(node.bottomElevation, 2, ' m')],
      ['顶面标高', fmt(node.topElevation, 2, ' m')],
      ['可显示几何节点', node.nodeName ?? '分组节点，不可单独显隐'],
      ['三角面数', node.triangles != null ? node.triangles.toLocaleString() : MISSING],
      ['体积近似', node.volumeApprox != null ? `${node.volumeApprox.toFixed(2)} m³` : MISSING],
    ];
    detailEl.hidden = false;
    detailEl.innerHTML = `
      <p class="ctree__detail-title">${escapeHtml(node.label)}</p>
      <dl class="ctree__detail-grid">
        ${rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
      </dl>
      ${
        node.psetNames && node.psetNames.length
          ? `<p class="ctree__detail-note">属性集：${escapeHtml(node.psetNames.join('、'))}</p>`
          : ''
      }`;
  };

  /** 过滤激活时自动展开所有命中分组，方便直接看到构件 */
  const filtering = (): boolean =>
    Boolean(searchEl.value.trim() || minEl.value !== '' || maxEl.value !== '');

  const renderList = (): void => {
    if (!data) return;
    const renderNode = (node: ComponentNode, depth: number): string => {
      const names = collectNodeNames(node);
      const checked = names.length ? names.some((name) => visible.get(name) !== false) : false;
      const hasChildren = Boolean(node.children?.length);
      const open = hasChildren && (expanded.has(node.id) || filtering());
      const meta = hasChildren ? `${countLeaves(node).toLocaleString()} 个构件` : (node.globalId ?? MISSING);
      const row = `
        <div class="ctree__row${focusedId === node.id ? ' is-focus' : ''}" data-id="${escapeHtml(node.id)}" style="--depth:${depth}">
          ${
            hasChildren
              ? `<button class="ctree__caret${open ? ' is-open' : ''}" type="button" data-act="toggle" aria-expanded="${open}" aria-label="${escapeHtml(node.label)} 展开">▸</button>`
              : '<span class="ctree__caret ctree__caret--none"></span>'
          }
          ${
            names.length
              ? `<input class="ctree__check" type="checkbox" data-node="${escapeHtml(node.nodeName ?? '')}"${checked ? ' checked' : ''} aria-label="${escapeHtml(node.label)} 显隐" />`
              : '<span class="ctree__check ctree__check--placeholder"></span>'
          }
          <button class="ctree__label" type="button" title="${escapeHtml(node.label)}">
            <span class="ctree__name">${escapeHtml(node.label)}</span>
            <span class="ctree__meta">${escapeHtml(meta)}</span>
          </button>
        </div>`;
      const children = open ? (node.children ?? []).filter((child) => matchesTree(child)) : [];
      const childHtml = children.length
        ? `<div class="ctree__children">${children.map((child) => renderNode(child, depth + 1)).join('')}</div>`
        : '';
      return row + childHtml;
    };
    const visibleNodes = data.nodes.filter((node) => matchesTree(node));
    listEl.innerHTML = visibleNodes.length
      ? visibleNodes.map((node) => renderNode(node, 0)).join('')
      : '<p class="ctree__empty">没有匹配的对象</p>';
    syncCheckboxes();
    renderDetail(focusedId ? allLeaves().find((node) => node.id === focusedId) ?? null : null);
  };

  /** 父节点只要有一个后代命中就保留，便于在层级数据里过滤 */
  const matchesTree = (node: ComponentNode): boolean => {
    if (matches(node)) return true;
    return Boolean(node.children?.some((child) => matchesTree(child)));
  };

  const rerender = (): void => {
    if (!data) return;
    renderList();
  };

  listEl.addEventListener('change', (event) => {
    const input = (event.target as HTMLElement).closest<HTMLInputElement>('input[type="checkbox"]');
    if (!input) return;
    const row = input.closest<HTMLElement>('.ctree__row');
    const node = findNode(row?.dataset.id ?? null);
    if (!node) return;
    applyVisibility(node, input.checked);
    syncCheckboxes();
  });

  listEl.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    // 复选框只负责显隐，不触发定位 / 高亮切换
    if (target.closest('.ctree__check')) return;
    const row = target.closest<HTMLElement>('.ctree__row');
    const id = row?.dataset.id;
    if (!row || !id || !data) return;
    const node = findNode(id);
    if (!node) return;
    const hasChildren = Boolean(node.children?.length);
    // 分组节点：点箭头只展开/收起；点名称/整行展开并定位高亮该楼层或类别下的全部构件
    const onCaret = Boolean(target.closest('.ctree__caret'));
    if (hasChildren && onCaret) {
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      renderList();
      return;
    }
    if (hasChildren) {
      expanded.add(id);
      focusedId = id;
      renderList();
      renderDetail(node.nodeName ? node : null);
      if (collectNodeNames(node).length) callbacks.onFocus?.(node);
      return;
    }
    focusedId = id;
    listEl.querySelectorAll('.ctree__row').forEach((el) => el.classList.toggle('is-focus', el === row));
    renderDetail(node);
    callbacks.onFocus?.(node);
  });

  const setOtherTransparency = (value: number, notify = true): void => {
    const next = normalizeOtherTransparency(value);
    otherTransparency = next;
    if (otherOpacityEl) otherOpacityEl.value = next.toFixed(1);
    try {
      localStorage.setItem(OTHER_TRANSPARENCY_KEY, next.toFixed(1));
    } catch {
      /* 隐私模式忽略 */
    }
    if (notify) callbacks.onOtherOpacityChange?.(next);
  };
  otherOpacityEl?.addEventListener('change', () => {
    setOtherTransparency(Number(otherOpacityEl.value));
  });
  otherOpacityEl?.addEventListener('pointerdown', (event) => event.stopPropagation());

  bulkEl.addEventListener('click', (event) => {
    const action = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]')?.dataset.act;
    if (!action || !data) return;
    const leaves = allLeaves();
    if (action === 'all') {
      leaves.forEach((node) => applyVisibility(node, true, false));
      leaves.forEach((node) => callbacks.onVisibility(node.nodeName!, true));
    } else if (action === 'none') {
      leaves.forEach((node) => applyVisibility(node, false, false));
      leaves.forEach((node) => callbacks.onVisibility(node.nodeName!, false));
    } else if (action === 'only') {
      const focused = allLeaves().find((node) => node.id === focusedId);
      if (!focused) return;
      leaves.forEach((node) => {
        const on = node === focused;
        visible.set(node.nodeName!, on);
        callbacks.onVisibility(node.nodeName!, on);
      });
    }
    syncCheckboxes();
  });

  searchEl.addEventListener('input', rerender);
  minEl.addEventListener('input', rerender);
  maxEl.addEventListener('input', rerender);
  [searchEl, minEl, maxEl].forEach((el) =>
    el.addEventListener('pointerdown', (event) => event.stopPropagation())
  );

  return {
    setData(next) {
      if (next === data) return;
      data = next;
      card.hidden = !next;
      if (!next) {
        listEl.innerHTML = '';
        detailEl.hidden = true;
        countEl.textContent = '';
        noteEl.textContent = '';
        visible = new Map();
        focusedId = null;
        return;
      }
      visible = new Map();
      flatten(next.nodes).forEach((node) => visible.set(node.nodeName!, true));
      focusedId = null;
      expanded = new Set();
      searchEl.value = '';
      minEl.value = '';
      maxEl.value = '';
      noteEl.textContent = next.note ?? '该模型暂无楼层与类别信息。';
      renderList();
    },
    state() {
      const leaves = allLeaves();
      return {
        total: leaves.length,
        hidden: leaves.filter((node) => visible.get(node.nodeName!) === false).length,
        focused: focusedId,
        otherTransparency,
      };
    },
    getOtherTransparency() {
      return otherTransparency;
    },
    setOtherTransparency(transparency) {
      setOtherTransparency(transparency);
    },
  };
}
