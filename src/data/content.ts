/**
 * 游戏数据配置：《余烬回廊》全部数值、12 个升级、敌人 / Boss 定义、6 个普通房 + Boss 房模板。
 * 纯数据，无任何运行时依赖。
 */
import type {
  Archetype,
  BossDef,
  EnemyDef,
  EnemyKind,
  NormalEnemyKind,
  Obstacle,
  RoomTemplate,
  UpgradeDef,
  UpgradeId,
} from '../core/types';

/* ------------------------------------------------------------------ */
/* 场地与全局常量                                                        */
/* ------------------------------------------------------------------ */

/** 方形战场：中心在原点，x / z ∈ [-9, 9]（18m × 18m）。 */
export const ARENA = {
  halfSize: 9,
  minX: -9,
  maxX: 9,
  minZ: -9,
  maxZ: 9,
  width: 18,
  depth: 18,
} as const;

/** 普通房数量（roomIndex 0..5）与总房间数（含 6 号 Boss 房）。 */
export const NORMAL_ROOM_COUNT = 6;
export const TOTAL_ROOMS = 7;
export const BOSS_ROOM_INDEX = 6;

/** 玩家每房出生点（Boss 房同样从 (0, 6) 出发）；yaw = π 即面向 -z、朝向场地中心。 */
export const PLAYER_SPAWN = { x: 0, z: 6, yaw: Math.PI } as const;
/** Boss 出生点（面向 +z、朝向玩家）。 */
export const BOSS_SPAWN = { x: 0, z: -4.2, yaw: 0 } as const;

/** 单次 update 的 dt 上限（秒）；超过会被钳制到该值。 */
export const MAX_DT = 0.05;
/** 普通房同屏敌人上限（实际模板为 2..5 个）。 */
export const MAX_ACTIVE_ENEMIES = 6;
/** 同屏弹丸上限；达到后新弹丸不再生成。 */
export const MAX_PROJECTILES = 60;
/** effects 数组上限；超过时丢弃最旧的。 */
export const MAX_EFFECTS = 64;
/** 单帧 events 上限；达到后丢弃新事件。 */
export const MAX_EVENTS = 256;
/** 每次奖励三选一的候选数量。 */
export const REWARD_CHOICES = 3;
/** 选择升级进入下一房时回复最大生命的比例（向下取整到 0.01）。 */
export const ROOM_ADVANCE_HEAL_RATIO = 0.15;
/** 普通近战命中判定在 windup 结束瞬间的额外容差（米）。 */
export const MELEE_HIT_GRACE = 0.25;
/** 比较锥角 / 正面角时的浮点容差。 */
export const ANGLE_EPSILON = 1e-9;

/* ------------------------------------------------------------------ */
/* 玩家基础                                                             */
/* ------------------------------------------------------------------ */

