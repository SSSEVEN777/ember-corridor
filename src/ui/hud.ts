import type { EnemyState, GamePhase, RunState, UpgradeId } from '../core/types';
import type { ComboSnapshot } from '../core/combatFeedback';
import { ENEMY_NAMES, UPGRADES, UPGRADE_BY_ID } from '../data/content';
import { clamp, formatTime, q, toPercent } from './dom';

export type FlashKind = 'hurt' | 'block' | 'parry';

/** 把已选词条渲染为 .upgrade-chip 列表，返回签名串（无变化时调用方可跳过）。 */
export function renderUpgradeChips(container: HTMLElement, upgrades: Record<UpgradeId, number>): string {
  const sig = UPGRADES.map((u) => `${u.id}:${upgrades[u.id] ?? 0}`).join(',');
  if (container.dataset.sig === sig) return sig;
  container.dataset.sig = sig;
  container.replaceChildren();
  let shown = 0;
  for (const def of UPGRADES) {
    const stacks = upgrades[def.id] ?? 0;
    if (stacks <= 0) continue;
    const chip = document.createElement('span');
    chip.className = `upgrade-chip rarity-${def.rarity}`;
    chip.dataset.upgradeId = def.id;
    chip.textContent = `${def.name} ×${stacks}`;
    chip.title = `${def.name}（${def.archetypeName} · ${def.rarity}）${def.description}`;
    container.appendChild(chip);
    shown += 1;
  }
  if (shown === 0) {
    const empty = document.createElement('span');
    empty.className = 'upgrade-empty';
    empty.textContent = '暂无词条';
    container.appendChild(empty);
  }
  return sig;
}

/**
 * HUD 控制器：只负责把 RunState 的只读快照映射到 DOM。
 * 每帧只改 transform/width 类样式；文本类每 100ms 更新一次（约 10Hz）。
 */
export class Hud {
  readonly root: HTMLDivElement;
  private readonly hpGhost: HTMLDivElement;
  private readonly hpFill: HTMLDivElement;
  private readonly hpText: HTMLSpanElement;
  private readonly dashFill: HTMLDivElement;
  private readonly dashText: HTMLSpanElement;
  private readonly qiFill: HTMLDivElement;
  private readonly qiText: HTMLSpanElement;
  private readonly finisherFill: HTMLDivElement;
  private readonly finisherText: HTMLSpanElement;
  private readonly roomLabel: HTMLDivElement;
  private readonly enemyCount: HTMLSpanElement;
  private readonly runTime: HTMLSpanElement;
  private readonly runKills: HTMLSpanElement;
  private readonly hitMarker: HTMLDivElement;
  private readonly scoreValue: HTMLSpanElement;
  private readonly upgradeList: HTMLDivElement;
  private readonly bossWrap: HTMLDivElement;
  private readonly bossFill: HTMLDivElement;
  private readonly bossName: HTMLSpanElement;
  private readonly bossHpText: HTMLSpanElement;
  private readonly flashEl: HTMLDivElement;
  private readonly directionEl: HTMLDivElement;
  private readonly lowHpEl: HTMLDivElement;
  private readonly comboBadge: HTMLDivElement;
  private readonly comboCount: HTMLSpanElement;
  private readonly comboLabel: HTMLSpanElement;
  private readonly comboFill: HTMLDivElement;
  private readonly killBanner: HTMLDivElement;
  private readonly dashBar: HTMLDivElement;
  private readonly qiBar: HTMLDivElement;
  private readonly finisherBar: HTMLDivElement;
  private readonly perfPanel: HTMLElement;
  private readonly perfFps: HTMLSpanElement;
  private readonly perfFrame: HTMLSpanElement;
  private readonly perfDraw: HTMLSpanElement;
  private readonly perfMeshes: HTMLSpanElement;
  private readonly perfMode: HTMLSpanElement;
  private readonly perfMini: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;

