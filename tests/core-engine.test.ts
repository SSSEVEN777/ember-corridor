/**
 * 玩法核心引擎测试（纯公共 API：src/core/index.ts）。
 * 覆盖：种子与 RNG、数据表、房间生成与三选一、移动/碰撞/边界、攻击/暴击/回响、
 * 格挡/弹反/无敌帧、余烬冲刺、12 个升级、敌人 AI、Boss 两阶段、流程与调试辅助、长期不变量。
 */
import { describe, expect, it } from 'vitest';
import {
  ANGLE_EPSILON,
  ARENA,
  BOSS_DEF,
  BOSS_ROOM_INDEX,
  BOSS_ROOM_TEMPLATE,
  BOSS_SPAWN,
  ENEMY_DEFS,
  MAX_ACTIVE_ENEMIES,
  MAX_DT,
  MAX_EFFECTS,
  MAX_EVENTS,
  MAX_PROJECTILES,
  NORMAL_ROOM_COUNT,
  PLAYER_BASE,
  PLAYER_SPAWN,
  ROOM_ADVANCE_HEAL_RATIO,
  ROOM_NAMES,
  ROOM_TEMPLATES,
  Rng,
  RunEngine,
  TOTAL_ROOMS,
  UPGRADES,
  UPGRADE_BY_ID,
  UPGRADE_IDS,
  UPGRADE_VALUES,
  createEmptyUpgrades,
  drawRewardOptions,
  generateRoomPlan,
  hashSeed,
  isWalkableInArena,
  normalizeSeed,
  resolveCirclePosition,
} from '../src/core';
import type {
  EnemyKind,
  EnemyState,
  GameEvent,
  HitEvent,
  InputState,
  ProjectileState,
  RandomSource,
  RunEngineOptions,
  RunState,
  UpgradeId,
} from '../src/core';

/* ------------------------------------------------------------------ */
/* 测试辅助                                                             */
/* ------------------------------------------------------------------ */

const IDLE: InputState = { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false };

function inp(p: Partial<InputState> = {}): InputState {
  return { ...IDLE, ...p };
}

function ofType<T extends GameEvent['type']>(
  events: readonly GameEvent[],
  type: T,
): Extract<GameEvent, { type: T }>[] {
  return events.filter((e): e is Extract<GameEvent, { type: T }> => e.type === type);
}

/** 以固定 dt=0.05 推进 seconds 秒，返回期间所有事件（按帧顺序）。 */
function advance(engine: RunEngine, seconds: number, p: Partial<InputState> = {}, dt = 0.05): GameEvent[] {
  const events: GameEvent[] = [];
  const input = inp(p);
  const frames = Math.max(1, Math.round(seconds / dt));
  for (let i = 0; i < frames; i++) {
    engine.update(dt, input);
    for (const ev of engine.state.events) events.push(ev);
  }
  return events;
}

/** 可控随机源：next 恒返回 t，chance(p) = t < p。 */
function thresholdRng(t: number): RandomSource {
  return { next: () => t, chance: (p: number) => t < p };
}

const NO_CRIT = thresholdRng(0.99); // 不暴击、不回响
const ALWAYS = thresholdRng(0); // 必暴击、必回响

/**
 * 通过真实流程（debugKillAllEnemies 清房 + 真实 chooseUpgrade）拿到指定升级序列并停在「最后一间已清房的 reward 阶段」。
 * 若需要战斗阶段，随后调用 debugSkipToRoom(room)。
 */
function engineWithUpgrades(
  ids: readonly UpgradeId[],
  options: RunEngineOptions = {},
  log?: GameEvent[],
): RunEngine {
  if (ids.length === 0) return new RunEngine('test-seed', options);
  for (let i = 0; i < 4000; i++) {
    const engine = new RunEngine(`logic-${ids.join('-')}-${i}`, options);
    let ok = true;
    // 先清空第 0 房进入 reward，之后的循环：选升级 → 进下一房 → 清房 → reward …
    engine.debugKillAllEnemies();
    for (const wanted of ids) {
      if (engine.state.phase !== 'reward') {
        ok = false;
        break;
      }
      const index = engine.state.rewardOptions.indexOf(wanted);
      if (index < 0) {
        ok = false;
        break;
      }
      engine.state.events.length = 0;
      if (!engine.chooseUpgrade(index)) {
        ok = false;
        break;
      }
      log?.push(...engine.state.events);
      // tsc 不知道 chooseUpgrade 会改变 phase，这里用 String 读取运行时值避免被错误收窄
      if (String(engine.state.phase) === 'combat' && engine.state.roomIndex < BOSS_ROOM_INDEX) {
        engine.state.events.length = 0;
        engine.debugKillAllEnemies();
        log?.push(...engine.state.events);
      }
    }
    if (ok) return engine;
  }
  throw new Error(`engineWithUpgrades: cannot obtain [${ids.join(', ')}] across rooms`);
}

/** 持有指定升级、并跳到某个普通房（或 Boss 房）的战斗开始状态。 */
function arenaEngine(ids: readonly UpgradeId[], room: number, options: RunEngineOptions = {}): RunEngine {
  const engine = engineWithUpgrades(ids, options);
  engine.debugSkipToRoom(room);
  return engine;
}

function bossEngine(ids: readonly UpgradeId[] = [], options: RunEngineOptions = {}): RunEngine {
  return arenaEngine(ids, BOSS_ROOM_INDEX, options);
}

/** 把 Boss（Boss 房的唯一敌人）摆到指定位置并设定冷却（默认 999 秒 = 不会出手）。 */
function placeBoss(engine: RunEngine, x = 0, z = 4.8, yaw = 0, cooldown = 999): EnemyState {
  const boss = engine.state.enemies[0];
  if (!boss || boss.kind !== 'boss') throw new Error('placeBoss: boss not found');
  boss.x = x;
  boss.z = z;
  boss.yaw = yaw;
  boss.attackCooldownRemaining = cooldown;
  boss.state = 'chase';
  boss.pendingAttack = null;
  boss.windupRemaining = 0;
  boss.recoverRemaining = 0;
  boss.staggerRemaining = 0;
  boss.frozenRemaining = 0;
  return boss;
}

function resetEnemy(
  e: EnemyState,
  x: number,
  z: number,
  yaw = 0,
  cooldown = 999,
): void {
  e.x = x;
  e.z = z;
  e.yaw = yaw;
  e.attackCooldownRemaining = cooldown;
  e.state = 'chase';
  e.pendingAttack = null;
  e.windupRemaining = 0;
  e.recoverRemaining = 0;
  e.staggerRemaining = 0;
  e.frozenRemaining = 0;
}

/** 把全部敌人挪到远离玩家 (0,6) 的角落，冷却设为 999 秒（不会攻击、短时间内到不了玩家身边）。 */
function parkAll(engine: RunEngine, cooldown = 999): void {
  const slots: ReadonlyArray<readonly [number, number]> = [
    [8, -8],
    [-8, -8],
    [7.5, 8.2],
    [-7.5, 8.2],
    [8, 2],
    [-8, 2],
  ];
  engine.state.enemies.forEach((e, i) => {
    const slot = slots[i % slots.length] as readonly [number, number];
    resetEnemy(e, slot[0], slot[1], 0, cooldown);
  });
}

/** 除 keep 之外的敌人全部挪到角落。 */
function parkOthers(engine: RunEngine, keep: readonly EnemyState[], cooldown = 999): void {
  const slots: ReadonlyArray<readonly [number, number]> = [
    [8, -8],
    [-8, -8],
    [7.5, 8.2],
    [-7.5, 8.2],
    [8, 2],
    [-8, 2],
  ];
  let k = 0;
  for (const e of engine.state.enemies) {
    if (keep.includes(e)) continue;
    const slot = slots[k % slots.length] as readonly [number, number];
    k++;
    resetEnemy(e, slot[0], slot[1], 0, cooldown);
  }
}

function findEnemy(engine: RunEngine, kind: EnemyKind, index = 0): EnemyState {
  const matches = engine.state.enemies.filter((e) => e.kind === kind);
  const found = matches[index];
  if (!found) throw new Error(`findEnemy: ${kind}[${index}] not found`);
  return found;
}

let projectileSeq = 90000;
/** 直接放置一发测试弹丸（默认静止、贴脸即可命中）。 */
function injectProjectile(
  engine: RunEngine,
  props: Partial<ProjectileState> & { x: number; z: number },
): ProjectileState {
  const owner = engine.state.enemies[0];
  const pr: ProjectileState = {
    id: projectileSeq++,
    ownerId: owner ? owner.id : 1,
    ownerKind: owner ? owner.kind : 'stalker',
    attack: 'cinder',
    vx: 0,
    vz: 0,
    speed: 0,
    damage: 11,
    radius: 0.24,
    remainingLife: 1,
    maxLife: 1,
    ...props,
  };
  engine.state.projectiles.push(pr);
  return pr;
}

function snapshot(value: unknown): string {
  return JSON.stringify(value);
}

/* ------------------------------------------------------------------ */
/* 1. 种子与 RNG                                                        */
/* ------------------------------------------------------------------ */

describe('种子与 RNG', () => {
  it('相同 seed 构造的初始状态完全一致', () => {
    const a = new RunEngine('same-seed-001');
    const b = new RunEngine('same-seed-001');
    expect(a.state).not.toBe(b.state);
    expect(snapshot(a.state)).toBe(snapshot(b.state));
    expect(a.state.seed).toBe('same-seed-001');
    expect(a.state.phase).toBe('combat');
    expect(a.state.roomIndex).toBe(0);
  });

  it('不同 seed 生成的房间布局/出生点不同（大概率）', () => {
    const planA = [0, 1, 2, 3, 4, 5, 6].map((i) => snapshot(generateRoomPlan('seed-A', i)));
    const planB = [0, 1, 2, 3, 4, 5, 6].map((i) => snapshot(generateRoomPlan('seed-B', i)));
    expect(planA).not.toEqual(planB);

    const rewardSets = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const engine = new RunEngine(`distinct-${i}`);
      engine.debugKillAllEnemies();
      rewardSets.add(engine.state.rewardOptions.join(','));
    }
    expect(rewardSets.size).toBeGreaterThan(3);
  });

  it('normalizeSeed：空串/空白/非字符串回退默认种子，首尾空白被裁剪，超长截断', () => {
    expect(normalizeSeed('')).toBe('ember-corridor');
    expect(normalizeSeed('   ')).toBe('ember-corridor');
    expect(normalizeSeed(undefined)).toBe('ember-corridor');
    expect(normalizeSeed(42)).toBe('ember-corridor');
    expect(normalizeSeed('  abc  ')).toBe('abc');
    expect(normalizeSeed('x'.repeat(300)).length).toBe(128);

    expect(new RunEngine('').state.seed).toBe(normalizeSeed(''));
    expect(new RunEngine('   ').state.seed).toBe(normalizeSeed(''));
    expect(new RunEngine('  padded-seed  ').state.seed).toBe('padded-seed');
    expect(new RunEngine('padded-seed').state).toEqual(new RunEngine('  padded-seed  ').state);
    expect(snapshot(new RunEngine('').state)).toBe(snapshot(new RunEngine(normalizeSeed('')).state));

    const a = new Rng('  abc  ');
    const b = new Rng('abc');
    expect([a.next(), a.next(), a.next()]).toEqual([b.next(), b.next(), b.next()]);
  });

  it('hashSeed：确定性、无符号 32 位整数、对种子敏感', () => {
    expect(hashSeed('abc')).toBe(hashSeed('abc'));
    expect(Number.isInteger(hashSeed('abc'))).toBe(true);
    expect(hashSeed('abc')).toBeGreaterThanOrEqual(0);
    expect(hashSeed('abc')).toBeLessThanOrEqual(0xffffffff);
    expect(hashSeed('abc')).not.toBe(hashSeed('abd'));
    expect(hashSeed('abc')).not.toBe(hashSeed('abcd'));
    // 空串与纯空白等价于默认种子
    expect(hashSeed('')).toBe(hashSeed('ember-corridor'));
    expect(hashSeed('  ')).toBe(hashSeed('ember-corridor'));
    expect(hashSeed('  abc')).toBe(hashSeed('abc'));
  });

  it('Rng：同种子同序列；next ∈ [0,1)；int/pick/shuffle/range/chance 的行为', () => {
    const a = new Rng(12345);
    const b = new Rng(12345);
    const seqA: number[] = [];
    const seqB: number[] = [];
    for (let i = 0; i < 50; i++) {
      seqA.push(a.next());
      seqB.push(b.next());
    }
    expect(seqA).toEqual(seqB);
    for (const v of seqA) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
    // 字符串种子等价于用 hashSeed 作为数字种子
    const c = new Rng('seed-x');
    const d = new Rng(hashSeed('seed-x'));
    expect([c.next(), c.next()]).toEqual([d.next(), d.next()]);
    // 不同种子序列不同
    expect(new Rng(1).next()).not.toBe(new Rng(2).next());

    const rng = new Rng('stats');
    for (let i = 0; i < 300; i++) {
      const n = rng.int(3, 7);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(7);
      const r = rng.range(2, 5);
      expect(r).toBeGreaterThanOrEqual(2);
      expect(r).toBeLessThan(5);
    }
    expect(new Rng(7).int(5, 5)).toBe(5);
    // range min > max 自动交换
    for (let i = 0; i < 50; i++) {
      const r = rng.range(10, 4);
      expect(r).toBeGreaterThanOrEqual(4);
      expect(r).toBeLessThan(10);
    }
  });

  it('Rng.pick / shuffle：确定性、不改入参、pick 空数组抛错', () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8] as const;
    const shuffledA = new Rng('shuffle').shuffle(items);
    const shuffledB = new Rng('shuffle').shuffle(items);
    expect(shuffledA).toEqual(shuffledB);
    expect([...shuffledA].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(shuffledA).not.toEqual([...items]);
    expect([...items]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const rng = new Rng('pick');
    for (let i = 0; i < 50; i++) {
      expect(['a', 'b', 'c']).toContain(rng.pick(['a', 'b', 'c']));
    }
    expect(() => rng.pick([])).toThrow();
  });

  it('Rng.chance：边界不消耗随机数，概率约为阈值', () => {
    const r0 = new Rng('chance-0');
    const r1 = new Rng('chance-0');
    expect(r0.chance(0)).toBe(false);
    expect(r0.chance(-1)).toBe(false);
    expect(r1.chance(0.5)).toBeTypeOf('boolean');
    const fresh = new Rng('chance-0');
    expect(r0.next()).toBe(fresh.next());

    const p0 = new Rng('chance-1');
    expect(p0.chance(1)).toBe(true);
    expect(p0.chance(2)).toBe(true);
    expect(p0.next()).toBe(new Rng('chance-1').next());

    const rng = new Rng('chance-dist');
    let hits = 0;
    for (let i = 0; i < 2000; i++) if (rng.chance(0.3)) hits++;
    expect(hits).toBeGreaterThan(450);
    expect(hits).toBeLessThan(750);
  });

  it('new RunEngine 同样种子的战斗随机流一致（默认 RNG 暴击序列相同）', () => {
    const stats = (seed: string): number => {
      const engine = new RunEngine(seed);
      engine.debugSkipToRoom(6);
      placeBoss(engine);
      engine.debugSetInvincible(true);
      let crits = 0;
      const events = advance(engine, 12, { attack: true });
      crits = ofType(events, 'crit').length;
      return crits;
    };
    expect(stats('stream-seed')).toBe(stats('stream-seed'));
    const engine = new RunEngine('stream-seed');
    engine.debugSkipToRoom(6);
    placeBoss(engine);
    engine.debugSetInvincible(true);
    const events = advance(engine, 12, { attack: true });
    const hits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    // 12 秒 ≈ 20 次出手；Boss 260 HP 可能提前倒下，因此只要求足够多的命中
    expect(hits.length).toBeGreaterThanOrEqual(15);
    expect(ofType(events, 'crit').length).toBeLessThan(hits.length);
  });
});

/* ------------------------------------------------------------------ */
/* 2. 数据表                                                            */
/* ------------------------------------------------------------------ */

