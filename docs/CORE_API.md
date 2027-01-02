# 《余烬回廊》玩法核心 API（渲染层对接文档）

> 适用版本：`src/core/**` + `src/data/content.ts`（纯 TypeScript，**无** `@babylonjs`、无 DOM、无 Node API、无 `any`）。
> 渲染层（Babylon 第一人称 / 平面预览 / VR）只需 `import { ... } from '../core'`（统一出口 `src/core/index.ts`）。
> 本文档中的数值与 `src/data/content.ts` 保持一致；若有出入，以源码常量为准并通过 `UPGRADE_BY_ID` / `ENEMY_DEFS` / `BOSS_DEF` / `PLAYER_BASE` 读取。

---

## 1. 模块列表

| 文件 | 内容 |
| --- | --- |
| `src/core/rng.ts` | 种子规范化、`hashSeed`、`Rng`（mulberry32）、`RandomSource` 接口 |
| `src/core/geometry.ts` | 平面 (x,z) 几何：角度规范化、朝向向量、圆形碰撞、场地边界、障碍推出 |
| `src/core/types.ts` | 全部公共类型：输入、状态、事件、升级 / 敌人 / 房间数据、存档 |
| `src/data/content.ts` | 全部数值常量：`PLAYER_BASE`、`UPGRADE_VALUES`、`UPGRADES`、`UPGRADE_BY_ID`、`ENEMY_DEFS`、`BOSS_DEF`、`ROOM_TEMPLATES`、`BOSS_ROOM_TEMPLATE`、`ROOM_NAMES`、场地 / 上限常量 |
| `src/core/rooms.ts` | `generateRoomPlan(seed, roomIndex)`、`drawRewardOptions(seed, roomIndex, upgrades)`、`isPillarLayoutValid` |
| `src/core/run.ts` | `RunEngine`：整局状态机与 `update`（玩家、敌人 AI、弹丸、状态效果、事件、奖励、结算、调试辅助） |
| `src/core/save.ts` | `defaultSave`、`loadSave`、`storeSave`、`recordRun`、`updateSettings`、存档常量 |
| `src/core/index.ts` | `export *` 全部上述模块（类型 + 值） |

测试：`tests/core-engine.test.ts`、`tests/core-save.test.ts`（Vitest）。

---

## 2. 坐标系、yaw 与 InputState

### 2.1 平面约定

- 战场是 **x/z 平面**上的方形：x、z ∈ [-9, 9]（`ARENA.halfSize = 9`，18m × 18m，中心在原点）。
- x 为右，z 为前；**yaw = 0 时 forward = (0, +1)**。
- 公式（`geometry.ts`）：
  - `forward(yaw) = (sin(yaw), cos(yaw))` → `forwardX(yaw)` / `forwardZ(yaw)`
  - `right(yaw) = (cos(yaw), -sin(yaw))`
  - yaw 增大 = 向右（+x 方向）旋转；**yaw 规范化到 (-π, π]**（`normalizeAngle`，非有限值 → 0）。
  - 从 A 指向 B 的 yaw：`yawFromTo(ax, az, bx, bz) = atan2(bx-ax, bz-az)`。
- 出生点：玩家每房（含 Boss 房）`(x, z, yaw) = PLAYER_SPAWN = (0, 6, π)` → 面向 -z、朝场地中心。Boss 出生点 `BOSS_SPAWN = (0, -4.2)`，yaw = `atan2(0-0, 6-(-4.2)) = 0`（面向 +z、朝玩家）。
- 渲染层把 (x, z) 映射到引擎坐标时请保持同一旋转方向；例如 Babylon 左手系可直接用 `x → +X, z → +Z`，角色模型前向转到 yaw 对应方向时用 `rotation.y = atan2(fx, fz)` 的反解（即与 core yaw 一致的旋转约定）。core 不对渲染映射做任何假设。
- 所有距离判定均为**圆心到圆心**（欧氏距离）。坐标与伤害在 `state` 中可能带浮点尾差（位置约 1e-4、伤害四舍五入到 0.01），比较请用容差。

### 2.2 InputState

```ts
interface InputState {
  moveX: number;          // 水平移动：右为正（相对当前 yaw），建议 [-1, 1]
  moveZ: number;          // 纵向移动：前为正（相对当前 yaw），建议 [-1, 1]
  turn: number;           // yaw 角速度（弧度/秒）：本帧 yaw += turn * dt（绝对值朝向请用 engine.setYaw）
  attack: boolean;        // 按住 = 冷却就绪时自动出手（自动索敌）
  block: boolean;         // 按住 = 格挡；false→true 的上升沿开启 0.18s 弹反窗口
  skill: boolean;         // 按住状态；内部上升沿触发余烬冲刺（需先松开再按才能再次释放）
  attackDirX?: number;    // 可选：覆盖本次自动索敌的方向（无需归一化；(0,0) 或非有限值视为未提供）
  attackDirZ?: number;
}
```

- 移动：`len = hypot(moveX, moveZ)`，若 `len > 1` 则归一化（防止斜向加速）。方向 = `right * moveX + forward * moveZ`，即 `dirX = cos(yaw)*moveX + sin(yaw)*moveZ`，`dirZ = -sin(yaw)*moveX + cos(yaw)*moveZ`。速度为 `player.moveSpeed`（格挡中 ×0.5）。非有限输入按 0 处理。
- `turn`：每帧 yaw 增量 = `turn * dt`（弧度），`turn = 0` 时 yaw 不变；也可用 `setYaw(rad)` 直接设定（VR 瞬转 / 鼠标直接映射时用）。非有限值忽略。
- `attack` / `block` / `skill` 的 `true` 表示"按住"；请直接传当前按键状态，不要只在按下瞬间传一次。
- **边沿触发规则**：`block` 与 `skill` 仅在 `false → true` 的帧生效（`prevBlockHeld` / `prevSkillHeld` 由引擎内部记录）。
  - 换房后（`chooseUpgrade` 成功进入下一房），上一房一直按住的 `block` / `skill` 不算新的按下：渲染层应要求玩家松开后再按（也可以在下一次 `update` 前把输入置为 `false` 一帧）。
  - 初始建房 / `debugSkipToRoom` 后，第一次 `update` 传 `true` 即视为按下。
- **弹反不能无脑刷**：按住格挡只有第一次按下（上升沿）开 0.18s 窗口；弹反成功后窗口立即归零，并进入 `parryCooldown = 0.3s` 的弹反锁定（`player.parryCooldownRemaining > 0`）。锁定期间再次按下不会开窗（仍可格挡减伤），必须等锁定结束（0.3s）后重新松开→按下才有新窗口。

---

## 3. RunEngine

```ts
new RunEngine(seed?: string, options?: { combatRng?: RandomSource })
```

- `seed`：任意字符串；经 `normalizeSeed` 规范化：非字符串 / 空串 / 纯空白 → `DEFAULT_SEED = 'ember-corridor'`；去首尾空白；截断到 128 字符。`state.seed` 保存规范化后的值。
- `options.combatRng`：可选注入随机源（仅用于**暴击**与**回响**判定）。缺省 `new Rng(hashSeed(seed + '|combat'))`。房间布局、出生点、奖励选项始终由 `seed` 确定性派生，不受注入随机源影响。
- 同 seed 的 `RunEngine`：房间障碍、敌人出生点 / 类型 / 数量、奖励选项完全一致；不同 seed（如 `'seed-a'` vs `'seed-b'`）房间布局 / 奖励大概率不同。

### 3.1 公共成员

```ts
class RunEngine {
  readonly state: RunState;                        // 整局状态（普通可 JSON 序列化对象；按只读使用）
  update(dtSeconds: number, input: InputState): void;
  chooseUpgrade(index: number): boolean;
  setYaw(rad: number): void;                       // 直接设定 yaw（规范到 (-π, π]；非有限值忽略）
  isWalkable(x, z, radius = PLAYER_BASE.radius, includeEnemies = false): boolean;
  getSnapshot(): RunState;                         // 深拷贝（JSON 往返），与引擎内部互不影响

  // —— 自动化验收 / 调试辅助（不参与正常玩法，不写入存档）——
  debugKillAllEnemies(): void;
  debugSetPlayerHp(hp: number): void;
  debugSkipToRoom(index: number): void;
  debugSetInvincible(enabled: boolean): void;
}
```

- 重新开一局：直接 `new RunEngine(newSeed)`（或 `startNextRun` 不必需，请直接 new）。

### 3.2 update(dtSeconds, input)

1. **每次调用开始时清空 `state.events`**（`events.length = 0`）。
2. 若 `state.phase !== 'combat'`：只同步内部 `prevBlockHeld/prevSkillHeld`（避免暂停期间按住被当成新的按下）并返回；不推进任何计时（敌人、弹丸、灼烧、冻结、特效 ttl 全部静止）。**reward / victory / defeat 阶段不推进战斗**。
3. `dt`：非有限值或负数视为 0（只清空事件后返回）；否则钳制到 `[0, MAX_DT = 0.05]`。渲染层可传真实帧间隔，引擎会把单帧最长按 0.05s 结算（卡顿会慢放而非穿墙）。
4. `dt > 0` 时执行一帧 `step`，顺序如下（同帧内顺序是确定性的）：

   1. **死亡检查**：`player.hp <= 0 || !player.alive` → 触发 `defeat` 并返回。
   2. `stats.elapsed += dt`（仅战斗阶段累计，毫秒取整）。
   3. **玩家计时器递减**：`attackCooldown`、`skillCooldown`、`invulnerableRemaining`、`parryCooldownRemaining`、`parryWindowRemaining`（均 `max(0, x - dt)`）。
   4. **格挡 / 弹反窗口**：`blockHeld` 为 true 时 `blocking = true`，若为上升沿且 `parryCooldownRemaining <= 0` → `parryWindowRemaining = 0.18`；否则 `blocking = false`、`parryWindowRemaining = 0`。
   5. **转向与移动**：`yaw += turn*dt`；按 2.2 的公式移动，先与障碍 / 边界推出（`resolveCirclePosition`），再被存活敌人圆推出并再次推出（2 轮迭代），所以玩家不会穿过障碍、不会越出战场、也不会和敌人圆心重叠。
   6. **余烬冲刺**：`skillHeld && !prevSkillHeld && skillCooldown <= 0` → `castSkill()`。
   7. （清房检查）**攻击**：`input.attack === true && attackCooldown <= 0` → `playerAttack(input)`。
   8. （清房检查）**敌人状态效果**（减速 / 灼烧跳伤）→ （清房检查）**敌人 AI**（状态计时、冻结 / 硬直 / 预警 / 移动）→ **敌人间分离**（`separateEnemies`）。
   9. （清房检查）**弹丸**推进与命中 → （清房检查）**特效 ttl 递减**。
   10. （清房检查）若 `enemies` 为空：普通房 → `phase = 'reward'` 并 `drawRewardOptions`（见 §6）；Boss 房 → 已在击杀时直接 `victory`。

   说明：玩家攻击命中后目标若在本次结算中死亡，房间清空检查在**同一次 step 的后续检查点**立即生效，`state.phase` 可在本帧内变为 `reward`（或 Boss 死亡时为 `victory`），当帧剩余的处理（其余敌人 AI 等）不再执行。

