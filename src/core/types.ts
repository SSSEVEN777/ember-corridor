/**
 * 《余烬回廊》核心公共类型。全部为可 JSON 序列化的普通对象 / 联合类型，不含类实例、Map、Set 或 DOM 类型。
 */
import type { RandomSource } from './rng';

/* ------------------------------------------------------------------ */
/* 升级                                                                 */
/* ------------------------------------------------------------------ */

export type UpgradeId =
  | 'ember_edge'
  | 'ember_nova'
  | 'ember_heart'
  | 'ember_brand'
  | 'frost_touch'
  | 'frost_armor'
  | 'frost_burst'
  | 'frost_prison'
  | 'gale_feather'
  | 'gale_crit'
  | 'gale_dance'
  | 'gale_echo';

export type Archetype = 'ember' | 'frost' | 'gale';
export type Rarity = 'common' | 'rare' | 'epic';

export interface UpgradeDef {
  readonly id: UpgradeId;
  readonly name: string;
  readonly archetype: Archetype;
  readonly archetypeName: string;
  readonly rarity: Rarity;
  readonly maxStacks: number;
  readonly description: string;
}

/* ------------------------------------------------------------------ */
/* 敌人 / 房间数据                                                       */
/* ------------------------------------------------------------------ */

export type NormalEnemyKind = 'stalker' | 'cinder' | 'warden';
export type EnemyKind = NormalEnemyKind | 'boss';

/** 硬直 / 冻结之外的 AI 基础状态；对外 state 还可能是 'stagger' | 'frozen'。 */
export type EnemyBaseState = 'chase' | 'windup' | 'recover';
export type EnemyStateName = EnemyBaseState | 'stagger' | 'frozen';

/** 'melee' = 普通近战（stalker/warden）；'shot' = cinder 单发弹丸；其余为 Boss 招式。 */
export type EnemyAttackKind = 'melee' | 'shot' | 'slam' | 'fan' | 'ring';

export type ProjectileAttack = 'cinder' | 'fan' | 'ring';

export interface Obstacle {
  x: number;
  z: number;
  r: number;
}

export interface EnemyDef {
  readonly kind: NormalEnemyKind;
  readonly name: string;
  readonly maxHp: number;
  readonly speed: number;
  readonly damage: number;
  readonly radius: number;
  /** 近战：命中判定距离；cinder：最大开火距离。 */
  readonly attackRange: number;
  readonly windup: number;
  readonly attackCooldown: number;
  /** 攻击结算后的收招时间（秒），期间不移动不攻击。 */
  readonly recover: number;
  readonly embers: number;
  /** 近战敌人停止逼近的距离（圆心距）。 */
  readonly stopDistance: number;
  /** cinder 专用。 */
  readonly projectileSpeed?: number;
  readonly projectileRadius?: number;
  readonly projectileLifetime?: number;
  readonly preferredMin?: number;
  readonly preferredMax?: number;
  /** warden 专用：正面减伤半角（度）与倍率。 */
  readonly frontHalfAngleDeg?: number;
  readonly frontDamageMultiplier?: number;
}

export interface BossSlamDef {
  readonly windup: number;
  readonly damage: number;
  /** 命中判定：Boss 与玩家圆心距 <= radius（不另加玩家半径）。 */
  readonly radius: number;
}

export interface BossFanDef {
  readonly windup: number;
  readonly damage: number;
  readonly countPhase1: number;
  readonly countPhase2: number;
  readonly halfSpreadDeg: number;
  readonly projectileSpeed: number;
  readonly projectileRadius: number;
  readonly projectileLifetime: number;
}

export interface BossRingDef {
  readonly windup: number;
  readonly damage: number;
  readonly count: number;
  readonly projectileSpeed: number;
  readonly projectileRadius: number;
  readonly projectileLifetime: number;
}