describe('数据表：升级 / 玩家 / 敌人 / 房间模板', () => {
  it('12 个升级：4 流派 × 4，id 唯一，maxStacks=2，名称与中文名匹配', () => {
    expect(UPGRADES.length).toBe(12);
    expect(UPGRADE_IDS.length).toBe(12);
    expect(new Set(UPGRADE_IDS).size).toBe(12);
    expect(Object.keys(UPGRADE_BY_ID).length).toBe(12);

    const expected: Record<UpgradeId, { name: string; archetype: string }> = {
      ember_edge: { name: '烬刃', archetype: 'ember' },
      ember_nova: { name: '余烬新星', archetype: 'ember' },
      ember_heart: { name: '熔火之心', archetype: 'ember' },
      ember_brand: { name: '烙印', archetype: 'ember' },
      frost_touch: { name: '霜触', archetype: 'frost' },
      frost_armor: { name: '霜甲', archetype: 'frost' },
      frost_burst: { name: '碎冰', archetype: 'frost' },
      frost_prison: { name: '永冻', archetype: 'frost' },
      gale_feather: { name: '疾风羽', archetype: 'gale' },
      gale_crit: { name: '锐眼', archetype: 'gale' },
      gale_echo: { name: '回响', archetype: 'gale' },
      gale_dance: { name: '风舞', archetype: 'gale' },
    };
    const byArchetype: Record<string, number> = { ember: 0, frost: 0, gale: 0 };
    for (const def of UPGRADES) {
      const want = expected[def.id];
      expect(want, `unexpected upgrade ${def.id}`).toBeDefined();
      expect(def.name).toBe(want?.name);
      expect(def.archetype).toBe(want?.archetype);
      expect(def.maxStacks).toBe(2);
      expect(def.description.length).toBeGreaterThan(4);
      expect(['common', 'rare', 'epic']).toContain(def.rarity);
      byArchetype[def.archetype] = (byArchetype[def.archetype] ?? 0) + 1;
      expect(UPGRADE_BY_ID[def.id]).toBe(def);
    }
    expect(byArchetype).toEqual({ ember: 4, frost: 4, gale: 4 });
    expect(UPGRADE_IDS).toEqual(UPGRADES.map((u) => u.id));
  });

  it('createEmptyUpgrades 返回 12 项全 0 的新对象', () => {
    const a = createEmptyUpgrades();
    const b = createEmptyUpgrades();
    expect(a).not.toBe(b);
    expect(Object.keys(a).length).toBe(12);
    for (const id of UPGRADE_IDS) expect(a[id]).toBe(0);
    a.ember_edge = 2;
    expect(b.ember_edge).toBe(0);
    expect(createEmptyUpgrades().ember_edge).toBe(0);
  });

  it('PLAYER_BASE 常量与规则一致', () => {
    expect(PLAYER_BASE.maxHp).toBe(100);
    expect(PLAYER_BASE.damage).toBe(14);
    expect(PLAYER_BASE.attackCooldown).toBe(0.55);
    expect(PLAYER_BASE.attackRange).toBe(3.0);
    expect(PLAYER_BASE.attackHalfAngleDeg).toBe(75);
    expect(PLAYER_BASE.critChance).toBe(0.05);
    expect(PLAYER_BASE.critMultiplier).toBe(2.0);
    expect(PLAYER_BASE.moveSpeed).toBe(4.2);
    expect(PLAYER_BASE.blockMoveMultiplier).toBe(0.5);
    expect(PLAYER_BASE.blockReduction).toBe(0.7);
    expect(PLAYER_BASE.frostArmorBonus).toBe(0.25);
    expect(PLAYER_BASE.maxBlockReduction).toBe(0.95);
    expect(PLAYER_BASE.parryWindow).toBe(0.18);
    expect(PLAYER_BASE.parryCooldown).toBe(0.3);
    expect(PLAYER_BASE.parryStagger).toBe(1.5);
    expect(PLAYER_BASE.skillCooldown).toBe(6.0);
    expect(PLAYER_BASE.skillRange).toBe(4.5);
    expect(PLAYER_BASE.skillInvulnerable).toBe(0.4);
    expect(PLAYER_BASE.skillDamage).toBe(8);
    expect(PLAYER_BASE.skillRadius).toBe(1.6);
  });

  it('UPGRADE_VALUES 数值表与规则描述一致', () => {
    expect(UPGRADE_VALUES.emberEdge).toEqual({ burnDuration: 3.0, burnDpsPerStack: 3, tickInterval: 1.0 });
    expect(UPGRADE_VALUES.emberNova).toEqual({ radius: 3.0, damagePerStack: 8 });
    expect(UPGRADE_VALUES.emberHeart).toEqual({ maxHpPerStack: 20, burnBonusPerStack: 0.25 });
    expect(UPGRADE_VALUES.emberBrand).toEqual({ damageBonusPerStack: 0.2 });
    expect(UPGRADE_VALUES.frostTouch).toEqual({ slowPerStack: 0.2, duration: 2.5 });
    expect(UPGRADE_VALUES.frostArmor).toEqual({ blockBonusPerStack: 0.25 });
    expect(UPGRADE_VALUES.frostBurst).toEqual({ damageBonusPerStack: 0.3 });
    expect(UPGRADE_VALUES.frostPrison).toEqual({
      hitsAtStack1: 4,
      hitsAtStack2: 3,
      freezeDuration: 1.2,
      bossFreezeDuration: 0.6,
    });
    expect(UPGRADE_VALUES.galeFeather).toEqual({ moveSpeedBonusPerStack: 0.12 });
    expect(UPGRADE_VALUES.galeCrit).toEqual({ critChanceBonusPerStack: 0.1 });
    expect(UPGRADE_VALUES.galeEcho).toEqual({ chancePerStack: 0.25, damageRatio: 0.6 });
    expect(UPGRADE_VALUES.galeDance).toEqual({ cooldownMultiplierPerStack: 0.85, damageMultiplierPerStack: 1.25 });
  });

  it('ENEMY_DEFS：三种普通敌人数值', () => {
    expect(ENEMY_DEFS.stalker.maxHp).toBe(30);
    expect(ENEMY_DEFS.stalker.speed).toBe(3.0);
    expect(ENEMY_DEFS.stalker.damage).toBe(9);
    expect(ENEMY_DEFS.stalker.attackRange).toBe(1.7);
    expect(ENEMY_DEFS.stalker.windup).toBe(0.4);
    expect(ENEMY_DEFS.stalker.attackCooldown).toBe(1.1);
    expect(ENEMY_DEFS.stalker.embers).toBe(10);

    expect(ENEMY_DEFS.cinder.maxHp).toBe(22);
    expect(ENEMY_DEFS.cinder.speed).toBe(2.2);
    expect(ENEMY_DEFS.cinder.damage).toBe(11);
    expect(ENEMY_DEFS.cinder.windup).toBe(0.55);
    expect(ENEMY_DEFS.cinder.attackCooldown).toBe(2.3);
    expect(ENEMY_DEFS.cinder.projectileSpeed).toBe(5.5);
    expect(ENEMY_DEFS.cinder.projectileLifetime).toBeGreaterThan(0);
    expect(ENEMY_DEFS.cinder.preferredMin).toBe(6);
    expect(ENEMY_DEFS.cinder.preferredMax).toBe(9);
    expect(ENEMY_DEFS.cinder.embers).toBe(12);

    expect(ENEMY_DEFS.warden.maxHp).toBe(55);
    expect(ENEMY_DEFS.warden.speed).toBe(1.8);
    expect(ENEMY_DEFS.warden.damage).toBe(12);
    expect(ENEMY_DEFS.warden.attackRange).toBe(2.0);
    expect(ENEMY_DEFS.warden.windup).toBe(0.5);
    expect(ENEMY_DEFS.warden.attackCooldown).toBe(1.4);
    expect(ENEMY_DEFS.warden.frontHalfAngleDeg).toBe(60);
    expect(ENEMY_DEFS.warden.frontDamageMultiplier).toBe(0.25);
    expect(ENEMY_DEFS.warden.embers).toBe(18);

    for (const kind of ['stalker', 'cinder', 'warden'] as const) {
      expect(ENEMY_DEFS[kind].name.length).toBeGreaterThan(0);
      expect(ENEMY_DEFS[kind].radius).toBeGreaterThan(0);
    }
  });

  it('BOSS_DEF：HP、阶段切换阈值与两阶段招式数值', () => {
    expect(BOSS_DEF.name).toBe('熔炉典狱长');
    expect(BOSS_DEF.kind).toBe('boss');
    expect(BOSS_DEF.maxHp).toBe(260);
    expect(BOSS_DEF.phase2Threshold).toBe(0.5);
    expect(BOSS_DEF.enragedSpeedMultiplier).toBe(1.4);
    expect(BOSS_DEF.enragedCooldownMultiplier).toBe(0.75);
    expect(BOSS_DEF.staggerDuration).toBe(0.75);
    expect(BOSS_DEF.embers).toBe(100);
    expect(BOSS_DEF.slam.windup).toBe(0.7);
    expect(BOSS_DEF.slam.damage).toBe(18);
    expect(BOSS_DEF.slam.radius).toBe(3.2);
    expect(BOSS_DEF.fan.windup).toBe(0.6);
    expect(BOSS_DEF.fan.damage).toBe(12);
    expect(BOSS_DEF.fan.countPhase1).toBe(5);
    expect(BOSS_DEF.fan.countPhase2).toBe(7);
    expect(BOSS_DEF.fan.halfSpreadDeg).toBe(50);
    expect(BOSS_DEF.fan.projectileSpeed).toBe(5.0);
    expect(BOSS_DEF.ring.windup).toBe(0.65);
    expect(BOSS_DEF.ring.damage).toBe(10);
    expect(BOSS_DEF.ring.count).toBe(12);
    expect(BOSS_DEF.ring.projectileSpeed).toBe(4.2);
    expect(BOSS_DEF.attackCooldown).toBe(1.0);
  });

  it('六个普通房模板数据完整，敌人数量 2/3/3/4/4/5 且混编三类敌人', () => {
    expect(NORMAL_ROOM_COUNT).toBe(6);
    expect(BOSS_ROOM_INDEX).toBe(6);
    expect(TOTAL_ROOMS).toBe(7);
    expect(ROOM_TEMPLATES.length).toBe(6);
    expect(ROOM_NAMES.length).toBe(7);
    expect(new Set(ROOM_NAMES).size).toBe(7);
    const expectedCounts = [2, 3, 3, 4, 4, 5];
    const expectedNames = ['余烬前厅', '灰烬回廊', '霜蚀井庭', '铁卫回环', '风蚀残垣', '熔炉前庭'];
    const allKinds = new Set<EnemyKind>();
    for (let i = 0; i < ROOM_TEMPLATES.length; i++) {
      const t = ROOM_TEMPLATES[i];
      if (!t) throw new Error(`missing template ${i}`);
      expect(t.index).toBe(i);
      expect(t.isBoss).toBe(false);
      expect(t.name).toBe(expectedNames[i]);
      expect(t.name).toBe(ROOM_NAMES[i]);
      expect(t.id.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(4);
      expect(t.enemies.length).toBe(expectedCounts[i]);
      expect(t.enemies.length).toBeLessThanOrEqual(MAX_ACTIVE_ENEMIES);
      expect(t.enemies).toContain('stalker');
      for (const kind of t.enemies) {
        expect(['stalker', 'cinder', 'warden']).toContain(kind);
        allKinds.add(kind);
      }
      expect(t.pillars.length).toBeGreaterThanOrEqual(2);
      for (const o of t.pillars) {
        expect(o.r).toBeGreaterThan(0);
        expect(Math.abs(o.x) + o.r).toBeLessThanOrEqual(ARENA.halfSize);
        expect(Math.abs(o.z) + o.r).toBeLessThanOrEqual(ARENA.halfSize);
        // 柱子不能压在玩家出生点
        expect(Math.hypot(o.x - PLAYER_SPAWN.x, o.z - PLAYER_SPAWN.z)).toBeGreaterThan(o.r + 0.45 + 0.5);
      }
    }
    expect([...allKinds].sort()).toEqual(['cinder', 'stalker', 'warden']);
    expect(ROOM_TEMPLATES[1]?.enemies).toContain('cinder');
    expect(ROOM_TEMPLATES[2]?.enemies).toContain('warden');
    expect(ROOM_TEMPLATES[5]?.enemies.filter((k) => k === 'cinder').length).toBe(2);
  });

  it('Boss 房模板与场地/出生点常量', () => {
    expect(BOSS_ROOM_TEMPLATE.isBoss).toBe(true);
    expect(BOSS_ROOM_TEMPLATE.index).toBe(BOSS_ROOM_INDEX);
    expect(BOSS_ROOM_TEMPLATE.name).toBe(ROOM_NAMES[6]);
    expect([...BOSS_ROOM_TEMPLATE.enemies]).toEqual(['boss']);
    expect(BOSS_ROOM_TEMPLATE.pillars.length).toBeGreaterThanOrEqual(2);
    for (const o of BOSS_ROOM_TEMPLATE.pillars) {
      expect(Math.abs(o.x) + o.r).toBeLessThanOrEqual(ARENA.halfSize);
      expect(Math.abs(o.z) + o.r).toBeLessThanOrEqual(ARENA.halfSize);
      expect(Math.hypot(o.x - PLAYER_SPAWN.x, o.z - PLAYER_SPAWN.z)).toBeGreaterThan(o.r + 0.45 + 0.5);
    }
    expect(ARENA).toEqual({ halfSize: 9, minX: -9, maxX: 9, minZ: -9, maxZ: 9, width: 18, depth: 18 });
    expect(PLAYER_SPAWN).toEqual({ x: 0, z: 6, yaw: Math.PI });
    expect(Math.sin(PLAYER_SPAWN.yaw)).toBeCloseTo(0, 9);
    expect(Math.cos(PLAYER_SPAWN.yaw)).toBeCloseTo(-1, 9); // 面向 -z，朝场地中心
    expect(BOSS_SPAWN.x).toBe(0);
    expect(BOSS_SPAWN.z).toBeLessThan(0);
    expect(MAX_DT).toBe(0.05);
    expect(MAX_ACTIVE_ENEMIES).toBe(6);
    expect(MAX_PROJECTILES).toBe(60);
    expect(MAX_EFFECTS).toBe(64);
    expect(MAX_EVENTS).toBe(256);
    expect(ROOM_ADVANCE_HEAL_RATIO).toBe(0.15);
    expect(ANGLE_EPSILON).toBe(1e-9);
  });
});

/* ------------------------------------------------------------------ */
/* 3. 房间生成 / 奖励三选一                                              */
/* ------------------------------------------------------------------ */

describe('房间生成与奖励三选一', () => {
  it('generateRoomPlan：同 seed 同房号结果恒同（JSON 深比较）且不受调用顺序影响', () => {
    const a0 = generateRoomPlan('plan-seed', 0);
    const a1 = generateRoomPlan('plan-seed', 1);
    const b0 = generateRoomPlan('plan-seed', 0);
    expect(snapshot(a0)).toBe(snapshot(b0));
    expect(a0.obstacles).not.toBe(b0.obstacles);
    expect(snapshot(a0)).not.toBe(snapshot(a1));
    expect(snapshot(generateRoomPlan('plan-seed', 2))).toBe(snapshot(generateRoomPlan('plan-seed', 2)));
    // 首尾空白等价
    expect(snapshot(generateRoomPlan('  plan-seed  ', 0))).toBe(snapshot(a0));
  });

  it('generateRoomPlan：每房结构完整，障碍/敌人出生点合法且避开玩家出生点', () => {
    for (const seed of ['plan-seed', 'another-seed', 'zzz', '']) {
      for (let room = 0; room < TOTAL_ROOMS; room++) {
        const plan = generateRoomPlan(seed, room);
        const template = room === BOSS_ROOM_INDEX ? BOSS_ROOM_TEMPLATE : ROOM_TEMPLATES[room];
        if (!template) throw new Error(`missing template ${room}`);
        expect(plan.index).toBe(room);
        expect(plan.name).toBe(template.name);
        expect(plan.isBoss).toBe(template.isBoss);
        expect(plan.obstacles.length).toBe(template.pillars.length);
        expect(plan.spawns.length).toBe(template.enemies.length);
        expect(plan.spawns.map((s) => s.kind)).toEqual([...template.enemies]);
        for (const o of plan.obstacles) {
          expect(Number.isFinite(o.x) && Number.isFinite(o.z) && Number.isFinite(o.r)).toBe(true);
          expect(o.r).toBeGreaterThan(0);
          // 柱子在场地内留有空间
          expect(Math.abs(o.x) + o.r).toBeLessThanOrEqual(ARENA.halfSize - 0.5);
          expect(Math.abs(o.z) + o.r).toBeLessThanOrEqual(ARENA.halfSize - 0.5);
          // 不压玩家出生点
          expect(Math.hypot(o.x - PLAYER_SPAWN.x, o.z - PLAYER_SPAWN.z)).toBeGreaterThan(o.r + 0.45 + 0.5);
        }
        for (const s of plan.spawns) {
          // 出生点可站立（在场地内、不压障碍）
          expect(isWalkableInArena(s.x, s.z, 0.45, plan.obstacles, ARENA.halfSize)).toBe(true);
          // 出生点不压玩家出生点
          expect(Math.hypot(s.x - PLAYER_SPAWN.x, s.z - PLAYER_SPAWN.z)).toBeGreaterThan(0.45 + 0.45 + 1.0);
          // 朝向指向玩家出生点
          const wantYaw = Math.atan2(PLAYER_SPAWN.x - s.x, PLAYER_SPAWN.z - s.z);
          expect(s.yaw).toBeCloseTo(wantYaw, 9);
          for (const o of plan.obstacles) {
            expect(Math.hypot(s.x - o.x, s.z - o.z)).toBeGreaterThan(o.r + 0.45 + 0.4);
          }
        }
        // 敌人出生点彼此不重叠
        for (let i = 0; i < plan.spawns.length; i++) {
          for (let j = i + 1; j < plan.spawns.length; j++) {
            const p1 = plan.spawns[i];
            const p2 = plan.spawns[j];
            if (!p1 || !p2) continue;
            expect(Math.hypot(p1.x - p2.x, p1.z - p2.z)).toBeGreaterThan(0.9);
          }
        }
      }
    }
  });

  it('drawRewardOptions：3 个互不相同的合法升级，无放回，可重复调用且不改入参', () => {
    const upgrades = createEmptyUpgrades();
    const before = snapshot(upgrades);
    const first = drawRewardOptions('reward-seed', 0, upgrades);
    const second = drawRewardOptions('reward-seed', 0, upgrades);
    expect(first).toEqual(second);
    expect(first.length).toBe(3);
    expect(new Set(first).size).toBe(3);
    for (const id of first) {
      expect(UPGRADE_IDS).toContain(id);
      expect(upgrades[id]).toBe(0);
    }
    expect(snapshot(upgrades)).toBe(before);
    expect(first.every((id) => (upgrades[id] ?? 0) < 2)).toBe(true);
  });

  it('drawRewardOptions：达 maxStacks 的升级不再出现；不足 3 个时只返回剩余数量', () => {
    const upgrades = createEmptyUpgrades();
    for (const id of UPGRADE_IDS) upgrades[id] = 2;
    expect(drawRewardOptions('s', 0, upgrades)).toEqual([]);

    upgrades.ember_edge = 1;
    expect(drawRewardOptions('s', 0, upgrades)).toEqual(['ember_edge']);

    upgrades.ember_edge = 2;
    upgrades.gale_crit = 0;
    upgrades.frost_prison = 1;
    const two = drawRewardOptions('s', 3, upgrades);
    expect([...two].sort()).toEqual(['frost_prison', 'gale_crit']);

    upgrades.gale_crit = 2;
    expect(drawRewardOptions('s', 4, upgrades)).toEqual(['frost_prison']);

    upgrades.frost_prison = 2;
    upgrades.ember_nova = 0;
    upgrades.frost_burst = 1;
    upgrades.gale_echo = 0;
    const three = drawRewardOptions('s', 5, upgrades);
    expect([...three].sort()).toEqual(['ember_nova', 'frost_burst', 'gale_echo']);
    expect(new Set(three).size).toBe(3);
  });

  it('清空普通房 → reward：选项确定且排除已满层升级；重复清房不改变选项', () => {
    const a = new RunEngine('reward-determinism');
    const b = new RunEngine('reward-determinism');
    a.debugKillAllEnemies();
    b.debugKillAllEnemies();
    expect(a.state.phase).toBe('reward');
    expect(a.state.rewardOptions.length).toBe(3);
    expect(new Set(a.state.rewardOptions).size).toBe(3);
    expect(a.state.rewardOptions).toEqual(b.state.rewardOptions);
    const again = drawRewardOptions('reward-determinism', 0, createEmptyUpgrades());
    expect(a.state.rewardOptions).toEqual(again);
    // 外部重复调用 drawRewardOptions 不影响引擎状态的选项
    expect(drawRewardOptions('reward-determinism', 0, a.state.upgrades)).toEqual(a.state.rewardOptions);
    expect(a.state.rewardOptions).toEqual(b.state.rewardOptions);

    // gale_crit 满 2 层后（第 3 间房的奖励，roomIndex=2）不再出现
    const engine = engineWithUpgrades(['gale_crit', 'gale_crit'], { combatRng: NO_CRIT });
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.roomIndex).toBe(2);
    expect(engine.state.upgrades.gale_crit).toBe(2);
    expect(engine.state.player.critChance).toBeCloseTo(0.25, 9);
    expect(engine.state.rewardOptions.length).toBe(3);
    expect(engine.state.rewardOptions).not.toContain('gale_crit');
    expect(new Set(engine.state.rewardOptions).size).toBe(3);
    for (const id of engine.state.rewardOptions) {
      expect(engine.state.upgrades[id]).toBeLessThan(2);
    }

    // 选完升级进入 3 号房并继续清空后（roomIndex=3，reward）仍不出现
    expect(engine.chooseUpgrade(0)).toBe(true);
    engine.debugKillAllEnemies();
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.roomIndex).toBe(3);
    expect(engine.state.rewardOptions).not.toContain('gale_crit');
    expect(engine.state.rewardOptions.length).toBe(3);
  });

  it('rewardOptions 仅在 reward 阶段非空', () => {
    const engine = new RunEngine('reward-empty');
    expect(engine.state.rewardOptions).toEqual([]);
    engine.debugKillAllEnemies();
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.rewardOptions.length).toBe(3);
    expect(engine.chooseUpgrade(0)).toBe(true);
    expect(engine.state.phase).toBe('combat');
    expect(engine.state.rewardOptions).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 4. 移动 / 转向 / 边界 / isWalkable                                    */
/* ------------------------------------------------------------------ */

describe('玩家移动、转向与碰撞边界', () => {
  it('移动方向相对 yaw：右移、前移、后退与对角归一化（不斜向加速）', () => {
    // 前进：yaw=π 时 forward=(0,-1) → z 减小，0.5s 走 2.1m
    const fwd = new RunEngine('move-fwd');
    parkAll(fwd);
    advance(fwd, 0.5, { moveZ: 1 });
    expect(fwd.state.player.x).toBeCloseTo(0, 9);
    expect(fwd.state.player.z).toBeCloseTo(6 - 2.1, 6);

    // 后退
    const back = new RunEngine('move-back');
    parkAll(back);
    advance(back, 0.5, { moveZ: -1 });
    expect(back.state.player.z).toBeCloseTo(6 + 2.1, 6);

    // 右移：yaw=π 时 right=(cos yaw, -sin yaw)=(-1, 0) → 世界 -x
    const right = new RunEngine('move-right');
    parkAll(right);
    advance(right, 0.5, { moveX: 1 });
    expect(right.state.player.x).toBeCloseTo(-2.1, 6);
    expect(right.state.player.z).toBeCloseTo(6, 9);

    // 斜向：(moveX=1, moveZ=1) 归一化 → 总位移仍为 2.1m，方向 (-√2/2, -√2/2)
    const diag = new RunEngine('move-diag');
    parkAll(diag);
    advance(diag, 0.5, { moveX: 1, moveZ: 1 });
    const p = diag.state.player;
    expect(Math.hypot(p.x, p.z - 6)).toBeCloseTo(2.1, 6);
    expect(p.x).toBeCloseTo(-Math.SQRT1_2 * 2.1, 6);
    expect(p.z).toBeCloseTo(6 - Math.SQRT1_2 * 2.1, 6);

    // 超长输入被钳到单位长度：moveX=5 与 moveX=1 结果相同
    const huge = new RunEngine('move-huge');
    parkAll(huge);
    advance(huge, 0.5, { moveX: 5, moveZ: 5 });
    expect(huge.state.player.x).toBeCloseTo(diag.state.player.x, 6);
    expect(huge.state.player.z).toBeCloseTo(diag.state.player.z, 6);

    // 未超长的输入不放大：moveX=0.2 → 0.2 × 4.2 × 0.5 = 0.42
    const small = new RunEngine('move-small');
    parkAll(small);
    advance(small, 0.5, { moveX: 0.2 });
    expect(small.state.player.x).toBeCloseTo(-0.42, 6);
  });

  it('turn 是每帧 yaw 增量（弧度），yaw 归一化到 (-π, π]；setYaw 直接设置并归一化', () => {
    const engine = new RunEngine('turn-seed');
    parkAll(engine);
    expect(engine.state.player.yaw).toBeCloseTo(Math.PI, 9);
    advance(engine, 0.25, { turn: 1 }); // 5 帧 × 0.05s × 1 rad/s = 0.25
    expect(engine.state.player.yaw).toBeCloseTo(-Math.PI + 0.25, 6);
    advance(engine, 0.25, { turn: -1 });
    expect(engine.state.player.yaw).toBeCloseTo(Math.PI, 6);

    engine.setYaw(3 * Math.PI + 0.5);
    expect(engine.state.player.yaw).toBeCloseTo(0.5 - Math.PI, 6);
    engine.setYaw(-Math.PI);
    expect(engine.state.player.yaw).toBeCloseTo(Math.PI, 6);
    engine.setYaw(0.25);
    expect(engine.state.player.yaw).toBeCloseTo(0.25, 9);
    engine.setYaw(Number.NaN);
    expect(engine.state.player.yaw).toBeCloseTo(0.25, 9);
    engine.setYaw(Number.POSITIVE_INFINITY);
    expect(engine.state.player.yaw).toBeCloseTo(0.25, 9);

    // turn 与 yaw 是每帧增量：持续转向 1 秒绕 1 rad
    const e2 = new RunEngine('turn-seed-2');
    parkAll(e2);
    advance(e2, 1.0, { turn: 0.5 }, 0.05); // 20 帧 × 0.025 = 0.5 rad
    expect(e2.state.player.yaw).toBeCloseTo(-Math.PI + 0.5, 6);
  });

  it('格挡时移动速度减半', () => {
    const blocked = new RunEngine('move-block');
    parkAll(blocked);
    advance(blocked, 0.5, { moveX: 1, block: true });
    expect(blocked.state.player.x).toBeCloseTo(-1.05, 6);
    expect(blocked.state.player.z).toBeCloseTo(6, 9);
    expect(blocked.state.player.blocking).toBe(true);
    expect(blocked.state.player.moveSpeed).toBe(4.2);

    const free = new RunEngine('move-block');
    parkAll(free);
    advance(free, 0.5, { moveX: 1, block: false });
    expect(free.state.player.x).toBeCloseTo(-2.1, 6);
  });

  it('场地边界：钳制在 [-9+radius, 9-radius] 内，不越界', () => {
    const engine = new RunEngine('bounds-seed');
    parkAll(engine);
    const r = engine.state.player.radius;
    advance(engine, 2.0, { moveZ: -1 }); // 向 +z 后退到墙边
    expect(engine.state.player.z).toBeCloseTo(9 - r, 6);
    expect(engine.state.player.x).toBeCloseTo(0, 9);
    advance(engine, 3.0, { moveX: 1 }); // 向右（世界 -x）到墙边
    expect(engine.state.player.x).toBeCloseTo(-(9 - r), 6);
    expect(engine.state.player.z).toBeLessThanOrEqual(9 - r + 1e-9);
    for (let i = 0; i < 80; i++) {
      engine.update(0.05, inp({ moveX: 1, moveZ: 1, turn: 1 }));
      const p = engine.state.player;
      expect(Math.abs(p.x)).toBeLessThanOrEqual(9 - r + 1e-9);
      expect(Math.abs(p.z)).toBeLessThanOrEqual(9 - r + 1e-9);
    }
  });

  it('移动不能穿过圆形障碍：被柱子挡在表面外侧', () => {
    const engine = new RunEngine('obstacle-seed');
    parkAll(engine);
    engine.state.room.obstacles.push({ x: 0, z: 4.0, r: 1.0 });
    advance(engine, 1.0, { moveZ: 1 });
    const p = engine.state.player;
    expect(p.x).toBeCloseTo(0, 6);
    expect(p.z).toBeCloseTo(4.0 + 1.0 + p.radius, 4);
    expect(Math.hypot(p.x - 0, p.z - 4.0)).toBeGreaterThanOrEqual(1.0 + p.radius - 1e-6);
  });

  it('resolveCirclePosition：把圆心推出障碍并钳回场地', () => {
    const obstacles = [{ x: 2, z: 0, r: 1.5 }];
    // 圆心在柱子内 → 推出到 r + radius 的圆周上
    const a = resolveCirclePosition(1.5, 0, 0.45, obstacles, 9);
    expect(a.x).toBeCloseTo(2 - (1.5 + 0.45), 9);
    expect(a.z).toBeCloseTo(0, 9);
    expect(Math.hypot(a.x - 2, a.z - 0)).toBeGreaterThanOrEqual(1.5 + 0.45 - 1e-9);
    // 在柱子外 → 原样返回
    const b = resolveCirclePosition(2, 5, 0.45, obstacles, 9);
    expect(b.x).toBeCloseTo(2, 9);
    expect(b.z).toBeCloseTo(5, 9);
    // 出界 → 钳回
    const c = resolveCirclePosition(12, -12, 0.45, [], 9);
    expect(c.x).toBeCloseTo(8.55, 9);
    expect(c.z).toBeCloseTo(-8.55, 9);
    // 既不修改入参数组
    expect(obstacles.length).toBe(1);
    expect(obstacles[0]).toEqual({ x: 2, z: 0, r: 1.5 });
  });

  it('dt 钳制到 MAX_DT；非法 dt / 非有限输入被安全忽略', () => {
    const engine = new RunEngine('dt-seed');
    parkAll(engine);
    engine.update(1.0, inp({ moveZ: 1 })); // 被钳成 0.05s
    expect(engine.state.stats.elapsed).toBeCloseTo(0.05, 9);
    expect(engine.state.player.z).toBeCloseTo(6 - 4.2 * 0.05, 9);

    const before = snapshot({ ...engine.state, events: [] });
    engine.update(0, inp({ moveZ: 1 }));
    engine.update(-0.1, inp({ moveZ: 1 }));
    engine.update(Number.NaN, inp({ moveZ: 1 }));
    expect(snapshot({ ...engine.state, events: [] })).toBe(before);

    // 非有限输入字段按 0 处理：不移动、不转向、不出手，玩家状态不变（elapsed 仍推进）
    const playerBefore = snapshot(engine.state.player);
    const killsBefore = engine.state.stats.kills;
    engine.update(0.05, { moveX: Number.NaN, moveZ: Number.NaN, turn: Number.NaN, attack: false, block: false, skill: false });
    expect(snapshot(engine.state.player)).toBe(playerBefore);
    expect(Number.isFinite(engine.state.player.x)).toBe(true);
    expect(Number.isFinite(engine.state.player.yaw)).toBe(true);
    expect(engine.state.stats.kills).toBe(killsBefore);

    // 分段等效：两个 0.05s 帧 = 一次被钳制后的 0.1s 调用
    const a = new RunEngine('dt-seed-2');
    parkAll(a);
    a.update(0.05, inp({ moveZ: 1 }));
    a.update(0.05, inp({ moveZ: 1 }));
    const b = new RunEngine('dt-seed-2');
    parkAll(b);
    b.update(0.1, inp({ moveZ: 1 }));
    b.update(0.05, inp({ moveZ: 1 }));
    expect(a.state.player.z).toBeCloseTo(b.state.player.z, 9);
    expect(a.state.stats.elapsed).toBeCloseTo(b.state.stats.elapsed, 9);
  });

  it('isWalkable：边界、障碍、半径参数、非法参数与 includeEnemies', () => {
    const engine = new RunEngine('walk-seed');
    const s = engine.state;
    const r = s.player.radius;
    expect(engine.isWalkable(0, 6)).toBe(true);
    expect(engine.isWalkable(0, 6, r)).toBe(true);
    expect(engine.isWalkable(0, 0)).toBe(true);
    expect(engine.isWalkable(8.5, 0)).toBe(true);
    expect(engine.isWalkable(8.6, 0)).toBe(false); // 8.6 > 9 - 0.45
    expect(engine.isWalkable(9.2, 0)).toBe(false);
    expect(engine.isWalkable(0, -9.2)).toBe(false);
    expect(engine.isWalkable(0, 8.6)).toBe(false);
    expect(engine.isWalkable(8.6, 8.6, 0.2)).toBe(true);
    expect(engine.isWalkable(9.0, 0, 0.2)).toBe(false);
    // 半径参与边界判定：8.5 + 0.4 = 8.9 ≤ 9；8.5 + 1.0 = 9.5 > 9
    expect(engine.isWalkable(8.5, 0, 0.4)).toBe(true);
    expect(engine.isWalkable(8.5, 0, 1.0)).toBe(false);
    expect(engine.isWalkable(Number.NaN, 0)).toBe(false);
    expect(engine.isWalkable(0, Number.POSITIVE_INFINITY)).toBe(false);

    const o = s.room.obstacles[0];
    if (!o) throw new Error('room 0 should have pillars');
    expect(engine.isWalkable(o.x, o.z)).toBe(false);
    expect(engine.isWalkable(o.x + o.r + r - 0.02, o.z)).toBe(false); // 压进柱子
    expect(engine.isWalkable(o.x + o.r + r + 0.02, o.z)).toBe(true); // 刚好在外侧
    // 半径参数：小半径可贴近柱子
    expect(engine.isWalkable(o.x + o.r + 0.3, o.z, 0.2)).toBe(true);
    expect(engine.isWalkable(o.x + o.r + 0.3, o.z, r)).toBe(false);
    // 非法/负半径按玩家半径处理
    expect(engine.isWalkable(o.x + o.r + 0.3, o.z, -1)).toBe(false);
    expect(engine.isWalkable(o.x + o.r + 0.3, o.z, Number.NaN)).toBe(false);
    expect(engine.isWalkable(0, 6, -1)).toBe(true);
    expect(engine.isWalkable(8.57, 0, -1)).toBe(false);

    // 敌人出生点本身可站立（不含敌人时），但 includeEnemies 后被占据
    const e0 = s.enemies[0];
    if (!e0) throw new Error('room 0 should have enemies');
    expect(engine.isWalkable(e0.x, e0.z, r, false)).toBe(true);
    expect(engine.isWalkable(e0.x, e0.z, r, true)).toBe(false);
    expect(engine.isWalkable(PLAYER_SPAWN.x, PLAYER_SPAWN.z, r, true)).toBe(true);
    // 默认 includeEnemies=false：可传敌人所在点（死亡后即可传送）
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0);
    engine.debugSkipToRoom(6);
    const boss = engine.state.enemies[0];
    if (!boss) throw new Error('boss missing');
    const bx = boss.x;
    const bz = boss.z;
    expect(engine.isWalkable(bx, bz, r, false)).toBe(true);
    expect(engine.isWalkable(bx, bz, r, true)).toBe(false);
    const bossPillar = engine.state.room.obstacles[0];
    if (!bossPillar) throw new Error('boss room should have pillars');
    expect(engine.isWalkable(bossPillar.x, bossPillar.z)).toBe(false);
    // 半径 0（点）可以用在障碍外沿，但不能在圆心
    expect(engine.isWalkable(bossPillar.x, bossPillar.z, 0)).toBe(false);
    expect(engine.isWalkable(bossPillar.x + bossPillar.r + 0.01, bossPillar.z, 0)).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 5. 攻击 / 暴击 / 回响                                                */
/* ------------------------------------------------------------------ */

describe('自动索敌攻击、暴击与回响', () => {
  it('攻击范围内锥内选最近敌人，只结算一个主目标，并发出 attack 事件', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    // 两个目标都在正前方锥内：a 近(1.0m)、b 稍远(2.06m)
    resetEnemy(a, 0, 5.0, 0, 999);
    resetEnemy(b, 1.0, 4.2, 0, 999);
    engine.state.events.length = 0;
    engine.update(0.05, inp({ attack: true }));
    const events = engine.state.events.slice();
    const attacks = ofType(events, 'attack');
    expect(attacks.length).toBe(1);
    expect(attacks[0]?.targetId).toBe(a.id);
    expect(attacks[0]?.x).toBeCloseTo(0, 9);
    expect(attacks[0]?.z).toBeCloseTo(6, 9);
    expect(attacks[0]?.aimedX).toBeCloseTo(0, 9);
    expect(attacks[0]?.aimedZ).toBeCloseTo(-1, 9);
    const hits = ofType(events, 'hit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({
      targetId: a.id,
      enemyKind: 'stalker',
      damage: 14,
      crit: false,
      echo: false,
      source: 'attack',
      killed: false,
    });
    expect(a.hp).toBe(16);
    expect(b.hp).toBe(30);
    expect(engine.state.player.attackCooldown).toBeGreaterThan(0);
  });

  it('75° 半角锥：70° 命中、80° 与背后/超程不命中，且未命中仍进入冷却', () => {
    const place = (angleDeg: number, dist: number): RunEngine => {
      const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
      const [a, b] = engine.state.enemies;
      if (!a || !b) throw new Error('need 2 enemies');
      const rad = (angleDeg * Math.PI) / 180;
      resetEnemy(a, Math.sin(rad) * dist, 6 - Math.cos(rad) * dist, 0, 999);
      resetEnemy(b, 8, -8, 0, 999);
      return engine;
    };
    const attackOnce = (engine: RunEngine): GameEvent[] => {
      engine.update(0.01, inp({ attack: true }));
      return engine.state.events.slice();
    };

    // 70° @ 2m → 命中
    const hit70 = place(70, 2);
    const ev70 = attackOnce(hit70);
    expect(ofType(ev70, 'hit').map((h) => h.targetId)).toEqual([hit70.state.enemies[0]?.id]);
    expect(hit70.state.enemies[0]?.hp).toBe(16);

    // 80° @ 2m → 空挥（仍发 attack 事件且进入冷却）
    const miss80 = place(80, 2);
    const ev80 = attackOnce(miss80);
    expect(ofType(ev80, 'attack').length).toBe(1);
    expect(ofType(ev80, 'attack')[0]?.targetId).toBeNull();
    expect(ofType(ev80, 'hit').length).toBe(0);
    expect(miss80.state.enemies[0]?.hp).toBe(30);
    expect(miss80.state.player.attackCooldown).toBeGreaterThan(0);

    // 180°（背后）@ 1m → 不命中
    const back = place(180, 1);
    expect(ofType(attackOnce(back), 'hit').length).toBe(0);
    expect(back.state.enemies[0]?.hp).toBe(30);

    // 2.9m 命中（≤ 3.0）
    const near = place(0, 2.9);
    expect(ofType(attackOnce(near), 'hit').length).toBe(1);
    expect(near.state.enemies[0]?.hp).toBe(16);

    // 3.1m 超程 → 不命中
    const far = place(0, 3.1);
    expect(ofType(attackOnce(far), 'hit').length).toBe(0);
    expect(far.state.enemies[0]?.hp).toBe(30);

    // 恰在 3.0m 边界 → 命中
    const edge = place(0, 3.0);
    expect(ofType(attackOnce(edge), 'hit').length).toBe(1);
  });

  it('attackDirX/attackDirZ 覆盖索敌方向（不改变 yaw）；零向量回退到朝向', () => {
    const make = (): RunEngine => {
      const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
      const [a, b] = engine.state.enemies;
      if (!a || !b) throw new Error('need 2 enemies');
      // 右前方 (1.2, 0.8) 相对玩家：(1.2, 6.8)
      resetEnemy(a, 1.2, 6.8, 0, 999);
      resetEnemy(b, 8, -8, 0, 999);
      return engine;
    };

    // 正面朝向 yaw=π（-z），(1.2, 0.8) 在背后 → 默认不命中
    const plain = make();
    plain.update(0.01, inp({ attack: true }));
    expect(ofType(plain.state.events, 'hit').length).toBe(0);

    // 传入 attackDir=(1,1) → 命中；yaw 不变、aimedX/Z 为归一化后的方向
    const directed = make();
    directed.update(0.01, inp({ attack: true, attackDirX: 1, attackDirZ: 1 }));
    const ev = directed.state.events.slice();
    const attacks = ofType(ev, 'attack');
    expect(attacks.length).toBe(1);
    expect(attacks[0]?.yaw).toBeCloseTo(Math.PI, 9);
    expect(attacks[0]?.aimedX).toBeCloseTo(Math.SQRT1_2, 6);
    expect(attacks[0]?.aimedZ).toBeCloseTo(Math.SQRT1_2, 6);
    expect(ofType(ev, 'hit').length).toBe(1);
    expect(directed.state.enemies[0]?.hp).toBe(16);
    expect(directed.state.player.yaw).toBeCloseTo(Math.PI, 9);

    // 只传一个分量 / 零向量 → 回退到朝向（不命中）
    const zero = make();
    zero.update(0.01, inp({ attack: true, attackDirX: 0, attackDirZ: 0 }));
    expect(ofType(zero.state.events, 'attack')[0]?.targetId).toBeNull();
    expect(ofType(zero.state.events, 'hit').length).toBe(0);

    const partial = make();
    partial.update(0.01, inp({ attack: true, attackDirX: 1 }));
    expect(ofType(partial.state.events, 'attack')[0]?.targetId).toBeNull();
    expect(ofType(partial.state.events, 'hit').length).toBe(0);

    // 非有限分量 → 回退到朝向
    const nan = make();
    nan.update(0.01, inp({ attack: true, attackDirX: Number.NaN, attackDirZ: 1 }));
    expect(ofType(nan.state.events, 'hit').length).toBe(0);
  });

  it('攻击冷却 0.55s：按住攻击约每 0.60s 出手一次（帧步长 0.05s），2 秒 4 次命中', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    placeBoss(engine, 0, 4.8, 0, 999);
    const events: GameEvent[] = [];
    const hitFrames: number[] = [];
    for (let f = 0; f < 40; f++) {
      engine.update(0.05, inp({ attack: true }));
      for (const ev of engine.state.events) {
        events.push(ev);
        if (ev.type === 'hit') hitFrames.push(f);
      }
    }
    const hits = ofType(events, 'hit');
    expect(hits.length).toBe(4);
    expect(hits.every((h) => h.damage === 14 && h.crit === false && h.source === 'attack')).toBe(true);
    expect(hitFrames).toEqual([0, 12, 24, 36]);
    for (let i = 1; i < hitFrames.length; i++) {
      expect((hitFrames[i] as number) - (hitFrames[i - 1] as number)).toBeGreaterThanOrEqual(11);
    }
    expect(engine.state.player.attackCooldownMax).toBeCloseTo(0.55, 9);
    // 第 36 帧出手后冷却重置为 0.55，再过 3 帧（0.15s）剩余 0.40
    expect(engine.state.player.attackCooldown).toBeCloseTo(0.4, 9);
    expect(engine.state.enemies[0]?.hp).toBe(260 - 56);
  });

  it('gale_dance：1 层冷却 ×0.85（帧距 10）、2 层 ×0.85²（帧距 8），输出确实变快', () => {
    const hitsIn = (levels: number): number[] => {
      const ids: UpgradeId[] = levels === 1 ? ['gale_dance'] : levels === 2 ? ['gale_dance', 'gale_dance'] : [];
      const engine = bossEngine(ids, { combatRng: NO_CRIT });
      engine.debugSetInvincible(true);
      placeBoss(engine, 0, 4.8, 0, 999);
      const frames: number[] = [];
      for (let f = 0; f < 40; f++) {
        engine.update(0.05, inp({ attack: true }));
        if (engine.state.events.some((e) => e.type === 'hit')) frames.push(f);
      }
      return frames;
    };
    expect(hitsIn(0)).toEqual([0, 12, 24, 36]);

    const one = hitsIn(1);
    expect(one).toEqual([0, 10, 20, 30]);
    const e1 = engineWithUpgrades(['gale_dance'], { combatRng: NO_CRIT });
    expect(e1.state.player.attackCooldownMax).toBeCloseTo(0.55 * 0.85, 9);

    const two = hitsIn(2);
    expect(two).toEqual([0, 8, 16, 24, 32]);
    const e2 = engineWithUpgrades(['gale_dance', 'gale_dance'], { combatRng: NO_CRIT });
    expect(e2.state.player.attackCooldownMax).toBeCloseTo(0.55 * 0.85 * 0.85, 9);
    expect(e2.state.upgrades.gale_dance).toBe(2);
  });

  it('基础暴击率 5% / 暴击倍率 2.0：0.04 暴击、0.06 不暴击', () => {
    const critAt = (t: number): { damage: number; critEvents: number; hp: number } => {
      const engine = bossEngine([], { combatRng: thresholdRng(t) });
      engine.debugSetInvincible(true);
      placeBoss(engine, 0, 4.8, 0, 999);
      engine.update(0.02, inp({ attack: true }));
      const ev = engine.state.events.slice();
      const hits = ofType(ev, 'hit');
      return {
        damage: hits[0]?.damage ?? -1,
        critEvents: ofType(ev, 'crit').length,
        hp: engine.state.enemies[0]?.hp ?? -1,
      };
    };
    expect(critAt(0.04)).toEqual({ damage: 28, critEvents: 1, hp: 232 });
    expect(critAt(0.0499)).toEqual({ damage: 28, critEvents: 1, hp: 232 });
    expect(critAt(0.06)).toEqual({ damage: 14, critEvents: 0, hp: 246 });
    expect(critAt(0.99)).toEqual({ damage: 14, critEvents: 0, hp: 246 });
  });

  it('gale_crit：每层暴击率 +10%（阈值 0.14 暴击 / 0.16 不暴击）', () => {
    const critAt = (ids: UpgradeId[], t: number): { crit: boolean; damage: number; chance: number } => {
      const engine = bossEngine(ids, { combatRng: thresholdRng(t) });
      engine.debugSetInvincible(true);
      placeBoss(engine, 0, 4.8, 0, 999);
      engine.update(0.02, inp({ attack: true }));
      const hit = ofType(engine.state.events, 'hit')[0];
      return { crit: hit?.crit ?? false, damage: hit?.damage ?? -1, chance: engine.state.player.critChance };
    };
    expect(critAt(['gale_crit'], 0.14)).toEqual({ crit: true, damage: 28, chance: 0.15 });
    expect(critAt(['gale_crit'], 0.16)).toEqual({ crit: false, damage: 14, chance: 0.15 });
    expect(critAt(['gale_crit', 'gale_crit'], 0.24)).toEqual({ crit: true, damage: 28, chance: 0.25 });
    expect(critAt(['gale_crit', 'gale_crit'], 0.26)).toEqual({ crit: false, damage: 14, chance: 0.25 });
    const e = engineWithUpgrades(['gale_crit', 'gale_crit']);
    expect(e.state.player.critChance).toBeCloseTo(0.25, 9);
    expect(e.state.player.critMultiplier).toBe(2.0);
  });

  it('gale_echo：25%×层数概率追加 60% 伤害；未触发不追加；已满 2 层上限', () => {
    const attackWith = (ids: UpgradeId[], t: number): { damages: number[]; crits: boolean[]; echoes: boolean[]; sources: string[]; hp: number; critEvents: number } => {
      const engine = bossEngine(ids, { combatRng: thresholdRng(t) });
      engine.debugSetInvincible(true);
      placeBoss(engine, 0, 4.8, 0, 999);
      engine.update(0.02, inp({ attack: true }));
      const ev = engine.state.events.slice();
      const hits = ofType(ev, 'hit');
      return {
        damages: hits.map((h) => h.damage),
        crits: hits.map((h) => h.crit),
        echoes: hits.map((h) => h.echo),
        sources: hits.map((h) => h.source),
        hp: engine.state.enemies[0]?.hp ?? -1,
        critEvents: ofType(ev, 'crit').length,
      };
    };

    // 1 层：阈值 0.20 < 0.25 → 触发；主击 14 不暴击 + 追加 8.4（非暴击、不再递归）
    const proc = attackWith(['gale_echo'], 0.2);
    expect(proc.damages).toEqual([14, 8.4]);
    expect(proc.crits).toEqual([false, false]);
    expect(proc.echoes).toEqual([false, true]);
    expect(proc.sources).toEqual(['attack', 'echo']);
    expect(proc.critEvents).toBe(0);
    expect(proc.hp).toBeCloseTo(260 - 22.4, 6);

    // 阈值 0.30 ≥ 0.25 → 不触发
    const noProc = attackWith(['gale_echo'], 0.3);
    expect(noProc.damages).toEqual([14]);
    expect(noProc.sources).toEqual(['attack']);
    expect(noProc.hp).toBe(246);

    // 2 层：概率 0.5 → 阈值 0.49 触发、0.51 不触发
    const two = attackWith(['gale_echo', 'gale_echo'], 0.49);
    expect(two.damages).toEqual([14, 8.4]);
    expect(two.echoes).toEqual([false, true]);
    const twoNo = attackWith(['gale_echo', 'gale_echo'], 0.51);
    expect(twoNo.damages).toEqual([14]);
  });

  it('回响追加伤害不参与暴击（恒定 60% 主伤害）；主击暴击时为 0.6×28=16.8', () => {
    const engine = bossEngine(['gale_echo'], { combatRng: ALWAYS });
    engine.debugSetInvincible(true);
    placeBoss(engine, 0, 4.8, 0, 999);
    engine.update(0.02, inp({ attack: true }));
    const ev = engine.state.events.slice();
    const hits = ofType(ev, 'hit');
    expect(hits.length).toBe(2);
    expect(hits[0]).toMatchObject({ damage: 28, crit: true, echo: false, source: 'attack', killed: false });
    expect(hits[1]).toMatchObject({ damage: 16.8, crit: false, echo: true, source: 'echo', killed: false });
    expect(ofType(ev, 'crit').length).toBe(1);
    expect(ofType(ev, 'crit')[0]?.damage).toBe(28);
    expect(engine.state.enemies[0]?.hp).toBeCloseTo(260 - 44.8, 6);
    // 回响不再触发新的回响：只有 2 条 hit
    expect(hits.filter((h) => h.source === 'echo').length).toBe(1);
  });

  it('回响不重复触发 on-hit 附魔（烬刃/霜触只结算一次，计数只 +1）', () => {
    const engine = bossEngine(['ember_edge', 'gale_echo'], { combatRng: ALWAYS });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    engine.update(0.05, inp({ attack: true }));
    const first = engine.state.events.slice();
    const hits = ofType(first, 'hit');
    expect(hits.map((h) => h.source)).toEqual(['attack', 'echo']);
    expect(hits.map((h) => h.damage)).toEqual([28, 16.8]);
    expect(boss.burnStacks).toBe(1); // 只叠 1 层（层数 = 命中时的 ember_edge 层数），回响没有再加
    expect(boss.slowStacks).toBe(0);
    const freezeBefore = engine.state.frostPrison.hits;
    expect(freezeBefore).toBe(0);

    // 之后的灼烧跳伤为 3/秒（不是 6），且不暴击
    const later = advance(engine, 1.0, {});
    const burnHits = ofType(later, 'hit').filter((h) => h.source === 'burn');
    expect(burnHits.length).toBe(1);
    expect(burnHits[0]?.damage).toBe(3);
    expect(burnHits[0]?.crit).toBe(false);
    expect(burnHits[0]?.echo).toBe(false);
  });

  it('回响与烙印叠加：第二次主击 28×1.2=33.6，回响 33.6×0.6=20.16（不回响过增伤）', () => {
    const engine = bossEngine(['ember_edge', 'ember_brand', 'gale_echo'], { combatRng: ALWAYS });
    engine.debugSetInvincible(true);
    placeBoss(engine, 0, 4.8, 0, 999);
    const events = advance(engine, 0.7, { attack: true });
    const hits = ofType(events, 'hit');
    expect(hits.map((h) => h.source)).toEqual(['attack', 'echo', 'attack', 'echo']);
    expect(hits.map((h) => h.damage)).toEqual([28, 16.8, 33.6, 20.16]);
    expect(hits.map((h) => h.crit)).toEqual([true, false, true, false]);
    expect(hits.map((h) => h.echo)).toEqual([false, true, false, true]);
    expect(ofType(events, 'crit').length).toBe(2);
    expect(engine.state.enemies[0]?.burnStacks).toBe(1);
    expect(engine.state.enemies[0]?.hp).toBeCloseTo(260 - 28 - 16.8 - 33.6 - 20.16, 6);
  });

  it('回响在目标被主攻击击杀时不会追加（跳过已死目标）', () => {
    const engine = arenaEngine(['gale_echo'], 0, { combatRng: ALWAYS });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 5.0, 0, 999);
    resetEnemy(b, 1.0, 5.0, 0, 999); // 与 a 相距 1m，都在范围内
    a.hp = 20; // 主击 28 直接击杀
    const killsBefore = engine.state.stats.kills;
    engine.update(0.05, inp({ attack: true }));
    const ev = engine.state.events.slice();
    const hits = ofType(ev, 'hit');
    // 主击必暴击 28 击杀 a → 无 echo 追加（a 已死，也不会打 b）
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ targetId: a.id, damage: 28, crit: true, echo: false, killed: true });
    expect(engine.state.enemies.includes(a)).toBe(false);
    expect(b.hp).toBe(30);
    expect(engine.state.stats.kills).toBe(killsBefore + 1);
  });
});