### 3.3 chooseUpgrade(index)

- 仅当 `phase === 'reward'`、`index` 为 `rewardOptions` 的合法整数下标、且该升级当前层数 `< maxStacks`、且 `roomIndex < 6` 时生效，返回 `true`；其余任何情况返回 `false` 且不修改状态（包括非整数、越界、负下标）。
- 生效时的动作（按顺序）：
  1. `upgrades[id] += 1`；若为 `ember_heart`：`maxHp += 20`，`hp = min(maxHp, hp + 20)`（**旧 hp ≤ 旧 maxHp 故必然完整回复 20 点**，不会溢出）。
  2. 重新计算派生数值（`refreshDerived`），`hp` 钳到 `maxHp`。
  3. 清空 `rewardOptions`，压入事件 `rewardChosen { upgradeId, upgradeName, stacks, roomIndex, nextRoomIndex: roomIndex+1 }`。
  4. `enterRoom(roomIndex+1, false)`：重建下一房（或 6 号 Boss 房）——生成障碍与敌人、玩家回到 `(0, 6, π)`、清空 `enemies / projectiles / effects / rewardOptions`、重置冷却与格挡状态、`phase = 'combat'`、`blocking = false`、`parry* / invulnerable / attackCooldown / skillCooldown = 0`。**candidate 的 HP、maxHp、upgrades、stats、frostPrison、已损失生命都保留**。
  5. 若为 `ember_heart`：压入 `heal { amount: 20, hpAfter: hp(此时), x, z, reason: 'ember_heart' }` 与特效 `heal`。
  6. **进房回复**：`roomHeal = round2(maxHp * 0.15)`，`actual = round2(min(maxHp - hp, roomHeal))`；`actual > 0` 时 `hp += actual`，压入 `heal { amount: actual, hpAfter, x, z, reason: 'roomAdvance' }` 与特效 `heal`。
- 注意：`chooseUpgrade` **不**清空 `state.events`，其追加的 `rewardChosen / heal` 事件会保留到下一次 `update` 开始时才被清空。若渲染层需要单独处理，请在调用前手动记录或直接读 `state.events`。进房回复 15% 对 Boss 奖励也生效（第 6 次三选一后进入 Boss 房同样回复 15%）。
- 每局共 6 次三选一（清空普通房 0..5 各一次）；Boss 房无奖励。

### 3.4 isWalkable(x, z, radius = 0.45, includeEnemies = false)

- 返回该圆（圆心 (x, z)、半径 `radius`；缺省玩家半径 0.45）是否可站立：
  - `includeEnemies = false`（VR 传送默认）：检查 **场地边界**（圆完全在 [-9, 9] 内，含边界）与 **不与任何圆形障碍重叠**（相切允许）；非有限坐标 → `false`；`radius` 非有限或为负 → 用 0.45。
  - `includeEnemies = true`：额外要求不与任何存活敌人重叠（圆心距 ≥ `radius + enemy.radius`，相切允许）。
- 判断使用容差 `ANGLE_EPSILON = 1e-9`，边界与相切视为合法。
- 例：`isWalkable(8.5, 0, 0.4) === true`；`isWalkable(8.5, 0, 1.0) === false`（8.5+1.0 > 9）。

### 3.5 调试辅助（自动化验收用，不参与正常玩法与存档）

| 方法 | 行为 |
| --- | --- |
| `debugKillAllEnemies()` | 仅 `phase === 'combat'` 且场上有存活敌人时有效：对当前全部存活敌人依次走**正常伤害 / 死亡流程**（每击固定 14 点、非暴击、来源 `'attack'`，反复直到目标死亡），Boss 同样可杀并进入 `victory`；普通房清空进入 `reward` 并正常生成 `rewardOptions`、`roomClear` 事件。会正常累计 `stats.kills / embers / damageDealt`、`roomsCleared`，若拥有 `ember_nova` 也会正常触发爆炸（可能提前击杀其他敌人，但被爆炸击杀的敌人不再连锁爆炸）。**不**产生 `attack / enemyWindup` 等事件，只有 `hit / crit / enemyDeath / nova / roomClear / victory / bossPhase` 等真实结算事件。非 combat 阶段调用会被忽略。 |
| `debugSetPlayerHp(hp)` | 设置当前生命：非有限值忽略；钳制到 `[0, maxHp]`，四舍五入到 0.01；`hp > 0` 时清除死亡标记 `alive = true`；`hp <= 0` 时**不改 phase**，在**下一次 `update`** 进入 `defeat`（发 `defeat` 事件）。已处于 `defeat` 时需配合 `debugSkipToRoom` 重新开始。 |
| `debugSkipToRoom(index)` | `index` 为整数且 `0 <= index <= 6` 时：重建并跳转到该房（`enterRoom(index, true)`）：清空弹丸 / 特效 / rewardOptions，玩家回 `(0, 6, π)` 并重置冷却，`phase = 'combat'`，敌人按种子重新生成；**保留 HP、maxHp、upgrades 及派生数值、stats 与计时器**。非法 index（非整数 / 越界 / 非数字）忽略。若 HP ≤ 0，下一次 `update` 仍进入 `defeat`。跳过房不会推进 `roomsCleared`，它由后续清房时的 `roomIndex + 1` 计算。 |
| `debugSetInvincible(enabled)` | 开启后玩家不受任何伤害（弹反判定仍先生效：窗口内命中依旧弹反并硬直攻击者；其余攻击不扣血、不产生 `playerHit / block` 事件）。关闭后恢复正常。不写入 `state` / 存档。 |

---

## 4. state（RunState）完整字段

```ts
interface RunState {
  seed: string;                 // 规范化后的种子
  phase: 'combat' | 'reward' | 'victory' | 'defeat';
  roomIndex: number;            // 0..5 普通房，6 Boss 房
  totalRooms: number;           // 7（6 普通房 + 1 Boss 房）
  room: RoomState;
  player: PlayerState;
  enemies: EnemyState[];
  projectiles: ProjectileState[];
  effects: EffectState[];
  upgrades: Record<UpgradeId, number>;   // 12 个 id 全在，层数 0..2
  rewardOptions: UpgradeId[];           // 仅 phase==='reward' 时为 1..3 个不重复 id；其余 []
  frostPrison: FrostPrisonState;        // { hits, required }
  stats: RunStats;
  events: GameEvent[];                  // 本帧事件（见 §8）
}
```

### 4.1 room

| 字段 | 说明 |
| --- | --- |
| `index` | 0..6 |
| `name` | 中文房名（见 §10.5） |
| `isBoss` | 是否 Boss 房（index 6） |
| `cleared` | 普通房清空（进入 reward）时为 true；Boss 房胜利时为 true |
| `obstacles` | `{ x, z, r }[]`，本房圆形柱（带种子抖动；Boss 房也有 4 根柱） |

### 4.2 player

| 字段 | 说明 |
| --- | --- |
| `x, z` | 位置（米）；每房出生 `(0, 6)` |
| `yaw` | 弧度，(-π, π]；forward = (sin, cos)；出生 π |
| `radius` | 0.45 |
| `hp, maxHp` | 当前 / 最大生命（maxHp = 100 + 20 × ember_heart 层数） |
| `alive` | 是否存活 |
| `blocking` | 当前是否按住格挡（reward / victory / defeat 时 false） |
| `parryWindowRemaining` | 弹反窗口剩余（秒），初始按下瞬间 0.18，逐帧递减 |
| `parryCooldownRemaining` | 弹反成功后的防刷锁定剩余（秒），0.3s 起；>0 时不能弹反但仍可格挡 |
| `blockReduction` | 格挡减伤比例（0.70 ~ 0.95）= min(0.95, 0.7 + 0.25 × frost_armor 层数)；与是否正在格挡无关 |
| `invulnerableRemaining` | 余烬冲刺无敌帧剩余（秒）；>0 时 `damagePlayer` 直接忽略且不产生事件/特效 |
| `attackCooldown` | 攻击剩余冷却（秒）；≤ 0 可出手 |
| `attackCooldownMax` | 当前桌面攻击冷却总时长 = 0.55 × 0.85^gale_dance 层数（1 层 0.4675，2 层 0.397375）；VR `meleeSweep` 挥砍不受冷却限制也不写入冷却 |
| `skillCooldown` | 技能剩余冷却（秒） |
| `skillCooldownMax` | 恒 6 |
| `damage` | 基础攻击伤害 14（不随升级变化；升级以倍率 / 附加效果体现） |
| `critChance` | 0.05 + 0.10 × gale_crit 层数（0.05 / 0.15 / 0.25） |
| `critMultiplier` | 2.0 |
| `moveSpeed` | 4.2 × (1 + 0.12 × gale_feather 层数)（4.2 / 4.704 / 5.208） |

