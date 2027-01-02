/**
 * 存档 / 模块卫生 / 统一导出 测试。
 * 只通过 src/core/index.ts 的公共 API 访问核心。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARENA,
  BOSS_DEF,
  ENEMY_DEFS,
  MAX_HISTORY_ENTRIES,
  PLAYER_BASE,
  ROOM_NAMES,
  ROOM_TEMPLATES,
  Rng,
  RunEngine,
  SAVE_STORAGE_KEY,
  SAVE_VERSION,
  TOTAL_ROOMS,
  UPGRADES,
  UPGRADE_BY_ID,
  UPGRADE_IDS,
  defaultSave,
  drawRewardOptions,
  generateRoomPlan,
  hashSeed,
  isWalkableInArena,
  loadSave,
  recordRun,
  storeSave,
  updateSettings,
} from '../src/core';
import type { RunState, SaveData, StorageLike, UpgradeId } from '../src/core';

class MemStorage implements StorageLike {
  private readonly data = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    if (initial) {
      for (const key of Object.keys(initial)) {
        const value = initial[key];
        if (value !== undefined) this.data.set(key, value);
      }
    }
  }

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  raw(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }

  put(key: string, value: string): void {
    this.data.set(key, value);
  }
}

/** 通关一局：每房用 debugKillAllEnemies 清场，奖励总选 0 号，直到 Boss 被击败。 */
function playToVictory(seed: string): RunEngine {
  const engine = new RunEngine(seed);
  let guard = 0;
  while (guard++ < 40) {
    const phase = engine.state.phase;
    if (phase === 'victory') break;
    if (phase === 'combat') {
      engine.debugKillAllEnemies();
    } else if (phase === 'reward') {
      if (!engine.chooseUpgrade(0)) throw new Error('chooseUpgrade(0) failed unexpectedly');
    } else {
      break;
    }
  }
  return engine;
}

/** 在第 2 号房战死（房间与统计为 2 号房的真实数据）。 */
function playToDefeatInRoom2(seed: string): RunEngine {
  const engine = new RunEngine(seed);
  engine.debugKillAllEnemies();
  engine.chooseUpgrade(0);
  engine.debugKillAllEnemies();
  engine.chooseUpgrade(0);
  expect(engine.state.roomIndex).toBe(2);
  engine.debugSetPlayerHp(1);
  // 被一发真实弹丸击杀：把一发属于 1 号敌人的弹丸直接放到玩家身上。
  engine.state.projectiles.push({
    id: 90001,
    ownerId: engine.state.enemies[0]?.id ?? 1,
    ownerKind: 'stalker',
    attack: 'cinder',
    x: engine.state.player.x,
    z: engine.state.player.z,
    vx: 0,
    vz: 0,
    speed: 0,
    damage: 11,
    radius: 0.24,
    remainingLife: 1,
    maxLife: 1,
  });
  engine.update(0.05, { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false });
  expect(engine.state.phase).toBe('defeat');
  return engine;
}

function snapshot(value: unknown): string {
  return JSON.stringify(value);
}

/** 临时在 globalThis 上安装/恢复 localStorage。 */
function withMockLocalStorage<T>(mock: StorageLike | undefined, fn: () => T): T {
  const g = globalThis as unknown as { localStorage?: StorageLike };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', {
      value: mock,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    return fn();
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, 'localStorage', descriptor);
    } else {
      delete (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
    }
  }
}

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

afterEach(() => {
  // 某些用例会改 globalThis.localStorage；这里确保每个用例结束后环境干净。
  if (originalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalStorage);
  } else if (Object.prototype.hasOwnProperty.call(globalThis, 'localStorage')) {
    delete (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
  }
});

describe('defaultSave', () => {
  it('返回 version 1 的完整默认存档', () => {
    const save = defaultSave();
    expect(save).toEqual({
      version: 1,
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
        mouseSensitivity: 1,
      },
      lastSeed: '',
      history: [],
    });
    expect(SAVE_VERSION).toBe(1);
    expect(MAX_HISTORY_ENTRIES).toBe(20);
    expect(SAVE_STORAGE_KEY.length).toBeGreaterThan(0);
  });

  it('每次返回新对象 / 新数组，互不共享引用', () => {
    const a = defaultSave();
    const b = defaultSave();
    expect(a).not.toBe(b);
    expect(a.settings).not.toBe(b.settings);
    expect(a.history).not.toBe(b.history);
    expect(a.unlockedUpgrades).not.toBe(b.unlockedUpgrades);
    a.settings.volume = 0.1;
    a.settings.muted = true;
    a.history.push({ seed: 'x', result: 'defeat', room: 0, date: 'd' });
    a.unlockedUpgrades.push('ember_edge');
    const c = defaultSave();
    expect(c.settings.volume).toBe(0.8);
    expect(c.settings.muted).toBe(false);
    expect(c.history).toEqual([]);
    expect(c.unlockedUpgrades).toEqual([]);
  });
});