/* ------------------------------------------------------------------ */
/* 6. 格挡 / 弹反 / 无敌帧 / 受伤                                         */
/* ------------------------------------------------------------------ */

describe('格挡、弹反、无敌帧与受伤', () => {
  it('格挡减伤 70%：stalker 近战 9 → 2.7，并发出 block 与 blocked 的 playerHit 事件', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.7, 0, 0); // 距离 1.3 ≤ 1.7，立即开始预警
    resetEnemy(b, 8, -8, 0, 999);
    const events = advance(engine, 2.1, { block: true });
    const hits = ofType(events, 'playerHit');
    expect(hits.length).toBe(2); // 第 8 帧、第 39 帧（约 0.4s、1.95s）
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      if (!h) throw new Error('missing hit');
      expect(h.damage).toBeCloseTo(2.7, 9);
      expect(h.negated).toBeCloseTo(6.3, 9);
      expect(h.blocked).toBe(true);
      expect(h.source).toBe('melee');
      expect(h.sourceId).toBe(a.id);
      // 每跳累积扣血：100 → 97.3 → 94.6
      expect(h.hpAfter).toBeCloseTo(100 - 2.7 * (i + 1), 9);
    }
    const blocks = ofType(events, 'block');
    expect(blocks.length).toBe(2);
    expect(blocks.map((bl) => bl.damage)).toEqual([2.7, 2.7]);
    expect(engine.state.player.hp).toBeCloseTo(100 - 5.4, 9);
    expect(engine.state.player.blocking).toBe(true);
    expect(engine.state.player.blockReduction).toBe(0.7);
    expect(ofType(events, 'parry').length).toBe(0); // 命中发生在弹反窗口结束之后
    expect(ofType(events, 'enemyWindup').length).toBe(2);
  });

  it('不格挡时全额受伤（不开格挡不触发任何减伤）', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.8, 0, 0);
    resetEnemy(b, 8, -8, 0, 999);
    const events = advance(engine, 1.0, {});
    const hits = ofType(events, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({
      damage: 9,
      negated: 0,
      blocked: false,
      hpAfter: 91,
      source: 'melee',
      sourceId: a.id,
    });
    expect(ofType(events, 'block').length).toBe(0);
    expect(ofType(events, 'parry').length).toBe(0);
    expect(engine.state.player.hp).toBe(91);
    expect(engine.state.player.blocking).toBe(false);
    const windups = ofType(events, 'enemyWindup');
    expect(windups.length).toBe(1);
    expect(windups[0]).toMatchObject({ enemyId: a.id, enemyKind: 'stalker', attack: 'melee', duration: 0.4 });
  });

  it('弹反窗口 0.18s 内被近战命中：完全免伤、攻击者硬直 1.5s、发出 parry 事件；硬直期间不能行动', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.8, 0, 0);
    resetEnemy(b, 8, -8, 0, 999);
    const events: GameEvent[] = [];
    // 前 6 帧（0.3s）不按格挡：windup 在第 0 帧开始，0.4s 后（第 8 帧）结算
    for (let f = 0; f < 6; f++) {
      engine.update(0.05, inp({}));
      events.push(...engine.state.events);
    }
    expect(a.state).toBe('windup');
    // windup 在第 0 帧开始（0.4s），第 0 帧不扣减；经过 5 次扣减后剩 0.15s
    expect(a.windupRemaining).toBeCloseTo(0.15, 9);
    expect(ofType(events, 'enemyWindup').length).toBe(1);
    // 第 6 帧按下格挡：窗口 0.18s；第 8 帧结算时窗口还剩 0.08s → 弹反
    for (let f = 0; f < 2; f++) {
      engine.update(0.05, inp({ block: true }));
      events.push(...engine.state.events);
    }
    // 第 3 个格挡帧（总第 8 帧）被命中 → 弹反；parry 特效在此帧生成（ttl 0.35s）
    engine.update(0.05, inp({ block: true }));
    events.push(...engine.state.events);
    expect(engine.state.effects.some((ef) => ef.kind === 'parry')).toBe(true);
    // 弹反当帧：防刷冷却 0.3s 已开始（立刻归零弹反窗口）
    expect(engine.state.player.parryWindowRemaining).toBe(0);
    expect(engine.state.player.parryCooldownRemaining).toBeGreaterThan(0);
    expect(engine.state.player.parryCooldownRemaining).toBeLessThanOrEqual(0.3);
    for (let f = 0; f < 10; f++) {
      engine.update(0.05, inp({ block: true }));
      events.push(...engine.state.events);
    }
    const parries = ofType(events, 'parry');
    expect(parries.length).toBe(1);
    expect(parries[0]).toMatchObject({ projectile: false, enemyKind: 'stalker', sourceId: a.id });
    expect(parries[0]?.x).toBeCloseTo(0, 9);
    expect(parries[0]?.z).toBeCloseTo(6, 9);
    expect(engine.state.player.hp).toBe(100);
    expect(engine.state.player.alive).toBe(true);
    expect(ofType(events, 'playerHit').length).toBe(0);
    expect(ofType(events, 'block').length).toBe(0);
    expect(engine.state.effects.some((ef) => ef.kind === 'parry')).toBe(false); // 0.35s 后特效已过期
    // 硬直 1.5s：第 8 帧弹反时设为 1.5，之后 10 帧（第 9..18 帧）× 0.05 扣减 → 剩 1.0s
    expect(a.state).toBe('stagger');
    expect(a.staggerRemaining).toBeCloseTo(1.0, 6);
    expect(engine.state.player.blocking).toBe(true);
    expect(engine.state.player.parryWindowRemaining).toBe(0);
    // 0.3s 防刷冷却在 10 帧（0.5s）后已结束，重新出现弹反窗口
    expect(engine.state.player.parryCooldownRemaining).toBe(0);

    // 硬直期间不会开始新攻击；结束后恢复追击并再次攻击（此时未格挡 → 9 伤害）
    const after = advance(engine, 1.5, {});
    const windupsAfter = ofType(after, 'enemyWindup');
    // 硬直约在第 39 帧结束 → 第 39 帧开始新 windup（期间没有别的 windup）
    expect(windupsAfter.length).toBe(1);
    expect(windupsAfter[0]?.enemyId).toBe(a.id);
    const hitsAfter = ofType(after, 'playerHit');
    expect(hitsAfter.length).toBe(1);
    expect(hitsAfter[0]?.damage).toBe(9);
    expect(hitsAfter[0]?.blocked).toBe(false);
    expect(engine.state.player.hp).toBe(91);
    expect(a.state).not.toBe('stagger');
  });

  it('弹反窗口过期后不再弹反：晚按格挡只减伤不硬直', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.8, 0, 0);
    resetEnemy(b, 8, -8, 0, 999);
    advance(engine, 0.35, {}); // 第 0..6 帧：windup 剩 0.05
    const events: GameEvent[] = [];
    // 第 7 帧按下格挡（窗口 0.18s），第 8 帧结算时窗口 0.13s → 弹反成功
    engine.update(0.05, inp({ block: true }));
    events.push(...engine.state.events);
    engine.update(0.05, inp({ block: true }));
    events.push(...engine.state.events);
    expect(ofType(events, 'parry').length).toBe(1);
    expect(ofType(events, 'playerHit').length).toBe(0);

    // 换一个引擎验证「窗口过期」：第 3 帧按格挡，第 8 帧结算时窗口已归零 → 格挡减伤
    const late = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [c, d] = late.state.enemies;
    if (!c || !d) throw new Error('need 2 enemies');
    resetEnemy(c, 0, 4.8, 0, 0);
    resetEnemy(d, 8, -8, 0, 999);
    advance(late, 0.15, {}); // 第 0..2 帧
    const ev2 = advance(late, 0.5, { block: true }); // 第 3 帧按下，第 8 帧结算
    expect(ofType(ev2, 'parry').length).toBe(0);
    const hits = ofType(ev2, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]?.blocked).toBe(true);
    expect(hits[0]?.damage).toBeCloseTo(2.7, 9);
    expect(late.state.player.hp).toBeCloseTo(97.3, 9);
    expect(c.state).not.toBe('stagger');
    expect(c.state).not.toBe('frozen');
  });

  it('弹丸可被弹反：弹丸消失、发出 parry(projectile)、发射者硬直；窗口过期则格挡减伤', () => {
    // 弹反
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 8, -8, 0, 999);
    resetEnemy(b, -8, -8, 0, 999);
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 5.5, vz: 3.0, speed: 3.0, remainingLife: 1, maxLife: 1 });
    engine.update(0.05, inp({ block: true }));
    const ev = engine.state.events.slice();
    const parries = ofType(ev, 'parry');
    expect(parries.length).toBe(1);
    expect(parries[0]).toMatchObject({ projectile: true, enemyKind: 'stalker', sourceId: a.id });
    expect(engine.state.projectiles.length).toBe(0);
    expect(engine.state.player.hp).toBe(100);
    expect(ofType(ev, 'playerHit').length).toBe(0);
    expect(engine.state.player.parryCooldownRemaining).toBeCloseTo(0.3, 9);
    expect(engine.state.player.parryWindowRemaining).toBe(0);
    expect(a.state).toBe('stagger');
    expect(a.staggerRemaining).toBeCloseTo(1.5, 9);

    // 窗口过期：弹丸在按下后第 4 帧（0.2s）命中 → 格挡 11×0.3=3.3
    const late = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [c, d] = late.state.enemies;
    if (!c || !d) throw new Error('need 2 enemies');
    resetEnemy(c, 8, -8, 0, 999);
    resetEnemy(d, -8, -8, 0, 999);
    // 与玩家相距 1.15m，速度 2.0 → 第 4 次移动后首次进入命中距离 0.69
    injectProjectile(late, { ownerId: c.id, ownerKind: 'stalker', x: 0, z: 6 - 1.15, vz: 2.0, speed: 2.0, remainingLife: 2, maxLife: 2 });
    const ev2 = advance(late, 0.4, { block: true });
    expect(ofType(ev2, 'parry').length).toBe(0);
    const hits = ofType(ev2, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]?.blocked).toBe(true);
    expect(hits[0]?.damage).toBeCloseTo(3.3, 9);
    expect(hits[0]?.negated).toBeCloseTo(7.7, 9);
    expect(hits[0]?.source).toBe('projectile');
    expect(late.state.player.hp).toBeCloseTo(96.7, 9);
    expect(late.state.projectiles.length).toBe(0);
    expect(c.state).not.toBe('stagger');
  });

  it('弹反成功后 0.3s 内即使重新按下格挡也不能再次弹反（但可格挡减伤）；冷却结束后恢复', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 8, -8, 0, 999);
    resetEnemy(b, -8, -8, 0, 999);
    const all: GameEvent[] = [];
    // 第 0 帧：按下格挡并弹反第一发
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 5.5, vz: 3.0, speed: 3.0 });
    engine.update(0.05, inp({ block: true }));
    all.push(...engine.state.events);
    // 第 1 帧：松开
    engine.update(0.05, inp({ block: false }));
    all.push(...engine.state.events);
    // 第 2 帧：再次按下格挡，但弹反冷却仍 > 0 → 不会开启新的弹反窗口（只能格挡减伤）
    engine.update(0.05, inp({ block: true }));
    all.push(...engine.state.events);
    expect(engine.state.player.parryWindowRemaining).toBe(0);
    expect(engine.state.player.parryCooldownRemaining).toBeCloseTo(0.2, 9);
    expect(engine.state.player.blocking).toBe(true);
    // 第 3 帧：第二发命中 → 不能弹反，走格挡（11 → 3.3）
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 5.4, vz: 3.0, speed: 3.0 });
    engine.update(0.05, inp({ block: true }));
    all.push(...engine.state.events);
    // 第 4、5、6 帧：松开
    for (let f = 0; f < 3; f++) {
      engine.update(0.05, inp({ block: false }));
      all.push(...engine.state.events);
    }
    // 第 7 帧：冷却清零后再次按下，并弹反第三发
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 5.4, vz: 3.0, speed: 3.0 });
    engine.update(0.05, inp({ block: true }));
    all.push(...engine.state.events);

    const parries = ofType(all, 'parry');
    expect(parries.length).toBe(2);
    const hits = ofType(all, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]?.blocked).toBe(true);
    expect(hits[0]?.damage).toBeCloseTo(3.3, 9);
    expect(ofType(all, 'block').length).toBe(1);
    expect(engine.state.player.hp).toBeCloseTo(96.7, 9);
    expect(engine.state.projectiles.length).toBe(0);
    // 近战弹反也遵守同样的冷却：只需验证 parry 事件发生在冷却结束之后（第 7 帧）
    expect(engine.state.player.parryCooldownRemaining).toBeCloseTo(0.3, 9);
  });

  it('余烬冲刺提供 0.4s 无敌帧：冲刺开始时命中玩家的弹丸被闪避且不受伤', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 8, -8, 0, 999);
    resetEnemy(b, -8, -8, 0, 999);
    // 冲刺同帧先瞬移到终点 (0, 1.5)，起点处贴脸的弹丸因此落空
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 6.0, vz: 0.5, speed: 0.5, damage: 11 });
    engine.update(0.05, inp({ skill: true }));
    const ev = engine.state.events.slice();
    expect(ofType(ev, 'skill').length).toBe(1);
    expect(ofType(ev, 'playerHit').length).toBe(0);
    expect(engine.state.player.hp).toBe(100);
    expect(engine.state.player.z).toBeCloseTo(1.5, 9);
    expect(engine.state.player.invulnerableRemaining).toBeCloseTo(0.4, 9); // 冲刺帧设置 0.4，下一帧起才开始扣减
    // 无敌帧期间在玩家当前位置贴脸命中一发 → 被闪避、弹丸移除、不掉血
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: engine.state.player.x, z: engine.state.player.z, vz: 0, damage: 11 });
    engine.update(0.05, inp({}));
    expect(engine.state.player.hp).toBe(100);
    expect(ofType(engine.state.events, 'playerHit').length).toBe(0);
    expect(engine.state.projectiles.some((pr) => pr.damage === 11 && pr.attack === 'cinder' && pr.x === engine.state.player.x && pr.z === engine.state.player.z)).toBe(false);
    // 0.4s 后无敌帧结束：再被命中就掉血（此时用静止弹丸贴脸）
    advance(engine, 0.5, {});
    expect(engine.state.player.invulnerableRemaining).toBe(0);
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: engine.state.player.x, z: engine.state.player.z, vz: 0, damage: 11 });
    engine.update(0.05, inp({}));
    expect(engine.state.player.hp).toBe(89);
    expect(ofType(engine.state.events, 'playerHit').length).toBe(1);
  });

  it('Boss 重砸（slam，半径 3.2m 近战 AoE）：弹反免伤并使 Boss 硬直 0.75s；硬直中不能出手', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    placeBoss(engine, 0, 3.8, 0, 0); // 与玩家距离 2.2 ≤ 2.6 → 起手重砸
    const events: GameEvent[] = [];
    // 第 0..12 帧不格挡：windup 0.7s（14 帧），第 0.6s 后剩 0.1s
    for (let f = 0; f < 13; f++) {
      engine.update(0.05, inp({}));
      events.push(...engine.state.events);
    }
    const boss = engine.state.enemies[0];
    if (!boss) throw new Error('boss missing');
    expect(boss.state).toBe('windup');
    expect(boss.pendingAttack).toBe('slam');
    expect(ofType(events, 'enemyWindup')[0]).toMatchObject({ attack: 'slam', duration: 0.7, enemyKind: 'boss' });
    // 第 13 帧按下格挡：窗口 0.18s；第 14 帧重砸结算 → 弹反
    for (let f = 0; f < 4; f++) {
      engine.update(0.05, inp({ block: true }));
      events.push(...engine.state.events);
    }
    const parries = ofType(events, 'parry');
    expect(parries.length).toBe(1);
    expect(parries[0]).toMatchObject({ projectile: false, enemyKind: 'boss', sourceId: boss.id });
    expect(engine.state.player.hp).toBe(100);
    expect(ofType(events, 'playerHit').length).toBe(0);
    expect(boss.state).toBe('stagger');
    expect(boss.staggerRemaining).toBeCloseTo(0.65, 6); // 弹反发生在第 14 帧，之后第 15、16 帧各 -0.05
    // 继续按住 0.5s：Boss 仍在硬直、没有新的预警
    const during = advance(engine, 0.5, { block: true });
    expect(ofType(during, 'enemyWindup').length).toBe(0);
    expect(ofType(during, 'playerHit').length).toBe(0);
    expect(boss.state).toBe('stagger');
    expect(boss.staggerRemaining).toBeCloseTo(0.15, 6);
    // 松开后 1.5s：硬直约 0.25s 后结束（严格 0.75s）。Boss 阶段 1 循环为 重砸 → 扇形弹幕：被弹反打断的重砸已推进到下一招 fan，
    // 0.6s 预警后 5 发弹幕，中央一发命中（未格挡 12）→ hp 88
    const after = advance(engine, 1.5, {});
    const windupsAfter = ofType(after, 'enemyWindup');
    expect(windupsAfter.length).toBe(1);
    expect(windupsAfter[0]).toMatchObject({ enemyId: boss.id, enemyKind: 'boss', attack: 'fan', duration: 0.6 });
    const shoots = ofType(after, 'enemyShoot');
    expect(shoots.length).toBe(1);
    expect(shoots[0]).toMatchObject({ enemyKind: 'boss', attack: 'fan', count: 5 });
    const hits = ofType(after, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ damage: 12, blocked: false, source: 'projectile', sourceId: boss.id, hpAfter: 88 });
    expect(engine.state.player.hp).toBe(88);
    expect(boss.state).not.toBe('stagger');
  });

  it('Boss 重砸被格挡：18 → 5.4，发出 block 事件，玩家存活', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    placeBoss(engine, 0, 3.8, 0, 0);
    const events = advance(engine, 0.8, { block: true });
    const hits = ofType(events, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ source: 'slam', blocked: true, damage: 5.4, negated: 12.6, hpAfter: 94.6 });
    expect(ofType(events, 'block').length).toBe(1);
    expect(ofType(events, 'parry').length).toBe(0);
    expect(engine.state.player.hp).toBeCloseTo(94.6, 9);
    expect(engine.state.player.alive).toBe(true);
  });

  it('玩家 HP 归零进入 defeat：alive=false、blocking=false、发出 defeat 事件；后续 update 不再重复触发', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 8, -8, 0, 999);
    resetEnemy(b, -8, -8, 0, 999);
    engine.debugSetPlayerHp(1);
    expect(engine.state.player.hp).toBe(1);
    expect(engine.state.player.alive).toBe(true);
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 6, damage: 11 });
    // 不按格挡（按下格挡会开启 0.18s 弹反窗口把弹丸弹掉）
    engine.update(0.05, inp({ attack: true }));
    const ev = engine.state.events.slice();
    const hits = ofType(ev, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ source: 'projectile', damage: 11, hpAfter: 0, blocked: false, negated: 0 });
    const defeats = ofType(ev, 'defeat');
    expect(defeats.length).toBe(1);
    expect(defeats[0]).toMatchObject({ seed: engine.state.seed, roomIndex: 0, embers: 0, kills: 0 });
    expect(engine.state.phase).toBe('defeat');
    expect(engine.state.player.alive).toBe(false);
    expect(engine.state.player.blocking).toBe(false);
    expect(engine.state.player.hp).toBe(0);
    expect(engine.state.projectiles.length).toBe(0);

    // 后续 update：不推进、不重复发 defeat
    const before = snapshot({ ...engine.state, events: [] });
    const ev2 = advance(engine, 0.5, { attack: true, moveX: 1, skill: true, block: true });
    expect(ev2.length).toBe(0);
    expect(snapshot({ ...engine.state, events: [] })).toBe(before);
    expect(engine.chooseUpgrade(0)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 7. 余烬冲刺                                                          */
/* ------------------------------------------------------------------ */

describe('主动技能：余烬冲刺', () => {
  it('瞬移 4.5m、0.4s 无敌、6s 冷却，对起点与终点 1.6m 内敌人各造成 8 伤害（每敌人一次）', () => {
    // Boss 房：把 Boss 放到起点 1.6m 内、终点不在其间 → 冲刺距离 4.5
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(false);
    const boss = placeBoss(engine, 1.5, 6.0, 0, 999); // 玩家右侧（世界 +x）1.5m：在 1.6 技能半径内，贴着起点
    // 冲刺沿 yaw=π（-z）方向：路径 x=0，Boss 半径 1.0 + 玩家 0.45 = 1.45 < 1.5，不会挡住落点搜索
    engine.update(0.05, inp({ skill: true }));
    const ev = engine.state.events.slice();
    const skills = ofType(ev, 'skill');
    expect(skills.length).toBe(1);
    const p = engine.state.player;
    expect(p.x).toBeCloseTo(0, 6);
    expect(p.z).toBeCloseTo(6 - 4.5, 6);
    expect(skills[0]?.startX).toBeCloseTo(0, 9);
    expect(skills[0]?.startZ).toBeCloseTo(6, 9);
    expect(skills[0]?.endX).toBeCloseTo(0, 9);
    expect(skills[0]?.endZ).toBeCloseTo(1.5, 9);
    expect(skills[0]?.hits).toBe(1);
    expect(skills[0]?.distance).toBeCloseTo(4.5, 6);
    expect(skills[0]?.yaw).toBeCloseTo(Math.PI, 9);
    expect(boss.hp).toBe(252); // 8 伤害
    const hits = ofType(ev, 'hit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ targetId: boss.id, damage: 8, source: 'skill', crit: false, echo: false, killed: false });
    expect(p.skillCooldown).toBeCloseTo(6.0, 9);
    expect(p.invulnerableRemaining).toBeCloseTo(0.4, 9);
    expect(engine.state.effects.some((ef) => ef.kind === 'skillStart')).toBe(true);
    expect(engine.state.effects.some((ef) => ef.kind === 'skillEnd')).toBe(true);
    // 同一敌人只结算一次（Boss 在起点与终点范围内？终点 (0,1.5) 距 (1.2,6) = 4.62 > 1.6，只会命中起点）
    // 冷却中再次按下不会释放
    engine.update(0.05, inp({ skill: true }));
    expect(ofType(engine.state.events, 'skill').length).toBe(0);
  });

  it('起点和终点 1.6m 内的不同敌人各命中一次：路径上的敌人阻挡落点但不造成伤害', () => {
    const engine = arenaEngine([], 2, { combatRng: NO_CRIT });
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    const warden = findEnemy(engine, 'warden');
    resetEnemy(stalker, 8, -8, 0, 999);
    resetEnemy(cinder, 0, 2.0, 0, 999); // 挡在冲刺路线上（半径和 0.85）→ 落点停在 z=2.9
    resetEnemy(warden, 1.05, 5.25, 0, 999); // 距起点 1.29m（在 1.6 内），不挡路
    engine.update(0.05, inp({ skill: true }));
    const ev = engine.state.events.slice();
    const skills = ofType(ev, 'skill');
    expect(skills.length).toBe(1);
    expect(skills[0]?.hits).toBe(2);
    expect(skills[0]?.distance).toBeCloseTo(3.1, 6);
    expect(engine.state.player.z).toBeCloseTo(2.9, 6);
    expect(engine.state.player.x).toBeCloseTo(0, 6);
    // 伤害：warden 从起点被命中 8（不受正面减伤影响），cinder 从终点被命中 8
    const hits = ofType(ev, 'hit');
    expect(hits.map((h) => h.targetId).sort()).toEqual([cinder.id, warden.id].sort());
    expect(hits.every((h) => h.damage === 8 && h.source === 'skill')).toBe(true);
    expect(warden.hp).toBe(55 - 8);
    expect(cinder.hp).toBe(22 - 8);
    expect(stalker.hp).toBe(30);
    // 落点不与敌人重叠
    expect(Math.hypot(engine.state.player.x - cinder.x, engine.state.player.z - cinder.z)).toBeGreaterThanOrEqual(
      cinder.radius + engine.state.player.radius - 1e-6,
    );
  });

  it('冲刺不能穿过圆形障碍：被障碍挡住停在合法位置，不进入柱子', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    placeBoss(engine, 8, -8, 0, 999);
    // 在玩家正前方放一根柱子：中心 (0, 4.5)、半径 0.8 → 可达最远 z = 4.5 + 0.8 + 0.45 = 5.75
    engine.state.room.obstacles.push({ x: 0, z: 4.5, r: 0.8 });
    engine.update(0.05, inp({ skill: true }));
    const p = engine.state.player;
    expect(p.x).toBeCloseTo(0, 9);
    expect(p.z).toBeGreaterThanOrEqual(4.5 + 0.8 + 0.45 - 1e-6);
    expect(p.z).toBeLessThanOrEqual(5.85);
    expect(p.z).toBeLessThan(6);
    expect(ofType(engine.state.events, 'skill')[0]?.distance).toBeLessThan(1);
    expect(engine.isWalkable(p.x, p.z, p.radius)).toBe(true);
    expect(Math.hypot(p.x - 0, p.z - 4.5)).toBeGreaterThanOrEqual(0.8 + 0.45 - 1e-6);
  });

  it('冲刺不能穿出战场边界：贴墙时停在墙内；不能穿进敌人（被敌人挡住）', () => {
    // 边界：玩家贴 +z 墙 (0, 8.55)，朝 +z（yaw=0）冲刺
    const engine = bossEngine([], { combatRng: NO_CRIT });
    placeBoss(engine, 8, -8, 0, 999);
    engine.state.player.z = 8.55;
    engine.setYaw(0);
    engine.update(0.05, inp({ skill: true }));
    let p = engine.state.player;
    expect(p.z).toBeLessThanOrEqual(9 - p.radius + 1e-9);
    expect(p.z).toBeCloseTo(9 - p.radius, 6);
    expect(p.x).toBeCloseTo(0, 9);
    expect(engine.isWalkable(p.x, p.z, p.radius)).toBe(true);

    // 被敌人挡住：room 0 的 stalker 在 (0,4.6)，玩家从 (0,6) 朝 -z 冲刺 → 停在 z ≥ 4.6+0.45+0.45
    const e2 = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = e2.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.6, 0, 999);
    resetEnemy(b, 8, -8, 0, 999);
    e2.update(0.05, inp({ skill: true }));
    p = e2.state.player;
    expect(p.z).toBeGreaterThanOrEqual(4.6 + 0.45 + 0.45 - 1e-6);
    expect(p.z).toBeLessThan(6);
    expect(p.z).toBeCloseTo(5.5, 6);
    expect(a.hp).toBe(22); // 起点和终点都在 1.6m 内，但只结算一次（8 伤害）
    expect(ofType(e2.state.events, 'hit').filter((h) => h.targetId === a.id).length).toBe(1);
    expect(ofType(e2.state.events, 'skill')[0]?.hits).toBe(1);
  });

  it('skill 输入是按住状态做边沿触发：按住不会连发，冷却中按住/按放无效，冷却结束后需重新按下', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    parkAll(engine);
    engine.debugSetInvincible(true);
    const events: GameEvent[] = [];
    const press = (p: Partial<InputState>): void => {
      engine.update(0.05, inp(p));
      events.push(...engine.state.events);
    };
    press({ skill: true }); // 第 0 帧：释放
    expect(ofType(events, 'skill').length).toBe(1);
    expect(engine.state.player.skillCooldown).toBeCloseTo(6.0, 9);
    for (let i = 0; i < 11; i++) press({ skill: true }); // 第 1..11 帧持续按住：不重复释放；冷却 6.0 - 11×0.05 = 5.45
    expect(ofType(events, 'skill').length).toBe(1);
    expect(engine.state.player.skillCooldown).toBeCloseTo(5.45, 9);
    // 松开再按（冷却中）：无效
    press({ skill: false }); // 第 12 帧
    press({ skill: false }); // 第 13 帧
    press({ skill: true }); // 第 14 帧
    press({ skill: false }); // 第 15 帧
    expect(ofType(events, 'skill').length).toBe(1);
    // 第 16..130 帧一直按住（跨过第 120 帧冷却归零）：按住状态不产生新的上升沿，不会自动释放
    for (let i = 0; i < 115; i++) press({ skill: true });
    expect(engine.state.player.skillCooldown).toBe(0);
    expect(ofType(events, 'skill').length).toBe(1);
    // 松开后重新按下才释放
    press({ skill: false }); // 第 131 帧
    press({ skill: true }); // 第 132 帧
    expect(ofType(events, 'skill').length).toBe(2);
    expect(engine.state.player.skillCooldown).toBeCloseTo(6.0, 9);
    // 持续按住 0.3s 不连发
    for (let i = 0; i < 6; i++) press({ skill: true });
    expect(ofType(events, 'skill').length).toBe(2);
    // 冷却期间的“按住不放”跨过冷却完成也不会自动释放：松开、等冷却完、再按才释放
    press({ skill: false });
    for (let i = 0; i < 120; i++) press({});
    expect(engine.state.player.skillCooldown).toBe(0);
    expect(ofType(events, 'skill').length).toBe(2);
    press({ skill: true });
    expect(ofType(events, 'skill').length).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* 8. 12 个升级逐一验证                                                 */
/* ------------------------------------------------------------------ */

describe('余烬 ember 升级', () => {
  it('ember_edge 烬刃：命中附加灼烧，3 秒内每秒 3×层数，共 3 跳；到期清层', () => {
    const engine = bossEngine(['ember_edge'], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    engine.update(0.05, inp({ attack: true }));
    expect(boss.hp).toBe(246);
    expect(boss.burnStacks).toBe(1);
    expect(boss.burnRemaining).toBeCloseTo(2.95, 9);
    const events = advance(engine, 3.1, {});
    const burnHits = ofType(events, 'hit').filter((h) => h.source === 'burn');
    expect(burnHits.length).toBe(3);
    expect(burnHits.map((h) => h.damage)).toEqual([3, 3, 3]);
    expect(burnHits.every((h) => h.crit === false && h.echo === false && h.killed === false)).toBe(true);
    expect(boss.hp).toBeCloseTo(260 - 14 - 9, 9);
    expect(boss.burnStacks).toBe(0);
    expect(boss.burnRemaining).toBe(0);
    // 之后不再跳伤
    const later = advance(engine, 1.5, {});
    expect(ofType(later, 'hit').length).toBe(0);
    expect(boss.hp).toBeCloseTo(237, 9);
  });

  it('ember_edge 2 层：每次命中 2 层 → 每秒 6 伤害（3 跳 = 18）', () => {
    const engine = bossEngine(['ember_edge', 'ember_edge'], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    // 连续命中两次（0.60s 间隔）：层数 2、刷新持续时间
    const first = advance(engine, 1.15, { attack: true });
    expect(ofType(first, 'hit').filter((h) => h.source === 'attack').length).toBe(2);
    expect(boss.burnStacks).toBe(2);
    expect(boss.hp).toBeCloseTo(260 - 28 - 6, 9); // 第 1 次跳伤（t≈1.0）= 6
    // 停止攻击，等灼烧按最后一次命中后的 3 秒结束：t=0.6 刷新 → 到期 ≈ 3.6s；此前 t≈2.0、3.0 各再跳一次
    const rest = advance(engine, 2.7, {});
    const burnHits = ofType(rest, 'hit').filter((h) => h.source === 'burn');
    expect(burnHits.length).toBe(2);
    expect(burnHits.map((h) => h.damage)).toEqual([6, 6]);
    expect(boss.hp).toBeCloseTo(260 - 28 - 18, 9);
    expect(boss.burnStacks).toBe(0);
    expect(boss.burnRemaining).toBe(0);
    expect(engine.state.upgrades.ember_edge).toBe(2);
  });

  it('ember_edge：再次命中刷新持续时间（3 秒重新计时），跳伤节奏不提前重置', () => {
    const engine = arenaEngine(['ember_edge'], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 5.0, 0, 999);
    resetEnemy(b, 8, -8, 0, 999);
    a.hp = 60; // 留足生命：不让目标在灼烧到期前被跳伤打死，从而能观察到“到期清零”
    // 第 0 帧命中：剩余 2.95
    engine.update(0.05, inp({ attack: true }));
    expect(a.burnRemaining).toBeCloseTo(2.95, 9);
    // 2.0s 后：t≈1.0、2.0 各跳一次（共 2 跳），剩余约 0.95
    const mid = advance(engine, 2.0, {});
    expect(ofType(mid, 'hit').filter((h) => h.source === 'burn').length).toBe(2);
    expect(a.burnRemaining).toBeCloseTo(0.95, 6);
    // 攻击冷却早已就绪：此刻再命中 → 剩余时间刷新回 3.0 左右，层数保持 1
    engine.update(0.05, inp({ attack: true }));
    expect(a.burnStacks).toBe(1);
    expect(a.burnRemaining).toBeGreaterThan(2.8);
    expect(a.hp).toBe(60 - 14 - 6 - 14); // 两次主击 28 + 两次跳伤 6
    // 刷新后再等 3.1s：跳伤节奏沿用旧计时器（每 1.0s 一跳，不提前重置、不补跳），到期前共 3 跳，随后到期清零
    const after = advance(engine, 3.1, {});
    const burnAfter = ofType(after, 'hit').filter((h) => h.source === 'burn');
    expect(burnAfter.length).toBe(3);
    expect(a.burnStacks).toBe(0);
    expect(a.burnRemaining).toBe(0);
    expect(a.hp).toBe(17); // 26 - 3 跳 × 3 点，目标仍存活，灼烧状态到期清除
    expect(engine.state.enemies.includes(a)).toBe(true);
  });

  it('ember_heart 熔火之心：最大生命 +20×层数并立即回复；选取事件携带 rewardChosen/rewardChosen 数值', () => {
    const log: GameEvent[] = [];
    const engine = engineWithUpgrades(['ember_heart'], { combatRng: NO_CRIT }, log);
    expect(engine.state.player.maxHp).toBe(120);
    expect(engine.state.player.hp).toBe(120);
    expect(engine.state.upgrades.ember_heart).toBe(1);
    const chosen = ofType(log, 'rewardChosen');
    expect(chosen.length).toBe(1);
    expect(chosen[0]).toMatchObject({
      upgradeId: 'ember_heart',
      upgradeName: '熔火之心',
      stacks: 1,
      roomIndex: 0,
      nextRoomIndex: 1,
    });
    const heals = ofType(log, 'heal');
    expect(heals.length).toBe(1);
    expect(heals[0]).toMatchObject({ amount: 20, hpAfter: 120, reason: 'ember_heart', x: 0, z: 6 });

    // 2 层：+40
    const e2 = engineWithUpgrades(['ember_heart', 'ember_heart'], { combatRng: NO_CRIT });
    expect(e2.state.player.maxHp).toBe(140);
    expect(e2.state.player.hp).toBe(140);
    expect(e2.state.upgrades.ember_heart).toBe(2);
  });

  it('ember_heart 回复只补到新上限：受伤后选取 +20 最大生命并回复 20（不溢出）', () => {
    // 找一个 0 号房奖励含 ember_heart 的种子
    for (let i = 0; i < 400; i++) {
      const engine = new RunEngine(`heart-heal-${i}`);
      parkAll(engine);
      // 先在战斗房受伤：真实弹道 15 → hp 85
      injectProjectile(engine, { ownerId: 1, ownerKind: 'stalker', x: 0, z: 6, damage: 15, radius: 0.24 });
      engine.update(0.05, inp({}));
      if (engine.state.player.hp !== 85) continue;
      engine.debugKillAllEnemies();
      const idx = engine.state.rewardOptions.indexOf('ember_heart');
      if (idx < 0) continue;
      engine.state.events.length = 0;
      expect(engine.chooseUpgrade(idx)).toBe(true);
      const p = engine.state.player;
      expect(p.maxHp).toBe(120);
      // 85 + 20（熔火之心）= 105；随后进房回复 15%×120 = 18，但只补到上限 → 实际 +15 → 120
      expect(p.hp).toBe(120);
      const heals = ofType(engine.state.events, 'heal');
      expect(heals.length).toBe(2);
      expect(heals[0]).toMatchObject({ amount: 20, reason: 'ember_heart', hpAfter: 105 });
      const roomHeal = heals[1];
      expect(roomHeal).toMatchObject({ reason: 'roomAdvance', amount: 15, hpAfter: 120 });
      return;
    }
    throw new Error('no seed offering ember_heart found');
  });

  it('ember_heart 使灼烧每跳 +25%×层数：1 层 3 → 3.75，2 层 3 → 4.5', () => {
    const ones = bossEngine(['ember_edge', 'ember_heart'], { combatRng: NO_CRIT });
    ones.debugSetInvincible(true);
    const b1 = placeBoss(ones, 0, 4.8, 0, 999);
    ones.update(0.05, inp({ attack: true }));
    let events = advance(ones, 3.1, {});
    let burn = ofType(events, 'hit').filter((h) => h.source === 'burn');
    expect(burn.length).toBe(3);
    expect(burn.map((h) => h.damage)).toEqual([3.75, 3.75, 3.75]);
    expect(b1.hp).toBeCloseTo(260 - 14 - 11.25, 9);
    expect(ones.state.player.maxHp).toBe(120);

    const twos = bossEngine(['ember_edge', 'ember_heart', 'ember_heart'], { combatRng: NO_CRIT });
    twos.debugSetInvincible(true);
    const b2 = placeBoss(twos, 0, 4.8, 0, 999);
    twos.update(0.05, inp({ attack: true }));
    events = advance(twos, 3.1, {});
    burn = ofType(events, 'hit').filter((h) => h.source === 'burn');
    expect(burn.length).toBe(3);
    expect(burn.map((h) => h.damage)).toEqual([4.5, 4.5, 4.5]);
    expect(b2.hp).toBeCloseTo(260 - 14 - 13.5, 9);
    expect(twos.state.player.maxHp).toBe(140);
  });

  it('ember_brand 烙印：仅对灼烧中的敌人 +20%×层数；未灼烧不生效', () => {
    // 1 层：第二击 14×1.2=16.8
    const e1 = bossEngine(['ember_edge', 'ember_brand'], { combatRng: NO_CRIT });
    e1.debugSetInvincible(true);
    placeBoss(e1, 0, 4.8, 0, 999);
    let events = advance(e1, 0.7, { attack: true });
    let hits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(hits.map((h) => h.damage)).toEqual([14, 16.8]);
    expect(hits.every((h) => h.crit === false && h.echo === false)).toBe(true);

    // 2 层：第二击 14×1.4=19.6
    const e2 = bossEngine(['ember_edge', 'ember_brand', 'ember_brand'], { combatRng: NO_CRIT });
    e2.debugSetInvincible(true);
    placeBoss(e2, 0, 4.8, 0, 999);
    events = advance(e2, 0.7, { attack: true });
    hits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(hits.map((h) => h.damage)).toEqual([14, 19.6]);

    // 没有灼烧时烙印不生效
    const e3 = bossEngine(['ember_brand', 'ember_brand'], { combatRng: NO_CRIT });
    e3.debugSetInvincible(true);
    placeBoss(e3, 0, 4.8, 0, 999);
    events = advance(e3, 0.7, { attack: true });
    hits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(hits.map((h) => h.damage)).toEqual([14, 14]);
  });

  it('ember_nova 余烬新星：玩家击杀触发 3m 爆炸 8×层数，不波及范围外敌人', () => {
    const engine = arenaEngine(['ember_nova'], 2, { combatRng: NO_CRIT });
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    const warden = findEnemy(engine, 'warden');
    // 目标：最近的 stalker（压到 20 HP，两击 14+14 击杀）：放在 (0,5.1)（距离 0.9 < 停步距离 1.3，不会移动）；
    // cinder 放在 (-1.2, 5.2)：被近身后会直线后退（0.11m/帧），但击杀发生在第 12 帧，此时距 stalker ≈ 2.36m，仍在 3m 爆炸半径内
    resetEnemy(stalker, 0, 5.1, 0, 999);
    resetEnemy(cinder, -1.2, 5.2, 0, 999);
    resetEnemy(warden, 8, -8, 0, 999);
    stalker.hp = 20;
    const killsBefore = engine.state.stats.kills;
    const embersBefore = engine.state.stats.embers;
    const events: GameEvent[] = [];
    let sawExplosion = false;
    for (let f = 0; f < 27; f++) {
      engine.update(0.05, inp({ attack: true }));
      events.push(...engine.state.events);
      if (engine.state.effects.some((ef) => ef.kind === 'explosion' && ef.radius === 3)) sawExplosion = true;
    }
    // stalker：14（帧 0）→ 6 → 14（帧 12）→ 死亡，余烬新星炸到 cinder
    expect(stalker.hp).toBe(0);
    expect(engine.state.enemies.includes(stalker)).toBe(false);
    const deaths = ofType(events, 'enemyDeath');
    expect(deaths.length).toBe(1);
    expect(deaths[0]).toMatchObject({ targetId: stalker.id, enemyKind: 'stalker', embers: 10, source: 'attack' });
    const novas = ofType(events, 'nova');
    expect(novas.length).toBe(1);
    expect(novas[0]).toMatchObject({ radius: 3, damage: 8, sourceId: stalker.id, hits: 1 });
    const novaHit = ofType(events, 'hit').find((h) => h.source === 'nova');
    expect(novaHit).toMatchObject({ targetId: cinder.id, damage: 8, crit: false, echo: false, killed: false });
    expect(cinder.hp).toBe(22 - 8);
    expect(warden.hp).toBe(55);
    expect(engine.state.stats.kills).toBe(killsBefore + 1);
    expect(engine.state.stats.embers).toBe(embersBefore + 10);
    expect(sawExplosion).toBe(true); // 爆炸特效在死亡当帧生成（ttl 较短，循环结束时已过期）
    expect(engine.state.phase).toBe('combat');
  });

  it('ember_nova 2 层：爆炸 16 伤害；由爆炸击杀的敌人不再连锁触发新爆炸', () => {
    const engine = arenaEngine(['ember_nova', 'ember_nova'], 3, { combatRng: NO_CRIT });
    const [a, b, c, d] = engine.state.enemies;
    if (!a || !b || !c || !d) throw new Error('room 3 should have 4 enemies');
    // a=stalker(主目标，压到 20HP：两击 14+14 击杀)、b=stalker(爆炸牺牲品，先压到 8HP)、c=cinder、d=warden（都在远处）
    resetEnemy(a, 0, 5.1, 0, 999);
    resetEnemy(b, 1.0, 5.2, 0, 999);
    resetEnemy(c, -8, -8, 0, 999);
    resetEnemy(d, 8, -8, 0, 999);
    a.hp = 20;
    b.hp = 8;
    const killsBefore = engine.state.stats.kills;
    const embersBefore = engine.state.stats.embers;
    const events: GameEvent[] = [];
    for (let f = 0; f < 27; f++) {
      engine.update(0.05, inp({ attack: true }));
      events.push(...engine.state.events);
    }
    const deaths = ofType(events, 'enemyDeath');
    expect(deaths.map((dth) => [dth.targetId, dth.source])).toEqual([
      [a.id, 'attack'],
      [b.id, 'nova'],
    ]);
    const novas = ofType(events, 'nova');
    expect(novas.length).toBe(1);
    expect(novas[0]).toMatchObject({ radius: 3, damage: 16, sourceId: a.id, hits: 1 });
    // 连锁若错误触发，会再炸到 c/d；这里两者都不掉血
    expect(c.hp).toBe(22);
    expect(d.hp).toBe(55);
    if (c.kind !== 'cinder' || d.kind !== 'warden') throw new Error('unexpected enemy kinds');
    expect(engine.state.stats.kills).toBe(killsBefore + 2);
    expect(engine.state.stats.embers).toBe(embersBefore + 20);
    expect(engine.state.phase).toBe('combat');
  });

  it('ember_nova 只由玩家击杀触发：灼烧跳伤击杀也能触发（属于玩家来源）', () => {
    const engine = arenaEngine(['ember_edge', 'ember_nova'], 2, { combatRng: NO_CRIT });
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    const warden = findEnemy(engine, 'warden');
    resetEnemy(stalker, 0, 5.0, 0, 999);
    resetEnemy(warden, 1.5, 4.7, 0, 999);
    resetEnemy(cinder, -8, -8, 0, 999);
    stalker.hp = 20; // 一击 14 → 6；随后两次灼烧跳伤 3+3 → 死亡
    engine.update(0.05, inp({ attack: true }));
    const events = advance(engine, 2.0, {});
    const deaths = ofType(events, 'enemyDeath');
    expect(deaths.length).toBe(1);
    expect(deaths[0]).toMatchObject({ targetId: stalker.id, enemyKind: 'stalker', source: 'burn', embers: 10 });
    const novas = ofType(events, 'nova');
    expect(novas.length).toBe(1);
    expect(novas[0]).toMatchObject({ damage: 8, radius: 3, sourceId: stalker.id });
    expect(warden.hp).toBe(55 - 8); // 只有爆炸伤害（此时长戟还没有被主击命中过）
    expect(cinder.hp).toBe(22);
    expect(engine.state.phase).toBe('combat');
  });
});

describe('霜蚀 frost 升级', () => {
  it('frost_touch 霜触：命中减速 20%×层数，持续 2.5s，到期恢复速度', () => {
    // 用被近身会后撤的 cinder（22 HP，基础 2.2 m/s）测移速：放到 (0,5.0)，距玩家 1m → 命中后沿 -z 直线后退
    const engine = arenaEngine(['frost_touch'], 1, { combatRng: NO_CRIT });
    engine.state.room.obstacles.length = 0; // 清空柱子，让 cinder 能沿 -z 直线后退，便于精确测量位移
    resetEnemy(findEnemy(engine, 'stalker'), 8, -8, 0, 999);
    const cinder = findEnemy(engine, 'cinder');
    resetEnemy(cinder, 0, 5.0, 0, 999);
    engine.update(0.05, inp({ attack: true }));
    expect(cinder.hp).toBe(22 - 14);
    expect(cinder.slowStacks).toBe(1);
    expect(cinder.slowRemaining).toBeCloseTo(2.45, 9);
    // 1 层：速度 2.2 × 0.8 = 1.76 m/s → 每帧 0.088m；第 0 帧已后退 0.088
    expect(cinder.z).toBeCloseTo(5.0 - 0.088, 4);
    // 再 0.95s（19 帧）：共 20 个减速帧 × 0.088 = 1.76
    advance(engine, 0.95, {});
    expect(cinder.z).toBeCloseTo(5.0 - 1.76, 2);
    expect(cinder.slowRemaining).toBeCloseTo(1.5, 9);
    // 再 1.6s（32 帧）：减速在 t=2.5s（第 50 帧结算时）到期并恢复全速 → 下一帧后退 0.05×2.2=0.11
    advance(engine, 1.6, {});
    expect(cinder.slowStacks).toBe(0);
    expect(cinder.slowRemaining).toBe(0);
    expect(cinder.state).not.toBe('frozen');
    const zBefore = cinder.z;
    engine.update(0.05, inp({}));
    expect(zBefore - cinder.z).toBeCloseTo(0.11, 4);

    // 2 层：速度 2.2 × 0.6 = 1.32 m/s → 每帧 0.066m → 20 帧 1.32m
    const e2 = arenaEngine(['frost_touch', 'frost_touch'], 1, { combatRng: NO_CRIT });
    e2.state.room.obstacles.length = 0;
    resetEnemy(findEnemy(e2, 'stalker'), 8, -8, 0, 999);
    const c2 = findEnemy(e2, 'cinder');
    resetEnemy(c2, 0, 5.0, 0, 999);
    e2.update(0.05, inp({ attack: true }));
    expect(c2.slowStacks).toBe(2);
    expect(c2.slowRemaining).toBeCloseTo(2.45, 9);
    advance(e2, 0.95, {});
    expect(c2.z).toBeCloseTo(5.0 - 1.32, 2);
    expect(e2.state.upgrades.frost_touch).toBe(2);
  });

  it('frost_touch 减速最多 2 层（0.6 倍速上限），不会超过', () => {
    const engine = arenaEngine(['frost_touch', 'frost_touch'], 1, { combatRng: NO_CRIT });
    engine.state.room.obstacles.length = 0;
    resetEnemy(findEnemy(engine, 'stalker'), 8, -8, 0, 999);
    const cinder = findEnemy(engine, 'cinder');
    resetEnemy(cinder, 0, 5.0, 0, 999);
    // 一次命中即施加 2 层（每层 -20%）
    engine.update(0.05, inp({ attack: true }));
    expect(cinder.slowStacks).toBe(2);
    // 实际单帧位移：0.05 × 2.2 × (1 - 0.2×2) = 0.066
    const z0 = cinder.z;
    engine.update(0.05, inp({}));
    expect(z0 - cinder.z).toBeCloseTo(0.05 * 2.2 * (1 - 0.2 * 2), 4);
    expect(cinder.slowStacks).toBe(2);
  });

  it('frost_armor 霜甲：格挡减伤 70% → 每层 +25%（1 层 95%），上限 95%', () => {
    const blockFight = (levels: number): { engine: RunEngine; events: GameEvent[] } => {
      const ids: UpgradeId[] = levels === 0 ? [] : levels === 1 ? ['frost_armor'] : ['frost_armor', 'frost_armor'];
      const engine = arenaEngine(ids, 0, { combatRng: NO_CRIT });
      const [a, b] = engine.state.enemies;
      if (!a || !b) throw new Error('need 2 enemies');
      resetEnemy(a, 0, 4.7, 0, 0);
      resetEnemy(b, 8, -8, 0, 999);
      const events = advance(engine, 2.2, { block: true });
      return { engine, events };
    };

    // 0 层：70% → 9 × 0.3 = 2.7
    const zero = blockFight(0);
    expect(zero.engine.state.player.blockReduction).toBe(0.7);
    let hits = ofType(zero.events, 'playerHit');
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.damage)).toEqual([2.7, 2.7]);
    expect(zero.engine.state.player.hp).toBeCloseTo(94.6, 9);

    // 1 层：95% → 9 × 0.05 = 0.45
    const one = blockFight(1);
    expect(one.engine.state.player.blockReduction).toBe(0.95);
    hits = ofType(one.events, 'playerHit');
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.damage)).toEqual([0.45, 0.45]);
    expect(hits.map((h) => h.negated)).toEqual([8.55, 8.55]);
    expect(hits.every((h) => h.blocked === true)).toBe(true);
    expect(one.engine.state.player.hp).toBeCloseTo(99.1, 9);
    expect(ofType(one.events, 'block').length).toBe(2);
    expect(ofType(one.events, 'parry').length).toBe(0);

    // 2 层：同样封顶 95%（不会再减）
    const two = blockFight(2);
    expect(two.engine.state.upgrades.frost_armor).toBe(2);
    expect(two.engine.state.player.blockReduction).toBe(0.95);
    hits = ofType(two.events, 'playerHit');
    expect(hits.length).toBe(2);
    expect(hits.map((h) => h.damage)).toEqual([0.45, 0.45]);
    expect(two.engine.state.player.hp).toBeCloseTo(99.1, 9);
  });

  it('frost_burst 碎冰：对减速/冻结/硬直中的敌人 +30%×层数；状态消失后不加成', () => {
    // 先霜触（帧 0 命中，无加成）→ 0.6s 后再命中（目标减速中，+30%）→ 14 & 18.2
    const e1 = bossEngine(['frost_touch', 'frost_burst'], { combatRng: NO_CRIT });
    e1.debugSetInvincible(true);
    placeBoss(e1, 0, 4.8, 0, 999);
    let events = advance(e1, 0.65, { attack: true });
    let attackHits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(attackHits.map((h) => h.damage)).toEqual([14, 18.2]);
    expect(e1.state.enemies[0]?.hp).toBeCloseTo(260 - 32.2, 9);

    // 2 层：+60% → 14 & 22.4
    const e2 = bossEngine(['frost_touch', 'frost_burst', 'frost_burst'], { combatRng: NO_CRIT });
    e2.debugSetInvincible(true);
    placeBoss(e2, 0, 4.8, 0, 999);
    events = advance(e2, 0.65, { attack: true });
    attackHits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(attackHits.map((h) => h.damage)).toEqual([14, 22.4]);
    expect(e2.state.enemies[0]?.hp).toBeCloseTo(260 - 36.4, 9);

    // 单独测试：硬直中 +30%
    const e3 = bossEngine(['frost_burst'], { combatRng: NO_CRIT });
    e3.debugSetInvincible(true);
    const b3 = placeBoss(e3, 0, 4.8, 0, 999);
    b3.state = 'stagger';
    b3.staggerRemaining = 1.0;
    e3.update(0.05, inp({ attack: true }));
    expect(ofType(e3.state.events, 'hit')[0]?.damage).toBe(18.2);

    // 冻结中 +30%
    const e4 = bossEngine(['frost_burst'], { combatRng: NO_CRIT });
    e4.debugSetInvincible(true);
    const b4 = placeBoss(e4, 0, 4.8, 0, 999);
    b4.state = 'frozen';
    b4.frozenRemaining = 1.0;
    e4.update(0.05, inp({ attack: true }));
    expect(ofType(e4.state.events, 'hit')[0]?.damage).toBe(18.2);

    // 无状态：14；仅剩慢速层数但剩余时间为 0 时不算
    const e5 = bossEngine(['frost_burst'], { combatRng: NO_CRIT });
    e5.debugSetInvincible(true);
    const b5 = placeBoss(e5, 0, 4.8, 0, 999);
    b5.slowStacks = 1;
    b5.slowRemaining = 0;
    e5.update(0.05, inp({ attack: true }));
    expect(ofType(e5.state.events, 'hit')[0]?.damage).toBe(14);
  });

  it('frost_prison 永冻：跨敌人每累计 4 次命中冻结目标 1.2s（Boss 0.6s），触发后清零；冻结中不能移动/攻击但仍受伤', () => {
    const engine = arenaEngine(['frost_prison'], 2, { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    const warden = findEnemy(engine, 'warden');
    resetEnemy(cinder, -8, -8, 0, 999);
    resetEnemy(warden, 8, -8, 0, 999);
    resetEnemy(stalker, 0, 5.0, 0, 999);
    // 第 1 击命中 stalker（累计 1；未冻结）
    engine.update(0.05, inp({ attack: true }));
    expect(engine.state.frostPrison).toEqual({ hits: 1, required: 4 });
    expect(stalker.frozenRemaining).toBe(0);
    // 把 stalker 挪走，warden 顶到面前
    resetEnemy(stalker, 8, -8, 0, 999);
    resetEnemy(warden, 0, 4.8, 0, 999);
    expect(engine.state.player.attackCooldown).toBeCloseTo(0.55, 9);

    // 第 2、3、4 击都打在 warden 正面（3.5 伤害）；第 4 击触发冻结
    const events: GameEvent[] = [];
    const frames = [12, 12, 12]; // 用 0.6s 间隔保证冷却就绪
    for (let k = 0; k < 3; k++) {
      const gap = advance(engine, 0.6, {});
      events.push(...gap);
      engine.update(0.05, inp({ attack: true }));
      events.push(...engine.state.events);
      if (k < 2) {
        expect(warden.frozenRemaining).toBe(0);
        expect(engine.state.frostPrison.hits).toBe(k + 2);
        expect(warden.state).not.toBe('frozen');
      }
    }
    expect(frames.length).toBe(3);
    const freezes = ofType(events, 'freeze');
    expect(freezes.length).toBe(1);
    expect(freezes[0]).toMatchObject({ targetId: warden.id, enemyKind: 'warden', duration: 1.2 });
    expect(warden.state).toBe('frozen');
    expect(warden.frozenRemaining).toBeGreaterThan(1.0);
    expect(warden.frozenRemaining).toBeLessThanOrEqual(1.2);
    expect(engine.state.frostPrison).toEqual({ hits: 0, required: 4 });
    expect(warden.hp).toBeCloseTo(55 - 3.5 * 3, 9);
    // 40 帧里命中事件：3 次 attack（warden 正面减伤）
    const attackHits = ofType(events, 'hit').filter((h) => h.source === 'attack');
    expect(attackHits.length).toBe(3);
    expect(attackHits.every((h) => h.damage === 3.5 && h.targetId === warden.id)).toBe(true);

    // 冻结中：开冷却 0，但 0.5s 内不会开始任何 new windup（不能攻击）
    warden.attackCooldownRemaining = 0;
    const frozenPhase = advance(engine, 0.5, {});
    expect(ofType(frozenPhase, 'enemyWindup').length).toBe(0);
    expect(warden.state).toBe('frozen');
    expect(warden.frozenRemaining).toBeCloseTo(0.65, 6);
    expect(Math.hypot(warden.x - 0, warden.z - 4.8)).toBeLessThan(1e-9); // 位置没变（不移动）
    // 冻结中仍可被伤害（且因非 stagger 正面仍减伤）；先等 2 帧让攻击冷却归零（0.55 - 0.5 = 0.05 > 0）
    advance(engine, 0.1, {});
    engine.update(0.05, inp({ attack: true }));
    expect(warden.hp).toBeCloseTo(55 - 3.5 * 4, 9);
    // 冻结结束后恢复：约 0.65s 后到期，随即开始 windup
    warden.attackCooldownRemaining = 0;
    const thawed = advance(engine, 1.0, {});
    expect(ofType(thawed, 'enemyWindup').length).toBe(1);
    expect(warden.state).not.toBe('frozen');
    expect(warden.frozenRemaining).toBe(0);
  });

  it('frost_prison 对 Boss：仍数到 4 才冻结，冻结时长 0.6s（不能移动），冻结中依然受伤', () => {
    const engine = bossEngine(['frost_prison'], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    const events: GameEvent[] = [];
    // 第 0 帧第一击
    engine.update(0.05, inp({ attack: true }));
    events.push(...engine.state.events);
    for (let k = 0; k < 3; k++) {
      events.push(...advance(engine, 0.6, {}));
      engine.update(0.05, inp({ attack: true }));
      events.push(...engine.state.events);
      if (k < 2) expect(boss.frozenRemaining).toBe(0);
    }
    const freezes = ofType(events, 'freeze');
    expect(freezes.length).toBe(1);
    expect(freezes[0]).toMatchObject({ targetId: boss.id, enemyKind: 'boss', duration: 0.6 });
    expect(boss.state).toBe('frozen');
    expect(boss.frozenRemaining).toBeCloseTo(0.55, 9);
    expect(boss.hp).toBe(260 - 56);
    expect(engine.state.frostPrison.hits).toBe(0);
    expect(ofType(events, 'bossPhase').length).toBe(0);

    // 冻结中：放到远处，0.3s 内位置不变（不能移动）
    boss.x = 0;
    boss.z = -2.0;
    advance(engine, 0.3, {});
    expect(boss.z).toBe(-2.0);
    expect(boss.state).toBe('frozen');
    expect(boss.frozenRemaining).toBeCloseTo(0.25, 6);
    // 解冻后开始移动（冷却 999 不会攻击）
    advance(engine, 0.5, {});
    expect(boss.frozenRemaining).toBe(0);
    expect(boss.z).toBeGreaterThan(-2.0);
    expect(boss.state).not.toBe('frozen');
  });

  it('frost_prison 2 层：每 3 次命中触发冻结（跨敌人累计，触发后清零）', () => {
    const engine = arenaEngine(['frost_prison', 'frost_prison'], 2, { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    const warden = findEnemy(engine, 'warden');
    resetEnemy(cinder, -8, -8, 0, 999);
    resetEnemy(stalker, 0, 5.0, 0, 999);
    resetEnemy(warden, 8, -8, 0, 999);
    expect(engine.state.frostPrison).toEqual({ hits: 0, required: 3 });
    engine.update(0.05, inp({ attack: true })); // 命中 1：stalker → hits=1
    expect(engine.state.frostPrison.hits).toBe(1);

    resetEnemy(stalker, 8, -8, 0, 999);
    resetEnemy(warden, 0, 4.8, 0, 999);
    advance(engine, 0.6, {});
    engine.update(0.05, inp({ attack: true })); // 命中 2：warden → hits=2
    expect(engine.state.frostPrison.hits).toBe(2);
    expect(warden.frozenRemaining).toBe(0);
    advance(engine, 0.6, {});
    engine.update(0.05, inp({ attack: true })); // 命中 3：warden → 冻结 1.2s，计数清零
    expect(warden.state).toBe('frozen');
    expect(warden.frozenRemaining).toBeCloseTo(1.15, 9);
    expect(engine.state.frostPrison.hits).toBe(0);
    expect(engine.state.frostPrison.required).toBe(3);
  });
});

describe('疾风 gale 升级', () => {
  it('gale_feather 疾风羽：移动速度 +12%×层数（4.2 / 4.704 / 5.208）', () => {
    for (const levels of [0, 1, 2]) {
      const ids: UpgradeId[] = levels === 0 ? [] : levels === 1 ? ['gale_feather'] : ['gale_feather', 'gale_feather'];
      const engine = arenaEngine(ids, 0, { combatRng: NO_CRIT });
      parkAll(engine);
      const expectedSpeed = 4.2 * (1 + 0.12 * levels);
      expect(engine.state.player.moveSpeed).toBeCloseTo(expectedSpeed, 9);
      advance(engine, 0.5, { moveZ: 1 });
      expect(engine.state.player.z).toBeCloseTo(6 - expectedSpeed * 0.5, 6);
      if (levels > 0) expect(engine.state.upgrades.gale_feather).toBe(levels);
    }
  });

  it('gale_feather 与格挡叠加：格挡时仍减半（5.208 × 0.5）', () => {
    const engine = arenaEngine(['gale_feather', 'gale_feather'], 0, { combatRng: NO_CRIT });
    parkAll(engine);
    advance(engine, 0.5, { moveX: 1, block: true });
    expect(engine.state.player.x).toBeCloseTo(-(5.208 * 0.5 * 0.5), 6);
  });
});

/* ------------------------------------------------------------------ */
/* 9. 敌人 AI                                                            */
/* ------------------------------------------------------------------ */

describe('敌人 AI：噬烬者 stalker', () => {
  it('接近玩家 → 停在下蹲距离 → windup 0.4s → 命中造成 9 伤害 → 进入 recover/冷却', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 2.5, 0, 0);
    resetEnemy(b, 8, -8, 0, 999);
    const events: GameEvent[] = [];
    // 15 帧（0.75s）追上：距离 3.5 → 1.25（每帧 0.15）
    for (let f = 0; f < 15; f++) {
      engine.update(0.05, inp({}));
      events.push(...engine.state.events);
    }
    expect(engine.state.player.hp).toBe(100);
    expect(ofType(events, 'playerHit').length).toBe(0);
    // 每帧 0.15m：第 12 帧后到达 z=4.30（距玩家 1.70 = attackRange），第 13 帧开始 windup（此后不再移动）
    expect(a.z).toBeCloseTo(4.3, 6);
    expect(a.state).toBe('windup');
    expect(a.pendingAttack).toBe('melee');
    const windups = ofType(events, 'enemyWindup');
    expect(windups.length).toBe(1);
    expect(windups[0]).toMatchObject({ enemyId: a.id, enemyKind: 'stalker', attack: 'melee', duration: 0.4 });
    expect(windups[0]?.x).toBeCloseTo(0, 9);
    expect(windups[0]?.z).toBeCloseTo(4.3, 6);
    // 继续 0.4s：第 8 帧后结算 → hp 91
    const more = advance(engine, 0.45, {});
    const hit = ofType(more, 'playerHit');
    expect(hit.length).toBe(1);
    expect(hit[0]).toMatchObject({ damage: 9, blocked: false, source: 'melee', sourceId: a.id, hpAfter: 91 });
    expect(engine.state.player.hp).toBe(91);
    expect(a.state).not.toBe('windup');
    expect(['recover', 'chase']).toContain(a.state);
    expect(ofType(more, 'enemyWindup').length).toBe(0);
  });

  it('windup 期间玩家后撤出攻击距离（含 0.25m 宽容）：攻击落空，玩家不掉血', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.8, 0, 0); // 距离 1.2 ≤ stopDistance 1.3：原地起手
    resetEnemy(b, 8, -8, 0, 999);
    engine.update(0.05, inp({}));
    expect(a.state).toBe('windup');
    // 边后退 0.5s（每帧 0.21m，射程外）→ 第 8 帧结算时距离约 2.6 > 1.7+0.25
    const events = advance(engine, 0.5, { moveZ: -1 });
    expect(ofType(events, 'playerHit').length).toBe(0);
    expect(engine.state.player.hp).toBe(100);
    expect(a.state).toBe('recover');
    expect(engine.state.player.z).toBeGreaterThan(7.0);
  });

  it('cinder 投火者：保持距离并横向走位、被近身会后撤；不会贴脸', () => {
    const engine = arenaEngine([], 1, { combatRng: NO_CRIT });
    const cinder = findEnemy(engine, 'cinder');
    parkOthers(engine, [cinder]);
    // 近身：距离 1.8 < preferredMin 6 → 直线后退（远离玩家）
    resetEnemy(cinder, 0, 4.2, 0, 999);
    advance(engine, 0.5, {});
    expect(cinder.z).toBeLessThan(4.2 - 0.8);
    expect(Math.hypot(cinder.x - 0, cinder.z - 6)).toBeGreaterThan(2.2);
    // 中距（6..9）：横向走位（切向移动，距离基本保持）
    resetEnemy(cinder, 0, -2.0, 0, 999);
    advance(engine, 0.5, {});
    expect(Math.abs(cinder.x)).toBeGreaterThan(0.8);
    expect(cinder.z).toBeGreaterThan(-2.4);
    expect(cinder.z).toBeLessThan(-1.6);
    // 过远（> 9）：靠近玩家
    resetEnemy(cinder, 0, -5.5, 0, 999); // 距离 11.5 > preferredMax 9
    advance(engine, 0.5, {});
    expect(cinder.z).toBeGreaterThan(-5.5 + 0.8);
  });

  it('cinder 发射真实弹丸：windup 0.55s 后生成 1 发、速度 5.5、伤害 11、寿命有限，命中玩家造成 11 伤害', () => {
    const engine = arenaEngine([], 1, { combatRng: NO_CRIT });
    const cinder = findEnemy(engine, 'cinder');
    parkOthers(engine, [cinder]);
    resetEnemy(cinder, 0, -2.0, 0, 0); // 距离 8 → windup → 发射
    engine.state.room.obstacles.length = 0; // 清空柱阵，保证 (0,-2) → (0,6) 的弹道无遮挡
    const events: GameEvent[] = [];
    for (let f = 0; f < 13; f++) {
      engine.update(0.05, inp({}));
      events.push(...engine.state.events);
    }
    const windups = ofType(events, 'enemyWindup');
    expect(windups.length).toBe(1);
    expect(windups[0]).toMatchObject({ enemyKind: 'cinder', attack: 'shot', duration: 0.55 });
    const shoots = ofType(events, 'enemyShoot');
    expect(shoots.length).toBe(1);
    expect(shoots[0]).toMatchObject({ enemyId: cinder.id, enemyKind: 'cinder', attack: 'cinder', count: 1, yaw: 0 });
    expect(engine.state.projectiles.length).toBe(1);
    const pr = engine.state.projectiles[0];
    if (!pr) throw new Error('projectile missing');
    expect(pr.ownerId).toBe(cinder.id);
    expect(pr.ownerKind).toBe('cinder');
    expect(pr.attack).toBe('cinder');
    expect(pr.speed).toBe(5.5);
    expect(pr.damage).toBe(11);
    expect(pr.radius).toBeCloseTo(0.24, 9);
    expect(pr.maxLife).toBe(ENEMY_DEFS.cinder.projectileLifetime);
    expect(pr.vx).toBeCloseTo(0, 9);
    expect(pr.vz).toBeCloseTo(5.5, 9);
    expect(pr.x).toBeCloseTo(0, 9);
    expect(pr.z).toBeGreaterThan(-2.0);
    expect(pr.remainingLife).toBeGreaterThan(2.0);
    expect(pr.remainingLife).toBeLessThanOrEqual(pr.maxLife);
    // 玩家未格挡、不移动：弹丸命中 → 11 伤害
    const later = advance(engine, 1.6, {});
    const hits = ofType(later, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ source: 'projectile', sourceId: cinder.id, damage: 11, negated: 0, blocked: false, hpAfter: 89 });
    expect(engine.state.player.hp).toBe(89);
    expect(engine.state.projectiles.length).toBe(0);
  });

  it('cinder 弹丸撞障碍 / 飞出场外 / 寿命到期后消失，不造成伤害', () => {
    // 撞障碍：玩家正前方放柱子
    const engine = arenaEngine([], 1, { combatRng: NO_CRIT });
    const cinder = findEnemy(engine, 'cinder');
    parkOthers(engine, [cinder]);
    resetEnemy(cinder, 0, -2.0, 0, 0);
    engine.state.room.obstacles.push({ x: 0, z: 2.0, r: 1.0 });
    const ev = advance(engine, 2.0, {});
    expect(ofType(ev, 'enemyShoot').length).toBeGreaterThanOrEqual(1);
    expect(ofType(ev, 'playerHit').length).toBe(0);
    expect(engine.state.player.hp).toBe(100);
    // 寿命到期：朝反方向射击（玩家背后）→ 出场
    const e2 = arenaEngine([], 1, { combatRng: NO_CRIT });
    const c2 = findEnemy(e2, 'cinder');
    parkOthers(e2, [c2]);
    resetEnemy(c2, 0, -2.0, 0, 999);
    injectProjectile(e2, { ownerId: c2.id, ownerKind: 'cinder', attack: 'cinder', x: 8.0, z: -8.0, vx: 3.0, vz: -3.0, speed: 4.2, damage: 11, remainingLife: 3.0, maxLife: 3.0 });
    advance(e2, 0.3, {}); // 每帧 0.15m：x 越过 9-0.24=8.76 后出界消失（约第 5 帧 = 0.25s）
    expect(e2.state.projectiles.length).toBe(0); // 出界消失
    const e3 = arenaEngine([], 1, { combatRng: NO_CRIT });
    parkAll(e3);
    injectProjectile(e3, { x: 0, z: 0, vx: 0.1, vz: 0.1, speed: 0.14, remainingLife: 0.2, maxLife: 0.2 });
    advance(e3, 0.25, {});
    expect(e3.state.projectiles.length).toBe(0); // 寿命到期
  });
});

describe('敌人 AI：灰烬盾卫 warden', () => {
  const fight = (setup: (w: EnemyState) => void, upgrades: UpgradeId[] = []): { engine: RunEngine; events: GameEvent[]; warden: EnemyState } => {
    const engine = arenaEngine(upgrades, 2, { combatRng: NO_CRIT });
    const warden = findEnemy(engine, 'warden');
    const stalker = findEnemy(engine, 'stalker');
    const cinder = findEnemy(engine, 'cinder');
    resetEnemy(stalker, 8, -8, 0, 999);
    resetEnemy(cinder, -8, -8, 0, 999);
    resetEnemy(warden, 0, 4.5, 0, 999);
    setup(warden);
    engine.update(0.02, inp({ attack: true }));
    return { engine, events: engine.state.events.slice(), warden };
  };

  it('正面（±60° 内）受伤 ×0.25：14 → 3.5', () => {
    const { warden, events } = fight(() => undefined);
    expect(warden.hp).toBe(51.5);
    const hit = ofType(events, 'hit')[0];
    expect(hit).toMatchObject({ targetId: warden.id, enemyKind: 'warden', damage: 3.5, crit: false, echo: false, source: 'attack' });
    expect(warden.yaw).toBe(0); // yaw=0 即正面朝 +z 指向玩家
  });

  it('背面（yaw 背对玩家）全额 14；侧面 90° 全额 14；超过 ±60° 边缘即全额', () => {
    const back = fight((w) => {
      w.yaw = Math.PI;
    });
    expect(back.warden.hp).toBe(55 - 14);
    expect(ofType(back.events, 'hit')[0]?.damage).toBe(14);

    const side = fight((w) => {
      w.yaw = Math.PI / 2;
    });
    expect(side.warden.hp).toBe(55 - 14);

    // 60° 边界内（恰 60°）：仍按正面 → 3.5
    const boundaryIn = fight((w) => {
      w.yaw = Math.PI / 3;
    });
    expect(boundaryIn.warden.hp).toBe(55 - 3.5);

    // 62.9°：超出 → 全额
    const boundaryOut = fight((w) => {
      w.yaw = Math.PI / 3 + 0.05;
    });
    expect(boundaryOut.warden.hp).toBe(55 - 14);
  });

  it('被弹反进入 stagger 后正面减伤失效（全额 14）；冻结/非硬直不解除正面减伤', () => {
    // stagger 状态：全额
    const staggered = fight((w) => {
      w.state = 'stagger';
      w.staggerRemaining = 1.0;
    });
    expect(staggered.warden.hp).toBe(55 - 14);
    expect(staggered.warden.state).toBe('stagger');

    // 真实弹反路径：warden 近战命中瞬间被弹反 → 进入 stagger，之后正面攻击全额
    const engine = arenaEngine([], 2, { combatRng: NO_CRIT });
    const w = findEnemy(engine, 'warden');
    resetEnemy(findEnemy(engine, 'stalker'), 8, -8, 0, 999);
    resetEnemy(findEnemy(engine, 'cinder'), -8, -8, 0, 999);
    resetEnemy(w, 0, 4.6, 0, 0); // 距玩家 1.4 ≤ attackRange 2.0 → windup 0.5s（10 帧）
    const events: GameEvent[] = [];
    for (let f = 0; f < 7; f++) {
      engine.update(0.05, inp({}));
      events.push(...engine.state.events);
    }
    expect(w.state).toBe('windup');
    expect(w.pendingAttack).toBe('melee');
    const windup = ofType(events, 'enemyWindup');
    expect(windup[0]).toMatchObject({ enemyKind: 'warden', attack: 'melee', duration: 0.5 });
    // 第 7 帧按下格挡：窗口 0.18s；第 10 帧结算 → 弹反
    for (let f = 0; f < 6; f++) {
      engine.update(0.05, inp({ block: true }));
      events.push(...engine.state.events);
    }
    const parries = ofType(events, 'parry');
    expect(parries.length).toBe(1);
    expect(parries[0]).toMatchObject({ enemyKind: 'warden', projectile: false, sourceId: w.id });
    expect(engine.state.player.hp).toBe(100);
    expect(w.state).toBe('stagger');
    expect(w.staggerRemaining).toBeGreaterThan(1.1);
    // 硬直中攻击它：正面也全额 14
    engine.state.player.attackCooldown = 0;
    engine.update(0.05, inp({ attack: true }));
    expect(ofType(engine.state.events, 'hit')[0]?.damage).toBe(14);
    expect(w.hp).toBe(55 - 14);

    // 冻结：不减伤失效（仍按正面 ×0.25）
    const frozen = fight((ww) => {
      ww.state = 'frozen';
      ww.frozenRemaining = 1.0;
    });
    expect(frozen.warden.hp).toBe(55 - 3.5);
  });

  it('正面朝向随 yaw 更新：背对时以 3.0 rad/s 转向玩家（0.5s 转 1.5 rad）', () => {
    const engine = arenaEngine([], 2, { combatRng: NO_CRIT });
    const w = findEnemy(engine, 'warden');
    resetEnemy(findEnemy(engine, 'stalker'), 8, -8, 0, 999);
    resetEnemy(findEnemy(engine, 'cinder'), -8, -8, 0, 999);
    resetEnemy(w, 0, 5.0, 0, 999); // 距离 1.0 ≤ stopDistance 1.55：原地转向
    w.yaw = Math.PI;
    advance(engine, 0.5, {});
    // normalizeAngle(π) 归一化为 +π：从 +π 走最短弧（正向）转向 yaw=0 → 转 1.5 rad 后为 -(π-1.5)
    expect(w.yaw).toBeCloseTo(-(Math.PI - 1.5), 4);
    expect(w.x).toBeCloseTo(0, 9);
    expect(w.z).toBeCloseTo(5.0, 9);
    advance(engine, 0.8, {});
    expect(w.yaw).toBeCloseTo(0, 3);
  });

  it('warden 近战：windup 0.5s 后命中造成 12 伤害', () => {
    const engine = arenaEngine([], 2, { combatRng: NO_CRIT });
    const w = findEnemy(engine, 'warden');
    resetEnemy(findEnemy(engine, 'stalker'), 8, -8, 0, 999);
    resetEnemy(findEnemy(engine, 'cinder'), -8, -8, 0, 999);
    resetEnemy(w, 0, 4.5, 0, 0);
    const ev = advance(engine, 0.6, {});
    const hits = ofType(ev, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ damage: 12, blocked: false, source: 'melee', sourceId: w.id, hpAfter: 88 });
    expect(engine.state.player.hp).toBe(88);
  });
});

