import { buildCampusRoute, type NavPlace, type NavRoute } from './campusNavigation';

export interface NavigationPanelOptions {
  places: NavPlace[];
  onRoute(route: NavRoute): void;
  onClear(): void;
  onError?(message: string): void;
  onClose?(): void;
}

export interface NavigationPanelState {
  fromId: string;
  toId: string;
  placeCount: number;
  route: {
    from: string;
    to: string;
    distance: number;
    roadDistance: number;
    accessFrom: number;
    accessTo: number;
    minutes: number;
    roadNetwork: string;
    steps: Array<{ text: string; distance: number }>;
    path: Array<{ x: number; y: number }>;
  } | null;
}

export interface NavigationPanelHandle {
  startRoute(fromId?: string, toId?: string): NavRoute | null;
  clear(): void;
  focus(): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  getRoute(): NavRoute | null;
  getState(): NavigationPanelState;
}

const QUICK_PLACES = [
  'poi:A-1 文科教学楼',
  'poi:学生公寓',
  'poi:综合楼',
  'poi:体育馆',
  'poi:南门',
];

const QUICK_ICONS: Array<{ match: RegExp; svg: string }> = [
  {
    match: /教学|综合|楼/,
    svg: '<path d="M4 21V7.2L12 3l8 4.2V21"/><path d="M3 21h18M9 10h2M13 10h2M9 14h2M13 14h2M10.5 21v-4h3v4"/>',
  },
  {
    match: /公寓|宿舍/,
    svg: '<path d="M4 11.2 12 4l8 7.2V20H4z"/><path d="M9.2 20v-6h5.6v6"/>',
  },
  {
    match: /体育|操场/,
    svg: '<rect x="3" y="7" width="18" height="10" rx="5"/><path d="M8 7v10M16 7v10"/>',
  },
  {
    match: /门/,
    svg: '<path d="M4.5 21V9L12 5l7.5 4v12"/><path d="M3 21h18M9 21v-6.5h6V21M9 12h6"/>',
  },
];

const PIN_ICON =
  '<path d="M12 21s6-5.2 6-10.2A6 6 0 0 0 6 10.8C6 15.8 12 21 12 21Z"/><circle cx="12" cy="10.8" r="2"/>';

