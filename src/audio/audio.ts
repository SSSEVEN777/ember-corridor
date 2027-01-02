/**
 * 用法：`const audio = new AudioManager();` 在点击/按键等用户手势里 `await audio.resume()`，之后调用 `audio.play('hit', { pan: 0.2 })`。
 * 全部音效由 Web Audio 实时合成，无外部资源；AudioContext 缺失、未激活或被拒绝时静默降级，`dispose()` 后再次 `resume()` 可重建。
 */

/** 全部可用音效名；顺序与 `SoundName` 联合类型一致。 */
export const SOUND_NAMES = Object.freeze([
  'attack',
  'hit',
  'crit',
  'enemyDeath',
  'playerHit',
  'block',
  'parry',
  'enemyShoot',
  'bossPhase',
  'roomClear',
  'reward',
  'pickup',
  'victory',
  'defeat',
  'skill',
  'swordQi',
  'deflect',
  'finisher',
  'finisherReady',
  'uiClick',
  'combo',
  'ready',
  'lowHp',
] as const);

export type SoundName = (typeof SOUND_NAMES)[number];

export interface PlayOptions {
  /** 声像位置：-1（左）.. 1（右），默认居中；浏览器不支持 StereoPannerNode 时忽略。 */
  pan?: number;
  /** 力度 0..1，默认 1；轻微调整响度与音高重心。 */
  intensity?: number;
}

type AudioContextConstructor = new () => AudioContext;

interface AudioScope {
  AudioContext?: unknown;
  webkitAudioContext?: unknown;
}

interface Voice {
  readonly nodes: Set<AudioNode>;
  readonly sources: Set<AudioScheduledSourceNode>;
  active: boolean;
}

interface FilterOptions {
  type: BiquadFilterType;
  frequency: number;
  endFrequency?: number;
  q?: number;
}

interface ToneOptions {
  type: OscillatorType;
  frequency: number;
  endFrequency?: number;
  /** 相对本次音效起点的延迟（秒），默认 0。 */
  at?: number;
  duration: number;
  gain: number;
  attack?: number;
  /** 起音后维持峰值的时间（秒）；省略则从峰值直接指数衰减。 */
  hold?: number;
  detune?: number;
  /** 大于 0 时串入 WaveShaperNode 做软削波；节点不可用时自动跳过。 */
  drive?: number;
  filter?: FilterOptions;
}

interface NoiseOptions {
  at?: number;
  duration: number;
  gain: number;
  attack?: number;
  hold?: number;
  playbackRate?: number;
  filter?: FilterOptions;
}

const MAX_ACTIVE_SOUNDS = 16;
const DEFAULT_VOLUME = 0.8;
const START_LOOKAHEAD = 0.006;
const SILENCE = 0.0001;
const NOISE_SECONDS = 1;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function disconnectQuietly(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    // 已断开。
  }
}

/** 仅 running 或缺少 state 字段（兼容精简实现）时允许排程；suspended/closed/interrupted 均阻止。 */
function canPlayContext(ctx: AudioContext): boolean {
  const state: unknown = ctx.state;
  return state === 'running' || state === undefined || state === null;
}

function resolveAudioContextConstructor(): AudioContextConstructor | null {
  const scope: AudioScope | null =
    typeof window !== 'undefined'
      ? (window as unknown as AudioScope)
      : typeof globalThis !== 'undefined'
        ? (globalThis as unknown as AudioScope)
        : null;
  if (!scope) return null;
  if (typeof scope.AudioContext === 'function') {
    return scope.AudioContext as unknown as AudioContextConstructor;
  }
  if (typeof scope.webkitAudioContext === 'function') {
    return scope.webkitAudioContext as unknown as AudioContextConstructor;
  }
  return null;
}

function createPanner(ctx: AudioContext, pan: number | undefined): StereoPannerNode | null {
  if (pan === undefined || !Number.isFinite(pan)) return null;
  if (typeof ctx.createStereoPanner !== 'function') return null;
  try {
    const panner = ctx.createStereoPanner();
    panner.pan.value = clamp(pan, -1, 1);
    return panner;
  } catch {
    return null;
  }
}

/**
 * 单个音效的合成上下文：所有时间点相对本次播放起点，节点与声源自动登记到 voice 以便统一回收。
 */
class VoiceBuilder {
  private readonly ctx: AudioContext;
  private readonly out: AudioNode;
  private readonly getNoise: () => AudioBuffer | null;
  private readonly nodes: Set<AudioNode>;
  private readonly sources: Set<AudioScheduledSourceNode>;
  private readonly startTime: number;
  private readonly pitchScale: number;
  private readonly gainScale: number;
  private latestSource: AudioScheduledSourceNode | null = null;
  private latestEnd = 0;

