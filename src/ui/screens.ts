import type { RunState, SaveData, UpgradeId } from '../core/types';
import { UPGRADE_BY_ID } from '../data/content';
import {
  blurActiveElement,
  clamp,
  focusLater,
  formatTime,
  q,
  rarityLabel,
} from './dom';
import { renderUpgradeChips } from './hud';
import {
  formatSensitivity,
  parseSnapTurn,
  sliderToSensitivity,
  sliderToVolume,
  volumeToSlider,
  type AppSettings,
} from './settings';

export type BaseScreen = 'title' | 'pause' | 'reward' | 'result' | null;

export interface ResultInfo {
  victory: boolean;
  title: string;
  subtitle: string;
  elapsed: number;
  roomIndex: number;
  totalRooms: number;
  kills: number;
  score: number;
  upgrades: Record<UpgradeId, number>;
  seed: string;
  record: string;
}

export interface ScreenCallbacks {
  onStart: () => void;
  onEnterVr: () => void;
  onRetry: () => void;
  onBackLobby: () => void;
  onResume: () => void;
  onAbandon: () => void;
  onPerfToggle: () => void;
  onPickReward: (index: number) => void;
  onSettingsChange: (patch: Partial<AppSettings>) => void;
  onSettingsOpen: () => void;
  onSettingsClosed: () => void;
  onVrSafetyConfirm: () => void;
  onVrSafetyCancel: () => void;
}

type XrUiState = 'checking' | 'supported' | 'unsupported' | 'error';

/**
 * 所有 DOM 覆盖层（标题 / 暂停 / 奖励 / 结算 / 设置 / VR 安全确认）的状态机。
 * 只负责显隐、渲染只读数据与转发用户意图；不改 engine 的任何状态。
 */
export class Overlays {
  private readonly sections: Record<Exclude<BaseScreen, null>, HTMLElement>;
  private readonly btnStart: HTMLButtonElement;
  private readonly btnEnterVr: HTMLButtonElement;
  private readonly btnTitleSettings: HTMLButtonElement;
  private readonly btnResume: HTMLButtonElement;
  private readonly btnPauseSettings: HTMLButtonElement;
  private readonly btnPerfToggle: HTMLButtonElement;
  private readonly btnAbandon: HTMLButtonElement;
  private readonly btnRetry: HTMLButtonElement;
  private readonly btnBackLobby: HTMLButtonElement;
  private readonly rewardCards: HTMLDivElement;
  private readonly rewardEyebrow: HTMLParagraphElement;
  private readonly rewardSub: HTMLParagraphElement;
  private readonly xrStatus: HTMLParagraphElement;
  private readonly titleRecord: HTMLParagraphElement;
  private readonly pauseSub: HTMLParagraphElement;

  private readonly settingsScreen: HTMLElement;
  private readonly volumeInput: HTMLInputElement;
  private readonly sensInput: HTMLInputElement;
  private readonly snapSelect: HTMLSelectElement;
  private readonly teleportInput: HTMLInputElement;
  private readonly seatedInput: HTMLInputElement;
  private readonly hapticsInput: HTMLInputElement;
  private readonly mutedInput: HTMLInputElement;
  private readonly volumeLabel: HTMLSpanElement;
  private readonly sensLabel: HTMLSpanElement;
  private readonly btnSettingsClose: HTMLButtonElement;

  private readonly vrSafetyScreen: HTMLElement;
  private readonly btnSafetyConfirm: HTMLButtonElement;
  private readonly btnSafetyCancel: HTMLButtonElement;

  private readonly resultTitle: HTMLHeadingElement;
  private readonly resultSubtitle: HTMLParagraphElement;
  private readonly resultTime: HTMLSpanElement;
  private readonly resultRoom: HTMLSpanElement;
  private readonly resultKills: HTMLSpanElement;
  private readonly resultScore: HTMLSpanElement;
  private readonly resultUpgrades: HTMLDivElement;
  private readonly resultSeed: HTMLSpanElement;
  private readonly resultBest: HTMLSpanElement;
  private readonly resultEyebrow: HTMLParagraphElement;

  private readonly cb: ScreenCallbacks;
  private base: BaseScreen = null;
  private pauseReturnBase: 'reward' | null = null;
  private settingsOpen = false;
  private vrSafetyOpen = false;
  private settingsReturnFocus: HTMLElement | null = null;
  private rewardSig = '';
  private pickLocked = false;

