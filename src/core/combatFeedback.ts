/**
 * 战斗节奏与反馈的纯逻辑：连击、多杀播报、命中顿帧与受击方位。
 * 仅依赖单调秒数时钟，不触碰 DOM / WebAudio / Babylon，便于单测与桌面、VR 共用。
 */

/** 两次命中之间允许的最大间隔（秒），超时连击中断。 */
export const COMBO_WINDOW = 3.2;
/** 短时间内连续击杀合并为一次多杀播报的窗口（秒）。 */
export const MULTIKILL_WINDOW = 1.2;
/** 单次顿帧上限（毫秒），避免连续击杀导致长时间停滞。 */
export const HITSTOP_CAP_MS = 90;
/** 顿帧期间核心逻辑的时间倍率（视觉动画仍按真实时间推进）。 */
export const HITSTOP_SCALE = 0.15;

const TIERS: ReadonlyArray<{ at: number; label: string }> = [
  { at: 3, label: '连击' },
  { at: 5, label: '炽烈' },
  { at: 8, label: '熔锋' },
  { at: 12, label: '无双' },
];

const MULTI_KILL_LABELS: ReadonlyArray<string> = ['', '', '双杀', '三杀', '四杀', '席卷'];

export interface ComboSnapshot {
  /** 当前连击命中数。 */
  count: number;
  /** 连击档位（0 未成势，1..4 逐级升温）。 */
  tier: number;
  /** 档位文案，空串表示未成势。 */
  label: string;
  /** 连击剩余时间比例（0..1），供 HUD 连击条使用。 */
  remaining: number;
  /** 本局最高连击。 */
  maxCombo: number;
}

export interface HitFeedback {
  count: number;
  tier: number;
  label: string;
  /** 本次命中使连击升档时为 true。 */
  tierUp: boolean;
}

/** 按连击数返回档位与文案。 */
export function comboTier(count: number): { tier: number; label: string } {
  let tier = 0;
  let label = '';
  for (let i = 0; i < TIERS.length; i++) {
    if (count >= TIERS[i].at) {
      tier = i + 1;
      label = TIERS[i].label;
    }
  }
  return { tier, label };
}

/** 根据窗口内击杀数返回多杀文案；不足 2 个返回空串。 */
export function multiKillLabel(kills: number): string {
  if (!Number.isFinite(kills) || kills < 2) return '';
  return MULTI_KILL_LABELS[Math.min(Math.floor(kills), MULTI_KILL_LABELS.length - 1)];
}

/**
 * 受击来源相对玩家朝向的水平夹角（弧度）。
 * 0 = 正前，+π/2 = 右侧，-π/2 = 左侧，±π = 背后；无法判定时返回 null。
 * 与核心一致：yaw=0 朝 +Z，前向为 (sin(yaw), cos(yaw))。
 */
export function damageDirectionAngle(
  px: number,
  pz: number,
  yaw: number,
  sx: number,
  sz: number,
): number | null {
  if (![px, pz, yaw, sx, sz].every(Number.isFinite)) return null;
  const dx = sx - px;
  const dz = sz - pz;
  if (dx * dx + dz * dz < 1e-6) return null;
  let rel = Math.atan2(dx, dz) - yaw;
  while (rel > Math.PI) rel -= Math.PI * 2;
  while (rel < -Math.PI) rel += Math.PI * 2;
  return rel;
}

export class CombatFeedbackTracker {
  private count = 0;
  private maxCount = 0;
  private lastHitAt = -Infinity;
  private killTimes: number[] = [];
  private hitstopMs = 0;

  /** 记录一次有效命中，返回当前连击状态与是否升档。 */
  onHit(now: number): HitFeedback {
    if (!Number.isFinite(now)) now = 0;
    if (now - this.lastHitAt > COMBO_WINDOW) this.count = 0;
    const before = this.count;
    this.count += 1;
    this.lastHitAt = now;
    if (this.count > this.maxCount) this.maxCount = this.count;
    const { tier, label } = comboTier(this.count);
    const upBefore = comboTier(before).tier;
    return { count: this.count, tier, label, tierUp: tier > upBefore };
  }

  /** 玩家受击时连击中断。 */
  onPlayerHurt(): void {
    this.count = 0;
    this.lastHitAt = -Infinity;
  }

  /** 记录一次击杀，返回窗口内的多杀文案（含本次）。 */
  onKill(now: number): string {
    if (!Number.isFinite(now)) now = 0;
    this.killTimes = this.killTimes.filter((t) => now - t <= MULTIKILL_WINDOW);
    this.killTimes.push(now);
    return multiKillLabel(this.killTimes.length);
  }

  /** 请求一段顿帧（毫秒），自动封顶。 */
  triggerHitstop(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.hitstopMs = Math.min(HITSTOP_CAP_MS, this.hitstopMs + ms);
  }

  /** 按真实 dt 推进计时器（连击过期、多杀窗口、顿帧剩余）。 */
  tick(now: number, dt: number): void {
    if (!Number.isFinite(now) || !Number.isFinite(dt) || dt < 0) return;
    if (this.count > 0 && now - this.lastHitAt > COMBO_WINDOW) this.count = 0;
    if (this.killTimes.length > 0) {
      this.killTimes = this.killTimes.filter((t) => now - t <= MULTIKILL_WINDOW);
    }
    if (this.hitstopMs > 0) this.hitstopMs = Math.max(0, this.hitstopMs - dt * 1000);
  }

  /** 当前核心逻辑时间倍率；无顿帧时为 1。 */
  timeScale(): number {
    return this.hitstopMs > 0 ? HITSTOP_SCALE : 1;
  }

  /** 当前连击快照。 */
  snapshot(now: number): ComboSnapshot {
    if (this.count > 0 && Number.isFinite(now) && now - this.lastHitAt > COMBO_WINDOW) {
      this.count = 0;
    }
    const { tier, label } = comboTier(this.count);
    const remaining =
      this.count > 0 && Number.isFinite(now)
        ? Math.max(0, Math.min(1, 1 - (now - this.lastHitAt) / COMBO_WINDOW))
        : 0;
    return { count: this.count, tier, label, remaining, maxCombo: this.maxCount };
  }

  /** 新一局 / 回大厅时清空全部状态。 */
  reset(): void {
    this.count = 0;
    this.maxCount = 0;
    this.lastHitAt = -Infinity;
    this.killTimes = [];
    this.hitstopMs = 0;
  }
}