export interface BossDef {
  readonly kind: 'boss';
  readonly name: string;
  readonly maxHp: number;
  readonly speed: number;
  readonly radius: number;
  readonly embers: number;
  /** 每次攻击结算后到下次可攻击的冷却（阶段 1）。阶段 2 乘以 enragedCooldownMultiplier。 */
  readonly attackCooldown: number;
  readonly recover: number;
  /** 被弹反或格挡弹反后的硬直时长。 */
  readonly staggerDuration: number;
  /** 阶段 2 阈值：hp / maxHp <= phase2Threshold。 */
  readonly phase2Threshold: number;
  readonly enragedSpeedMultiplier: number;
  readonly enragedCooldownMultiplier: number;
  readonly slam: BossSlamDef;
  readonly fan: BossFanDef;
  readonly ring: BossRingDef;
  /** 追击时停止逼近的距离。 */
  readonly stopDistance: number;
}

export interface RoomTemplate {
  readonly index: number;
  readonly id: string;
  readonly name: string;
  readonly isBoss: boolean;
  readonly description: string;
  /** 基础柱位（生成时会做种子化抖动，非法则回退到此布局）。 */
  readonly pillars: readonly Obstacle[];
  /** 本房敌人种类列表（每种一个实例，按顺序生成）。 */
  readonly enemies: readonly EnemyKind[];
}

export interface EnemySpawn {
  kind: EnemyKind;
  x: number;
  z: number;
  yaw: number;
}

/** generateRoomPlan 的产物：某一种子下某房间的确定性布局与出生点。 */
export interface RoomPlan {
  index: number;
  templateId: string;
  name: string;
  isBoss: boolean;
  obstacles: Obstacle[];
  spawns: EnemySpawn[];
}

/* ------------------------------------------------------------------ */
/* 输入                                                                 */
/* ------------------------------------------------------------------ */

export interface InputState {
  /** 水平移动：右为正（相对当前 yaw），[-1, 1]。 */
  moveX: number;
  /** 纵向移动：前为正（相对当前 yaw），[-1, 1]。 */
  moveZ: number;
  /** yaw 角速度（弧度/秒）：本帧 yaw += turn * dt。绝对朝向请用 engine.setYaw(rad)。 */
  turn: number;
  /** 按住即持续攻击（冷却完毕自动出手）。 */
  attack: boolean;
  /** 按住即格挡；false→true 的上升沿开启 0.18s 弹反窗口。 */
  block: boolean;
  /** 按住状态；内部做上升沿触发，冷却完毕时释放余烬冲刺。 */
  skill: boolean;
  /** 可选：单帧的剑气释放请求；独立冷却完毕时释放向前推进的 X 型双剑气。 */
  swordQi?: boolean;
  /** 可选：覆盖本次自动索敌的朝向（不必归一化，(0,0) 或非有限值视为未提供）。 */
  attackDirX?: number;
  attackDirZ?: number;
  /**
   * 可选：VR 剑刃在战斗世界 (x,z) 平面的真实扫掠轨迹（由剑根到剑尖的线段样本组成）。
   * 提供时普通攻击只命中轨迹扫过的敌人（空数组 = 挥空），无攻击冷却且不写入 attackCooldown；
   * 不提供时沿用桌面端自动索敌与冷却。
   */
  meleeSweep?: readonly BladeContact[];
  /**
   * 可选：VR 本次挥砍的剑刃速度（m/s），只与 meleeSweep 搭配生效，用于挥速加伤；
   * 缺省或非有限值按基础倍率 1.0 处理。桌面自动索敌攻击不使用该字段。
   */
  meleeSpeed?: number;
}

/** 一次剑刃采样的两个端点（战斗世界 x/z，米）；顺序为剑根到剑尖。 */
export interface BladeContact {
  baseX: number;
  baseZ: number;
  tipX: number;
  tipZ: number;
}

export interface RunEngineOptions {
  /** 可选：注入战斗随机源（仅用于暴击与回响判定）；缺省用 seed 派生的 Rng。 */
  readonly combatRng?: RandomSource;
}

/* ------------------------------------------------------------------ */
/* 运行状态                                                             */
/* ------------------------------------------------------------------ */

export type GamePhase = 'combat' | 'reward' | 'victory' | 'defeat';

export type EffectKind =
  | 'hit'
  | 'crit'
  | 'burn'
  | 'explosion'
  | 'parry'
  | 'block'
  | 'playerHurt'
  | 'skillStart'
  | 'skillEnd'
  | 'swordQi'
  | 'freeze'
  | 'slam'
  | 'phase'
  | 'deflect'
  | 'finisher'
  | 'death'
  | 'heal';