  constructor(cb: ScreenCallbacks) {
    this.cb = cb;
    this.sections = {
      title: q<HTMLElement>('screen-title'),
      pause: q<HTMLElement>('screen-pause'),
      reward: q<HTMLElement>('screen-reward'),
      result: q<HTMLElement>('screen-result'),
    };
    this.btnStart = q<HTMLButtonElement>('btn-start');
    this.btnEnterVr = q<HTMLButtonElement>('btn-enter-vr');
    this.btnTitleSettings = q<HTMLButtonElement>('btn-title-settings');
    this.btnResume = q<HTMLButtonElement>('btn-resume');
    this.btnPauseSettings = q<HTMLButtonElement>('btn-pause-settings');
    this.btnPerfToggle = q<HTMLButtonElement>('btn-perf-toggle');
    this.btnAbandon = q<HTMLButtonElement>('btn-abandon');
    this.btnRetry = q<HTMLButtonElement>('btn-retry');
    this.btnBackLobby = q<HTMLButtonElement>('btn-back-lobby');
    this.rewardCards = q<HTMLDivElement>('reward-cards');
    this.rewardEyebrow = q<HTMLParagraphElement>('reward-eyebrow');
    this.rewardSub = q<HTMLParagraphElement>('reward-sub');
    this.xrStatus = q<HTMLParagraphElement>('xr-status');
    this.titleRecord = q<HTMLParagraphElement>('title-record');
    this.pauseSub = q<HTMLParagraphElement>('pause-sub');

    this.settingsScreen = q<HTMLElement>('screen-settings');
    this.volumeInput = q<HTMLInputElement>('set-volume');
    this.sensInput = q<HTMLInputElement>('set-mouse-sensitivity');
    this.snapSelect = q<HTMLSelectElement>('set-snap-turn');
    this.teleportInput = q<HTMLInputElement>('set-teleport-enabled');
    this.seatedInput = q<HTMLInputElement>('set-seated-mode');
    this.hapticsInput = q<HTMLInputElement>('set-haptics');
    this.mutedInput = q<HTMLInputElement>('set-muted');
    this.volumeLabel = q<HTMLSpanElement>('set-volume-value');
    this.sensLabel = q<HTMLSpanElement>('set-mouse-sensitivity-value');
    this.btnSettingsClose = q<HTMLButtonElement>('btn-settings-close');

    this.vrSafetyScreen = q<HTMLElement>('screen-vr-safety');
    this.btnSafetyConfirm = q<HTMLButtonElement>('btn-vr-safety-confirm');
    this.btnSafetyCancel = q<HTMLButtonElement>('btn-vr-safety-cancel');

    this.resultTitle = q<HTMLHeadingElement>('result-title');
    this.resultSubtitle = q<HTMLParagraphElement>('result-subtitle');
    this.resultTime = q<HTMLSpanElement>('result-time');
    this.resultRoom = q<HTMLSpanElement>('result-room');
    this.resultKills = q<HTMLSpanElement>('result-kills');
    this.resultScore = q<HTMLSpanElement>('result-score');
    this.resultUpgrades = q<HTMLDivElement>('result-upgrades');
    this.resultSeed = q<HTMLSpanElement>('result-seed');
    this.resultBest = q<HTMLSpanElement>('result-best');
    this.resultEyebrow = q<HTMLParagraphElement>('result-eyebrow');

    this.btnStart.addEventListener('click', () => cb.onStart());
    this.btnEnterVr.addEventListener('click', () => cb.onEnterVr());
    this.btnTitleSettings.addEventListener('click', () => cb.onSettingsOpen());
    this.btnResume.addEventListener('click', () => cb.onResume());
    this.btnPauseSettings.addEventListener('click', () => cb.onSettingsOpen());
    this.btnPerfToggle.addEventListener('click', () => cb.onPerfToggle());
    this.btnAbandon.addEventListener('click', () => cb.onAbandon());
    this.btnRetry.addEventListener('click', () => cb.onRetry());
    this.btnBackLobby.addEventListener('click', () => cb.onBackLobby());

    this.rewardCards.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      const card = target.closest<HTMLButtonElement>('button.reward-card');
      if (!card || !this.rewardCards.contains(card)) return;
      const idx = Number(card.dataset.index);
      if (Number.isInteger(idx)) this.requestRewardPick(idx);
    });

    // 设置控件：input 事件即时生效并由 main 负责持久化与 AudioManager 应用
    this.volumeInput.addEventListener('input', () => {
      const pct = clamp(Math.round(this.volumeInput.valueAsNumber), 0, 100);
      this.volumeLabel.textContent = `${pct}%`;
      cb.onSettingsChange({ volume: sliderToVolume(pct) });
    });
    this.sensInput.addEventListener('input', () => {
      const v = sliderToSensitivity(this.sensInput.valueAsNumber);
      this.sensInput.value = v.toFixed(1);
      this.sensLabel.textContent = formatSensitivity(v);
      cb.onSettingsChange({ mouseSensitivity: v });
    });
    this.snapSelect.addEventListener('change', () => {
      cb.onSettingsChange({ snapTurnDeg: parseSnapTurn(this.snapSelect.value) });
    });
    this.teleportInput.addEventListener('change', () => {
      cb.onSettingsChange({ teleportEnabled: this.teleportInput.checked });
    });
    this.seatedInput.addEventListener('change', () => {
      cb.onSettingsChange({ seatedMode: this.seatedInput.checked });
    });
    this.hapticsInput.addEventListener('change', () => {
      cb.onSettingsChange({ haptics: this.hapticsInput.checked });
    });
    this.mutedInput.addEventListener('change', () => {
      cb.onSettingsChange({ muted: this.mutedInput.checked });
    });
    this.btnSettingsClose.addEventListener('click', () => this.closeSettings());

    this.btnSafetyConfirm.addEventListener('click', () => cb.onVrSafetyConfirm());
    this.btnSafetyCancel.addEventListener('click', () => {
      this.closeVrSafety();
      cb.onVrSafetyCancel();
    });

    this.setBase(null);
  }

  getBase(): BaseScreen {
    return this.base;
  }

  isSettingsOpen(): boolean {
    return this.settingsOpen;
  }

  isVrSafetyOpen(): boolean {
    return this.vrSafetyOpen;
  }

  hasModal(): boolean {
    return this.settingsOpen || this.vrSafetyOpen;
  }

  isRewardOpen(): boolean {
    return this.base === 'reward';
  }

  private showSection(name: Exclude<BaseScreen, null>, visible: boolean): void {
    this.sections[name].hidden = !visible;
  }

  private setBase(base: BaseScreen): void {
    this.base = base;
    (Object.keys(this.sections) as Array<Exclude<BaseScreen, null>>).forEach((name) => {
      this.sections[name].hidden = name !== base;
    });
    if (base === null || this.hasModal()) {
      blurActiveElement();
    } else if (base === 'title') {
      focusLater(this.btnStart);
    } else if (base === 'pause') {
      focusLater(this.btnResume);
    } else if (base === 'result') {
      focusLater(this.btnRetry);
    } else if (base === 'reward') {
      const first = this.rewardCards.querySelector<HTMLButtonElement>('button.reward-card');
      focusLater(first);
    }
  }

  /* ---------------- 标题 ---------------- */

  showTitle(): void {
    this.pickLocked = false;
    this.rewardSig = '';
    this.setBase('title');
  }

  /** 进入战斗后隐藏所有基础覆盖层（标题 / 暂停 / 奖励 / 结算）。 */
  hideBase(): void {
    this.pauseReturnBase = null;
    this.rewardSig = '';
    this.pickLocked = false;
    this.setBase(null);
  }

  updateTitleRecord(save: SaveData): void {
    if (save.runs === 0) {
      this.titleRecord.textContent = '尚无试炼记录 —— 第一局的历史由你书写。';
      return;
    }
    this.titleRecord.textContent = `已挑战 ${save.runs} 局 · 胜利 ${save.victories} 次 · 最深层数 第 ${save.bestRoom + 1} / 7 层`;
  }

  /** XR 状态文案：unsupported / error 时按钮仍可点击（由 main 给 toast 提示）。 */
  setXrStatus(text: string, state: XrUiState): void {
    this.xrStatus.textContent = text;
    this.xrStatus.dataset.state = state;
    if (state === 'supported') {
      this.btnEnterVr.textContent = '进入 VR';
      this.btnEnterVr.classList.remove('is-unsupported');
      this.btnEnterVr.removeAttribute('aria-disabled');
      this.btnEnterVr.title = '使用 PICO 4 手柄进入沉浸式 VR';
    } else if (state === 'error') {
      // 初始化失败时保持按钮可点击：用户修正环境（HTTPS / 浏览器）后可以重试，也可看到失败原因
      this.btnEnterVr.textContent = '进入 VR';
      this.btnEnterVr.classList.remove('is-unsupported');
      this.btnEnterVr.removeAttribute('aria-disabled');
      this.btnEnterVr.title = 'WebXR 初始化失败，点击「进入 VR」重试或查看原因';
    } else if (state === 'unsupported') {
      this.btnEnterVr.textContent = '进入 VR（当前设备不支持）';
      this.btnEnterVr.classList.add('is-unsupported');
      this.btnEnterVr.setAttribute('aria-disabled', 'true');
      this.btnEnterVr.title = '当前设备未检测到 VR（桌面预览模式）';
    } else {
      this.btnEnterVr.textContent = '进入 VR';
      this.btnEnterVr.classList.remove('is-unsupported');
      this.btnEnterVr.setAttribute('aria-disabled', 'true');
    }
  }

  /* ---------------- 暂停 ---------------- */

  showPause(subText?: string, perfOn = false): void {
    if (this.base === 'reward') this.pauseReturnBase = 'reward';
    this.pauseSub.textContent = subText ?? '呼吸一下，余烬仍在等你。';
    this.setPerfToggleState(perfOn);
    this.setBase('pause');
  }

  /** 恢复时：若暂停前停在奖励选择界面，则把奖励界面重新显示出来。 */
  hidePause(): void {
    const back = this.pauseReturnBase;
    this.pauseReturnBase = null;
    if (back === 'reward' && this.rewardSig !== '') {
      this.setBase('reward');
    } else {
      this.setBase(null);
    }
  }

  setPerfToggleState(on: boolean): void {
    this.btnPerfToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    this.btnPerfToggle.textContent = on ? '关闭性能面板' : '打开性能面板';
  }

  /* ---------------- 奖励 ---------------- */

  showReward(state: RunState): void {
    this.renderReward(state);
    this.pickLocked = false;
    this.setBase('reward');
  }

  private renderReward(state: RunState): void {
    const sig = `${state.roomIndex}|${state.rewardOptions.join(',')}|${state.stats.roomsCleared}|${state.rewardOptions
      .map((id) => state.upgrades[id] ?? 0)
      .join(',')}`;
    if (sig === this.rewardSig) return;
    this.rewardSig = sig;
    this.rewardEyebrow.textContent = `ROOM CLEARED · 第 ${state.roomIndex + 1} 层已净化`;
    this.rewardSub.textContent = `已清空 ${state.stats.roomsCleared} / ${state.totalRooms} 间试炼厅 · 选择一份祝福后进入下一层`;
    this.rewardCards.replaceChildren();
    state.rewardOptions.forEach((id, index) => {
      const def = UPGRADE_BY_ID[id];
      if (!def) return;
      const stacks = state.upgrades[id] ?? 0;
      const next = Math.min(stacks + 1, def.maxStacks);
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `reward-card rarity-${def.rarity}`;
      card.dataset.testid = `reward-card-${index}`;
      card.dataset.index = String(index);
      card.dataset.upgradeId = def.id;
      card.dataset.rarity = def.rarity;
      card.setAttribute('aria-label', `${def.name}，${def.archetypeName} 流派，${rarityLabel(def.rarity)}，当前 ${stacks} 层，选择后升至 ${next} 层`);

      const head = document.createElement('span');
      head.className = 'reward-card-head';
      const rarity = document.createElement('span');
      rarity.className = 'reward-rarity';
      rarity.textContent = rarityLabel(def.rarity);
      const archetype = document.createElement('span');
      archetype.className = 'reward-archetype';
      archetype.textContent = `${def.archetypeName}流派`;
      head.append(rarity, archetype);

      const name = document.createElement('span');
      name.className = 'reward-name';
      name.textContent = def.name;

      const stacksEl = document.createElement('span');
      stacksEl.className = 'reward-stacks';
      stacksEl.textContent = `Lv.${stacks} → Lv.${next}`;

      const desc = document.createElement('span');
      desc.className = 'reward-desc';
      desc.textContent = def.description;

      const key = document.createElement('span');
      key.className = 'reward-key';
      key.textContent = String(index + 1);

      card.append(head, name, stacksEl, desc, key);
      this.rewardCards.appendChild(card);
    });
  }

  requestRewardPick(index: number): void {
    if (this.base !== 'reward' || this.pickLocked || this.hasModal()) return;
    this.pickLocked = true;
    this.cb.onPickReward(index);
  }

  /** 键盘 Enter 在标题画面（焦点不在按钮/表单控件上）时开始试炼。 */
  requestStartFromKeyboard(): void {
    if (this.base !== 'title' || this.hasModal()) return;
    this.cb.onStart();
  }

  /** 键盘 Enter 在结算画面（焦点不在按钮/表单控件上）时再次挑战。 */
  requestRetryFromKeyboard(): void {
    if (this.base !== 'result' || this.hasModal()) return;
    this.cb.onRetry();
  }

  /** main 在 chooseUpgrade 失败时调用，解除防连点锁。 */
  unlockReward(): void {
    this.pickLocked = false;
  }

  hideReward(): void {
    this.pickLocked = false;
    this.rewardSig = '';
    this.pauseReturnBase = null;
    this.setBase(null);
  }

  /* ---------------- 结算 ---------------- */

  showResult(info: ResultInfo): void {
    this.resultEyebrow.textContent = info.victory ? 'VICTORY · RUN COMPLETE' : 'DEFEATED · RUN COMPLETE';
    this.resultTitle.textContent = info.title;
    this.resultTitle.dataset.result = info.victory ? 'victory' : 'defeat';
    this.resultSubtitle.textContent = info.subtitle;
    this.resultTime.textContent = formatTime(info.elapsed);
    this.resultRoom.textContent = `第 ${info.roomIndex + 1} / ${info.totalRooms} 层`;
    this.resultKills.textContent = String(info.kills);
    this.resultScore.textContent = String(info.score);
    this.resultUpgrades.dataset.sig = '';
    renderUpgradeChips(this.resultUpgrades, info.upgrades);
    this.resultSeed.textContent = info.seed;
    this.resultBest.textContent = info.record ? ` · ${info.record}` : '';
    this.setBase('result');
  }

  /* ---------------- 设置 ---------------- */

  openSettings(settings: AppSettings): void {
    if (this.settingsOpen) return;
    this.settingsReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.settingsOpen = true;
    this.setSettingsValues(settings);
    this.settingsScreen.hidden = false;
    focusLater(this.volumeInput);
  }

  closeSettings(): void {
    if (!this.settingsOpen) return;
    this.settingsOpen = false;
    this.settingsScreen.hidden = true;
    this.cb.onSettingsClosed();
    const back = this.settingsReturnFocus;
    this.settingsReturnFocus = null;
    // 标题画面关闭设置后把焦点交给「开始试炼」，这样紧接着按 Enter 可以直接开局（而不是再次打开设置）
    if (this.base === 'title') focusLater(this.btnStart);
    else if (back && back.isConnected) focusLater(back);
  }

  setSettingsValues(s: AppSettings): void {
    const vp = volumeToSlider(s.volume);
    this.volumeInput.value = String(vp);
    this.volumeLabel.textContent = `${vp}%`;
    const sens = clamp(Math.round(s.mouseSensitivity * 10) / 10, 0.4, 3.0);
    this.sensInput.value = sens.toFixed(1);
    this.sensLabel.textContent = formatSensitivity(sens);
    this.snapSelect.value = String(s.snapTurnDeg);
    this.teleportInput.checked = s.teleportEnabled;
    this.seatedInput.checked = s.seatedMode;
    this.hapticsInput.checked = s.haptics;
    this.mutedInput.checked = s.muted;
  }

  /* ---------------- VR 安全确认 ---------------- */

  openVrSafety(): void {
    if (this.vrSafetyOpen) return;
    this.vrSafetyOpen = true;
    this.vrSafetyScreen.hidden = false;
    blurActiveElement();
    focusLater(this.btnSafetyConfirm);
  }

  closeVrSafety(): void {
    if (!this.vrSafetyOpen) return;
    this.vrSafetyOpen = false;
    this.vrSafetyScreen.hidden = true;
    if (this.base === 'title') focusLater(this.btnEnterVr);
  }

  /** 关闭所有弹层（不改变基础覆盖层）。 */
  closeModals(): void {
    if (this.settingsOpen) this.closeSettings();
    if (this.vrSafetyOpen) this.closeVrSafety();
  }
}
