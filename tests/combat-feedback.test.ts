import { describe, expect, it } from 'vitest';
import {
  COMBO_WINDOW,
  HITSTOP_CAP_MS,
  HITSTOP_SCALE,
  MULTIKILL_WINDOW,
  CombatFeedbackTracker,
  comboTier,
  damageDirectionAngle,
  multiKillLabel,
} from '../src/core/combatFeedback';

describe('连击档位与多杀文案', () => {
  it('按命中数逐级升档', () => {
    expect(comboTier(0)).toEqual({ tier: 0, label: '' });
    expect(comboTier(2)).toEqual({ tier: 0, label: '' });
    expect(comboTier(3)).toEqual({ tier: 1, label: '连击' });
    expect(comboTier(5)).toEqual({ tier: 2, label: '炽烈' });
    expect(comboTier(8)).toEqual({ tier: 3, label: '熔锋' });
    expect(comboTier(12)).toEqual({ tier: 4, label: '无双' });
    expect(comboTier(99)).toEqual({ tier: 4, label: '无双' });
  });

  it('不足两杀不播报，多杀按上限收敛到席卷', () => {
    expect(multiKillLabel(0)).toBe('');
    expect(multiKillLabel(1)).toBe('');
    expect(multiKillLabel(2)).toBe('双杀');
    expect(multiKillLabel(3)).toBe('三杀');
    expect(multiKillLabel(4)).toBe('四杀');
    expect(multiKillLabel(5)).toBe('席卷');
    expect(multiKillLabel(20)).toBe('席卷');
    expect(multiKillLabel(Number.NaN)).toBe('');
  });
});

describe('CombatFeedbackTracker', () => {
  it('累计连击并在升档时标记 tierUp，窗口超时后归零', () => {
    const t = new CombatFeedbackTracker();
    expect(t.onHit(1).tierUp).toBe(false);
    expect(t.onHit(1.2).tierUp).toBe(false);
    const third = t.onHit(1.4);
    expect(third.count).toBe(3);
    expect(third.tier).toBe(1);
    expect(third.label).toBe('连击');
    expect(third.tierUp).toBe(true);
    expect(t.onHit(1.5).tierUp).toBe(false);
    expect(t.snapshot(1.5).maxCombo).toBe(4);
    expect(t.snapshot(1.5).remaining).toBeGreaterThan(0.9);

    t.tick(1.5 + COMBO_WINDOW + 0.1, 0.1);
    expect(t.snapshot(1.5 + COMBO_WINDOW + 0.1).count).toBe(0);
    expect(t.snapshot(1.5 + COMBO_WINDOW + 0.1).maxCombo).toBe(4);
    expect(t.onHit(10).count).toBe(1);
  });

  it('受击立即中断连击，reset 清空本局记录', () => {
    const t = new CombatFeedbackTracker();
    t.onHit(1);
    t.onHit(1.1);
    expect(t.snapshot(1.1).count).toBe(2);
    t.onPlayerHurt();
    expect(t.snapshot(1.1).count).toBe(0);
    expect(t.onHit(1.2).count).toBe(1);
    t.reset();
    expect(t.snapshot(1.2)).toEqual({ count: 0, tier: 0, label: '', remaining: 0, maxCombo: 0 });
  });

  it('窗口内连续击杀升级为多杀，窗口外重新计数', () => {
    const t = new CombatFeedbackTracker();
    expect(t.onKill(10)).toBe('');
    expect(t.onKill(10.2)).toBe('双杀');
    expect(t.onKill(10.5)).toBe('三杀');
    t.tick(10.5 + MULTIKILL_WINDOW + 0.05, 0.05);
    expect(t.onKill(12)).toBe('');
  });

  it('顿帧封顶、按真实 dt 衰减并只在生效时缩放核心 dt', () => {
    const t = new CombatFeedbackTracker();
    expect(t.timeScale()).toBe(1);
    t.triggerHitstop(40);
    t.triggerHitstop(100);
    expect(t.snapshot(0).count).toBe(0);
    expect(t.timeScale()).toBe(HITSTOP_SCALE);
    // 超过上限的顿帧应在 90ms 内结束，而不是按请求的 590ms 持续
    t.reset();
    t.triggerHitstop(HITSTOP_CAP_MS + 500);
    t.tick(0, 0.05);
    expect(t.timeScale()).toBe(HITSTOP_SCALE);
    t.tick(0, 0.05);
    expect(t.timeScale()).toBe(1);
    t.triggerHitstop(Number.NaN);
    expect(t.timeScale()).toBe(1);
  });
});

describe('受击方位角', () => {
  const HALF_PI = Math.PI / 2;
  it('按玩家朝向返回前/右/后/左方位', () => {
    // yaw=0 面朝 +Z
    expect(damageDirectionAngle(0, 0, 0, 0, 5)).toBeCloseTo(0, 6);
    expect(damageDirectionAngle(0, 0, 0, 5, 0)).toBeCloseTo(HALF_PI, 6);
    expect(damageDirectionAngle(0, 0, 0, 0, -5)).toBeCloseTo(Math.PI, 6);
    expect(damageDirectionAngle(0, 0, 0, -5, 0)).toBeCloseTo(-HALF_PI, 6);
    // 旋转 90° 后，+X 变成正前方
    expect(damageDirectionAngle(0, 0, HALF_PI, 5, 0)).toBeCloseTo(0, 6);
    expect(damageDirectionAngle(0, 0, HALF_PI, 0, -5)).toBeCloseTo(HALF_PI, 6);
  });

  it('非法坐标或同源点返回 null', () => {
    expect(damageDirectionAngle(0, 0, 0, 0, 0)).toBeNull();
    expect(damageDirectionAngle(Number.NaN, 0, 0, 1, 1)).toBeNull();
    expect(damageDirectionAngle(0, 0, 0, Infinity, 1)).toBeNull();
  });
});
