import { withBase } from '../config/base';
import { loadComponentIndex } from './componentIndex';
import { isJudgeMode, redactOrgNames } from '../ui/judgeMode';
import { llmReady, polishAnswer } from './llm';
import { createAssistantRegistry } from './capabilities';
import type {
  AssistantHooks,
  AssistantSnapshot,
  AssistantUiState,
  CapabilityContext,
  CapabilityReply,
} from './capabilities/types';
import type { KnowledgeContext } from './knowledge';

/**
 * 校园智能助手浮窗。
 *
 * 面板只负责界面与消息流；意图解析、构件检索、场景动作、知识问答都来自能力注册表，
 * 新功能接入只需注册能力，不再改这里。大模型只负责把本地结论换一种说法。
 */

export type {
  AssistantHooks,
  AssistantLayerState,
  AssistantSceneContext,
  AssistantUiState,
} from './capabilities/types';

export interface AssistantOptions {
  /** A-1 新 IFC 构件索引路径，来自 manifest 或默认路径 */
  componentIndexUrl: string;
  knowledge: KnowledgeContext;
  hooks: AssistantHooks;
}

export interface AssistantHandle {
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  /** 模式 / 图层 / 画质变化后刷新快捷问题与模式标签 */
  refresh(): void;
  ask(text: string): Promise<string>;
}

type Mood = 'idle' | 'thinking' | 'happy' | 'sorry';

const ASSISTANT_ASSETS = withBase('/assets/assistant');

const MOODS: Record<Mood, { art: string; head: string; label: string }> = {
  idle: {
    art: `${ASSISTANT_ASSETS}/mascot-full-512.webp`,
    head: `${ASSISTANT_ASSETS}/head-idle.webp`,
    label: '在线',
  },
  thinking: {
    art: `${ASSISTANT_ASSETS}/mascot-state-thinking-512.webp`,
    head: `${ASSISTANT_ASSETS}/head-thinking.webp`,
    label: '思考中…',
  },
  happy: {
    art: `${ASSISTANT_ASSETS}/mascot-state-happy-512.webp`,
    head: `${ASSISTANT_ASSETS}/head-happy.webp`,
    label: '已找到答案',
  },
  sorry: {
    art: `${ASSISTANT_ASSETS}/mascot-state-sorry-512.webp`,
    head: `${ASSISTANT_ASSETS}/head-sorry.webp`,
    label: '未找到相关内容',
  },
};

const MARKUP = `
<div class="ai" id="aiRoot" data-mood="idle">
  <button class="ai-launcher" id="aiToggle" type="button" aria-expanded="false" aria-controls="aiPanel" aria-label="打开校园助手：轻孪" title="轻孪 · 校园助手">
    <span class="ai-launcher__ring" aria-hidden="true"></span>
    <img class="ai-launcher__avatar" src="${ASSISTANT_ASSETS}/avatar-128.png" srcset="${ASSISTANT_ASSETS}/avatar-128.png 1x, ${ASSISTANT_ASSETS}/avatar-256.png 2x" alt="" draggable="false" />
    <span class="ai-launcher__dot" aria-hidden="true"></span>
    <span class="ai-launcher__tip" aria-hidden="true">问问轻孪</span>
  </button>

  <section class="ai-panel" id="aiPanel" aria-label="校园智能助手" hidden>
    <aside class="ai-stage" aria-label="轻孪 AI 助手形象">
      <span class="ai-stage__aura" aria-hidden="true"></span>
      <span class="ai-stage__ring" aria-hidden="true"></span>
      <span class="ai-stage__platform" aria-hidden="true"></span>
      <div class="ai-stage__top">
        <span class="ai-stage__badge"><i aria-hidden="true"></i>LING · 轻孪</span>
        <span class="ai-stage__code">WSH-SEM-v1 · 已连接</span>
      </div>
      <div class="ai-stage__visual">
        <img class="ai-stage__art" id="aiMascot" src="${MOODS.idle.art}" alt="轻孪 AI 校园助手" loading="lazy" decoding="async" draggable="false" />
      </div>
      <div class="ai-stage__foot">
        <span class="ai-stage__mood"><i aria-hidden="true"></i><span id="aiMoodLabel">${MOODS.idle.label}</span></span>
        <span class="ai-stage__en" aria-hidden="true">CAMPUS TWIN COPILOT</span>
      </div>
    </aside>

    <div class="ai-main">
      <header class="ai-panel__hd">
        <span class="ai-panel__avatar-wrap" aria-hidden="true">
          <img class="ai-panel__avatar" id="aiHeaderAvatar" src="${MOODS.idle.head}" alt="" loading="lazy" decoding="async" draggable="false" />
          <i class="ai-panel__status"></i>
        </span>
        <div class="ai-panel__id">
          <h2>轻孪 <span>校园智能助手</span></h2>
        </div>
        <span class="ai-panel__mode" id="aiMode">本地</span>
        <button class="ai-panel__close" id="aiClose" type="button" aria-label="收起助手">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </header>

      <div class="ai-msgs" id="aiMsgs" role="log" aria-live="polite"></div>

      <div class="ai-chips" id="aiChips"></div>

      <form class="ai-input" id="aiForm">
        <input
          class="ai-input__field"
          id="aiText"
          type="text"
          autocomplete="off"
          placeholder="问构件、编码或校园导航"
          aria-label="输入问题或指令"
        />
        <button class="ai-input__send" type="submit" aria-label="发送">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M4 12h15M13 6l6 6-6 6" />
          </svg>
        </button>
      </form>
    </div>
  </section>
</div>`;

