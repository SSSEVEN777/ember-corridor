import { describe, expect, it } from 'vitest';
import { PLAYER_BASE, RunEngine } from '../src/core';
import type { EnemyState, GameEvent, InputState, RandomSource } from '../src/core';

const IDLE: InputState = { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false };

function inp(p: Partial<InputState> = {}): InputState {
  return { ...IDLE, ...p };
}

function qiEvents(events: readonly GameEvent[]): Extract<GameEvent, { type: 'swordQi' }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: 'swordQi' }> => e.type === 'swordQi');
}

function hitEvents(events: readonly GameEvent[]): Extract<GameEvent, { type: 'hit' }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: 'hit' }> => e.type === 'hit');
}

function readyEvents(events: readonly GameEvent[]): Extract<GameEvent, { type: 'swordQiReady' }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: 'swordQiReady' }> => e.type === 'swordQiReady');
}

/** A room with at least five live enemies, frozen so positions stay deterministic. */
function quietEngine(seed: string, rng?: RandomSource): RunEngine {
  const engine = new RunEngine(seed, rng ? { combatRng: rng } : {});
  if (engine.state.enemies.length < 5) {
    for (let room = 1; room <= 5; room++) {
      engine.debugSkipToRoom(room);
      if (engine.state.enemies.length >= 5) break;
    }
  }
  expect(engine.state.enemies.length).toBeGreaterThanOrEqual(5);
  for (const e of engine.state.enemies) freeze(e, 8, -8);
  return engine;
}

function freeze(e: EnemyState, x: number, z: number): void {
  e.x = x;
  e.z = z;
  e.attackCooldownRemaining = 999;
  e.windupRemaining = 0;
  e.pendingAttack = null;
  e.frozenRemaining = 999;
  e.state = 'frozen';
}

/** Advance until the wave finishes traveling 3m (at most ~0.4s); collect events across frames. */
function advanceWave(engine: RunEngine, steps = 12): GameEvent[] {
  const all: GameEvent[] = [];
  for (let i = 0; i < steps; i++) {
    engine.update(0.04, inp());
    all.push(...engine.state.events);
  }
  return all;
}