export interface EffectState {
  id: number;
  kind: EffectKind;
  x: number;
  z: number;
  /** 剩余显示时间（秒）；reward / victory / defeat 阶段不衰减。 */
  ttl: number;
  maxTtl: number;
  radius: number;
  text?: string;
}

/** X 型双剑气波：向视线前方沿 90° 扇形推进，波前扫过的敌人各受一次伤害。 */
export interface SwordQiWaveState {
  id: number;
  /** 释放点（战斗世界 x/z）。 */
  x: number;
  z: number;
  /** 视线前方单位向量（由释放瞬间玩家 yaw 决定）。 */
  dirX: number;
  dirZ: number;
  /** 扇形半角（度，45° → 全角 90°）。 */
  halfAngleDeg: number;
  /** 最大推进距离（米）。 */
  distance: number;
  /** 当前波前已推进距离（米）。 */
  traveled: number;
  /** 本波已命中的敌人 id（每个敌人至多一次）。 */
  hitIds: number[];
}

export type HitSource = 'attack' | 'echo' | 'skill' | 'burn' | 'nova';
export type PlayerDamageSource = 'melee' | 'projectile' | 'slam';

export interface PlayerState {
  x: number;
  z: number;
  /** 弧度，(-π, π]；forward = (sin(yaw), cos(yaw))。 */
  yaw: number;
  radius: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  /** 当前是否按住格挡（reward / victory / defeat 时为 false）。 */
  blocking: boolean;
  /** 弹反窗口剩余时间（秒）。 */
  parryWindowRemaining: number;
  /** 弹反成功后的锁定剩余时间（秒），>0 时不能再次弹反，但仍可格挡减伤。 */
  parryCooldownRemaining: number;
  /** 格挡成功时的伤害减少比例（0.70 ~ 0.95），由霜甲层数决定；与是否正在格挡无关。 */
  blockReduction: number;
  /** 余烬冲刺无敌帧剩余时间（秒）。 */
  invulnerableRemaining: number;
  /** 桌面攻击剩余冷却（秒）；<= 0 时可以出手。VR meleeSweep 挥砍不受此值限制也不会写入它。 */
  attackCooldown: number;
  /** 当前桌面攻击冷却总时长：0.55 × 0.85^gale_dance 层数。 */
  attackCooldownMax: number;
  /** 技能剩余冷却（秒）。 */
  skillCooldown: number;
  /** 技能冷却总时长（恒为 6）。 */
  skillCooldownMax: number;
  /** 剑气能量 0..swordQiEnergyMax（普通攻击命中 / 弹反成功累积，跨房间保留；被弹开的攻击不计）。 */
  swordQiEnergy: number;
  /** 剑气能量满槽值（恒为 100）；满后 Q / 扳机释放并清空。 */
  swordQiEnergyMax: number;
  /** 派生数值（随升级实时刷新）。 */
  damage: number;
  critChance: number;
  critMultiplier: number;
  moveSpeed: number;
  /** 终结技充能层数 0..finisherMax（普通攻击命中敌人累积）。 */
  finisherCharge: number;
  /** 终结技满槽所需充能。 */
  finisherMax: number;
  /** 满槽后为 true；下一次普通攻击 / VR 挥砍会释放烈焰回旋斩并清空充能。 */
  finisherReady: boolean;
}

