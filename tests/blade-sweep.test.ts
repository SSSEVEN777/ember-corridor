import { describe, expect, it } from 'vitest';
import { PLAYER_BASE, RunEngine, bladeSweepHitsCircle } from '../src/core';
import type { BladeContact, EnemyState, GameEvent, InputState, RandomSource } from '../src/core';

const IDLE: InputState = { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false };

function inp(p: Partial<InputState> = {}): InputState {
  return { ...IDLE, ...p };
}

const NO_CRIT: RandomSource = { next: () => 0.99, chance: (p: number) => 0.99 < p };

function hits(events: readonly GameEvent[]): Extract<GameEvent, { type: 'hit' }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: 'hit' }> => e.type === 'hit');
}

function attacks(events: readonly GameEvent[]): Extract<GameEvent, { type: 'attack' }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: 'attack' }> => e.type === 'attack');
}

/** 一间至少有三个活敌人的房间；停掉敌人攻击，测试只观察一次玩家普攻。 */
function quietEngine(): RunEngine {
  const engine = new RunEngine('test-seed', { combatRng: NO_CRIT });
  if (engine.state.enemies.length < 3) {
    for (let room = 1; room <= 5; room++) {
      engine.debugSkipToRoom(room);
      if (engine.state.enemies.length >= 3) break;
    }
  }
  expect(engine.state.enemies.length).toBeGreaterThanOrEqual(3);
  for (const e of engine.state.enemies) {
    e.attackCooldownRemaining = 999;
    e.state = 'chase';
    e.pendingAttack = null;
    e.windupRemaining = 0;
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
}

/** 把多余敌人放远，不参与本帧轨迹也不挡路。 */
function parkRest(engine: RunEngine, used: EnemyState[]): void {
  for (const e of engine.state.enemies) {
    if (!used.includes(e)) place(e, -8, -8);
  }
}

function bladeBehindPlayer(engine: RunEngine, xOffset = 0): BladeContact {
  const p = engine.state.player;
  return { baseX: p.x + xOffset, baseZ: p.z - 0.25, tipX: p.x + xOffset, tipZ: p.z - 1.45 };
}

describe('bladeSweepHitsCircle 连续扫掠几何', () => {
  it('静止剑身按“剑根—剑尖线段到圆心距离 ≤ 半径”判定', () => {
    const blade: BladeContact[] = [{ baseX: 0, baseZ: 0, tipX: 0, tipZ: 2 }];
    expect(bladeSweepHitsCircle(blade, 0.29, 1, 0.3)).toBe(true);
    expect(bladeSweepHitsCircle(blade, 0.31, 1, 0.3)).toBe(false);
    expect(bladeSweepHitsCircle(blade, 0, 2.29, 0.3)).toBe(true);
    expect(bladeSweepHitsCircle(blade, 0, 2.31, 0.3)).toBe(false);
    expect(bladeSweepHitsCircle(blade, 0, -0.29, 0.3)).toBe(true);
  });

  it('空轨迹、圆心非有限、半径为负/非有限时不会命中', () => {
    const blade: BladeContact[] = [{ baseX: 0, baseZ: 0, tipX: 0, tipZ: 2 }];
    expect(bladeSweepHitsCircle([], 0, 1, 1)).toBe(false);
    expect(bladeSweepHitsCircle(blade, Number.NaN, 1, 1)).toBe(false);
    expect(bladeSweepHitsCircle(blade, 0, 1, Number.POSITIVE_INFINITY)).toBe(false);
    // 负半径按 0 处理（只命中剑身正中心线）。
    expect(bladeSweepHitsCircle(blade, 0, 1, -1)).toBe(true);
    expect(bladeSweepHitsCircle(blade, 0.01, 1, -1)).toBe(false);
  });

  it('两个样本都不在敌人处，但相邻样本间的扫掠四边形覆盖敌人 → 命中', () => {
    const left: BladeContact = { baseX: -1, baseZ: -0.5, tipX: -1, tipZ: 0.5 };
    const right: BladeContact = { baseX: 1, baseZ: -0.5, tipX: 1, tipZ: 0.5 };
    // 两个静止位置距圆心 1.0m，半径只有 0.05m；不靠连续扫掠必然漏判。
    expect(bladeSweepHitsCircle([left], 0, 0, 0.05)).toBe(false);
    expect(bladeSweepHitsCircle([right], 0, 0, 0.05)).toBe(false);
    expect(bladeSweepHitsCircle([left, right], 0, 0, 0.05)).toBe(true);
  });

  it('非有限样本被跳过，且不会被当成前后样本之间的连续运动', () => {
    const bad: BladeContact = { baseX: Number.NaN, baseZ: 0, tipX: 0, tipZ: 1 };
    const left: BladeContact = { baseX: -1, baseZ: -0.5, tipX: -1, tipZ: 0.5 };
    const right: BladeContact = { baseX: 1, baseZ: -0.5, tipX: 1, tipZ: 0.5 };
    expect(bladeSweepHitsCircle([left, bad, right], 0, 0, 0.05)).toBe(false);
    // 坏样本之后重新建立相邻关系：右侧之后真正扫过仍能命中。
    const hit: BladeContact = { baseX: 0.5, baseZ: -0.5, tipX: 0.5, tipZ: 0.5 };
    expect(bladeSweepHitsCircle([right, bad, left, hit], 0, 0, 0.05)).toBe(true);
  });
});

describe('VR 真实剑刃轨迹命中', () => {
  it('只命中剑刃经过的敌人；背后命中且正面未被扫到的敌人不受伤', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [back, front, ...rest] = engine.state.enemies as [EnemyState, EnemyState, ...EnemyState[]];
    place(back, p.x, p.z - 1.05);
    place(front, p.x, p.z + 1.0);
    parkRest(engine, [back, front]);
    for (const e of rest) e.hp = 9999;
    const hpFront = front.hp;
    const hpBack = back.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehindPlayer(engine)] }));

    const ev = attacks(engine.state.events);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.targetId).toBe(back.id);
    const hitEvents = hits(engine.state.events);
    expect(hitEvents.map((h) => h.targetId)).toEqual([back.id]);
    expect(front.hp).toBe(hpFront);
    expect(back.hp).toBe(hpBack - (hitEvents[0]?.damage ?? 0));
    // VR 轨迹挥砍已取消固定攻击冷却，不写入 attackCooldown
    expect(engine.state.player.attackCooldown).toBe(0);
  });

  it('一次挥砍可同时命中多个敌人，每个敌人只结算一次', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [a, b, c, ...rest] = engine.state.enemies as [EnemyState, EnemyState, EnemyState, ...EnemyState[]];
    place(a, p.x, p.z - 1.05);
    place(b, p.x + 0.3, p.z - 1.15);
    parkRest(engine, [a, b]);
    c.hp = 9999;
    for (const e of rest) e.hp = 9999;
    const hpA = a.hp;
    const hpB = b.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehindPlayer(engine)] }));

    const hitEvents = hits(engine.state.events);
    expect(hitEvents).toHaveLength(2);
    expect(hitEvents.map((h) => h.targetId).sort((x, y) => x - y)).toEqual([a.id, b.id].sort((x, y) => x - y));
    expect(hitEvents.every((h) => h.crit === false)).toBe(true);
    expect(a.hp).toBe(hpA - (hitEvents.find((h) => h.targetId === a.id)?.damage ?? 0));
    expect(b.hp).toBe(hpB - (hitEvents.find((h) => h.targetId === b.id)?.damage ?? 0));
    // 主目标取离玩家最近的那个。
    expect(attacks(engine.state.events)[0]?.targetId).toBe(a.id);
  });

  it('提供空轨迹时挥空不自动索敌且不进冷却；紧接着的命中轨迹立即结算', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [front, ...rest] = engine.state.enemies as [EnemyState, ...EnemyState[]];
    place(front, p.x, p.z - 1.05);
    parkRest(engine, [front]);
    for (const e of rest) e.hp = 9999;
    const hpFront = front.hp;

    engine.update(0.02, inp({ attack: true, meleeSweep: [] }));
    expect(hits(engine.state.events)).toHaveLength(0);
    expect(attacks(engine.state.events)[0]?.targetId).toBeNull();
    expect(front.hp).toBe(hpFront);
    expect(engine.state.player.attackCooldown).toBe(0);

    // 无冷却：紧接着递上会命中的轨迹立即出刀命中。
    place(front, p.x, p.z - 1.05);
    engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehindPlayer(engine)] }));
    expect(attacks(engine.state.events)).toHaveLength(1);
    expect(hits(engine.state.events).map((h) => h.targetId)).toEqual([front.id]);
    expect(engine.state.player.attackCooldown).toBe(0);
  });

  it('不提供 meleeSweep 时完整保留桌面端自动索敌（剑刃扫不到也命中正面最近敌人）', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [front, ...rest] = engine.state.enemies as [EnemyState, ...EnemyState[]];
    place(front, p.x, p.z + 1.6);
    parkRest(engine, [front]);
    for (const e of rest) e.hp = 9999;

    engine.update(0.02, inp({ attack: true }));
    const ev = attacks(engine.state.events);
    expect(ev).toHaveLength(1);
    expect(ev[0]?.targetId).toBe(front.id);
    expect(hits(engine.state.events).map((h) => h.targetId)).toEqual([front.id]);
  });

  it('连续扫掠穿过敌人：两个静态采样都在敌人之外也能命中', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [target, ...rest] = engine.state.enemies as [EnemyState, ...EnemyState[]];
    target.radius = 0.25; // 有效半径 = 0.25 + 0.12 = 0.37m
    place(target, p.x, p.z - 0.85);
    parkRest(engine, [target]);
    for (const e of rest) e.hp = 9999;
    const off = 0.9;
    const sweep: BladeContact[] = [
      { baseX: p.x - off, baseZ: p.z - 0.25, tipX: p.x - off, tipZ: p.z - 1.45 },
      { baseX: p.x + off, baseZ: p.z - 0.25, tipX: p.x + off, tipZ: p.z - 1.45 },
    ];
    expect(bladeSweepHitsCircle([sweep[0] as BladeContact], target.x, target.z, target.radius + PLAYER_BASE.bladeHalfWidth)).toBe(false);
    expect(bladeSweepHitsCircle([sweep[1] as BladeContact], target.x, target.z, target.radius + PLAYER_BASE.bladeHalfWidth)).toBe(false);

    engine.update(0.02, inp({ attack: true, meleeSweep: sweep }));
    expect(hits(engine.state.events).map((h) => h.targetId)).toEqual([target.id]);
  });

  it('轨迹样本非有限时不会命中，也不会退回自动索敌', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [front, ...rest] = engine.state.enemies as [EnemyState, ...EnemyState[]];
    place(front, p.x, p.z + 1.0);
    parkRest(engine, [front]);
    for (const e of rest) e.hp = 9999;
    const hp = front.hp;
    const bad: BladeContact = { baseX: Number.NaN, baseZ: p.z, tipX: p.x, tipZ: 1 };

    engine.update(0.02, inp({ attack: true, meleeSweep: [bad] }));
    expect(hits(engine.state.events)).toHaveLength(0);
    expect(front.hp).toBe(hp);
  });

  it('轨迹判定不受自动索敌距离/朝向限制；取消冷却后下一次挥砍无需等待即可再次命中', () => {
    const engine = quietEngine();
    const p = engine.state.player;
    const [target, ...rest] = engine.state.enemies as [EnemyState, ...EnemyState[]];
    place(target, p.x + 3.8, p.z); // 超出 attackRange=3.0 且在正面角锥之外（忽略 yaw 时也是 90°）
    parkRest(engine, [target]);
    for (const e of rest) e.hp = 9999;
    const hp = target.hp;
    const sweep: BladeContact[] = [{ baseX: 3.8, baseZ: p.z - 0.6, tipX: 3.8, tipZ: p.z + 0.6 }];

    engine.update(0.02, inp({ attack: true, meleeSweep: sweep }));
    expect(hits(engine.state.events).map((h) => h.targetId)).toEqual([target.id]);
    expect(target.hp).toBeLessThan(hp);
    // 无冷却：下一次挥砍立即命中，无需等待。
    place(target, p.x + 3.8, p.z);
    engine.update(0.02, inp({ attack: true, meleeSweep: sweep }));
    expect(hits(engine.state.events).map((h) => h.targetId)).toEqual([target.id]);
    expect(p.attackCooldown).toBe(0);
  });

  it('gale_dance 对无冷却 VR 挥砍同样提供普攻增伤（1 层 ×1.25、2 层 ×1.5625）', () => {
    const damageAt = (stacks: number): number => {
      const engine = quietEngine();
      engine.state.upgrades.gale_dance = stacks;
      const p = engine.state.player;
      const target = engine.state.enemies[0] as EnemyState;
      for (const e of engine.state.enemies) place(e, -8, -8);
      place(target, p.x, p.z - 1.05);
      target.hp = 5000;
      target.maxHp = 5000;
      engine.update(0.02, inp({ attack: true, meleeSweep: [bladeBehindPlayer(engine)] }));
      const h = hits(engine.state.events)[0];
      expect(h).toBeDefined();
      expect(p.attackCooldown).toBe(0);
      return h?.damage ?? 0;
    };
    expect(damageAt(0)).toBe(14);
    expect(damageAt(1)).toBe(17.5);
    expect(damageAt(2)).toBe(21.88);
  });
});