  private lastTextAt = -1;
  private lastPhase: GamePhase | 'none' = 'none';
  private lastBossVisible = false;
  private lastBossName = '';
  private flashT = 0;
  private flashKind: FlashKind = 'hurt';
  private directionT = 0;
  private bannerT = 0;
  private qiPulseT = 0;
  private dashPulseT = 0;
  private finisherPulseT = 0;
  private lastComboCount = -1;
  private lowHpActive = false;
  private toastTimer = 0;
  private perfVisible = false;
  private miniAllowed = false;
  /** 生命残影：掉血后滞后追赶的白色段，让玩家看清「刚掉了多少」。 */
  private ghostRatio = 1;
  private lastNowMs = -1;
  private hitMarkerT = 0;

  constructor() {
    this.root = q<HTMLDivElement>('hud');
    this.hpGhost = q<HTMLDivElement>('hp-ghost');
    this.hpFill = q<HTMLDivElement>('hp-fill');
    this.hpText = q<HTMLSpanElement>('hp-text');
    this.dashFill = q<HTMLDivElement>('dash-fill');
    this.dashText = q<HTMLSpanElement>('dash-text');
    this.qiFill = q<HTMLDivElement>('qi-fill');
    this.qiText = q<HTMLSpanElement>('qi-text');
    this.finisherFill = q<HTMLDivElement>('finisher-fill');
    this.finisherText = q<HTMLSpanElement>('finisher-text');
    this.roomLabel = q<HTMLDivElement>('room-label');
    this.enemyCount = q<HTMLSpanElement>('enemy-count');
    this.runTime = q<HTMLSpanElement>('run-time');
    this.runKills = q<HTMLSpanElement>('run-kills');
    this.hitMarker = q<HTMLDivElement>('hit-marker');
    this.scoreValue = q<HTMLSpanElement>('score-value');
    this.upgradeList = q<HTMLDivElement>('upgrade-list');
    this.bossWrap = q<HTMLDivElement>('boss-bar-wrap');
    this.bossFill = q<HTMLDivElement>('boss-fill');
    this.bossName = q<HTMLSpanElement>('boss-name');
    this.bossHpText = q<HTMLSpanElement>('boss-hp-text');
    this.flashEl = q<HTMLDivElement>('damage-flash');
    this.directionEl = q<HTMLDivElement>('damage-direction');
    this.lowHpEl = q<HTMLDivElement>('low-hp-vignette');
    this.comboBadge = q<HTMLDivElement>('combo-badge');
    this.comboCount = q<HTMLSpanElement>('combo-count');
    this.comboLabel = q<HTMLSpanElement>('combo-label');
    this.comboFill = q<HTMLDivElement>('combo-fill');
    this.killBanner = q<HTMLDivElement>('kill-banner');
    this.dashBar = this.dashFill.parentElement as HTMLDivElement;
    this.qiBar = this.qiFill.parentElement as HTMLDivElement;
    this.finisherBar = this.finisherFill.parentElement as HTMLDivElement;
    this.perfPanel = q<HTMLElement>('perf-panel');
    this.perfFps = q<HTMLSpanElement>('perf-fps');
    this.perfFrame = q<HTMLSpanElement>('perf-frame');
    this.perfDraw = q<HTMLSpanElement>('perf-draw');
    this.perfMeshes = q<HTMLSpanElement>('perf-meshes');
    this.perfMode = q<HTMLSpanElement>('perf-mode');
    this.perfMini = q<HTMLDivElement>('perf-mini');
    this.toastEl = q<HTMLDivElement>('toast');
    this.flashEl.dataset.kind = 'hurt';
    this.flashEl.style.opacity = '0';
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible;
    if (!visible) {
      this.miniAllowed = false;
      this.refreshMini();
      this.lastNowMs = -1;
    }
  }

  /** 重置生命残影与命中标记（新一局开始）。 */
  reset(): void {
    this.ghostRatio = 1;
    this.hpGhost.style.width = '100%';
    this.hitMarker.classList.remove('is-hit', 'is-crit');
    this.hitMarkerT = 0;
  }

  /** 命中标记：普通命中白、暴击琥珀，短暂从准星斜向炸开。 */
  pingHit(crit: boolean): void {
    this.hitMarker.classList.remove('is-hit', 'is-crit');
    void this.hitMarker.offsetWidth;
    this.hitMarker.classList.add(crit ? 'is-crit' : 'is-hit');
    this.hitMarkerT = 0.22;
  }