### 4.3 enemies（`EnemyState`）

| 字段 | 说明 |
| --- | --- |
| `id` | 本局唯一递增 id（1 起） |
| `kind` | `'stalker' \| 'cinder' \| 'warden' \| 'boss'` |
| `name` | 中文名 |
| `isBoss` | kind === 'boss' |
| `x, z` | 位置 |
| `yaw` | 朝向，(-π, π]；**正面 = (sin(yaw), cos(yaw))**；warden 正面减伤与渲染都读它；AI 会转向（见 §10.4） |
| `radius` | 碰撞半径：stalker 0.45 / cinder 0.4 / warden 0.55 / boss 1.0 |
| `hp, maxHp` | 当前 / 最大生命 |
| `state` | `'chase' \| 'windup' \| 'recover' \| 'stagger' \| 'frozen'`（冻结优先于硬直，每帧先判冻结） |
| `pendingAttack` | 正在预警的招式：`'melee' \| 'shot' \| 'slam' \| 'fan' \| 'ring' \| null` |
| `windupRemaining` | 预警剩余时间（秒）；仅 windup 时 > 0，到 ≤ 1e-9 的帧结算 |
| `windupDuration` | 当前 / 最近一次预警的总时长（画进度条：1 - windupRemaining/windupDuration） |
| `staggerRemaining` | 硬直剩余（秒）；>0 时 state 为 `'stagger'`，不能移动 / 攻击，保留受击状态 |
| `frozenRemaining` | 冻结剩余（秒）；>0 时 state 为 `'frozen'`，不能移动 / 攻击 / 转向，仍受伤害 |
| `attackCooldownRemaining` | 距下次可出手的冷却（秒） |
| `recoverRemaining` | 收招剩余（秒）；仅 state === 'recover' 时 > 0 |
| `burnStacks` | 灼烧层数（= 命中时的 ember_edge 层数；0 表示无灼烧） |
| `burnRemaining` | 灼烧剩余时间（秒，初始 3.0，逐帧递减；≤ 0 时清 stacks / 计时器） |
| `burnTickTimer` | 距下次跳伤（秒）；首次附上时为 1.0，之后每跳 `+1.0`，**刷新持续时间时不重置** |
| `slowStacks` | 减速层数（= 命中时的 frost_touch 层数；0 无减速） |
| `slowRemaining` | 减速剩余（秒，初始 2.5；≤ 0 时清 stacks） |
| `phase` | Boss 阶段 1 / 2；非 Boss 恒 1 |
| `enraged` | Boss 是否已进入阶段 2；非 Boss 恒 false |
| `patternIndex` | 仅 Boss：下一次攻击在阶段循环中的下标 |
| `strafeSign` | cinder 横移方向 1 / -1（被挡后翻转）；其余为 1 |

- 已死亡敌人立即从 `enemies` 数组移除（事件 `enemyDeath` 已发出），渲染层按数组内容绘制即可。
- 受击 / 预警反馈：`effects`（闪现伤害数字 / 爆炸 / 硬直等）与 `events`（`hit / crit / enemyWindup / enemyShoot`）；`state === 'windup'` 时用 `windupRemaining / windupDuration` 或 `pendingAttack` 画预警圈 / 扇形提示；Boss `slam` 预警半径 = `BOSS_DEF.slam.radius = 3.2`（圆心距判定，不另加玩家半径）。

### 4.4 projectiles（`ProjectileState`）

| 字段 | 说明 |
| --- | --- |
| `id` | 本局唯一递增 |
| `ownerId` | 发射者敌人 id（用于弹反硬直归属；发射者已死则弹反只产生 `parry` 事件不硬直任何人） |
| `ownerKind` | 发射者种类 |
| `attack` | `'cinder' \| 'fan' \| 'ring'`（用于渲染区分弹丸外观 / 伤害） |
| `x, z, vx, vz` | 位置与速度（米/秒）；每帧 `x += vx*dt` |
| `speed` | 速率（5.5 / 5.0 / 4.2） |
| `damage` | 命中玩家时的伤害（11 / 12 / 10） |
| `radius` | 弹丸半径（0.24 / 0.28 / 0.26） |
| `remainingLife, maxLife` | 剩余寿命 / 总寿命（秒；cinder 3.0、Boss 弹幕 4.0；≤ 0 移除） |

- 弹丸每帧：推进 → 寿命 ≤ 0 移除 → **圆心不在场地内或碰到障碍（含半径）即移除**（不反弹、不造成伤害）→ 与玩家圆（半径和）相交则结算一次 `damagePlayer` 并移除（无论命中 / 格挡 / 弹反 / 无敌闪避都移除）。弹丸间不碰撞。上限 60 发，达到后新弹丸不生成（`enemyShoot.count` 只计实际生成数）。

### 4.5 effects（`EffectState[]`，短命视觉特效，供渲染层绘制）

```ts
{ id, kind: EffectKind, x, z, ttl, maxTtl, radius, text? }
```

- `ttl` 每帧递减，≤ 0 移除；**reward / victory / defeat 阶段不衰减**。上限 64（超出丢最旧）。`text` 为伤害数字 / 回复量（`hit / crit / burn / heal`）。
- 归一化进度建议 `alpha = ttl / maxTtl`、`scale = 1 - ttl/maxTtl`。

| kind | 触发 | ttl | radius | text |
| --- | --- | --- | --- | --- |
| `hit` | 普通命中（非暴击） | 0.18 | 0.35 | 伤害 |
| `crit` | 暴击命中 | 0.28 | 0.6 | 伤害 |
| `burn` | 灼烧跳伤 | 0.2 | 0.4 | 伤害 |
| `explosion` | ember_nova 爆炸（位置 = 死亡敌人位置） | 0.45 | 3.0 | — |
| `parry` | 弹反成功（玩家位置） | 0.35 | 1.2 | — |
| `block` | 格挡减伤成功（玩家位置） | 0.25 | 0.8 | — |
| `playerHurt` | 玩家受伤（未格挡，玩家位置） | 0.3 | 0.8 | — |
| `skillStart` / `skillEnd` | 余烬冲刺起点 / 终点 | 0.35 | 1.6 | — |
| `freeze` | 永冻触发（敌人位置） | 0.3 | 敌人半径×1.8 | — |
| `slam` | Boss 重砸落地 | 0.35 | 3.2 | — |
| `phase` | Boss 进入阶段 2 | 0.7 | Boss 半径×3.2 = 3.2 | — |
| `death` | 敌人死亡 | 0.45 | 敌人半径×2.2 | — |
| `heal` | 回复（位置 = 玩家位置） | 0.5 | 1.0 | `+N` |

### 4.6 upgrades / frostPrison / stats

- `upgrades: Record<UpgradeId, number>`：12 个 id 全部存在，值 0..2。
- `frostPrison: { hits, required }`：永冻累计命中计数与所需次数（未拥有永冻 `required = 0`；1 层 `required = 4`；2 层 `required = 3`）。渲染层可画 `hits / required` 进度。
- `stats: { kills, embers, roomsCleared, elapsed, damageDealt }`：
  - `kills`：击杀数（Boss 也计 1）；`embers`：余烬 / score（stalker 10、cinder 12、warden 18、boss 100），仅结算统计。
  - `roomsCleared`：已清空房间数。普通房清空时 `= roomIndex + 1`（0..6），Boss 胜利时 `= 7`（TOTAL_ROOMS）。
  - `elapsed`：战斗阶段累计时长（秒，reward / victory / defeat 不增长）。
  - `damageDealt`：对敌人累计结算伤害（按每次结算值累加，不按剩余生命截断；含灼烧 / 爆炸 / 技能 / 回响）。

---

## 5. phase 流转

```
RunEngine(seed) ──► combat (room 0)
   │  update: 所有普通敌人死亡（包括被灼烧 / 爆炸 / 技能 / 调试击杀）
   ▼
 reward (roomIndex = 0..5；room.cleared = true；rewardOptions = 三选一；events 含 roomClear)
   │  chooseUpgrade(i) === true
   │    └─ 应用升级 → 进房回复 15% → enterRoom(roomIndex + 1) → phase = combat
   ▼
 combat (room 1..5) … 清空 → reward … 第 6 个普通房 (roomIndex = 5) 清空并选完升级 → combat (roomIndex = 6, Boss 房)
   │
   ├─ Boss 死亡（任意来源：攻击 / 回响 / 灼烧 / 爆炸 / 技能 / debugKillAllEnemies）──► victory（room.cleared = true, roomsCleared = 7, events 含 enemyDeath + victory）
   │
   └─ 玩家 hp ≤ 0（近战 / 重砸 / 弹丸；debugSetPlayerHp(≤0) 后下一次 update）──► defeat（events 含 playerHit（若由伤害导致）+ defeat；projectiles 清空）
```

- `victory` / `defeat` 之后 `update` 不再推进任何东西（只清空 events 并同步按键状态）；只读结算数据即可。
- 奖励阶段 `update` 同样不推进（不衰减特效、不走敌人）；渲染层显示奖励界面并调用 `chooseUpgrade`。
- 结算统计后调用 `recordRun(save, engine.state)` 合并存档（§9）。

---

## 6. 奖励三选一

```ts
drawRewardOptions(seed: string, roomIndex: number, upgrades: Readonly<Record<UpgradeId, number>>): UpgradeId[]
```