describe('敌人之间的分离与场地约束', () => {
  it('同位置生成的两名敌人会被推开，之后保持不重叠', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 2.5, 0, 999);
    resetEnemy(b, 0, 2.5, 0, 999);
    const minDist = a.radius + b.radius;
    for (let f = 0; f < 20; f++) {
      engine.update(0.05, inp({}));
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      expect(dist).toBeGreaterThanOrEqual(minDist - 1e-6);
    }
    expect(Math.hypot(a.x - b.x, a.z - b.z)).toBeGreaterThanOrEqual(minDist);
    expect(engine.state.player.hp).toBe(100);
  });

  it('敌人追击玩家时不会穿进障碍，也不会越出场地边界', () => {
    const engine = arenaEngine([], 3, { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    // 在所有敌人与玩家之间放一排柱子，并让他们从边缘出发
    engine.state.room.obstacles.push({ x: 0, z: 3.0, r: 2.0 }, { x: -4.0, z: 3.0, r: 2.0 }, { x: 4.0, z: 3.0, r: 2.0 });
    const r = engine.state.player.radius;
    for (let f = 0; f < 200; f++) {
      engine.update(0.05, inp({ moveX: Math.sin(f * 0.1) * 0.5, moveZ: Math.cos(f * 0.07) * 0.5 }));
      const s = engine.state;
      expect(Math.abs(s.player.x)).toBeLessThanOrEqual(9 - r + 1e-6);
      expect(Math.abs(s.player.z)).toBeLessThanOrEqual(9 - r + 1e-6);
      for (const o of s.room.obstacles) {
        expect(Math.hypot(s.player.x - o.x, s.player.z - o.z)).toBeGreaterThanOrEqual(o.r + r - 1e-6);
      }
      for (const e of s.enemies) {
        expect(Math.abs(e.x)).toBeLessThanOrEqual(9 - e.radius + 1e-6);
        expect(Math.abs(e.z)).toBeLessThanOrEqual(9 - e.radius + 1e-6);
        for (const o of s.room.obstacles) {
          expect(Math.hypot(e.x - o.x, e.z - o.z)).toBeGreaterThanOrEqual(o.r + e.radius - 1e-3); // 位置按 1e-4 精度存储
        }
      }
    }
  });
});

