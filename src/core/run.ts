/**
 * RunEngine：一局《余烬回廊》的纯逻辑核心（不依赖 Babylon / DOM / Node）。
 *
 * 时间与顺序（每次 update，dt 先钳制到 [0, 0.05]）：
 *   1. 玩家计时器（攻击 / 技能 / 无敌帧 / 弹反冷却与窗口）
 *   2. 格挡与弹反窗口（block 上升沿；弹反锁定期间的新按下不会开启窗口）
 *   3. 转向（turn × dt）与移动（障碍推出、边界、敌人推挤）
 *   4. 余烬冲刺（skill 上升沿、冷却判定）
 *   5. 普通攻击（VR 轨迹命中 / 桌面自动索敌；attack 与冷却判定）
 *   6. 敌方状态：减速 / 灼烧跳伤 → 敌人 AI（眩晕 / 冻结 → 预警 / 收招 / 追击）→ 敌人间分离
 *   7. 弹丸移动、撞障碍 / 边界消失、命中玩家（格挡 / 弹反 / 无敌帧）
 *   8. 清房检查与特效 TTL 衰减
 *
 * 任何时刻只要 phase 不是 'combat'，update 只清空 events 然后直接返回（不推进任何计时器）。
 */
import {
  ANGLE_EPSILON,
  ARENA,
  BOSS_DEF,
  BOSS_ROOM_INDEX,
  ENEMY_DEFS,
  FINISHER,
  MAX_DT,
  MAX_EFFECTS,
  MAX_EVENTS,
  MAX_PROJECTILES,
  MELEE_HIT_GRACE,
  PLAYER_BASE,
  PLAYER_SPAWN,
  ROOM_ADVANCE_HEAL_RATIO,
  TOTAL_ROOMS,
  UPGRADE_BY_ID,
  UPGRADE_VALUES,
  VR_SWING_SPEED,
  createEmptyUpgrades,
} from '../data/content';
import {
  DEG2RAD,
  TAU,
  bladeSweepHitsCircle,
  clamp,
  isWalkableInArena,
  normalizeAngle,
  resolveCirclePosition,
} from './geometry';
import { DEFAULT_SEED, Rng, hashSeed, normalizeSeed, type RandomSource } from './rng';
import { drawRewardOptions, generateRoomPlan } from './rooms';
import type {
  EnemyAttackKind,
  EnemyKind,
  EnemySpawn,
  EnemyState,
  EffectKind,
  EffectState,
  GameEvent,
  HitSource,
  InputState,
  PlayerDamageSource,
  PlayerState,
  ProjectileAttack,
  ProjectileState,
  RunEngineOptions,
  RunState,
  SwordQiWaveState,
  UpgradeId,
} from './types';

const COS_ATTACK_HALF_ANGLE = Math.cos(PLAYER_BASE.attackHalfAngleDeg * DEG2RAD);
const TAN_SWORD_QI_HALF_ANGLE = Math.tan(PLAYER_BASE.swordQiHalfAngleDeg * DEG2RAD);
const WARDEN_HALF_ANGLE_DEG = ENEMY_DEFS.warden.frontHalfAngleDeg ?? 60;
const WARDEN_FRONT_MULTIPLIER = ENEMY_DEFS.warden.frontDamageMultiplier ?? 0.25;
const COS_WARDEN_HALF_ANGLE = Math.cos(WARDEN_HALF_ANGLE_DEG * DEG2RAD);
const BOSS_SLAM_TRIGGER_DISTANCE = 2.6;
const ENEMY_SEPARATION_GAP = 0.1;
const SKILL_DASH_STEP = 0.1;

type PlayerDamageOutcome = 'ignored' | 'dodged' | 'parried' | 'blocked' | 'hit';

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function frostPrisonRequiredFor(stacks: number): number {
  if (stacks <= 0) return 0;
  return stacks === 1 ? UPGRADE_VALUES.frostPrison.hitsAtStack1 : UPGRADE_VALUES.frostPrison.hitsAtStack2;
}

function createInitialPlayer(upgrades: Record<UpgradeId, number>): PlayerState {
  const maxHp = PLAYER_BASE.maxHp + UPGRADE_VALUES.emberHeart.maxHpPerStack * upgrades.ember_heart;
  return {
    x: PLAYER_SPAWN.x,
    z: PLAYER_SPAWN.z,
    yaw: PLAYER_SPAWN.yaw,
    radius: PLAYER_BASE.radius,
    hp: maxHp,
    maxHp,
    alive: true,
    blocking: false,
    parryWindowRemaining: 0,
    parryCooldownRemaining: 0,
    blockReduction: PLAYER_BASE.blockReduction,
    invulnerableRemaining: 0,
    attackCooldown: 0,
    attackCooldownMax: PLAYER_BASE.attackCooldown,
    skillCooldown: 0,
    skillCooldownMax: PLAYER_BASE.skillCooldown,
    swordQiEnergy: 0,
    swordQiEnergyMax: PLAYER_BASE.swordQiEnergyMax,
    damage: PLAYER_BASE.damage,
    critChance: PLAYER_BASE.critChance,
    critMultiplier: PLAYER_BASE.critMultiplier,
    moveSpeed: PLAYER_BASE.moveSpeed,
    finisherCharge: 0,
    finisherMax: FINISHER.maxCharge,
    finisherReady: false,
  };
}

function createEnemyState(id: number, spawn: EnemySpawn, indexInRoom: number): EnemyState {
  const kind = spawn.kind;
  const isBoss = kind === 'boss';
  const base = isBoss ? BOSS_DEF : ENEMY_DEFS[kind];
  return {
    id,
    kind,
    name: base.name,
    isBoss,
    x: spawn.x,
    z: spawn.z,
    yaw: spawn.yaw,
    radius: base.radius,
    hp: base.maxHp,
    maxHp: base.maxHp,
    state: 'chase',
    pendingAttack: null,
    windupRemaining: 0,
    windupDuration: 0,
    staggerRemaining: 0,
    frozenRemaining: 0,
    // 开局给敌人 0.5~0.8 秒（Boss 0.8 秒）的初始冷却，避免进房瞬间同时出手。
    attackCooldownRemaining: isBoss ? 0.8 : 0.5 + 0.15 * (indexInRoom % 3),
    recoverRemaining: 0,
    burnStacks: 0,
    burnRemaining: 0,
    burnTickTimer: 0,
    slowStacks: 0,
    slowRemaining: 0,
    phase: 1,
    enraged: false,
    patternIndex: 0,
    strafeSign: indexInRoom % 2 === 0 ? 1 : -1,
  };
}

export class RunEngine {
  /** 整局状态（普通可 JSON 序列化对象）。渲染层按只读方式读取；需要副本用 getSnapshot()。 */
  readonly state: RunState;

  private readonly combatRng: RandomSource;
  private prevSkillHeld = false;
  private prevBlockHeld = false;
  private nextEnemyId = 1;
  private nextProjectileId = 1;
  private nextEffectId = 1;
  private nextSwordQiWaveId = 1;
  private debugInvincible = false;

  /**
   * @param seed 任意字符串；经 normalizeSeed 规范化（空串 / 非法 → DEFAULT_SEED）。
   * @param options.combatRng 可选：注入战斗随机源（仅暴击与回响判定），缺省为 seed 派生的 Rng。
   */
  constructor(seed: string = DEFAULT_SEED, options: RunEngineOptions = {}) {
    const normalized = normalizeSeed(seed);
    this.combatRng = options.combatRng ?? new Rng(hashSeed(`${normalized}|combat`));
    const upgrades = createEmptyUpgrades();
    this.state = {
      seed: normalized,
      phase: 'combat',
      roomIndex: 0,
      totalRooms: TOTAL_ROOMS,
      room: { index: 0, name: '', isBoss: false, cleared: false, obstacles: [] },
      player: createInitialPlayer(upgrades),
      enemies: [],
      projectiles: [],
      effects: [],
      swordQiWaves: [],
      upgrades,
      rewardOptions: [],
      frostPrison: { hits: 0, required: 0 },
      stats: { kills: 0, embers: 0, roomsCleared: 0, elapsed: 0, damageDealt: 0 },
      events: [],
    };
    this.enterRoom(0, true);
  }

  /* ================================================================ */
  /* 公共 API                                                          */
  /* ================================================================ */

  /**
   * 推进一帧。dtSeconds 会被钳制到 [0, MAX_DT=0.05]；NaN / 负数视为 0（只清空 events）。
   * 每次调用开始时清空 state.events。非 combat 阶段直接返回。
   */
  update(dtSeconds: number, input: InputState): void {
    const state = this.state;
    const skillHeld = input.skill === true;
    const blockHeld = input.block === true;
    state.events.length = 0;
    if (state.phase !== 'combat') {
      this.prevSkillHeld = skillHeld;
      this.prevBlockHeld = blockHeld;
      return;
    }
    const dt = typeof dtSeconds === 'number' && Number.isFinite(dtSeconds) ? clamp(dtSeconds, 0, MAX_DT) : 0;
    if (dt <= 0) return;
    this.step(dt, input, blockHeld, skillHeld);
  }

