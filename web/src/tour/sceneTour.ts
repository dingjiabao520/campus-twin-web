/**
 * 场景漫游：按站点顺序平滑飞行、展示解说词与进度，支持暂停 / 上一站 / 下一站 / ESC 退出。
 * 相机动作由调用方在 stop.enter 中实现，本模块只负责播放状态与界面。
 */

export interface SceneTourStop {
  id: string;
  title: string;
  subtitle?: string;
  narration: string;
  /** 本站停留时长（毫秒） */
  duration: number;
  /** 进入本站时执行的相机 / 选中动作 */
  enter: () => void;
}

export interface SceneTourState {
  active: boolean;
  playing: boolean;
  index: number;
  stopId: string | null;
  total: number;
}

export interface SceneTourOptions {
  stops: SceneTourStop[];
  onStateChange?: (state: SceneTourState) => void;
  onExit?: (reason: 'user' | 'complete') => void;
}

export interface SceneTourHandle {
  start(index?: number): void;
  stop(): void;
  toggle(): void;
  next(): void;
  prev(): void;
  pause(): void;
  resume(): void;
  isActive(): boolean;
  isPlaying(): boolean;
  getState(): SceneTourState;
}

const MARKUP = `
<section class="tour" id="tourOverlay" aria-label="场景漫游控制" hidden>
  <header class="tour__hd">
    <span class="tour__badge"><i aria-hidden="true"></i>场景漫游</span>
    <span class="tour__step" id="tourStep">01 / 01</span>
    <button class="tour__close" id="tourClose" type="button" aria-label="退出漫游">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    </button>
  </header>
  <div class="tour__body">
    <h3 class="tour__title" id="tourTitle"></h3>
    <p class="tour__sub" id="tourSub"></p>
    <p class="tour__desc" id="tourDesc"></p>
  </div>
  <div class="tour__progress" aria-hidden="true"><span id="tourProgress"></span></div>
  <footer class="tour__controls">
    <button class="tour__btn" id="tourPrev" type="button">上一站</button>
    <button class="tour__btn tour__btn--main" id="tourPlay" type="button">暂停</button>
    <button class="tour__btn" id="tourNext" type="button">下一站</button>
  </footer>
</section>`;

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`场景漫游缺少元素 #${id}`);
  return el as T;
}

