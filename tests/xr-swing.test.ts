import { describe, expect, it } from 'vitest';
import {
  BLADE_CONTACT_MAX_AGE_SECONDS,
  BLADE_CONTACT_MAX_SAMPLES,
  BladeContactRecorder,
  SWING_MIN_TRAVEL,
  SWING_REARM_SPEED,
  SwingDetector,
  type SwingResult,
} from '../src/render/xrSwing';

const HZ = 90;

interface SweepEvent {
  t: number;
  result: SwingResult;
}

function sweep(
  det: SwingDetector,
  t0: number,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  durationSec: number,
): { events: SweepEvent[]; endTime: number } {
  const events: SweepEvent[] = [];
  const steps = Math.max(1, Math.round(durationSec * HZ));
  const startT = t0;
  const endT = t0 + durationSec;
  for (let i = 0; i <= steps; i++) {
    const f = i / steps;
    const t = startT + (endT - startT) * f;
    const res = det.push(t, from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f, from[2] + (to[2] - from[2]) * f);
    if (res.melee) events.push({ t, result: res });
  }
  return { events, endTime: endT };
}

function rest(det: SwingDetector, t0: number, at: readonly [number, number, number], durationSec: number): { events: SweepEvent[]; endTime: number } {
  return sweep(det, t0, at, at, durationSec);
}

describe('VR 挥舞识别 SwingDetector', () => {
  it('快速横向挥砍只触发一次普通攻击边沿', () => {
    const det = new SwingDetector();
    const r = sweep(det, 0, [-0.15, 1, 0.3], [0.25, 1, 0.3], 0.12);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]?.result.melee).toBe(true);
    expect(r.events[0]?.result.travel).toBeGreaterThanOrEqual(SWING_MIN_TRAVEL);
  });

  it('上挑、下劈和向前突刺（Y/Z 位移）同样能触发', () => {
    const up = new SwingDetector();
    expect(sweep(up, 0, [0.2, 0.9, 0.2], [0.2, 1.2, 0.2], 0.11).events).toHaveLength(1);
    const down = new SwingDetector();
    expect(sweep(down, 0, [0.2, 1.2, 0.2], [0.2, 0.9, 0.2], 0.11).events).toHaveLength(1);
    const thrust = new SwingDetector();
    expect(sweep(thrust, 0, [0.2, 1, 0], [0.2, 1, 0.3], 0.11).events).toHaveLength(1);
  });

  it('静止手抖（小幅正弦）不会误触发', () => {
    const det = new SwingDetector();
    let events = 0;
    for (let i = 0; i <= HZ; i++) {
      const t = i / HZ;
      const res = det.push(t, 0.02 * Math.sin(t * 20), 1 + 0.01 * Math.sin(t * 17), 0.3);
      if (res.melee) events++;
    }
    expect(events).toBe(0);
  });

  it('一次连续快速运动只触发一次；手停下并超过最短间隔后再次挥舞可再次触发', () => {
    const det = new SwingDetector();
    const first = sweep(det, 0, [0, 1, 0.3], [0.4, 1, 0.3], 0.12);
    expect(first.events).toHaveLength(1);
    const more = sweep(det, first.endTime, [0.4, 1, 0.3], [0.8, 1, 0.3], 0.3);
    let total = first.events.length + more.events.length;
    expect(total).toBe(1);
    const idle = rest(det, more.endTime, [0.8, 1, 0.3], 0.3);
    total += idle.events.length;
    const second = sweep(det, idle.endTime, [0.8, 1, 0.3], [0.4, 1, 0.3], 0.12);
    total += second.events.length;
    expect(second.events).toHaveLength(1);
    expect(total).toBe(2);
  });

  it('过慢、位移不足的调整动作不会触发', () => {
    const slow = new SwingDetector();
    expect(sweep(slow, 0, [0, 1, 0.3], [0.14, 1, 0.3], 0.3).events).toHaveLength(0);
    const short = new SwingDetector();
    expect(sweep(short, 0, [0, 1, 0.3], [0.1, 1, 0.3], 0.06).events).toHaveLength(0);
  });

  it('单帧跳变、非有限值、时间倒退或长间隔会清空历史，不误触发', () => {
    const jump = new SwingDetector();
    expect(jump.push(0, 0, 1, 0.3).melee).toBe(false);
    expect(jump.push(1 / HZ, 1.5, 1, 0.3).melee).toBe(false);

    const bad = new SwingDetector();
    sweep(bad, 0, [0, 1, 0.3], [0.1, 1, 0.3], 0.05);
    expect(bad.push(0.06, Number.NaN, 1, 0.3)).toEqual({ melee: false, speed: 0, travel: 0 });
    expect(bad.push(0.07, 0.1, 1, 0.3).melee).toBe(false);

    const gap = new SwingDetector();
    gap.push(0, 0, 1, 0.3);
    gap.push(0.5, 0.3, 1, 0.3);
    expect(gap.push(0.5 + 1 / HZ, 0.6, 1, 0.3).melee).toBe(false);

    const backwards = new SwingDetector();
    backwards.push(1, 0, 1, 0.3);
    expect(backwards.push(0.9, 0.3, 1, 0.3).melee).toBe(false);
  });

  it('reset 后旧挥动不会泄漏到新战斗中', () => {
    const det = new SwingDetector();
    sweep(det, 0, [0, 1, 0.3], [0.3, 1, 0.3], 0.12);
    det.reset();
    const r = sweep(det, 0.03, [0.3, 1, 0.3], [0.6, 1, 0.3], 0.12);
    expect(r.events.length).toBeLessThanOrEqual(1);
    expect(SWING_REARM_SPEED).toBeGreaterThan(0);
  });
});

describe('VR 剑刃接触记录 BladeContactRecorder', () => {
  const contact = (i: number) => ({ t: i * 0.01, baseX: i * 0.1, baseZ: 0, tipX: i * 0.1, tipZ: 1 });

  it('保留挥砍开始后的全部样本供连续扫掠判定，并按起始时间过滤', () => {
    const rec = new BladeContactRecorder();
    for (let i = 0; i < 40; i++) rec.push(contact(i).t, contact(i));
    expect(rec.since(0.15)).toHaveLength(25);
    expect(rec.since(0.15)[0]?.t).toBeCloseTo(0.15, 6);
  });

  it('丢弃过旧样本、忽略空样本与时间倒退，上限受控', () => {
    const rec = new BladeContactRecorder();
    rec.push(0, contact(0));
    rec.push(0.01, null);
    rec.push(0.01, { t: 0.01, baseX: Number.NaN, baseZ: 0, tipX: 0, tipZ: 1 });
    rec.push(0.01, contact(1));
    expect(rec.since(0)).toHaveLength(2);
    rec.push(0.01, contact(2)); // 时间不递增，忽略
    expect(rec.since(0)).toHaveLength(2);
    rec.push(BLADE_CONTACT_MAX_AGE_SECONDS + 1, contact(3));
    expect(rec.since(0)).toHaveLength(1);
    for (let i = 100; i < 100 + BLADE_CONTACT_MAX_SAMPLES + 20; i++) {
      rec.push(BLADE_CONTACT_MAX_AGE_SECONDS + 1 + i * 0.001, {
        t: BLADE_CONTACT_MAX_AGE_SECONDS + 1 + i * 0.001,
        baseX: 0,
        baseZ: 0,
        tipX: 0,
        tipZ: 1,
      });
    }
    expect(rec.since(0).length).toBeLessThanOrEqual(BLADE_CONTACT_MAX_SAMPLES);
    rec.reset();
    expect(rec.since(0)).toHaveLength(0);
  });
});
