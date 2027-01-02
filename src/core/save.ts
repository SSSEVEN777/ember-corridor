/**
 * 存档：纯函数 + 可注入的 StorageLike，不直接依赖 DOM / Node。
 * 所有读取都对损坏数据做安全回退（不抛异常）；所有写入失败都静默返回 false。
 */
import { UPGRADE_BY_ID, UPGRADE_IDS } from '../data/content';
import type { RunResult, RunState, SaveData, SaveHistoryEntry, SaveSettings, SnapTurnDeg, StorageLike, UpgradeId } from './types';

export const SAVE_VERSION = 1 as const;
export const SAVE_STORAGE_KEY = 'ember-corridor.save.v1';
export const MAX_HISTORY_ENTRIES = 20;

const DEFAULT_MOUSE_SENSITIVITY = 1;
const MIN_VOLUME = 0;
const MAX_VOLUME = 1;
const MIN_MOUSE_SENSITIVITY = 0.1;
const MAX_MOUSE_SENSITIVITY = 5;

function isUpgradeId(value: string): value is UpgradeId {
  return Object.prototype.hasOwnProperty.call(UPGRADE_BY_ID, value);
}

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n >= 0 ? n : fallback;
}

function clampNumber(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** 全新默认存档（每次调用都返回新对象 / 新数组，避免共享引用）。 */
export function defaultSave(): SaveData {
  return {
    version: SAVE_VERSION,
    bestRoom: 0,
    bestFloor: 0,
    victories: 0,
    runs: 0,
    unlockedUpgrades: [],
    settings: {
      snapTurnDeg: 45,
      teleportEnabled: true,
      seatedMode: false,
      muted: false,
      volume: 0.8,
      mouseSensitivity: DEFAULT_MOUSE_SENSITIVITY,
    },
    lastSeed: '',
    history: [],
  };
}

function sanitizeSettings(value: unknown): SaveSettings {
  const defaults = defaultSave().settings;
  if (!isRecord(value)) return defaults;
  const snapRaw = value.snapTurnDeg;
  const snapTurnDeg: SnapTurnDeg = snapRaw === 30 || snapRaw === 45 ? snapRaw : defaults.snapTurnDeg;
  const volumeRaw = finiteNumber(value.volume, defaults.volume);
  return {
    snapTurnDeg,
    teleportEnabled: typeof value.teleportEnabled === 'boolean' ? value.teleportEnabled : defaults.teleportEnabled,
    seatedMode: typeof value.seatedMode === 'boolean' ? value.seatedMode : defaults.seatedMode,
    muted: typeof value.muted === 'boolean' ? value.muted : defaults.muted,
    volume: clampNumber(volumeRaw, MIN_VOLUME, MAX_VOLUME),
    mouseSensitivity: clampNumber(
      finiteNumber(value.mouseSensitivity, defaults.mouseSensitivity),
      MIN_MOUSE_SENSITIVITY,
      MAX_MOUSE_SENSITIVITY,
    ),
  };
}

function sanitizeHistory(value: unknown): SaveHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const out: SaveHistoryEntry[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    if (!isRecord(entry)) continue;
    const seed = typeof entry.seed === 'string' ? entry.seed : '';
    const result: RunResult = entry.result === 'victory' ? 'victory' : 'defeat';
    const room = nonNegativeInt(entry.room, 0);
    const date = typeof entry.date === 'string' ? entry.date : '';
    out.push({ seed, result, room, date });
  }
  // 保留最近 MAX_HISTORY_ENTRIES 条（按数组中较新的在后处理：取末尾）。
  return out.length > MAX_HISTORY_ENTRIES ? out.slice(out.length - MAX_HISTORY_ENTRIES) : out;
}

function sanitizeUpgrades(value: unknown): UpgradeId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<UpgradeId>();
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item !== 'string' || !isUpgradeId(item) || seen.has(item)) continue;
    seen.add(item);
  }
  // 按 UPGRADE_IDS 顺序输出，保证稳定。
  return UPGRADE_IDS.filter((id) => seen.has(id));
}

/** 将未知输入规整为合法 SaveData；非对象直接返回默认存档。 */
function sanitizeSave(value: unknown): SaveData {
  const defaults = defaultSave();
  if (!isRecord(value)) return defaults;
  if (value.version !== SAVE_VERSION) return defaults;
  return {
    version: SAVE_VERSION,
    bestRoom: nonNegativeInt(value.bestRoom, 0),
    bestFloor: nonNegativeInt(value.bestFloor, 0),
    victories: nonNegativeInt(value.victories, 0),
    runs: nonNegativeInt(value.runs, 0),
    unlockedUpgrades: sanitizeUpgrades(value.unlockedUpgrades),
    settings: sanitizeSettings(value.settings),
    lastSeed: typeof value.lastSeed === 'string' ? value.lastSeed : defaults.lastSeed,
    history: sanitizeHistory(value.history),
  };
}