export interface EnemyState {
  id: number;
  kind: EnemyKind;
  name: string;
  isBoss: boolean;
  x: number;
  z: number;
  /** 弧度，(-π, π]；正面朝向 = (sin(yaw), cos(yaw))。warden 正面减伤、预警与渲染都读它。 */
  yaw: number;
  radius: number;
  hp: number;
  maxHp: number;
  /** 'chase' | 'windup' | 'recover' | 'stagger' | 'frozen'（冻结优先于硬直）。 */
  state: EnemyStateName;
  /** 正在预警的招式；null 表示未在预警。 */
  pendingAttack: EnemyAttackKind | null;
  /** 预警剩余时间（秒）；仅 windup 时 > 0。 */
  windupRemaining: number;
  /** 当前（或最近一次）预警的总时长（秒），用于画进度条。 */
  windupDuration: number;
  staggerRemaining: number;
  frozenRemaining: number;
  /** 距下次可出手的剩余冷却（秒）。 */
  attackCooldownRemaining: number;
  /** 收招剩余时间（秒）；仅 state==='recover' 时 > 0。 */
  recoverRemaining: number;
  /** 灼烧：层数（= 命中时的 ember_edge 层数）、剩余时间与距下次跳伤的计时。 */
  burnStacks: number;
  burnRemaining: number;
  burnTickTimer: number;
  /** 减速：层数（= 命中时的 frost_touch 层数）、剩余时间。速度倍率 = 1 - 0.2 × slowStacks。 */
  slowStacks: number;
  slowRemaining: number;
  /** Boss 阶段；非 Boss 恒为 1。 */
  phase: 1 | 2;
  /** Boss 是否已进入阶段 2；非 Boss 恒为 false。 */
  enraged: boolean;
  /** 仅 Boss 使用：下一次攻击在阶段攻击循环中的下标。 */
  patternIndex: number;
  /** cinder 横移方向（1 / -1），其余敌人为 1。 */
  strafeSign: 1 | -1;
}

export interface ProjectileState {
  id: number;
  /** 发射者敌人 id。 */
  ownerId: number;
  ownerKind: EnemyKind;
  attack: ProjectileAttack;
  x: number;
  z: number;
  vx: number;
  vz: number;
  speed: number;
  damage: number;
  radius: number;
  /** 剩余寿命（秒）；<= 0 时移除。 */
  remainingLife: number;
  maxLife: number;
}

export interface RoomState {
  index: number;
  name: string;
  isBoss: boolean;
  /** 清房后为 true（Boss 房在胜利时为 true）。 */
  cleared: boolean;
  obstacles: Obstacle[];
}

export interface RunStats {
  /** 击杀数（Boss 也计 1）。 */
  kills: number;
  /** 余烬（score）：击杀获得，仅作结算统计。 */
  embers: number;
  /** 已清空的房间数（0..7）；清空普通房即 +1，胜利时含 Boss 房 = 7。 */
  roomsCleared: number;
  /** 战斗阶段累计时长（秒），reward / victory / defeat 期间不增长。 */
  elapsed: number;
  /** 对敌人累计造成的伤害（按结算伤害累计，不按剩余生命截断）。 */
  damageDealt: number;
}

export interface FrostPrisonState {
  /** 当前累计的攻击命中次数（跨敌人）。 */
  hits: number;
  /** 触发冻结所需命中次数：未拥有永冻为 0；1 层为 4；2 层为 3。 */
  required: number;
}

/* ------------------------------------------------------------------ */
/* 事件                                                                 */
/* ------------------------------------------------------------------ */

export interface AttackEvent {
  type: 'attack';
  x: number;
  z: number;
  yaw: number;
  /** 本次索敌实际使用的单位方向。 */
  aimedX: number;
  aimedZ: number;
  /** 命中的主目标 id；未命中为 null（仍会进入冷却并发出 attack 事件）。 */
  targetId: number | null;
  /** 仅 VR 轨迹挥砍携带：本次挥速加伤倍率 1.0..1.8（可用于「疾斩」播报与力度反馈）。 */
  speedFactor?: number;
}

export interface HitEvent {
  type: 'hit';
  targetId: number;
  enemyKind: EnemyKind;
  x: number;
  z: number;
  /** 本次结算伤害（不按剩余生命截断）。 */
  damage: number;
  crit: boolean;
  /** 是否为回响追加伤害。 */
  echo: boolean;
  source: HitSource;
  /** 本次伤害是否击杀目标。 */
  killed: boolean;
}

export interface CritEvent {
  type: 'crit';
  targetId: number;
  x: number;
  z: number;
  damage: number;
}

export interface EnemyDeathEvent {
  type: 'enemyDeath';
  targetId: number;
  enemyKind: EnemyKind;
  x: number;
  z: number;
  embers: number;
  source: HitSource;
}

export interface NovaEvent {
  type: 'nova';
  /** 爆炸位置（死亡敌人位置）。 */
  x: number;
  z: number;
  radius: number;
  damage: number;
  /** 触发爆炸的敌人 id。 */
  sourceId: number;
  /** 被爆炸命中的其他敌人数量。 */
  hits: number;
}

