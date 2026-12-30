/**
 * 展示脱敏：始终隐藏学院名称与团队名称（含标识），仅保留项目名、构件与功能内容。
 * 不提供界面开关，初始化时统一替换页面文本与属性中的机构名称。
 */
const ORG_RE = /郑州科技学院|土木建筑工程学院|营建协会/;
const SCRUB_ATTRS = ['title', 'aria-label', 'data-note', 'placeholder', 'alt'];

/** 把当前页面文本 / 属性里的学院与团队名称统一替换（脱敏后不再恢复） */
function scrubDocument(): void {
  if (typeof document === 'undefined' || !document.body) return;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let current: Node | null = walker.nextNode();
  while (current) {
    const value = current.nodeValue ?? '';
    if (ORG_RE.test(value)) current.nodeValue = redactOrgNames(value);
    current = walker.nextNode();
  }
  document.body.querySelectorAll('*').forEach((el) => {
    for (const attr of SCRUB_ATTRS) {
      const value = el.getAttribute(attr);
      if (value && ORG_RE.test(value)) el.setAttribute(attr, redactOrgNames(value));
    }
  });
}

export interface JudgeModeHandle {
  isOn(): boolean;
}

/** 展示脱敏始终开启（供知识库 / 助手输出做脱敏） */
export function isJudgeMode(): boolean {
  return true;
}

/**
 * 从任意展示文本中隐去学院 / 团队名称及其标识。
 * 仅替换机构与团队名称，不改动项目名称、楼栋、构件与功能说明。
 */
export function redactOrgNames(text: string): string {
  if (!text) return text;
  return text
    .replace(/郑州科技学院（马寨校区）/g, '马寨校区')
    .replace(/郑州科技学院\(马寨校区\)/g, '马寨校区')
    .replace(/郑州科技学院（马寨）/g, '马寨')
    .replace(/郑州科技学院\(马寨\)/g, '马寨')
    .replace(/郑州科技学院万山湖校区/g, '万山湖校区')
    .replace(/郑州科技学院\s*土木建筑工程学院/g, '本校')
    .replace(/郑州科技学院/g, '本校')
    .replace(/土木建筑工程学院/g, '')
    .replace(/BIM\s*营建协会/g, '项目团队')
    .replace(/营建协会/g, '项目团队');
}

/** 初始化展示脱敏：始终隐藏学院与团队名称，不再提供评委模式按钮 */
export function initJudgeMode(): JudgeModeHandle {
  scrubDocument();
  return { isOn: () => true };
}