- 候选 = 所有 `upgrades[id] < maxStacks(2)` 的升级；用独立 RNG `new Rng(hashSeed(normalizeSeed(seed) + '|reward|' + roomIndex))` 做 Fisher–Yates 洗牌后取前 3 个；不足 3 个则全取（0 个则 `rewardOptions = []`）。**不重复、不含已满层、不消耗战斗随机流**。
- 同一 seed、同一 roomIndex、同一层数表 → 结果恒相同（重复清房 / 重复调用也确定）。
- `roomIndex` 取当前被清空的普通房（0..5）；第 6 次是清空 roomIndex 5 后的奖励。`state.rewardOptions` 在进入 `reward` 时写入；`chooseUpgrade` 成功后清空。
- 12 个升级最多各 2 层（共 24 层），一局只有 6 次选择，通常远未满层。

---

## 7. 玩家规则与升级数值

### 7.1 玩家基础（`PLAYER_BASE`）

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `maxHp` | 100 | 初始最大生命 |
| `damage` | 14 | 普通攻击基础伤害 |
| `attackCooldown` | 0.55 | 基础冷却；实际 = 0.55 × 0.85^gale_dance 层数 |
| `attackRange` | 3.0 | 自动索敌距离（圆心距） |
| `attackHalfAngleDeg` | 75 | 攻击锥半角（±75°，共 150°） |
| `critChance` | 0.05 | 基础暴击率 |
| `critMultiplier` | 2.0 | 暴击倍率 |
| `moveSpeed` | 4.2 | m/s |
| `blockMoveMultiplier` | 0.5 | 格挡中移速减半 |
| `blockReduction` | 0.7 | 格挡基础减伤 70% |
| `frostArmorBonus` | 0.25 | 霜甲每层 +25%（加法叠加） |
| `maxBlockReduction` | 0.95 | 格挡减伤上限（1 层即达 95%，2 层仍 95%） |
| `parryWindow` | 0.18 | 按下格挡的弹反窗口（秒） |
| `parryCooldown` | 0.3 | 弹反成功后的防刷锁定（秒） |
| `parryStagger` | 1.5 | 弹反普通敌人造成的硬直（秒）；Boss 0.75 |
| `skillRange` | 4.5 | 余烬冲刺最大距离（米） |
| `skillInvulnerable` | 0.4 | 冲刺无敌帧（秒） |
| `skillDamage` | 8 | 冲刺对起点 / 终点 1.6m 内敌人的伤害 |
| `skillRadius` | 1.6 | 冲刺伤害判定半径（圆心距） |
| `skillCooldown` | 6.0 | 冷却（秒），从按下瞬间起计 |
| `radius` | 0.45 | 玩家碰撞半径 |

### 7.2 普通攻击 / 暴击 / 回响（`playerAttack` → `resolvePlayerHit`）

1. 触发条件：`input.attack === true && player.attackCooldown <= 0`（按住即连续攻击，冷却就绪当帧出手；按住不会丢帧浪费）。每次出手 `attackCooldown = attackCooldownMax`，并发出 `attack` 事件（命中与否都发、都进冷却）。
2. 索敌方向：默认 `forward(yaw) = (sin yaw, cos yaw)`；若提供 `attackDirX/Z`（有限且长度 > 1e-6）则用其归一化方向。玩家原地不转身（yaw 不变）。
3. 目标选择：所有存活敌人中，满足 `距离 <= 3.0 + 1e-9` 且夹角 ≤ 75°（`dot(dir, aimed) + 1e-9 >= cos(75°)`）；取**距离最近**的一个（距离取平方比较，平局取数组靠前者）。**一次攻击只命中一个主目标**。没有目标则只发 `attack` 事件并进冷却。
4. 暴击：`combatRng.chance(player.critChance)`。
5. 主伤害计算（顺序固定，最后 `round2`）：
   `dmg = 14 × (暴击 ? 2.0 : 1)`
   - **烙印**：目标 `burnRemaining > 0 && burnStacks > 0` 时 × `(1 + 0.20 × ember_brand 层数)`；
   - **碎冰**：目标处于减速（`slowRemaining > 0 && slowStacks > 0`）、冻结（`frozenRemaining > 0`）或硬直（`staggerRemaining > 0`）任一状态时 × `(1 + 0.30 × frost_burst 层数)`；
   - **灰烬盾卫正面**：`kind === 'warden' && staggerRemaining <= 0 && state !== 'stagger'` 且玩家位于其正面 ±60° 内（`dot(warden.forward, normalize(player - warden)) + 1e-9 >= cos(60°)`）时 × `0.25`；背面 / 侧面 / 硬直（被弹反）期间全额。
   - 以上倍率乘法叠加后统一 round2，写入 `hit`（暴击另发 `crit`）事件并扣血。
6. 命中附魔（**仅当主伤害后目标仍存活**；击杀的一击不附加灼烧 / 减速、不累计永冻计数、不触发回响）：
   - **ember_edge**：`burnStacks = 层数`；`burnRemaining = 3.0`（刷新）；若此前未燃烧（`burnRemaining <= 0`）则 `burnTickTimer = 1.0`，否则保留原计时（刷新不重置跳伤节奏、不补跳）。
   - **frost_touch**：`slowStacks = 层数`；`slowRemaining = 2.5`（刷新）。
   - **frost_prison**：`frostPrison.hits = min(required, hits + 1)`（仅主攻击命中累计；回响 / 技能 / 灼烧 / 爆炸不计；跨敌人累计），达到 `required` 时冻结**当前目标** 1.2s（Boss 0.6s）并清零 `hits`。
7. **gale_echo**：`combatRng.chance(0.25 × 回响层数)` 时追加一次 `round2(主伤害结算值 × 0.6)` 的伤害（`source: 'echo'`，`echo: true`），**不暴击、不再过护盾 / 烙印 / 碎冰倍率、不触发命中附魔、不触发永冻计数、不再触发回响**。回响可能击杀目标，从而触发 `ember_nova`。回响只在主目标存活时判定（若回响把目标打死，主击的附魔已先附加，但目标已死）。

### 7.3 格挡与弹反（`damagePlayer`）

一次对玩家的伤害尝试（近战 `melee`、弹丸 `projectile`、重砸 `slam`）按以下顺序处理：

1. 非 combat 或玩家已倒下 → 忽略（`'ignored'`）。
2. **无敌帧**：`invulnerableRemaining > 0` → 完全免伤，不产生事件 / 特效（`'dodged'`）。
3. **弹反**：`blocking && parryWindowRemaining > 0 && parryCooldownRemaining <= 0` → 窗口立即归零、`parryCooldownRemaining = 0.3`；对发射者（按 `sourceId` 找存活敌人）施加硬直：普通敌人 1.5s、Boss 0.75s（硬直会打断其当前 windup，并使其 `pendingAttack = null`；warden 正面减伤失效）；生成 `parry` 特效（ttl 0.35，radius 1.2）并发出 `parry { x, z, sourceId, enemyKind, projectile }`。**不扣血、不产生 `playerHit` / `block`**。弹丸在弹反后直接消失（近战 / 重砸无弹丸）。若 `debugInvincible` 开启但处于弹反窗口内，仍优先弹反。
4. `debugInvincible` → 免伤且无事件（`'dodged'`）。
5. **格挡减伤**：`blocking` 为 true 时 `final = round2(amount × (1 - blockReduction))`、`negated = round2(amount - final)`；否则 `final = amount`、`negated = 0`。
6. `hp = round2(max(0, hp - final))`。
   - 被格挡：发 `block { damage: final, negated, hpAfter, source, sourceId, x, z }` 与 `playerHit { damage: final, negated, blocked: true, hpAfter, source, sourceId, x, z }`，特效 `block`。
   - 未格挡：发 `playerHit { damage: final, negated: 0, blocked: false, ... }`，特效 `playerHurt`。
   - 以上事件的 `x, z` 为玩家位置。
7. `hp <= 0` → `hp = 0`，`alive = false`，`phase = 'defeat'`（清空弹丸、发 `defeat` 事件）。在触发 `defeat` 的同一帧里，被击杀当次的 `playerHit` 事件先于 `defeat` 压入。

数值示例（基础值）：格挡时 9 → 2.7；11 → 3.3；Boss 重砸 18 → 5.4；Boss 弹幕 12 → 3.6、环形 10 → 3.0。1 层霜甲后减伤 95%：9 → 0.45、11 → 0.55、18 → 0.9、12 → 0.6、10 → 0.5。2 层仍为 95%。

### 7.4 余烬冲刺（`castSkill`）

- 触发：`skill` 上升沿且 `skillCooldown <= 0`（冷却 6s 从按下当帧起算；按住不重复释放，必须松开再按且冷却完毕）。
- 方向：按下当帧的 `forward(yaw)`（先按本帧 `turn` 更新 yaw，再释放技能）。
- 落点：从起点沿方向以 **0.1m 步进**（最多 45 步 = 4.5m）找最远的合法位置；每一步要求 `isWalkable(x, z, 0.45, true)` 为真（在场地内、不碰障碍、**不与任何存活敌人圆重叠**）；遇到第一个非法位置就停在上一个合法点。因此**不会穿过柱子 / 边界 / 敌人，最多 4.5m；完全被堵时原地释放（distance = 0）**。
- 效果：位置瞬移到落点；`skillCooldown = 6.0`；`invulnerableRemaining = max(旧值, 0.4)`（之后逐帧递减，0.4s 内免除一切伤害含 Boss 弹幕与重砸）。
- 伤害：对**起点 1.6m 内或终点 1.6m 内**（圆心距 ≤ 1.6 + 1e-9）的所有存活敌人各造成一次 **8 点**伤害（`source: 'skill'`；每个敌人每次施放至多一次；不暴击、不吃烙印 / 碎冰 / 护盾倍率、不触发命中附魔 / 永冻计数 / 回响；可以击杀并触发余烬新星）。
- 事件与特效：`skill { startX, startZ, endX, endZ, yaw, distance, hits }`（`distance` 为 round2 的实际位移；`hits` 为命中敌人数），特效 `skillStart`（起点）、`skillEnd`（终点），均 radius 1.6、ttl 0.35。
- 注意：技能与格挡可以同时存在（按住 block 同时按 skill）；技能释放后的无敌帧期间敌人攻击会被 `'dodged'`，不产生 `parry`。