export interface FreezeEvent {
  type: 'freeze';
  targetId: number;
  enemyKind: EnemyKind;
  x: number;
  z: number;
  duration: number;
}

export interface PlayerHitEvent {
  type: 'playerHit';
  /** 实际扣除的生命值（格挡后为减伤后的数值）。 */
  damage: number;
  /** 被格挡 / 弹反 / 无敌帧免除的伤害（无则为 0）。 */
  negated: number;
  blocked: boolean;
  hpAfter: number;
  source: PlayerDamageSource;
  sourceId: number;
  x: number;
  z: number;
}

export interface BlockEvent {
  type: 'block';
  /** 实际承受的伤害。 */
  damage: number;
  /** 格挡减免掉的伤害。 */
  negated: number;
  hpAfter: number;
  source: PlayerDamageSource;
  sourceId: number;
  x: number;
  z: number;
}

export interface ParryEvent {
  type: 'parry';
  /** 玩家位置。 */
  x: number;
  z: number;
  sourceId: number;
  enemyKind: EnemyKind | null;
  /** 弹反的是否为弹丸（true 时 projectile 消失；近战 / 重砸为 false）。 */
  projectile: boolean;
}

export interface EnemyShootEvent {
  type: 'enemyShoot';
  enemyId: number;
  enemyKind: EnemyKind;
  x: number;
  z: number;
  /** 瞄准基准方向的 yaw（fan 为扇形中心方向；ring 为第一发的基准方向）。 */
  yaw: number;
  /** 本次实际生成的弹丸数。 */
  count: number;
  attack: ProjectileAttack;
}

export interface EnemyWindupEvent {
  type: 'enemyWindup';
  enemyId: number;
  enemyKind: EnemyKind;
  attack: EnemyAttackKind;
  x: number;
  z: number;
  /** 预警时长（秒）。 */
  duration: number;
}

export interface SkillEvent {
  type: 'skill';
  startX: number;
  startZ: number;
  endX: number;
  endZ: number;
  yaw: number;
  distance: number;
  /** 被余烬冲刺命中的敌人数（每个敌人每次施放至多一次）。 */
  hits: number;
}

export interface SwordQiEvent {
  type: 'swordQi';
  /** 剑气释放时玩家的位置（波前起点）。 */
  x: number;
  z: number;
  yaw: number;
  dirX: number;
  dirZ: number;
  /** 推进距离（米）与扇形半角（度）。 */
  distance: number;
  halfAngleDeg: number;
}

/** VR 挥砍被盾卫正面盾牌弹开：伤害按正面减伤结算，但不附加附魔、不回响、不充能。 */
export interface DeflectEvent {
  type: 'deflect';
  targetId: number;
  /** 盾卫位置（火花/弹开特效落点）。 */
  x: number;
  z: number;
  /** 盾面法线（盾卫正面朝向，单位向量）。 */
  nx: number;
  nz: number;
  /** 被弹开的一击结算伤害（已含正面减伤）。 */
  damage: number;
}

export interface FinisherReadyEvent {
  type: 'finisherReady';
  /** 满槽所需充能。 */
  charge: number;
}

/** 剑气能量从未满到满的一次性提示事件（满后保持满，不重复发出）。 */
export interface SwordQiReadyEvent {
  type: 'swordQiReady';
  /** 当前能量（等于满槽值）。 */
  energy: number;
}

/** 烈焰回旋斩：满槽后由下一次普通攻击/挥砍触发，命中半径内全部敌人。 */
export interface FinisherEvent {
  type: 'finisher';
  x: number;
  z: number;
  radius: number;
  /** 基础单目标伤害（不含暴击）。 */
  damage: number;
  /** 半径内被命中的敌人数量。 */
  hits: number;
}

export interface BossPhaseEvent {
  type: 'bossPhase';
  phase: 2;
  x: number;
  z: number;
}

export interface RoomClearEvent {
  type: 'roomClear';
  roomIndex: number;
  roomName: string;
}

export interface RewardChosenEvent {
  type: 'rewardChosen';
  upgradeId: UpgradeId;
  upgradeName: string;
  /** 选择后的累计层数。 */
  stacks: number;
  /** 选升级前所在房间。 */
  roomIndex: number;
  /** 即将进入的房间索引。 */
  nextRoomIndex: number;
}