export function initSceneTour(options: SceneTourOptions): SceneTourHandle {
  const app = document.getElementById('app');
  if (!app) throw new Error('场景漫游需要 #app');
  if (!document.getElementById('tourOverlay')) app.insertAdjacentHTML('beforeend', MARKUP);

  const overlay = must<HTMLElement>('tourOverlay');
  const stepEl = must<HTMLElement>('tourStep');
  const titleEl = must<HTMLElement>('tourTitle');
  const subEl = must<HTMLElement>('tourSub');
  const descEl = must<HTMLElement>('tourDesc');
  const progressEl = must<HTMLElement>('tourProgress');
  const prevBtn = must<HTMLButtonElement>('tourPrev');
  const playBtn = must<HTMLButtonElement>('tourPlay');
  const nextBtn = must<HTMLButtonElement>('tourNext');
  const closeBtn = must<HTMLButtonElement>('tourClose');

  const stops = options.stops;
  let active = false;
  let playing = false;
  let index = -1;
  let elapsed = 0;
  let lastTick = 0;
  let ticker = 0;

  const state = (): SceneTourState => ({
    active,
    playing,
    index,
    stopId: active && index >= 0 ? stops[index]?.id ?? null : null,
    total: stops.length,
  });

  const emit = (): void => {
    options.onStateChange?.(state());
  };

  const stopTicker = (): void => {
    if (ticker) {
      window.clearInterval(ticker);
      ticker = 0;
    }
  };

  const startTicker = (): void => {
    stopTicker();
    lastTick = performance.now();
    ticker = window.setInterval(tick, 100);
  };

  const renderProgress = (): void => {
    const stop = stops[index];
    const ratio = stop ? Math.min(1, Math.max(0, elapsed / Math.max(1, stop.duration))) : 0;
    progressEl.style.width = `${(ratio * 100).toFixed(1)}%`;
  };

  const renderStop = (): void => {
    const stop = stops[index];
    if (!stop) return;
    stepEl.textContent = `${String(index + 1).padStart(2, '0')} / ${String(stops.length).padStart(2, '0')}`;
    titleEl.textContent = stop.title;
    subEl.textContent = stop.subtitle ?? '';
    subEl.hidden = !stop.subtitle;
    descEl.textContent = stop.narration;
    progressEl.style.width = '0%';
    prevBtn.disabled = index <= 0;
    nextBtn.textContent = index >= stops.length - 1 ? '结束漫游' : '下一站';
    playBtn.textContent = playing ? '暂停' : '继续';
    renderProgress();
  };

  const enterStop = (nextIndex: number): void => {
    if (!stops.length) return;
    index = Math.min(stops.length - 1, Math.max(0, nextIndex));
    elapsed = 0;
    renderStop();
    try {
      stops[index].enter();
    } catch (error) {
      console.warn('[漫游] 站点切换失败', error);
    }
    if (active && playing) startTicker();
    emit();
  };

  const tick = (): void => {
    if (!active || !playing || index < 0) return;
    const now = performance.now();
    const delta = Math.min(now - lastTick, 400);
    lastTick = now;
    elapsed += delta;
    const stop = stops[index];
    if (!stop) return;
    renderProgress();
    if (elapsed >= stop.duration) {
      if (index < stops.length - 1) next();
      else stopTour('complete');
    }
  };

  const bindKeys = (): void => {
    window.addEventListener('keydown', onKeyDown);
  };
  const unbindKeys = (): void => {
    window.removeEventListener('keydown', onKeyDown);
  };

  function onKeyDown(event: KeyboardEvent): void {
    if (!active) return;
    const target = event.target as HTMLElement | null;
    if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      stopTour('user');
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      next();
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      prev();
      return;
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
      event.preventDefault();
      if (playing) pause();
      else resume();
    }
  }

  const start = (startIndex = 0): void => {
    if (!stops.length) return;
    if (!active) {
      active = true;
      playing = true;
      overlay.hidden = false;
      bindKeys();
    }
    enterStop(startIndex);
  };

  const pause = (): void => {
    if (!active || !playing) return;
    playing = false;
    stopTicker();
    playBtn.textContent = '继续';
    emit();
  };

  const resume = (): void => {
    if (!active || playing) return;
    playing = true;
    playBtn.textContent = '暂停';
    startTicker();
    emit();
  };

  const next = (): void => {
    if (!active) return;
    if (index >= stops.length - 1) {
      stopTour('complete');
      return;
    }
    enterStop(index + 1);
  };

  const prev = (): void => {
    if (!active || index <= 0) return;
    enterStop(index - 1);
  };

  function stopTour(reason: 'user' | 'complete'): void {
    if (!active) return;
    active = false;
    playing = false;
    stopTicker();
    unbindKeys();
    overlay.hidden = true;
    index = -1;
    elapsed = 0;
    progressEl.style.width = '0%';
    emit();
    options.onExit?.(reason);
  }

  prevBtn.addEventListener('click', () => prev());
  nextBtn.addEventListener('click', () => next());
  playBtn.addEventListener('click', () => {
    if (playing) pause();
    else resume();
  });
  closeBtn.addEventListener('click', () => stopTour('user'));

  return {
    start,
    stop: () => stopTour('user'),
    toggle: () => {
      if (active) stopTour('user');
      else start(0);
    },
    next,
    prev,
    pause,
    resume,
    isActive: () => active,
    isPlaying: () => playing,
    getState: state,
  };
}