### 7.5 12 个升级（`UPGRADES`，4 流派 × 4，每个 `maxStacks = 2`）

| id | 名称 | 流派 | rarity | 效果（层数 n = 1 或 2） |
| --- | --- | --- | --- | --- |
| `ember_edge` | 烬刃 | 余烬 ember | common | 主攻击命中且目标存活：附加灼烧 3.0s，每 1.0s 跳一次伤害 `round2(3 × n × (1 + 0.25 × ember_heart 层数))`；重复命中刷新剩余时间（层数取当前 ember_edge 层数），不重置跳伤计时器。灼烧伤害来源 `'burn'`，可击杀并触发余烬新星。 |
| `ember_nova` | 余烬新星 | 余烬 | rare | 玩家来源的击杀（`attack / echo / skill / burn`，含调试击杀）触发爆炸：半径 3.0m 内其他存活敌人受到 `8 × n` 伤害（来源 `'nova'`；不暴击、不触发附魔 / 回响；**`nova` 击杀不再触发新爆炸**）；发 `nova { x, z, radius: 3, damage, sourceId: 死亡敌人 id, hits: 命中数 }` 与 `explosion` 特效。Boss 死亡时直接胜利，不触发爆炸。 |
| `ember_heart` | 熔火之心 | 余烬 | rare | 选取时 `maxHp += 20`，`hp += 20`（不超过 maxHp）；灼烧跳伤每层 +25%（n 层合计 +25%n，乘法叠加在基础跳伤上）；`refreshDerived` 立即刷新 `maxHp`。 |
| `ember_brand` | 烙印 | 余烬 | epic | 主攻击对 `burnRemaining > 0 && burnStacks > 0` 的敌人伤害 × `(1 + 0.2n)`（与碎冰 / 暴击乘法叠加；只作用于主攻击，不含回响 / 技能 / 灼烧 / 爆炸）。 |
| `frost_touch` | 霜触 | 霜蚀 frost | common | 主攻击命中且目标存活：减速 `slowStacks = n`（每层 -20%，n 层 -40%），持续 2.5s 刷新。速度倍率 `1 - 0.2 × slowStacks`（作用于敌人移动，不影响预警 / 冷却）；也与碎冰的"减速"状态判定相关。 |
| `frost_armor` | 霜甲 | 霜蚀 | common | 格挡减伤 = `min(0.95, 0.7 + 0.25 × n)`（1 层 95%，2 层仍 95%）；刷新到 `player.blockReduction`。 |
| `frost_burst` | 碎冰 | 霜蚀 | rare | 主攻击对处于减速 / 冻结 / 硬直（`slowRemaining>0 && slowStacks>0`，`frozenRemaining>0`，`staggerRemaining>0`）的敌人伤害 × `(1 + 0.3n)`。 |
| `frost_prison` | 永冻 | 霜蚀 | epic | 主攻击命中且目标存活时累计 `frostPrison.hits`（跨敌人累计），达到 `required` 时冻结**当前目标**：1 层 required = 4、2 层 required = 3；冻结时长 1.2s（Boss 0.6s），冻结期间不能移动 / 攻击 / 转向，仍受全额伤害；触发后 `hits = 0`。发 `freeze` 事件与特效。 |
| `gale_feather` | 疾风羽 | 疾风 gale | common | `moveSpeed = 4.2 × (1 + 0.12n)`（4.704 / 5.208 m/s）；格挡中仍减半。 |
| `gale_crit` | 锐眼 | 疾风 | common | `critChance = 0.05 + 0.10n`（0.15 / 0.25）。 |
| `gale_echo` | 回响 | 疾风 | rare | 主攻击命中且目标存活后，以 `0.25n` 概率追加一次 `round2(主伤害 × 0.6)` 的伤害（`source: 'echo'`，`echo: true`），不暴击、不参与任何倍率 / 附魔 / 计数、不再触发回响。 |
| `gale_dance` | 风舞 | 疾风 | epic | 普攻伤害 `×1.25^n`；桌面攻击冷却 `= 0.55 × 0.85^n`（VR `meleeSweep` 无冷却，只享增伤）。 |

- 升级的"层数效果"在选取时立即生效（`refreshDerived`）；`ember_edge / frost_touch` 已有灼烧 / 减速的敌人在升级后不会自动升层，**下次命中**时才按新层数刷新（灼烧 / 减速层数在命中时快照，不随后续升级回溯变化）。
- 升级池：`UPGRADES`（数组，顺序即上表顺序）、`UPGRADE_IDS`（id 数组）、`UPGRADE_BY_ID: Record<UpgradeId, UpgradeDef>`（`{ id, name, archetype, archetypeName, rarity, maxStacks, description }`）、`createEmptyUpgrades()`（返回 12 个 key 全 0 的新对象）、`MAX_UPGRADE_STACKS = 2`、`ARCHETYPE_NAMES = { ember: '余烬', frost: '霜蚀', gale: '疾风' }`、`UPGRADE_VALUES`（见源码）。

---

## 8. 敌人与 Boss

### 8.1 普通敌人（`ENEMY_DEFS`）

| 字段 | stalker 噬烬者 | cinder 投火者 | warden 灰烬盾卫 |
| --- | --- | --- | --- |
| `maxHp` | 30 | 22 | 55 |
| `speed` (m/s) | 3.0 | 2.2 | 1.8 |
| `damage` | 9 | 11（弹丸单发） | 12 |
| `radius` | 0.45 | 0.4 | 0.55 |
| `attackRange` | 1.7（近战） | 10.5（最大开火距离） | 2.0（近战） |
| `windup` | 0.4 | 0.55 | 0.5 |
| `attackCooldown` | 1.1 | 2.3 | 1.4 |
| `recover`（收招） | 0.35 | 0.3 | 0.45 |
| `embers` | 10 | 12 | 18 |
| `stopDistance` | 1.3 | 6.0 | 1.55 |
| 其他 | — | `projectileSpeed 5.5`、`projectileRadius 0.24`、`projectileLifetime 3.0`、`preferredMin 6.0`、`preferredMax 9.0` | `frontHalfAngleDeg 60`、`frontDamageMultiplier 0.25` |

**AI 通用**（每帧 `updateEnemyAI`）：
- 先递减 `attackCooldownRemaining / staggerRemaining / frozenRemaining`（`max(0, x - dt)`）。
- `frozenRemaining > 0` → `state = 'frozen'`，跳过行动（优先于硬直）。`staggerRemaining > 0` → `state = 'stagger'`，跳过行动。冻结 / 硬直结束的当帧恢复为 `chase`，被中断的 windup 作废（不恢复）。
- `state === 'windup'`：见下。`state === 'recover'`：递减 `recoverRemaining`，到 0 → `chase`。其余走 `chase`。
- 转向：敌人风车式转向有角速度限制（`turnTowardDirection(rate)`），stalker 追击 8.0 rad/s、cinder 6.0、warden 3.0、Boss 3.0 rad/s；windup 期间 stalker 2.0、warden 1.2、cinder 4.0、Boss slam 1.2 / 其他 3.0 rad/s；收招 / 硬直 / 冻结不转向。
- 移动：敌人用与玩家相同的 `resolveCirclePosition`（障碍推出 + 边界钳制）；若直线位移 < 40% 期望距离，则尝试 ±70° / ±110° 斜向绕行（选位移最大的方向），仍走不动就停；**不会进入障碍中心、不会越界、不会卡死在墙上**。
- 敌人之间分离（`separateEnemies`）：每帧把相互重叠的存活敌人圆沿连线推开一半重叠量（各占 50%，按顺序处理，最多约 2 轮），再各自推出障碍 / 边界。不完全等同于刚体，但不会长时间重叠或重叠穿出场地。
- **冻结 / 硬直**：不移动、不转向、不攻击、不计冷却（冷却计时照常递减），仍受全额伤害；warden 硬直期间正面减伤失效。`state` 只表达当前最高优先状态（frozen > stagger > windup / recover / chase）。

**stalker（噬烬者）**：直线追击，`dist > stopDistance (1.3)` 时以 `speed × 减速倍率 × dt` 移动；当 `attackCooldownRemaining <= 0 && dist <= attackRange (1.7) + 1e-9` → 进入 windup `'melee'`（0.4s）。windup 结束瞬间若 `dist <= 1.7 + 0.25 (MELEE_HIT_GRACE) + 1e-9` 则命中玩家 9 点（`source: 'melee'`），然后 `recover 0.35s`，`attackCooldownRemaining = max(旧, 1.1)`。因为 1.7 判定先于移动停止距离 1.3，stalker 会停在 1.7m 处原地起手（不会贴脸）。

**cinder（投火者）**：保持距离 + 横移。每帧：
- 转向玩家（6.0 rad/s）；若 `attackCooldownRemaining <= 0 && dist <= 10.5` → windup `'shot'`（0.55s），windu 期间继续转向（4.0 rad/s）。
- windup 结束：从当前位置朝玩家方向发射 1 发弹丸（`attack: 'cinder'`，伤害 11，速度 5.5，半径 0.24，寿命 3.0），发 `enemyShoot { count: 1, attack: 'cinder', yaw: 瞄准方向 }`，`recover 0.3s`，冷却 2.3s。
- 不处于 windup 时的移动：`dist < preferredMin (6.0)` → 沿远离玩家的方向直线后退；`dist > preferredMax (9.0)` → 朝玩家靠近；否则沿切向 `(nz × strafeSign, -nx × strafeSign)` 横移（`strafeSign = ±1`，被障碍挡住导致实际位移 < 15% 距离时翻转）。速度 `2.2 × 减速倍率`。被近身会后退；退到障碍 / 边界会被推出并被挡住（可能卡在角落，但不会进入障碍）。
- 弹丸是真实弹道：可被格挡减伤 / 弹反（弹反后弹丸消失并硬直 cinder 1.5s），撞障碍 / 出界 / 寿命耗尽消失；`enemyShoot` 仅在成功生成时发出。