describe('loadSave 安全回退', () => {
  it('空存储返回默认存档', () => {
    expect(loadSave(new MemStorage())).toEqual(defaultSave());
  });

  it('损坏的 JSON 不抛异常并回退默认', () => {
    const mem = new MemStorage({ [SAVE_STORAGE_KEY]: '{"version":1,"runs":' });
    expect(() => loadSave(mem)).not.toThrow();
    expect(loadSave(mem)).toEqual(defaultSave());
    mem.put(SAVE_STORAGE_KEY, 'not json at all');
    expect(loadSave(mem)).toEqual(defaultSave());
    mem.put(SAVE_STORAGE_KEY, '');
    expect(loadSave(mem)).toEqual(defaultSave());
  });

  it('JSON 不是对象（数组/数字/字符串/null）回退默认', () => {
    for (const raw of ['[]', '123', '"abc"', 'null', 'true']) {
      const mem = new MemStorage({ [SAVE_STORAGE_KEY]: raw });
      expect(loadSave(mem)).toEqual(defaultSave());
    }
  });

  it('版本不对或缺失回退默认', () => {
    const valid: SaveData = { ...defaultSave(), runs: 9, victories: 3, bestRoom: 4, bestFloor: 5 };
    for (const version of [0, 2, '1', null, undefined]) {
      const mem = new MemStorage({
        [SAVE_STORAGE_KEY]: JSON.stringify({ ...valid, version }),
      });
      expect(loadSave(mem)).toEqual(defaultSave());
    }
    const { version: _drop, ...noVersion } = valid;
    const mem2 = new MemStorage({ [SAVE_STORAGE_KEY]: JSON.stringify(noVersion) });
    expect(loadSave(mem2)).toEqual(defaultSave());
  });

  it('字段缺失时逐项用默认值补齐', () => {
    const mem = new MemStorage({
      [SAVE_STORAGE_KEY]: JSON.stringify({ version: 1, bestRoom: 3, victories: 2 }),
    });
    const save = loadSave(mem);
    expect(save.version).toBe(1);
    expect(save.bestRoom).toBe(3);
    expect(save.victories).toBe(2);
    expect(save.bestFloor).toBe(0);
    expect(save.runs).toBe(0);
    expect(save.lastSeed).toBe('');
    expect(save.history).toEqual([]);
    expect(save.unlockedUpgrades).toEqual([]);
    expect(save.settings).toEqual(defaultSave().settings);
  });

  it('非法数值字段被纠正（负数/小数/字符串/NaN）', () => {
    const mem = new MemStorage({
      [SAVE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        bestRoom: -2,
        bestFloor: '9',
        victories: 2.9,
        runs: null,
        lastSeed: 42,
        history: 'nope',
        unlockedUpgrades: 'gale_crit',
      }),
    });
    const save = loadSave(mem);
    expect(save.bestRoom).toBe(0);
    expect(save.bestFloor).toBe(0);
    expect(save.victories).toBe(2);
    expect(save.runs).toBe(0);
    expect(save.lastSeed).toBe('');
    expect(save.history).toEqual([]);
    expect(save.unlockedUpgrades).toEqual([]);
  });

  it('settings 逐字段校验与钳制', () => {
    const mem = new MemStorage({
      [SAVE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        settings: {
          snapTurnDeg: 60,
          teleportEnabled: 'yes',
          seatedMode: 'on',
          muted: 1,
          volume: 5,
          mouseSensitivity: 'fast',
        },
      }),
    });
    let s = loadSave(mem).settings;
    expect(s.snapTurnDeg).toBe(45);
    expect(s.teleportEnabled).toBe(true);
    expect(s.seatedMode).toBe(false);
    expect(s.muted).toBe(false);
    expect(s.volume).toBe(1);
    expect(s.mouseSensitivity).toBe(1);

    mem.put(
      SAVE_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        settings: { snapTurnDeg: 30, teleportEnabled: false, seatedMode: true, muted: true, volume: -3, mouseSensitivity: 99 },
      }),
    );
    s = loadSave(mem).settings;
    expect(s.snapTurnDeg).toBe(30);
    expect(s.teleportEnabled).toBe(false);
    expect(s.seatedMode).toBe(true);
    expect(s.muted).toBe(true);
    expect(s.volume).toBe(0);
    expect(s.mouseSensitivity).toBe(5);

    mem.put(
      SAVE_STORAGE_KEY,
      JSON.stringify({ version: 1, settings: { volume: 0.25, mouseSensitivity: 0.02 } }),
    );
    s = loadSave(mem).settings;
    expect(s.volume).toBe(0.25);
    expect(s.mouseSensitivity).toBe(0.1);
  });

  it('unlockedUpgrades 过滤非法 id、去重并保持 UPGRADE_IDS 顺序', () => {
    const mem = new MemStorage({
      [SAVE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        unlockedUpgrades: ['gale_crit', 'nope', 3, 'gale_crit', 'ember_edge', { id: 'frost_armor' }],
      }),
    });
    expect(loadSave(mem).unlockedUpgrades).toEqual(['ember_edge', 'gale_crit']);
  });

  it('history 条目逐条净化，无效条目丢弃', () => {
    const mem = new MemStorage({
      [SAVE_STORAGE_KEY]: JSON.stringify({
        version: 1,
        history: [
          { seed: 'a', result: 'victory', room: 6, date: '2026-01-01' },
          { seed: 'b', result: 'weird', room: -3 },
          'junk',
          null,
          { result: 'defeat', room: 2.7, seed: 5, date: 7 },
        ],
      }),
    });
    const history = loadSave(mem).history;
    expect(history).toEqual([
      { seed: 'a', result: 'victory', room: 6, date: '2026-01-01' },
      { seed: 'b', result: 'defeat', room: 0, date: '' },
      { seed: '', result: 'defeat', room: 2, date: '' },
    ]);
  });

  it('history 超过上限时保留最新的 20 条（旧→新顺序）', () => {
    const history = [];
    for (let i = 0; i < 25; i++) {
      history.push({ seed: `h${i}`, result: 'defeat', room: i % 7, date: `d${i}` });
    }
    const mem = new MemStorage({ [SAVE_STORAGE_KEY]: JSON.stringify({ version: 1, history }) });
    const loaded = loadSave(mem).history;
    expect(loaded.length).toBe(MAX_HISTORY_ENTRIES);
    expect(loaded[0]?.seed).toBe('h5');
    expect(loaded[loaded.length - 1]?.seed).toBe('h24');
  });

  it('storage.getItem 抛错时回退默认且不抛出', () => {
    const broken: StorageLike = {
      getItem(): string | null {
        throw new Error('denied');
      },
      setItem(): void {
        throw new Error('denied');
      },
    };
    expect(loadSave(broken)).toEqual(defaultSave());
  });

  it('loadSave 返回的是深拷贝：修改结果不影响存储', () => {
    const mem = new MemStorage();
    const save = defaultSave();
    save.history.push({ seed: 's', result: 'defeat', room: 1, date: 'd' });
    expect(storeSave(save, mem)).toBe(true);
    const first = loadSave(mem);
    first.history.push({ seed: 'mut', result: 'victory', room: 6, date: 'x' });
    first.settings.volume = 0.01;
    first.unlockedUpgrades.push('ember_edge');
    const second = loadSave(mem);
    expect(second.history.length).toBe(1);
    expect(second.settings.volume).toBe(0.8);
    expect(second.unlockedUpgrades).toEqual([]);
  });

  it('缺省 storage 时安全探测 globalThis.localStorage', () => {
    const mem = new MemStorage();
    withMockLocalStorage(mem, () => {
      expect(loadSave()).toEqual(defaultSave());
      const save = updateSettings(defaultSave(), { muted: true, volume: 0.3 });
      expect(storeSave(save)).toBe(true);
      expect(mem.raw(SAVE_STORAGE_KEY)).not.toBeNull();
      expect(loadSave()).toEqual(save);
    });
  });

  it('没有 localStorage 时 loadSave 回退默认、storeSave 返回 false', () => {
    withMockLocalStorage(undefined, () => {
      expect(loadSave()).toEqual(defaultSave());
      expect(storeSave(defaultSave())).toBe(false);
    });
  });

  it('localStorage 属性访问抛错时也安全回退', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        get(): StorageLike {
          throw new Error('SecurityError');
        },
        configurable: true,
      });
      expect(loadSave()).toEqual(defaultSave());
      expect(storeSave(defaultSave())).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
      else delete (globalThis as unknown as { localStorage?: StorageLike }).localStorage;
    }
  });
});