function must<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`AI 助手缺少元素 ${selector}`);
  return el as T;
}

export function initAssistant(options: AssistantOptions): AssistantHandle {
  const app = document.getElementById('app');
  if (!app) throw new Error('AI 助手需要 #app');
  app.insertAdjacentHTML('beforeend', MARKUP);

  const root = must<HTMLElement>(app, '#aiRoot');
  const toggle = must<HTMLButtonElement>(root, '#aiToggle');
  const panel = must<HTMLElement>(root, '#aiPanel');
  const panelHead = must<HTMLElement>(root, '.ai-panel__hd');
  const closeBtn = must<HTMLButtonElement>(root, '#aiClose');
  const msgs = must<HTMLElement>(root, '#aiMsgs');
  const chips = must<HTMLElement>(root, '#aiChips');
  const form = must<HTMLFormElement>(root, '#aiForm');
  const input = must<HTMLInputElement>(root, '#aiText');
  const modeEl = must<HTMLElement>(root, '#aiMode');
  const headerAvatar = must<HTMLImageElement>(root, '#aiHeaderAvatar');
  const moodLabel = must<HTMLElement>(root, '#aiMoodLabel');

  const baseModeLabel = llmReady() ? 'AI' : '本地';

  let open = false;
  let busy = false;
  let assetsWarmed = false;

  // ---------------- 悬浮位置与拖动 ----------------

  const POS_KEY = 'campus.ai.position.v1';
  const LAUNCHER_SIZE = 52;
  const EDGE = 8;

  const isMobileLayout = () => window.matchMedia('(max-width: 900px)').matches;

  const readCssPx = (name: string, fallback: number): number => {
    const value = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue(name)
    );
    return Number.isFinite(value) ? value : fallback;
  };

  /**
   * 未拖动过时的默认位置：贴左边缘、浮在底部导航之上。
   * 桌面左侧面板展开后让到面板右侧，保证入口始终可见且不压住面板内容。
   */
  const defaultPos = () => {
    const mobile = isMobileLayout();
    const dock = readCssPx('--dock-h', mobile ? 62 : 72);
    let x = EDGE + 4;
    if (!mobile && app.classList.contains('is-left-open')) {
      // 用布局尺寸而不是 getBoundingClientRect：侧栏滑出动画期间量到的还是起点
      const left = app.querySelector<HTMLElement>('.panel--left');
      const right = left ? left.offsetLeft + left.offsetWidth : 0;
      if (right > 0) x = Math.max(x, right + EDGE + 4);
    }
    return {
      x,
      // 桌面 / 平板底部左侧依次是版权水印与同步状态胶囊，入口再抬高一些避免叠压
      y: window.innerHeight - dock - LAUNCHER_SIZE - (mobile ? 62 : 34),
    };
  };

  const clampPos = (value: { x: number; y: number }) => {
    const header = readCssPx('--header-h', isMobileLayout() ? 54 : 70);
    return {
      x: Math.min(Math.max(value.x, EDGE - 2), window.innerWidth - LAUNCHER_SIZE - EDGE),
      y: Math.min(
        Math.max(value.y, header + EDGE),
        window.innerHeight - LAUNCHER_SIZE - EDGE
      ),
    };
  };

  let pos: { x: number; y: number } | null = null;
  let suppressClick = false;

  /** 桌面端让面板跟住入口：优先浮在入口上方，空间不足时放到下方 */
  const placePanel = () => {
    if (isMobileLayout()) return;
    const anchor = pos ?? defaultPos();
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    if (!width || !height) return;
    const gap = 12;
    const header = readCssPx('--header-h', 70);
    const dock = readCssPx('--dock-h', 72);
    const topLimit = header + EDGE;
    const bottomLimit = window.innerHeight - dock - EDGE;
    const x = Math.min(Math.max(anchor.x, EDGE), window.innerWidth - width - EDGE);
    let y = anchor.y - gap - height;
    if (y < topLimit) y = anchor.y + LAUNCHER_SIZE + gap;
    y = Math.min(Math.max(y, topLimit), Math.max(topLimit, bottomLimit - height));
    root.style.setProperty('--ai-px', `${Math.round(x)}px`);
    root.style.setProperty('--ai-py', `${Math.round(y)}px`);
  };

  const applyPos = () => {
    const value = clampPos(pos ?? defaultPos());
    root.style.setProperty('--ai-x', `${Math.round(value.x)}px`);
    root.style.setProperty('--ai-y', `${Math.round(value.y)}px`);
    if (open) placePanel();
  };

  const startDrag = (event: PointerEvent, handle: HTMLElement) => {
    // 手机端面板固定为底部浮层，不参与拖动
    if (isMobileLayout()) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const base = pos ?? defaultPos();
    const startX = event.clientX;
    const startY = event.clientY;
    let moved = false;
    root.classList.add('is-dragging');
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      moved = true;
      pos = clampPos({ x: base.x + dx, y: base.y + dy });
      root.classList.add('ai--custom');
      applyPos();
    };

    const finish = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      root.classList.remove('is-dragging');
      if (!moved) return;
      suppressClick = true;
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);
      try {
        localStorage.setItem(POS_KEY, JSON.stringify(pos));
      } catch {
        /* 隐私模式或存储不可用时忽略 */
      }
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  };

  try {
    const saved = localStorage.getItem(POS_KEY);
    if (saved) {
      const value = JSON.parse(saved) as { x?: number; y?: number };
      if (typeof value.x === 'number' && typeof value.y === 'number') {
        pos = clampPos({ x: value.x, y: value.y });
        root.classList.add('ai--custom');
      }
    }
  } catch {
    /* 位置记录损坏时回退到默认位置 */
  }
  applyPos();

  // 桌面侧栏展开/收起会改变默认让位点：未手动拖动过的入口跟随重新定位
  if (!isMobileLayout()) {
    const observer = new MutationObserver(() => {
      if (!pos) applyPos();
    });
    observer.observe(app, { attributes: true, attributeFilter: ['class'] });
  }

  const getIndex = () =>
    loadComponentIndex(options.componentIndexUrl, () => options.hooks.getComponentManifest?.());

  const registry = createAssistantRegistry();

  /** 每次处理前重新取 UI / 场景状态，避免能力拿到过期快照 */
  const snapshot = (): AssistantSnapshot => ({
    ui: options.hooks.getUiState?.() ?? null,
    scene: options.hooks.getSceneContext(),
  });

  const ctx: CapabilityContext = {
    hooks: options.hooks,
    knowledge: options.knowledge,
    getIndex,
    snapshot,
  };

  const refreshModeLabel = (state?: AssistantUiState | null) => {
    const mode = state?.mode === 'edit' ? '编辑' : '演示';
    modeEl.textContent = `${mode} · ${baseModeLabel}`;
    modeEl.title = '';
    toggle.title = '轻孪 · 校园助手';
  };

  /** 切换助手情绪：同步欢迎立绘、头部头像与状态文案（CSS 通过 data-mood 联动配色） */
  const setMood = (next: Mood) => {
    const info = MOODS[next];
    root.dataset.mood = next;
    const art = root.querySelector<HTMLImageElement>('#aiMascot');
    if (art && art.getAttribute('src') !== info.art) {
      art.src = info.art;
      art.alt = next === 'idle' ? '轻孪 AI 校园助手' : `轻孪 AI 校园助手（${info.label}）`;
    }
    if (headerAvatar.getAttribute('src') !== info.head) headerAvatar.src = info.head;
    moodLabel.textContent = info.label;
  };

  /** 首次打开面板后在空闲时预热三种状态素材，避免切换情绪时闪图 */
  const warmMoodAssets = () => {
    if (assetsWarmed) return;
    assetsWarmed = true;
    const run = () => {
      for (const key of ['thinking', 'happy', 'sorry'] as const) {
        const art = new Image();
        art.src = MOODS[key].art;
        const head = new Image();
        head.src = MOODS[key].head;
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1200 });
    else window.setTimeout(run, 300);
  };

  /** 判断回复是否属于“没找到 / 出错”一类，让立绘切到抱歉表情 */
  const isMissReply = (text: string) =>
    /没找到对应内容|没有找到对应内容|没有找到|没有查到|没有匹配|未找到|未匹配|查询失败|读取失败|暂时不可用|暂不可用|取数失败/.test(text);

  const runAsk = (text: string) => {
    if (busy) return;
    busy = true;
    void ask(text).finally(() => {
      busy = false;
      input.focus({ preventScroll: true });
    });
  };

  const renderChips = () => {
    const current = snapshot();
    refreshModeLabel(current.ui);
    chips.innerHTML = '';
    for (const question of registry.quickAsks(current, ctx)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ai-chip';
      chip.textContent = question;
      chip.addEventListener('click', () => runAsk(question));
      chips.appendChild(chip);
    }
  };

  const setOpen = (next: boolean) => {
    open = next;
    panel.hidden = !next;
    toggle.setAttribute('aria-expanded', String(next));
    root.classList.toggle('is-open', next);
    app.classList.toggle('is-ai-open', next);
    // 手机端助手入口在底栏，展开时同步高亮
    const dockBtn = document.getElementById('dockAssistant');
    dockBtn?.classList.toggle('is-on', next);
    dockBtn?.setAttribute('aria-expanded', String(next));
    if (next) {
      if (!busy) setMood('idle');
      // 手机上侧栏与助手都是底部抽屉，打开助手时先收起侧栏；桌面端保留侧栏
      if (window.matchMedia('(max-width: 900px)').matches) options.hooks.closePanels();
      renderChips();
      placePanel();
      warmMoodAssets();
      window.setTimeout(() => input.focus({ preventScroll: true }), 60);
    }
  };

  const scrollToEnd = () => {
    msgs.scrollTop = msgs.scrollHeight;
  };

  const pushMessage = (role: 'user' | 'bot', text: string, meta?: string, avatarMood: Mood = 'idle') => {
    const wrap = document.createElement('div');
    wrap.className = `ai-msg ai-msg--${role}`;
    if (role === 'bot') {
      wrap.dataset.mood = avatarMood;
      const avatar = document.createElement('img');
      avatar.className = 'ai-msg__avatar';
      avatar.alt = '';
      avatar.draggable = false;
      avatar.decoding = 'async';
      avatar.src = MOODS[avatarMood].head;
      wrap.appendChild(avatar);
    }
    const col = document.createElement('div');
    col.className = 'ai-msg__col';
    const body = document.createElement('p');
    body.className = 'ai-msg__body';
    body.textContent = text;
    col.appendChild(body);
    if (meta) {
      const note = document.createElement('span');
      note.className = 'ai-msg__meta';
      note.textContent = meta;
      col.appendChild(note);
    }
    wrap.appendChild(col);
    msgs.appendChild(wrap);
    scrollToEnd();
    return { wrap, body, note: wrap.querySelector<HTMLElement>('.ai-msg__meta') };
  };

  const setBotText = (wrap: HTMLElement, text: string, meta?: string) => {
    const body = wrap.querySelector<HTMLElement>('.ai-msg__body');
    if (body) body.textContent = text;
    let note = wrap.querySelector<HTMLElement>('.ai-msg__meta');
    const col = wrap.querySelector<HTMLElement>('.ai-msg__col');
    if (meta) {
      if (!note) {
        note = document.createElement('span');
        note.className = 'ai-msg__meta';
        (col ?? wrap).appendChild(note);
      }
      note.textContent = meta;
    } else if (note) {
      note.remove();
    }
    scrollToEnd();
  };

  const setMessageAvatar = (wrap: HTMLElement, next: Mood) => {
    const avatar = wrap.querySelector<HTMLImageElement>('.ai-msg__avatar');
    if (avatar) avatar.src = MOODS[next].head;
    wrap.dataset.mood = next;
  };

  // ---------------- 指令执行 ----------------

  /** 知识型回答带回的相机落点在这里统一处理 */
  const followFocus = (reply: CapabilityReply): CapabilityReply => {
    if (reply.focus) {
      options.hooks.flyTo(reply.focus.x, reply.focus.y, reply.focus.height);
    }
    return reply;
  };

  /** 兜底提示也由注册表能力清单生成，能力下线后不会残留旧口径 */
  const fallbackReply = (): CapabilityReply => ({
    text: ['没找到对应内容。可以试试：', ...registry.describe(snapshot(), ctx).map((line) => `· ${line}`)].join('\n'),
    polish: false,
  });

  const respond = async (text: string): Promise<CapabilityReply> => {
    const current = snapshot();

    // 先按能力顺序解析动作意图；异步能力（外部系统取数）同样走这里
    const resolved = registry.resolve(text, current, ctx);
    if (resolved) {
      const reply = await registry.execute(resolved, ctx);
      if (reply) return followFocus(reply);
    }

    // 动作未命中：交给知识与数据型能力依次回答
    const answer = await registry.answer(text, current, ctx);
    if (answer) return followFocus(answer);

    return fallbackReply();
  };

  const ask = async (raw: string): Promise<string> => {
    const text = raw.trim();
    if (!text) return '';
    if (!open) setOpen(true);
    setMood('thinking');
    pushMessage('user', text);
    input.value = '';

    const typing = pushMessage('bot', '正在检索语义底板', undefined, 'thinking');
    typing.wrap.classList.add('is-typing');

    let failed = false;
    let reply: CapabilityReply;
    try {
      reply = await respond(text);
    } catch (err) {
      console.warn('[AI] 本地处理失败', err);
      failed = true;
      reply = {
        text: '查询失败，请重试。',
        polish: false,
      };
    }

    const safeText = (value: string) => (isJudgeMode() ? redactOrgNames(value) : value);
    const withPlainLead = (plain: string | undefined, detail: string): string =>
      plain
        ? `通俗理解：${plain}\n\n—— 结构化查询明细 ——\n${detail}`
        : detail;
    const plain = reply.plain ? safeText(reply.plain) : undefined;
    const replyText = withPlainLead(plain, safeText(reply.text));
    const nextMood: Mood = failed || isMissReply(replyText) ? 'sorry' : 'happy';
    typing.wrap.classList.remove('is-typing');
    setMessageAvatar(typing.wrap, nextMood);
    setBotText(typing.wrap, replyText, reply.meta);
    setMood(nextMood);

    // 有代理时才尝试润色；await 不阻塞面板，失败就保留本地文案
    if (reply.polish && llmReady()) {
      const polished = await polishAnswer({ question: text, facts: safeText(reply.text) });
      if (polished) {
        setBotText(typing.wrap, withPlainLead(plain, safeText(polished)));
      }
    }

    return replyText;
  };

  // ---------------- 事件 ----------------

  toggle.addEventListener('pointerdown', (event) => startDrag(event, toggle));
  toggle.addEventListener('click', () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    setOpen(!open);
  });
  closeBtn.addEventListener('click', () => setOpen(false));
  panelHead.addEventListener('pointerdown', (event) => {
    // 关闭按钮等控件不参与拖动
    if ((event.target as HTMLElement | null)?.closest('button')) return;
    startDrag(event, panelHead);
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && open) setOpen(false);
  });

  window.addEventListener('resize', () => {
    if (pos) pos = clampPos(pos);
    applyPos();
  });

  // 消息或快捷问题撑高面板时，重新贴住入口，避免压到底部导航
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (open) placePanel();
    }).observe(panel);
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    void ask(input.value).finally(() => {
      busy = false;
      input.focus({ preventScroll: true });
    });
  });

  renderChips();

  // 首条欢迎语：人物立绘常驻面板侧边，欢迎消息只承载问候与能力清单（随对话滚动，不影响立绘）
  const pushIntro = () => {
    const lines = registry.describe(snapshot(), ctx);
    const { wrap, body } = pushMessage('bot', '');
    wrap.classList.add('ai-msg--intro');
    body.classList.add('ai-intro__welcome');
    body.textContent = '';
    const hi = document.createElement('span');
    hi.className = 'ai-intro__hi';
    hi.innerHTML = '你好，我是<strong>轻孪</strong><span>LIGHTWEIGHT COPILOT</span>';
    const lead = document.createElement('span');
    lead.className = 'ai-intro__lead';
    lead.textContent = '可查询构件、编码、设备与校园信息：';
    const skills = document.createElement('span');
    skills.className = 'ai-intro__skills';
    for (const line of lines) {
      const item = document.createElement('span');
      item.className = 'ai-skill';
      const cut = line.indexOf('：');
      if (cut > 0) {
        const head = document.createElement('b');
        head.textContent = line.slice(0, cut);
        item.append(head, document.createTextNode(line.slice(cut)));
      } else {
        item.textContent = line;
      }
      skills.appendChild(item);
    }
    body.append(hi, lead, skills);
    msgs.scrollTop = 0;
  };
  pushIntro();

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!open),
    isOpen: () => open,
    refresh: renderChips,
    ask,
  };
}