**warden（灰烬盾卫）**：追击同 stalker，`stopDistance 1.55`、`attackRange 2.0`、windup `'melee'` 0.5s、命中判定 `dist <= 2.0 + 0.25` 伤害 12、`recover 0.45s`、冷却 1.4s。**正面 60° 半角**（以 `enemy.yaw` 为 forward，玩家在其前方 ±60° 内）的玩家伤害 ×0.25；背面 / 侧面 / 硬直（`staggerRemaining > 0` 或 `state === 'stagger'`）期间全额。被弹反 → 硬直 1.5s 期间正面减伤失效。转向角速度慢（追击 3.0 rad/s），玩家可绕到背面输出。正面判定只作用于玩家攻击主伤害；回响 / 灼烧 / 爆炸 / 技能伤害不经过该减伤。

### 8.2 Boss：熔炉典狱长（`BOSS_DEF`）

| 字段 | 值 |
| --- | --- |
| `maxHp` | 260 |
| `speed` | 2.0 m/s（阶段 2 × 1.4 = 2.8） |
| `radius` | 1.0 |
| `embers` | 100 |
| `attackCooldown` | 1.0s（阶段 2 × 0.75 = 0.75） |
| `recover` | 0.45s |
| `staggerDuration` | 0.75（被弹反） |
| `phase2Threshold` | 0.5（`hp <= 130` 且 `hp > 0` 时切阶段） |
| `enragedSpeedMultiplier` | 1.4 |
| `enragedCooldownMultiplier` | 0.75 |
| `stopDistance` | 2.6 |
| `slam` | windup 0.7s，伤害 18，半径 3.2m |
| `fan` | windup 0.6s，伤害 12 / 发；阶段 1：5 发、±50° 均匀展开（含中心）；阶段 2：7 发、±50° 均匀展开；弹速 5.0，半径 0.28，寿命 4.0 |
| `ring` | windup 0.65s，12 发均匀 360°（间隔 30°，以瞄准玩家方向为第 0 发）；伤害 10 / 发；弹速 4.2，半径 0.26，寿命 4.0 |

- 出生：6 号房 `BOSS_SPAWN = (0, -4.2)`，yaw = 0（面向玩家出生点 (0, 6)）。`maxHp = 260`。
- **阶段**：`hp > 130` 为阶段 1；任意伤害（含灼烧 / 爆炸 / 回响 / 技能 / 调试）把 `hp` 打到 `<= maxHp × 0.5 = 130` 且 `hp > 0` 时立即切换：`phase = 2`、`enraged = true`、`patternIndex = 0`，发一次 `bossPhase { phase: 2, x, z }` 与 `phase` 特效（0.7s，半径 3.2）。**整个击杀流程只推一次**（`phase` 已是 2 后不再触发）。若一次伤害直接把 Boss 从 >130 打到 0（击杀），不会切阶段、不发 `bossPhase`，直接 `victory`。
- **招式循环**：
  - 阶段 1：`patternIndex % 2`：0 → `slam`，1 → `fan`；每次起手后 `patternIndex = (index + 1) % 2`。
  - 阶段 2：`patternIndex % 4`：0 → `slam`，1 → `fan`（7 发），2 → `slam`，3 → `ring`（12 发）；每次起手后 `patternIndex = (index + 1) % 4`。即阶段 2 为 **重砸 → 扇形弹幕 → 重砸 → 环形弹幕** 循环。
  - `slam` 只在 `dist <= 3.2 + 1e-9`（Boss 圆心到玩家圆心）时才起手并推进 `patternIndex`；否则不推进、Boss 继续以 `speed × (阶段 2 ? 1.4 : 1) × 减速倍率` 追击（`dist > 2.6` 时移动）。`fan` / `ring` 无距离限制直接起手。
  - 触发条件：`state === 'chase'` 且 `attackCooldownRemaining <= 0`；否则继续追击（转向 3.0 rad/s）。
- **结算**（windup 结束当帧；windup 期间 Boss 仍以 1.2 rad/s(slam) / 3.0 rad/s(弹幕) 追踪玩家方向，弹幕方向取结算瞬间朝玩家的方向）：
  - `slam`：发 `slam` 特效（0.35s，radius 3.2）；若结算瞬间 `dist <= 3.2 + 1e-9` → 玩家受 18 点 `'slam'` 伤害（可格挡 / 弹反 / 无敌帧）。
  - `fan`：以瞄准方向为中线，在 `[-50°, +50°]` 内均匀生成 N 发（N = 5 或 7，含中线）；每发速度 5.0 沿各自方向飞出；发 `enemyShoot { count: 实际生成数, attack: 'fan', yaw: 瞄准方向 }`。
  - `ring`：以瞄准方向为第 0 发，均匀 12 发（每 30°）；发 `enemyShoot { count: 12, attack: 'ring' }`。
  - 结算后：`state = 'recover'`（若结算瞬间被弹反而进入硬直则保持 `stagger`），`recoverRemaining = 0.45`，`attackCooldownRemaining = max(旧, 1.0 × (阶段 2 ? 0.75 : 1))`。
- **被弹反**：任何招式结算时若玩家处于弹反窗口，则玩家免伤、Boss 进入 `stagger` 0.75s（打断当前动作；`patternIndex` 不回退，下一招按循环继续），发 `parry`。持续格挡（不在弹反窗口）则吃减伤伤害。
- 击杀 Boss 立即 `victory`（`enemyDeath` + `victory` 事件，`room.cleared = true`，`stats.roomsCleared = 7`，`embers += 100`，`kills += 1`）。Boss 死亡不触发 `ember_nova` 爆炸。

### 8.3 同屏上限与性能

- 普通房每房单波次，同屏敌人数 2..5（`MAX_ACTIVE_ENEMIES = 6`）；Boss 房 1 个 Boss + 最多 19 发弹幕（同屏弹丸上限 `MAX_PROJECTILES = 60`，达到后新弹丸不生成）；`effects` ≤ 64；单帧 `events` ≤ 256（超出丢弃新事件）。
- 内部使用普通数组与对象，`update` 中无深层嵌套、无分配大量临时闭包；60fps 下量级很小。渲染层可放心每帧读取 `engine.state`。

---

## 9. 房间与种子生成

### 9.1 常量

- `ARENA = { halfSize: 9, minX: -9, maxX: 9, minZ: -9, maxZ: 9, width: 18, depth: 18 }`
- `NORMAL_ROOM_COUNT = 6`、`TOTAL_ROOMS = 7`、`BOSS_ROOM_INDEX = 6`
- `PLAYER_SPAWN = { x: 0, z: 6, yaw: Math.PI }`、`BOSS_SPAWN = { x: 0, z: -4.2, yaw: 0 }`
- `MAX_DT = 0.05`、`MAX_ACTIVE_ENEMIES = 6`、`MAX_PROJECTILES = 60`、`MAX_EFFECTS = 64`、`MAX_EVENTS = 256`、`REWARD_CHOICES = 3`
- `ROOM_ADVANCE_HEAL_RATIO = 0.15`、`MELEE_HIT_GRACE = 0.25`、`ANGLE_EPSILON = 1e-9`

### 9.2 生成 API（`rooms.ts`）

```ts
isPillarLayoutValid(pillars: readonly Obstacle[], isBoss: boolean): boolean
generateRoomPlan(seed: string, roomIndex: number): RoomPlan
drawRewardOptions(seed: string, roomIndex: number, upgrades: Readonly<Record<UpgradeId, number>>): UpgradeId[]
```

- `generateRoomPlan(seed, roomIndex)`（`roomIndex` 0..6）：模板选择 `ROOM_TEMPLATES[roomIndex]`（6 号为 `BOSS_ROOM_TEMPLATE`）；RNG = `new Rng(hashSeed(normalizeSeed(seed) + '|room|' + index))`。
  - 障碍：在模板 `pillars` 基础上做种子化抖动（x ±0.7、z ±0.5、r +0..0.2），通过 `isPillarLayoutValid` 校验（场内且离边 ≥ 0.8m、避开玩家出生点 (0,6) ≥ 2.0m、避开敌人出生点采样区、柱间留有可通行间隙、不覆盖场地中心等），不合法则回退模板基础柱位（基础柱位均保证合法）。
  - 普通房敌人出生点：在 x ∈ [-6.8, 6.8]、z ∈ [-6.8, 1.2] 内随机采样，要求距玩家出生点 ≥ 4.5m、距柱 ≥ 0.7m、彼此间距 ≥ 1.5m；最多 80 次尝试，失败则按兜底点表取第一个合法点。初始 `yaw = atan2(0 - x, 6 - z)`（面向玩家出生点）。
  - Boss 房：`spawns = [{ kind: 'boss', x: 0, z: -4.2, yaw: atan2(0, 10.2) = 0 }]`。
  - 返回 `RoomPlan { index, templateId, name, isBoss, obstacles, spawns }`。同 seed + 同 roomIndex 恒得相同结果；不同房间使用不同派生子种子，互不影响。
- `isPillarLayoutValid(pillars, isBoss)`：校验一组柱位是否合法（导出供测试 / 工具使用）。
- `drawRewardOptions`：见 §6。

### 9.3 六个普通房模板 + Boss 房（`ROOM_TEMPLATES` / `BOSS_ROOM_TEMPLATE`）