/** 安全探测默认存储：globalThis.localStorage，不可用 / 访问抛错时返回 undefined。 */
function detectStorage(): StorageLike | undefined {
  try {
    const g = globalThis as unknown as { localStorage?: StorageLike };
    const storage = g.localStorage;
    if (
      storage !== undefined &&
      storage !== null &&
      typeof storage.getItem === 'function' &&
      typeof storage.setItem === 'function'
    ) {
      return storage;
    }
  } catch {
    // 隐私模式 / 安全策略 / 无 DOM 环境下访问 localStorage 可能抛错，按“无存储”处理。
  }
  return undefined;
}

/**
 * 读取存档。storage 缺省时使用 globalThis.localStorage（若存在）。
 * 没有存储、没有该 key、JSON 损坏、version 不符、非对象 → 返回 defaultSave()；不抛异常。
 * 版本正确但个别字段缺失 / 非法 → 逐字段回退默认值。
 */
export function loadSave(storage?: StorageLike): SaveData {
  const store = storage ?? detectStorage();
  if (!store) return defaultSave();
  let raw: string | null = null;
  try {
    raw = store.getItem(SAVE_STORAGE_KEY);
  } catch {
    return defaultSave();
  }
  if (typeof raw !== 'string' || raw.length === 0) return defaultSave();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSave();
  }
  return sanitizeSave(parsed);
}

/** 写入存档（先做同样规整并深拷贝，序列化为 JSON）；storage 缺省时用 localStorage。成功返回 true。 */
export function storeSave(data: SaveData, storage?: StorageLike): boolean {
  const store = storage ?? detectStorage();
  if (!store) return false;
  const clean = sanitizeSave(data);
  try {
    store.setItem(SAVE_STORAGE_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

function cloneSave(save: SaveData): SaveData {
  const clean = sanitizeSave(save);
  clean.unlockedUpgrades = clean.unlockedUpgrades.slice();
  clean.history = clean.history.map((entry) => ({ ...entry }));
  clean.settings = { ...clean.settings };
  return clean;
}

/**
 * 将一局状态合并进存档并返回新对象（不修改入参）。
 * - runs +1；victory 时 victories +1 并更新 lastSeed；defeat 时也可通过 seed 参数更新 lastSeed（缺省用 state.seed）。
 * - bestRoom = max(旧, 到达过的最高房间号 state.roomIndex 0..6)；bestFloor = max(旧, 已清房数 state.stats.roomsCleared)。
 * - history 追加 { seed, result, room: state.roomIndex, date }（date 为 ISO 字符串，可用 date 参数覆盖），保留最近 MAX_HISTORY_ENTRIES 条。
 * - unlockedUpgrades 并入本局已选升级 id（去重、保持追加顺序）。
 */
export function recordRun(save: SaveData, state: RunState, date: string = new Date().toISOString()): SaveData {
  const next = cloneSave(save);
  const result: RunResult = state.phase === 'victory' ? 'victory' : 'defeat';
  const seed = state.seed;
  next.runs += 1;
  if (result === 'victory') next.victories += 1;
  if (Number.isFinite(state.roomIndex)) {
    next.bestRoom = Math.max(next.bestRoom, nonNegativeInt(state.roomIndex, 0));
  }
  if (Number.isFinite(state.stats.roomsCleared)) {
    next.bestFloor = Math.max(next.bestFloor, nonNegativeInt(state.stats.roomsCleared, 0));
  }
  next.lastSeed = seed;
  const entry: SaveHistoryEntry = { seed, result, room: nonNegativeInt(state.roomIndex, 0), date };
  next.history.push(entry);
  if (next.history.length > MAX_HISTORY_ENTRIES) {
    next.history = next.history.slice(next.history.length - MAX_HISTORY_ENTRIES);
  }
  const unlocked = new Set(next.unlockedUpgrades);
  for (let i = 0; i < UPGRADE_IDS.length; i++) {
    const id = UPGRADE_IDS[i] as UpgradeId;
    const stacks = state.upgrades[id];
    if (typeof stacks === 'number' && stacks > 0 && !unlocked.has(id)) {
      unlocked.add(id);
    }
  }
  next.unlockedUpgrades = UPGRADE_IDS.filter((id) => unlocked.has(id));
  return next;
}

/** 修改设置并返回新对象（不修改入参）。 */
export function updateSettings(save: SaveData, patch: Partial<SaveSettings>): SaveData {
  const next = cloneSave(save);
  next.settings = sanitizeSettings({ ...next.settings, ...patch });
  return next;
}

export { MAX_HISTORY_ENTRIES as HISTORY_LIMIT };
