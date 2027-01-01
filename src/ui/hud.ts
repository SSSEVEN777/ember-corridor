import type { EnemyState, GamePhase, RunState, UpgradeId } from '../core/types';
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
  private readonly hpFill: HTMLDivElement;
  private readonly hpText: HTMLSpanElement;
  private readonly dashFill: HTMLDivElement;
  private readonly dashText: HTMLSpanElement;
  private readonly qiFill: HTMLDivElement;
  private readonly qiText: HTMLSpanElement;
  private readonly roomLabel: HTMLDivElement;
  private readonly enemyCount: HTMLSpanElement;
  private readonly scoreValue: HTMLSpanElement;
  private readonly upgradeList: HTMLDivElement;
  private readonly bossWrap: HTMLDivElement;
  private readonly bossFill: HTMLDivElement;
  private readonly bossName: HTMLSpanElement;
  private readonly bossHpText: HTMLSpanElement;
  private readonly flashEl: HTMLDivElement;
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
  private toastTimer = 0;
  private perfVisible = false;
  private miniAllowed = false;

  constructor() {
    this.root = q<HTMLDivElement>('hud');
    this.hpFill = q<HTMLDivElement>('hp-fill');
    this.hpText = q<HTMLSpanElement>('hp-text');
    this.dashFill = q<HTMLDivElement>('dash-fill');
    this.dashText = q<HTMLSpanElement>('dash-text');
    this.qiFill = q<HTMLDivElement>('qi-fill');
    this.qiText = q<HTMLSpanElement>('qi-text');
    this.roomLabel = q<HTMLDivElement>('room-label');
    this.enemyCount = q<HTMLSpanElement>('enemy-count');
    this.scoreValue = q<HTMLSpanElement>('score-value');
    this.upgradeList = q<HTMLDivElement>('upgrade-list');
    this.bossWrap = q<HTMLDivElement>('boss-bar-wrap');
    this.bossFill = q<HTMLDivElement>('boss-fill');
    this.bossName = q<HTMLSpanElement>('boss-name');
    this.bossHpText = q<HTMLSpanElement>('boss-hp-text');
    this.flashEl = q<HTMLDivElement>('damage-flash');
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
    }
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
    if (this.flashT <= 0) return;
    const rate = this.flashKind === 'hurt' ? 2.1 : 3.2;
    this.flashT = Math.max(0, this.flashT - dt * rate);
    const alpha = Math.pow(this.flashT, 1.25) * 0.85;
    this.flashEl.style.opacity = alpha.toFixed(3);
  }

  /** 每帧同步 HUD 数据。boss 为当前存活的 Boss（没有则 null）。 */
  sync(state: RunState, nowMs: number, boss: EnemyState | null): void {
    const p = state.player;
    this.hpFill.style.width = toPercent(p.hp / p.maxHp);
    this.dashFill.style.width = toPercent(1 - p.skillCooldown / p.skillCooldownMax);
    this.qiFill.style.width = toPercent(1 - p.swordQiCooldown / p.swordQiCooldownMax);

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
      this.qiText.textContent = p.swordQiCooldown <= 0.0001 ? '就绪' : `${p.swordQiCooldown.toFixed(1)}s`;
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