/* ------------------------------------------------------------------ */
/* 10. Boss 两阶段                                                       */
/* ------------------------------------------------------------------ */

/** 把 Boss 血量压到 135 后用一次真实攻击（14）打进阶段 2（121 ≤ 130），返回 Boss。 */
function enterBossPhase2(engine: RunEngine): EnemyState {
  const boss = placeBoss(engine, 0, 4.8, 0, 999);
  boss.hp = 135;
  engine.update(0.05, inp({ attack: true }));
  if (boss.phase !== 2) throw new Error('failed to enter phase 2');
  return boss;
}

interface BossLoopRecord {
  windups: { frame: number; attack: string; duration: number }[];
  shoots: { frame: number; attack: string; count: number; yaw: number }[];
  snapshots: { frame: number; attack: string; projectiles: ProjectileState[] }[];
}

/** 运行 frames 帧（无输入），记录 Boss 每次 windup / shoot 及出手当帧的全部弹丸快照。 */
function runBossLoop(engine: RunEngine, frames: number): BossLoopRecord {
  const rec: BossLoopRecord = { windups: [], shoots: [], snapshots: [] };
  for (let f = 0; f < frames; f++) {
    engine.update(0.05, inp({}));
    for (const ev of engine.state.events) {
      if (ev.type === 'enemyWindup') {
        rec.windups.push({ frame: f, attack: ev.attack, duration: ev.duration });
      } else if (ev.type === 'enemyShoot') {
        rec.shoots.push({ frame: f, attack: ev.attack, count: ev.count, yaw: ev.yaw });
        rec.snapshots.push({
          frame: f,
          attack: ev.attack,
          projectiles: engine.state.projectiles.map((pr) => ({ ...pr })),
        });
      }
    }
  }
  return rec;
}

