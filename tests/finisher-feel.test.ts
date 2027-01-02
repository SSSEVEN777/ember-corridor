/**
 * 手感升级三件套的玩法核心测试：
 * 1) VR 挥速加伤（1.0..1.8 线性封顶）与桌面端隔离；
 * 2) 终结技「烈焰回旋斩」充能、就绪、范围结算、耗槽与破盾；
 * 3) 灰烬盾卫弹刀（VR 正面只掉 25% 且不充能 / 不附魔，桌面与背面不受影响）。
 */
import { describe, expect, it } from 'vitest';
import { FINISHER, RunEngine, VR_SWING_SPEED } from '../src/core';
import type { BladeContact, EnemyState, GameEvent, InputState, RandomSource } from '../src/core';

const IDLE: InputState = { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false };

function inp(p: Partial<InputState> = {}): InputState {
  return { ...IDLE, ...p };
}

const NO_CRIT: RandomSource = { next: () => 0.99, chance: (p: number) => 0.99 < p };

function ofType<T extends GameEvent['type']>(events: readonly GameEvent[], type: T): Extract<GameEvent, { type: T }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: T }> => e.type === type);
}

/** 进入指定房间并让所有敌人不再出手（冷却 999s）。 */
function quietEngine(room = 0): RunEngine {
  const engine = new RunEngine('test-seed', { combatRng: NO_CRIT });
  if (room > 0) engine.debugSkipToRoom(room);
  for (const e of engine.state.enemies) {
    e.attackCooldownRemaining = 999;
    e.pendingAttack = null;
    e.windupRemaining = 0;
    e.state = 'chase';
    e.hp = 9999;
    e.x = -8;
    e.z = -8;
  }
  engine.setYaw(0);
  return engine;
}

function place(e: EnemyState, x: number, z: number): void {
  e.x = x;
  e.z = z;
  e.attackCooldownRemaining = 999;
  e.pendingAttack = null;
  e.windupRemaining = 0;
  e.staggerRemaining = 0;
  e.state = 'chase';
}

/** 玩家身后（-z）的竖直剑刃：从 z-0.25 扫到 z-1.45，覆盖位于 z-1.05 的敌人。 */
function bladeBehind(engine: RunEngine): BladeContact {
  const p = engine.state.player;
  return { baseX: p.x, baseZ: p.z - 0.25, tipX: p.x, tipZ: p.z - 1.45 };
}

function wardenOf(engine: RunEngine): EnemyState {
  const w = engine.state.enemies.find((e) => e.kind === 'warden');
  if (!w) throw new Error('warden not found');
  return w;
}

describe('VR 挥速加伤', () => {
  it('剑速 4.2 m/s → 倍率 1.56、伤害 21.84；attack 事件带 speedFactor', () => {
    const engine = quietEngine(0);
    const p = engine.state.player;
    const target = engine.state.enemies[0] as EnemyState;
    place(target, p.x, p.z - 1.05);

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: 4.2 }));

    const atk = ofType(engine.state.events, 'attack');
    expect(atk).toHaveLength(1);
    expect(atk[0]?.speedFactor).toBeCloseTo(1.56, 6);
    const hit = ofType(engine.state.events, 'hit');
    expect(hit).toHaveLength(1);
    expect(hit[0]?.damage).toBeCloseTo(21.84, 6);
    expect(target.hp).toBeCloseTo(9999 - 21.84, 6);
  });

  it('慢挥（≤2.2 m/s）不加伤：倍率恒为 1.0', () => {
    for (const speed of [0.2, 2.2]) {
      const engine = quietEngine(0);
      const p = engine.state.player;
      const target = engine.state.enemies[0] as EnemyState;
      place(target, p.x, p.z - 1.05);
      engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: speed }));
      expect(ofType(engine.state.events, 'attack')[0]?.speedFactor).toBe(1);
      expect(ofType(engine.state.events, 'hit')[0]?.damage).toBe(14);
    }
  });

  it('倍率封顶 1.8：极速挥砍伤害 14×1.8=25.2；缺失/非法剑速按基础速度（倍率 1）', () => {
    const fast = quietEngine(0);
    const fp = fast.state.player;
    const ft = fast.state.enemies[0] as EnemyState;
    place(ft, fp.x, fp.z - 1.05);
    fast.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(fast)], meleeSpeed: 20 }));
    expect(ofType(fast.state.events, 'attack')[0]?.speedFactor).toBe(VR_SWING_SPEED.maxMultiplier);
    expect(ofType(fast.state.events, 'hit')[0]?.damage).toBeCloseTo(25.2, 6);

    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const engine = quietEngine(0);
      const p = engine.state.player;
      const target = engine.state.enemies[0] as EnemyState;
      place(target, p.x, p.z - 1.05);
      engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: bad }));
      expect(ofType(engine.state.events, 'attack')[0]?.speedFactor).toBe(1);
      expect(ofType(engine.state.events, 'hit')[0]?.damage).toBe(14);
    }
  });

  it('桌面攻击忽略 meleeSpeed：伤害恒为 14，attack 事件不带 speedFactor', () => {
    const engine = quietEngine(0);
    const p = engine.state.player;
    p.attackCooldown = 0;
    const target = engine.state.enemies[0] as EnemyState;
    place(target, p.x, p.z + 1.0);
    engine.update(0.02, inp({ attack: true, meleeSpeed: 20 }));
    const atk = ofType(engine.state.events, 'attack');
    expect(atk).toHaveLength(1);
    expect(atk[0]?.speedFactor).toBeUndefined();
    expect(ofType(engine.state.events, 'hit')[0]?.damage).toBe(14);
  });
});

