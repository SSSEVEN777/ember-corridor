/**
 * 房间生成与奖励抽取：全部由种子确定。
 *   - 普通房：模板基础柱位 + 种子化抖动（不合法则回退基础布局）+ 种子化敌人出生点采样。
 *   - Boss 房：种子化柱位 + 固定 Boss 出生点（面向玩家）。
 *   - 奖励三选一：由 `hash(seed|reward|roomIndex)` 派生的独立 RNG 从未满层升级中无放回抽取 3 个。
 */
import {
  ARENA,
  BOSS_DEF,
  BOSS_ROOM_INDEX,
  BOSS_ROOM_TEMPLATE,
  BOSS_SPAWN,
  ENEMY_DEFS,
  PLAYER_SPAWN,
  REWARD_CHOICES,
  ROOM_TEMPLATES,
  UPGRADES,
} from '../data/content';
import { distance } from './geometry';
import { Rng, hashSeed, normalizeSeed } from './rng';
import type {
  EnemyKind,
  EnemySpawn,
  NormalEnemyKind,
  Obstacle,
  RoomPlan,
  RoomTemplate,
  UpgradeId,
} from './types';

const OBSTACLE_JITTER_X = 0.7;
const OBSTACLE_JITTER_Z = 0.5;
const OBSTACLE_JITTER_R = 0.2;
const OBSTACLE_EDGE_MARGIN = 0.8;
const PILLAR_CENTER_CLEARANCE = 1.2;
const PILLAR_PAIR_CLEARANCE = 1.2;
const PILLAR_PLAYER_CLEARANCE = 2.0;

const SPAWN_AREA = { minX: -6.8, maxX: 6.8, minZ: -6.8, maxZ: 1.2 } as const;
const SPAWN_MIN_PLAYER_DISTANCE = 4.5;
const SPAWN_OBSTACLE_CLEARANCE = 0.7;
const SPAWN_SPACING = 1.5;
const SPAWN_ATTEMPTS = 80;

/** 兜底出生点（随机采样失败时按顺序取第一个合法点）。 */
const FALLBACK_SPAWN_POINTS: readonly { x: number; z: number }[] = [
  { x: 0, z: -3 },
  { x: -3.5, z: -4.5 },
  { x: 3.5, z: -4.5 },
  { x: -6, z: -1 },
  { x: 6, z: -1 },
  { x: 0, z: -6.5 },
  { x: -4, z: -2 },
  { x: 4, z: -2 },
  { x: -6.8, z: 0.5 },
  { x: 6.8, z: 0.5 },
];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 校验一组柱位是否满足：场内、避开玩家 / Boss / 场地中心、柱间留有可通行空隙。 */
export function isPillarLayoutValid(pillars: readonly Obstacle[], isBoss: boolean): boolean {
  const limit = ARENA.halfSize - OBSTACLE_EDGE_MARGIN;
  for (let i = 0; i < pillars.length; i++) {
    const a = pillars[i] as Obstacle;
    if (!Number.isFinite(a.x) || !Number.isFinite(a.z) || !Number.isFinite(a.r) || a.r <= 0) return false;
    if (Math.abs(a.x) + a.r > limit + 1e-9) return false;
    if (Math.abs(a.z) + a.r > limit + 1e-9) return false;
    if (distance(a.x, a.z, PLAYER_SPAWN.x, PLAYER_SPAWN.z) < a.r + PILLAR_PLAYER_CLEARANCE - 1e-9) return false;
    if (distance(a.x, a.z, 0, 0) < a.r + PILLAR_CENTER_CLEARANCE - 1e-9) return false;
    if (isBoss && distance(a.x, a.z, BOSS_SPAWN.x, BOSS_SPAWN.z) < a.r + BOSS_DEF.radius + 1.2 - 1e-9) {
      return false;
    }
    for (let j = i + 1; j < pillars.length; j++) {
      const b = pillars[j] as Obstacle;
      if (distance(a.x, a.z, b.x, b.z) < a.r + b.r + PILLAR_PAIR_CLEARANCE - 1e-9) return false;
    }
  }
  return true;
}

function buildObstacles(template: RoomTemplate, rng: Rng): Obstacle[] {
  const base: Obstacle[] = template.pillars.map((o) => ({ x: o.x, z: o.z, r: o.r }));
  if (!isPillarLayoutValid(base, template.isBoss)) return base;
  const jittered: Obstacle[] = base.map((o) => ({
    x: round2(o.x + rng.range(-OBSTACLE_JITTER_X, OBSTACLE_JITTER_X)),
    z: round2(o.z + rng.range(-OBSTACLE_JITTER_Z, OBSTACLE_JITTER_Z)),
    r: round2(o.r + rng.range(0, OBSTACLE_JITTER_R)),
  }));
  return isPillarLayoutValid(jittered, template.isBoss) ? jittered : base;
}