describe('X 型双剑气（能量制）', () => {
  it('基础数值与初始能量状态', () => {
    expect(PLAYER_BASE.swordQiDamage).toBeGreaterThan(0);
    expect(PLAYER_BASE.swordQiDistance).toBeCloseTo(3, 6);
    expect(PLAYER_BASE.swordQiHalfAngleDeg).toBe(45);
    expect(PLAYER_BASE.swordQiEnergyMax).toBe(100);
    expect(PLAYER_BASE.swordQiEnergyPerHit).toBe(25);
    expect(PLAYER_BASE.swordQiEnergyCritMultiplier).toBe(1.5);
    expect(PLAYER_BASE.swordQiEnergyParry).toBe(20);
    const engine = new RunEngine('test-seed');
    expect(engine.state.player.swordQiEnergy).toBe(0);
    expect(engine.state.player.swordQiEnergyMax).toBe(100);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('普通攻击命中充能：命中 +25、暴击 +37.5，四次命中满槽一次性发出 swordQiReady', () => {
    const normal: RandomSource = { next: () => 0.999, chance: () => false };
    const engine = quietEngine('test-seed', normal);
    const p = engine.state.player;
    const [a] = engine.state.enemies as EnemyState[];
    // 初始朝向 yaw=π → 前方 (0,-1)；玩家在 (0,6)，敌人放在正前方便于桌面自动索敌。
    freeze(a as EnemyState, 0, 4.9);
    (a as EnemyState).hp = 999999;

    engine.update(0.02, inp({ attack: true }));
    expect(p.swordQiEnergy).toBe(25);
    expect(readyEvents(engine.state.events)).toHaveLength(0);

    for (let i = 0; i < 2; i++) {
      // 桌面攻击冷却 0.55s：每帧推进到冷却结束再出手。
      for (let t = 0; t < 20 && p.attackCooldown > 0; t++) engine.update(0.05, inp());
      engine.update(0.02, inp({ attack: true }));
    }
    // 25 × 3 = 75 < 100，仍未满。
    expect(p.swordQiEnergy).toBe(75);
    expect(readyEvents(engine.state.events)).toHaveLength(0);
    expect(qiEvents(engine.state.events)).toHaveLength(0);

    for (let t = 0; t < 20 && p.attackCooldown > 0; t++) engine.update(0.05, inp());
    engine.update(0.02, inp({ attack: true }));
    expect(p.swordQiEnergy).toBe(100);
    expect(readyEvents(engine.state.events)).toHaveLength(1);

    // 满槽后继续命中不再重复发出 swordQiReady，能量保持满。
    for (let t = 0; t < 20 && p.attackCooldown > 0; t++) engine.update(0.05, inp());
    engine.update(0.02, inp({ attack: true }));
    expect(p.swordQiEnergy).toBe(100);
    expect(readyEvents(engine.state.events)).toHaveLength(0);
  });

  it('暴击命中按 1.5 倍充能（+37.5）', () => {
    const always: RandomSource = { next: () => 0, chance: () => true };
    const engine = quietEngine('test-seed', always);
    const p = engine.state.player;
    const [a] = engine.state.enemies as EnemyState[];
    freeze(a as EnemyState, 0, 4.9);
    (a as EnemyState).hp = 999999;
    engine.update(0.02, inp({ attack: true }));
    expect(p.swordQiEnergy).toBe(37.5);
  });

  it('能量未满时按 Q 不释放；满槽后释放并清空能量', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    // 能量 0：按 Q 无效。
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(0);
    expect(engine.state.swordQiWaves).toHaveLength(0);
    expect(p.swordQiEnergy).toBe(0);

    // 部分充能仍不放。
    p.swordQiEnergy = 99;
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(0);

    // 满槽释放。
    p.swordQiEnergy = 100;
    const [insideA, insideB, behind, lateral, far] = engine.state.enemies as EnemyState[];
    freeze(insideA as EnemyState, 1.0, 4.5); // 前方 1.5m，横向 1m → 45° 内
    freeze(insideB as EnemyState, -0.8, 3.3); // 前方 2.7m，横向 0.8m → 45° 内
    freeze(behind as EnemyState, 0, 7.8); // 背后
    freeze(lateral as EnemyState, 3.2, 4.5); // 前方 1.5m，横向 3.2m → 扇形外
    freeze(far as EnemyState, 0, 2.0); // 前方 4m → 超过 3m
    const hpA = (insideA as EnemyState).hp;
    const hpB = (insideB as EnemyState).hp;
    const hpOut = [(behind as EnemyState).hp, (lateral as EnemyState).hp, (far as EnemyState).hp];

    engine.update(0.02, inp({ swordQi: true }));
    const qi = qiEvents(engine.state.events);
    expect(qi).toHaveLength(1);
    expect(qi[0]).toMatchObject({
      x: 0,
      z: 6,
      yaw: p.yaw,
      dirZ: -1,
      distance: PLAYER_BASE.swordQiDistance,
      halfAngleDeg: PLAYER_BASE.swordQiHalfAngleDeg,
    });
    expect(qi[0]?.dirX).toBeCloseTo(0, 6);
    expect(p.swordQiEnergy).toBe(0);
    expect(engine.state.swordQiWaves).toHaveLength(1);
    expect(engine.state.swordQiWaves[0]?.traveled).toBeCloseTo(PLAYER_BASE.swordQiTravelSpeed * 0.02, 6);

    const allEvents = advanceWave(engine);
    const hits = hitEvents(allEvents);
    expect(hits).toHaveLength(2);
    for (const h of hits) {
      expect(h.damage).toBe(PLAYER_BASE.swordQiDamage);
      expect(h.crit).toBe(false);
      expect(h.echo).toBe(false);
      expect(h.source).toBe('skill');
      expect([insideA?.id, insideB?.id]).toContain(h.targetId);
    }
    expect((insideA as EnemyState).hp).toBe(Math.max(0, hpA - PLAYER_BASE.swordQiDamage));
    expect((insideB as EnemyState).hp).toBe(Math.max(0, hpB - PLAYER_BASE.swordQiDamage));
    expect([(behind as EnemyState).hp, (lateral as EnemyState).hp, (far as EnemyState).hp]).toEqual(hpOut);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('能量清空后需重新充能：连续按 Q 只释放一次', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    const [a] = engine.state.enemies as EnemyState[];
    freeze(a as EnemyState, 0, 4.5);
    p.swordQiEnergy = 100;
    engine.update(0.02, inp({ swordQi: true }));
    const first = advanceWave(engine);
    expect(hitEvents(first)).toHaveLength(1);
    expect(hitEvents(first)[0]?.crit).toBe(false);
    expect(first.some((e) => e.type === 'crit')).toBe(false);
    expect(p.swordQiEnergy).toBe(0);

    let total = 1;
    const afterRelease: GameEvent[] = [];
    for (let i = 0; i < 100; i++) {
      engine.update(0.05, inp({ swordQi: true }));
      total += qiEvents(engine.state.events).length;
      afterRelease.push(...engine.state.events);
    }
    expect(total).toBe(1);
    expect(hitEvents(afterRelease)).toHaveLength(0);
  });

  it('不提供请求时不触发，能量保持不变', () => {
    const engine = quietEngine('test-seed');
    engine.update(0.05, inp());
    expect(qiEvents(engine.state.events)).toHaveLength(0);
    expect(engine.state.player.swordQiEnergy).toBe(0);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('波前扫过可同时清空房间；换房保留未释放的剑气能量', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    p.swordQiEnergy = 100;
    const spots: readonly [number, number][] = [
      [0, -1.2],
      [0.5, -1.8],
      [-0.5, -1.8],
      [0.8, -2.4],
      [-0.8, -2.4],
    ];
    engine.state.enemies.forEach((e, i) => {
      const spot = spots[i] as readonly [number, number];
      freeze(e, p.x + spot[0], p.z + spot[1]);
      e.hp = 10;
    });
    engine.update(0.02, inp({ swordQi: true }));
    advanceWave(engine);
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.enemies).toHaveLength(0);

    engine.debugSkipToRoom((engine.state.roomIndex + 1) % 6);
    expect(engine.state.phase).toBe('combat');
    expect(engine.state.player.swordQiEnergy).toBe(0); // 已释放，保持清空
    expect(engine.state.swordQiWaves).toHaveLength(0);

    // 未释放的部分充能跨房间保留
    engine.state.player.swordQiEnergy = 50;
    engine.debugSkipToRoom((engine.state.roomIndex + 1) % 6);
    expect(engine.state.player.swordQiEnergy).toBe(50);
  });

  it('弹反成功额外 +20 剑气能量', () => {
    const normal: RandomSource = { next: () => 0.999, chance: () => false };
    const engine = new RunEngine('test-seed', { combatRng: normal });
    const p = engine.state.player;
    const [a, ...others] = engine.state.enemies as EnemyState[];
    // 第一只敌人 0.05s 帧步进：0.4s windup → 第 8 帧结算；其余敌人移远。
    a!.x = 0;
    a!.z = 4.8;
    a!.attackCooldownRemaining = 0;
    a!.windupRemaining = 0;
    a!.pendingAttack = null;
    a!.frozenRemaining = 0;
    a!.state = 'chase';
    for (const o of others) freeze(o, 8, -8);

    let parried = false;
    for (let f = 0; f < 10; f++) {
      engine.update(0.05, inp({ block: f >= 6 }));
      if (engine.state.events.some((e) => e.type === 'parry')) parried = true;
    }
    expect(parried).toBe(true);
    expect(p.swordQiEnergy).toBe(PLAYER_BASE.swordQiEnergyParry);
  });

  it('首个普通房的真实敌人数可在房内攒满 100（不再需要跨房攒能）', () => {
    const normal: RandomSource = { next: () => 0.999, chance: () => false };
    const engine = new RunEngine('test-seed', { combatRng: normal });
    const p = engine.state.player;
    expect(engine.state.roomIndex).toBe(0);
    expect(engine.state.enemies).toHaveLength(2); // 两只噬烬者，各 30 HP → 共 6 次 14 伤害命中

    const [a, b] = engine.state.enemies as EnemyState[];
    freeze(a as EnemyState, 0, 4.9);
    freeze(b as EnemyState, 0.6, 4.5);
    (a as EnemyState).hp = 999999;
    (b as EnemyState).hp = 999999;

    for (let i = 0; i < 4; i++) {
      for (let t = 0; t < 20 && p.attackCooldown > 0; t++) engine.update(0.05, inp());
      engine.update(0.02, inp({ attack: true }));
    }
    expect(p.swordQiEnergy).toBe(100);
    expect(readyEvents(engine.state.events)).toHaveLength(1);
  });

  it('独立于余烬冲刺冷却：剑气不消耗冲刺，也不受冲刺冷却限制', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    p.swordQiEnergy = 100;
    engine.state.player.skillCooldown = 5;
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(1);
    expect(engine.state.player.skillCooldown).toBeCloseTo(4.98, 6);
    expect(engine.state.player.swordQiEnergy).toBe(0);

    engine.state.player.swordQiEnergy = 0;
    engine.state.player.skillCooldown = 0;
    engine.update(0.02, inp({ skill: true }));
    expect(engine.state.events.some((e) => e.type === 'skill')).toBe(true);
    expect(engine.state.events.some((e) => e.type === 'swordQi')).toBe(false);
    expect(engine.state.player.swordQiEnergy).toBe(0);
  });
});