export const PLAYER_BASE = {
  maxHp: 100,
  damage: 14,
  /** 桌面自动索敌攻击冷却总时长（秒），× 0.85^gale_dance；VR 剑刃挥砍无固定冷却。 */
  attackCooldown: 0.55,
  /** 自动索敌距离（圆心到圆心）。 */
  attackRange: 3.0,
  /** VR 轨迹判定时剑身的额外有效半宽（米），与敌人半径相加。 */
  bladeHalfWidth: 0.12,
  /** 攻击锥半角（度，圆心方向夹角 <= 75°）。 */
  attackHalfAngleDeg: 75,
  critChance: 0.05,
  critMultiplier: 2.0,
  moveSpeed: 4.2,
  blockMoveMultiplier: 0.5,
  /** 基础格挡减伤 70%。 */
  blockReduction: 0.7,
  /** 霜甲每层额外减伤 25%，与基础加法叠加。 */
  frostArmorBonus: 0.25,
  maxBlockReduction: 0.95,
  /** 按下格挡后的弹反窗口（秒）。 */
  parryWindow: 0.18,
  /** 弹反成功后的锁定（秒）：期间不能再次弹反，但可继续格挡。 */
  parryCooldown: 0.3,
  /** 弹反普通敌人造成的硬直（秒）；Boss 为 BOSS_DEF.staggerDuration = 0.75。 */
  parryStagger: 1.5,
  /** 余烬冲刺最大距离（米）。 */
  skillRange: 4.5,
  skillInvulnerable: 0.4,
  skillDamage: 8,
  skillRadius: 1.6,
  skillCooldown: 6.0,
  /** X 型双剑气：按扳机立即释放，两条交叉剑气沿视线前方以 90° 扇形推进 3m。 */
  swordQiDamage: 22,
  swordQiDistance: 3.0,
  swordQiHalfAngleDeg: 45,
  /** 波前推进速度（米/秒）：3m ÷ 9 ≈ 0.33s 走完全程。 */
  swordQiTravelSpeed: 9.0,
  /** 剑气能量制：普通攻击命中 / 弹反累积能量，满后 Q / 扳机释放并清空；跨房间保留。 */
  swordQiEnergyMax: 100,
  /** 每次普通攻击命中（含多目标挥砍的每个敌人）+25 能量，4 次命中满槽。 */
  swordQiEnergyPerHit: 25,
  /** 暴击命中的能量倍率（+37.5）。 */
  swordQiEnergyCritMultiplier: 1.5,
  /** 弹反成功 +20 能量：防守反击同样能攒出剑气。 */
  swordQiEnergyParry: 20,
  /** 玩家碰撞半径（米）。 */
  radius: 0.45,
} as const;

/** 挥速加伤（仅 VR 轨迹挥砍）：剑速 2.2 m/s 起线性加成，封顶 1.8 倍。 */
export const VR_SWING_SPEED = {
  baseSpeed: 2.2,
  gainPerMps: 0.28,
  maxMultiplier: 1.8,
} as const;

/** 连击终结技「烈焰回旋斩」：普通攻击命中累积充能，满槽后下一次挥砍释放。 */
export const FINISHER = {
  /** 满槽所需普通攻击命中次数（多目标挥砍按命中个数累积）。 */
  maxCharge: 12,
  /** 基础伤害倍率：玩家伤害 × 风舞倍率 × 该值。 */
  damageMultiplier: 2.5,
  /** 回旋斩半径（米，按敌人半径额外放宽）。 */
  radius: 3.2,
  /** 对盾卫：无视正面减伤并造成该时长的硬直（秒）。 */
  wardenStagger: 0.9,
  /** 命中附魔：若持有炽链，回旋斩为目标附加炽链层数的灼烧。 */
  burnDuration: 3.0,
} as const;

/* ------------------------------------------------------------------ */
/* 升级数值规则（与 UPGRADES 描述一致）                                    */
/* ------------------------------------------------------------------ */

export const UPGRADE_VALUES = {
  emberEdge: { burnDuration: 3.0, burnDpsPerStack: 3, tickInterval: 1.0 },
  emberNova: { radius: 3.0, damagePerStack: 8 },
  emberHeart: { maxHpPerStack: 20, burnBonusPerStack: 0.25 },
  emberBrand: { damageBonusPerStack: 0.2 },
  frostTouch: { slowPerStack: 0.2, duration: 2.5 },
  frostArmor: { blockBonusPerStack: 0.25 },
  frostBurst: { damageBonusPerStack: 0.3 },
  frostPrison: { hitsAtStack1: 4, hitsAtStack2: 3, freezeDuration: 1.2, bossFreezeDuration: 0.6 },
  galeFeather: { moveSpeedBonusPerStack: 0.12 },
  galeCrit: { critChanceBonusPerStack: 0.1 },
  galeEcho: { chancePerStack: 0.25, damageRatio: 0.6 },
  galeDance: { cooldownMultiplierPerStack: 0.85, damageMultiplierPerStack: 1.25 },
} as const;

export const ARCHETYPE_NAMES: Record<Archetype, string> = {
  ember: '余烬',
  frost: '霜蚀',
  gale: '疾风',
};

export const MAX_UPGRADE_STACKS = 2;

