/**
 * 确定性随机数：字符串种子哈希 + mulberry32。
 * 本文件不依赖 DOM / Node / Babylon。
 */

export const DEFAULT_SEED = 'ember-corridor';
export const MAX_SEED_LENGTH = 128;

/** 最小随机源接口；测试可注入自定义实现控制暴击 / 回响结果。 */
export interface RandomSource {
  /** 返回 [0, 1) 浮点数。 */
  next(): number;
  /** 以给定概率返回 true；probability <= 0 必为 false，>= 1 必为 true。 */
  chance(probability: number): boolean;
}

/**
 * 规范化种子：非字符串 / 空串 / 纯空白 → DEFAULT_SEED；去掉首尾空白；截断到 128 字符。
 * RunEngine.state.seed 始终保存规范化后的值。
 */
export function normalizeSeed(seed: unknown): string {
  if (typeof seed !== 'string') return DEFAULT_SEED;
  const trimmed = seed.trim();
  if (trimmed.length === 0) return DEFAULT_SEED;
  return trimmed.length > MAX_SEED_LENGTH ? trimmed.slice(0, MAX_SEED_LENGTH) : trimmed;
}

/** FNV-1a + 32 位雪崩混合，输出无符号 32 位整数。相同（规范化后的）种子恒得相同结果。 */
export function hashSeed(seed: string): number {
  const s = normalizeSeed(seed);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** mulberry32 确定性伪随机数生成器。 */
export class Rng implements RandomSource {
  private state: number;

  constructor(seed: number | string = DEFAULT_SEED) {
    const s =
      typeof seed === 'number'
        ? Number.isFinite(seed)
          ? seed >>> 0
          : hashSeed(DEFAULT_SEED)
        : hashSeed(seed);
    this.state = s >>> 0;
  }

  /** 返回 [0, 1) 浮点数。 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** 返回 [min, max) 浮点数；min > max 时自动交换。 */
  range(min: number, max: number): number {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return lo + (hi - lo) * this.next();
  }

  /** 返回 [minInclusive, maxInclusive] 整数；min > max 时自动交换。 */
  int(minInclusive: number, maxInclusive: number): number {
    const lo = Math.ceil(Math.min(minInclusive, maxInclusive));
    const hi = Math.floor(Math.max(minInclusive, maxInclusive));
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  chance(probability: number): boolean {
    if (!(probability > 0)) return false;
    if (probability >= 1) return true;
    return this.next() < probability;
  }

  /** 从非空数组中等概率取一个元素；空数组抛错。 */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('Rng.pick: cannot pick from an empty array');
    return items[this.int(0, items.length - 1)] as T;
  }

  /** Fisher–Yates 洗牌，返回新数组，不修改入参。 */
  shuffle<T>(items: readonly T[]): T[] {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = out[i] as T;
      out[i] = out[j] as T;
      out[j] = tmp;
    }
    return out;
  }
}