  setPhase(phase: GamePhase | 'none'): void {
    if (phase === this.lastPhase) return;
    this.lastPhase = phase;
    this.root.dataset.phase = phase;
    if (phase === 'reward' || phase === 'none') {
      this.lastBossVisible = false;
      this.bossWrap.hidden = true;
    }
  }

  /** 受击 / 格挡 / 弹反的屏幕边缘染色。 */
  flash(kind: FlashKind): void {
    this.flashKind = kind;
    this.flashT = kind === 'parry' ? 1 : kind === 'hurt' ? 0.95 : 0.7;
    this.flashEl.dataset.kind = kind;
  }

  /** 每帧调用：衰减闪光染色（纯视觉，不影响判定）。 */
  tick(dt: number): void {
    if (this.flashT > 0) {
      const rate = this.flashKind === 'hurt' ? 2.1 : 3.2;
      this.flashT = Math.max(0, this.flashT - dt * rate);
      const alpha = Math.pow(this.flashT, 1.25) * 0.85;
      this.flashEl.style.opacity = alpha.toFixed(3);
    }
    if (this.directionT > 0) {
      this.directionT = Math.max(0, this.directionT - dt);
      if (this.directionT === 0) this.directionEl.classList.remove('is-visible');
    }
    if (this.bannerT > 0) {
      this.bannerT = Math.max(0, this.bannerT - dt);
      if (this.bannerT === 0) this.killBanner.hidden = true;
    }
    if (this.qiPulseT > 0) {
      this.qiPulseT = Math.max(0, this.qiPulseT - dt);
      if (this.qiPulseT === 0) this.qiBar.classList.remove('is-ready-pulse');
    }
    if (this.dashPulseT > 0) {
      this.dashPulseT = Math.max(0, this.dashPulseT - dt);
      if (this.dashPulseT === 0) this.dashBar.classList.remove('is-ready-pulse');
    }
    if (this.finisherPulseT > 0) {
      this.finisherPulseT = Math.max(0, this.finisherPulseT - dt);
      if (this.finisherPulseT === 0) this.finisherBar.classList.remove('is-ready-pulse');
    }
    if (this.hitMarkerT > 0) {
      this.hitMarkerT = Math.max(0, this.hitMarkerT - dt);
      if (this.hitMarkerT === 0) this.hitMarker.classList.remove('is-hit', 'is-crit');
    }
  }

  /** 连击徽标：少于 2 连隐而不显，其余按档位展示剩余时间条。 */
  syncCombo(snap: ComboSnapshot): void {
    const visible = snap.count >= 2;
    this.comboBadge.hidden = !visible;
    if (!visible) {
      this.lastComboCount = -1;
      return;
    }
    this.comboBadge.dataset.tier = String(snap.tier);
    if (snap.count !== this.lastComboCount) {
      this.lastComboCount = snap.count;
      this.comboCount.textContent = String(snap.count);
      this.comboLabel.textContent = snap.label || '连击';
    }
    this.comboFill.style.transform = `scaleX(${snap.remaining.toFixed(3)})`;
  }

  /** 多杀 / 升档播报，短暂显示后自动隐去。 */
  showKillBanner(text: string, ms = 1050): void {
    if (!text) return;
    this.killBanner.textContent = text;
    this.killBanner.hidden = false;
    // 重新触发入场动画
    this.killBanner.style.animation = 'none';
    void this.killBanner.offsetWidth;
    this.killBanner.style.animation = '';
    this.bannerT = clamp(ms / 1000, 0.3, 4);
  }

  /** 受击方向弧：angle 为相对玩家朝向的弧度（0 正前，正右，负左）。 */
  showDamageDirection(angle: number | null): void {
    if (angle === null) return;
    const deg = (angle * 180) / Math.PI;
    this.directionEl.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    this.directionEl.classList.add('is-visible');
    this.directionT = 0.9;
  }

  /** 生命低于 30% 时的持续脉动暗红边缘。 */
  setLowHp(active: boolean): void {
    if (active === this.lowHpActive) return;
    this.lowHpActive = active;
    this.lowHpEl.classList.toggle('is-active', active);
  }