  constructor(
    ctx: AudioContext,
    out: AudioNode,
    intensity: number,
    getNoise: () => AudioBuffer | null,
    nodes: Set<AudioNode>,
    sources: Set<AudioScheduledSourceNode>,
  ) {
    const strength = Number.isFinite(intensity) ? clamp(intensity, 0, 1) : 1;
    this.ctx = ctx;
    this.out = out;
    this.getNoise = getNoise;
    this.nodes = nodes;
    this.sources = sources;
    this.startTime = (Number.isFinite(ctx.currentTime) ? Math.max(0, ctx.currentTime) : 0) + START_LOOKAHEAD;
    this.pitchScale = 0.94 + strength * 0.16;
    this.gainScale = 0.55 + strength * 0.45;
  }

  /** 把清理回调挂到最晚结束的声源上；没有任何声源时返回 false。 */
  finalize(onEnded: () => void): boolean {
    if (!this.latestSource) return false;
    this.latestSource.onended = onEnded;
    return true;
  }

  tone(options: ToneOptions): void {
    const start = this.startTime + Math.max(0, options.at ?? 0);
    const end = start + Math.max(0.02, options.duration);

    const osc = this.ctx.createOscillator();
    this.nodes.add(osc);
    osc.type = options.type;
    const from = Math.max(20, options.frequency * this.pitchScale);
    osc.frequency.value = from;
    osc.frequency.setValueAtTime(from, start);
    if (options.endFrequency !== undefined && options.endFrequency !== options.frequency) {
      const to = Math.max(20, options.endFrequency * this.pitchScale);
      osc.frequency.exponentialRampToValueAtTime(to, end);
    }
    if (options.detune !== undefined) osc.detune.value = options.detune;

    let chain: AudioNode = osc;
    if (options.filter) {
      const filter = this.buildFilter(options.filter, start, end);
      chain.connect(filter);
      chain = filter;
    }
    if (options.drive !== undefined) {
      let shaper: WaveShaperNode | null = null;
      try {
        shaper = this.buildDrive(options.drive);
      } catch {
        shaper = null;
      }
      if (shaper) {
        chain.connect(shaper);
        chain = shaper;
      }
    }

    const env = this.createGain();
    chain.connect(env);
    env.connect(this.out);
    this.shapeEnvelope(env.gain, start, end, options.gain, options.attack, options.hold);
    this.scheduleSource(osc, start, end);
  }

  noise(options: NoiseOptions): void {
    const buffer = this.getNoise();
    if (!buffer) return;
    const start = this.startTime + Math.max(0, options.at ?? 0);
    const end = start + Math.max(0.02, options.duration);

    const source = this.ctx.createBufferSource();
    this.nodes.add(source);
    source.buffer = buffer;
    source.loop = true;
    const rate =
      options.playbackRate !== undefined && Number.isFinite(options.playbackRate)
        ? clamp(options.playbackRate, 0.25, 4)
        : 1;
    source.playbackRate.value = rate;

    let chain: AudioNode = source;
    if (options.filter) {
      const filter = this.buildFilter(options.filter, start, end);
      chain.connect(filter);
      chain = filter;
    }

    const env = this.createGain();
    chain.connect(env);
    env.connect(this.out);
    this.shapeEnvelope(env.gain, start, end, options.gain, options.attack, options.hold);
    this.scheduleSource(source, start, end);
  }

  private createGain(): GainNode {
    const gain = this.ctx.createGain();
    this.nodes.add(gain);
    gain.gain.value = SILENCE;
    return gain;
  }

  private buildFilter(options: FilterOptions, start: number, end: number): BiquadFilterNode {
    const filter = this.ctx.createBiquadFilter();
    this.nodes.add(filter);
    filter.type = options.type;
    const from = Math.max(20, options.frequency * this.pitchScale);
    filter.frequency.value = from;
    filter.frequency.setValueAtTime(from, start);
    if (options.endFrequency !== undefined && options.endFrequency !== options.frequency) {
      const to = Math.max(20, options.endFrequency * this.pitchScale);
      filter.frequency.exponentialRampToValueAtTime(to, end);
    }
    filter.Q.value = options.q ?? 1;
    return filter;
  }

  private buildDrive(drive: number): WaveShaperNode {
    const shaper = this.ctx.createWaveShaper();
    this.nodes.add(shaper);
    const samples = 1024;
    const curve = new Float32Array(samples);
    const amount = Math.max(0.1, drive) * 4;
    for (let i = 0; i < samples; i += 1) {
      const x = (i / (samples - 1)) * 2 - 1;
      curve[i] = Math.tanh(amount * x);
    }
    shaper.curve = curve;
    shaper.oversample = '2x';
    return shaper;
  }

  private shapeEnvelope(
    param: AudioParam,
    start: number,
    end: number,
    peakGain: number,
    attackSeconds: number | undefined,
    holdSeconds: number | undefined,
  ): void {
    const peak = Math.max(0.0002, peakGain * this.gainScale);
    const duration = Math.max(0.01, end - start);
    const attack = clamp(attackSeconds ?? 0.004, 0.002, Math.max(0.002, duration * 0.5));
    const peakTime = start + attack;
    const hold = clamp(holdSeconds ?? 0, 0, Math.max(0, end - peakTime - 0.004));

    param.setValueAtTime(SILENCE, start);
    param.linearRampToValueAtTime(peak, peakTime);
    if (hold > 0) {
      param.setValueAtTime(peak, peakTime + hold);
      param.exponentialRampToValueAtTime(SILENCE, end);
    } else if (end > peakTime + 0.003) {
      param.exponentialRampToValueAtTime(SILENCE, end);
    } else {
      param.setValueAtTime(SILENCE, end);
    }
  }