/** 12 个升级（4 流派 × 4 个），每个 maxStacks = 2。 */
export const UPGRADES: readonly UpgradeDef[] = [
  {
    id: 'ember_edge',
    name: '烬刃',
    archetype: 'ember',
    archetypeName: '余烬',
    rarity: 'common',
    maxStacks: 2,
    description: '攻击命中附加灼烧：3 秒内每秒造成 3×层数 伤害（受熔火之心增幅），重复命中刷新持续时间。',
  },
  {
    id: 'ember_nova',
    name: '余烬新星',
    archetype: 'ember',
    archetypeName: '余烬',
    rarity: 'rare',
    maxStacks: 2,
    description: '敌人被玩家击杀时爆炸：半径 3m 内其他敌人受到 8×层数 伤害；爆炸伤害不再触发新的爆炸。',
  },
  {
    id: 'ember_heart',
    name: '熔火之心',
    archetype: 'ember',
    archetypeName: '余烬',
    rarity: 'rare',
    maxStacks: 2,
    description: '最大生命 +20×层数 并立即回复等量生命；灼烧伤害每层 +25%。',
  },
  {
    id: 'ember_brand',
    name: '烙印',
    archetype: 'ember',
    archetypeName: '余烬',
    rarity: 'epic',
    maxStacks: 2,
    description: '对处于灼烧状态的敌人伤害 +20%×层数。',
  },
  {
    id: 'frost_touch',
    name: '霜触',
    archetype: 'frost',
    archetypeName: '霜蚀',
    rarity: 'common',
    maxStacks: 2,
    description: '攻击命中使敌人减速 20%×层数（最多 40%），持续 2.5 秒，重复命中刷新。',
  },
  {
    id: 'frost_armor',
    name: '霜甲',
    archetype: 'frost',
    archetypeName: '霜蚀',
    rarity: 'common',
    maxStacks: 2,
    description: '格挡减伤 +25%×层数（与基础 70% 加法叠加，上限 95%）。',
  },
  {
    id: 'frost_burst',
    name: '碎冰',
    archetype: 'frost',
    archetypeName: '霜蚀',
    rarity: 'rare',
    maxStacks: 2,
    description: '对处于减速、冻结或硬直状态的敌人伤害 +30%×层数。',
  },
  {
    id: 'frost_prison',
    name: '永冻',
    archetype: 'frost',
    archetypeName: '霜蚀',
    rarity: 'epic',
    maxStacks: 2,
    description: '每累计 4 次攻击命中（2 层时 3 次）冻结目标 1.2 秒（Boss 0.6 秒），计数跨敌人累计，触发后清零。',
  },
  {
    id: 'gale_feather',
    name: '疾风羽',
    archetype: 'gale',
    archetypeName: '疾风',
    rarity: 'common',
    maxStacks: 2,
    description: '移动速度 +12%×层数。',
  },
  {
    id: 'gale_crit',
    name: '锐眼',
    archetype: 'gale',
    archetypeName: '疾风',
    rarity: 'common',
    maxStacks: 2,
    description: '暴击率 +10%×层数。',
  },
  {
    id: 'gale_echo',
    name: '回响',
    archetype: 'gale',
    archetypeName: '疾风',
    rarity: 'rare',
    maxStacks: 2,
    description: '攻击命中后 25%×层数 概率追加一次 60% 伤害的打击；追加伤害不暴击、不触发命中附魔、不再触发回响。',
  },
  {
    id: 'gale_dance',
    name: '风舞',
    archetype: 'gale',
    archetypeName: '疾风',
    rarity: 'epic',
    maxStacks: 2,
    description: '普攻伤害 ×1.25^层数；桌面攻击冷却 ×0.85^层数（VR 挥剑已无冷却，只享增伤）。',
  },
];

export const UPGRADE_IDS: readonly UpgradeId[] = UPGRADES.map((u) => u.id);

/** 按 id 查询升级定义。 */
export const UPGRADE_BY_ID: Record<UpgradeId, UpgradeDef> = (() => {
  const table = {} as Record<UpgradeId, UpgradeDef>;
  for (const def of UPGRADES) table[def.id] = def;
  return table;
})();

/** 生成一份全部为 0 层的升级层数表（每次返回新对象）。 */
export function createEmptyUpgrades(): Record<UpgradeId, number> {
  const out = {} as Record<UpgradeId, number>;
  for (const def of UPGRADES) out[def.id] = 0;
  return out;
}