export interface HealEvent {
  type: 'heal';
  amount: number;
  hpAfter: number;
  x: number;
  z: number;
  reason: 'ember_heart' | 'roomAdvance';
}

export interface VictoryEvent {
  type: 'victory';
  seed: string;
  elapsed: number;
  embers: number;
  kills: number;
  hp: number;
}

export interface DefeatEvent {
  type: 'defeat';
  seed: string;
  roomIndex: number;
  elapsed: number;
  embers: number;
  kills: number;
}

export type GameEvent =
  | AttackEvent
  | HitEvent
  | CritEvent
  | EnemyDeathEvent
  | NovaEvent
  | FreezeEvent
  | PlayerHitEvent
  | BlockEvent
  | ParryEvent
  | EnemyShootEvent
  | EnemyWindupEvent
  | SkillEvent
  | SwordQiEvent
  | DeflectEvent
  | FinisherReadyEvent
  | SwordQiReadyEvent
  | FinisherEvent
  | BossPhaseEvent
  | RoomClearEvent
  | RewardChosenEvent
  | HealEvent
  | VictoryEvent
  | DefeatEvent;

export type GameEventType = GameEvent['type'];

/** 一局游戏的完整状态；普通可 JSON 序列化对象。渲染层把它当作只读数据读取。 */
export interface RunState {
  /** 规范化后的种子（见 normalizeSeed）。 */
  seed: string;
  phase: GamePhase;
  /** 0..5 普通房，6 Boss 房。 */
  roomIndex: number;
  /** 恒为 7（6 普通房 + 1 Boss 房）。 */
  totalRooms: number;
  room: RoomState;
  player: PlayerState;
  enemies: EnemyState[];
  projectiles: ProjectileState[];
  effects: EffectState[];
  /** 正在向前推进的 X 型双剑气波（仅为渲染与逐帧命中判定使用）。 */
  swordQiWaves: SwordQiWaveState[];
  /** 12 个升级 id 全部存在，值为当前层数 0..2。 */
  upgrades: Record<UpgradeId, number>;
  /** phase==='reward' 时为三选一候选（1..3 个，不重复）；其余阶段为 []。 */
  rewardOptions: UpgradeId[];
  frostPrison: FrostPrisonState;
  stats: RunStats;
  /** 本帧事件：每次 update 开始时清空；chooseUpgrade 追加的 rewardChosen / heal 保留到下一次 update。 */
  events: GameEvent[];
}

/* ------------------------------------------------------------------ */
/* 存档                                                                 */
/* ------------------------------------------------------------------ */

/** 最小存储接口（与 DOM Storage 的 getItem / setItem 结构兼容）。 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type RunResult = 'victory' | 'defeat';
export type SnapTurnDeg = 30 | 45;

export interface SaveSettings {
  snapTurnDeg: SnapTurnDeg;
  teleportEnabled: boolean;
  /** 坐姿模式：VR 中按实时头高自动抬高玩家 rig，使坐姿玩家的眼/手高度与站姿对齐。 */
  seatedMode: boolean;
  muted: boolean;
  /** 0..1 */
  volume: number;
  /** 0.1..5，默认 1.0（旧存档缺失该字段时加载为 1.0）。 */
  mouseSensitivity: number;
}

export interface SaveHistoryEntry {
  seed: string;
  result: RunResult;
  /** 结束时到达的房间索引 0..6。 */
  room: number;
  /** ISO 8601 时间字符串。 */
  date: string;
}

export interface SaveData {
  version: 1;
  /** 历史最高到达的房间索引 0..6（初始 0）。 */
  bestRoom: number;
  /** 历史最高清空的房间数 0..7（初始 0；胜利为 7）。 */
  bestFloor: number;
  victories: number;
  runs: number;
  /** 历史获得过的升级 id（按 UPGRADE_IDS 顺序去重）。 */
  unlockedUpgrades: UpgradeId[];
  settings: SaveSettings;
  /** 最近一次被 recordRun 记录的种子；初始 ''。 */
  lastSeed: string;
  /** 最近 20 条记录，旧 → 新。 */
  history: SaveHistoryEntry[];
}