  /** 技能冷却归零时的一次光晕脉冲。 */
  pingReady(kind: 'qi' | 'dash' | 'finisher'): void {
    if (kind === 'qi') {
      this.qiBar.classList.remove('is-ready-pulse');
      void this.qiBar.offsetWidth;
      this.qiBar.classList.add('is-ready-pulse');
      this.qiPulseT = 0.6;
    } else if (kind === 'dash') {
      this.dashBar.classList.remove('is-ready-pulse');
      void this.dashBar.offsetWidth;
      this.dashBar.classList.add('is-ready-pulse');
      this.dashPulseT = 0.6;
    } else {
      this.finisherBar.classList.remove('is-ready-pulse');
      void this.finisherBar.offsetWidth;
      this.finisherBar.classList.add('is-ready-pulse');
      this.finisherPulseT = 0.9;
    }
  }

  /** 每帧同步 HUD 数据。boss 为当前存活的 Boss（没有则 null）。 */
  sync(state: RunState, nowMs: number, boss: EnemyState | null): void {
    const p = state.player;
    const hpRatio = clamp(p.hp / p.maxHp, 0, 1);
    this.hpFill.style.width = toPercent(hpRatio);
    // 残影：掉血后以约 0.45/s 的速度追赶；回血时立即跟上
    if (this.lastNowMs >= 0) {
      const dt = Math.min(0.1, Math.max(0, (nowMs - this.lastNowMs) / 1000));
      if (hpRatio >= this.ghostRatio) this.ghostRatio = hpRatio;
      else this.ghostRatio = Math.max(hpRatio, this.ghostRatio - dt * 0.45);
    } else this.ghostRatio = hpRatio;
    this.lastNowMs = nowMs;
    this.hpGhost.style.width = toPercent(this.ghostRatio);
    this.hpText.classList.toggle('is-low', hpRatio < 0.3);
    this.dashFill.style.width = toPercent(1 - p.skillCooldown / p.skillCooldownMax);
    this.qiFill.style.width = toPercent(p.swordQiEnergyMax > 0 ? p.swordQiEnergy / p.swordQiEnergyMax : 0);
    this.qiFill.classList.toggle('is-ready', p.swordQiEnergy >= p.swordQiEnergyMax);
    const finisherRatio = p.finisherMax > 0 ? p.finisherCharge / p.finisherMax : 0;
    this.finisherFill.style.width = toPercent(finisherRatio);
    this.finisherBar.classList.toggle('is-full', p.finisherReady);

    const showBoss = state.phase === 'combat' && boss !== null;
    if (showBoss !== this.lastBossVisible) {
      this.lastBossVisible = showBoss;
      this.bossWrap.hidden = !showBoss;
    }
    if (showBoss && boss) {
      this.bossFill.style.width = toPercent(boss.hp / boss.maxHp);
      const name = boss.name || ENEMY_NAMES[boss.kind] || '熔炉典狱长';
      if (name !== this.lastBossName) {
        this.lastBossName = name;
        this.bossName.textContent = name;
      }
    }

    if (this.lastTextAt < 0 || nowMs - this.lastTextAt >= 100) {
      this.lastTextAt = nowMs;
      this.hpText.textContent = `${Math.ceil(Math.max(0, p.hp))} / ${Math.round(p.maxHp)}`;
      this.dashText.textContent = p.skillCooldown <= 0.0001 ? '就绪' : `${p.skillCooldown.toFixed(1)}s`;
      this.qiText.textContent =
        p.swordQiEnergy >= p.swordQiEnergyMax ? '就绪' : `${Math.floor((p.swordQiEnergy / p.swordQiEnergyMax) * 100)}%`;
      this.finisherText.textContent = p.finisherReady ? '就绪！' : `${p.finisherCharge} / ${p.finisherMax}`;
      this.roomLabel.textContent = `第 ${state.roomIndex + 1} / ${state.totalRooms} 层 · ${state.room.name}`;
      if (state.phase === 'combat') {
        const remaining = state.enemies.length;
        this.enemyCount.textContent = `敌人 ${remaining}`;
        this.enemyCount.dataset.state = 'combat';
      } else if (state.phase === 'reward') {
        this.enemyCount.textContent = '房间已净化';
        this.enemyCount.dataset.state = 'cleared';
      } else {
        this.enemyCount.textContent = state.phase === 'victory' ? '试炼完成' : '余烬熄灭';
        this.enemyCount.dataset.state = state.phase;
      }
      this.scoreValue.textContent = String(state.stats.embers);
      this.runTime.textContent = formatTime(state.stats.elapsed);
      this.runKills.textContent = `击杀 ${state.stats.kills}`;
      renderUpgradeChips(this.upgradeList, state.upgrades);
      if (showBoss && boss) {
        this.bossHpText.textContent = `${Math.ceil(Math.max(0, boss.hp))} / ${Math.round(boss.maxHp)}`;
      }
      this.root.title = `用时 ${formatTime(state.stats.elapsed)} · 击杀 ${state.stats.kills}`;
    }
  }

