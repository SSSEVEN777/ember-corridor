import { describe, expect, it } from 'vitest';
import {
  ENEMY_BAR_MAX_SCALE,
  ENEMY_BAR_MIN_SCALE,
  enemyBarScale,
  enemyBarY,
} from '../src/render/feedback';

describe('世界血条尺寸反馈', () => {
  it('贴身时显著缩小，但仍有可读尺寸', () => {
    expect(enemyBarScale(0)).toBe(ENEMY_BAR_MIN_SCALE);
    expect(enemyBarScale(1)).toBeCloseTo(0.57, 5);
    expect(enemyBarScale(1)).toBeLessThan(0.7);
  });

  it('随距离单调增大，约四米后封顶', () => {
    expect(enemyBarScale(2)).toBeGreaterThan(enemyBarScale(1));
    expect(enemyBarScale(3.5)).toBeGreaterThan(enemyBarScale(2));
    expect(enemyBarScale(4.2)).toBe(ENEMY_BAR_MAX_SCALE);
    expect(enemyBarScale(30)).toBe(ENEMY_BAR_MAX_SCALE);
  });

  it('异常距离输入不会产生 NaN 或越界值', () => {
    for (const d of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
      const s = enemyBarScale(d);
      expect(Number.isFinite(s)).toBe(true);
      expect(s).toBeGreaterThanOrEqual(ENEMY_BAR_MIN_SCALE);
      expect(s).toBeLessThanOrEqual(ENEMY_BAR_MAX_SCALE);
    }
  });

  it('近身时血条比远处更贴近模型顶部，减少遮挡', () => {
    const near = enemyBarY(2, enemyBarScale(1));
    const far = enemyBarY(2, enemyBarScale(5));
    expect(near).toBeLessThan(far);
    expect(near).toBeGreaterThan(2);
  });
});