function quickIcon(name: string): string {
  const stroke = 'fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"';
  const body = QUICK_ICONS.find((item) => item.match.test(name))?.svg ?? PIN_ICON;
  return `<svg viewBox="0 0 24 24" width="16" height="16" ${stroke} aria-hidden="true">${body}</svg>`;
}

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`校园导航缺少元素 #${id}`);
  return el as T;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function initNavigationPanel(options: NavigationPanelOptions): NavigationPanelHandle {
  const group = must<HTMLElement>('groupNav');
  const startSelect = must<HTMLSelectElement>('navStart');
  const endSelect = must<HTMLSelectElement>('navEnd');
  const goButton = must<HTMLButtonElement>('navGo');
  const swapButton = must<HTMLButtonElement>('navSwap');
  const clearButton = must<HTMLButtonElement>('navClear');
  const closeButton = must<HTMLButtonElement>('navClose');
  const replanButton = must<HTMLButtonElement>('navReplan');
  const resultClearButton = must<HTMLButtonElement>('navResultClear');
  const result = must<HTMLElement>('navResult');
  const empty = must<HTMLElement>('navEmpty');
  const routeTitle = must<HTMLElement>('navRouteTitle');
  const routeBadge = must<HTMLElement>('navRouteBadge');
  const routeMeta = must<HTMLElement>('navRouteMeta');
  const statsBox = must<HTMLElement>('navStats');
  const stepsList = must<HTMLOListElement>('navSteps');
  const quickBox = must<HTMLElement>('navQuick');

  const placeById = new Map(options.places.map((place) => [place.id, place]));

  // 按分组顺序填充下拉框
  const groups: string[] = [];
  const grouped = new Map<string, NavPlace[]>();
  for (const place of options.places) {
    if (!grouped.has(place.group)) {
      grouped.set(place.group, []);
      groups.push(place.group);
    }
    grouped.get(place.group)!.push(place);
  }
  const optionHtml = groups
    .map(
      (name) =>
        `<optgroup label="${escapeHtml(name)}">${grouped
          .get(name)!
          .map((place) => `<option value="${escapeHtml(place.id)}">${escapeHtml(place.name)}</option>`)
          .join('')}</optgroup>`
    )
    .join('');
  startSelect.innerHTML = optionHtml;
  endSelect.innerHTML = optionHtml;

  const defaults = options.places;
  const defaultStart = placeById.has('poi:南门') ? 'poi:南门' : defaults[0]?.id ?? '';
  const defaultEnd = defaults.find((place) => place.id !== defaultStart)?.id ?? defaultStart;
  startSelect.value = defaultStart;
  endSelect.value = defaultEnd;

  let currentRoute: NavRoute | null = null;
  let opened = false;
  let hideTimer = 0;

  // 常用目的地快捷标签
  const quickButtons = new Map<string, HTMLButtonElement>();
  for (const id of QUICK_PLACES) {
    const place = placeById.get(id);
    if (!place) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-quick__chip';
    button.dataset.place = id;
    button.innerHTML = `<span class="nav-quick__icon" aria-hidden="true">${quickIcon(place.name)}</span><span>${escapeHtml(place.name)}</span>`;
    button.addEventListener('click', () => {
      // 目的地正好是当前起点时自动对调，避免起终点相同
      if (id === startSelect.value) startSelect.value = endSelect.value;
      endSelect.value = id;
      startRoute();
    });
    quickButtons.set(id, button);
    quickBox.appendChild(button);
  }

  const syncQuickActive = (): void => {
    quickButtons.forEach((button, id) => {
      const active = id === endSelect.value;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };
  syncQuickActive();

  const renderResult = (route: NavRoute): void => {
    routeTitle.textContent = `${route.from.name} → ${route.to.name}`;
    routeBadge.textContent = `步行 · ${route.steps.length} 步`;
    routeMeta.textContent = `约 ${route.distance} m · 步行 ${route.minutes} 分钟`;
    statsBox.innerHTML = `
      <div class="nav-stat">
        <span>总长</span>
        <b>${route.distance}<em>m</em></b>
      </div>
      <div class="nav-stat">
        <span>道路中线</span>
        <b>${route.roadDistance}<em>m</em></b>
      </div>
      <div class="nav-stat nav-stat--accent">
        <span>步行耗时</span>
        <b>${route.minutes}<em>min</em></b>
      </div>`;
    stepsList.innerHTML = route.steps
      .map(
        (step, index) =>
          `<li><i>${index + 1}</i><span>${escapeHtml(step.text)}</span><em>${
            step.distance >= 0.5 ? `${Math.round(step.distance)} m` : '到达'
          }</em></li>`
      )
      .join('');
    result.hidden = false;
    empty.hidden = true;
    clearButton.hidden = false;
    group.classList.add('has-route');
    group.classList.remove('is-editing');
    syncQuickActive();
  };

  const clearRoute = (notify = true): void => {
    const hadRoute = Boolean(currentRoute);
    currentRoute = null;
    result.hidden = true;
    empty.hidden = false;
    clearButton.hidden = true;
    group.classList.remove('has-route', 'is-editing');
    statsBox.innerHTML = '';
    stepsList.innerHTML = '';
    if (notify && hadRoute) options.onClear();
  };

  function startRoute(fromId?: string, toId?: string): NavRoute | null {
    if (fromId) startSelect.value = fromId;
    if (toId) endSelect.value = toId;
    const from = placeById.get(startSelect.value);
    const to = placeById.get(endSelect.value);
    if (!from || !to) {
      options.onError?.('请选择有效的起点和终点');
      return null;
    }
    if (from.id === to.id) {
      options.onError?.('起点和终点不能相同');
      return null;
    }
    const route = buildCampusRoute(from, to);
    if (!route) {
      options.onError?.('两点距离过近，无需导航');
      return null;
    }
    currentRoute = route;
    renderResult(route);
    options.onRoute(route);
    return route;
  }

  goButton.addEventListener('click', () => {
    startRoute();
  });

  swapButton.addEventListener('click', () => {
    const from = startSelect.value;
    startSelect.value = endSelect.value;
    endSelect.value = from;
    if (currentRoute) startRoute();
    else {
      clearRoute();
      syncQuickActive();
    }
  });

  clearButton.addEventListener('click', () => clearRoute());
  closeButton.addEventListener('click', () => closePanel());
  resultClearButton.addEventListener('click', () => clearRoute());
  replanButton.addEventListener('click', () => {
    group.classList.add('is-editing');
    startSelect.focus({ preventScroll: true });
  });

  // 修改起终点即失效旧路线，避免面板信息与场景线条不一致
  const handleSelectChange = (): void => {
    if (currentRoute) clearRoute();
    syncQuickActive();
  };
  startSelect.addEventListener('change', handleSelectChange);
  endSelect.addEventListener('change', handleSelectChange);

  // 桌面端导航页面会随右侧面板开合/窗口宽度自适应宽度：中等宽度收紧双栏，过窄时切上下单列
  const syncStacked = (): void => {
    const width = group.offsetWidth;
    const desktop = window.innerWidth > 900 && width > 0;
    group.classList.toggle('is-compact', desktop && width >= 560 && width < 660);
    group.classList.toggle('is-stacked', desktop && width < 560);
  };
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(syncStacked).observe(group);
  }
  window.addEventListener('resize', syncStacked);

  function openPanel(): void {
    window.clearTimeout(hideTimer);
    group.hidden = false;
    syncQuickActive();
    if (!opened) {
      opened = true;
      requestAnimationFrame(() => {
        syncStacked();
        group.classList.add('is-open');
      });
    } else {
      syncStacked();
      group.classList.add('is-open');
    }
  }

  function closePanel(notify = true): void {
    if (!opened) return;
    opened = false;
    group.classList.remove('is-open');
    window.clearTimeout(hideTimer);
    hideTimer = window.setTimeout(() => {
      if (!opened) group.hidden = true;
    }, 220);
    if (notify) options.onClose?.();
  }

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && opened) closePanel();
  });

  return {
    startRoute,
    clear: () => clearRoute(),
    focus: openPanel,
    open: openPanel,
    close: () => closePanel(),
    isOpen: () => opened,
    getRoute: () => currentRoute,
    getState() {
      return {
        fromId: startSelect.value,
        toId: endSelect.value,
        placeCount: options.places.length,
        route: currentRoute
          ? {
              from: currentRoute.from.name,
              to: currentRoute.to.name,
              distance: currentRoute.distance,
              roadDistance: currentRoute.roadDistance,
              accessFrom: currentRoute.accessFrom,
              accessTo: currentRoute.accessTo,
              minutes: currentRoute.minutes,
              roadNetwork: currentRoute.roadNetwork,
              steps: currentRoute.steps,
              path: currentRoute.path,
            }
          : null,
      };
    },
  };
}