| index | templateId | 名称 | 敌人（顺序 = 生成顺序） | 数量 | 基础柱位 (x, z, r) |
| --- | --- | --- | --- | --- | --- |
| 0 | `room_0_ember_antechamber` | 余烬前厅 | stalker ×2 | 2 | (-4.5, 0.5, 1.2), (4.5, 0.5, 1.2) |
| 1 | `room_1_ash_gallery` | 灰烬回廊 | stalker ×2, cinder | 3 | (-4.8, -3.2, 1.3), (4.8, -3.2, 1.3), (-2.0, 1.8, 0.9) |
| 2 | `room_2_frost_cistern` | 霜蚀井庭 | stalker, cinder, warden | 3 | (-4.5, -3.5, 1.2), (4.5, -3.5, 1.2), (-5.0, 1.5, 1.0), (5.0, 1.5, 1.0) |
| 3 | `room_3_warden_ring` | 铁卫回环 | stalker ×2, cinder, warden | 4 | (-4.2, -1.8, 1.3), (4.2, -1.8, 1.3), (-4.8, -5.6, 1.0), (4.8, -5.6, 1.0) |
| 4 | `room_4_gale_ruins` | 风蚀残垣 | stalker ×2, cinder, warden | 4 | (-5.5, -3.0, 1.2), (-2.0, -5.5, 1.0), (2.0, -5.5, 1.0), (5.5, -3.0, 1.2), (0.0, -2.2, 0.9) |
| 5 | `room_5_furnace_court` | 熔炉前庭 | stalker ×2, cinder ×2, warden | 5 | (-5.8, -2.0, 1.1), (-3.2, -5.4, 1.1), (3.2, -5.4, 1.1), (5.8, -2.0, 1.1), (-2.6, -1.0, 0.8), (2.6, -1.0, 0.8) |
| 6 | `room_6_furnace_throne` | 熔炉王座（Boss） | boss | 1 | (-5.2, -1.5, 1.2), (5.2, -1.5, 1.2), (-5.2, -5.8, 1.0), (5.2, -5.8, 1.0) |

- `ROOM_NAMES`：长度 7 的中文名数组（下标 = roomIndex）：`['余烬前厅', '灰烬回廊', '霜蚀井庭', '铁卫回环', '风蚀残垣', '熔炉前庭', '熔炉王座']`。
- `ENEMY_NAMES: Record<EnemyKind, string>`：`{ stalker: '噬烬者', cinder: '投火者', warden: '灰烬盾卫', boss: '熔炉典狱长' }`。
- `getEnemyBase(kind)`：返回 `{ name, maxHp, radius, embers, speed }`（Boss 走 `BOSS_DEF`）。
- 障碍物渲染：圆柱 `{x, z, r}`，高度自定（核心不涉及）；碰撞按半径 `r + 实体半径` 圆形判定。
- 节奏参考：6 个普通房每房约 1.5–2 分钟 + 每次三选一停顿 + Boss 约 2 分钟 ≈ 12–15 分钟；`stats.elapsed` 只统计战斗时间，结算页展示可另加非战斗时长。

---

## 10. 事件（`state.events: GameEvent[]`）

- 每次 `update` 开始时清空；`update` 内按发生顺序压入。`chooseUpgrade` 追加的 `rewardChosen / heal` 保留到下一次 `update`。上限 256 条 / 帧。
- 所有事件都是普通对象，带 `type` 判别字段（`GameEventType = GameEvent['type']`）。

| type | 字段 | 触发时机 |
| --- | --- | --- |
| `attack` | `x, z, yaw, aimedX, aimedZ, targetId: number \| null` | 每次普通攻击出手（含未命中）；`aimedX/Z` 为本次索敌实际用的单位方向 |
| `hit` | `targetId, enemyKind, x, z, damage, crit, echo, source: 'attack'\|'echo'\|'skill'\|'burn'\|'nova', killed` | 每次对敌人结算伤害（主击 / 回响 / 技能 / 灼烧跳伤 / 爆炸都会各发一条）；`x,z` 为敌人位置 |
| `crit` | `targetId, x, z, damage` | 主攻击暴击时（紧随 `hit`）；回响 / 其他来源不会产生 |
| `enemyDeath` | `targetId, enemyKind, x, z, embers, source` | 敌人死亡（从数组移除前）；Boss 也发 |
| `nova` | `x, z, radius (=3), damage, sourceId, hits` | ember_nova 爆炸（`sourceId` 为被击杀者；`hits` 为被爆炸命中的其他敌人数） |
| `freeze` | `targetId, enemyKind, x, z, duration` | 永冻触发冻结 |
| `playerHit` | `damage, negated, blocked, hpAfter, source: 'melee'\|'projectile'\|'slam', sourceId, x, z` | 玩家实际受伤（含被格挡的减伤伤害）；`negated` 为被格挡 / 弹反 / 无敌免除的量；被完全免伤（弹反 / 无敌）时**不**发 |
| `block` | `damage, negated, hpAfter, source, sourceId, x, z` | 格挡减伤成功（与 `playerHit blocked: true` 同时发）；弹反不发 |
| `parry` | `x, z, sourceId, enemyKind: EnemyKind \| null, projectile: boolean` | 弹反成功（近战 / 重砸 `projectile: false`，弹丸 `true`） |
| `enemyShoot` | `enemyId, enemyKind, x, z, yaw, count, attack: 'cinder'\|'fan'\|'ring'` | 敌人成功生成弹丸（cinder 1 发；Boss fan 5/7 发、ring 12 发） |
| `enemyWindup` | `enemyId, enemyKind, attack: 'melee'\|'shot'\|'slam'\|'fan'\|'ring', x, z, duration` | 敌人开始预警（起手当帧发出；duration 为该招 windup） |
| `skill` | `startX, startZ, endX, endZ, yaw, distance, hits` | 余烬冲刺释放 |
| `bossPhase` | `phase: 2, x, z` | Boss 首次进入阶段 2（只一次） |
| `roomClear` | `roomIndex, roomName` | 普通房清空进入 reward |
| `rewardChosen` | `upgradeId, upgradeName, stacks, roomIndex, nextRoomIndex` | `chooseUpgrade` 成功 |
| `heal` | `amount, hpAfter, x, z, reason: 'ember_heart'\|'roomAdvance'` | 熔火之心选取回复 / 进房 15% 回复（`amount` 为实际回复量，可能因上限截断） |
| `victory` | `seed, elapsed, embers, kills, hp` | 击杀 Boss 进入胜利 |
| `defeat` | `seed, roomIndex, elapsed, embers, kills` | 玩家死亡 |

> 音效 / UI 提示建议：`attack / hit / crit / enemyShoot / enemyWindup / parry / block / playerHit / enemyDeath / nova / freeze / bossPhase / roomClear / rewardChosen / victory / defeat / skill / heal`。

---

## 11. 存档 API（`save.ts`）

```ts
const SAVE_VERSION = 1 as const;
const SAVE_STORAGE_KEY = 'ember-corridor.save.v1';
const MAX_HISTORY_ENTRIES = 20;                // 别名导出 HISTORY_LIMIT
interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; }

function defaultSave(): SaveData;
function loadSave(storage?: StorageLike): SaveData;
function storeSave(data: SaveData, storage?: StorageLike): boolean;
function recordRun(save: SaveData, state: RunState, date?: string): SaveData;   // date 缺省 new Date().toISOString()
function updateSettings(save: SaveData, patch: Partial<SaveSettings>): SaveData;
```

### 11.1 SaveData（version 1）

```ts
interface SaveData {
  version: 1;
  bestRoom: number;                 // 历史最高到达的房间索引 0..6（初始 0）
  bestFloor: number;                // 历史最高清空房间数 0..7（初始 0；胜利为 7）
  victories: number;
  runs: number;
  unlockedUpgrades: UpgradeId[];    // 历史获得过的升级 id（去重，按 UPGRADE_IDS 顺序）
  settings: SaveSettings;
  lastSeed: string;                 // 最近一次被 recordRun 记录的种子；初始 ''
  history: SaveHistoryEntry[];      // 旧 → 新，最多 20 条 { seed, result: 'victory'|'defeat', room, date }
}
interface SaveSettings {
  snapTurnDeg: 30 | 45;             // 默认 45
  teleportEnabled: boolean;         // 默认 true
  seatedMode: boolean;              // 默认 false；VR 坐姿模式（渲染层按实时头高抬升 rig）
  muted: boolean;                   // 默认 false
  volume: number;                   // 0..1，默认 0.8（越界钳制）
  mouseSensitivity: number;         // 0.1..5，默认 1.0（旧存档缺失该字段时加载为 1.0）
}
```

- `defaultSave()`：每次返回全新对象 / 数组（无共享引用），默认值如上。
- `loadSave(storage?)`：`storage` 缺省时安全探测 `globalThis.localStorage`（访问抛错 / 不存在 → 视为无存储）。**任何异常都不外抛**：
  - 无存储 / 无 key / 非字符串 / 空串 / JSON 解析失败 / 非对象 / `version !== 1` → 返回 `defaultSave()`；
  - 版本正确但个别字段缺失或非法 → 逐字段回退默认（数值字段非有限或为负 → 默认；`bestRoom` 等向下取整；`settings` 逐项校验并钳制 `volume∈[0,1]`、`mouseSensitivity∈[0.1,5]`、`snapTurnDeg∈{30,45}`；`unlockedUpgrades` 过滤非法 id 并去重排序；`history` 过滤非对象项、`result` 非 `'victory'` 的按 `'defeat'`、保留末尾 20 条）。
  - 读取 `getItem` 抛错也返回默认。
- `storeSave(data, storage?)`：先按同样规则规整 + 深拷贝，`JSON.stringify` 后写入 `SAVE_STORAGE_KEY`；无存储或 `setItem` 抛错（配额 / 隐私模式）→ 返回 `false`（静默），成功 `true`。
- `recordRun(save, state, date?)`：**纯函数，不修改入参**，返回新对象：
  - `runs += 1`；`state.phase === 'victory'` 时 `victories += 1`（其余 phase 均视为 defeat 记录）；
  - `bestRoom = max(旧, state.roomIndex)`；`bestFloor = max(旧, state.stats.roomsCleared)`；
  - `lastSeed = state.seed`；`history` 追加 `{ seed: state.seed, result, room: state.roomIndex, date }`，保留最近 20 条；
  - `unlockedUpgrades` 并入本局 `upgrades[id] > 0` 的全部 id（去重、按 `UPGRADE_IDS` 顺序）；
  - 应在 `phase === 'victory' || phase === 'defeat'` 时调用；重复调用会重复计数（渲染层自行用标志位保证每局只记录一次）。
