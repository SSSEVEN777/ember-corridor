import type { Rarity } from '../core/types';

/** 按 data-testid 取 DOM 元素；缺失时直接抛错（属于打包期就能发现的骨架错误）。 */
export function q<T extends HTMLElement = HTMLElement>(testId: string): T {
  const el = document.querySelector<T>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`[ui] 缺少 DOM 契约元素: data-testid="${testId}"`);
  return el;
}

export function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/** 秒 → "mm:ss"（超过 99 分钟时分钟位自然变宽）。 */
export function formatTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const RARITY_LABELS: Record<Rarity, string> = {
  common: '普通',
  rare: '稀有',
  epic: '史诗',
};

export const RARITY_ORDER: Record<Rarity, number> = { common: 0, rare: 1, epic: 2 };

export function rarityLabel(rarity: Rarity): string {
  return RARITY_LABELS[rarity] ?? rarity;
}

/** 比例 0..1 → CSS 百分比字符串，保留 digits 位小数。 */
export function toPercent(ratio: number, digits = 1): string {
  return `${(clamp(ratio, 0, 1) * 100).toFixed(digits)}%`;
}

/** 表单控件（range / select / checkbox / 文本类）聚焦时不响应全局字母/数字/Enter 快捷键。 */
export function isFormControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return true;
  return target.isContentEditable;
}

/** 可被 Enter/Space 原生激活的元素：Enter 交给浏览器原生 click，避免重复触发。 */
export function isNativeActivatable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'BUTTON' || tag === 'A';
}

export function blurActiveElement(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
}

export function focusLater(el: HTMLElement | null, delayMs = 0): void {
  if (!el) return;
  const run = (): void => {
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* 某些环境不支持 preventScroll，退回普通 focus */
      el.focus();
    }
  };
  if (delayMs > 0) window.setTimeout(run, delayMs);
  else run();
}
