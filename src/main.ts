import './styles.css';
import { Engine } from '@babylonjs/core/Engines/engine.js';
import { Scene } from '@babylonjs/core/scene.js';
import { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { RunEngine } from './core/run';
import { CombatFeedbackTracker, damageDirectionAngle } from './core/combatFeedback';
import { loadSave, recordRun, storeSave, updateSettings } from './core/save';
import type { BladeContact, GameEvent, GamePhase, InputState, RunState, SaveData } from './core/types';
import { ENEMY_NAMES, PLAYER_BASE, ROOM_TEMPLATES, TOTAL_ROOMS, UPGRADE_BY_ID } from './data/content';
import { AudioManager, type SoundName } from './audio';
import { PITCH_LIMIT, Stage } from './render/scene';
import { XrSession, type XrFrameInput, type XrPhase } from './render/xr';
import { BladeContactRecorder } from './render/xrSwing';
import { VrPanel, type VrPanelModel, type VrRewardCard } from './render/vrpanel';
import { Hud, findBoss } from './ui/hud';
import { Overlays, type ResultInfo, type ScreenCallbacks } from './ui/screens';
import {
  composeSettings,
  loadRendererPrefs,
  storeRendererPrefs,
  type AppSettings,
  type RendererPrefs,
} from './ui/settings';
import {
  RARITY_LABELS,
  blurActiveElement,
  clamp,
  isFormControl,
  isNativeActivatable,
  q,
} from './ui/dom';
import type { FlashKind } from './ui/hud';

/* ------------------------------------------------------------------ */
/* 调试验收钩子类型                                                     */
/* ------------------------------------------------------------------ */

interface EmberDebugSnapshot {
  phase: GamePhase | 'lobby';
  roomIndex: number;
  hp: number;
  maxHp: number;
  rewardOptions: string[];
  enemies: number;
  score: number;
  seed: string;
  x: number;
  z: number;
  yaw: number;
  upgrades: Record<string, number>;
  fps: number;
  paused: boolean;
  isXR: boolean;
  /** 仅 debug 模式填充：存活敌人位置，供真机/浏览器验收脚本真实瞄准。 */
  targets?: { x: number; z: number; isBoss: boolean }[];
}

interface EmberDebugApi {
  snapshot(): EmberDebugSnapshot;
  killAll?: () => boolean;
  setHp?: (hp: number) => boolean;
  skipToRoom?: (index: number) => boolean;
  invincible?: (enabled: boolean) => boolean;
  setYaw?: (yaw: number) => boolean;
}

declare global {
  interface Window {
    __emberDebug?: EmberDebugApi;
  }
}

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 灵敏度 1.0 时每像素鼠标位移对应的弧度。 */
const MOUSE_RAD_PER_PX = 0.0022;
/** yaw 角速度上限（rad/s），防止极端 dt 下 turn 爆炸；未消费的 pendingYaw 会留到下一帧继续消费。 */
const MAX_TURN_RATE = 16;
/** 单帧最多累积的 pendingYaw（弧度，约 69°），防止长时间拖动后的跳变。 */
const PENDING_YAW_CAP = 1.2;
const LOBBY_X = 0;
const LOBBY_Z = 6.2;
const LOBBY_YAW = Math.PI;
const PERF_INTERVAL_MS = 250;
/** VR 挥舞边沿后等待剑刃扫过敌人的最短时间（秒）；VR 挥砍无攻击冷却，扫够轨迹即结算。 */
const VR_MELEE_SETTLE_DELAY = 0.12;
/** 结算时额外向前包含的挥舞开始前轨迹时长（秒）。 */
const VR_BLADE_PRE_WINDOW = 0.06;

const EVENT_SOUNDS: Partial<Record<GameEvent['type'], SoundName>> = {
  attack: 'attack',
  hit: 'hit',
  crit: 'crit',
  enemyDeath: 'enemyDeath',
  playerHit: 'playerHit',
  block: 'block',
  parry: 'parry',
  enemyShoot: 'enemyShoot',
  bossPhase: 'bossPhase',
  roomClear: 'roomClear',
  skill: 'skill',
  swordQi: 'swordQi',
  deflect: 'deflect',
  finisher: 'finisher',
  finisherReady: 'finisherReady',
  rewardChosen: 'reward',
  victory: 'victory',
  defeat: 'defeat',
};

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

function hideBootLoader(): void {
  const el = document.getElementById('boot-loader');
  const w = window as unknown as { __clearBootTimer?: () => void };
  if (typeof w.__clearBootTimer === 'function') w.__clearBootTimer();
  if (el) {
    const bar = document.getElementById('boot-bar-fill');
    if (bar) bar.style.width = '100%';
    el.classList.add('is-done');
    window.setTimeout(() => el.remove(), 360);
  }
}

function showFatalError(root: HTMLElement, title: string, detail: string): void {
  hideBootLoader();
  root.replaceChildren();
  const wrap = document.createElement('div');
  wrap.className = 'fatal-screen';
  wrap.setAttribute('role', 'alert');
  const eyebrow = document.createElement('p');
  eyebrow.className = 'fatal-eyebrow';
  eyebrow.textContent = 'EMBER CORRIDOR';
  const h = document.createElement('h1');
  h.textContent = title;
  const p = document.createElement('p');
  p.className = 'fatal-detail';
  p.textContent = detail;
  const tip = document.createElement('p');
  tip.className = 'fatal-tip';
  tip.textContent = '请尝试：使用最新版 Chrome / Edge / PICO Browser，并在浏览器设置中开启硬件加速（WebGL）；如通过 PICO 访问请确保使用 HTTPS。';
  wrap.append(eyebrow, h, p, tip);
  root.appendChild(wrap);
}

function boot(): void {
  const app = document.getElementById('app');
  if (!app) throw new Error('[ember] 缺少 #app 根节点');
  const canvas = q<HTMLCanvasElement>('game-canvas');

  /* ---------- 1. Babylon 引擎（无 WebGL 时显示可读中文错误页） ---------- */
  let engine: Engine;
  try {
    engine = new Engine(
      canvas,
      true,
      { antialias: true, preserveDrawingBuffer: false, stencil: true, powerPreference: 'high-performance' },
      true,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showFatalError(app, '无法初始化 WebGL 渲染', `《余烬回廊》需要 WebGL 支持，但当前浏览器未能创建 3D 渲染上下文（${detail}）。`);
    return;
  }
  const scene = new Scene(engine);

  /* ---------- 2. UI / 音频 / 存档 ---------- */
  const hud = new Hud();
  const audio = new AudioManager();
  let save: SaveData = loadSave();
  let prefs: RendererPrefs = loadRendererPrefs();
  let settings: AppSettings = composeSettings(save, prefs);
  audio.setVolume(save.settings.volume);
  audio.setMuted(save.settings.muted);

  /* ---------- 3. 舞台（场景 / 相机 / 角色 / 特效） ---------- */
  const stage = new Stage(scene, engine, canvas, app);
  const xr = new XrSession(scene);
  const vrPanel = new VrPanel(scene, stage.rig);

  /* ---------- 4. 运行期状态 ---------- */
  const params = new URLSearchParams(window.location.search);
  const debugRaw = params.get('debug');
  const debugEnabled = debugRaw === '1' || debugRaw === 'true';
  // 可选 XR 诊断日志：仅在 URL 带 ?xrdebug=1 时向控制台输出 WebXR 生命周期（默认完全安静，不输出任何敏感信息）
  const xrDebug = params.get('xrdebug') === '1';
  const urlSeedRaw = params.get('seed');
  const urlSeed: string | null = urlSeedRaw !== null && urlSeedRaw.trim() !== '' ? urlSeedRaw.trim() : null;
  let seedCursor = 0;

  let game: RunEngine | null = null;
  let lobby = true;
  let paused = false;
  let recorded = false;
  let rewardOpen = false;
  // 大厅快照的 seed：URL 指定了 seed 时展示即将使用的种子，否则为空（开始试炼时随机生成）
  let lastSeed = urlSeed !== null ? urlSeed : '';
  let lastRoomIndex = -1;
  let lastRoomRef: RunState['room'] | null = null;

  let yaw = LOBBY_YAW;
  let px = LOBBY_X;
  let pz = LOBBY_Z;
  let pitch = 0;
  let pendingYaw = 0;

  const keys = new Set<string>();
  let leftDown = false;
  let rightDown = false;
  let skillQueued = false;
  let swordQiQueued = false;
  /** XR 挥舞边沿后延迟结算，让整段剑刃轨迹扫过敌人后再判定命中。 */
  const bladeRecorder = new BladeContactRecorder();
  const pendingVrSwings: { startedAt: number; speed: number }[] = [];
  let vrMeleeAttack = false;
  let vrMeleeSweep: readonly BladeContact[] = [];
  let vrMeleeSpeed = 0;
  let pointerLocked = false;
  let lockAcquired = false;
  let intentionalUnlock = false;
  let expectingLock = false;
  let pauseStamp = 0;
  let renderFailed = false;
  let xrFirstFrameLogged = false;

  let visualTime = 0;
  let lastFrameTime = performance.now();
  let perfLast = performance.now();
  let perfFrames = 0;
  let perfAccum = 0;
  let fpsSmooth = 60;
  let frameMsSmooth = 16.7;

  const aimOrigin = new Vector3();
  const aimDir = new Vector3();
  const EMPTY_CARDS: readonly VrRewardCard[] = [];
  const feedback = new CombatFeedbackTracker();
  let bannerText = '';
  let bannerUntil = 0;
  let qiWasReady = false;
  let dashWasCooling = false;
  let finisherWasReady = false;
  let heartbeatAt = 0;

  function xrLog(...args: unknown[]): void {
    if (xrDebug) console.info('[ember-xr]', ...args);
  }

  /* ---------- 5. 覆盖层状态机（需要引用下面的函数，先声明 callbacks） ---------- */

  function onStartClick(): void {
    resumeAudio();
    if (!lobby) return;
    startRun(nextSeed());
  }

  function onRetryClick(): void {
    resumeAudio();
    if (lobby || !game) return;
    if (paused) return;
    const ph = game.state.phase;
    if (ph !== 'victory' && ph !== 'defeat') return;
    startRun(nextSeed());
  }

  function onEnterVrClick(): void {
    resumeAudio();
    audio.play('uiClick');
    if (!xr.isSupported || !xr.isReady) {
      const msg = xr.lastError
        ? `无法进入 VR：WebXR 初始化失败（${xr.lastError}）。请确认使用 HTTPS 与支持 WebXR 的浏览器。`
        : '当前设备未检测到 VR（桌面预览模式）。连接 PICO 4 并通过 HTTPS / PICO Browser 访问后可进入 VR。';
      hud.toast(msg, 4200);
      return;
    }
    if (!settings.vrSafetyAcknowledged) {
      overlays.openVrSafety();
      return;
    }
    void enterVrNow();
  }

  async function enterVrNow(): Promise<void> {
    if (!xr.isSupported || !xr.isReady) return;
    overlays.closeVrSafety();
    if (overlays.isSettingsOpen()) overlays.closeSettings();
    try {
      // 注意：enterVrNow 由按钮点击同步调用，xr.enter() 内部在第一个 await 之前就发起 enterXRAsync，
      // 因此仍然处在用户手势的同步调用栈内（满足浏览器对 WebXR 会话的用户激活要求）。
      xrLog('enter requested');
      await xr.enter();
      xrLog('enter resolved (等待首个 XR 帧切换为 IN_XR)');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      xrLog('enter failed', detail);
      const msg = `无法进入 VR：需要 HTTPS、PICO Browser 支持 WebXR 并连接 6DoF 手柄。${detail ? `（${detail}）` : ''}`;
      overlays.setXrStatus(msg, 'error');
      hud.toast(msg, 5200);
    }
  }

  function onSettingsClosed(): void {
    // 从暂停面板打开设置时仍处于暂停；只有在战斗中且设置弹层关闭后才重新请求指针锁定
    if (lobby || !game || paused) return;
    if (game.state.phase === 'combat' && !overlays.hasModal()) attemptPointerLock();
  }

  function onVrSafetyConfirm(): void {
    applySetting({ vrSafetyAcknowledged: true });
    overlays.closeVrSafety();
    void enterVrNow();
  }

  const callbacks: ScreenCallbacks = {
    onStart: () => onStartClick(),
    onEnterVr: () => onEnterVrClick(),
    onRetry: () => onRetryClick(),
    onBackLobby: () => goLobby(),
    onResume: () => resumeGame(),
    onAbandon: () => abandonRun(),
    onPerfToggle: () => togglePerf(),
    onPickReward: (index) => pickReward(index),
    onSettingsChange: (patch) => applySetting(patch),
    onSettingsOpen: () => overlays.openSettings(settings),
    onSettingsClosed: () => onSettingsClosed(),
    onVrSafetyConfirm: () => onVrSafetyConfirm(),
    onVrSafetyCancel: () => {
      /* 取消 VR 安全确认：什么都不做，焦点由 Overlays 还给「进入 VR」按钮 */
    },
  };
  const overlays = new Overlays(callbacks);

  /* ---------- 6. 音频手势解禁 & 全局按钮点击音 ---------- */
  function resumeAudio(): void {
    try {
      void audio.resume().catch(() => {
        /* 音频不可用时静默：游戏逻辑不依赖声音 */
      });
    } catch {
      /* 同上 */
    }
  }
  window.addEventListener('pointerdown', () => resumeAudio(), { passive: true });
  window.addEventListener('keydown', () => resumeAudio());
  app.addEventListener('click', (ev) => {
    if (!(ev.target instanceof Element)) return;
    const btn = ev.target.closest('button');
    if (!btn || btn.disabled) return;
    resumeAudio();
    if (!btn.classList.contains('reward-card')) audio.play('uiClick');
  });

  /* ---------- 7. 设置 ---------- */

  function applySetting(patch: Partial<AppSettings>): void {
    const { haptics, vrSafetyAcknowledged, ...savePatch } = patch;
    let storageOk = true;
    if (Object.keys(savePatch).length > 0) {
      save = updateSettings(save, savePatch);
      if (!storeSave(save)) storageOk = false;
    }
    const nextHaptics = haptics ?? prefs.haptics;
    const nextAck = vrSafetyAcknowledged ?? prefs.vrSafetyAcknowledged;
    if (nextHaptics !== prefs.haptics || nextAck !== prefs.vrSafetyAcknowledged) {
      prefs = { haptics: nextHaptics, vrSafetyAcknowledged: nextAck };
      if (!storeRendererPrefs(prefs)) storageOk = false;
    }
    settings = composeSettings(save, prefs);
    if (patch.volume !== undefined) audio.setVolume(save.settings.volume);
    if (patch.muted !== undefined) audio.setMuted(save.settings.muted);
    if (!storageOk) hud.toast('设置已应用，但写入本地存档失败（浏览器存储不可用或已满）。', 3200);
    if (lobby) overlays.updateTitleRecord(save);
  }

  /* ---------- 8. 种子 ---------- */

  function randomSeedString(): string {
    try {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      const mixed = ((arr[0] ?? 0) ^ (Date.now() >>> 0)) >>> 0;
      return String(mixed);
    } catch {
      return String((Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0);
    }
  }

  /**
   * URL 指定 seed 时：首局用 seed 本身，之后每次重开 +1（便于调试复现）；
   * 否则每局随机 uint32。
   */
  function nextSeed(): string {
    if (urlSeed !== null) {
      const base = Number(urlSeed);
      if (Number.isFinite(base) && urlSeed.trim() !== '') {
        return String((Math.trunc(base) + seedCursor++) >>> 0);
      }
      const s = seedCursor === 0 ? urlSeed : `${urlSeed}-${seedCursor}`;
      seedCursor += 1;
      return s;
    }
    return randomSeedString();
  }

  /* ---------- 9. 输入状态辅助 ---------- */

  function canControl(): boolean {
    return game !== null && !lobby && !paused && !overlays.hasModal() && game.state.phase === 'combat' && !xr.isInXr;
  }

  /** 只清动作类输入（攻击/格挡/技能/待处理视角），保留仍按住的移动键。 */
  function clearActionFlags(): void {
    leftDown = false;
    rightDown = false;
    skillQueued = false;
    swordQiQueued = false;
    pendingYaw = 0;
  }

  function clearInputState(): void {
    keys.clear();
    clearActionFlags();
    bladeRecorder.reset();
    pendingVrSwings.length = 0;
    vrMeleeAttack = false;
    vrMeleeSweep = [];
    vrMeleeSpeed = 0;
  }

  function attemptPointerLock(): void {
    if (xr.isInXr || lobby || paused || overlays.hasModal() || !game || game.state.phase !== 'combat') return;
    if (document.pointerLockElement === canvas) return;
    try {
      const result: unknown = canvas.requestPointerLock();
      expectingLock = true;
      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>)
          .then(() => {
            expectingLock = false;
          })
          .catch(() => {
            expectingLock = false;
          });
      }
    } catch {
      expectingLock = false;
    }
  }

  /** 主动释放指针锁定（暂停 / 奖励 / 结算 / 放弃 / 返回大厅），不会因此触发自动暂停。 */
  function releasePointerLock(): void {
    if (document.pointerLockElement === canvas) {
      intentionalUnlock = true;
      try {
        document.exitPointerLock();
      } catch {
        intentionalUnlock = false;
      }
    }
    lockAcquired = false;
    pointerLocked = false;
    expectingLock = false;
  }

  /* ---------- 10. 房间 / 玩家视觉同步 ---------- */

  function syncRoomIfNeeded(): void {
    if (!game) return;
    const st = game.state;
    if (st.roomIndex === lastRoomIndex && st.room === lastRoomRef) return;
    lastRoomIndex = st.roomIndex;
    lastRoomRef = st.room;
    stage.setRoom(st.roomIndex, st.room.obstacles);
  }

  /* ---------- 11. 开始 / 大厅 / 暂停 / 恢复 / 放弃 ---------- */

  function startRun(seed: string): void {
    clearInputState();
    pitch = 0;
    pendingYaw = 0;
    let eng: RunEngine;
    try {
      eng = new RunEngine(seed);
    } catch (err) {
      hud.toast(`无法开始试炼：${err instanceof Error ? err.message : String(err)}`, 4000);
      return;
    }
    game = eng;
    lobby = false;
    paused = false;
    recorded = false;
    rewardOpen = false;
    lastSeed = eng.state.seed;
    lastRoomIndex = -1;
    lastRoomRef = null;

    overlays.closeModals();
    overlays.hideBase();
    feedback.reset();
    bannerText = '';
    bannerUntil = 0;
    qiWasReady = false;
    dashWasCooling = false;
    finisherWasReady = false;
    heartbeatAt = 0;
    hud.resetTransient();
    hud.clearBoss();
    hud.setVisible(true);
    hud.setPhase(eng.state.phase);
    stage.clearRoomVisuals();

    const p = eng.state.player;
    yaw = p.yaw;
    px = p.x;
    pz = p.z;
    stage.setPlayer(px, pz, yaw, pitch);
    syncRoomIfNeeded();
    stage.sync(eng.state, 0, visualTime);
    if (xr.isInXr) xr.syncCamera(px, pz, yaw);

    blurActiveElement();
    lastFrameTime = performance.now();
    attemptPointerLock();
    syncPerfMini();
  }

  function goLobby(): void {
    clearInputState();
    releasePointerLock();
    game = null;
    lobby = true;
    paused = false;
    recorded = false;
    rewardOpen = false;
    pitch = 0;
    pendingYaw = 0;
    yaw = LOBBY_YAW;
    px = LOBBY_X;
    pz = LOBBY_Z;
    lastRoomIndex = -1;
    lastRoomRef = null;

    overlays.closeModals();
    overlays.hideBase();
    stage.clearRoomVisuals();
    stage.setRoom(0, ROOM_TEMPLATES[0]?.pillars ?? []);
    stage.setPlayer(px, pz, yaw, pitch);
    stage.sync(null, 0, visualTime);
    feedback.reset();
    bannerText = '';
    bannerUntil = 0;
    hud.resetTransient();
    hud.clearBoss();
    hud.setVisible(false);
    hud.setPhase('none');
    overlays.updateTitleRecord(save);
    overlays.showTitle();
    if (xr.isInXr) xr.syncCamera(px, pz, yaw);
    syncPerfMini();
    lastFrameTime = performance.now();
  }

  function pauseGame(_reason: string): void {
    if (!game || paused || lobby) return;
    const ph = game.state.phase;
    if (ph !== 'combat' && ph !== 'reward') return;
    paused = true;
    pauseStamp = performance.now();
    releasePointerLock();
    clearActionFlags();
    if (overlays.isSettingsOpen()) overlays.closeSettings();
    if (overlays.isVrSafetyOpen()) overlays.closeVrSafety();
    if (ph === 'reward') {
      overlays.showPause('奖励选择已暂停 —— 继续后请重新挑选祝福。', hud.isPerfVisible());
    } else {
      overlays.showPause(undefined, hud.isPerfVisible());
    }
    syncPerfMini();
  }

  function resumeGame(): void {
    if (!game || !paused) return;
    if (overlays.isSettingsOpen()) overlays.closeSettings();
    if (overlays.isVrSafetyOpen()) overlays.closeVrSafety();
    paused = false;
    clearActionFlags();
    lastFrameTime = performance.now();
    overlays.hidePause();
    if (rewardOpen && game.state.phase === 'reward') overlays.showReward(game.state);
    attemptPointerLock();
    syncPerfMini();
  }

  function abandonRun(): void {
    if (lobby) return;
    goLobby();
  }

  /* ---------- 12. 事件消费（音效 / 闪烁 / 震动 / 舞台动画） ---------- */

  const framePlayed = new Set<SoundName>();

  function playSfx(name: SoundName, intensity?: number): void {
    if (framePlayed.has(name)) return; // 同帧同类只播一次，避免破音
    framePlayed.add(name);
    audio.play(name, intensity === undefined ? undefined : { intensity: clamp(intensity, 0, 1) });
  }

  /**
   * 消费 engine.state.events（不修改它，核心会在下次 update 开始时清空）。
   * resetFrame=true 表示这是一个新帧的第一批事件（update 之后 / chooseUpgrade 之后）。
   */
  function consumeGameEvents(events: readonly GameEvent[], resetFrame: boolean): void {
    if (resetFrame) framePlayed.clear();
    let flash: FlashKind | null = null;
    let hitPulse = false;
    let critPulse = false;
    let hurtPulse = false;
    let blockPulse = false;
    let parryPulse = false;
    let swordQiPulse = false;
    let comboPulse = false;
    let killPulse = false;
    let deflectPulse = false;
    let finisherPulse = false;
    let finisherReadyPulse = false;
    let banner = '';
    let bannerMs = 1050;
    let dirAngle: number | null = null;
    const nowSec = performance.now() / 1000;

    for (const ev of events) {
      const snd = EVENT_SOUNDS[ev.type];
      if (ev.type === 'playerHit') {
        // playerHit.damage 是实际扣除的生命值；被完全格挡/弹反的伤害不会产生 playerHit
        if (ev.damage > 0) {
          feedback.onPlayerHurt();
          dirAngle = damageDirectionAngle(px, pz, yaw, ev.x, ev.z);
          playSfx('playerHit');
          flash = 'hurt';
          hurtPulse = true;
        }
        continue;
      }
      if (ev.type === 'block') {
        playSfx('block');
        if (flash === null || flash === 'block') flash = 'block';
        blockPulse = true;
        continue;
      }
      if (ev.type === 'parry') {
        if (!xr.isInXr) feedback.triggerHitstop(55);
        playSfx('parry');
        flash = 'parry';
        parryPulse = true;
        continue;
      }
      if (ev.type === 'hit' || ev.type === 'crit') {
        const fb = feedback.onHit(nowSec);
        hitPulse = true;
        if (!xr.isInXr) hud.pingHit(ev.type === 'crit');
        if (ev.type === 'crit') {
          critPulse = true;
          if (!xr.isInXr) feedback.triggerHitstop(32);
        }
        if (fb.tierUp) {
          playSfx('combo', fb.tier / 4);
          comboPulse = true;
          if (!banner) banner = `${fb.label} · ${fb.count} 连击`;
        }
        if (snd) playSfx(snd, clamp(0.45 + fb.count * 0.045, 0, 1));
        continue;
      }
      if (ev.type === 'enemyDeath') {
        const multi = feedback.onKill(nowSec);
        if (multi) banner = multi;
        if (!xr.isInXr) feedback.triggerHitstop(28);
        killPulse = true;
        if (snd) playSfx(snd);
        continue;
      }
      if (ev.type === 'deflect') {
        playSfx('deflect');
        if (flash === null || flash === 'block') flash = 'block';
        deflectPulse = true;
        if (!banner) {
          banner = '弹刀！绕后或攒满终结技破盾';
          bannerMs = 1500;
        }
        continue;
      }
      if (ev.type === 'finisher') {
        finisherPulse = true;
        flash = 'parry';
        if (!xr.isInXr) feedback.triggerHitstop(70);
        if (!banner) {
          banner = ev.hits > 0 ? `烈焰回旋斩 · 命中 ${ev.hits}` : '烈焰回旋斩';
          bannerMs = 1400;
        }
      } else if (ev.type === 'finisherReady') {
        finisherReadyPulse = true;
        if (!banner) {
          banner = '终结技就绪 · 下次挥砍释放烈焰回旋斩';
          bannerMs = 1500;
        }
      } else if (ev.type === 'attack' && ev.speedFactor !== undefined && ev.speedFactor >= 1.25) {
        if (!banner) {
          banner = `疾斩 ×${ev.speedFactor.toFixed(2)}`;
          bannerMs = 950;
        }
      }
      if (ev.type === 'swordQi') swordQiPulse = true;
      if (snd) {
        const attackIntensity =
          ev.type === 'attack' && ev.speedFactor !== undefined ? clamp(0.45 + (ev.speedFactor - 1) * 0.65, 0, 1) : undefined;
        playSfx(snd, attackIntensity);
      }
    }

    stage.consumeEvents(events);
    if (flash !== null) hud.flash(flash);
    hud.syncCombo(feedback.snapshot(nowSec));
    hud.showDamageDirection(dirAngle);
    if (banner) {
      bannerText = banner;
      bannerUntil = nowSec + bannerMs / 1000;
      hud.showKillBanner(banner, bannerMs);
    }

    if (xr.isInXr && prefs.haptics) {
      if (parryPulse) xr.pulse('both', 0.6, 80);
      else if (hurtPulse) xr.pulse('both', 0.5, 70);
      else if (deflectPulse) xr.pulse('right', 0.6, 50);
      else if (finisherPulse) xr.pulse('both', 0.6, 80);
      else if (finisherReadyPulse) xr.pulse('right', 0.45, 45);
      else if (blockPulse) xr.pulse('left', 0.35, 50);
      else if (swordQiPulse) xr.pulse('right', 0.55, 80);
      else if (critPulse) xr.pulse('right', 0.78, 75);
      else if (comboPulse) xr.pulse('right', 0.45, 55);
      else if (killPulse) xr.pulse('right', 0.42, 50);
      else if (hitPulse) xr.pulse('right', 0.3, 35);
    }
  }

  /* ---------- 13. 奖励 / 结算 ---------- */

  function openReward(): void {
    if (!game) return;
    rewardOpen = true;
    releasePointerLock();
    clearActionFlags();
    overlays.showReward(game.state);
    hud.setPhase('reward');
    syncPerfMini();
  }

  function pickReward(index: number): void {
    if (!game || paused || lobby) return;
    const st = game.state;
    if (st.phase !== 'reward' || !rewardOpen) return;
    if (overlays.hasModal()) return;
    const ok = game.chooseUpgrade(index);
    if (!ok) {
      overlays.unlockReward();
      return;
    }
    rewardOpen = false;
    overlays.hideReward();
    // 先清理上一房残留，再消费 chooseUpgrade 追加的 rewardChosen / heal 事件（会保留到下次 update）
    stage.clearRoomVisuals();
    consumeGameEvents(st.events, true);
    hud.setPhase(st.phase);
    // 换房后：持续按住的 block / skill 不算新按下 → 全部动作输入清零
    clearActionFlags();
    // 立刻切换到新房间主题，避免一帧旧场景
    lastRoomIndex = -1;
    lastRoomRef = null;
    syncRoomIfNeeded();
    const p = st.player;
    yaw = p.yaw;
    px = p.x;
    pz = p.z;
    stage.setPlayer(px, pz, yaw, pitch);
    if (xr.isInXr) xr.syncCamera(px, pz, yaw);
    lastFrameTime = performance.now();
    attemptPointerLock();
    syncPerfMini();
  }

  function buildResultInfo(st: RunState, victory: boolean): ResultInfo {
    const record = `历史最佳 第 ${save.bestRoom + 1} / ${st.totalRooms} 层 · 胜利 ${save.victories} 次`;
    const subtitle = victory
      ? '熔炉典狱长已被击败，回廊的余烬重归寂静。'
      : `你在第 ${st.roomIndex + 1} 层「${st.room.name}」倒下了 —— 余烬尚有余温。`;
    return {
      victory,
      title: victory ? '胜利' : '失败',
      subtitle,
      elapsed: st.stats.elapsed,
      roomIndex: st.roomIndex,
      totalRooms: st.totalRooms,
      kills: st.stats.kills,
      score: st.stats.embers,
      upgrades: st.upgrades,
      seed: st.seed,
      record,
    };
  }

  /** 每局只在首次进入 victory / defeat 时调用一次 recordRun + storeSave。 */
  function finishRun(): void {
    if (!game || recorded) return;
    recorded = true;
    const st = game.state;
    const victory = st.phase === 'victory';
    if (victory || st.phase === 'defeat') {
      try {
        save = recordRun(save, st);
      } catch {
        hud.toast('写入本局记录失败。', 3000);
      }
      if (!storeSave(save)) hud.toast('存档写入失败（浏览器本地存储不可用），本局记录不会被保存。', 3600);
    }
    releasePointerLock();
    clearInputState();
    rewardOpen = false;
    paused = false;
    hud.setPhase(st.phase);
    overlays.showResult(buildResultInfo(st, victory));
    syncPerfMini();
  }

  /* ---------- 14. 性能面板 ---------- */

  function syncPerfMini(): void {
    hud.setMiniAllowed(game !== null && !lobby && !xr.isInXr && !paused);
  }

  function togglePerf(): void {
    const next = !hud.isPerfVisible();
    hud.setPerfVisible(next);
    overlays.setPerfToggleState(next);
    syncPerfMini();
  }

  function readDrawCalls(eng: Engine): number | null {
    // Babylon 没有把 draw call 计数暴露为稳定公开字段；若运行时能读到（私有字段存在）就显示，否则退回网格数。
    const rec = eng as unknown as { _drawCalls?: unknown; instrumentation?: { drawCallsCounter?: { current?: unknown } } };
    const direct = rec._drawCalls;
    if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
    const instr = rec.instrumentation?.drawCallsCounter?.current;
    if (typeof instr === 'number' && Number.isFinite(instr)) return instr;
    return null;
  }

  /* ---------- 15. 键盘 / 鼠标 ---------- */

  function handleEscape(e: KeyboardEvent): void {
    if (overlays.isSettingsOpen()) {
      e.preventDefault();
      overlays.closeSettings();
      return;
    }
    if (overlays.isVrSafetyOpen()) {
      e.preventDefault();
      overlays.closeVrSafety();
      return;
    }
    if (lobby || !game) return;
    if (paused) {
      // 指针锁定丢失（浏览器在 Esc 时先解锁再派发 keydown）会立即自动暂停；紧随其后的同一个 Esc 不应马上恢复。
      if (performance.now() - pauseStamp < 320) return;
      e.preventDefault();
      resumeGame();
      return;
    }
    if (game.state.phase === 'combat' || game.state.phase === 'reward') {
      e.preventDefault();
      pauseGame('key');
    }
  }

  window.addEventListener('keydown', (e: KeyboardEvent) => {
    const code = e.code;
    if (code === 'KeyW' || code === 'KeyA' || code === 'KeyS' || code === 'KeyD') {
      keys.add(code);
      if (canControl()) e.preventDefault();
      return;
    }
    if (code === 'ShiftLeft' || code === 'ShiftRight') {
      if (!e.repeat && canControl()) {
        skillQueued = true; // 只在按下边沿置 true 一次，由下一个战斗帧消费
        e.preventDefault();
      }
      return;
    }
    if (code === 'KeyQ') {
      if (!e.repeat && canControl()) {
        swordQiQueued = true; // 剑气：单帧请求，由下一个战斗帧消费
        e.preventDefault();
      }
      return;
    }
    if (code === 'Escape') {
      handleEscape(e);
      return;
    }
    if (code === 'F3' || code === 'KeyP') {
      if (!isFormControl(e.target)) {
        e.preventDefault();
        togglePerf();
      }
      return;
    }
    if (code === 'Digit1' || code === 'Numpad1' || code === 'Digit2' || code === 'Numpad2' || code === 'Digit3' || code === 'Numpad3') {
      const idx = code === 'Digit1' || code === 'Numpad1' ? 0 : code === 'Digit2' || code === 'Numpad2' ? 1 : 2;
      if (game && !lobby && !paused && rewardOpen && !overlays.hasModal() && overlays.getBase() === 'reward') {
        e.preventDefault();
        overlays.requestRewardPick(idx);
      }
      return;
    }
    if (code === 'Enter' || code === 'NumpadEnter') {
      if (e.repeat) return;
      // 焦点在按钮上时交给浏览器原生 click；在表单控件（range/select/checkbox）里不劫持 Enter
      if (isNativeActivatable(e.target) || isFormControl(e.target)) return;
      if (overlays.hasModal()) return;
      if (lobby) {
        e.preventDefault();
        overlays.requestStartFromKeyboard();
        return;
      }
      if (game && !paused && (game.state.phase === 'victory' || game.state.phase === 'defeat')) {
        e.preventDefault();
        overlays.requestRetryFromKeyboard();
      }
      return;
    }
    if (code === 'Space') {
      if (!isNativeActivatable(e.target) && !isFormControl(e.target)) e.preventDefault();
    }
  });

  window.addEventListener('keyup', (e: KeyboardEvent) => {
    keys.delete(e.code);
  });

  canvas.addEventListener('mousedown', (e: MouseEvent) => {
    resumeAudio();
    if (!canControl()) return;
    if (e.button === 0) {
      leftDown = true;
      if (!pointerLocked && !expectingLock) attemptPointerLock();
    } else if (e.button === 2) {
      rightDown = true;
      e.preventDefault();
    }
  });

  window.addEventListener('mouseup', (e: MouseEvent) => {
    if (e.button === 0) leftDown = false;
    else if (e.button === 2) rightDown = false;
  });

  window.addEventListener('mousemove', (e: MouseEvent) => {
    if (!canControl()) return;
    if (!(pointerLocked || leftDown || rightDown)) return;
    const sens = MOUSE_RAD_PER_PX * settings.mouseSensitivity;
    const dx = typeof e.movementX === 'number' ? e.movementX : 0;
    const dy = typeof e.movementY === 'number' ? e.movementY : 0;
    if (dx !== 0) {
      pendingYaw = clamp(pendingYaw + dx * sens, -PENDING_YAW_CAP, PENDING_YAW_CAP);
    }
    if (dy !== 0) {
      pitch = clamp(pitch - dy * sens, -PITCH_LIMIT, PITCH_LIMIT);
    }
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === canvas;
    pointerLocked = locked;
    if (locked) {
      lockAcquired = true;
      expectingLock = false;
      return;
    }
    expectingLock = false;
    const unexpected = !intentionalUnlock && lockAcquired;
    intentionalUnlock = false;
    lockAcquired = false;
    if (unexpected) {
      clearActionFlags();
      pauseGame('pointerlock');
    }
  });

  document.addEventListener('pointerlockerror', () => {
    expectingLock = false;
    pointerLocked = false;
  });

  window.addEventListener('blur', () => {
    clearInputState();
    if (game && (game.state.phase === 'combat' || game.state.phase === 'reward')) pauseGame('blur');
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    clearInputState();
    if (game && (game.state.phase === 'combat' || game.state.phase === 'reward')) pauseGame('visibility');
  });

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    clearInputState();
    if (game && (game.state.phase === 'combat' || game.state.phase === 'reward')) pauseGame('context');
  });

  window.addEventListener('resize', () => {
    engine.resize();
  });

  /* ---------- 16. XR ---------- */

  function currentXrPhase(): XrPhase {
    if (lobby || !game) return 'lobby';
    if (paused) return 'paused';
    return game.state.phase;
  }

  function xrWalkable(x: number, z: number, radius: number): boolean {
    return game !== null && game.isWalkable(x, z, radius);
  }

  function buildXrModel(): VrPanelModel {
    if (lobby || !game) {
      return {
        phase: 'lobby',
        hp: 0,
        maxHp: 0,
        roomIndex: 0,
        roomName: '',
        totalRooms: TOTAL_ROOMS,
        enemies: 0,
        boss: null,
        score: 0,
        swordQiEnergy: 0,
        swordQiEnergyMax: PLAYER_BASE.swordQiEnergyMax,
        combo: undefined,
        killBanner: undefined,
        cards: EMPTY_CARDS,
        elapsed: 0,
        kills: 0,
        embers: 0,
        roomsCleared: 0,
        seed: 0,
        result: null,
        paused: false,
      };
    }
    const st = game.state;
    const boss = stateBoss(st);
    let cards: readonly VrRewardCard[] = EMPTY_CARDS;
    if (st.phase === 'reward' && rewardOpen && !paused) {
      cards = st.rewardOptions.map((id): VrRewardCard => {
        const def = UPGRADE_BY_ID[id];
        const stacks = st.upgrades[id] ?? 0;
        const maxStacks = def ? def.maxStacks : 2;
        const rarity = def ? def.rarity : 'common';
        return {
          id,
          name: def ? def.name : id,
          archetypeName: def ? def.archetypeName : '',
          rarity,
          rarityLabel: RARITY_LABELS[rarity],
          description: def ? def.description : '',
          stacks,
          nextStacks: Math.min(stacks + 1, maxStacks),
          maxStacks,
        };
      });
    }
    return {
      phase: paused ? 'paused' : st.phase,
      hp: st.player.hp,
      maxHp: st.player.maxHp,
      roomIndex: st.roomIndex,
      roomName: st.room.name,
      totalRooms: st.totalRooms,
      enemies: st.enemies.length,
      boss: boss ? { name: boss.name || ENEMY_NAMES[boss.kind], hp: boss.hp, maxHp: boss.maxHp } : null,
      score: st.stats.embers,
      swordQiEnergy: st.player.swordQiEnergy,
      swordQiEnergyMax: st.player.swordQiEnergyMax,
      finisher: { charge: st.player.finisherCharge, max: st.player.finisherMax, ready: st.player.finisherReady },
      combo: feedback.snapshot(performance.now() / 1000),
      killBanner: bannerText,
      cards,
      elapsed: st.stats.elapsed,
      kills: st.stats.kills,
      embers: st.stats.embers,
      roomsCleared: st.stats.roomsCleared,
      seed: Number.parseInt(st.seed, 10) || 0,
      result: st.phase === 'victory' ? 'victory' : st.phase === 'defeat' ? 'defeat' : null,
      paused,
    };
  }

  function stateBoss(st: RunState): RunState['enemies'][number] | null {
    return findBoss(st);
  }

  /** XR 内的状态分发：lobby / paused / reward / victory|defeat 下右手扳机不做攻击。 */
  function dispatchXr(f: XrFrameInput): void {
    if (!xr.isInXr) return;
    if (lobby) {
      if (f.triggerEdge) {
        resumeAudio();
        audio.play('uiClick');
        startRun(nextSeed());
      }
      return;
    }
    if (!game) return;
    const st = game.state;
    if (paused) {
      if (f.triggerEdge || f.pauseEdge) resumeGame();
      return;
    }
    if (f.pauseEdge) {
      pauseGame('xr');
      return;
    }
    if (st.phase === 'reward' && rewardOpen) {
      return; // 悬停与选择在面板更新时处理（需要射线命中卡牌）
    }
    if (st.phase === 'victory' || st.phase === 'defeat') {
      if (f.triggerEdge && recorded) {
        resumeAudio();
        startRun(nextSeed());
      }
      return;
    }
    if (st.phase === 'combat') {
      if (f.snapDir !== 0) {
        const rad = (save.settings.snapTurnDeg * Math.PI) / 180;
        game.setYaw(st.player.yaw + f.snapDir * rad);
        yaw = game.state.player.yaw;
      }
      if (f.skillEdge) skillQueued = true;
      // 扳机按下立即释放 X 型双剑气（无需再按住扳机挥舞）
      if (f.triggerEdge) swordQiQueued = true;
      // meleeSwingEdge 只开启一次延迟结算窗口，由主循环在剑刃扫过之后统一判定。
      if (f.teleportRelease) {
        if (f.teleportValid && save.settings.teleportEnabled && game.isWalkable(f.teleportX, f.teleportZ, 0.35)) {
          // CORE_API：VR 传送由渲染层校验落点后写 player.x/z（核心没有单独的 teleport 方法）
          game.state.player.x = f.teleportX;
          game.state.player.z = f.teleportZ;
          px = f.teleportX;
          pz = f.teleportZ;
          // 瞬移后上一位置的剑刃样本不再属于当前挥砍：丢弃该帧近战边沿，避免“人已落地、剑还在旧位置命中”。
          f.meleeSwingEdge = false;
          audio.play('uiClick');
        }
      }
    }
  }

  xr.onControllersChanged = () => {
    if (!xr.isInXr) return;
    stage.attachXrWeapons(xr.getControllerNode('left'), xr.getControllerNode('right'));
  };

  xr.onStateChanged = (inXrNow: boolean) => {
    xrLog('state changed', inXrNow ? 'in-xr' : 'not-in-xr');
    xrFirstFrameLogged = false;
    // 进入/退出 XR 时，渲染循环的驱动源在 window.rAF 与 XRSession.requestAnimationFrame 之间切换，
    // 两侧时间戳基准不同（XR 侧还可能出现首帧时间戳为空/跳跃）：统一重置帧时钟与性能累计，
    // 避免切换后的第一帧 dt 或 FPS 读数异常。
    lastFrameTime = performance.now();
    perfLast = performance.now();
    perfFrames = 0;
    perfAccum = 0;
    stage.setXrMode(inXrNow);
    vrPanel.setVisible(inXrNow);
    clearInputState();
    pendingYaw = 0;
    if (inXrNow) {
      // 会话开始：程序化剑/盾挂到右/左手控制器
      stage.attachXrWeapons(xr.getControllerNode('left'), xr.getControllerNode('right'));
      return;
    }
    // 退出会话：恢复桌面相机 rig / 武器挂回相机，并让 DOM 覆盖层与当前状态一致
    stage.attachDesktopWeapons();
    if (lobby) {
      overlays.showTitle();
    } else if (game) {
      if (paused) {
        overlays.showPause(undefined, hud.isPerfVisible());
      } else if (rewardOpen && game.state.phase === 'reward') {
        overlays.showReward(game.state);
      } else if (game.state.phase === 'victory' || game.state.phase === 'defeat') {
        overlays.showResult(buildResultInfo(game.state, game.state.phase === 'victory'));
      } else {
        overlays.hideBase();
      }
    }
    syncPerfMini();
  };

  async function initXrAsync(): Promise<void> {
    overlays.setXrStatus('正在检测 VR 支持…', 'checking');
    const supported = await xr.checkSupport();
    xrLog('immersive-vr supported:', supported);
    if (xr.isInXr) return;
    if (!supported) {
      overlays.setXrStatus('当前设备未检测到 VR（桌面预览模式）', 'unsupported');
      return;
    }
    const floorMesh = scene.getMeshByName('arena-floor');
    if (!(floorMesh instanceof AbstractMesh)) {
      overlays.setXrStatus('已检测到 VR，但场景地面尚未就绪，无法初始化 WebXR。', 'error');
      return;
    }
    const ok = await xr.init(scene, floorMesh);
    xrLog('WebXRDefaultExperience init:', ok, ok ? '' : (xr.lastError ?? '未知原因'));
    if (xr.isInXr) return;
    if (!ok) {
      overlays.setXrStatus(`已检测到 VR，但 WebXR 初始化失败：${xr.lastError ?? '未知原因'}`, 'error');
      return;
    }
    overlays.setXrStatus('已检测到 VR 设备（immersive-vr 可用）—— 点击「进入 VR」开始。', 'supported');
  }

  /* ---------- 17. 输入采集 ---------- */

  function gatherInput(
    dt: number,
    xf: XrFrameInput | null,
    melee: boolean,
    bladeSamples: readonly BladeContact[],
    bladeSpeed: number,
  ): InputState {
    let mx = 0;
    let mz = 0;
    if (!xr.isInXr) {
      if (keys.has('KeyW')) mz += 1;
      if (keys.has('KeyS')) mz -= 1;
      if (keys.has('KeyD')) mx += 1;
      if (keys.has('KeyA')) mx -= 1;
      if (mx !== 0 && mz !== 0) {
        mx *= Math.SQRT1_2;
        mz *= Math.SQRT1_2;
      }
    } else if (xf) {
      // VR 左摇杆：连续平面移动（前后 + 左右横移），相对角色朝向；碰撞/格挡减速由核心统一处理。
      mx = xf.moveX;
      mz = xf.moveZ;
    }
    let turn = 0;
    if (dt > 0.0001 && pendingYaw !== 0) {
      let wanted = pendingYaw / dt;
      if (wanted > MAX_TURN_RATE) wanted = MAX_TURN_RATE;
      else if (wanted < -MAX_TURN_RATE) wanted = -MAX_TURN_RATE;
      pendingYaw -= wanted * dt;
      if (Math.abs(pendingYaw) < 1e-5) pendingYaw = 0;
      turn = wanted;
    }
    // VR 普通攻击由右手挥舞边沿触发（不再按住扳机连发）；桌面端保留鼠标左键按住。
    const attack = xr.isInXr ? melee : leftDown;
    const block = xr.isInXr ? xf !== null && xf.blockHeld : rightDown;
    const skill = skillQueued;
    skillQueued = false;
    const swordQi = swordQiQueued;
    swordQiQueued = false;

    const input: InputState = { moveX: mx, moveZ: mz, turn, attack, block, skill, swordQi };
    if (melee && xr.isInXr) {
      // VR 普攻只认真实剑刃扫掠轨迹；即使取不到样本也传空轨迹（挥空），不回退到自动索敌。
      input.meleeSweep = bladeSamples;
      input.meleeSpeed = bladeSpeed;
    }
    if (attack && xr.isInXr && xr.getAimRay(aimOrigin, aimDir)) {
      // 右手控制器前向在 XZ 平面投影；几乎垂直时为 0 → 不设置，让核心使用玩家朝向
      const len = Math.hypot(aimDir.x, aimDir.z);
      if (len > 0.05) {
        input.attackDirX = aimDir.x / len;
        input.attackDirZ = aimDir.z / len;
      }
    }
    return input;
  }

  /* ---------- 18. 主循环 ---------- */

  /**
   * 唯一主循环，由 engine.runRenderLoop(frame) 驱动（不再自行调用 window.requestAnimationFrame）：
   *  - 桌面窗口模式：engine._renderLoop 用 window.requestAnimationFrame 排下一帧，在 beginFrame/endFrame 之间
   *    调用 _renderFrame() → 本函数；
   *  - 沉浸式 XR：Babylon 的 WebXRSessionManager.runXRRenderLoop() 把 engine.customAnimationFrameRequester
   *    换成 XRSession.requestAnimationFrame，并在每个 XR frame 里调用 engine._renderLoop() → 本函数，
   *    期间 engine 负责绑定 XR framebuffer。若主循环不是注册在 engine 上，engine._activeRenderLoops 为空，
   *    runXRRenderLoop 的首次 _renderLoop() 之后不会再向 XRSession 请求下一帧，状态会永远停在 ENTERING_XR。
   * runRenderLoop 的回调不接收时间戳参数（AbstractEngine._renderFrame: renderFunction()），故这里统一取 performance.now()。
   */
  function frame(): void {
    if (renderFailed) return;
    const now = performance.now();
    const rawElapsed = Math.max(0, (now - lastFrameTime) / 1000);
    lastFrameTime = now;
    const dt = Math.min(0.05, rawElapsed);
    visualTime += dt;
    const nowSec = performance.now() / 1000;
    feedback.tick(nowSec, dt);
    if (bannerText && nowSec > bannerUntil) bannerText = '';

    // XR 输入轮询（仅沉浸会话中）
    let xf: XrFrameInput | null = null;
    if (xr.isInXr) {
      xf = xr.poll(dt, currentXrPhase(), yaw, px, pz, save.settings.teleportEnabled, save.settings.seatedMode, xrWalkable);
      dispatchXr(xf);
      if (!xrFirstFrameLogged) {
        xrFirstFrameLogged = true;
        xrLog('first in-xr frame processed', `${Math.round(rawElapsed * 1000)}ms`);
      }
    }

    let state: RunState | null = null;
    let consumed = false;

    if (game) {
      state = game.state;
      if (!paused && !overlays.hasModal() && state.phase === 'combat') {
        // 每帧记录实体剑刃线段（世界坐标与战斗坐标一致），并在挥舞边沿后短延迟结算整段轨迹（VR 无冷却）。
        const nowSec = performance.now() / 1000;
        vrMeleeAttack = false;
        vrMeleeSweep = [];
        vrMeleeSpeed = 0;
        if (xr.isInXr && xf !== null) {
          const contact = stage.getSwordBladeContact();
          bladeRecorder.push(nowSec, contact ? { t: nowSec, ...contact } : null);
          if (xf.meleeSwingEdge) {
            // 无冷却连挥时最多缓存 2 次待结算挥砍，快速二连挥不会被前一刀窗口吞掉。
            if (pendingVrSwings.length >= 2) pendingVrSwings.shift();
            pendingVrSwings.push({ startedAt: nowSec, speed: xf.meleeSwingSpeed });
          }
          while (pendingVrSwings.length > 0) {
            const head = pendingVrSwings[0];
            if (!head || nowSec - head.startedAt < VR_MELEE_SETTLE_DELAY) break;
            pendingVrSwings.shift();
            vrMeleeSweep = vrMeleeSweep.concat(bladeRecorder.since(head.startedAt - VR_BLADE_PRE_WINDOW));
            vrMeleeSpeed = Math.max(vrMeleeSpeed, head.speed);
            vrMeleeAttack = true;
          }
        } else {
          bladeRecorder.reset();
          pendingVrSwings.length = 0;
        }
        const input = gatherInput(dt, xf, vrMeleeAttack, vrMeleeSweep, vrMeleeSpeed);
        // 命中顿帧只放慢核心战斗判定；视觉与相机仍按真实 dt 推进（VR 中关闭顿帧以保舒适）
        game.update(xr.isInXr ? dt : dt * feedback.timeScale(), input);
        // 立刻消费本帧事件（此时 state.events 尚未被清空）
        consumeGameEvents(state.events, true);
        consumed = true;
        // game.update 可能把 phase 从 combat 改为 reward / victory / defeat；用更宽的类型接收避免 TS 的旧收窄
        const phaseAfterUpdate: GamePhase = game.state.phase;
        if (phaseAfterUpdate === 'reward' && !rewardOpen) openReward();
      }

      const p = state.player;
      yaw = p.yaw;
      px = p.x;
      pz = p.z;

      if (state.phase === 'reward' && !rewardOpen && !paused) {
        // 例如通过调试接口 killAll() 在帧外清房：补消费事件并打开奖励界面
        if (!consumed) consumeGameEvents(state.events, true);
        openReward();
      }

      if (state.phase === 'victory' || state.phase === 'defeat') {
        if (!recorded) {
          if (!consumed) consumeGameEvents(state.events, true);
          finishRun();
        }
      }

      syncRoomIfNeeded();
      stage.setPlayer(px, pz, yaw, pitch);
      stage.sync(state, dt, visualTime);
      hud.setPhase(state.phase);
      hud.sync(state, now, state.phase === 'combat' ? findBoss(state) : null);
      if (state.phase === 'combat') {
        const p = state.player;
        hud.syncCombo(feedback.snapshot(nowSec));
        const qiReady = p.swordQiEnergy >= p.swordQiEnergyMax;
        if (qiReady && !qiWasReady) {
          hud.pingReady('qi');
          audio.play('ready', { intensity: 0.8 });
        }
        qiWasReady = qiReady;
        const dashCooling = p.skillCooldown > 0.001;
        if (dashWasCooling && !dashCooling) hud.pingReady('dash');
        dashWasCooling = dashCooling;
        if (p.finisherReady && !finisherWasReady) hud.pingReady('finisher');
        finisherWasReady = p.finisherReady;
        const low = p.hp > 0 && p.hp / p.maxHp < 0.3;
        hud.setLowHp(low);
        if (low && visualTime - heartbeatAt >= 1.2) {
          heartbeatAt = visualTime;
          audio.play('lowHp', { intensity: 0.7 });
        }
      } else {
        qiWasReady = false;
        dashWasCooling = false;
        finisherWasReady = false;
        hud.setLowHp(false);
      }
    } else {
      // 大厅：没有 engine，只展示空竞技场 + 余烬
      stage.setPlayer(px, pz, yaw, pitch);
      stage.sync(null, dt, visualTime);
      hud.setLowHp(false);
    }

    if (xr.isInXr) {
      xr.syncCamera(px, pz, yaw);
      const model = buildXrModel();
      vrPanel.update(model, now, false);
      let hover = -1;
      if (game && !lobby && !paused && rewardOpen && overlays.getBase() === 'reward' && game.state.phase === 'reward') {
        if (xr.getAimRay(aimOrigin, aimDir)) hover = vrPanel.pickCard(aimOrigin, aimDir);
      }
      vrPanel.setHover(hover, now, model);
      if (xf && xf.triggerEdge && hover >= 0) overlays.requestRewardPick(hover);
    }

    hud.tick(dt);
    syncPerfMiniThrottled(dt);

    // 性能统计：约 4Hz 更新一次（不在每帧读取/写入性能面板）
    perfFrames += 1;
    perfAccum += rawElapsed;
    if (now - perfLast >= PERF_INTERVAL_MS) {
      const eps = Math.max(perfAccum, 1e-4);
      fpsSmooth = perfFrames / eps;
      frameMsSmooth = (eps / perfFrames) * 1000;
      perfLast = now;
      perfFrames = 0;
      perfAccum = 0;
      const dc = readDrawCalls(engine);
      hud.updatePerf(fpsSmooth, frameMsSmooth, dc, stage.meshCount(), game ? game.state.projectiles.length : 0, xr.isInXr ? 'xr' : 'desktop');
    }

    try {
      scene.render();
    } catch (err) {
      renderFailed = true;
      // 停止 engine 的渲染循环（桌面会取消 window.rAF；XR 中会取消 XRSession 的下一帧请求）
      engine.stopRenderLoop(frame);
      // eslint-disable-next-line no-console
      console.error('[ember] render failed', err);
      const detail = err instanceof Error ? err.message : String(err);
      if (xr.isInXr) {
        // XR 中渲染异常：提示玩家并尝试退出会话以恢复桌面界面；不用桌面错误页盖住正在退出的 XR 会话
        hud.toast(`渲染过程中发生错误（${detail}），正在退出 VR，请刷新页面重试。`, 7000);
        void xr.exit();
        return;
      }
      if (app) showFatalError(app, '渲染过程中发生错误', `3D 画面渲染失败（${detail}）。请刷新页面重试。`);
    }
  }

  let miniSyncAccum = 0;
  function syncPerfMiniThrottled(_dt: number): void {
    miniSyncAccum += 1;
    if (miniSyncAccum < 30) return;
    miniSyncAccum = 0;
    syncPerfMini();
  }

  /* ---------- 19. 调试验收钩子 window.__emberDebug ---------- */

  function installDebugApi(): void {
    const api: EmberDebugApi = {
      snapshot: (): EmberDebugSnapshot => {
        if (game && !lobby) {
          const st = game.state;
          return {
            phase: st.phase,
            roomIndex: st.roomIndex,
            hp: st.player.hp,
            maxHp: st.player.maxHp,
            rewardOptions: st.rewardOptions.slice(),
            enemies: st.enemies.length,
            score: st.stats.embers,
            seed: st.seed,
            x: st.player.x,
            z: st.player.z,
            yaw: st.player.yaw,
            upgrades: { ...st.upgrades },
            fps: Math.round(fpsSmooth * 10) / 10,
            paused,
            isXR: xr.isInXr,
            ...(debugEnabled ? { targets: st.enemies.map((e) => ({ x: e.x, z: e.z, isBoss: e.isBoss })) } : {}),
          };
        }
        return {
          phase: 'lobby',
          roomIndex: 0,
          hp: 0,
          maxHp: 0,
          rewardOptions: [],
          enemies: 0,
          score: 0,
          seed: lastSeed,
          x: px,
          z: pz,
          yaw,
          upgrades: {},
          fps: Math.round(fpsSmooth * 10) / 10,
          paused: false,
          isXR: xr.isInXr,
        };
      },
    };
    if (debugEnabled) {
      api.killAll = (): boolean => {
        if (!game || lobby || game.state.phase !== 'combat') return false;
        game.debugKillAllEnemies();
        return true;
      };
      api.setHp = (hp: number): boolean => {
        if (!game || lobby) return false;
        if (typeof hp !== 'number' || !Number.isFinite(hp)) return false;
        game.debugSetPlayerHp(hp);
        return true;
      };
      api.skipToRoom = (index: number): boolean => {
        if (!game || lobby || game.state.phase !== 'combat') return false;
        if (!Number.isInteger(index) || index < 0 || index >= game.state.totalRooms) return false;
        game.debugSkipToRoom(index);
        // 立刻把舞台切到新房间（旧房间的敌人/弹丸/飘字全部清理）
        lastRoomIndex = -1;
        lastRoomRef = null;
        stage.clearRoomVisuals();
        syncRoomIfNeeded();
        const p = game.state.player;
        yaw = p.yaw;
        px = p.x;
        pz = p.z;
        pitch = 0;
        pendingYaw = 0;
        stage.setPlayer(px, pz, yaw, pitch);
        if (xr.isInXr) xr.syncCamera(px, pz, yaw);
        return true;
      };
      api.invincible = (enabled: boolean): boolean => {
        if (!game || lobby) return false;
        game.debugSetInvincible(enabled === true);
        return true;
      };
      api.setYaw = (value: number): boolean => {
        if (!game || lobby || !Number.isFinite(value)) return false;
        game.state.player.yaw = value;
        yaw = value;
        pendingYaw = 0;
        return true;
      };
    }
    window.__emberDebug = api;
  }

  /* ---------- 20. 初始状态 + 启动循环 ---------- */
  installDebugApi();
  goLobby();
  void initXrAsync();
  lastFrameTime = performance.now();
  perfLast = performance.now();
  // 唯一主循环交给 engine：桌面由 engine 内部的 window.requestAnimationFrame 驱动；
  // 进入 XR 后 Babylon 会改用 XRSession.requestAnimationFrame 并继续调用同一个 frame 回调。
  engine.runRenderLoop(frame);
  hideBootLoader();
  xrLog('boot ok, engine.runRenderLoop(frame) started');
}

try {
  boot();
} catch (err) {
  const app = document.getElementById('app');
  const message = err instanceof Error ? `${err.message}` : String(err);
  if (app) {
    showFatalError(app, '《余烬回廊》启动失败', `初始化过程中发生错误：${message}。请刷新页面重试，或更换支持 WebGL 的浏览器。`);
  }
  // eslint-disable-next-line no-console
  console.error('[ember] boot failed', err);
}