describe('storeSave 读写往返', () => {
  it('写入 SAVE_STORAGE_KEY 并可原样读回', () => {
    const mem = new MemStorage();
    const save: SaveData = {
      version: 1,
      bestRoom: 5,
      bestFloor: 6,
      victories: 1,
      runs: 7,
      unlockedUpgrades: ['ember_edge', 'frost_touch', 'gale_crit'],
      settings: { snapTurnDeg: 30, teleportEnabled: false, seatedMode: true, muted: true, volume: 0.35, mouseSensitivity: 2.5 },
      lastSeed: 'round-trip',
      history: [{ seed: 'round-trip', result: 'defeat', room: 5, date: '2026-02-02T00:00:00.000Z' }],
    };
    expect(storeSave(save, mem)).toBe(true);
    expect(mem.raw(SAVE_STORAGE_KEY)).toBe(JSON.stringify(save));
    expect(loadSave(mem)).toEqual(save);
  });

  it('storeSave 写入前会净化非法字段', () => {
    const mem = new MemStorage();
    const base = defaultSave();
    const bad = {
      ...base,
      runs: -5,
      victories: 1.5,
      unlockedUpgrades: ['nope', 'gale_crit'] as unknown as UpgradeId[],
      settings: { ...base.settings, volume: 9, snapTurnDeg: 60 as unknown as 45 },
    } as unknown as SaveData;
    expect(storeSave(bad, mem)).toBe(true);
    const loaded = loadSave(mem);
    expect(loaded.runs).toBe(0);
    expect(loaded.victories).toBe(1);
    expect(loaded.unlockedUpgrades).toEqual(['gale_crit']);
    expect(loaded.settings.volume).toBe(1);
    expect(loaded.settings.snapTurnDeg).toBe(45);
  });

  it('storage.setItem 抛错时返回 false 而不抛出', () => {
    const broken: StorageLike = {
      getItem(): string | null {
        return null;
      },
      setItem(): void {
        throw new Error('QuotaExceeded');
      },
    };
    expect(() => storeSave(defaultSave(), broken)).not.toThrow();
    expect(storeSave(defaultSave(), broken)).toBe(false);
  });
});

