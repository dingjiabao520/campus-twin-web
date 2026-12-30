type Side = 'left' | 'right';

export interface PanelController {
  open(side: Side): void;
  close(side: Side): void;
  toggle(side: Side): void;
  closeAll(): void;
  isOpen(side: Side): boolean;
}

/**
 * 两侧面板开合：
 * - 桌面：初始隐藏在屏幕外，检测到第一次鼠标移动后左右面板同时滑出并常驻，
 *   之后只由面板上的收起按钮（或边缘热区）收起，不随鼠标移开自动收回；
 * - 触屏/窄屏：hover 不可用，改用底部「数据 / 详情」按钮控制底部抽屉，点 3D 场景可收起；
 * - 面板内的滚轮/按下事件不向三维场景传递，避免触发 Cesium 缩放或拖拽。
 */
export function initAutoPanels(app: HTMLElement): PanelController {
  const sides: Side[] = ['left', 'right'];
  const opened = new Map<Side, boolean>(sides.map((side) => [side, false]));

  const hoverQuery = window.matchMedia('(hover: hover) and (pointer: fine)');
  const compactQuery = window.matchMedia('(max-width: 900px)');

  const syncTriggers = (side: Side, open: boolean) => {
    app.querySelectorAll<HTMLButtonElement>(`button[data-panel="${side}"]`).forEach((button) => {
      button.classList.toggle('is-active', open);
      button.setAttribute('aria-expanded', String(open));
    });
  };

  const apply = (side: Side, open: boolean) => {
    if (opened.get(side) === open) return;
    opened.set(side, open);
    app.classList.toggle(`is-${side}-open`, open);
    const panel = app.querySelector<HTMLElement>(`.panel--${side}`);
    if (panel) panel.inert = !open;
    syncTriggers(side, open);
  };

  const closeAll = () => {
    for (const side of sides) apply(side, false);
  };

  const open = (side: Side) => {
    const wasOpen = opened.get(side) === true;
    if (compactQuery.matches) {
      for (const other of sides) if (other !== side) apply(other, false);
    }
    apply(side, true);
    // 通知外部（如手机端助手浮层）让位，避免两层底部浮层互相遮挡
    if (!wasOpen) {
      app.dispatchEvent(new CustomEvent('campus:panel-open', { detail: { side } }));
    }
  };

  const controller: PanelController = {
    open,
    close(side) {
      apply(side, false);
    },
    toggle(side) {
      if (opened.get(side)) apply(side, false);
      else open(side);
    },
    closeAll,
    isOpen(side) {
      return opened.get(side) === true;
    },
  };

  for (const side of sides) {
    const panel = app.querySelector<HTMLElement>(`.panel--${side}`);
    if (!panel) continue;

    panel.inert = true;
    // 面板内的交互不外溢到 3D 视图
    panel.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
    panel.addEventListener('pointerdown', (event) => event.stopPropagation());
    panel.addEventListener('dblclick', (event) => event.stopPropagation());

    // 收起后点边缘热区可再次唤出单侧面板
    app.querySelector<HTMLElement>(`.edge--${side}`)?.addEventListener('click', () => apply(side, true));
  }

  /**
   * 桌面：第一次鼠标移动时双面板同时滑出。
   * revealed 保证只触发一次，避免动画过程中被后续 pointermove 打断或反复触发。
   */
  let revealed = false;
  function onPointerMove(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    if (revealed) return;
    revealed = true;
    window.removeEventListener('pointermove', onPointerMove);
    apply('left', true);
    apply('right', true);
  }

  if (hoverQuery.matches) {
    window.addEventListener('pointermove', onPointerMove, { passive: true });
  }

  // 面板上的显式收起按钮
  app.querySelectorAll<HTMLButtonElement>('.panel__close[data-close]').forEach((button) => {
    button.addEventListener('click', () => apply(button.dataset.close as Side, false));
  });

  // 底部「数据 / 详情」切换按钮（触屏设备可见；手机端并入 dock 底栏）
  app.querySelectorAll<HTMLButtonElement>('button[data-panel]').forEach((button) => {
    button.addEventListener('click', () => controller.toggle(button.dataset.panel as Side));
  });

  // 触屏上点击 3D 区域收起抽屉；桌面不再因为点场景把常驻面板收掉
  app.addEventListener('pointerdown', (event) => {
    if (hoverQuery.matches && !compactQuery.matches) return;
    const target = event.target as HTMLElement;
    if (target.closest('.panel') || target.closest('.edge') || target.closest('.mtabs') || target.closest('.dock')) return;
    closeAll();
  });

  return controller;
}