/* ------------------------------------------------------------------ */
/* 敌人与 Boss                                                          */
/* ------------------------------------------------------------------ */

/** 三种普通敌人。近战命中判定：windup 结束瞬间与玩家圆心距 <= attackRange + 0.25。 */
export const ENEMY_DEFS: Record<NormalEnemyKind, EnemyDef> = {
  stalker: {
    kind: 'stalker',
    name: '噬烬者',
    maxHp: 30,
    speed: 3.0,
    damage: 9,
    radius: 0.45,
    attackRange: 1.7,
    windup: 0.4,
    attackCooldown: 1.1,
    recover: 0.35,
    embers: 10,
    stopDistance: 1.3,
  },
  cinder: {
    kind: 'cinder',
    name: '投火者',
    maxHp: 22,
    speed: 2.2,
    damage: 11,
    radius: 0.4,
    /** cinder 的 attackRange 是最大开火距离。 */
    attackRange: 10.5,
    windup: 0.55,
    attackCooldown: 2.3,
    recover: 0.3,
    embers: 12,
    stopDistance: 6.0,
    projectileSpeed: 5.5,
    projectileRadius: 0.24,
    projectileLifetime: 3.0,
    preferredMin: 6.0,
    preferredMax: 9.0,
  },
  warden: {
    kind: 'warden',
    name: '灰烬盾卫',
    maxHp: 55,
    speed: 1.8,
    damage: 12,
    radius: 0.55,
    attackRange: 2.0,
    windup: 0.5,
    attackCooldown: 1.4,
    recover: 0.45,
    embers: 18,
    stopDistance: 1.55,
    frontHalfAngleDeg: 60,
    frontDamageMultiplier: 0.25,
  },
};

/** Boss 熔炉典狱长：HP 260，HP ≤ 50% 进入阶段 2。 */
export const BOSS_DEF: BossDef = {
  kind: 'boss',
  name: '熔炉典狱长',
  maxHp: 260,
  speed: 2.0,
  radius: 1.0,
  embers: 100,
  attackCooldown: 1.0,
  recover: 0.45,
  staggerDuration: 0.75,
  phase2Threshold: 0.5,
  enragedSpeedMultiplier: 1.4,
  enragedCooldownMultiplier: 0.75,
  slam: { windup: 0.7, damage: 18, radius: 3.2 },
  fan: {
    windup: 0.6,
    damage: 12,
    countPhase1: 5,
    countPhase2: 7,
    halfSpreadDeg: 50,
    projectileSpeed: 5.0,
    projectileRadius: 0.28,
    projectileLifetime: 4.0,
  },
  ring: {
    windup: 0.65,
    damage: 10,
    count: 12,
    projectileSpeed: 4.2,
    projectileRadius: 0.26,
    projectileLifetime: 4.0,
  },
  stopDistance: 2.6,
};

/** 按 kind 取敌人基础数值（Boss 走 BOSS_DEF）。 */
export function getEnemyBase(kind: EnemyKind): {
  name: string;
  maxHp: number;
  radius: number;
  embers: number;
  speed: number;
} {
  if (kind === 'boss') {
    return { name: BOSS_DEF.name, maxHp: BOSS_DEF.maxHp, radius: BOSS_DEF.radius, embers: BOSS_DEF.embers, speed: BOSS_DEF.speed };
  }
  const d = ENEMY_DEFS[kind];
  return { name: d.name, maxHp: d.maxHp, radius: d.radius, embers: d.embers, speed: d.speed };
}

/* ------------------------------------------------------------------ */
/* 房间模板（6 普通房 + Boss 房）                                          */
/* ------------------------------------------------------------------ */

const p = (x: number, z: number, r: number): Obstacle => ({ x, z, r });

/**
 * 六个普通房模板。`pillars` 是基础柱位；generateRoomPlan 会在其上做 ±0.7m（x）/ ±0.5m（z）/
 * +0..0.2m（半径）的种子化抖动，并在不满足安全间距时回退到基础布局。
 * 敌人数量依次为 2, 3, 3, 4, 4, 5（同屏 ≤ 6）。
 */