describe('recordRun 结算合并', () => {
  it('victory：更新 runs/victories/bestRoom/bestFloor/lastSeed/history/unlockedUpgrades，且不修改入参', () => {
    const engine = playToVictory('save-victory-seed');
    const state = engine.state;
    expect(state.phase).toBe('victory');
    expect(state.roomIndex).toBe(6);
    expect(state.stats.roomsCleared).toBe(TOTAL_ROOMS);

    const before: SaveData = defaultSave();
    const beforeJson = snapshot(before);
    const date = '2026-01-02T03:04:05.000Z';
    const next = recordRun(before, state, date);

    expect(snapshot(before)).toBe(beforeJson);
    expect(next).not.toBe(before);
    expect(next.settings).not.toBe(before.settings);
    expect(next.runs).toBe(1);
    expect(next.victories).toBe(1);
    expect(next.bestRoom).toBe(6);
    expect(next.bestFloor).toBe(7);
    expect(next.lastSeed).toBe('save-victory-seed');
    expect(next.history).toEqual([{ seed: 'save-victory-seed', result: 'victory', room: 6, date }]);

    const expectedUnlocked = UPGRADE_IDS.filter((id) => (state.upgrades[id] ?? 0) > 0);
    expect(next.unlockedUpgrades).toEqual(expectedUnlocked);
    expect(next.unlockedUpgrades.length).toBeGreaterThan(0);
    expect(next.settings).toEqual(before.settings);
  });

  it('defeat：只累加 runs 与最佳记录，不增加 victories', () => {
    const engine = playToDefeatInRoom2('save-defeat-seed');
    const state = engine.state;
    expect(state.phase).toBe('defeat');
    expect(state.roomIndex).toBe(2);

    const before: SaveData = {
      ...defaultSave(),
      bestRoom: 4,
      bestFloor: 5,
      victories: 2,
      runs: 8,
      lastSeed: 'old-seed',
    };
    const beforeJson = snapshot(before);
    const next = recordRun(before, state, '2026-01-03T00:00:00.000Z');
    expect(snapshot(before)).toBe(beforeJson);
    expect(next.runs).toBe(9);
    expect(next.victories).toBe(2);
    expect(next.bestRoom).toBe(4);
    expect(next.bestFloor).toBe(5);
    expect(next.lastSeed).toBe('save-defeat-seed');
    expect(next.history).toEqual([
      { seed: 'save-defeat-seed', result: 'defeat', room: 2, date: '2026-01-03T00:00:00.000Z' },
    ]);
    expect(next.unlockedUpgrades).toEqual(UPGRADE_IDS.filter((id) => (state.upgrades[id] ?? 0) > 0));
  });

  it('defeat 在更高房间时刷新 bestRoom，但 bestFloor 取已清房数', () => {
    const engine = new RunEngine('save-defeat-room5');
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0);
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0); // 进入 2 号房，已清 2 间
    engine.debugSkipToRoom(5); // 直接跳到 5 号房：不清房不增加 roomsCleared
    engine.debugSetPlayerHp(0);
    engine.update(0.05, { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false });
    expect(engine.state.phase).toBe('defeat');
    const next = recordRun(defaultSave(), engine.state, '2026-01-04T00:00:00.000Z');
    expect(next.runs).toBe(1);
    expect(next.victories).toBe(0);
    expect(next.bestRoom).toBe(5);
    expect(next.bestFloor).toBe(2);
    expect(next.history[0]).toEqual({
      seed: 'save-defeat-room5',
      result: 'defeat',
      room: 5,
      date: '2026-01-04T00:00:00.000Z',
    });
  });

  it('连续结算累积： victories/runs/best 取最大/解锁集合取并集/历史按旧→新追加，且不改动前一份结果', () => {
    const victoryEngine = playToVictory('save-accum-victory');
    const defeatEngine = playToDefeatInRoom2('save-accum-defeat');
    const save0 = defaultSave();
    const save0Json = snapshot(save0);

    const save1 = recordRun(save0, victoryEngine.state, '2026-01-05T00:00:00.000Z');
    const save1Json = snapshot(save1);
    const save2 = recordRun(save1, defeatEngine.state, '2026-01-06T00:00:00.000Z');

    expect(snapshot(save0)).toBe(save0Json);
    expect(snapshot(save1)).toBe(save1Json);

    expect(save2.runs).toBe(2);
    expect(save2.victories).toBe(1);
    expect(save2.bestRoom).toBe(6);
    expect(save2.bestFloor).toBe(7);
    expect(save2.lastSeed).toBe('save-accum-defeat');
    expect(save2.history.map((h) => h.seed)).toEqual(['save-accum-victory', 'save-accum-defeat']);
    expect(save2.history.map((h) => h.result)).toEqual(['victory', 'defeat']);

    const unlockedVictory = UPGRADE_IDS.filter((id) => (victoryEngine.state.upgrades[id] ?? 0) > 0);
    const unlockedDefeat = UPGRADE_IDS.filter((id) => (defeatEngine.state.upgrades[id] ?? 0) > 0);
    const expectedUnion = UPGRADE_IDS.filter(
      (id) => unlockedVictory.includes(id) || unlockedDefeat.includes(id),
    );
    expect(save2.unlockedUpgrades).toEqual(expectedUnion);
    expect(save1.unlockedUpgrades).toEqual(unlockedVictory);
  });

  it('history 超过 20 条时丢弃最旧记录', () => {
    let save = defaultSave();
    const engine = new RunEngine('save-history-cap');
    engine.debugKillAllEnemies();
    engine.chooseUpgrade(0);
    engine.debugSkipToRoom(1);
    engine.debugSetPlayerHp(0);
    engine.update(0.05, { moveX: 0, moveZ: 0, turn: 0, attack: false, block: false, skill: false });
    const state: RunState = engine.state;
    expect(state.phase).toBe('defeat');
    for (let i = 0; i < 25; i++) {
      const prev = save;
      const prevJson = snapshot(prev);
      save = recordRun(prev, { ...state, seed: `cap-seed-${i}` }, `2026-02-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`);
      expect(snapshot(prev)).toBe(prevJson);
    }
    expect(save.runs).toBe(25);
    expect(save.history.length).toBe(20);
    expect(save.history[0]?.seed).toBe('cap-seed-5');
    expect(save.history[19]?.seed).toBe('cap-seed-24');
    expect(save.lastSeed).toBe('cap-seed-24');
  });

  it('victory 与 defeat 之外的 phase 按 defeat 计入（防御性）', () => {
    const engine = new RunEngine('save-reward-phase');
    engine.debugKillAllEnemies();
    expect(engine.state.phase).toBe('reward');
    const next = recordRun(defaultSave(), engine.state, '2026-01-07T00:00:00.000Z');
    expect(next.runs).toBe(1);
    expect(next.victories).toBe(0);
    expect(next.history[0]?.result).toBe('defeat');
    expect(next.history[0]?.room).toBe(0);
  });
});