function isSpawnPointValid(
  x: number,
  z: number,
  radius: number,
  obstacles: readonly Obstacle[],
  existing: readonly EnemySpawn[],
  spacing: number,
): boolean {
  const limit = ARENA.halfSize - OBSTACLE_EDGE_MARGIN - radius;
  if (Math.abs(x) > limit + 1e-9 || Math.abs(z) > limit + 1e-9) return false;
  if (distance(x, z, PLAYER_SPAWN.x, PLAYER_SPAWN.z) < SPAWN_MIN_PLAYER_DISTANCE) return false;
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i] as Obstacle;
    if (distance(x, z, o.x, o.z) < o.r + radius + SPAWN_OBSTACLE_CLEARANCE - 1e-9) return false;
  }
  for (let i = 0; i < existing.length; i++) {
    const s = existing[i] as EnemySpawn;
    const otherRadius = getSpawnRadius(s.kind);
    if (distance(x, z, s.x, s.z) < radius + otherRadius + spacing - 1e-9) return false;
  }
  return true;
}

function getSpawnRadius(kind: EnemyKind): number {
  return kind === 'boss' ? BOSS_DEF.radius : ENEMY_DEFS[kind].radius;
}

function pickSpawnPoint(
  rng: Rng,
  kind: EnemyKind,
  radius: number,
  obstacles: readonly Obstacle[],
  existing: readonly EnemySpawn[],
): { x: number; z: number } {
  for (let attempt = 0; attempt < SPAWN_ATTEMPTS; attempt++) {
    const x = round2(rng.range(SPAWN_AREA.minX, SPAWN_AREA.maxX));
    const z = round2(rng.range(SPAWN_AREA.minZ, SPAWN_AREA.maxZ));
    if (isSpawnPointValid(x, z, radius, obstacles, existing, SPAWN_SPACING)) return { x, z };
  }
  for (let i = 0; i < FALLBACK_SPAWN_POINTS.length; i++) {
    const pt = FALLBACK_SPAWN_POINTS[i] as { x: number; z: number };
    if (isSpawnPointValid(pt.x, pt.z, radius, obstacles, existing, SPAWN_SPACING)) return { x: pt.x, z: pt.z };
  }
  // 极端兜底：放宽间距要求，只保证不压障碍且不压玩家出生点。
  for (let i = 0; i < FALLBACK_SPAWN_POINTS.length; i++) {
    const pt = FALLBACK_SPAWN_POINTS[i] as { x: number; z: number };
    if (isSpawnPointValid(pt.x, pt.z, radius, obstacles, existing, 0.2)) return { x: pt.x, z: pt.z };
  }
  void kind;
  return { x: 0, z: -3 };
}

function templateFor(roomIndex: number): RoomTemplate {
  if (!Number.isInteger(roomIndex) || roomIndex < 0 || roomIndex > BOSS_ROOM_INDEX) {
    throw new RangeError(`roomIndex must be an integer in [0, ${BOSS_ROOM_INDEX}], got ${String(roomIndex)}`);
  }
  return roomIndex === BOSS_ROOM_INDEX ? BOSS_ROOM_TEMPLATE : (ROOM_TEMPLATES[roomIndex] as RoomTemplate);
}

/**
 * 生成某一种子下某房间的确定性计划：柱位（已按种子抖动或回退）+ 敌人出生点与初始朝向。
 * 同 seed、同 roomIndex 恒得相同结果；不同房间使用独立的派生子种子。
 */
export function generateRoomPlan(seed: string, roomIndex: number): RoomPlan {
  const template = templateFor(roomIndex);
  const normalizedSeed = normalizeSeed(seed);
  const rng = new Rng(hashSeed(`${normalizedSeed}|room|${template.index}`));
  const obstacles = buildObstacles(template, rng);
  const spawns: EnemySpawn[] = [];

  if (template.isBoss) {
    const yaw = Math.atan2(PLAYER_SPAWN.x - BOSS_SPAWN.x, PLAYER_SPAWN.z - BOSS_SPAWN.z);
    spawns.push({ kind: 'boss', x: BOSS_SPAWN.x, z: BOSS_SPAWN.z, yaw });
  } else {
    for (let i = 0; i < template.enemies.length; i++) {
      const kind = template.enemies[i] as NormalEnemyKind;
      const def = ENEMY_DEFS[kind];
      const pos = pickSpawnPoint(rng, kind, def.radius, obstacles, spawns);
      const yaw = Math.atan2(PLAYER_SPAWN.x - pos.x, PLAYER_SPAWN.z - pos.z);
      spawns.push({ kind, x: pos.x, z: pos.z, yaw });
    }
  }

  return {
    index: template.index,
    templateId: template.id,
    name: template.name,
    isBoss: template.isBoss,
    obstacles,
    spawns,
  };
}

/**
 * 奖励三选一：从尚未达到 maxStacks 的升级中，用 `hash(seed|reward|roomIndex)` 派生的独立 RNG
 * 无放回洗牌后取前 3 个（不足 3 个则全取）。不消耗战斗随机流，也不依赖此前抽过哪些选项。
 * 同 seed、同 roomIndex、同已有层数表 → 结果恒相同。
 */
export function drawRewardOptions(
  seed: string,
  roomIndex: number,
  upgrades: Readonly<Record<UpgradeId, number>>,
): UpgradeId[] {
  const available: UpgradeId[] = [];
  for (let i = 0; i < UPGRADES.length; i++) {
    const def = UPGRADES[i];
    if (def === undefined) continue;
    if ((upgrades[def.id] ?? 0) < def.maxStacks) available.push(def.id);
  }
  const rng = new Rng(hashSeed(`${normalizeSeed(seed)}|reward|${roomIndex}`));
  return rng.shuffle(available).slice(0, REWARD_CHOICES);
}