describe('终结技「烈焰回旋斩」', () => {
  it('每次普通命中 +1 格；第 12 次充能发出一次 finisherReady；就绪前不会提前触发', () => {
    const engine = quietEngine(0);
    const p = engine.state.player;
    const target = engine.state.enemies[0] as EnemyState;
    place(target, p.x, p.z - 1.05);

    for (let i = 1; i <= FINISHER.maxCharge; i++) {
      engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)] }));
      expect(p.finisherCharge).toBe(i);
      const readyEvents = ofType(engine.state.events, 'finisherReady');
      if (i < FINISHER.maxCharge) {
        expect(p.finisherReady).toBe(false);
        expect(readyEvents).toHaveLength(0);
        expect(ofType(engine.state.events, 'finisher')).toHaveLength(0);
      } else {
        expect(p.finisherReady).toBe(true);
        expect(readyEvents).toHaveLength(1);
        expect(readyEvents[0]?.charge).toBe(FINISHER.maxCharge);
        expect(ofType(engine.state.events, 'finisher')).toHaveLength(0);
      }
    }
  });

  it('就绪后下一次挥砍替换为回旋斩：范围 3.2m 内全部命中（每只 35），范围外无伤；耗槽且不回充', () => {
    const engine = quietEngine(1);
    const p = engine.state.player;
    const [a, b, c] = engine.state.enemies as [EnemyState, EnemyState, EnemyState];
    place(a, p.x, p.z - 1.05); // 剑刃扫到的目标
    place(b, p.x + 2.0, p.z + 1.6); // 距玩家 2.56m，在回旋斩范围内、不在剑刃轨迹上
    place(c, -8, -8); // 远在范围外
    expect(Math.hypot(b.x - p.x, b.z - p.z)).toBeGreaterThan(2.5);
    expect(Math.hypot(b.x - p.x, b.z - p.z)).toBeLessThan(FINISHER.radius);
    p.finisherCharge = FINISHER.maxCharge;
    p.finisherReady = true;
    const hpA = a.hp;
    const hpB = b.hp;
    const hpC = c.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: 6 }));

    const events = engine.state.events;
    expect(ofType(events, 'attack')).toHaveLength(0);
    const fin = ofType(events, 'finisher');
    expect(fin).toHaveLength(1);
    expect(fin[0]).toMatchObject({ x: p.x, z: p.z, radius: FINISHER.radius, damage: 35, hits: 2 });
    expect(p.finisherReady).toBe(false);
    expect(p.finisherCharge).toBe(0);
    expect(hpA - a.hp).toBeCloseTo(35, 6);
    expect(hpB - b.hp).toBeCloseTo(35, 6);
    expect(c.hp).toBe(hpC);
    const hits = ofType(events, 'hit');
    expect(hits.map((h) => h.targetId).sort((x, y) => x - y)).toEqual([a.id, b.id].sort((x, y) => x - y));
    expect(hits.every((h) => h.damage === 35 && h.source === 'attack')).toBe(true);
    // 终结技命中不为终结槽充能
    expect(p.finisherCharge).toBe(0);
    // 视觉特效事件
    const effects = engine.state.effects.filter((e) => e.kind === 'finisher');
    expect(effects.length).toBeGreaterThanOrEqual(1);
    expect(effects[effects.length - 1]?.radius).toBeCloseTo(FINISHER.radius, 6);
  });

  it('就绪后即使挥空也会释放（命中 0）并清空充能', () => {
    const engine = quietEngine(0);
    const p = engine.state.player;
    p.finisherCharge = FINISHER.maxCharge;
    p.finisherReady = true;
    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)] }));
    const fin = ofType(engine.state.events, 'finisher');
    expect(fin).toHaveLength(1);
    expect(fin[0]?.hits).toBe(0);
    expect(p.finisherCharge).toBe(0);
    expect(p.finisherReady).toBe(false);
    expect(ofType(engine.state.events, 'hit')).toHaveLength(0);
  });

  it('桌面端：充能满后按攻击键同样释放回旋斩（35 伤害），冷却照常进入', () => {
    const engine = quietEngine(0);
    const p = engine.state.player;
    p.attackCooldown = 0;
    p.finisherCharge = FINISHER.maxCharge;
    p.finisherReady = true;
    const target = engine.state.enemies[0] as EnemyState;
    place(target, p.x, p.z + 1.0);
    const hp = target.hp;
    engine.update(0.02, inp({ attack: true }));
    expect(ofType(engine.state.events, 'finisher')).toHaveLength(1);
    expect(hp - target.hp).toBeCloseTo(35, 6);
    expect(p.finisherReady).toBe(false);
    expect(p.attackCooldown).toBeGreaterThan(0);
  });

  it('对盾卫：无视正面减伤全额 35 并破盾硬直；持有烬刃时附加 3 秒灼烧；不产生弹刀', () => {
    const engine = quietEngine(2);
    const p = engine.state.player;
    engine.state.upgrades.ember_edge = 1;
    const w = wardenOf(engine);
    place(w, p.x, p.z - 1.05);
    w.yaw = 0; // 正对玩家
    p.finisherCharge = FINISHER.maxCharge;
    p.finisherReady = true;
    const hp = w.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)] }));

    expect(ofType(engine.state.events, 'deflect')).toHaveLength(0);
    expect(ofType(engine.state.events, 'finisher')).toHaveLength(1);
    expect(hp - w.hp).toBeCloseTo(35, 6);
    expect(w.staggerRemaining).toBeGreaterThan(FINISHER.wardenStagger * 0.5);
    expect(w.burnStacks).toBe(1);
    // 同一帧内灼烧计时已随 dt=0.02 递减一次
    expect(w.burnRemaining).toBeGreaterThan(FINISHER.burnDuration - 0.05);
    expect(w.burnRemaining).toBeLessThanOrEqual(FINISHER.burnDuration);
  });
});