function angleDeg(vx: number, vz: number): number {
  return (Math.atan2(vx, vz) * 180) / Math.PI;
}

describe('Boss：熔炉典狱长', () => {
  it('Boss 房只有 Boss：HP 260、phase 1、enraged=false、出生点与朝向', () => {
    const engine = bossEngine();
    const s = engine.state;
    expect(s.roomIndex).toBe(6);
    expect(s.room.isBoss).toBe(true);
    expect(s.room.name).toBe(ROOM_NAMES[6]);
    expect(s.enemies.length).toBe(1);
    const boss = s.enemies[0];
    if (!boss) throw new Error('boss missing');
    expect(boss.kind).toBe('boss');
    expect(boss.isBoss).toBe(true);
    expect(boss.name).toBe('熔炉典狱长');
    expect(boss.hp).toBe(260);
    expect(boss.maxHp).toBe(260);
    expect(boss.phase).toBe(1);
    expect(boss.enraged).toBe(false);
    expect(boss.x).toBe(BOSS_SPAWN.x);
    expect(boss.z).toBe(BOSS_SPAWN.z);
    const wantYaw = Math.atan2(PLAYER_SPAWN.x - BOSS_SPAWN.x, PLAYER_SPAWN.z - BOSS_SPAWN.z);
    expect(boss.yaw).toBeCloseTo(wantYaw, 9);
    expect(s.totalRooms).toBe(7);
    expect(s.player.x).toBe(0);
    expect(s.player.z).toBe(6);
    expect(s.player.yaw).toBeCloseTo(Math.PI, 9);
  });

  it('阶段 1：在近战距离以「重砸 → 扇形弹幕」交替出招；弹幕 5 发、±50° 扩散、单发 12 伤害、弹速 5.0', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 3.4, 0, 0); // 距玩家 2.6 = stopDistance：原地出招
    const rec = runBossLoop(engine, 216); // 10.8s
    expect(rec.windups.map((w) => w.attack)).toEqual(['slam', 'fan', 'slam', 'fan', 'slam', 'fan', 'slam']);
    expect(rec.windups.map((w) => w.attack)).not.toContain('ring');
    expect(rec.windups[0]?.duration).toBe(0.7);
    expect(rec.windups[1]?.duration).toBe(0.6);
    expect(rec.windups[0]?.frame).toBe(0);
    // 出手时刻：前后两次 windup 间距 ≈ windup + cooldown(1.0)
    const f0 = rec.windups[0]?.frame ?? 0;
    const f1 = rec.windups[1]?.frame ?? 0;
    expect(f1 - f0).toBeGreaterThanOrEqual(33);
    expect(f1 - f0).toBeLessThanOrEqual(36);

    expect(rec.shoots.map((sh) => sh.attack)).toEqual(['fan', 'fan', 'fan']);
    expect(rec.shoots.map((sh) => sh.count)).toEqual([5, 5, 5]);
    for (const sh of rec.shoots) expect(sh.yaw).toBeCloseTo(0, 6);
    for (const snap of rec.snapshots) {
      const owned = snap.projectiles.filter((pr) => pr.ownerId === boss.id);
      expect(owned.length).toBe(5);
      const speeds = owned.map((pr) => Math.hypot(pr.vx, pr.vz));
      for (const sp of speeds) expect(sp).toBeCloseTo(5.0, 9);
      for (const pr of owned) {
        expect(pr.ownerKind).toBe('boss');
        expect(pr.attack).toBe('fan');
        expect(pr.damage).toBe(12);
        expect(pr.radius).toBeCloseTo(0.28, 9);
        expect(pr.maxLife).toBe(4.0);
        expect(pr.remainingLife).toBeGreaterThan(3.6);
      }
      const angles = owned.map((pr) => angleDeg(pr.vx, pr.vz)).sort((a, b) => a - b);
      const want = [-50, -25, 0, 25, 50];
      angles.forEach((a, i) => expect(a).toBeCloseTo(want[i] as number, 2));
    }
    // 玩家开着无敌：弹幕命中被闪避、无 playerHit 事件、不掉血
    expect(boss.phase).toBe(1);
    expect(engine.state.player.hp).toBe(100);
    expect(engine.state.projectiles.length).toBeLessThanOrEqual(MAX_PROJECTILES);
  });

  it('阶段 2：HP ≤ 50% 自动进入 enraged，bossPhase 事件全程只发一次；弹幕变 7 发', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    const events: GameEvent[] = [];
    // 9 次攻击：260-126=134 > 130 → 仍是阶段 1
    for (let i = 0; i < 9; i++) {
      engine.update(0.05, inp({ attack: true }));
      events.push(...engine.state.events);
      if (i < 8) events.push(...advance(engine, 0.6, {}));
    }
    events.push(...advance(engine, 0.6, {}));
    expect(boss.hp).toBe(134);
    expect(boss.phase).toBe(1);
    expect(boss.enraged).toBe(false);
    expect(ofType(events, 'bossPhase').length).toBe(0);
    // 第 10 次攻击：134-14=120 ≤ 130 → 阶段 2
    engine.update(0.05, inp({ attack: true }));
    events.push(...engine.state.events);
    expect(boss.hp).toBe(120);
    expect(boss.phase).toBe(2);
    expect(boss.enraged).toBe(true);
    const phases = ofType(events, 'bossPhase');
    expect(phases.length).toBe(1);
    expect(phases[0]).toMatchObject({ phase: 2, x: boss.x, z: boss.z });
    expect(engine.state.effects.some((ef) => ef.kind === 'phase')).toBe(true);
    // 继续打到死：bossPhase 不再发出
    const rest = advance(engine, 8.0, { attack: true });
    events.push(...rest);
    expect(boss.hp).toBe(0);
    expect(engine.state.phase).toBe('victory');
    expect(ofType(events, 'bossPhase').length).toBe(1);
    expect(ofType(events, 'victory').length).toBe(1);
    expect(ofType(rest, 'bossPhase').length).toBe(0);
  });

  it('阶段 1 的扇形弹幕若命中未格挡的玩家：单发 12 伤害（同一波可多发命中）', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    const boss = placeBoss(engine, 0, 3.4, 0, 0);
    // 玩家在正前方 2.6m：扇形中央 1 发命中（±25° 的离轴距离 1.1m > 0.73 不会命中）
    // 时间线：slam windup 0.7s（帧 0..13，帧 13 命中 18）→ 冷却 1.0s → 帧 33 起 fan windup 0.6s → 帧 45 发射 → 约帧 53 中央弹丸命中 12
    const ev = advance(engine, 3.0, {});
    expect(ofType(ev, 'enemyShoot').length).toBe(1); // 只到 fan 出手（下一次 slam 起手在 3.0s 之后）
    const hits = ofType(ev, 'playerHit');
    expect(hits.map((h) => h.damage)).toEqual([18, 12]);
    expect(hits.map((h) => h.source)).toEqual(['slam', 'projectile']);
    expect(engine.state.player.hp).toBe(100 - 18 - 12);
    expect(boss.hp).toBe(260);
  });

  it('阶段 2：移速 ×1.4、冷却 ×0.75；循环为 重砸 → 扇形(7 发) → 重砸 → 环形(12 发均匀)', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = enterBossPhase2(engine);
    expect(boss.phase).toBe(2);
    expect(boss.enraged).toBe(true);
    // 冷却与移速参数：重新布置后 12s 的循环
    resetEnemy(boss, 0, 3.4, 0, 0);
    boss.hp = 121;
    const rec = runBossLoop(engine, 240);
    expect(rec.windups.map((w) => w.attack).slice(0, 8)).toEqual(['slam', 'fan', 'slam', 'ring', 'slam', 'fan', 'slam', 'ring']);
    expect(rec.windups[0]?.duration).toBe(0.7);
    expect(rec.windups[1]?.duration).toBe(0.6);
    expect(rec.windups[3]?.duration).toBe(0.65);
    // 冷却 ×0.75 后的间隔上限检查：
    const d1 = (rec.windups[1]?.frame ?? 0) - (rec.windups[0]?.frame ?? 0);
    expect(d1).toBeGreaterThanOrEqual(27);
    expect(d1).toBeLessThanOrEqual(33);
    // 阶段 1 的对应间隔约 34 帧，阶段 2 明显更短
    const shoots = rec.shoots.slice(0, 4);
    expect(shoots.map((sh) => sh.attack)).toEqual(['fan', 'ring', 'fan', 'ring']);
    expect(shoots.map((sh) => sh.count)).toEqual([7, 12, 7, 12]);

    // 扇形 7 发：从 -50° 到 +50° 均匀 7 个方向
    const fanSnap = rec.snapshots.find((sn) => sn.attack === 'fan');
    if (!fanSnap) throw new Error('no fan snapshot');
    const fanProj = fanSnap.projectiles.filter((pr) => pr.attack === 'fan' && pr.ownerId === boss.id);
    expect(fanProj.length).toBe(7);
    for (const pr of fanProj) {
      expect(Math.hypot(pr.vx, pr.vz)).toBeCloseTo(5.0, 9);
      expect(pr.damage).toBe(12);
      expect(pr.ownerKind).toBe('boss');
    }
    const fanAngles = fanProj.map((pr) => angleDeg(pr.vx, pr.vz)).sort((a, b) => a - b);
    for (let i = 0; i < 7; i++) {
      expect(fanAngles[i] as number).toBeCloseTo(-50 + (100 / 6) * i, 2);
    }

    // 环形 12 发：向四周均匀（每 30° 一发）、弹速 4.2、伤害 10
    const ringSnap = rec.snapshots.find((sn) => sn.attack === 'ring');
    if (!ringSnap) throw new Error('no ring snapshot');
    const ringProj = ringSnap.projectiles.filter((pr) => pr.attack === 'ring' && pr.ownerId === boss.id);
    expect(ringProj.length).toBe(12);
    for (const pr of ringProj) {
      expect(Math.hypot(pr.vx, pr.vz)).toBeCloseTo(4.2, 9);
      expect(pr.damage).toBe(10);
      expect(pr.ownerKind).toBe('boss');
      expect(pr.radius).toBeCloseTo(0.26, 9);
      expect(pr.maxLife).toBe(4.0);
    }
    const ringAngles = ringProj
      .map((pr) => {
        const a = angleDeg(pr.vx, pr.vz);
        return a < -1e-6 ? a + 360 : a;
      })
      .sort((a, b) => a - b);
    for (let i = 0; i < 12; i++) {
      expect(ringAngles[i] as number).toBeCloseTo(i * 30, 2);
    }
    expect(engine.state.player.hp).toBe(100);
    expect(boss.phase).toBe(2);
  });

  it('阶段 2 移速 ×1.4：同样 1 秒，1 阶段走 2.0m、2 阶段走 2.8m', () => {
    const p1 = bossEngine([], { combatRng: NO_CRIT });
    p1.debugSetInvincible(true);
    const b1 = placeBoss(p1, 0, -2, 0, 999);
    advance(p1, 1.0, {});
    expect(b1.z).toBeCloseTo(0, 4);

    const p2 = bossEngine([], { combatRng: NO_CRIT });
    p2.debugSetInvincible(true);
    const b2 = enterBossPhase2(p2);
    resetEnemy(b2, 0, -2, 0, 999);
    advance(p2, 1.0, {});
    expect(b2.z).toBeCloseTo(0.8, 3);
    expect(b2.phase).toBe(2);
  });

  it('阶段 2 冷却 ×0.75：同样 3.2s 内 1 阶段最多 2 次出手，2 阶段可完成 3 次 windup 起手', () => {
    // 阶段 1：slam@0 → fan@~34 → slam@~66（第三次起手在 ~66 帧 = 3.3s 外）→ 3.2s（64 帧）内 2 次起手
    const e1 = bossEngine([], { combatRng: NO_CRIT });
    e1.debugSetInvincible(true);
    placeBoss(e1, 0, 3.4, 0, 0);
    const r1 = runBossLoop(e1, 64);
    expect(r1.windups.length).toBe(2);
    // 阶段 2：slam@0 → fan@~29 → slam@~56 → 64 帧内 3 次起手
    const e2 = bossEngine([], { combatRng: NO_CRIT });
    e2.debugSetInvincible(true);
    const b2 = enterBossPhase2(e2);
    resetEnemy(b2, 0, 3.4, 0, 0);
    const r2 = runBossLoop(e2, 64);
    expect(r2.windups.length).toBe(3);
    expect(r2.windups.map((w) => w.attack)).toEqual(['slam', 'fan', 'slam']);
    expect((r2.windups[1]?.frame ?? 0) - (r2.windups[0]?.frame ?? 0)).toBeLessThan(
      (r1.windups[1]?.frame ?? 0) - (r1.windups[0]?.frame ?? 0),
    );
  });

  it('持续格挡可顶住阶段 2 的完整循环（重砸 5.4 / 弹幕单发 3.0），玩家存活', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    const boss = enterBossPhase2(engine);
    expect(boss.phase).toBe(2);
    expect(engine.state.player.hp).toBe(100);
    resetEnemy(boss, 0, 3.4, 0, 0); // 2.6m：重砸半径内、扇形/环形正对玩家
    boss.hp = 121;
    const events = advance(engine, 8.5, { block: true }); // 170 帧：覆盖 slam,fan,slam,ring,slam,fan 共 6 次命中
    const hits = ofType(events, 'playerHit');
    // fan 7 发中央 1 发命中：12 × 0.3 = 3.6；ring 12 发朝向玩家的一发命中：10 × 0.3 = 3.0；slam 18 × 0.3 = 5.4
    expect(hits.map((h) => h.damage)).toEqual([5.4, 3.6, 5.4, 3, 5.4, 3.6]);
    expect(hits.map((h) => h.source)).toEqual(['slam', 'projectile', 'slam', 'projectile', 'slam', 'projectile']);
    expect(hits.every((h) => h.blocked === true)).toBe(true);
    expect(ofType(events, 'block').length).toBe(6);
    expect(ofType(events, 'parry').length).toBe(0);
    expect(engine.state.player.hp).toBeCloseTo(100 - 26.4, 6);
    expect(engine.state.player.alive).toBe(true);
    expect(engine.state.phase).toBe('combat');
    // 期间 Boss 出手记录：2 次 slam、2 次 fan(7)、2 次 ring(12)
    const shoots = ofType(events, 'enemyShoot');
    expect(shoots.map((s) => s.count)).toEqual([7, 12, 7]);
    const windups = ofType(events, 'enemyWindup').map((w) => w.attack);
    // 8.5s 内 6 次结算 + 第 7 个起手（下一轮循环首招 slam 已开始 windup，但尚未结算）
    expect(windups).toEqual(['slam', 'fan', 'slam', 'ring', 'slam', 'fan', 'slam']);
  });

  it('真实攻击击杀 Boss：12 次普攻击满终结槽 → 烈焰回旋斩 35 → 5 次普攻收尾 → victory，统计正确', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    const first = advance(engine, 6.0, { attack: true });
    expect(ofType(first, 'hit').filter((h) => h.source === 'attack').length).toBe(10);
    expect(boss.hp).toBe(120);
    expect(boss.phase).toBe(2);
    expect(ofType(first, 'bossPhase').length).toBe(1);
    const second = advance(engine, 20.0, { attack: true });
    const all = [...first, ...second];
    const s = engine.state;
    expect(s.phase).toBe('victory');
    expect(s.enemies.length).toBe(0);
    expect(s.room.cleared).toBe(true);
    expect(s.room.isBoss).toBe(true);
    expect(s.rewardOptions).toEqual([]);
    expect(s.projectiles).toEqual([]);
    const attackHits = ofType(all, 'hit').filter((h) => h.source === 'attack');
    // 前 10 次普通命中（半血进阶段 2）→ 再 2 次普攻充能满 → 下一刀自动触发终结技（14×2.5=35）→ 5 次普攻收尾
    expect(attackHits.length).toBe(18);
    expect(attackHits.filter((h) => h.damage === 14).length).toBe(17);
    expect(attackHits[12]?.damage).toBe(35);
    expect(attackHits.every((h) => h.crit === false)).toBe(true);
    expect(attackHits[17]?.killed).toBe(true);
    expect(attackHits[16]?.killed).toBe(false);
    const finishers = ofType(all, 'finisher');
    expect(finishers.length).toBe(1);
    expect(finishers[0]).toMatchObject({ damage: 35, hits: 1, radius: 3.2 });
    expect(ofType(all, 'finisherReady').length).toBe(1);
    const deaths = ofType(all, 'enemyDeath');
    expect(deaths.length).toBe(1);
    expect(deaths[0]).toMatchObject({ targetId: boss.id, enemyKind: 'boss', embers: 100, source: 'attack' });
    const victories = ofType(all, 'victory');
    expect(victories.length).toBe(1);
    expect(victories[0]).toMatchObject({ seed: s.seed, embers: 100, kills: 1, hp: 100 });
    expect(ofType(all, 'bossPhase').length).toBe(1);
    expect(s.stats.kills).toBe(1);
    expect(s.stats.embers).toBe(100);
    expect(s.stats.roomsCleared).toBe(7);
    expect(s.stats.damageDealt).toBe(273);
    expect(s.player.hp).toBe(100);
    // victory 后：update 清空事件并不再战斗，chooseUpgrade 无效
    engine.update(0.05, inp({ attack: true, moveX: 1, skill: true, block: true }));
    expect(engine.state.events).toEqual([]);
    expect(engine.state.phase).toBe('victory');
    expect(engine.chooseUpgrade(0)).toBe(false);
    expect(engine.state.phase).toBe('victory');
  });

  it('Boss 掉血到 0 的致命一击（从 >50% 直接击杀）不会先切阶段再死亡（不推 bossPhase）', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    engine.debugSetInvincible(true);
    const boss = placeBoss(engine, 0, 4.8, 0, 999);
    boss.hp = 10; // 仍 > 50%? 10 ≤ 130 但 phase 字段仍是 1（模拟一次致命高伤害直接跨过阈值）
    engine.update(0.05, inp({ attack: true }));
    const ev = engine.state.events.slice();
    expect(ofType(ev, 'bossPhase').length).toBe(0);
    expect(ofType(ev, 'enemyDeath').length).toBe(1);
    expect(ofType(ev, 'victory').length).toBe(1);
    expect(engine.state.phase).toBe('victory');
  });
});

