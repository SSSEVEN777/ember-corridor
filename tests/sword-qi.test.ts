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

/** A room with at least three live enemies, no attacks during the short check. */
function quietEngine(seed: string, rng?: RandomSource): RunEngine {
  const engine = new RunEngine(seed, rng ? { combatRng: rng } : {});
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
  return engine;
}

function place(e: EnemyState, x: number, z: number): void {
  e.x = x;
  e.z = z;
  e.attackCooldownRemaining = 999;
}

describe('剑气·环斩', () => {
  it('基础数值与初始冷却状态', () => {
    expect(PLAYER_BASE.swordQiDamage).toBeGreaterThan(0);
    expect(PLAYER_BASE.swordQiRadius).toBeCloseTo(4.2, 6);
    expect(PLAYER_BASE.swordQiCooldown).toBe(6);
    const engine = new RunEngine('test-seed');
    expect(engine.state.player.swordQiCooldown).toBe(0);
    expect(engine.state.player.swordQiCooldownMax).toBe(6);
  });

  it('单帧请求对半径内所有敌人造成固定 skill 伤害，无视朝向；半径外不受影响', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    const enemies = engine.state.enemies;
    const [insideA, insideB, outside] = enemies;
    // 玩家在 (0, 6)；一个在正面右侧，一个在背后，一个在半径外。
    place(insideA as EnemyState, 1.5, 6);
    place(insideB as EnemyState, -2, 5);
    place(outside as EnemyState, p.x + 4.4, p.z);
    for (let i = 3; i < enemies.length; i++) place(enemies[i] as EnemyState, -8, -8);
    const hpA = (insideA as EnemyState).hp;
    const hpB = (insideB as EnemyState).hp;
    const hpOut = (outside as EnemyState).hp;

    engine.update(0.02, inp({ swordQi: true }));
    const qi = qiEvents(engine.state.events);
    expect(qi).toHaveLength(1);
    expect(qi[0]).toMatchObject({ x: 0, z: 6, radius: PLAYER_BASE.swordQiRadius, hits: 2 });
    const hits = hitEvents(engine.state.events);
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
    expect((outside as EnemyState).hp).toBe(hpOut);
    expect(engine.state.player.swordQiCooldown).toBe(PLAYER_BASE.swordQiCooldown);
    expect(engine.state.effects.some((fx) => fx.kind === 'swordQi' && fx.radius === PLAYER_BASE.swordQiRadius)).toBe(true);
  });

  it('不吃暴击，冷却期间连续请求不会重复释放，冷却结束后可再次释放', () => {
    const always: RandomSource = { next: () => 0, chance: () => true };
    const engine = quietEngine('test-seed', always);
    for (const e of engine.state.enemies) {
      place(e, 8, -8);
      e.frozenRemaining = 999;
      e.state = 'frozen';
    }
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(1);
    expect(hitEvents(engine.state.events).every((h) => h.crit === false)).toBe(true);
    expect(engine.state.events.some((e) => e.type === 'crit')).toBe(false);
    expect(engine.state.player.swordQiCooldown).toBe(6);

    // 冷却中：即使每帧都传 true 也不触发。
    let total = 1;
    for (let i = 0; i < 100; i++) {
      engine.update(0.05, inp({ swordQi: true }));
      total += qiEvents(engine.state.events).length;
    }
    expect(total).toBe(1);
    expect(engine.state.player.swordQiCooldown).toBeGreaterThan(0);

    for (let i = 0; i < 30; i++) {
      engine.update(0.05, inp({ swordQi: true }));
      total += qiEvents(engine.state.events).length;
    }
    expect(total).toBe(2);
  });

  it('不提供请求时不触发，也不进入冷却', () => {
    const engine = quietEngine('test-seed');
    engine.update(0.05, inp());
    expect(qiEvents(engine.state.events)).toHaveLength(0);
    expect(engine.state.player.swordQiCooldown).toBe(0);
    expect(engine.state.effects.some((fx) => fx.kind === 'swordQi')).toBe(false);
  });

  it('范围伤害可同时清空房间；换房会重置剑气冷却', () => {
    const engine = quietEngine('test-seed');
    const p = engine.state.player;
    const enemies = engine.state.enemies;
    const expectedHits = enemies.length;
    for (const e of enemies) {
      place(e, p.x + 1, p.z);
      e.hp = 10;
    }
    engine.update(0.02, inp({ swordQi: true }));
    expect(engine.state.phase).toBe('reward');
    expect(qiEvents(engine.state.events)[0]?.hits).toBe(expectedHits);
    expect(engine.state.enemies).toHaveLength(0);

    engine.debugSkipToRoom((engine.state.roomIndex + 1) % 6);
    expect(engine.state.phase).toBe('combat');
    expect(engine.state.player.swordQiCooldown).toBe(0);
  });

  it('独立于余烬冲刺冷却：剑气不消耗冲刺，也不受冲刺冷却限制', () => {
    const engine = quietEngine('test-seed');
    for (const e of engine.state.enemies) place(e, 8, -8);
    engine.state.player.skillCooldown = 5;
    engine.update(0.02, inp({ swordQi: true }));
    expect(qiEvents(engine.state.events)).toHaveLength(1);
    expect(engine.state.player.skillCooldown).toBeCloseTo(4.98, 6);
    expect(engine.state.player.swordQiCooldown).toBe(6);

    engine.state.player.swordQiCooldown = 0;
    engine.state.player.skillCooldown = 0;
    engine.update(0.02, inp({ skill: true }));
    expect(engine.state.events.some((e) => e.type === 'skill')).toBe(true);
    expect(engine.state.events.some((e) => e.type === 'swordQi')).toBe(false);
    expect(engine.state.player.swordQiCooldown).toBe(0);
  });
});
