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

describe('X 型双剑气', () => {
  it('基础数值与初始冷却状态', () => {
    expect(PLAYER_BASE.swordQiDamage).toBeGreaterThan(0);
    expect(PLAYER_BASE.swordQiDistance).toBeCloseTo(3, 6);
    expect(PLAYER_BASE.swordQiHalfAngleDeg).toBe(45);
    expect(PLAYER_BASE.swordQiCooldown).toBe(6);
    const engine = new RunEngine('test-seed');
    expect(engine.state.player.swordQiCooldown).toBe(0);
    expect(engine.state.player.swordQiCooldownMax).toBe(6);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('按扳机立即生成沿视线前方 90° 扇形推进 3m 的波前，只命中扇形内的敌人', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    const [insideA, insideB, behind, lateral, far] = engine.state.enemies as EnemyState[];
    // 初始朝向 yaw=π → 视线前方为 (0, -1)，玩家在 (0, 6)。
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
    expect(engine.state.player.swordQiCooldown).toBeGreaterThan(0);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('每个敌人每次波前只受一次伤害，不吃暴击；冷却期间连续请求不会重复释放', () => {
    const always: RandomSource = { next: () => 0, chance: () => true };
    const engine = quietEngine('test-seed', always);
    const [a] = engine.state.enemies as EnemyState[];
    freeze(a as EnemyState, 0, 4.5);
    engine.update(0.02, inp({ swordQi: true }));
    const first = advanceWave(engine);
    expect(hitEvents(first)).toHaveLength(1);
    expect(hitEvents(first)[0]?.crit).toBe(false);
    expect(first.some((e) => e.type === 'crit')).toBe(false);
    expect(engine.state.player.swordQiCooldown).toBeGreaterThan(0);

    let total = 1;
    const duringCooldown: GameEvent[] = [];
    for (let i = 0; i < 100; i++) {
      engine.update(0.05, inp({ swordQi: true }));
      total += qiEvents(engine.state.events).length;
      duringCooldown.push(...engine.state.events);
    }
    expect(total).toBe(1);
    expect(hitEvents(duringCooldown)).toHaveLength(0);
    for (let i = 0; i < 30; i++) {
      engine.update(0.05, inp({ swordQi: true }));
      total += qiEvents(engine.state.events).length;
      duringCooldown.push(...engine.state.events);
    }
    expect(total).toBe(2);
    expect(engine.state.player.swordQiCooldown).toBeGreaterThan(0);
  });

  it('不提供请求时不触发，也不进入冷却', () => {
    const engine = quietEngine('test-seed');
    engine.update(0.05, inp());
    expect(qiEvents(engine.state.events)).toHaveLength(0);
    expect(engine.state.player.swordQiCooldown).toBe(0);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('波前扫过可同时清空房间；换房会重置剑气冷却', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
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
    expect(engine.state.player.swordQiCooldown).toBe(0);
    expect(engine.state.swordQiWaves).toHaveLength(0);
  });

  it('独立于余烬冲刺冷却：剑气不消耗冲刺，也不受冲刺冷却限制', () => {
    const engine = quietEngine('test-seed');
    engine.state.player.skillCooldown = 5;
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(1);
    expect(engine.state.player.skillCooldown).toBeCloseTo(4.98, 6);
    expect(engine.state.player.swordQiCooldown).toBe(PLAYER_BASE.swordQiCooldown);

    engine.state.player.swordQiCooldown = 0;
    engine.state.player.skillCooldown = 0;
    engine.update(0.02, inp({ skill: true }));
    expect(engine.state.events.some((e) => e.type === 'skill')).toBe(true);
    expect(engine.state.events.some((e) => e.type === 'swordQi')).toBe(false);
    expect(engine.state.player.swordQiCooldown).toBe(0);
  });
});