describe('updateSettings', () => {
  it('返回新对象，合并并净化 settings，不修改入参', () => {
    const save = defaultSave();
    const beforeJson = snapshot(save);
    const next = updateSettings(save, {
      snapTurnDeg: 30,
      teleportEnabled: false,
      seatedMode: true,
      muted: true,
      volume: 2,
      mouseSensitivity: -1,
    });
    expect(snapshot(save)).toBe(beforeJson);
    expect(next).not.toBe(save);
    expect(next.settings).not.toBe(save.settings);
    expect(next).toEqual({
      ...save,
      settings: {
        snapTurnDeg: 30,
        teleportEnabled: false,
        seatedMode: true,
        muted: true,
        volume: 1,
        mouseSensitivity: 0.1,
      },
    });
    const next2 = updateSettings(next, { volume: 0.42 });
    expect(next2.settings.volume).toBe(0.42);
    expect(next2.settings.snapTurnDeg).toBe(30);
    expect(next.settings.volume).toBe(1);
  });

  it('非法 patch 字段不会污染设置', () => {
    const save = defaultSave();
    const next = updateSettings(save, {
      snapTurnDeg: 90 as unknown as 45,
      muted: 'yes' as unknown as boolean,
      volume: Number.NaN,
    });
    expect(next.settings.snapTurnDeg).toBe(45);
    expect(next.settings.muted).toBe(false);
    expect(next.settings.volume).toBe(0.8);
  });
});