  /**
   * 奖励阶段选择升级。仅在 phase === 'reward' 且 index 为 rewardOptions 的合法整数下标时生效：
   * 应用升级、回复（进入下一房 +15% 最大生命）、重建下一房（或 Boss 房）并回到 combat，返回 true。
   * 其他任何情况返回 false 且不修改状态。
   */
  chooseUpgrade(index: number): boolean {
    const state = this.state;
    if (state.phase !== 'reward') return false;
    if (!Number.isInteger(index) || index < 0 || index >= state.rewardOptions.length) return false;
    const id = state.rewardOptions[index] as UpgradeId | undefined;
    if (id === undefined) return false;
    const def = UPGRADE_BY_ID[id];
    const current = state.upgrades[id] ?? 0;
    if (current >= def.maxStacks) return false;
    const roomIndex = state.roomIndex;
    if (roomIndex >= BOSS_ROOM_INDEX) return false;
    const next = current + 1;
    state.upgrades[id] = next;

    const p = state.player;
    let emberHeartHealed = 0;
    if (id === 'ember_heart') {
      // 最大生命 +20，并立即回复等量（20）生命。
      emberHeartHealed = UPGRADE_VALUES.emberHeart.maxHpPerStack;
      p.maxHp = round2(p.maxHp + emberHeartHealed);
      p.hp = round2(Math.min(p.maxHp, p.hp + emberHeartHealed));
    }
    this.refreshDerived();

    state.rewardOptions = [];
    this.pushEvent({
      type: 'rewardChosen',
      upgradeId: id,
      upgradeName: def.name,
      stacks: next,
      roomIndex,
      nextRoomIndex: roomIndex + 1,
    });

    // 进入下一房：重建房间、玩家回到出生点；HP 与 upgrades 保留。
    this.enterRoom(roomIndex + 1, false);

    if (emberHeartHealed > 0) {
      // 选取时已回复 20 点（旧 hp ≤ 旧 maxHp，故必然能完整回复 20 点）；这里只补事件与特效。
      const healed = emberHeartHealed;
      this.pushEvent({ type: 'heal', amount: healed, hpAfter: p.hp, x: p.x, z: p.z, reason: 'ember_heart' });
      this.addEffect('heal', p.x, p.z, 0.5, 1.0, `+${healed}`);
    }

    // 进入下一房回复 15% 最大生命（向下取整到 0.01；不超过 maxHp）。
    const roomHeal = round2(p.maxHp * ROOM_ADVANCE_HEAL_RATIO);
    const actual = round2(Math.min(p.maxHp - p.hp, roomHeal));
    if (actual > 0) {
      p.hp = round2(p.hp + actual);
      this.pushEvent({ type: 'heal', amount: actual, hpAfter: p.hp, x: p.x, z: p.z, reason: 'roomAdvance' });
      this.addEffect('heal', p.x, p.z, 0.5, 1.0, `+${actual}`);
    }
    return true;
  }

  /** 直接设置玩家朝向（弧度，规范化到 (-π, π]）。非有限值忽略。 */
  setYaw(rad: number): void {
    if (typeof rad !== 'number' || !Number.isFinite(rad)) return;
    this.state.player.yaw = normalizeAngle(rad);
  }