export const ROOM_TEMPLATES: readonly RoomTemplate[] = [
  {
    index: 0,
    id: 'room_0_ember_antechamber',
    name: '余烬前厅',
    isBoss: false,
    description: '两根立柱夹出中央通道，两名噬烬者把守。',
    pillars: [p(-4.5, 0.5, 1.2), p(4.5, 0.5, 1.2)],
    enemies: ['stalker', 'stalker'],
  },
  {
    index: 1,
    id: 'room_1_ash_gallery',
    name: '灰烬回廊',
    isBoss: false,
    description: '后场双柱与左侧矮柱，首名投火者登场。',
    pillars: [p(-4.8, -3.2, 1.3), p(4.8, -3.2, 1.3), p(-2.0, 1.8, 0.9)],
    enemies: ['stalker', 'stalker', 'cinder'],
  },
  {
    index: 2,
    id: 'room_2_frost_cistern',
    name: '霜蚀井庭',
    isBoss: false,
    description: '四角对称柱阵，灰烬盾卫首次出现。',
    pillars: [p(-4.5, -3.5, 1.2), p(4.5, -3.5, 1.2), p(-5.0, 1.5, 1.0), p(5.0, 1.5, 1.0)],
    enemies: ['stalker', 'cinder', 'warden'],
  },
  {
    index: 3,
    id: 'room_3_warden_ring',
    name: '铁卫回环',
    isBoss: false,
    description: '后场四柱组成回环，双噬烬者 + 投火者 + 盾卫的混合编队。',
    pillars: [p(-4.2, -1.8, 1.3), p(4.2, -1.8, 1.3), p(-4.8, -5.6, 1.0), p(4.8, -5.6, 1.0)],
    enemies: ['stalker', 'stalker', 'cinder', 'warden'],
  },
  {
    index: 4,
    id: 'room_4_gale_ruins',
    name: '风蚀残垣',
    isBoss: false,
    description: '五柱错落，中央孤柱与后场双柱分割战场。',
    pillars: [p(-5.5, -3.0, 1.2), p(-2.0, -5.5, 1.0), p(2.0, -5.5, 1.0), p(5.5, -3.0, 1.2), p(0.0, -2.2, 0.9)],
    enemies: ['stalker', 'stalker', 'cinder', 'warden'],
  },
  {
    index: 5,
    id: 'room_5_furnace_court',
    name: '熔炉前庭',
    isBoss: false,
    description: 'Boss 前的最后一道防线：六柱与五名敌人。',
    pillars: [
      p(-5.8, -2.0, 1.1),
      p(-3.2, -5.4, 1.1),
      p(3.2, -5.4, 1.1),
      p(5.8, -2.0, 1.1),
      p(-2.6, -1.0, 0.8),
      p(2.6, -1.0, 0.8),
    ],
    enemies: ['stalker', 'stalker', 'cinder', 'cinder', 'warden'],
  },
];

/** Boss 房模板（index 6）。 */
export const BOSS_ROOM_TEMPLATE: RoomTemplate = {
  index: BOSS_ROOM_INDEX,
  id: 'room_6_furnace_throne',
  name: '熔炉王座',
  isBoss: true,
  description: '四柱王座厅，熔炉典狱长在此等待。',
  pillars: [p(-5.2, -1.5, 1.2), p(5.2, -1.5, 1.2), p(-5.2, -5.8, 1.0), p(5.2, -5.8, 1.0)],
  enemies: ['boss'],
};

/** 7 个房间的名称（下标即 roomIndex）。 */
export const ROOM_NAMES: readonly string[] = [...ROOM_TEMPLATES.map((t) => t.name), BOSS_ROOM_TEMPLATE.name];

/** 敌人中文名。 */
export const ENEMY_NAMES: Record<EnemyKind, string> = {
  stalker: ENEMY_DEFS.stalker.name,
  cinder: ENEMY_DEFS.cinder.name,
  warden: ENEMY_DEFS.warden.name,
  boss: BOSS_DEF.name,
};