/* ------------------------------------------------------------------ */
/* 11. 房间流转 / 奖励 / 调试辅助                                         */
/* ------------------------------------------------------------------ */

describe('整局流程：清房 → reward → 三选一 → 下一房 → Boss → victory', () => {
  it('初始状态字段完整且与数据表一致', () => {
    const engine = new RunEngine('initial-seed');
    const s = engine.state;
    expect(s.seed).toBe('initial-seed');
    expect(s.phase).toBe('combat');
    expect(s.roomIndex).toBe(0);
    expect(s.totalRooms).toBe(7);
    expect(s.room.index).toBe(0);
    expect(s.room.name).toBe(ROOM_TEMPLATES[0]?.name);
    expect(s.room.isBoss).toBe(false);
    expect(s.room.cleared).toBe(false);
    expect(s.room.obstacles.length).toBe(ROOM_TEMPLATES[0]?.pillars.length);
    expect(s.player).toMatchObject({
      x: 0,
      z: 6,
      hp: 100,
      maxHp: 100,
      alive: true,
      blocking: false,
      parryWindowRemaining: 0,
      parryCooldownRemaining: 0,
      blockReduction: 0.7,
      invulnerableRemaining: 0,
      attackCooldown: 0,
      attackCooldownMax: 0.55,
      skillCooldown: 0,
      skillCooldownMax: 6,
      damage: 14,
      critChance: 0.05,
      critMultiplier: 2,
      moveSpeed: 4.2,
      radius: 0.45,
    });
    expect(s.player.yaw).toBeCloseTo(Math.PI, 9);
    expect(s.enemies.length).toBe(2);
    expect(s.enemies.map((e) => e.kind).sort()).toEqual([...(ROOM_TEMPLATES[0]?.enemies ?? [])].sort());
    for (const e of s.enemies) {
      expect(e.hp).toBe(e.maxHp);
      expect(e.hp).toBe(ENEMY_DEFS[e.kind === 'boss' ? 'stalker' : e.kind].maxHp);
      expect(e.state).toBe('chase');
      expect(e.phase).toBe(1);
      expect(e.enraged).toBe(false);
      expect(e.isBoss).toBe(false);
      expect(e.burnStacks).toBe(0);
      expect(e.burnRemaining).toBe(0);
      expect(e.slowStacks).toBe(0);
      expect(e.slowRemaining).toBe(0);
      expect(e.staggerRemaining).toBe(0);
      expect(e.frozenRemaining).toBe(0);
      expect(e.pendingAttack).toBeNull();
      expect(e.windupRemaining).toBe(0);
      expect(e.x).toBeLessThan(6 - 0.45 - 1.0); // 出生点在玩家前方
      const wantYaw = Math.atan2(0 - e.x, 6 - e.z);
      expect(e.yaw).toBeCloseTo(wantYaw, 9);
    }
    expect(new Set(s.enemies.map((e) => e.id)).size).toBe(s.enemies.length);
    expect(s.projectiles).toEqual([]);
    expect(s.effects).toEqual([]);
    expect(s.upgrades).toEqual(createEmptyUpgrades());
    expect(s.rewardOptions).toEqual([]);
    expect(s.frostPrison).toEqual({ hits: 0, required: 0 });
    expect(s.stats).toEqual({ kills: 0, embers: 0, roomsCleared: 0, elapsed: 0, damageDealt: 0 });
    expect(s.events).toEqual([]);
  });

  it('清空普通房 → reward：房清标记、事件（enemyDeath/roomClear）、统计与三选一选项', () => {
    const engine = new RunEngine('clear-room-0');
    engine.state.events.length = 0;
    engine.debugKillAllEnemies();
    const s = engine.state;
    const ev = s.events.slice();
    expect(s.phase).toBe('reward');
    expect(s.room.cleared).toBe(true);
    expect(s.enemies).toEqual([]);
    expect(s.rewardOptions.length).toBe(3);
    expect(new Set(s.rewardOptions).size).toBe(3);
    expect(s.rewardOptions).toEqual(drawRewardOptions('clear-room-0', 0, createEmptyUpgrades()));
    expect(s.stats.kills).toBe(2);
    expect(s.stats.embers).toBe(20);
    expect(s.stats.roomsCleared).toBe(1);
    const deaths = ofType(ev, 'enemyDeath');
    expect(deaths.length).toBe(2);
    expect(deaths.map((d) => d.enemyKind)).toEqual(['stalker', 'stalker']);
    expect(deaths.map((d) => d.embers)).toEqual([10, 10]);
    const clears = ofType(ev, 'roomClear');
    expect(clears.length).toBe(1);
    expect(clears[0]).toMatchObject({ roomIndex: 0, roomName: ROOM_NAMES[0] });
    expect(s.effects.some((ef) => ef.kind === 'death')).toBe(true);
  });

  it('reward 阶段不推进战斗、不增长 elapsed；update 只清空事件', () => {
    const engine = new RunEngine('reward-frozen');
    engine.debugKillAllEnemies();
    engine.update(0.05, inp({}));
    const s = engine.state;
    expect(s.phase).toBe('reward');
    expect(s.events).toEqual([]);
    const before = snapshot({ ...s, events: [] });
    const rewardOptionsBefore = s.rewardOptions.slice();
    engine.update(0.5, inp({ attack: true, moveX: 1, moveZ: 1, skill: true, block: true }));
    engine.update(0.05, inp({ attack: true, turn: 1 }));
    expect(snapshot({ ...engine.state, events: [] })).toBe(before);
    expect(engine.state.rewardOptions).toEqual(rewardOptionsBefore);
    expect(engine.state.stats.elapsed).toBe(0);
    expect(engine.state.player.attackCooldown).toBe(0);
    expect(engine.state.roomIndex).toBe(0);
  });

  it('chooseUpgrade：仅在 reward 且 index 合法时生效，否则返回 false 且状态不变', () => {
    const engine = new RunEngine('choose-validation');
    // combat 阶段无效
    expect(engine.chooseUpgrade(0)).toBe(false);
    expect(engine.state.roomIndex).toBe(0);
    expect(engine.state.phase).toBe('combat');
    engine.debugKillAllEnemies();
    const rewardJson = snapshot({ ...engine.state, events: [] });
    for (const bad of [-1, 3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 100]) {
      expect(engine.chooseUpgrade(bad)).toBe(false);
    }
    expect(snapshot({ ...engine.state, events: [] })).toBe(rewardJson);
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.upgrades).toEqual(createEmptyUpgrades());

    const chosenId = engine.state.rewardOptions[1];
    if (!chosenId) throw new Error('missing reward option');
    engine.state.events.length = 0;
    expect(engine.chooseUpgrade(1)).toBe(true);
    const s = engine.state;
    expect(s.phase).toBe('combat');
    expect(s.roomIndex).toBe(1);
    expect(s.room.name).toBe(ROOM_NAMES[1]);
    expect(s.room.cleared).toBe(false);
    expect(s.rewardOptions).toEqual([]);
    expect(s.upgrades[chosenId]).toBe(1);
    const others = UPGRADE_IDS.filter((id) => id !== chosenId);
    for (const id of others) expect(s.upgrades[id]).toBe(0);
    const ev = s.events.slice();
    const chosen = ofType(ev, 'rewardChosen');
    expect(chosen.length).toBe(1);
    expect(chosen[0]).toMatchObject({
      upgradeId: chosenId,
      upgradeName: UPGRADE_BY_ID[chosenId].name,
      stacks: 1,
      roomIndex: 0,
      nextRoomIndex: 1,
    });
    // 新房间：敌人重新按模板生成，玩家回到出生点、朝向重置为 π
    expect(s.enemies.length).toBe(ROOM_TEMPLATES[1]?.enemies.length);
    expect(s.enemies.map((e) => e.kind).sort()).toEqual([...(ROOM_TEMPLATES[1]?.enemies ?? [])].sort());
    expect(s.player.x).toBe(0);
    expect(s.player.z).toBe(6);
    expect(s.player.yaw).toBeCloseTo(Math.PI, 9);
    expect(s.player.attackCooldown).toBe(0);
    expect(s.player.skillCooldown).toBe(0);
    expect(s.projectiles).toEqual([]);
    // 旧敌人 id 不复用
    expect(new Set(s.enemies.map((e) => e.id)).size).toBe(s.enemies.length);
    // 再次调用无效
    expect(engine.chooseUpgrade(0)).toBe(false);
  });

  it('已满层的升级即使出现在选项里也不会被重复选中（拒绝后保持 reward）', () => {
    const engine = new RunEngine('choose-maxed');
    engine.debugKillAllEnemies();
    const offered = engine.state.rewardOptions[0];
    if (!offered) throw new Error('missing reward option');
    engine.state.upgrades[offered] = 2; // 人为标记为已满
    const before = snapshot({ ...engine.state, events: [] });
    expect(engine.chooseUpgrade(0)).toBe(false);
    expect(snapshot({ ...engine.state, events: [] })).toBe(before);
    expect(engine.state.phase).toBe('reward');
    expect(engine.state.roomIndex).toBe(0);
    // 恢复后可以选择
    engine.state.upgrades[offered] = 0;
    expect(engine.chooseUpgrade(0)).toBe(true);
    expect(engine.state.upgrades[offered]).toBe(1);
    expect(engine.state.roomIndex).toBe(1);
  });

  it('同 seed 同选择序列 → 整局可逐字节复现；不同 seed 同操作序列状态不同', () => {
    const play = (seed: string): string => {
      const engine = new RunEngine(seed);
      engine.debugKillAllEnemies();
      engine.chooseUpgrade(0);
      const states: string[] = [snapshot(engine.state)];
      engine.update(0.05, inp({ moveZ: 1, attack: true }));
      states.push(snapshot({ ...engine.state, events: [] }));
      engine.debugKillAllEnemies();
      engine.chooseUpgrade(1);
      states.push(snapshot(engine.state));
      return states.join('\n');
    };
    expect(play('replay-seed')).toBe(play('replay-seed'));
    expect(play('replay-seed')).not.toBe(play('replay-seed-2'));
  });

  it('完整一局（调试清房）：6 次三选一 → Boss；22 击杀、354 余烬、7 房清空、victory', () => {
    const engine = new RunEngine('full-run-debug');
    const log: GameEvent[] = [];
    const order: number[] = [];
    const pickOrder: UpgradeId[] = [];
    let rewards = 0;
    let guard = 0;
    while (engine.state.phase !== 'victory' && guard++ < 80) {
      const s = engine.state;
      if (s.phase === 'combat') {
        order.push(s.roomIndex);
        expect(s.enemies.length).toBeGreaterThan(0);
        expect(s.room.cleared).toBe(false);
        expect(s.rewardOptions).toEqual([]);
        engine.state.events.length = 0;
        engine.debugKillAllEnemies();
        log.push(...engine.state.events);
      } else if (s.phase === 'reward') {
        const opts = s.rewardOptions.slice();
        expect(opts.length).toBe(3);
        expect(new Set(opts).size).toBe(3);
        for (const id of opts) expect(s.upgrades[id]).toBeLessThan(2);
        expect(s.enemies).toEqual([]);
        expect(s.room.cleared).toBe(true);
        expect(s.stats.roomsCleared).toBe(s.roomIndex + 1);
        const pick = opts[0] as UpgradeId;
        pickOrder.push(pick);
        engine.state.events.length = 0;
        expect(engine.chooseUpgrade(0)).toBe(true);
        log.push(...engine.state.events);
        rewards++;
      } else {
        break;
      }
    }
    const s = engine.state;
    expect(s.phase).toBe('victory');
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(rewards).toBe(6);
    expect(pickOrder.length).toBe(6);
    expect(s.stats.kills).toBe(22);
    expect(s.stats.embers).toBe(354);
    expect(s.stats.roomsCleared).toBe(7);
    expect(s.roomIndex).toBe(6);
    expect(s.room.isBoss).toBe(true);
    expect(s.room.cleared).toBe(true);
    expect(s.rewardOptions).toEqual([]);
    expect(s.projectiles).toEqual([]);
    // 升级层数合计 6，且每次选择后层数 ≤ 2
    let totalStacks = 0;
    for (const id of UPGRADE_IDS) {
      expect(s.upgrades[id]).toBeGreaterThanOrEqual(0);
      expect(s.upgrades[id]).toBeLessThanOrEqual(2);
      totalStacks += s.upgrades[id];
    }
    expect(totalStacks).toBe(6);

    // 事件
    const clears = ofType(log, 'roomClear');
    expect(clears.map((c) => c.roomIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(clears.map((c) => c.roomName)).toEqual(ROOM_NAMES.slice(0, 6));
    const deaths = ofType(log, 'enemyDeath');
    expect(deaths.length).toBe(22);
    expect(deaths.filter((d) => d.enemyKind === 'boss').length).toBe(1);
    expect(deaths[deaths.length - 1]?.enemyKind).toBe('boss');
    expect(deaths[deaths.length - 1]?.embers).toBe(100);
    expect(deaths.reduce((sum, d) => sum + d.embers, 0)).toBe(354);
    const phases = ofType(log, 'bossPhase');
    expect(phases.length).toBe(1);
    expect(phases[0]?.phase).toBe(2);
    const chosen = ofType(log, 'rewardChosen');
    expect(chosen.length).toBe(6);
    expect(chosen.map((c) => c.roomIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(chosen.map((c) => c.nextRoomIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(chosen.map((c) => c.upgradeId)).toEqual(pickOrder);
    // 每次选择后的累计层数正确
    const running: Record<string, number> = {};
    for (const c of chosen) {
      running[c.upgradeId] = (running[c.upgradeId] ?? 0) + 1;
      expect(c.stacks).toBe(running[c.upgradeId]);
      expect(c.upgradeName).toBe(UPGRADE_BY_ID[c.upgradeId].name);
    }
    const victories = ofType(log, 'victory');
    expect(victories.length).toBe(1);
    expect(victories[0]).toMatchObject({
      seed: 'full-run-debug',
      embers: 354,
      kills: 22,
      hp: s.player.maxHp,
    });
    expect(s.player.hp).toBe(s.player.maxHp);
    expect(ofType(log, 'defeat').length).toBe(0);
    // 期间没有真实战斗流逝：elapsed 为 0（debug 清房不调用 update）
    expect(s.stats.elapsed).toBe(0);
  });

  it('升级进阶门槛：击败普通 6 号房并选完升级后直接进入 Boss 房（roomIndex 6）', () => {
    const engine = new RunEngine('reach-boss');
    for (let i = 0; i < 6; i++) {
      expect(engine.state.roomIndex).toBe(i);
      expect(engine.state.room.isBoss).toBe(false);
      engine.debugKillAllEnemies();
      expect(engine.state.phase).toBe('reward');
      expect(engine.chooseUpgrade(0)).toBe(true);
    }
    const s = engine.state;
    expect(s.roomIndex).toBe(6);
    expect(s.phase).toBe('combat');
    expect(s.room.isBoss).toBe(true);
    expect(s.room.name).toBe(ROOM_NAMES[6]);
    expect(s.enemies.length).toBe(1);
    expect(s.enemies[0]?.kind).toBe('boss');
    expect(s.enemies[0]?.hp).toBe(BOSS_DEF.maxHp);
    expect(s.stats.roomsCleared).toBe(6);
    expect(s.stats.kills).toBe(21);
    expect(s.stats.embers).toBe(254);
  });
});

describe('调试辅助方法', () => {
  it('debugKillAllEnemies：Boss 房直接胜利，事件/统计/效果与真实击杀一致', () => {
    const engine = bossEngine([], { combatRng: NO_CRIT });
    const bossId = engine.state.enemies[0]?.id;
    expect(bossId).toBeTypeOf('number');
    engine.state.events.length = 0;
    engine.debugKillAllEnemies();
    const s = engine.state;
    const ev = s.events.slice();
    expect(s.phase).toBe('victory');
    expect(s.room.cleared).toBe(true);
    expect(s.enemies).toEqual([]);
    expect(s.rewardOptions).toEqual([]);
    expect(s.stats.kills).toBe(1);
    expect(s.stats.embers).toBe(100);
    expect(s.stats.roomsCleared).toBe(7);
    expect(s.stats.damageDealt).toBe(266);
    expect(ofType(ev, 'hit').filter((h) => h.targetId === bossId).length).toBe(19);
    expect(ofType(ev, 'bossPhase').length).toBe(1);
    expect(ofType(ev, 'bossPhase')[0]?.phase).toBe(2);
    expect(ofType(ev, 'freeze').length).toBe(0);
    expect(ofType(ev, 'enemyDeath').length).toBe(1);
    expect(ofType(ev, 'enemyDeath')[0]).toMatchObject({ enemyKind: 'boss', embers: 100, source: 'attack' });
    expect(ofType(ev, 'roomClear').length).toBe(0);
    expect(ofType(ev, 'victory').length).toBe(1);
    expect(ofType(ev, 'victory')[0]).toMatchObject({ seed: s.seed, embers: 100, kills: 1 });
    // 幂等：再次调用不重复发事件/奖励
    engine.state.events.length = 0;
    engine.debugKillAllEnemies();
    expect(engine.state.events).toEqual([]);
    expect(engine.state.phase).toBe('victory');
    expect(engine.state.stats.kills).toBe(1);
    expect(engine.chooseUpgrade(0)).toBe(false);
  });

  it('debugKillAllEnemies：普通房按敌人顺序逐个击杀并触发余烬新星；非 combat 阶段无效', () => {
    const engine = arenaEngine(['ember_nova'], 2, { combatRng: NO_CRIT });
    const before = engine.state.enemies.map((e) => e.id);
    engine.state.events.length = 0;
    const killsBefore = engine.state.stats.kills;
    const embersBefore = engine.state.stats.embers;
    engine.debugKillAllEnemies();
    const s = engine.state;
    const ev = s.events.slice();
    expect(s.phase).toBe('reward');
    expect(s.stats.kills).toBe(killsBefore + 3);
    expect(s.stats.embers).toBe(embersBefore + 10 + 12 + 18);
    expect(s.room.cleared).toBe(true);
    const deaths = ofType(ev, 'enemyDeath');
    expect(deaths.map((d) => d.targetId)).toEqual(before);
    expect(ofType(ev, 'nova').length).toBeGreaterThanOrEqual(1);
    expect(ofType(ev, 'nova')[0]?.damage).toBe(8);
    expect(ofType(ev, 'roomClear').length).toBe(1);
    // reward 阶段再次调用：不产生新事件、不改状态
    engine.state.events.length = 0;
    const snap = snapshot({ ...engine.state, events: [] });
    engine.debugKillAllEnemies();
    expect(engine.state.events).toEqual([]);
    expect(snapshot({ ...engine.state, events: [] })).toBe(snap);
    // victory / defeat 阶段同样无效
    const v = bossEngine();
    v.debugKillAllEnemies();
    v.state.events.length = 0;
    v.debugKillAllEnemies();
    expect(v.state.events).toEqual([]);
    expect(v.state.phase).toBe('victory');
  });

  it('debugSetPlayerHp：钳制 0..maxHp；≤0 时下一次 update 进入 defeat；非有限输入忽略', () => {
    const engine = new RunEngine('debug-hp');
    parkAll(engine);
    engine.debugSetPlayerHp(150);
    expect(engine.state.player.hp).toBe(100);
    engine.debugSetPlayerHp(42.5);
    expect(engine.state.player.hp).toBe(42.5);
    expect(engine.state.phase).toBe('combat');
    engine.debugSetPlayerHp(-10);
    expect(engine.state.player.hp).toBe(0);
    expect(engine.state.phase).toBe('combat'); // 尚未 update：仍为 combat，hp 已为 0
    expect(engine.state.player.hp).toBe(0);
    engine.update(0.05, inp({}));
    const ev = engine.state.events.slice();
    expect(engine.state.phase).toBe('defeat');
    expect(engine.state.player.alive).toBe(false);
    const defeats = ofType(ev, 'defeat');
    expect(defeats.length).toBe(1);
    expect(defeats[0]).toMatchObject({ seed: 'debug-hp', roomIndex: 0, embers: 0, kills: 0 });
    expect(ofType(ev, 'playerHit').length).toBe(0);
    engine.update(0.05, inp({}));
    expect(engine.state.events).toEqual([]);
    expect(engine.state.phase).toBe('defeat');

    const engine2 = new RunEngine('debug-hp-2');
    parkAll(engine2);
    engine2.debugSetPlayerHp(Number.NaN);
    expect(engine2.state.player.hp).toBe(100);
    engine2.debugSetPlayerHp(Number.POSITIVE_INFINITY);
    expect(engine2.state.player.hp).toBe(100);
    engine2.debugSetPlayerHp(0);
    expect(engine2.state.player.hp).toBe(0);
    engine2.update(0.05, inp({}));
    expect(engine2.state.phase).toBe('defeat');
  });

  it('debugSetPlayerHp 配合真实伤害：HP 归零的同一帧 defeat（玩家 hit 事件正常记录）', () => {
    const engine = new RunEngine('debug-hp-3');
    parkAll(engine);
    engine.debugSetPlayerHp(7);
    engine.state.events.length = 0;
    injectProjectile(engine, { ownerId: 1, ownerKind: 'stalker', x: 0, z: 6, damage: 11 });
    engine.update(0.05, inp({}));
    const ev = engine.state.events.slice();
    expect(engine.state.phase).toBe('defeat');
    const hits = ofType(ev, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ damage: 11, hpAfter: 0, negated: 0, blocked: false });
    expect(ofType(ev, 'defeat').length).toBe(1);
    expect(ofType(ev, 'defeat')[0]).toMatchObject({ roomIndex: 0, kills: 0, embers: 0 });
  });

  it('debugSkipToRoom：切换到 0..6 并重建该房，保留 HP 与 upgrades；非法 index 忽略', () => {
    const engine = new RunEngine('debug-skip');
    engine.debugKillAllEnemies();
    const firstPick = engine.state.rewardOptions[0];
    if (!firstPick) throw new Error('missing reward option');
    expect(engine.chooseUpgrade(0)).toBe(true); // 进入 1 号房
    engine.debugSetPlayerHp(77);
    engine.state.events.length = 0;
    const upgradesBefore = snapshot(engine.state.upgrades);
    const maxHpBefore = engine.state.player.maxHp;
    const statsBefore = snapshot(engine.state.stats);

    engine.debugSkipToRoom(6);
    let s = engine.state;
    expect(s.roomIndex).toBe(6);
    expect(s.phase).toBe('combat');
    expect(s.room.isBoss).toBe(true);
    expect(s.room.name).toBe(ROOM_NAMES[6]);
    expect(s.room.cleared).toBe(false);
    expect(s.enemies.length).toBe(1);
    expect(s.enemies[0]?.kind).toBe('boss');
    expect(s.enemies[0]?.hp).toBe(BOSS_DEF.maxHp);
    expect(s.player.hp).toBe(77);
    expect(s.player.maxHp).toBe(maxHpBefore);
    expect(s.player.alive).toBe(true);
    expect(s.player.x).toBe(0);
    expect(s.player.z).toBe(6);
    expect(s.player.yaw).toBeCloseTo(Math.PI, 9);
    expect(s.player.attackCooldown).toBe(0);
    expect(s.player.skillCooldown).toBe(0);
    expect(s.player.blocking).toBe(false);
    expect(snapshot(s.upgrades)).toBe(upgradesBefore);
    expect(s.upgrades[firstPick]).toBe(1);
    expect(s.rewardOptions).toEqual([]);
    expect(s.projectiles).toEqual([]);
    expect(s.effects).toEqual([]);
    expect(snapshot(s.stats)).toBe(statsBefore);
    expect(snapshot(generateRoomPlan(s.seed, 6).obstacles)).toBe(snapshot(s.room.obstacles));

    // 非法 index：忽略
    for (const bad of [-1, 7, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      engine.debugSkipToRoom(bad);
    }
    expect(engine.state.roomIndex).toBe(6);
    expect(engine.state.enemies.length).toBe(1);
    expect(engine.state.enemies[0]?.kind).toBe('boss');
    expect(snapshot({ ...engine.state, events: [] })).toBe(snapshot({ ...s, events: [] }));

    // 切到普通房 2：重建该房，HP/upgrades 保留
    engine.debugSkipToRoom(2);
    s = engine.state;
    expect(s.roomIndex).toBe(2);
    expect(s.room.isBoss).toBe(false);
    expect(s.room.name).toBe(ROOM_NAMES[2]);
    expect(s.phase).toBe('combat');
    expect(s.enemies.map((e) => e.kind).sort()).toEqual(['cinder', 'stalker', 'warden']);
    expect(s.enemies.every((e) => e.hp === e.maxHp)).toBe(true);
    expect(s.player.hp).toBe(77);
    expect(snapshot(s.upgrades)).toBe(upgradesBefore);
    expect(s.frostPrison).toEqual({ hits: 0, required: 0 });
    expect(snapshot(s.stats)).toBe(statsBefore);
    // 在 Boss 房被打到 0 HP 后用 debugSkipToRoom 切房：下次 update 进入 defeat
    engine.debugSkipToRoom(6);
    engine.debugSetPlayerHp(0);
    engine.update(0.05, inp({}));
    expect(engine.state.phase).toBe('defeat');
    expect(engine.state.roomIndex).toBe(6);
  });

  it('debugSkipToRoom：可分别直达 0..5 每个普通房与 6 号 Boss 房，房间内容确定', () => {
    const engine = new RunEngine('debug-skip-all');
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0);
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0);
    for (let room = 0; room <= 6; room++) {
      engine.debugSkipToRoom(room);
      const s = engine.state;
      expect(s.roomIndex).toBe(room);
      expect(s.phase).toBe('combat');
      expect(s.room.name).toBe(ROOM_NAMES[room]);
      expect(s.room.isBoss).toBe(room === 6);
      const plan = generateRoomPlan(s.seed, room);
      expect(s.enemies.map((e) => e.kind)).toEqual(plan.spawns.map((sp) => sp.kind));
      expect(s.enemies.map((e) => [e.x, e.z])).toEqual(plan.spawns.map((sp) => [sp.x, sp.z]));
      expect(snapshot(s.room.obstacles)).toBe(snapshot(plan.obstacles));
      expect(s.player.x).toBe(0);
      expect(s.player.z).toBe(6);
    }
  });

  it('debugSetInvincible：开启后敌人攻击/弹丸不再扣血且不产生 playerHit，关闭后恢复', () => {
    const engine = arenaEngine([], 0, { combatRng: NO_CRIT });
    const [a, b] = engine.state.enemies;
    if (!a || !b) throw new Error('need 2 enemies');
    resetEnemy(a, 0, 4.8, 0, 0);
    resetEnemy(b, 8, -8, 0, 999);
    engine.debugSetInvincible(true);
    const ev1 = advance(engine, 0.55, {});
    expect(ofType(ev1, 'playerHit').length).toBe(0);
    expect(ofType(ev1, 'parry').length).toBe(0);
    expect(ofType(ev1, 'block').length).toBe(0);
    expect(ofType(ev1, 'enemyWindup').length).toBe(1);
    expect(engine.state.player.hp).toBe(100);
    // 弹丸也无效
    injectProjectile(engine, { ownerId: a.id, ownerKind: 'stalker', x: 0, z: 6, damage: 11 });
    engine.update(0.05, inp({}));
    expect(engine.state.player.hp).toBe(100);
    expect(engine.state.projectiles.length).toBe(0);
    // 关闭后：stalker 下一轮攻击（约在第 39 帧起手、47 帧结算）正常造成 9 伤害
    engine.debugSetInvincible(false);
    const ev2 = advance(engine, 2.2, {});
    const hits = ofType(ev2, 'playerHit');
    expect(hits.length).toBe(1);
    expect(hits[0]).toMatchObject({ damage: 9, source: 'melee', sourceId: a.id, hpAfter: 91 });
    expect(engine.state.player.hp).toBe(91);
  });
});

/* ------------------------------------------------------------------ */
/* 12. 长时间脚本化对局的不变量                                           */
/* ------------------------------------------------------------------ */

function checkInvariants(s: RunState, where: string): void {
  const fail = (msg: string): never => {
    throw new Error(`[${where}] ${msg}`);
  };
  const half = ARENA.halfSize;
  const p = s.player;
  const finite = (...values: number[]): boolean => values.every((v) => Number.isFinite(v));
  if (!finite(p.x, p.z, p.yaw, p.hp, p.maxHp, p.attackCooldown, p.skillCooldown)) fail('player numeric fields not finite');
  if (p.hp < 0 || p.hp > p.maxHp + 1e-9) fail(`player hp out of range ${p.hp}/${p.maxHp}`);
  if (Math.abs(p.x) > half - p.radius + 1e-6 || Math.abs(p.z) > half - p.radius + 1e-6) {
    fail(`player out of arena (${p.x}, ${p.z})`);
  }
  const obs = s.room.obstacles;
  for (const o of obs) {
    if (Math.hypot(p.x - o.x, p.z - o.z) < o.r + p.radius - 1e-6) fail(`player inside obstacle at (${p.x}, ${p.z})`);
  }
  if (s.room.index !== s.roomIndex) fail('room.index mismatch');
  if (s.enemies.length > MAX_ACTIVE_ENEMIES + 1) fail(`too many enemies ${s.enemies.length}`);
  const ids = new Set<number>();
  for (const e of s.enemies) {
    if (ids.has(e.id)) fail(`duplicate enemy id ${e.id}`);
    ids.add(e.id);
    if (!finite(e.x, e.z, e.yaw, e.hp, e.maxHp)) fail(`enemy ${e.id} numeric fields not finite`);
    if (!(e.hp > 0) || e.hp > e.maxHp + 1e-9) fail(`enemy ${e.id} hp ${e.hp}/${e.maxHp}`);
    if (Math.abs(e.x) > half - e.radius + 1e-6 || Math.abs(e.z) > half - e.radius + 1e-6) {
      fail(`enemy ${e.id} out of arena (${e.x}, ${e.z})`);
    }
    for (const o of obs) {
      if (Math.hypot(e.x - o.x, e.z - o.z) < o.r + e.radius - 1e-6) fail(`enemy ${e.id} inside obstacle`);
    }
    if (e.burnStacks < 0 || e.burnStacks > 2) fail(`enemy ${e.id} burnStacks ${e.burnStacks}`);
    if (e.slowStacks < 0 || e.slowStacks > 2) fail(`enemy ${e.id} slowStacks ${e.slowStacks}`);
    if (e.burnStacks > 0 && !(e.burnRemaining > 0)) fail(`enemy ${e.id} burnStacks without burnRemaining`);
    if (e.slowStacks > 0 && !(e.slowRemaining > 0)) fail(`enemy ${e.id} slowStacks without slowRemaining`);
    if (e.frozenRemaining > 0 && e.state !== 'frozen') fail(`enemy ${e.id} frozenRemaining but state ${e.state}`);
    if (e.staggerRemaining > 0 && e.state !== 'stagger' && e.state !== 'frozen') {
      fail(`enemy ${e.id} staggerRemaining but state ${e.state}`);
    }
    if (e.state === 'frozen' && e.frozenRemaining <= 0) fail(`enemy ${e.id} frozen state without timer`);
    if (e.state === 'stagger' && e.staggerRemaining <= 0) fail(`enemy ${e.id} stagger state without timer`);
    if (e.kind === 'boss') {
      if (e.phase !== 1 && e.phase !== 2) fail('boss phase invalid');
      if ((e.phase === 2) !== e.enraged) fail('boss enraged flag inconsistent with phase');
      if (e.phase === 1 && e.hp <= e.maxHp * 0.5 + 1e-9) fail(`boss phase 1 with hp ${e.hp}`);
      if (e.phase === 2 && e.hp > e.maxHp * 0.5 + 1e-9) fail(`boss phase 2 with hp ${e.hp}`);
    } else if (e.phase !== 1 || e.enraged) {
      fail(`non-boss enemy ${e.id} has boss phase state`);
    }
    if (e.kind !== 'boss' && (e.yaw < -Math.PI - 1e-9 || e.yaw > Math.PI + 1e-9)) fail('enemy yaw out of range');
  }
  for (let i = 0; i < s.enemies.length; i++) {
    for (let j = i + 1; j < s.enemies.length; j++) {
      const e1 = s.enemies[i];
      const e2 = s.enemies[j];
      if (!e1 || !e2) continue;
      const d = Math.hypot(e1.x - e2.x, e1.z - e2.z);
      if (d < e1.radius + e2.radius - 0.1) fail(`enemies ${e1.id} & ${e2.id} overlap too deep (d=${d.toFixed(3)})`);
    }
  }
  if (s.projectiles.length > MAX_PROJECTILES) fail(`projectiles ${s.projectiles.length} > ${MAX_PROJECTILES}`);
  for (const pr of s.projectiles) {
    if (!finite(pr.x, pr.z, pr.vx, pr.vz, pr.damage, pr.radius, pr.remainingLife, pr.maxLife)) fail('projectile not finite');
    if (!(pr.radius > 0) || !(pr.damage > 0)) fail('projectile radius/damage invalid');
    if (!(pr.remainingLife > 0) || pr.remainingLife > pr.maxLife + 1e-9) fail('projectile life invalid');
    if (Math.abs(pr.vx) > 6 || Math.abs(pr.vz) > 6) fail('projectile speed too high');
    if (Math.abs(pr.x) > half || Math.abs(pr.z) > half) fail('projectile out of arena');
  }
  if (s.effects.length > MAX_EFFECTS) fail(`effects ${s.effects.length} > ${MAX_EFFECTS}`);
  for (const ef of s.effects) {
    if (!(ef.ttl > 0) || ef.ttl > ef.maxTtl + 1e-9) fail(`effect ttl invalid ${ef.ttl}/${ef.maxTtl}`);
  }
  if (s.events.length > MAX_EVENTS) fail(`events ${s.events.length} > ${MAX_EVENTS}`);
  let totalStacks = 0;
  for (const id of UPGRADE_IDS) {
    const n = s.upgrades[id];
    if (!Number.isInteger(n) || n < 0 || n > 2) fail(`upgrade ${id} stacks invalid ${n}`);
    totalStacks += n;
  }
  if (s.frostPrison.required !== 0 && s.frostPrison.required !== 3 && s.frostPrison.required !== 4) {
    fail(`frostPrison.required invalid ${s.frostPrison.required}`);
  }
  if (s.frostPrison.hits < 0 || s.frostPrison.hits >= Math.max(1, s.frostPrison.required) + 1) {
    fail(`frostPrison.hits invalid ${s.frostPrison.hits}`);
  }
  if (s.frostPrison.required === 0 && s.frostPrison.hits !== 0) fail('frostPrison hits without upgrade');
  if (!finite(s.stats.elapsed, s.stats.kills, s.stats.embers, s.stats.damageDealt, s.stats.roomsCleared)) {
    fail('stats not finite');
  }
  if (s.stats.elapsed < 0 || s.stats.kills < 0 || s.stats.embers < 0 || s.stats.damageDealt < 0) fail('stats negative');
  if (s.phase === 'reward') {
    if (s.rewardOptions.length < 1 || s.rewardOptions.length > 3) fail('reward options length invalid');
    if (new Set(s.rewardOptions).size !== s.rewardOptions.length) fail('duplicate reward options');
    for (const id of s.rewardOptions) if ((s.upgrades[id] ?? 0) >= 2) fail('maxed upgrade offered');
    if (s.enemies.length > 0) fail('reward phase with enemies alive');
    if (!s.room.cleared) fail('reward phase without room.cleared');
    if (s.player.blocking) fail('blocking during reward');
    if (s.stats.roomsCleared !== s.roomIndex + 1) fail('roomsCleared mismatch in reward');
  } else {
    if (s.rewardOptions.length !== 0) fail('rewardOptions outside reward');
  }
  if (s.phase === 'victory') {
    if (s.enemies.length !== 0) fail('victory with enemies');
    if (s.stats.roomsCleared !== TOTAL_ROOMS) fail('victory roomsCleared mismatch');
    if (!s.room.cleared) fail('victory without room.cleared');
    if (s.player.blocking) fail('blocking during victory');
  }
  if (s.phase === 'combat') {
    if (s.enemies.length === 0) fail('combat without enemies');
    if (s.room.cleared) fail('combat with room.cleared');
    if (s.stats.roomsCleared !== s.roomIndex) fail(`combat roomsCleared ${s.stats.roomsCleared} != roomIndex ${s.roomIndex}`);
    const expectedEnemies = s.room.isBoss ? 1 : (ROOM_TEMPLATES[s.roomIndex]?.enemies.length ?? -1);
    if (s.room.isBoss && s.enemies[0]?.kind !== 'boss') fail('boss room without boss');
    if (!s.room.isBoss && s.enemies.length > expectedEnemies) fail('more enemies than template');
  }
  if (s.phase === 'defeat') {
    if (s.player.hp > 0 && s.player.alive) fail('defeat with positive hp and alive');
    if (s.player.blocking) fail('blocking during defeat');
  }
}

describe('长时间脚本化对局：不变量始终成立', () => {
  it('Bot 自动追击最近敌人、轮换格挡与冲刺、清房后选 0 号升级——每帧检查边界/重叠/数值/阶段一致性', () => {
    const engine = new RunEngine('invariant-bot-seed');
    const s = engine.state;
    let rewardChooses = 0;
    let frames = 0;
    let dashCasts = 0;
    let blockedOrParried = 0;
    let damageTaken = 0;

    for (let frame = 0; frame < 3000 && s.phase !== 'victory'; frame++) {
      if (s.phase === 'reward') {
        if (!engine.chooseUpgrade(0)) throw new Error(`chooseUpgrade(0) rejected at frame ${frame}`);
        rewardChooses++;
        checkInvariants(s, `frame ${frame} after reward`);
        continue;
      }
      if (s.phase !== 'combat') break;
      // 不开无敌：每帧开头把 HP 回满（单帧最大伤害远小于 100），保证 Bot 不会被打死，而格挡/弹反照常结算
      engine.debugSetPlayerHp(s.player.maxHp);
      const p = s.player;
      let nearest: EnemyState | null = null;
      let best = Number.POSITIVE_INFINITY;
      for (const e of s.enemies) {
        const d = Math.hypot(e.x - p.x, e.z - p.z);
        if (d < best) {
          best = d;
          nearest = e;
        }
      }
      let moveX = 0;
      let moveZ = 0;
      if (nearest) {
        engine.setYaw(Math.atan2(nearest.x - p.x, nearest.z - p.z));
        moveZ = best > 2.0 ? 1 : 0;
        moveX = Math.sin(frame * 0.13) * 0.6;
      }
      const block = frame % 50 < 10;
      const skill = frame % 37 < 2;
      const attack = frame % 3 !== 2;
      engine.update(0.05, { moveX, moveZ, turn: 0, attack, block, skill });
      frames++;
      for (const ev of s.events) {
        if (ev.type === 'skill') dashCasts++;
        if (ev.type === 'playerHit') {
          damageTaken += ev.negated;
          if (ev.blocked || ev.negated > 0) blockedOrParried++;
        }
      }
      checkInvariants(s, `frame ${frame}`);
    }

    expect(frames).toBeGreaterThan(100);
    expect(s.phase).not.toBe('defeat');
    expect(s.player.hp).toBeGreaterThan(0);
    expect(rewardChooses).toBeGreaterThanOrEqual(1);
    expect(dashCasts).toBeGreaterThanOrEqual(1);
    // 防御机制也被实际触发过（blocked / parried 的伤害被 negated）
    expect(blockedOrParried).toBeGreaterThanOrEqual(1);
    expect(damageTaken).toBeGreaterThan(0);
    // 升级层数合计等于选择次数
    let total = 0;
    for (const id of UPGRADE_IDS) total += s.upgrades[id];
    expect(total).toBe(rewardChooses);
    // update 内部结构：所有公开状态都可 JSON 序列化
    const roundTrip = JSON.parse(JSON.stringify(s)) as RunState;
    expect(roundTrip.phase).toBe(s.phase);
    expect(roundTrip.roomIndex).toBe(s.roomIndex);
  });
});