  /** 清掉 boss 条（返回大厅 / 结算时）。 */
  clearBoss(): void {
    this.lastBossVisible = false;
    this.bossWrap.hidden = true;
  }

  resetTransient(): void {
    this.flashT = 0;
    this.flashEl.style.opacity = '0';
    this.reset();
    this.directionT = 0;
    this.directionEl.classList.remove('is-visible');
    this.bannerT = 0;
    this.killBanner.hidden = true;
    this.qiPulseT = 0;
    this.dashPulseT = 0;
    this.finisherPulseT = 0;
    this.qiBar.classList.remove('is-ready-pulse');
    this.dashBar.classList.remove('is-ready-pulse');
    this.finisherBar.classList.remove('is-ready-pulse');
    this.finisherBar.classList.remove('is-full');
    this.setLowHp(false);
    this.syncCombo({ count: 0, tier: 0, label: '', remaining: 0, maxCombo: 0 });
    this.lastTextAt = -1;
    this.upgradeList.dataset.sig = '';
  }

  toast(text: string, ms = 3600): void {
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastEl.textContent = text;
    this.toastEl.hidden = false;
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.hidden = true;
      this.toastTimer = 0;
    }, clamp(ms, 800, 15000));
  }

  /* ---------------- 性能面板 ---------------- */

  setPerfVisible(visible: boolean): void {
    this.perfVisible = visible;
    this.perfPanel.hidden = !visible;
    this.refreshMini();
  }

  isPerfVisible(): boolean {
    return this.perfVisible;
  }

  /** 只有大厅之外、非 XR、且性能面板隐藏时才显示右下角迷你状态。 */
  setMiniAllowed(allowed: boolean): void {
    if (allowed === this.miniAllowed) return;
    this.miniAllowed = allowed;
    this.refreshMini();
  }

  private refreshMini(): void {
    this.perfMini.hidden = !(this.miniAllowed && !this.perfVisible);
  }

  updatePerf(fps: number, frameMs: number, drawCalls: number | null, meshes: number, projectiles: number, mode: 'desktop' | 'xr'): void {
    if (!this.perfVisible && !this.miniAllowed) return;
    const fpsText = String(Math.round(fps));
    const frameText = `${frameMs.toFixed(1)} ms`;
    this.perfFps.textContent = fpsText;
    this.perfFrame.textContent = frameText;
    this.perfDraw.textContent = drawCalls !== null ? `${drawCalls} calls` : `${meshes} meshes`;
    this.perfMeshes.textContent = `${meshes} 网格 · ${projectiles} 弹丸`;
    this.perfMode.textContent = mode === 'xr' ? 'WebXR' : '桌面';
    this.perfMini.textContent = `FPS ${fpsText} · ${frameText} · meshes ${meshes}`;
  }

  dispose(): void {
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = 0;
  }
}

/** 只读查询：当前存活的 Boss（找不到返回 null）。 */
export function findBoss(state: RunState): EnemyState | null {
  for (const e of state.enemies) {
    if (e.isBoss) return e;
  }
  return null;
}

/** 取词条中文名（未知 id 原样回退）。 */
export function upgradeName(id: UpgradeId): string {
  const def = UPGRADE_BY_ID[id];
  return def ? def.name : id;
}