- `updateSettings(save, patch)`：返回新对象，`settings = sanitize({ ...旧设置, ...patch })`。
- 推荐用法：启动时 `let save = loadSave()`；每局结束 `save = recordRun(save, engine.state); storeSave(save)`；设置界面 `save = updateSettings(save, { volume }); storeSave(save)`。

---

## 12. rng.ts / geometry.ts 导出

```ts
// rng.ts
const DEFAULT_SEED = 'ember-corridor';
const MAX_SEED_LENGTH = 128;
interface RandomSource { next(): number; chance(probability: number): boolean; }
function normalizeSeed(seed: unknown): string;     // 非字符串/空串/纯空白 → DEFAULT_SEED；trim；截断 128
function hashSeed(seed: string): number;            // 规范化后 FNV-1a + 雪崩混合 → uint32
class Rng implements RandomSource {
  constructor(seed?: number | string);              // number → >>>0；string → hashSeed(string)；缺省 DEFAULT_SEED
  next(): number;                                   // [0, 1)
  range(min: number, max: number): number;          // [lo, hi)
  int(minInclusive: number, maxInclusive: number): number;   // [lo, hi] 整数
  chance(probability: number): boolean;             // p<=0 → false；p>=1 → true；否则 next() < p
  pick<T>(items: readonly T[]): T;                  // 空数组抛错
  shuffle<T>(items: readonly T[]): T[];             // Fisher–Yates，返回新数组
}

// geometry.ts
const TAU, DEG2RAD;
interface Point2 { x: number; z: number; }
clamp(value, min, max): number
normalizeAngle(angle): number                       // (-π, π]；非有限 → 0；不产生 -0
distance(x1, z1, x2, z2): number
yawFromTo(fromX, fromZ, toX, toZ): number
forwardX(yaw), forwardZ(yaw): number
rotateVector(x, z, angle): Point2                   // 向量旋转 angle（等价 yaw + angle）
isInsideArena(x, z, radius, halfSize): boolean      // 圆完全在方形场地内（含边界）
hitsObstacle(x, z, radius, obstacles): boolean      // 与任一障碍重叠（相切不算）
isWalkableInArena(x, z, radius, obstacles, halfSize): boolean
resolveCirclePosition(x, z, radius, obstacles, halfSize): Point2   // 推出障碍与边界后的合法位置（不修改入参）
```

---

## 13. 渲染层接入伪代码

```ts
import {
  RunEngine, loadSave, storeSave, recordRun, defaultSave,
  PLAYER_BASE, BOSS_DEF, ARENA, type InputState,
} from '../core';

// ---------- 创建 ----------
let save = loadSave();                          // 无 localStorage 时自动回退默认且不抛错
let engine = new RunEngine(save.lastSeed || 'ember-corridor');   // 或新种子 / 自定义种子
let recorded = false;                           // 每局只 recordRun 一次

// ---------- 每帧（Babylon onBeforeRender / scene.registerBeforeRender）----------
const input: InputState = {
  moveX: readMoveX(), moveZ: readMoveZ(),       // 右 / 前（相对 yaw），-1..1
  turn: lookDeltaX * save.settings.mouseSensitivity,  // 弧度/秒（或改用 engine.setYaw 直接设置）
  attack: keys.attackDown,                      // 按住
  block: keys.blockDown,                        // 按住（上升沿开弹反窗口）
  skill: keys.skillDown,                        // 按住（内部上升沿触发冲刺）
  // 可选：用鼠标射线方向覆盖索敌方向
  // attackDirX: aimWorldX, attackDirZ: aimWorldZ,
};
engine.update(dtSeconds, input);                // dt 会被钳到 0..0.05

const s = engine.state;                         // 只读读取
// 1) 渲染玩家 / 敌人 / 弹丸 / 柱 / 特效（特效读 s.effects，按 ttl/maxTtl 插值透明度与缩放）
// 2) s.phase === 'reward'：暂停推进（update 自动空转），显示 s.rewardOptions 三选一界面
//    玩家点击第 i 项 → engine.chooseUpgrade(i)（成功后 phase 变回 'combat'，读 s.events 里的 rewardChosen / heal）
// 3) 消费本帧事件（音效 / 受击红屏 / 伤害跳字 / Boss 血条阶段提示 / 弹反提示）
for (const ev of s.events) {
  if (ev.type === 'parry') playSfx('parry');
  if (ev.type === 'bossPhase') showBanner('熔炉典狱长进入狂暴');
  if (ev.type === 'roomClear') showRewardPanel(s.rewardOptions);
  // ... 其余事件见 §10
}
// 4) 预警提示：enemy.state === 'windup' → 按 enemy.pendingAttack 画范围；Boss slam 半径 BOSS_DEF.slam.radius
//    warden 的盾面朝向 = (sin(enemy.yaw), cos(enemy.yaw))；frame = enemy.windupRemaining / enemy.windupDuration

// ---------- 结算 ----------
if ((s.phase === 'victory' || s.phase === 'defeat') && !recorded) {
  recorded = true;
  save = recordRun(save, s);                    // 不改入参，返回新对象
  storeSave(save);                              // 返回 boolean，失败静默
  showResultScreen(s.phase, s.stats, s.seed);
}
// 再来一局：engine = new RunEngine(nextSeed); recorded = false;

// ---------- 设置 ----------
save = updateSettings(save, { snapTurnDeg: 30, volume: 0.5 });
storeSave(save);

// ---------- VR 传送落点校验 ----------
function canTeleportTo(x: number, z: number): boolean {
  return engine.state.phase === 'combat' && engine.isWalkable(x, z);   // 边界 + 障碍；如需避开敌人传 includeEnemies=true
}
function teleportTo(x: number, z: number): void {
  if (canTeleportTo(x, z)) {
    engine.state.player.x = x;                 // 传送后请让渲染层同步位置；更推荐用"瞬转"只改 yaw：
    engine.state.player.z = z;
  }
}
engine.setYaw(snapYaw);                        // VR 30°/45° 瞬转：直接设 yaw（弧度，(-π, π]）

// ---------- 调试 / 自动化验收（不参与正常玩法）----------
// engine.debugKillAllEnemies();      // 当前房全部敌人走正常死亡流程（Boss 可杀 → victory）
// engine.debugSetPlayerHp(10);       // 钳制 0..maxHp；≤0 时下一次 update 进入 defeat
// engine.debugSkipToRoom(6);         // 跳到 Boss 房（保留 HP / upgrades）；非法 index 忽略
// engine.debugSetInvincible(true);   // 仅调试
```

### 13.1 渲染层注意点

1. **只读 `state`**：需要副本 / 回放请用 `engine.getSnapshot()`；不要持有 `state.enemies[i]` 之类的引用跨帧使用（敌人死亡会被移除）。
2. `state.events` 每帧被 `update` 清空，请在 `update` 之后、下一次 `update` 之前消费；奖励阶段不调用 `update` 时事件会保留。
3. 奖励阶段请**不要**调用 `update`（调用也只会清空事件）；选完升级后再恢复每帧 `update`。
4. `chooseUpgrade` 成功后玩家回到出生点 `(0, 6, π)`、冷却清零、按键边沿状态要求松开重按（`block / skill`）。
5. 伤害数值保留两位小数；位置带少量浮点尾差，插值 / 判定请用容差。
6. 敌人处于 `stagger / frozen` 时 `pendingAttack` 已被清空、`windupRemaining = 0`；隐藏预警。
7. 弹丸 `ownerId` 可能指向已死亡的 cinder；弹反时若找不到发射者，仍会发 `parry` 事件但不硬直任何人。
8. `effect.text` 仅 `hit / crit / burn / heal` 有值（伤害数字 / `+N`）。
9. Boss 阶段切换阈值：`hp <= maxHp × 0.5`（130）；HUD 可在 `enemy.phase === 2` 或事件 `bossPhase` 时切狂暴表现。
10. 玩家死亡后 `state.phase === 'defeat'`、`projectiles` 已清空；不要继续调用 `chooseUpgrade`（返回 false）。

---

## 14. 测试与验证

- 测试文件：`tests/core-engine.test.ts`（引擎规则、升级、敌人 AI、Boss、流程、调试辅助、Bot 不变量）、`tests/core-save.test.ts`（存档读写、损坏回退、`recordRun`、`updateSettings`、统一出口导出）。
- 覆盖要点：seed 复现与差异性、12 个升级 4 流派 × 4 且属性完整、三选一无重复 / 已满层不再出现 / 不足 3 个时返回剩余、攻击冷却 / 暴击 / 回响（可控 `combatRng`）、灼烧 / 减速 / 冻结 / 格挡减伤 / 碎冰 / 烙印 / 护盾正面背面、弹反窗口与防刷锁定、技能冷却与瞬移不穿障碍 / 不出界、四类敌人 AI、Boss 两阶段与 `bossPhase` 只发一次、清房 → reward → 选升级 → 下一房 → Boss → victory / defeat、`isWalkable`、存档损坏回退、调试辅助。
- 运行（PowerShell 可能拦截 pnpm.ps1，用 cmd 调用）：

```
cmd.exe /d /c "pnpm typecheck"    # tsc --noEmit，strict，无 any
cmd.exe /d /c "pnpm test"         # vitest run
cmd.exe /d /c "pnpm build"        # tsc + vite build
```

- 核心模块无 `@babylonjs` / DOM / `node:` 导入；`StorageLike` 为自定义最小接口，默认通过 `globalThis.localStorage` 安全探测。
