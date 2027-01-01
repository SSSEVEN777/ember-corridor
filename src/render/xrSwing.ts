/**
 * VR 右手挥舞识别（纯逻辑，不依赖 Babylon / DOM）。
 *
 * 采样控制器 grip 在 XR rig 本地坐标中的位置：rig 的平移与瞬转不会进入样本，
 * 只有手部自身的运动会被识别。一次有效挥舞只产生一个单帧边沿，随后必须等手速降下来
 * 才会重新待发，避免一次挥动因为跨越多帧而连续触发多次攻击。
 */

/** 触发一次挥舞所需的最小窗口平均速度（米/秒）。 */
export const SWING_MIN_SPEED = 2.2;
/** 触发一次挥舞所需的最小窗口位移（米）。任何方向均有效。 */
export const SWING_MIN_TRAVEL = 0.18;
/** 计算速度 / 位移所用的最近时间窗口（秒）。 */
export const SWING_WINDOW_SECONDS = 0.12;
/** 单次挥动样本至少需要覆盖的时间，过滤单帧跟踪跳变（秒）。 */
export const SWING_MIN_DURATION_SECONDS = 0.05;
/** 触发后，手速低于该值才重新待发（米/秒）。 */
export const SWING_REARM_SPEED = 1.0;
/** 两次触发之间的最短间隔（秒）。 */
export const SWING_MIN_INTERVAL_SECONDS = 0.2;
/** 相邻样本间隔超过该值时视为跟踪中断，丢弃旧历史（秒）。 */
export const SWING_MAX_SAMPLE_GAP_SECONDS = 0.25;

export interface SwingResult {
  /** 未按扳机的一次有效挥舞：触发一次普通攻击。 */
  melee: boolean;
  /** 按住扳机的一次有效挥舞：触发一次剑气。 */
  swordQi: boolean;
  /** 本次采样的窗口平均手速（米/秒），供调试 / 表现使用。 */
  speed: number;
  /** 本次采样的窗口位移（米）。 */
  travel: number;
}

interface SwingSample {
  t: number;
  x: number;
  y: number;
  z: number;
}

const EMPTY_RESULT: SwingResult = { melee: false, swordQi: false, speed: 0, travel: 0 };

function freshResult(melee: boolean, swordQi: boolean, speed: number, travel: number): SwingResult {
  return { melee, swordQi, speed, travel };
}

export class SwingDetector {
  private samples: SwingSample[] = [];
  private armed = true;
  private lastEmitAt = Number.NEGATIVE_INFINITY;

  /** 清空历史并重新待发（退出战斗、切换 XR 状态或传送后调用）。 */
  reset(): void {
    this.samples.length = 0;
    this.armed = true;
  }

  /**
   * 喂入一帧右手位置（米，相对 XR rig）。时间单调递增（秒）。
   * triggerHeld 为触发瞬间的扳机状态：按下则识别为剑气，否则为普通挥砍。
   */
  push(timeSec: number, x: number, y: number, z: number, triggerHeld: boolean): SwingResult {
    if (
      !Number.isFinite(timeSec) ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z)
    ) {
      this.samples.length = 0;
      this.armed = true;
      return EMPTY_RESULT;
    }

    const last = this.samples[this.samples.length - 1];
    if (last !== undefined && (timeSec <= last.t || timeSec - last.t > SWING_MAX_SAMPLE_GAP_SECONDS)) {
      // 暂停恢复、帧停顿或时间倒退：旧窗口不能与新样本混算。
      this.samples.length = 0;
      this.armed = true;
    }
    this.samples.push({ t: timeSec, x, y, z });

    const cutoff = timeSec - SWING_WINDOW_SECONDS;
    while (this.samples.length > 1 && (this.samples[0] as SwingSample).t < cutoff) {
      this.samples.shift();
    }
    const oldest = this.samples[0] as SwingSample;
    const duration = timeSec - oldest.t;
    let speed = 0;
    let travel = 0;
    if (duration > 0) {
      travel = Math.hypot(x - oldest.x, y - oldest.y, z - oldest.z);
      speed = travel / duration;
    }

    if (!this.armed) {
      if (speed < SWING_REARM_SPEED && timeSec - this.lastEmitAt >= SWING_MIN_INTERVAL_SECONDS) {
        this.armed = true;
      }
    }

    if (
      this.armed &&
      duration >= SWING_MIN_DURATION_SECONDS &&
      travel >= SWING_MIN_TRAVEL &&
      speed >= SWING_MIN_SPEED
    ) {
      this.armed = false;
      this.lastEmitAt = timeSec;
      if (triggerHeld === true) return freshResult(false, true, speed, travel);
      return freshResult(true, false, speed, travel);
    }
    return freshResult(false, false, speed, travel);
  }
}