  /**
   * 圆形落点校验：默认只检查场地边界与圆形障碍；includeEnemies=true 时额外要求不与任何存活敌人重叠
   * （相切允许）。radius 缺省为玩家半径 0.45。
   */
  isWalkable(x: number, z: number, radius: number = PLAYER_BASE.radius, includeEnemies = false): boolean {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return false;
    const r = typeof radius === 'number' && Number.isFinite(radius) && radius >= 0 ? radius : PLAYER_BASE.radius;
    const state = this.state;
    if (!isWalkableInArena(x, z, r, state.room.obstacles, ARENA.halfSize)) return false;
    if (includeEnemies) {
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i] as EnemyState;
        if (e.hp <= 0) continue;
        const dx = x - e.x;
        const dz = z - e.z;
        const min = r + e.radius;
        if (dx * dx + dz * dz < min * min - ANGLE_EPSILON) return false;
      }
    }
    return true;
  }

  /** 深拷贝整局状态（JSON 往返）；返回的对象与引擎内部状态互不影响。 */
  getSnapshot(): RunState {
    return JSON.parse(JSON.stringify(this.state)) as RunState;
  }

  /* ================================================================ */
  /* 自动化验收辅助（不参与正常玩法与存档）                                  */
  /* ================================================================ */

  /**
   * 调试：对当前所有存活敌人依次走正常伤害 / 死亡流程（固定 14 点、非暴击、来源 'attack'），
   * 会正常触发余烬新星（若已拥有）、统计击杀 / 余烬 / damageDealt；Boss 可被击杀并进入 victory；
   * 普通房清空后进入 reward。仅 phase === 'combat' 时有效，否则忽略。
   */
  debugKillAllEnemies(): void {
    const state = this.state;
    if (state.phase !== 'combat') return;
    const targets = state.enemies.slice();
    if (targets.length === 0) return;
    for (let i = 0; i < targets.length; i++) {
      if (state.phase !== 'combat') break;
      const target = targets[i] as EnemyState;
      // 反复以普通攻击伤害（14、非暴击）命中，直到目标死亡；期间可能被余烬新星提前击杀。
      let guard = 0;
      while (state.phase === 'combat' && target.hp > 0 && state.enemies.includes(target) && guard < 1000) {
        this.applyEnemyDamage(target, PLAYER_BASE.damage, 'attack', false, false);
        guard++;
      }
    }
    if (state.phase === 'combat') this.checkRoomCleared();
  }

  /**
   * 调试：设置玩家当前生命（非有限值忽略；钳制到 0..maxHp，保留两位小数）。
   * hp > 0 时清除死亡标记；hp ≤ 0 时在下一次 update 进入 defeat（同时发出 defeat 事件）。
   * 不改变当前 phase（已处于 defeat 时请配合 debugSkipToRoom 重新开始）。
   */
  debugSetPlayerHp(hp: number): void {
    if (typeof hp !== 'number' || !Number.isFinite(hp)) return;
    const p = this.state.player;
    p.hp = round2(clamp(hp, 0, p.maxHp));
    if (p.hp > 0) p.alive = true;
  }

  /**
   * 调试：立即重建并跳转到指定房间（0..5 普通房，6 Boss 房）。保留 HP、upgrades、stats 与计数器；
   * 清空弹丸、特效、rewardOptions，玩家回到出生点并重置冷却；phase 置为 'combat'。
   * 非法 index（非整数 / 越界）忽略。若 HP ≤ 0，下一次 update 仍会进入 defeat。
   */
  debugSkipToRoom(index: number): void {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > BOSS_ROOM_INDEX) return;
    const p = this.state.player;
    p.alive = p.hp > 0;
    this.enterRoom(index, true);
  }

  /**
   * 调试：开启后玩家不受任何伤害（弹反判定仍生效：窗口内命中依旧弹反并硬直攻击者；
   * 其余攻击不扣血、不压 playerHit / block 事件）。关闭后恢复正常。不写入 state / 存档。
   */
  debugSetInvincible(enabled: boolean): void {
    this.debugInvincible = enabled === true;
  }

  /* ================================================================ */
  /* 帧推进                                                            */
  /* ================================================================ */

  private step(dt: number, input: InputState, blockHeld: boolean, skillHeld: boolean): void {
    const state = this.state;
    const p = state.player;

    if (p.hp <= 0 || !p.alive) {
      p.hp = Math.max(0, p.hp);
      p.alive = false;
      this.triggerDefeat();
      return;
    }

    state.stats.elapsed = Math.round((state.stats.elapsed + dt) * 1000) / 1000;

    // ---- 1. 玩家计时器 ----
    p.attackCooldown = Math.max(0, p.attackCooldown - dt);
    p.skillCooldown = Math.max(0, p.skillCooldown - dt);
    p.invulnerableRemaining = Math.max(0, p.invulnerableRemaining - dt);
    p.parryCooldownRemaining = Math.max(0, p.parryCooldownRemaining - dt);
    p.parryWindowRemaining = Math.max(0, p.parryWindowRemaining - dt);

    // ---- 2. 格挡与弹反窗口（上升沿） ----
    if (blockHeld) {
      if (!this.prevBlockHeld && p.parryCooldownRemaining <= 0) {
        p.parryWindowRemaining = PLAYER_BASE.parryWindow;
      }
      p.blocking = true;
    } else {
      p.blocking = false;
      p.parryWindowRemaining = 0;
    }
    this.prevBlockHeld = blockHeld;

    // ---- 3. 转向与移动 ----
    const turn = finiteOr(input.turn, 0);
    if (turn !== 0) p.yaw = normalizeAngle(p.yaw + turn * dt);

    let mx = finiteOr(input.moveX, 0);
    let mz = finiteOr(input.moveZ, 0);
    const moveLen = Math.hypot(mx, mz);
    if (moveLen > 1) {
      mx /= moveLen;
      mz /= moveLen;
    }
    if (mx !== 0 || mz !== 0) {
      const sinY = Math.sin(p.yaw);
      const cosY = Math.cos(p.yaw);
      // right = (cos, -sin)，forward = (sin, cos)
      const dirX = cosY * mx + sinY * mz;
      const dirZ = -sinY * mx + cosY * mz;
      const speed = p.moveSpeed * (p.blocking ? PLAYER_BASE.blockMoveMultiplier : 1);
      this.movePlayer(dirX * speed * dt, dirZ * speed * dt);
    }

    // ---- 4. 余烬冲刺（上升沿 + 冷却） ----
    if (skillHeld && !this.prevSkillHeld && p.skillCooldown <= 0) {
      this.castSkill();
    }
    this.prevSkillHeld = skillHeld;
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }
    this.checkRoomCleared();
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }

    // ---- 4.5 X 型双剑气（单帧请求 + 能量满槽） ----
    if (input.swordQi === true && p.swordQiEnergy >= p.swordQiEnergyMax) {
      this.castSwordQi();
    }
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }
    this.checkRoomCleared();
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }

    // ---- 5. 普通攻击（桌面按住连发有冷却；VR 剑刃轨迹挥砍无固定冷却） ----
    if (input.attack === true && (input.meleeSweep !== undefined || p.attackCooldown <= 0)) {
      this.playerAttack(input);
      if (state.phase === 'combat') this.checkRoomCleared();
      if (state.phase !== 'combat') {
        this.tickEffects(dt);
        return;
      }
    }

    // ---- 6. 敌方状态与 AI ----
    this.updateEnemyStatuses(dt);
    if (state.phase === 'combat') this.checkRoomCleared();
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }
    this.updateEnemyAI(dt);
    if (state.phase === 'combat') this.separateEnemies();
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }

    // ---- 7. 弹丸 ----
    this.updateProjectiles(dt);
    if (state.phase === 'combat') this.updateSwordQiWaves(dt);
    if (state.phase !== 'combat') {
      this.tickEffects(dt);
      return;
    }
    this.checkRoomCleared();

    // ---- 8. 特效 TTL ----
    this.tickEffects(dt);
  }

  /* ================================================================ */
  /* 玩家                                                              */
  /* ================================================================ */

  /** 依据当前 upgrades 重新计算派生数值（最大生命、移速、暴击、攻击冷却、格挡减伤、永冻阈值）。 */
  private refreshDerived(): void {
    const state = this.state;
    const p = state.player;
    const u = state.upgrades;
    p.maxHp = round2(PLAYER_BASE.maxHp + UPGRADE_VALUES.emberHeart.maxHpPerStack * u.ember_heart);
    p.moveSpeed = round4(PLAYER_BASE.moveSpeed * (1 + UPGRADE_VALUES.galeFeather.moveSpeedBonusPerStack * u.gale_feather));
    p.critChance = round4(PLAYER_BASE.critChance + UPGRADE_VALUES.galeCrit.critChanceBonusPerStack * u.gale_crit);
    p.attackCooldownMax = PLAYER_BASE.attackCooldown * Math.pow(UPGRADE_VALUES.galeDance.cooldownMultiplierPerStack, u.gale_dance);
    p.blockReduction = round4(
      Math.min(
        PLAYER_BASE.maxBlockReduction,
        PLAYER_BASE.blockReduction + UPGRADE_VALUES.frostArmor.blockBonusPerStack * u.frost_armor,
      ),
    );
    p.attackCooldown = Math.min(p.attackCooldown, p.attackCooldownMax);
    p.damage = PLAYER_BASE.damage;
    p.critMultiplier = PLAYER_BASE.critMultiplier;
    p.hp = Math.min(p.hp, p.maxHp);
    state.frostPrison.required = frostPrisonRequiredFor(u.frost_prison);
    state.frostPrison.hits = Math.min(state.frostPrison.hits, state.frostPrison.required);
  }

  private movePlayer(dx: number, dz: number): void {
    const state = this.state;
    const p = state.player;
    const obstacles = state.room.obstacles;
    const half = ARENA.halfSize;
    let pos = resolveCirclePosition(p.x + dx, p.z + dz, p.radius, obstacles, half);
    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i] as EnemyState;
        const ex = pos.x - e.x;
        const ez = pos.z - e.z;
        const d = Math.hypot(ex, ez);
        const min = p.radius + e.radius;
        if (d < min) {
          if (d < 1e-6) {
            pos.x = e.x + min;
            pos.z = e.z;
          } else {
            const k = min / d;
            pos.x = e.x + ex * k;
            pos.z = e.z + ez * k;
          }
        }
      }
      pos = resolveCirclePosition(pos.x, pos.z, p.radius, obstacles, half);
    }
    p.x = pos.x;
    p.z = pos.z;
  }

  /** 余烬冲刺：沿 yaw 方向以 0.1m 步进寻找最远合法落点（边界 / 障碍 / 敌人均阻挡，不穿越）。 */
  private castSkill(): void {
    const state = this.state;
    const p = state.player;
    const dirX = Math.sin(p.yaw);
    const dirZ = Math.cos(p.yaw);
    const startX = p.x;
    const startZ = p.z;
    let endX = startX;
    let endZ = startZ;
    const maxSteps = Math.floor(PLAYER_BASE.skillRange / SKILL_DASH_STEP + 1e-9);
    for (let i = 1; i <= maxSteps; i++) {
      const d = i * SKILL_DASH_STEP;
      const cx = startX + dirX * d;
      const cz = startZ + dirZ * d;
      if (!this.isWalkable(cx, cz, p.radius, true)) break;
      endX = cx;
      endZ = cz;
    }
    p.x = endX;
    p.z = endZ;
    p.skillCooldown = PLAYER_BASE.skillCooldown;
    p.invulnerableRemaining = Math.max(p.invulnerableRemaining, PLAYER_BASE.skillInvulnerable);

    const radius = PLAYER_BASE.skillRadius;
    const targets: EnemyState[] = [];
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i] as EnemyState;
      if (e.hp <= 0) continue;
      const nearStart = Math.hypot(e.x - startX, e.z - startZ) <= radius + ANGLE_EPSILON;
      const nearEnd = Math.hypot(e.x - endX, e.z - endZ) <= radius + ANGLE_EPSILON;
      if (nearStart || nearEnd) targets.push(e);
    }

    this.pushEvent({
      type: 'skill',
      startX,
      startZ,
      endX,
      endZ,
      yaw: p.yaw,
      distance: round2(Math.hypot(endX - startX, endZ - startZ)),
      hits: targets.length,
    });
    this.addEffect('skillStart', startX, startZ, 0.35, radius);
    this.addEffect('skillEnd', endX, endZ, 0.35, radius);

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i] as EnemyState;
      if (state.phase !== 'combat') break;
      if (target.hp <= 0) continue;
      if (!state.enemies.includes(target)) continue;
      this.applyEnemyDamage(target, PLAYER_BASE.skillDamage, 'skill', false, false);
    }
  }

  private playerAttack(input: InputState): void {
    const state = this.state;
    const p = state.player;
    // 终结技满槽：本次普通攻击 / VR 挥砍（即使挥空）替换为烈焰回旋斩并清空充能。
    if (p.finisherReady) {
      if (input.meleeSweep === undefined) p.attackCooldown = p.attackCooldownMax;
      this.castFinisher();
      return;
    }
    let aimX = Math.sin(p.yaw);
    let aimZ = Math.cos(p.yaw);
    const ox = input.attackDirX;
    const oz = input.attackDirZ;
    if (typeof ox === 'number' && typeof oz === 'number' && Number.isFinite(ox) && Number.isFinite(oz)) {
      const len = Math.hypot(ox, oz);
      if (len > 1e-6) {
        aimX = ox / len;
        aimZ = oz / len;
      }
    }

    // VR：剑刃轨迹是本次普通攻击唯一的命中依据（不读取玩家朝向/攻击距离角锥），
    // 且不进入攻击冷却——攻速完全由玩家真实挥臂与回摆重新武装决定；桌面保留冷却。
    const sweep = input.meleeSweep;
    if (sweep !== undefined) {
      // 挥速加伤：剑速 ≤ 2.2 m/s 为 1.0 倍，之后每 m/s +0.28，封顶 1.8 倍。
      const rawSpeed = input.meleeSpeed;
      const speed = typeof rawSpeed === 'number' && Number.isFinite(rawSpeed) ? rawSpeed : VR_SWING_SPEED.baseSpeed;
      const speedFactor = clamp(
        1 + (speed - VR_SWING_SPEED.baseSpeed) * VR_SWING_SPEED.gainPerMps,
        1,
        VR_SWING_SPEED.maxMultiplier,
      );
      const sweepHits: { enemy: EnemyState; d: number }[] = [];
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i] as EnemyState;
        if (e.hp <= 0) continue;
        if (!bladeSweepHitsCircle(sweep, e.x, e.z, e.radius + PLAYER_BASE.bladeHalfWidth)) continue;
        sweepHits.push({ enemy: e, d: Math.hypot(e.x - p.x, e.z - p.z) });
      }
      sweepHits.sort((a, b) => a.d - b.d || a.enemy.id - b.enemy.id);
      this.pushEvent({
        type: 'attack',
        x: p.x,
        z: p.z,
        yaw: p.yaw,
        aimedX: aimX,
        aimedZ: aimZ,
        targetId: sweepHits.length > 0 ? (sweepHits[0] as { enemy: EnemyState }).enemy.id : null,
        speedFactor,
      });
      for (let i = 0; i < sweepHits.length; i++) {
        if (state.phase !== 'combat') break;
        const target = (sweepHits[i] as { enemy: EnemyState }).enemy;
        // 前一目标的余烬新星等效果可能已将其击杀；一次挥砍对每个敌人最多结算一次。
        if (target.hp <= 0 || !state.enemies.includes(target)) continue;
        const crit = this.combatRng.chance(p.critChance);
        this.resolvePlayerHit(target, crit, { sweep: true, speedFactor });
      }
      return;
    }

    p.attackCooldown = p.attackCooldownMax;
    let target: EnemyState | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i] as EnemyState;
      if (e.hp <= 0) continue;
      const dx = e.x - p.x;
      const dz = e.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > PLAYER_BASE.attackRange + ANGLE_EPSILON) continue;
      if (d > 1e-6) {
        const dot = (dx * aimX + dz * aimZ) / d;
        if (dot + ANGLE_EPSILON < COS_ATTACK_HALF_ANGLE) continue;
      }
      if (d < bestDist) {
        bestDist = d;
        target = e;
      }
    }

    this.pushEvent({
      type: 'attack',
      x: p.x,
      z: p.z,
      yaw: p.yaw,
      aimedX: aimX,
      aimedZ: aimZ,
      targetId: target ? target.id : null,
    });
    if (target === null) return;

    const crit = this.combatRng.chance(p.critChance);
    this.resolvePlayerHit(target, crit);
  }

  /** 灰烬盾卫正面 ±60° 且未处于硬直时返回 true（正面减伤 / VR 弹刀 / 终结技破盾都以此为准）。 */
  private isWardenFrontal(target: EnemyState): boolean {
    if (target.kind !== 'warden') return false;
    if (target.staggerRemaining > 0 || target.state === 'stagger') return false;
    const p = this.state.player;
    const fx = Math.sin(target.yaw);
    const fz = Math.cos(target.yaw);
    const tx = p.x - target.x;
    const tz = p.z - target.z;
    const td = Math.hypot(tx, tz);
    if (td <= 1e-6) return false;
    return (fx * tx + fz * tz) / td + ANGLE_EPSILON >= COS_WARDEN_HALF_ANGLE;
  }

  /** 普通攻击命中后 +1 格终结充能；满槽发出 finisherReady 并保持就绪直到下一次出手。 */
  private addFinisherCharge(): void {
    const p = this.state.player;
    if (p.finisherReady) return;
    p.finisherCharge = Math.min(p.finisherMax, p.finisherCharge + 1);
    if (p.finisherCharge >= p.finisherMax) {
      p.finisherReady = true;
      this.pushEvent({ type: 'finisherReady', charge: p.finisherMax });
    }
  }

  /** 累积剑气能量（普通攻击命中 / 弹反成功）；从未满到满发出 swordQiReady 供 UI/音频提示。 */
  private addSwordQiEnergy(amount: number): void {
    const p = this.state.player;
    const wasFull = p.swordQiEnergy >= p.swordQiEnergyMax;
    p.swordQiEnergy = Math.min(p.swordQiEnergyMax, p.swordQiEnergy + amount);
    if (!wasFull && p.swordQiEnergy >= p.swordQiEnergyMax) {
      this.pushEvent({ type: 'swordQiReady', energy: p.swordQiEnergy });
    }
  }

  /**
   * 烈焰回旋斩：以玩家为圆心 FINISHER.radius 内全部敌人各受一次
   * 「玩家伤害 × 风舞倍率 × 2.5 × 暴击倍率」的伤害；盾卫无视正面减伤并被硬直，
   * 持有炽链时附带灼烧。不触发回响 / 碎冰 / 烙印，也不为终结槽充能。
   */
  private castFinisher(): void {
    const state = this.state;
    const p = state.player;
    const u = state.upgrades;
    if (state.phase !== 'combat') return;

    p.finisherCharge = 0;
    p.finisherReady = false;
    const radius = FINISHER.radius;
    const baseDamage = round2(
      p.damage *
        Math.pow(UPGRADE_VALUES.galeDance.damageMultiplierPerStack, u.gale_dance) *
        FINISHER.damageMultiplier,
    );
    const targets: EnemyState[] = [];
    for (let i = 0; i < state.enemies.length; i++) {
      const e = state.enemies[i] as EnemyState;
      if (e.hp <= 0) continue;
      if (Math.hypot(e.x - p.x, e.z - p.z) <= radius + e.radius + ANGLE_EPSILON) targets.push(e);
    }
    targets.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z) || a.id - b.id);

    this.pushEvent({ type: 'finisher', x: p.x, z: p.z, radius, damage: baseDamage, hits: targets.length });
    this.addEffect('finisher', p.x, p.z, 0.6, radius);

    for (let i = 0; i < targets.length; i++) {
      if (state.phase !== 'combat') break;
      const target = targets[i] as EnemyState;
      if (target.hp <= 0 || !state.enemies.includes(target)) continue;
      // 重击破盾：对盾卫先施加硬直并无视正面减伤，使其在回旋斩中后被全额命中。
      if (target.kind === 'warden') this.staggerEnemy(target, FINISHER.wardenStagger);
      const crit = this.combatRng.chance(p.critChance);
      const dmg = round2(baseDamage * (crit ? p.critMultiplier : 1));
      this.applyEnemyDamage(target, dmg, 'attack', crit, false);
      if (target.hp <= 0 || u.ember_edge <= 0) continue;
      if (target.burnRemaining <= 0) target.burnTickTimer = UPGRADE_VALUES.emberEdge.tickInterval;
      target.burnRemaining = FINISHER.burnDuration;
      target.burnStacks = u.ember_edge;
    }
  }

  /**
   * X 型双剑气：按扳机立即释放，生成一道沿视线前方推进的 90° 扇形波前，
   * 波前扫过的敌人各受一次固定 skill 伤害（不吃暴击 / 烙印 / 碎冰，击杀可触发余烬新星）。
   */
  private castSwordQi(): void {
    const state = this.state;
    const p = state.player;
    if (state.phase !== 'combat') return;

    p.swordQiEnergy = 0;
    const dirX = Math.sin(p.yaw);
    const dirZ = Math.cos(p.yaw);
    const wave: SwordQiWaveState = {
      id: this.nextSwordQiWaveId++,
      x: p.x,
      z: p.z,
      dirX,
      dirZ,
      halfAngleDeg: PLAYER_BASE.swordQiHalfAngleDeg,
      distance: PLAYER_BASE.swordQiDistance,
      traveled: 0,
      hitIds: [],
    };
    state.swordQiWaves.push(wave);

    this.pushEvent({
      type: 'swordQi',
      x: p.x,
      z: p.z,
      yaw: p.yaw,
      dirX,
      dirZ,
      distance: wave.distance,
      halfAngleDeg: wave.halfAngleDeg,
    });
    this.addEffect('swordQi', p.x, p.z, 0.28, 0.75);
  }

  /** 每帧推进 X 型双剑气波前，命中 90° 扇形内被波前扫过的敌人（每个敌人每波至多一次）。 */
  private updateSwordQiWaves(dt: number): void {
    const state = this.state;
    const waves = state.swordQiWaves;
    if (waves.length === 0) return;
    const step = PLAYER_BASE.swordQiTravelSpeed * dt;
    const tan = TAN_SWORD_QI_HALF_ANGLE;

    for (let w = waves.length - 1; w >= 0; w--) {
      const wave = waves[w] as SwordQiWaveState;
      wave.traveled = Math.min(wave.distance, wave.traveled + step);

      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i] as EnemyState;
        if (e.hp <= 0 || wave.hitIds.includes(e.id)) continue;
        const dx = e.x - wave.x;
        const dz = e.z - wave.z;
        const along = dx * wave.dirX + dz * wave.dirZ;
        const lateral = Math.abs(dx * wave.dirZ - dz * wave.dirX);
        const tol = e.radius + ANGLE_EPSILON;
        if (along < -tol || along > wave.traveled + tol) continue;
        // 90° 扇形：|横向偏移| <= 前向距离 × tan(45°)，敌人半径提供边界容差。
        if (lateral > Math.max(0, along) * tan + tol) continue;
        wave.hitIds.push(e.id);
        this.applyEnemyDamage(e, PLAYER_BASE.swordQiDamage, 'skill', false, false);
        if (state.phase !== 'combat') break;
      }

      if (wave.traveled >= wave.distance || state.phase !== 'combat') {
        waves.splice(w, 1);
        if (state.phase !== 'combat') return;
      }
    }
  }

  /** 一次普通攻击命中主目标的完整结算：伤害倍率 → 护盾 / 烙印 / 碎冰 → 命中附魔 → 回响。 */
  private resolvePlayerHit(target: EnemyState, crit: boolean, opts?: { sweep?: boolean; speedFactor?: number }): void {
    const state = this.state;
    const p = state.player;
    const u = state.upgrades;

    const speedFactor = opts?.speedFactor ?? 1;
    let dmg =
      p.damage *
      (crit ? p.critMultiplier : 1) *
      Math.pow(UPGRADE_VALUES.galeDance.damageMultiplierPerStack, u.gale_dance) *
      speedFactor;

    const brandStacks = u.ember_brand;
    if (brandStacks > 0 && target.burnRemaining > 0 && target.burnStacks > 0) {
      dmg *= 1 + UPGRADE_VALUES.emberBrand.damageBonusPerStack * brandStacks;
    }

    const burstStacks = u.frost_burst;
    const targetSlowed = target.slowRemaining > 0 && target.slowStacks > 0;
    const targetFrozen = target.frozenRemaining > 0;
    const targetStaggered = target.staggerRemaining > 0;
    if (burstStacks > 0 && (targetSlowed || targetFrozen || targetStaggered)) {
      dmg *= 1 + UPGRADE_VALUES.frostBurst.damageBonusPerStack * burstStacks;
    }

    // 灰烬盾卫：正面 ±60° 且未处于硬直时伤害 ×0.25；背面 / 侧面或硬直中全额。
    // VR 轨迹挥砍打在盾面上会被弹开（deflect）：不附加附魔、不回响、不充能。
    let deflected = false;
    if (this.isWardenFrontal(target)) {
      dmg *= WARDEN_FRONT_MULTIPLIER;
      if (opts?.sweep === true) deflected = true;
    }

    dmg = round2(dmg);
    this.applyEnemyDamage(target, dmg, 'attack', crit, false);
    if (deflected) {
      this.pushEvent({
        type: 'deflect',
        targetId: target.id,
        x: target.x,
        z: target.z,
        nx: Math.sin(target.yaw),
        nz: Math.cos(target.yaw),
        damage: dmg,
      });
      this.addEffect('deflect', target.x, target.z, 0.32, target.radius + 0.55);
      return;
    }
    // 普通攻击（含击杀一击）累积终结充能与剑气能量；被弹开的攻击不计。
    this.addFinisherCharge();
    this.addSwordQiEnergy(PLAYER_BASE.swordQiEnergyPerHit * (crit ? PLAYER_BASE.swordQiEnergyCritMultiplier : 1));

    // 命中附魔与回响只在目标存活时结算（击杀的一击不再附加）。
    if (target.hp <= 0) return;
    const edgeStacks = u.ember_edge;
    if (edgeStacks > 0) {
      if (target.burnRemaining <= 0) target.burnTickTimer = UPGRADE_VALUES.emberEdge.tickInterval;
      target.burnRemaining = UPGRADE_VALUES.emberEdge.burnDuration;
      target.burnStacks = edgeStacks;
    }
    const touchStacks = u.frost_touch;
    if (touchStacks > 0) {
      target.slowStacks = touchStacks;
      target.slowRemaining = UPGRADE_VALUES.frostTouch.duration;
    }
    const prisonStacks = u.frost_prison;
    if (prisonStacks > 0 && state.frostPrison.required > 0) {
      state.frostPrison.hits = Math.min(state.frostPrison.required, state.frostPrison.hits + 1);
      if (state.frostPrison.hits >= state.frostPrison.required) {
        const freezeDuration =
          target.kind === 'boss' ? UPGRADE_VALUES.frostPrison.bossFreezeDuration : UPGRADE_VALUES.frostPrison.freezeDuration;
        this.freezeEnemy(target, freezeDuration);
        state.frostPrison.hits = 0;
      }
    }
    const echoStacks = u.gale_echo;
    if (echoStacks > 0 && this.combatRng.chance(UPGRADE_VALUES.galeEcho.chancePerStack * echoStacks)) {
      // 回响：主伤害结算值 × 0.6；不暴击、不再过任何增伤 / 护盾、不触发命中附魔、不再触发回响。
      this.applyEnemyDamage(target, round2(dmg * UPGRADE_VALUES.galeEcho.damageRatio), 'echo', false, true);
    }
  }

  /** 对玩家造成一次伤害尝试；返回处理结果（供弹丸循环决定是否移除弹丸）。 */
  private damagePlayer(
    amount: number,
    source: PlayerDamageSource,
    sourceId: number,
    fromProjectile: boolean,
  ): PlayerDamageOutcome {
    const state = this.state;
    const p = state.player;
    if (state.phase !== 'combat' || !p.alive) return 'ignored';
    if (p.invulnerableRemaining > 0) return 'dodged';

    // 弹反：格挡中 + 弹反窗口内 + 不在弹反锁定中。
    if (p.blocking && p.parryWindowRemaining > 0 && p.parryCooldownRemaining <= 0) {
      p.parryWindowRemaining = 0;
      p.parryCooldownRemaining = PLAYER_BASE.parryCooldown;
      let attacker: EnemyState | null = null;
      for (let i = 0; i < state.enemies.length; i++) {
        const e = state.enemies[i] as EnemyState;
        if (e.id === sourceId) {
          attacker = e;
          break;
        }
      }
      if (attacker !== null) {
        const staggerDuration = attacker.kind === 'boss' ? BOSS_DEF.staggerDuration : PLAYER_BASE.parryStagger;
        this.staggerEnemy(attacker, staggerDuration);
      }
      this.addEffect('parry', p.x, p.z, 0.35, 1.2);
      this.addSwordQiEnergy(PLAYER_BASE.swordQiEnergyParry);
      this.pushEvent({
        type: 'parry',
        x: p.x,
        z: p.z,
        sourceId,
        enemyKind: attacker ? attacker.kind : null,
        projectile: fromProjectile,
      });
      return 'parried';
    }

    if (this.debugInvincible) return 'dodged';

    let finalDamage = amount;
    let blocked = false;
    if (p.blocking) {
      blocked = true;
      finalDamage = round2(amount * (1 - p.blockReduction));
    }
    finalDamage = Math.max(0, finalDamage);
    const negated = round2(amount - finalDamage);
    p.hp = round2(Math.max(0, p.hp - finalDamage));

    if (blocked) {
      this.addEffect('block', p.x, p.z, 0.25, 0.8);
      this.pushEvent({
        type: 'block',
        damage: finalDamage,
        negated,
        hpAfter: p.hp,
        source,
        sourceId,
        x: p.x,
        z: p.z,
      });
    } else {
      this.addEffect('playerHurt', p.x, p.z, 0.3, 0.8);
    }
    this.pushEvent({
      type: 'playerHit',
      damage: finalDamage,
      negated,
      blocked,
      hpAfter: p.hp,
      source,
      sourceId,
      x: p.x,
      z: p.z,
    });

    const outcome: PlayerDamageOutcome = blocked ? 'blocked' : 'hit';
    if (p.hp <= 0) {
      p.hp = 0;
      this.triggerDefeat();
    }
    return outcome;
  }

  private triggerDefeat(): void {
    const state = this.state;
    const p = state.player;
    p.alive = false;
    p.blocking = false;
    p.parryWindowRemaining = 0;
    state.projectiles = [];
    if (state.phase === 'defeat') return;
    state.phase = 'defeat';
    this.pushEvent({
      type: 'defeat',
      seed: state.seed,
      roomIndex: state.roomIndex,
      elapsed: state.stats.elapsed,
      embers: state.stats.embers,
      kills: state.stats.kills,
    });
  }

  /* ================================================================ */
  /* 敌人伤害、死亡、控制                                                  */
  /* ================================================================ */

  private applyEnemyDamage(e: EnemyState, rawDamage: number, source: HitSource, crit: boolean, echo: boolean): void {
    const state = this.state;
    if (e.hp <= 0) return;
    if (!Number.isFinite(rawDamage) || rawDamage <= 0) return;
    if (!state.enemies.includes(e)) return;

    const dmg = round2(rawDamage);
    e.hp = round2(Math.max(0, e.hp - dmg));
    state.stats.damageDealt = round2(state.stats.damageDealt + dmg);
    const killed = e.hp <= 0;

    if (source === 'attack' || source === 'echo' || source === 'skill') {
      if (crit) this.addEffect('crit', e.x, e.z, 0.28, 0.6, String(dmg));
      else this.addEffect('hit', e.x, e.z, 0.18, 0.35, String(dmg));
    } else if (source === 'burn') {
      this.addEffect('burn', e.x, e.z, 0.2, 0.4, String(dmg));
    }

    this.pushEvent({
      type: 'hit',
      targetId: e.id,
      enemyKind: e.kind,
      x: e.x,
      z: e.z,
      damage: dmg,
      crit,
      echo,
      source,
      killed,
    });
    if (crit) {
      this.pushEvent({ type: 'crit', targetId: e.id, x: e.x, z: e.z, damage: dmg });
    }

    // Boss 阶段切换：HP > 0 且首次降到 50% 以下（含 50%）。
    if (e.kind === 'boss' && e.phase === 1 && e.hp > 0 && e.hp <= e.maxHp * BOSS_DEF.phase2Threshold + ANGLE_EPSILON) {
      e.phase = 2;
      e.enraged = true;
      e.patternIndex = 0;
      this.addEffect('phase', e.x, e.z, 0.7, e.radius * 3.2);
      this.pushEvent({ type: 'bossPhase', phase: 2, x: e.x, z: e.z });
    }

    if (killed) this.killEnemy(e, source);
  }

  private killEnemy(e: EnemyState, source: HitSource): void {
    const state = this.state;
    const index = state.enemies.indexOf(e);
    if (index >= 0) state.enemies.splice(index, 1);
    e.hp = 0;
    e.state = 'recover';
    e.pendingAttack = null;
    e.windupRemaining = 0;

    const kind = e.kind;
    const isBoss = kind === 'boss';
    const embers = isBoss ? BOSS_DEF.embers : ENEMY_DEFS[kind].embers;
    state.stats.kills += 1;
    state.stats.embers += embers;
    this.addEffect('death', e.x, e.z, 0.45, e.radius * 2.2);
    this.pushEvent({
      type: 'enemyDeath',
      targetId: e.id,
      enemyKind: e.kind,
      x: e.x,
      z: e.z,
      embers,
      source,
    });

    if (isBoss) {
      this.triggerVictory();
      return;
    }

    // 余烬新星：仅由玩家击杀触发（所有玩家来源均算），爆炸伤害不再连锁触发新的爆炸。
    const novaStacks = state.upgrades.ember_nova;
    if (source !== 'nova' && novaStacks > 0) {
      const radius = UPGRADE_VALUES.emberNova.radius;
      const damage = UPGRADE_VALUES.emberNova.damagePerStack * novaStacks;
      const victims: EnemyState[] = [];
      for (let i = 0; i < state.enemies.length; i++) {
        const other = state.enemies[i] as EnemyState;
        if (other.hp <= 0) continue;
        if (Math.hypot(other.x - e.x, other.z - e.z) <= radius + ANGLE_EPSILON) victims.push(other);
      }
      this.addEffect('explosion', e.x, e.z, 0.45, radius);
      this.pushEvent({ type: 'nova', x: e.x, z: e.z, radius, damage, sourceId: e.id, hits: victims.length });
      for (let i = 0; i < victims.length; i++) {
        if (state.phase !== 'combat') break;
        const victim = victims[i] as EnemyState;
        if (victim.hp <= 0) continue;
        if (!state.enemies.includes(victim)) continue;
        this.applyEnemyDamage(victim, damage, 'nova', false, false);
      }
    }
  }

  private interruptEnemy(e: EnemyState): void {
    e.pendingAttack = null;
    e.windupRemaining = 0;
    e.recoverRemaining = 0;
  }

  private staggerEnemy(e: EnemyState, duration: number): void {
    this.interruptEnemy(e);
    e.staggerRemaining = Math.max(e.staggerRemaining, duration);
    e.state = e.frozenRemaining > 0 ? 'frozen' : 'stagger';
  }

  private freezeEnemy(e: EnemyState, duration: number): void {
    this.interruptEnemy(e);
    e.frozenRemaining = Math.max(e.frozenRemaining, duration);
    e.state = 'frozen';
    this.addEffect('freeze', e.x, e.z, 0.3, e.radius * 1.8);
    this.pushEvent({
      type: 'freeze',
      targetId: e.id,
      enemyKind: e.kind,
      x: e.x,
      z: e.z,
      duration,
    });
  }

  /* ================================================================ */
  /* 敌人计时、AI、分离                                                    */
  /* ================================================================ */

  /** 减速与灼烧跳伤。灼烧每 1.0s 跳一次，每次 3 × burnStacks × (1 + 0.25 × ember_heart)。 */
  private updateEnemyStatuses(dt: number): void {
    const state = this.state;
    const ids: number[] = [];
    for (let i = 0; i < state.enemies.length; i++) ids.push((state.enemies[i] as EnemyState).id);
    const heartStacks = state.upgrades.ember_heart;
    const tickInterval = UPGRADE_VALUES.emberEdge.tickInterval;

    for (let k = 0; k < ids.length; k++) {
      if (state.phase !== 'combat') break;
      const id = ids[k] as number;
      let e: EnemyState | undefined;
      for (let i = 0; i < state.enemies.length; i++) {
        const candidate = state.enemies[i] as EnemyState;
        if (candidate.id === id) {
          e = candidate;
          break;
        }
      }
      if (e === undefined || e.hp <= 0) continue;

      if (e.slowRemaining > 0) {
        e.slowRemaining = Math.max(0, e.slowRemaining - dt);
        if (e.slowRemaining === 0) e.slowStacks = 0;
      }

      if (e.burnRemaining > 0) {
        e.burnRemaining = Math.max(0, e.burnRemaining - dt);
        e.burnTickTimer -= dt;
        if (e.burnTickTimer <= 1e-9) {
          e.burnTickTimer += tickInterval;
          if (e.burnStacks > 0) {
            const tickDamage = round2(
              UPGRADE_VALUES.emberEdge.burnDpsPerStack *
                e.burnStacks *
                (1 + UPGRADE_VALUES.emberHeart.burnBonusPerStack * heartStacks),
            );
            this.applyEnemyDamage(e, tickDamage, 'burn', false, false);
          }
        }
        if (e.burnRemaining <= 0) {
          e.burnRemaining = 0;
          e.burnStacks = 0;
          e.burnTickTimer = 0;
        }
      }
    }
  }

  private updateEnemyAI(dt: number): void {
    const state = this.state;
    const list = state.enemies.slice();
    for (let i = 0; i < list.length; i++) {
      if (state.phase !== 'combat') break;
      const e = list[i] as EnemyState;
      if (e.hp <= 0) continue;

      if (e.attackCooldownRemaining > 0) e.attackCooldownRemaining = Math.max(0, e.attackCooldownRemaining - dt);
      if (e.staggerRemaining > 0) e.staggerRemaining = Math.max(0, e.staggerRemaining - dt);
      if (e.frozenRemaining > 0) e.frozenRemaining = Math.max(0, e.frozenRemaining - dt);

      if (e.frozenRemaining > 0) {
        e.state = 'frozen';
        continue;
      }
      if (e.staggerRemaining > 0) {
        e.state = 'stagger';
        continue;
      }
      if (e.state === 'frozen' || e.state === 'stagger') {
        // 控制结束：回到追击；被打断的预警不会恢复。
        e.state = 'chase';
        e.recoverRemaining = 0;
      }

      if (e.state === 'windup') {
        this.updateEnemyWindup(e, dt);
        continue;
      }
      if (e.state === 'recover') {
        e.recoverRemaining = Math.max(0, e.recoverRemaining - dt);
        if (e.recoverRemaining <= 0) {
          e.recoverRemaining = 0;
          e.state = 'chase';
        }
        continue;
      }
      e.state = 'chase';
      this.updateEnemyChase(e, dt);
      if (state.phase !== 'combat') break;
    }
  }

  private updateEnemyChase(e: EnemyState, dt: number): void {
    const state = this.state;
    const p = state.player;
    const dx = p.x - e.x;
    const dz = p.z - e.z;
    const dist = Math.hypot(dx, dz);
    const nx = dist > 1e-6 ? dx / dist : 0;
    const nz = dist > 1e-6 ? dz / dist : 1;
    const slowMul = 1 - UPGRADE_VALUES.frostTouch.slowPerStack * (e.slowRemaining > 0 ? e.slowStacks : 0);
    const kind = e.kind;

    if (kind === 'boss') {
      this.updateBossChase(e, dt, nx, nz, dist, slowMul);
      return;
    }
    if (kind === 'cinder') {
      this.updateCinderChase(e, dt, nx, nz, dist, slowMul);
      return;
    }

    const def = ENEMY_DEFS[kind];
    this.turnTowardDirection(e, nx, nz, dt, kind === 'stalker' ? 8.0 : 3.0);
    if (e.attackCooldownRemaining <= 0 && dist <= def.attackRange + ANGLE_EPSILON) {
      this.startEnemyWindup(e, 'melee', def.windup);
      return;
    }
    if (dist > def.stopDistance) {
      const speed = def.speed * slowMul;
      this.enemyMove(e, nx, nz, speed * dt);
    }
  }

  private updateCinderChase(e: EnemyState, dt: number, nx: number, nz: number, dist: number, slowMul: number): void {
    const def = ENEMY_DEFS.cinder;
    this.turnTowardDirection(e, nx, nz, dt, 6.0);
    if (e.attackCooldownRemaining <= 0 && dist <= def.attackRange + ANGLE_EPSILON) {
      this.startEnemyWindup(e, 'shot', def.windup);
      return;
    }
    const preferredMin = def.preferredMin ?? 6.0;
    const preferredMax = def.preferredMax ?? 9.0;
    let mx = 0;
    let mz = 0;
    if (dist < preferredMin) {
      // 被近身（或距离不足 6m）：直线后退。
      mx = -nx;
      mz = -nz;
    } else if (dist > preferredMax) {
      mx = nx;
      mz = nz;
    } else {
      // 保持 6–9m：绕玩家切向横移。
      mx = nz * e.strafeSign;
      mz = -nx * e.strafeSign;
    }
    const speed = def.speed * slowMul;
    const moved = this.enemyMove(e, mx, mz, speed * dt);
    if (!moved) e.strafeSign = e.strafeSign === 1 ? -1 : 1;
  }

  private updateBossChase(e: EnemyState, dt: number, nx: number, nz: number, dist: number, slowMul: number): void {
    const def = BOSS_DEF;
    const enraged = e.phase === 2;
    this.turnTowardDirection(e, nx, nz, dt, 3.0);
    if (e.attackCooldownRemaining <= 0) {
      // 阶段 1 循环：slam → fan；阶段 2 循环：slam → fan(7 发) → slam → ring(12 发)。
      const cycleLength = enraged ? 4 : 2;
      const index = e.patternIndex % cycleLength;
      let next: EnemyAttackKind;
      if (!enraged) next = index === 0 ? 'slam' : 'fan';
      else next = index === 0 || index === 2 ? 'slam' : index === 1 ? 'fan' : 'ring';

      if (next === 'slam') {
        if (dist <= BOSS_SLAM_TRIGGER_DISTANCE + ANGLE_EPSILON) {
          e.patternIndex = (index + 1) % cycleLength;
          this.startEnemyWindup(e, 'slam', def.slam.windup);
          return;
        }
      } else if (next === 'fan') {
        e.patternIndex = (index + 1) % cycleLength;
        this.startEnemyWindup(e, 'fan', def.fan.windup);
        return;
      } else {
        e.patternIndex = (index + 1) % cycleLength;
        this.startEnemyWindup(e, 'ring', def.ring.windup);
        return;
      }
    }
    if (dist > def.stopDistance) {
      const speed = def.speed * (enraged ? def.enragedSpeedMultiplier : 1) * slowMul;
      this.enemyMove(e, nx, nz, speed * dt);
    }
  }

  private startEnemyWindup(e: EnemyState, attack: EnemyAttackKind, duration: number): void {
    e.state = 'windup';
    e.pendingAttack = attack;
    e.windupRemaining = duration;
    e.windupDuration = duration;
    this.pushEvent({
      type: 'enemyWindup',
      enemyId: e.id,
      enemyKind: e.kind,
      attack,
      x: e.x,
      z: e.z,
      duration,
    });
  }

  private updateEnemyWindup(e: EnemyState, dt: number): void {
    const p = this.state.player;
    const dx = p.x - e.x;
    const dz = p.z - e.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 1e-6) {
      const attack = e.pendingAttack;
      let rate = 2.0;
      if (e.kind === 'boss') rate = attack === 'slam' ? 1.2 : 3.0;
      else if (e.kind === 'cinder') rate = 4.0;
      else if (e.kind === 'warden') rate = 1.2;
      this.turnTowardDirection(e, dx / dist, dz / dist, dt, rate);
    }
    e.windupRemaining -= dt;
    if (e.windupRemaining <= 1e-9) this.resolveEnemyAttack(e, dist, dx, dz);
  }

  private finishEnemyAttack(e: EnemyState, recover: number, cooldown: number): void {
    // 若结算瞬间被弹反而进入硬直 / 冻结，则保留控制状态，只设置冷却。
    if (e.state === 'stagger' || e.state === 'frozen' || e.staggerRemaining > 0 || e.frozenRemaining > 0) {
      e.attackCooldownRemaining = Math.max(e.attackCooldownRemaining, cooldown);
      return;
    }
    e.state = 'recover';
    e.recoverRemaining = recover;
    e.attackCooldownRemaining = Math.max(e.attackCooldownRemaining, cooldown);
  }

  private resolveEnemyAttack(e: EnemyState, dist: number, dx: number, dz: number): void {
    const attack = e.pendingAttack;
    e.pendingAttack = null;
    e.windupRemaining = 0;
    if (attack === null) {
      e.state = 'chase';
      return;
    }
    const kind = e.kind;

    if (kind === 'boss') {
      const aimYaw = dist > 1e-6 ? Math.atan2(dx, dz) : e.yaw;
      const cd = BOSS_DEF.attackCooldown * (e.phase === 2 ? BOSS_DEF.enragedCooldownMultiplier : 1);
      if (attack === 'slam') {
        this.addEffect('slam', e.x, e.z, 0.35, BOSS_DEF.slam.radius);
        if (dist <= BOSS_DEF.slam.radius + ANGLE_EPSILON) {
          this.damagePlayer(BOSS_DEF.slam.damage, 'slam', e.id, false);
        }
      } else if (attack === 'fan') {
        const fan = BOSS_DEF.fan;
        const count = e.phase === 2 ? fan.countPhase2 : fan.countPhase1;
        const half = fan.halfSpreadDeg * DEG2RAD;
        let spawned = 0;
        for (let i = 0; i < count; i++) {
          const offset = count > 1 ? -half + (2 * half * i) / (count - 1) : 0;
          if (this.spawnProjectile(e, 'fan', aimYaw + offset, fan.damage, fan.projectileSpeed, fan.projectileRadius, fan.projectileLifetime)) {
            spawned++;
          }
        }
        if (spawned > 0) {
          this.pushEvent({
            type: 'enemyShoot',
            enemyId: e.id,
            enemyKind: 'boss',
            x: e.x,
            z: e.z,
            yaw: aimYaw,
            count: spawned,
            attack: 'fan',
          });
        }
      } else if (attack === 'ring') {
        const ring = BOSS_DEF.ring;
        let spawned = 0;
        for (let i = 0; i < ring.count; i++) {
          const yaw = aimYaw + (i * TAU) / ring.count;
          if (this.spawnProjectile(e, 'ring', yaw, ring.damage, ring.projectileSpeed, ring.projectileRadius, ring.projectileLifetime)) {
            spawned++;
          }
        }
        if (spawned > 0) {
          this.pushEvent({
            type: 'enemyShoot',
            enemyId: e.id,
            enemyKind: 'boss',
            x: e.x,
            z: e.z,
            yaw: aimYaw,
            count: spawned,
            attack: 'ring',
          });
        }
      }
      this.finishEnemyAttack(e, BOSS_DEF.recover, cd);
      return;
    }

    if (kind === 'cinder') {
      const def = ENEMY_DEFS.cinder;
      const aimYaw = dist > 1e-6 ? Math.atan2(dx, dz) : e.yaw;
      const spawned = this.spawnProjectile(
        e,
        'cinder',
        aimYaw,
        def.damage,
        def.projectileSpeed ?? 5.5,
        def.projectileRadius ?? 0.24,
        def.projectileLifetime ?? 3.0,
      );
      if (spawned) {
        this.pushEvent({
          type: 'enemyShoot',
          enemyId: e.id,
          enemyKind: 'cinder',
          x: e.x,
          z: e.z,
          yaw: aimYaw,
          count: 1,
          attack: 'cinder',
        });
      }
      this.finishEnemyAttack(e, def.recover, def.attackCooldown);
      return;
    }

    const def = ENEMY_DEFS[kind];
    if (dist <= def.attackRange + MELEE_HIT_GRACE + ANGLE_EPSILON) {
      this.damagePlayer(def.damage, 'melee', e.id, false);
    }
    this.finishEnemyAttack(e, def.recover, def.attackCooldown);
  }

  private spawnProjectile(
    e: EnemyState,
    attack: ProjectileAttack,
    yaw: number,
    damage: number,
    speed: number,
    radius: number,
    lifetime: number,
  ): boolean {
    const state = this.state;
    if (state.projectiles.length >= MAX_PROJECTILES) return false;
    const ux = Math.sin(yaw);
    const uz = Math.cos(yaw);
    const offset = e.radius + radius + 0.05;
    const sx = e.x + ux * offset;
    const sz = e.z + uz * offset;
    if (!isWalkableInArena(sx, sz, radius, state.room.obstacles, ARENA.halfSize)) return false;
    const projectile: ProjectileState = {
      id: this.nextProjectileId++,
      ownerId: e.id,
      ownerKind: e.kind,
      attack,
      x: sx,
      z: sz,
      vx: ux * speed,
      vz: uz * speed,
      speed,
      damage,
      radius,
      remainingLife: lifetime,
      maxLife: lifetime,
    };
    state.projectiles.push(projectile);
    return true;
  }

  private turnTowardDirection(e: EnemyState, nx: number, nz: number, dt: number, rate: number): void {
    if (nx === 0 && nz === 0) return;
    const want = Math.atan2(nx, nz);
    let diff = normalizeAngle(want - e.yaw);
    const maxStep = rate * dt;
    if (diff > maxStep) diff = maxStep;
    else if (diff < -maxStep) diff = -maxStep;
    e.yaw = normalizeAngle(e.yaw + diff);
  }

  /** 带绕障的敌人移动：直线受阻时依次尝试 ±70° / ±110° 的绕行方向；返回是否有效位移。 */
  private enemyMove(e: EnemyState, dirX: number, dirZ: number, distance: number): boolean {
    if (!(distance > 0)) return false;
    const len = Math.hypot(dirX, dirZ);
    if (len < 1e-9) return false;
    const ux = dirX / len;
    const uz = dirZ / len;
    const state = this.state;
    const obstacles = state.room.obstacles;
    const half = ARENA.halfSize;
    const sx = e.x;
    const sz = e.z;
    const direct = resolveCirclePosition(sx + ux * distance, sz + uz * distance, e.radius, obstacles, half);
    let chosenX = direct.x;
    let chosenZ = direct.z;
    let chosenMove = Math.hypot(chosenX - sx, chosenZ - sz);

    if (chosenMove < distance * 0.4) {
      const sign = e.id % 2 === 0 ? 1 : -1;
      const angles = [70, -70, 110, -110];
      for (let i = 0; i < angles.length; i++) {
        const a = sign * (angles[i] as number) * DEG2RAD;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const rx = ux * c + uz * s;
        const rz = -ux * s + uz * c;
        const cand = resolveCirclePosition(sx + rx * distance, sz + rz * distance, e.radius, obstacles, half);
        const md = Math.hypot(cand.x - sx, cand.z - sz);
        if (md > chosenMove) {
          chosenX = cand.x;
          chosenZ = cand.z;
          chosenMove = md;
        }
        if (md >= distance * 0.6) break;
      }
    }
    e.x = chosenX;
    e.z = chosenZ;
    return chosenMove > distance * 0.15;
  }

  /** 敌人两两分离 + 敌人与玩家分离（迭代 2 次，每次推出后修正到合法地形位置）。 */
  private separateEnemies(): void {
    const state = this.state;
    const enemies = state.enemies;
    const obstacles = state.room.obstacles;
    const half = ARENA.halfSize;
    const player = state.player;

    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < enemies.length; i++) {
        const a = enemies[i] as EnemyState;
        for (let j = i + 1; j < enemies.length; j++) {
          const b = enemies[j] as EnemyState;
          let dx = b.x - a.x;
          let dz = b.z - a.z;
          let d = Math.hypot(dx, dz);
          const min = a.radius + b.radius + ENEMY_SEPARATION_GAP;
          if (d >= min) continue;
          const overlap = min - d;
          if (d < 1e-6) {
            dx = 1;
            dz = 0;
            d = 1;
          }
          const nx = dx / d;
          const nz = dz / d;
          const total = a.radius + b.radius;
          const pushA = overlap * (b.radius / total);
          const pushB = overlap * (a.radius / total);
          a.x -= nx * pushA;
          a.z -= nz * pushA;
          b.x += nx * pushB;
          b.z += nz * pushB;
          const ra = resolveCirclePosition(a.x, a.z, a.radius, obstacles, half);
          a.x = ra.x;
          a.z = ra.z;
          const rb = resolveCirclePosition(b.x, b.z, b.radius, obstacles, half);
          b.x = rb.x;
          b.z = rb.z;
        }
      }
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i] as EnemyState;
        let dx = e.x - player.x;
        let dz = e.z - player.z;
        const d = Math.hypot(dx, dz);
        const min = e.radius + player.radius;
        if (d >= min) continue;
        if (d < 1e-6) {
          dx = 1;
          dz = 0;
        } else {
          dx /= d;
          dz /= d;
        }
        e.x += dx * (min - d);
        e.z += dz * (min - d);
        const r = resolveCirclePosition(e.x, e.z, e.radius, obstacles, half);
        e.x = r.x;
        e.z = r.z;
      }
    }
  }

  /* ================================================================ */
  /* 弹丸                                                              */
  /* ================================================================ */

  private updateProjectiles(dt: number): void {
    const state = this.state;
    const list = state.projectiles;
    const p = state.player;
    const obstacles = state.room.obstacles;
    let write = 0;
    for (let i = 0; i < list.length; i++) {
      const pr = list[i] as ProjectileState;
      if (state.phase !== 'combat') {
        write = 0;
        break;
      }
      pr.x += pr.vx * dt;
      pr.z += pr.vz * dt;
      pr.remainingLife -= dt;
      if (pr.remainingLife <= 0) continue;
      if (!isWalkableInArena(pr.x, pr.z, pr.radius, obstacles, ARENA.halfSize)) continue;

      const dx = pr.x - p.x;
      const dz = pr.z - p.z;
      const hitRadius = pr.radius + p.radius;
      if (dx * dx + dz * dz <= hitRadius * hitRadius) {
        // 抵达玩家：无论命中 / 格挡 / 弹反 / 无敌帧闪避，该弹丸都会被移除。
        this.damagePlayer(pr.damage, 'projectile', pr.ownerId, true);
        continue;
      }
      list[write] = pr;
      write++;
    }
    if (state.phase !== 'combat') {
      list.length = 0;
      return;
    }
    list.length = write;
  }

  /* ================================================================ */
  /* 房间流转                                                          */
  /* ================================================================ */

  private enterRoom(index: number, initial: boolean): void {
    const state = this.state;
    const plan = generateRoomPlan(state.seed, index);
    state.roomIndex = index;
    state.room = {
      index,
      name: plan.name,
      isBoss: plan.isBoss,
      cleared: false,
      obstacles: plan.obstacles,
    };
    state.phase = 'combat';
    state.enemies = [];
    state.projectiles = [];
    state.effects = [];
    state.swordQiWaves = [];
    state.rewardOptions = [];

    const p = state.player;
    p.x = PLAYER_SPAWN.x;
    p.z = PLAYER_SPAWN.z;
    p.yaw = PLAYER_SPAWN.yaw;
    p.blocking = false;
    p.parryWindowRemaining = 0;
    p.parryCooldownRemaining = 0;
    p.invulnerableRemaining = 0;
    p.attackCooldown = 0;
    p.skillCooldown = 0;
    // 剑气能量跨房间保留（释放后清零，新开一局由初始状态清零）。

    // 换房后的第一次 update 中，已按住的 block / skill 不算作新的按下（必须松开再按）；
    // 初始建房（含 debugSkipToRoom）则允许第一次 update 直接按下。
    this.prevBlockHeld = !initial;
    this.prevSkillHeld = !initial;

    for (let i = 0; i < plan.spawns.length; i++) {
      const spawn = plan.spawns[i] as EnemySpawn;
      state.enemies.push(createEnemyState(this.nextEnemyId++, spawn, i));
    }
  }

  private checkRoomCleared(): void {
    const state = this.state;
    if (state.phase !== 'combat') return;
    if (state.enemies.length > 0) return;
    if (state.room.isBoss) {
      // 理论上 Boss 在 killEnemy 中已直接触发 victory；此处为兜底。
      this.triggerVictory();
      return;
    }
    this.clearRoom();
  }

  private clearRoom(): void {
    const state = this.state;
    const p = state.player;
    state.phase = 'reward';
    state.room.cleared = true;
    state.stats.roomsCleared = state.roomIndex + 1;
    p.blocking = false;
    p.parryWindowRemaining = 0;
    state.projectiles = [];
    state.rewardOptions = drawRewardOptions(state.seed, state.roomIndex, state.upgrades);
    this.pushEvent({ type: 'roomClear', roomIndex: state.roomIndex, roomName: state.room.name });
  }

  private triggerVictory(): void {
    const state = this.state;
    const p = state.player;
    state.phase = 'victory';
    state.room.cleared = true;
    state.stats.roomsCleared = TOTAL_ROOMS;
    state.projectiles = [];
    p.blocking = false;
    p.parryWindowRemaining = 0;
    p.parryCooldownRemaining = 0;
    p.invulnerableRemaining = 0;
    this.pushEvent({
      type: 'victory',
      seed: state.seed,
      elapsed: state.stats.elapsed,
      embers: state.stats.embers,
      kills: state.stats.kills,
      hp: p.hp,
    });
  }

  /* ================================================================ */
  /* 特效与事件                                                         */
  /* ================================================================ */

  private pushEvent(event: GameEvent): void {
    const events = this.state.events;
    if (events.length >= MAX_EVENTS) return;
    events.push(event);
  }

  private addEffect(kind: EffectKind, x: number, z: number, duration: number, radius: number, text?: string): void {
    const effects = this.state.effects;
    if (effects.length >= MAX_EFFECTS) effects.shift();
    const fx: EffectState = {
      id: this.nextEffectId++,
      kind,
      x,
      z,
      ttl: duration,
      maxTtl: duration,
      radius,
    };
    if (text !== undefined) fx.text = text;
    effects.push(fx);
  }

  private tickEffects(dt: number): void {
    const effects = this.state.effects;
    let write = 0;
    for (let i = 0; i < effects.length; i++) {
      const fx = effects[i] as EffectState;
      fx.ttl -= dt;
      if (fx.ttl > 0) {
        effects[write] = fx;
        write++;
      }
    }
    effects.length = write;
  }
}
