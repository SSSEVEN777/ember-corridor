/**
 * 世界空间战斗提示的纯数学辅助（不依赖 Babylon，可在 Node 单测）。
 * 血条按与玩家的水平距离限制视尺寸，避免贴身时一块大牌子糊在脸上。
 */
export const ENEMY_BAR_MIN_SCALE = 0.5;
export const ENEMY_BAR_MAX_SCALE = 1.15;

/** 距离越近越小；约 4 米处到最大，之后保持不变。非有限输入按 0 处理。 */
export function enemyBarScale(distance: number): number {
  const d = Number.isFinite(distance) ? Math.max(0, distance) : 0;
  return Math.min(ENEMY_BAR_MAX_SCALE, Math.max(ENEMY_BAR_MIN_SCALE, 0.38 + 0.19 * d));
}

/** 血条相对敌人模型顶部的固定偏移（随缩放略微抬高，近身时不挡脸）。 */
export function enemyBarY(visualTop: number, scale: number): number {
  return visualTop + 0.34 + 0.12 * scale;
}