describe('统一导出与模块卫生', () => {
  it('index.ts 统一导出关键公共 API', () => {
    expect(typeof RunEngine).toBe('function');
    expect(typeof Rng).toBe('function');
    expect(typeof hashSeed).toBe('function');
    expect(typeof generateRoomPlan).toBe('function');
    expect(typeof drawRewardOptions).toBe('function');
    expect(typeof isWalkableInArena).toBe('function');
    expect(typeof defaultSave).toBe('function');
    expect(typeof loadSave).toBe('function');
    expect(typeof storeSave).toBe('function');
    expect(typeof recordRun).toBe('function');
    expect(Array.isArray(UPGRADES)).toBe(true);
    expect(UPGRADES.length).toBe(12);
    expect(UPGRADE_IDS.length).toBe(12);
    expect(Object.keys(UPGRADE_BY_ID).length).toBe(12);
    expect(ENEMY_DEFS.stalker.maxHp).toBe(30);
    expect(ENEMY_DEFS.cinder.maxHp).toBe(22);
    expect(ENEMY_DEFS.warden.maxHp).toBe(55);
    expect(BOSS_DEF.maxHp).toBe(260);
    expect(ROOM_NAMES.length).toBe(7);
    expect(ROOM_NAMES.length).toBe(TOTAL_ROOMS);
    // 六个普通房模板；Boss 房由 BOSS_ROOM 单独描述。
    expect(ROOM_TEMPLATES.length).toBe(6);
    expect(ARENA.halfSize).toBe(9);
    expect(PLAYER_BASE.maxHp).toBe(100);
    expect(TOTAL_ROOMS).toBe(7);
  });

  it('src/core 与 src/data 没有任何 @babylonjs / node: / DOM 依赖', () => {
    const roots = [join(process.cwd(), 'src', 'core'), join(process.cwd(), 'src', 'data')];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && full.endsWith('.ts')) files.push(full);
      }
    };
    for (const root of roots) walk(root);
    expect(files.length).toBeGreaterThanOrEqual(7);
    const forbidden: Array<[string, RegExp]> = [
      ['@babylonjs', /@babylonjs/],
      ['node: import', /from\s+['"]node:/],
      ['document/window', /\b(document|window)\./],
      ['console', /\bconsole\./],
    ];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const [label, pattern] of forbidden) {
        expect(pattern.test(text), `${file} 不应包含 ${label}`).toBe(false);
      }
    }
  });
});