  private scheduleSource(source: AudioScheduledSourceNode, start: number, end: number): void {
    this.sources.add(source);
    source.start(start);
    source.stop(end);
    if (end >= this.latestEnd) {
      this.latestEnd = end;
      this.latestSource = source;
    }
  }
}

// ---------- 事件配方（相对起点秒；均含 base lookahead 后仍低于 0.6s，胜利/失败不超过 1.5s） ----------

function synthAttack(v: VoiceBuilder): void {
  // 短促风声：带通噪声下滑 + 低切锯齿刀身 + 轻微上扬气流
  v.noise({
    duration: 0.21,
    gain: 0.26,
    attack: 0.05,
    playbackRate: 1.15,
    filter: { type: 'bandpass', frequency: 1900, endFrequency: 360, q: 1.15 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 230,
    endFrequency: 72,
    duration: 0.16,
    gain: 0.075,
    attack: 0.012,
    filter: { type: 'lowpass', frequency: 1300, endFrequency: 500, q: 0.7 },
  });
  v.noise({
    at: 0.02,
    duration: 0.12,
    gain: 0.08,
    attack: 0.03,
    playbackRate: 0.8,
    filter: { type: 'highpass', frequency: 900, endFrequency: 2200, q: 0.6 },
  });
}

function synthHit(v: VoiceBuilder): void {
  // 低沉冲击 + 金属短 ping
  v.tone({ type: 'sine', frequency: 155, endFrequency: 52, duration: 0.2, gain: 0.44, attack: 0.004 });
  v.tone({ type: 'triangle', frequency: 98, endFrequency: 46, duration: 0.13, gain: 0.16, attack: 0.004 });
  v.tone({ type: 'triangle', frequency: 1318.5, endFrequency: 1244.5, duration: 0.075, gain: 0.07, attack: 0.002 });
  v.tone({ type: 'sine', frequency: 1975.5, duration: 0.045, gain: 0.035, attack: 0.002 });
  v.noise({ duration: 0.035, gain: 0.07, attack: 0.001, filter: { type: 'bandpass', frequency: 1900, q: 0.9 } });
}

function synthCrit(v: VoiceBuilder): void {
  // 更亮、更高的双音重击
  v.tone({ type: 'triangle', frequency: 1318.5, endFrequency: 1568, duration: 0.2, gain: 0.15, attack: 0.002 });
  v.tone({ type: 'sine', frequency: 2637, endFrequency: 3136, duration: 0.11, gain: 0.035, attack: 0.002 });
  v.tone({ type: 'triangle', frequency: 1975.5, endFrequency: 2093, at: 0.055, duration: 0.22, gain: 0.14, attack: 0.002 });
  v.tone({ type: 'sine', frequency: 3951, at: 0.055, duration: 0.12, gain: 0.03, attack: 0.002 });
  v.tone({ type: 'triangle', frequency: 165, endFrequency: 75, duration: 0.1, gain: 0.11, attack: 0.003 });
  v.noise({ duration: 0.075, gain: 0.065, attack: 0.004, filter: { type: 'highpass', frequency: 2400, q: 0.7 } });
}

function synthEnemyDeath(v: VoiceBuilder): void {
  // 下行锯齿与三角波 + 低通散开的噪声“噗”
  v.tone({
    type: 'sawtooth',
    frequency: 310,
    endFrequency: 46,
    duration: 0.35,
    gain: 0.15,
    attack: 0.008,
    hold: 0.03,
    filter: { type: 'lowpass', frequency: 1000, endFrequency: 280, q: 0.9 },
  });
  v.tone({ type: 'triangle', frequency: 185, endFrequency: 40, duration: 0.31, gain: 0.13, attack: 0.008 });
  v.noise({
    duration: 0.37,
    gain: 0.22,
    attack: 0.012,
    playbackRate: 0.85,
    filter: { type: 'lowpass', frequency: 1900, endFrequency: 180, q: 0.9 },
  });
  v.noise({
    at: 0.03,
    duration: 0.2,
    gain: 0.075,
    attack: 0.01,
    playbackRate: 0.65,
    filter: { type: 'bandpass', frequency: 850, endFrequency: 180, q: 1.1 },
  });
}

function synthPlayerHit(v: VoiceBuilder): void {
  // 低频 thud + 短失真（带通/低通后软削波）+ 闷噪
  v.tone({ type: 'sine', frequency: 112, endFrequency: 42, duration: 0.31, gain: 0.42, attack: 0.003 });
  v.tone({
    type: 'sawtooth',
    frequency: 150,
    endFrequency: 55,
    duration: 0.19,
    gain: 0.13,
    attack: 0.002,
    drive: 2.6,
    filter: { type: 'lowpass', frequency: 950, endFrequency: 420, q: 0.7 },
  });
  v.noise({
    duration: 0.12,
    gain: 0.12,
    attack: 0.004,
    playbackRate: 0.7,
    filter: { type: 'lowpass', frequency: 720, endFrequency: 260, q: 0.7 },
  });
  v.tone({
    type: 'square',
    frequency: 74,
    endFrequency: 48,
    at: 0.035,
    duration: 0.14,
    gain: 0.06,
    attack: 0.004,
    filter: { type: 'lowpass', frequency: 340, q: 0.8 },
  });
}

function synthBlock(v: VoiceBuilder): void {
  // 闷响 thump + 短促高频边缘
  v.tone({
    type: 'triangle',
    frequency: 165,
    endFrequency: 78,
    duration: 0.15,
    gain: 0.32,
    attack: 0.003,
    filter: { type: 'lowpass', frequency: 750, q: 0.8 },
  });
  v.tone({ type: 'sine', frequency: 92, endFrequency: 60, duration: 0.13, gain: 0.18, attack: 0.003 });
  v.noise({
    duration: 0.055,
    gain: 0.08,
    attack: 0.002,
    filter: { type: 'bandpass', frequency: 2600, endFrequency: 2200, q: 1.8 },
  });
  v.tone({ type: 'triangle', frequency: 2093, duration: 0.045, gain: 0.04, attack: 0.002 });
}

function synthParry(v: VoiceBuilder): void {
  // 清亮金属钟：非谐波分音叠加，短暂延音后衰减
  v.tone({ type: 'triangle', frequency: 1568, duration: 0.46, gain: 0.13, attack: 0.002, hold: 0.05 });
  v.tone({ type: 'sine', frequency: 2349.3, duration: 0.38, gain: 0.075, attack: 0.002, hold: 0.04 });
  v.tone({ type: 'sine', frequency: 3136, duration: 0.28, gain: 0.05, attack: 0.002, hold: 0.025 });
  v.tone({ type: 'sine', frequency: 4186, duration: 0.18, gain: 0.032, attack: 0.002 });
  v.tone({ type: 'triangle', frequency: 2093, at: 0.06, duration: 0.24, gain: 0.07, attack: 0.003, hold: 0.03 });
  v.noise({ duration: 0.05, gain: 0.035, attack: 0.002, filter: { type: 'highpass', frequency: 3200, q: 0.8 } });
}

function synthEnemyShoot(v: VoiceBuilder): void {
  // 短促呼啸：带通噪声先上扬再回落 + 下滑哨音
  v.noise({
    duration: 0.19,
    gain: 0.19,
    attack: 0.022,
    playbackRate: 1.2,
    filter: { type: 'bandpass', frequency: 560, endFrequency: 2900, q: 1.5 },
  });
  v.tone({ type: 'triangle', frequency: 1500, endFrequency: 440, duration: 0.18, gain: 0.085, attack: 0.008 });
  v.noise({
    at: 0.07,
    duration: 0.15,
    gain: 0.075,
    attack: 0.012,
    filter: { type: 'bandpass', frequency: 3200, endFrequency: 780, q: 1.8 },
  });
}

function synthBossPhase(v: VoiceBuilder): void {
  // 低沉轰鸣垫底，上行音簇在轰鸣中升起
  v.tone({ type: 'sine', frequency: 64, endFrequency: 36, duration: 0.56, gain: 0.26, attack: 0.035, hold: 0.22 });
  v.tone({ type: 'triangle', frequency: 47, endFrequency: 30, duration: 0.56, gain: 0.14, attack: 0.05, hold: 0.2 });
  v.noise({
    duration: 0.56,
    gain: 0.17,
    attack: 0.06,
    hold: 0.18,
    playbackRate: 0.55,
    filter: { type: 'lowpass', frequency: 240, endFrequency: 95, q: 0.8 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 110,
    endFrequency: 220,
    at: 0.1,
    duration: 0.46,
    gain: 0.05,
    attack: 0.11,
    hold: 0.08,
    filter: { type: 'lowpass', frequency: 420, endFrequency: 1800, q: 0.9 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 130.81,
    endFrequency: 261.63,
    at: 0.12,
    duration: 0.44,
    gain: 0.045,
    attack: 0.11,
    hold: 0.08,
    filter: { type: 'lowpass', frequency: 460, endFrequency: 2000, q: 0.9 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 164.81,
    endFrequency: 329.63,
    at: 0.14,
    duration: 0.42,
    gain: 0.042,
    attack: 0.11,
    hold: 0.08,
    filter: { type: 'lowpass', frequency: 520, endFrequency: 2200, q: 0.9 },
  });
  v.tone({ type: 'sine', frequency: 440, endFrequency: 880, at: 0.22, duration: 0.34, gain: 0.035, attack: 0.1, hold: 0.06 });
}

function synthRoomClear(v: VoiceBuilder): void {
  // 三音上行：C5 – E5 – G5，三角波加八度正弦泛音
  const notes = [
    { frequency: 523.25, at: 0, duration: 0.22 },
    { frequency: 659.25, at: 0.145, duration: 0.22 },
    { frequency: 783.99, at: 0.29, duration: 0.27 },
  ] as const;
  for (const note of notes) {
    v.tone({ type: 'triangle', frequency: note.frequency, at: note.at, duration: note.duration, gain: 0.14, attack: 0.006, hold: 0.02 });
    v.tone({
      type: 'sine',
      frequency: note.frequency * 2,
      at: note.at,
      duration: note.duration * 0.8,
      gain: 0.045,
      attack: 0.006,
    });
  }
}

function synthReward(v: VoiceBuilder): void {
  // 轻亮三连提示 + 细碎高频闪光
  v.tone({ type: 'sine', frequency: 1318.5, duration: 0.22, gain: 0.11, attack: 0.004, hold: 0.03 });
  v.tone({ type: 'sine', frequency: 1975.5, at: 0.065, duration: 0.21, gain: 0.095, attack: 0.004, hold: 0.025 });
  v.tone({ type: 'triangle', frequency: 2637, at: 0.13, duration: 0.32, gain: 0.05, attack: 0.006, hold: 0.03 });
  v.noise({ at: 0.12, duration: 0.1, gain: 0.028, attack: 0.03, filter: { type: 'highpass', frequency: 5200, q: 0.7 } });
}

function synthPickup(v: VoiceBuilder): void {
  // 短 blip：单音快速上滑
  v.tone({ type: 'triangle', frequency: 880, endFrequency: 1174.66, duration: 0.105, gain: 0.15, attack: 0.003 });
  v.tone({ type: 'sine', frequency: 1760, endFrequency: 2349.32, at: 0.018, duration: 0.08, gain: 0.045, attack: 0.003 });
}

function synthVictory(v: VoiceBuilder): void {
  // C 大调上行琶音，尾部叠加低音铺底与高音闪光
  const arpeggio = [
    { frequency: 523.25, at: 0, duration: 0.32 },
    { frequency: 659.25, at: 0.12, duration: 0.32 },
    { frequency: 783.99, at: 0.24, duration: 0.34 },
    { frequency: 1046.5, at: 0.36, duration: 0.4 },
    { frequency: 1318.51, at: 0.52, duration: 0.48 },
  ] as const;
  for (const note of arpeggio) {
    v.tone({ type: 'triangle', frequency: note.frequency, at: note.at, duration: note.duration, gain: 0.125, attack: 0.006 });
    v.tone({
      type: 'sine',
      frequency: note.frequency * 2,
      at: note.at,
      duration: note.duration * 0.72,
      gain: 0.038,
      attack: 0.006,
    });
  }
  v.tone({ type: 'triangle', frequency: 261.63, at: 0.52, duration: 0.72, gain: 0.055, attack: 0.05, hold: 0.18 });
  v.tone({ type: 'triangle', frequency: 392, at: 0.55, duration: 0.69, gain: 0.04, attack: 0.06, hold: 0.16 });
  v.tone({ type: 'sine', frequency: 1567.98, at: 0.58, duration: 0.66, gain: 0.03, attack: 0.02 });
  v.tone({ type: 'sine', frequency: 2093, at: 0.66, duration: 0.58, gain: 0.025, attack: 0.02 });
}

function synthDefeat(v: VoiceBuilder): void {
  // 下行低沉和弦：A 小三和弦滑向 F 小三和弦，叠加下沉低音与暗噪
  v.tone({ type: 'triangle', frequency: 110, endFrequency: 73.42, duration: 0.82, gain: 0.11, attack: 0.05, hold: 0.24 });
  v.tone({ type: 'triangle', frequency: 130.81, endFrequency: 87.31, duration: 0.8, gain: 0.09, attack: 0.05, hold: 0.24 });
  v.tone({ type: 'triangle', frequency: 164.81, endFrequency: 110, duration: 0.78, gain: 0.085, attack: 0.05, hold: 0.24 });
  v.tone({
    type: 'sawtooth',
    frequency: 87.31,
    endFrequency: 58.27,
    at: 0.3,
    duration: 0.98,
    gain: 0.07,
    attack: 0.09,
    hold: 0.28,
    filter: { type: 'lowpass', frequency: 540, endFrequency: 240, q: 0.8 },
  });
  v.tone({ type: 'triangle', frequency: 103.83, endFrequency: 69.3, at: 0.3, duration: 0.98, gain: 0.075, attack: 0.09, hold: 0.28 });
  v.tone({ type: 'triangle', frequency: 130.81, endFrequency: 87.31, at: 0.3, duration: 0.98, gain: 0.07, attack: 0.09, hold: 0.28 });
  v.tone({ type: 'sine', frequency: 55, endFrequency: 36.71, duration: 1.32, gain: 0.2, attack: 0.06, hold: 0.3 });
  v.tone({ type: 'sine', frequency: 329.63, endFrequency: 164.81, at: 0.04, duration: 1.15, gain: 0.028, attack: 0.12, hold: 0.25 });
  v.noise({
    at: 0.02,
    duration: 1.22,
    gain: 0.065,
    attack: 0.18,
    playbackRate: 0.55,
    filter: { type: 'lowpass', frequency: 520, endFrequency: 140, q: 0.7 },
  });
}

function synthSkill(v: VoiceBuilder): void {
  // 上升能量：三角波上扫 + 锯齿泛音 + 逐渐张开并上扬的带通气流
  v.tone({
    type: 'triangle',
    frequency: 185,
    endFrequency: 640,
    duration: 0.4,
    gain: 0.17,
    attack: 0.07,
    hold: 0.04,
    filter: { type: 'lowpass', frequency: 1500, endFrequency: 3200, q: 0.8 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 277,
    endFrequency: 960,
    at: 0.025,
    duration: 0.37,
    gain: 0.055,
    attack: 0.09,
    filter: { type: 'lowpass', frequency: 900, endFrequency: 2400, q: 1.2 },
  });
  v.noise({
    duration: 0.39,
    gain: 0.1,
    attack: 0.16,
    hold: 0.03,
    playbackRate: 1,
    filter: { type: 'bandpass', frequency: 380, endFrequency: 2800, q: 1 },
  });
  v.tone({ type: 'sine', frequency: 880, at: 0.27, duration: 0.15, gain: 0.045, attack: 0.02 });
}

function synthUiClick(v: VoiceBuilder): void {
  // 极短 click：下行三角小点 + 带通噪声微脉冲
  v.tone({ type: 'triangle', frequency: 1650, endFrequency: 1100, duration: 0.04, gain: 0.075, attack: 0.002 });
  v.noise({
    duration: 0.022,
    gain: 0.05,
    attack: 0.001,
    playbackRate: 1.6,
    filter: { type: 'bandpass', frequency: 2400, q: 1.2 },
  });
}

function synthSwordQi(v: VoiceBuilder): void {
  // X 型双剑气：宽幅上扬风压 + 冷冽金属泛音，与冲刺的低频能量感区分开
  v.noise({
    duration: 0.46,
    gain: 0.28,
    attack: 0.055,
    hold: 0.07,
    playbackRate: 1.1,
    filter: { type: 'bandpass', frequency: 460, endFrequency: 3800, q: 1.15 },
  });
  v.noise({
    at: 0.08,
    duration: 0.34,
    gain: 0.14,
    attack: 0.04,
    playbackRate: 1.4,
    filter: { type: 'highpass', frequency: 1200, endFrequency: 4200, q: 0.7 },
  });
  v.tone({
    type: 'triangle',
    frequency: 196,
    endFrequency: 880,
    duration: 0.36,
    gain: 0.15,
    attack: 0.05,
    hold: 0.03,
    filter: { type: 'lowpass', frequency: 820, endFrequency: 3800, q: 0.9 },
  });
  v.tone({ type: 'sine', frequency: 1318.5, endFrequency: 1975.5, at: 0.12, duration: 0.32, gain: 0.065, attack: 0.025, hold: 0.05 });
  v.tone({ type: 'sine', frequency: 2637, endFrequency: 3520, at: 0.21, duration: 0.28, gain: 0.04, attack: 0.02, hold: 0.04 });
  v.tone({ type: 'sine', frequency: 104, endFrequency: 58, duration: 0.22, gain: 0.16, attack: 0.006 });
}

/** 连击升档：两声上扬的金属泛音，力度越高音高越亮。 */
function synthCombo(v: VoiceBuilder): void {
  v.tone({ type: 'triangle', frequency: 587.3, endFrequency: 880, duration: 0.14, gain: 0.055, attack: 0.006 });
  v.tone({ type: 'sine', frequency: 1174.7, endFrequency: 1760, at: 0.055, duration: 0.19, gain: 0.05, attack: 0.008, hold: 0.04 });
  v.noise({
    duration: 0.09,
    gain: 0.035,
    attack: 0.004,
    playbackRate: 2,
    filter: { type: 'bandpass', frequency: 3200, q: 2 },
  });
}

/** 弹刀：剑刃砍在盾面上的金属铿锵——高频非谐泛音 + 短促高噪 + 低频闷响。 */
function synthDeflect(v: VoiceBuilder): void {
  v.tone({ type: 'triangle', frequency: 1480, endFrequency: 1180, duration: 0.12, gain: 0.12, attack: 0.002 });
  v.tone({ type: 'sine', frequency: 2217.5, endFrequency: 2093, at: 0.004, duration: 0.22, gain: 0.08, attack: 0.002, hold: 0.02 });
  v.tone({
    type: 'square',
    frequency: 932,
    endFrequency: 880,
    at: 0.002,
    duration: 0.08,
    gain: 0.035,
    attack: 0.002,
    filter: { type: 'bandpass', frequency: 1800, q: 3 },
  });
  v.noise({
    duration: 0.14,
    gain: 0.12,
    attack: 0.002,
    playbackRate: 2.2,
    filter: { type: 'highpass', frequency: 2600, q: 0.9 },
  });
  v.tone({ type: 'sine', frequency: 140, endFrequency: 70, duration: 0.12, gain: 0.1, attack: 0.004 });
}

/** 烈焰回旋斩：大范围火焰风压——低频轰鸣 + 上扬宽幅噪声 + 明亮金属泛音。 */
function synthFinisher(v: VoiceBuilder): void {
  v.noise({
    duration: 0.6,
    gain: 0.32,
    attack: 0.05,
    hold: 0.08,
    playbackRate: 1.2,
    filter: { type: 'bandpass', frequency: 380, endFrequency: 2600, q: 1.0 },
  });
  v.noise({
    at: 0.1,
    duration: 0.42,
    gain: 0.16,
    attack: 0.05,
    playbackRate: 1.5,
    filter: { type: 'highpass', frequency: 1400, endFrequency: 5200, q: 0.7 },
  });
  v.tone({
    type: 'sawtooth',
    frequency: 110,
    endFrequency: 55,
    duration: 0.5,
    gain: 0.18,
    attack: 0.02,
    filter: { type: 'lowpass', frequency: 900, endFrequency: 220, q: 1.2 },
  });
  v.tone({ type: 'triangle', frequency: 220, endFrequency: 880, at: 0.03, duration: 0.42, gain: 0.14, attack: 0.04, hold: 0.04 });
  v.tone({ type: 'sine', frequency: 1760, endFrequency: 2637, at: 0.16, duration: 0.35, gain: 0.06, attack: 0.02, hold: 0.05 });
}

/** 终结技充能满：三连上扬的明亮铃音，提示下一刀放大招。 */
function synthFinisherReady(v: VoiceBuilder): void {
  v.tone({ type: 'triangle', frequency: 659.3, duration: 0.14, gain: 0.06, attack: 0.008 });
  v.tone({ type: 'triangle', frequency: 880, at: 0.07, duration: 0.16, gain: 0.06, attack: 0.008 });
  v.tone({ type: 'sine', frequency: 1318.5, at: 0.14, duration: 0.28, gain: 0.07, attack: 0.01, hold: 0.05 });
  v.tone({ type: 'sine', frequency: 1760, at: 0.15, duration: 0.26, gain: 0.04, attack: 0.02 });
}

/** 技能冷却完毕：一声柔和的余烬铃音，提示可再次出手。 */
function synthReady(v: VoiceBuilder): void {
  v.tone({ type: 'sine', frequency: 987.8, duration: 0.16, gain: 0.042, attack: 0.01, hold: 0.03 });
  v.tone({ type: 'sine', frequency: 1480, at: 0.04, duration: 0.2, gain: 0.03, attack: 0.012 });
}

/** 低血量警示：沉闷双跳心跳，仅 HP < 30% 时按间隔触发。 */
function synthLowHp(v: VoiceBuilder): void {
  v.tone({ type: 'sine', frequency: 76, endFrequency: 48, duration: 0.12, gain: 0.14, attack: 0.008 });
  v.tone({ type: 'sine', frequency: 68, endFrequency: 42, at: 0.16, duration: 0.11, gain: 0.1, attack: 0.008 });
}

const SOUND_RECIPES: Record<SoundName, (v: VoiceBuilder) => void> = {
  attack: synthAttack,
  hit: synthHit,
  crit: synthCrit,
  enemyDeath: synthEnemyDeath,
  playerHit: synthPlayerHit,
  block: synthBlock,
  parry: synthParry,
  enemyShoot: synthEnemyShoot,
  bossPhase: synthBossPhase,
  roomClear: synthRoomClear,
  reward: synthReward,
  pickup: synthPickup,
  victory: synthVictory,
  defeat: synthDefeat,
  skill: synthSkill,
  swordQi: synthSwordQi,
  deflect: synthDeflect,
  finisher: synthFinisher,
  finisherReady: synthFinisherReady,
  uiClick: synthUiClick,
  combo: synthCombo,
  ready: synthReady,
  lowHp: synthLowHp,
};

/**
 * 程序化游戏音效管理器。构造时不创建 AudioContext；必须在用户手势中调用 resume() 后才发声。
 * 同时活跃音效上限 16，满额时丢弃新音效；所有声源结束后自动断开并释放其节点图。
 */
export class AudioManager {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null | undefined;
  private muted = false;
  private volume = DEFAULT_VOLUME;
  private resumed = false;
  private readonly voices: Voice[] = [];

  constructor() {
    // 刻意留空：AudioContext 延迟到 resume() 中创建。
  }

  /**
   * 在点击/按键等用户手势回调中调用：懒创建 AudioContext 并恢复运行。
   * 已运行则无操作；无 API、创建或恢复失败时静默返回且不抛出。dispose() 后可再次调用重建。
   */
  async resume(): Promise<void> {
    let existing = this.context;
    if (existing && existing.state === 'closed') {
      const staleMaster = this.master;
      this.releaseAllVoices();
      this.context = null;
      this.master = null;
      this.noiseBuffer = undefined;
      this.resumed = false;
      if (staleMaster) disconnectQuietly(staleMaster);
      existing = null;
    }
    if (existing) {
      if (this.resumed && canPlayContext(existing)) return;
      this.resumed = false;
      try {
        await existing.resume();
        if (this.context === existing && canPlayContext(existing)) this.resumed = true;
      } catch {
        // 静默：保留 context，下一次用户手势可再次尝试 resume。
      }
      return;
    }

    const Ctor = resolveAudioContextConstructor();
    if (!Ctor) return;

    let ctx: AudioContext | null = null;
    try {
      ctx = new Ctor();
      const master = ctx.createGain();
      master.gain.value = this.muted ? 0 : this.volume;
      master.connect(ctx.destination);
      this.context = ctx;
      this.master = master;
      this.noiseBuffer = undefined;
      this.resumed = false;
      await ctx.resume();
      if (this.context === ctx && canPlayContext(ctx)) this.resumed = true;
    } catch {
      if (ctx) this.discardContext(ctx);
    }
  }

  /** 开启/解除静音；仅改主增益，不中断已排程音效。 */
  setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    this.applyMasterGain();
  }

  /** 设置主音量（钳制到 0..1，±Infinity 同样钳制；NaN 忽略）。 */
  setVolume(volume: number): void {
    if (Number.isNaN(volume)) return;
    this.volume = clamp(volume, 0, 1);
    this.applyMasterGain();
  }

  isMuted(): boolean {
    return this.muted;
  }

  getVolume(): number {
    return this.volume;
  }

  /**
   * 非阻塞触发一个程序化音效。未 resume、context 未运行或缺少 master 时直接返回；
   * 每次播放失败都被吞掉，不影响调用方。
   */
  play(name: SoundName, opts: PlayOptions = {}): void {
    const ctx = this.context;
    const master = this.master;
    if (!ctx || !master || !this.resumed || !canPlayContext(ctx)) return;
    if (this.voices.length >= MAX_ACTIVE_SOUNDS) return;

    const recipe = SOUND_RECIPES[name];
    if (!recipe) return;

    const voice: Voice = {
      nodes: new Set<AudioNode>(),
      sources: new Set<AudioScheduledSourceNode>(),
      active: true,
    };

    try {
      const bus = ctx.createGain();
      voice.nodes.add(bus);
      bus.gain.value = 1;

      const panner = createPanner(ctx, opts.pan);
      if (panner) {
        voice.nodes.add(panner);
        panner.connect(master);
        bus.connect(panner);
      } else {
        bus.connect(master);
      }

      const builder = new VoiceBuilder(
        ctx,
        bus,
        opts.intensity ?? 1,
        () => this.getNoiseBuffer(ctx),
        voice.nodes,
        voice.sources,
      );
      recipe(builder);
      if (!builder.finalize(() => this.releaseVoice(voice))) {
        this.releaseVoice(voice);
        return;
      }
      if (voice.active) this.voices.push(voice);
    } catch {
      this.releaseVoice(voice);
    }
  }

  /** 停止并释放全部节点、关闭 AudioContext（关闭失败也静默）；音量与静音设置保留。 */
  dispose(): void {
    const ctx = this.context;
    const master = this.master;
    this.releaseAllVoices();
    this.context = null;
    this.master = null;
    this.noiseBuffer = undefined;
    this.resumed = false;
    if (master) disconnectQuietly(master);
    if (ctx) this.closeContext(ctx);
  }

  private applyMasterGain(): void {
    const master = this.master;
    if (!master) return;
    master.gain.value = this.muted ? 0 : this.volume;
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
    if (this.noiseBuffer !== undefined) return this.noiseBuffer;
    try {
      const sampleRate = Number.isFinite(ctx.sampleRate) && ctx.sampleRate > 0 ? ctx.sampleRate : 44_100;
      const buffer = ctx.createBuffer(1, Math.max(1, Math.floor(sampleRate * NOISE_SECONDS)), sampleRate);
      const channel = buffer.getChannelData(0);
      let state = 0x9e3779b9;
      for (let i = 0; i < channel.length; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        channel[i] = ((state >>> 0) / 0xffffffff) * 2 - 1;
      }
      this.noiseBuffer = buffer;
    } catch {
      this.noiseBuffer = null;
    }
    return this.noiseBuffer;
  }

  private releaseVoice(voice: Voice): void {
    if (!voice.active) return;
    voice.active = false;
    const index = this.voices.indexOf(voice);
    if (index !== -1) this.voices.splice(index, 1);
    for (const source of voice.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // 已停止或尚未启动。
      }
    }
    for (const node of voice.nodes) {
      disconnectQuietly(node);
    }
    voice.sources.clear();
    voice.nodes.clear();
  }

  private releaseAllVoices(): void {
    for (const voice of [...this.voices]) this.releaseVoice(voice);
    this.voices.length = 0;
  }

  private discardContext(ctx: AudioContext): void {
    if (this.context === ctx) {
      const master = this.master;
      this.releaseAllVoices();
      this.context = null;
      this.master = null;
      this.noiseBuffer = undefined;
      this.resumed = false;
      if (master) disconnectQuietly(master);
    }
    this.closeContext(ctx);
  }

  private closeContext(ctx: AudioContext): void {
    try {
      const closing = ctx.close();
      if (closing && typeof closing.catch === 'function') {
        closing.catch(() => {
          // 静默：context 可能已关闭或环境不支持关闭。
        });
      }
    } catch {
      // 静默。
    }
  }
}