describe('灰烬盾卫弹刀', () => {
  it('VR 正面轨迹挥砍：伤害 ×0.25×挥速倍率（5.46），发出 deflect 事件与特效；不充能、不灼烧', () => {
    const engine = quietEngine(2);
    const p = engine.state.player;
    engine.state.upgrades.ember_edge = 1;
    const w = wardenOf(engine);
    place(w, p.x, p.z - 1.05);
    w.yaw = 0; // 正对玩家（玩家在 +z 方向）
    const hp = w.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: 4.2 }));

    const events = engine.state.events;
    const def = ofType(events, 'deflect');
    expect(def).toHaveLength(1);
    expect(def[0]).toMatchObject({ targetId: w.id, damage: 5.46 });
    expect(def[0]?.nx).toBeCloseTo(0, 6);
    expect(def[0]?.nz).toBeCloseTo(1, 6);
    expect(hp - w.hp).toBeCloseTo(5.46, 6);
    expect(ofType(events, 'hit')[0]?.damage).toBeCloseTo(5.46, 6);
    expect(p.finisherCharge).toBe(0);
    expect(p.finisherReady).toBe(false);
    expect(w.burnStacks).toBe(0);
    expect(w.burnRemaining).toBe(0);
    expect(engine.state.effects.some((e) => e.kind === 'deflect')).toBe(true);
    expect(ofType(events, 'finisherReady')).toHaveLength(0);
  });

  it('VR 从背后轨迹挥砍：无弹刀，全额伤害并正常充能、附灼烧', () => {
    const engine = quietEngine(2);
    const p = engine.state.player;
    engine.state.upgrades.ember_edge = 1;
    const w = wardenOf(engine);
    place(w, p.x, p.z - 1.05);
    w.yaw = Math.PI; // 背对玩家
    const hp = w.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: 2.2 }));

    const events = engine.state.events;
    expect(ofType(events, 'deflect')).toHaveLength(0);
    expect(hp - w.hp).toBeCloseTo(14, 6);
    expect(p.finisherCharge).toBe(1);
    expect(w.burnStacks).toBe(1);
    expect(w.burnRemaining).toBeGreaterThan(2.9);
    expect(w.burnRemaining).toBeLessThanOrEqual(3);
  });

  it('桌面攻击正面盾卫：照旧 25% 伤害（3.5），不弹刀，仍充能并附灼烧', () => {
    const engine = quietEngine(2);
    const p = engine.state.player;
    p.attackCooldown = 0;
    engine.state.upgrades.ember_edge = 1;
    const w = wardenOf(engine);
    place(w, p.x, p.z + 1.05);
    w.yaw = Math.PI; // 面向玩家
    const hp = w.hp;

    engine.update(0.02, inp({ attack: true, meleeSpeed: 20 }));

    const events = engine.state.events;
    expect(ofType(events, 'deflect')).toHaveLength(0);
    expect(hp - w.hp).toBeCloseTo(3.5, 6);
    expect(p.finisherCharge).toBe(1);
    expect(w.burnStacks).toBe(1);
  });

  it('弹刀不计入终结充能：正面连砍 12 刀也不会就绪', () => {
    const engine = quietEngine(2);
    const p = engine.state.player;
    const w = wardenOf(engine);
    place(w, p.x, p.z - 1.05);
    w.yaw = 0;
    for (let i = 0; i < 12; i++) {
      place(w, p.x, p.z - 1.05);
      w.yaw = 0;
      engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehind(engine)], meleeSpeed: 2.2 }));
      expect(ofType(engine.state.events, 'deflect').length).toBeGreaterThanOrEqual(1);
    }
    expect(p.finisherCharge).toBe(0);
    expect(p.finisherReady).toBe(false);
  });
});
