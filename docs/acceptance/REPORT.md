# 《余烬回廊》独立验收报告

- 验收时间：2026-12-29 20:45–20:51（Asia/Shanghai）
- 验收角色：独立验收代理（只读应用源码与配置；只写入 `scripts/**`、`docs/acceptance/**`）
- 被测代码：`E:\deepseek\ember-corridor`（`src/` 最近修改 20:38:41，`dist/` 于 20:45:02 由本轮重新构建）
- 验收脚本：`scripts/browser-acceptance.mjs`（可独立重跑）

> **2026-12-30 追加说明**：本报告正文是首版交付时的独立验收快照（当时 145 项单测）；之后又完成了 XR 黑屏修复、VR 面板倒置/镜像修复、左摇杆平移与“右握持+左摇杆传送”改造。追加改动后的回归结果为：`pnpm typecheck` exit 0、`pnpm test` **150/150**、`pnpm build` exit 0、`node scripts/browser-acceptance.mjs` exit 0 且最新 `browser-result.json` 为 **38/38 PASS**（pageErrors/consoleErrors/requestFailures 均 0）。最新结果以 `docs/acceptance/browser-result.json` 为准；这些回归仍不覆盖 PICO 4 真机输入与 VR 面板实机观感，真机待验项见 `docs/PICO_CHECKLIST.md`。

> **2026-12-30 二次追加（挥剑战斗与剑气技能）**：VR 普通攻击由“按住扳机”改为**右手真实挥舞触发**（0.12s 窗口速度 ≥ 2.2 m/s、位移 ≥ 0.18m，`src/render/xrSwing.ts`），并新增**按住扳机挥动释放的剑气技能**（22 点固定伤害 / 4.2m 半径 / 6s 冷却，`src/core/run.ts` `castSwordQi`；桌面 `Q` 同款）。本轮回归：`pnpm typecheck` exit 0、`pnpm test` **165/165**（新增 `tests/sword-qi.test.ts` 6 项、`tests/xr-swing.test.ts` 9 项）、`pnpm build` exit 0（主 chunk 1,981 kB）、`node scripts/browser-acceptance.mjs` exit 0 且最新 `browser-result.json` 为 **39/39 PASS**（新增 S3.7：真实按 `Q` 释放剑气，HUD 就绪→冷却、敌人 `1 → 0`、score `10 → 20`，截图 `03b-sword-qi.png`；pageErrors/consoleErrors/requestFailures 均 0）。验收脚本同步加入 S3.7 剑气检查。仍不覆盖 PICO 4 真机：挥舞识别真机手感、按住扳机挥动放剑气均列入 `docs/PICO_CHECKLIST.md` §6.1/§6.2a 待验。

## 1. 最终结论

**verdict = pass**

A 工程命令与 B 浏览器主验收全部强制项通过；最终一轮浏览器验收 **38/38 PASS**，`pageerror=0`、`console.error=0`、`console.warn=0`、`requestfailed=0`。未发现阻断缺陷；仅有一处文档存档键名不一致与若干环境限制，见第 7 节。

> 首轮运行曾出现 2 条 FAIL，均为验收脚本断言问题（把 `bestRoom` 误期望为 7、把字符串 `seed` 用数值严格比较），不是产品缺陷；修正脚本后已重新构建并完整重跑，本轮报告全部采用最终一轮数据；首轮日志保留在 `docs/acceptance/logs/browser-run1.log` 供审计。

## 2. 命令三元组

| verdict | command | 关键输出 |
|---|---|---|
| **PASS** | `cmd.exe /d /c "pnpm typecheck"`（项目根） | exit 0；`tsc --noEmit` 无诊断 |
| **PASS** | `cmd.exe /d /c "pnpm test"`（项目根） | exit 0；`Test Files 3 passed (3)`、`Tests 145 passed (145)`、Vitest Duration 287 ms |
| **PASS** | `cmd.exe /d /c "pnpm build"`（项目根） | exit 0；`vite v8.4.6`、624 modules、`✓ built in 376ms`；仅 chunk >500 kB 提示 |
| **PASS** | `cmd.exe /d /c "cd /d E:\deepseek\ember-corridor && node scripts\browser-acceptance.mjs > docs\acceptance\logs\browser.log 2>&1"` | exit 0；`PASS | checks 38/38 passed | pageErrors=0 consoleErrors=0 requestFailures=0`；耗时 50,976 ms；12 张截图 |

## 3. A. 工程命令

| 检查 | 结果 | 证据 |
|---|---|---|
| `pnpm typecheck` | **PASS**，exit 0，无错误输出 | `docs/acceptance/logs/typecheck.log` |
| `pnpm test` | **PASS**，exit 0，3 个测试文件、145/145 通过（≥145 要求满足） | `docs/acceptance/logs/test.log`（`tests/core-engine.test.ts` 114、`tests/core-save.test.ts` 30、`tests/smoke.test.ts` 1） |
| `pnpm build` | **PASS**，exit 0，Vite 8.4.6，624 modules，376 ms；仅 `Some chunks are larger than 500 kB` 非阻断警告 | `docs/acceptance/logs/build.log` |
| 主资源大小 | `dist/assets/index-Dp42tds2.js`：1,833.35 kB（gzip 456.24 kB，磁盘 1,833,358 bytes）；`dist/assets/index-DAmWL5BG.css`：31.02 kB（gzip 7.29 kB，31,028 bytes） | 构建日志、`dist/` |
| 构建时效 | 验收开始时重新运行 `pnpm build`，构建后的 `dist` 即本轮浏览器验收对象；期间 `src/`、`index.html`、配置文件未再更改 | `dist/` 与源码 mtime |

## 4. B. 浏览器主验收逐项结果

环境：Windows，Edge headless `Edg/159.0.4402.72`，SwiftShader 软件渲染（`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`），桌面视口 1440×900、移动端 390×844；页面 `http://127.0.0.1:4199/?seed=777&debug=1`；每次运行使用全新临时浏览器 profile，因此 localStorage 从默认值开始。

| 编号 | 检查项 | 结果 | 关键实测 |
|---|---|---|---|
| B1.1 | 启动：`canvas`、标题层可见、`__emberDebug.snapshot()` 可读 | **PASS** | `phase=lobby`, `seed="777"`, `hp=0`, `isXR=false`；canvas 1440×900；标题文字“余烬回廊”可见；`killAll/setHp/skipToRoom/invincible/snapshot` 均为 function |
| B1.2 | 标题截图 `01-title.png` | **PASS** | 844,744 bytes；已人工读图，见第 5 节 |
| B1.3 | 无 debug 参数 `?seed=777`：snapshot 可读、修改 API 不存在/无效 | **PASS** | 独立上下文打开非 debug 页：`snapshot()` 可读（lobby）；`killAll/setHp/skipToRoom/invincible` 均为 `undefined`，无调用入口、状态不可改 |
| B2.1 | 真实点击 `btn-start` → combat，roomIndex 0，enemies 2 | **PASS** | `phase=combat, roomIndex=0, enemies=2, hp=100, seed="777", paused=false` |
| B2.2 | HUD `hp-text` / `room-label` 可见且合理 | **PASS** | hp-text `100 / 100`；room-label `第 1 / 7 层 · 余烬前厅`；enemy-count `敌人 2`；`02-combat.png` 已截并读图 |
| B2.3 | SwiftShader FPS 冒烟 | **PASS（仅 smoke）** | 快照 FPS `14`，独立 rAF 采样 `14.3 FPS`；**仅软件渲染冒烟，不代表 PICO 4 / 硬件浏览器帧率，不宣称 72 FPS** |
| B3.1 | 真实按住 W 0.8s，位移 >0.3m | **PASS** | (0, 6.000) → (0.126, 5.669)，位移 **0.354 m**；`paused=false`（位移小是被前方敌人实体阻挡，非输入失效） |
| B3.2 | 真实按住 A 0.8s，位移 >0.3m | **PASS** | (0.126, 5.669) → (2.841, 5.759)，位移 **2.716 m** |
| B3.3 | 真实 Shift 冲刺 | **PASS** | 位移 **4.5 m**；`dash-fill` 宽度 238.031px/文案`就绪` → 11.8906px/`5.7s`；无新增 pageerror |
| B3.4 | 真实右键格挡 | **PASS** | 按住 450ms，phase 保持 combat、`paused=false`、HP 维持 100、无 pageerror（注：格挡视觉反馈未强断言，仅验证输入稳定/不崩溃/未暂停） |
| B3.5 | 真实鼠标视角 | **PASS** | 点击 canvas 后真实获得 pointer lock（`document.pointerLockElement === canvas`）；`mouse.move` 后 yaw `-1.949 → -1.377`（Δ **0.572 rad**），未触发暂停；非 fallback |
| B3.6 | 真实按住左键连续攻击 5–8s | **PASS** | 真实按住 **7.4 s**：enemies `2 → 1`，score `0 → 10`；未暂停；无新增 pageerror；`03-fight.png` 已截并读图 |
| B4.1 | `killAll()` 清房 → reward，3 张不重复奖励卡 | **PASS** | `phase=reward, roomIndex=0, enemies=0`；3 张：`gale_feather` 疾风羽（普通，Lv.0→1）、`frost_touch` 霜触（普通，Lv.0→1）、`frost_armor` 霜甲（普通，Lv.0→1）；每张均含 `data-upgrade-id`、名称/稀有度/层数/描述，id 唯一 |
| B4.2 | 奖励截图 `04-reward.png` | **PASS** | 342,905 bytes；已读图，见第 5 节 |
| B4.3 | 真实点击卡 0 → roomIndex 1，chip 匹配 | **PASS** | 点击 `reward-card-0`（gale_feather）→ `phase=combat, roomIndex=1, enemies=3, hp=100`；`upgrade-list` 1 个 chip：`gale_feather` / `疾风羽 ×1`，与所点卡一致 |
| B5.1 | roomIndex 1 清房→奖励→真实点击卡 1→roomIndex 2 | **PASS** | 奖励时 enemies=0；3 卡唯一：霜甲(普通)/余烬新星(稀有)/风舞(史诗)；点击 `reward-card-1` 选 `ember_nova` → combat/room 2/enemies 3/HP 100；chips 2 个 |
| B5.2 | roomIndex 2 清房→奖励→真实按 `Digit1`→roomIndex 3 | **PASS** | 奖励时 enemies=0；按 `Digit1` 选 `gale_echo`（回响，稀有）→ combat/room 3/enemies 4/HP 100；chips 3 个 |
| B5.3 | roomIndex 3 清房→奖励→真实点击卡 2→roomIndex 4 | **PASS** | 奖励时 enemies=0；点击卡 2 选 `frost_touch` → combat/room 4/enemies 4/HP 100；chips 4 个 |
| B5.4 | roomIndex 4 清房→奖励→真实点击卡 0→roomIndex 5 | **PASS** | 奖励时 enemies=0；点击卡 0 选 `gale_dance` → combat/room 5/enemies 5/HP 100；chips 5 个 |
| B5.5 | roomIndex 5 清房→奖励→真实点击卡 1→roomIndex 6 | **PASS** | 奖励时 enemies=0；点击卡 1 选 `frost_touch`（升至 2 层）→ combat/room 6/enemies 1/HP 100；chips 5 个（total 6 次选卡：1 次点击 + 4 次点击 + 1 次 Digit1） |
| B5.boss | roomIndex 6 Boss 房校验与截图 | **PASS** | enemies=1；`boss-bar-wrap` 可见；room-label `第 7 / 7 层 · 熔炉王座`；bossName `熔炉典狱长`、bossHp `260 / 260`、enemy-count `敌人 1`；`05-boss.png` 已截并读图；从 S5 循环开始至 Boss 房就绪耗时 **6,086 ms** |
| B6.1 | Boss 房 `killAll()` → victory 结算 | **PASS** | `phase=victory, roomIndex=6, enemies=0, hp=100`；`screen-result` 可见；result-title `胜利`；结果字段均非空：time `00:16`、room `第 7 / 7 层`、kills `22`、score `354`、upgrades `余烬新星 ×1霜触 ×2疾风羽 ×1回响 ×1风舞 ×1`、seed `777`；`06-victory.png` 已截并读图 |
| B6.2 | localStorage 胜利存档 | **PASS** | 实际 key `ember-corridor.save.v1`；`version=1, runs=1, victories=1, bestRoom=6, bestFloor=7, lastSeed="777"`；history 1 条 `{seed:"777", result:"victory", room:6, date:...}`；unlockedUpgrades 5 项（ember_nova/frost_touch/gale_feather/gale_echo/gale_dance）；`renderer-prefs` key 此时不存在（默认关闭，非缺陷） |
| B7.1 | 点击 `btn-retry` 重开 | **PASS** | seed `"777" → "778"`；roomIndex 0 / combat / enemies 2 / HP 100/100；upgrades 全 0（活动层数 `[]`）；HUD chips 空；paused=false；重开后 invincible(true) 返回 true |
| B7.2 | `setHp(0)` → defeat | **PASS** | 1,188 ms 内进入 `phase=defeat`；`screen-result` 可见；result-title `失败`；time `00:00`、room `第 1 / 7 层`、kills `0`、score `0`；`07-defeat.png` 已截并读图 |
| B7.3 | 点击 `btn-back-lobby` 回大厅 | **PASS** | `phase=lobby`；`screen-title` 可见；HUD 不可见；save `runs=2, victories=1, bestRoom=6, bestFloor=7, lastSeed="778"`，history 2 条（777 victory room6；778 defeat room0），回大厅未重复累计 runs |
| B8.1 | 新局 Esc 暂停，W 0.5s 不移动 | **PASS** | seed `"779"`；paused=true，`screen-pause` 可见；按住 W 0.5s 位移 **0 m**（(0,6.000)→(0,6.000)） |
| B8.2 | 点击 `btn-perf-toggle` 显示性能面板 | **PASS** | `perf-panel` 可见；`perf-fps=13`、`perf-frame=77.3 ms`、`perf-draw=21 meshes`；mode `桌面`；`10-perf-panel.png` 已截并读图 |
| B8.3 | Esc 恢复，W 又能移动 | **PASS** | paused=false，暂停层隐藏；位移 **2.52 m**（(0,6.000)→(0,3.480)） |
| B8.4 | 再次 Esc，点击 `btn-resume` 恢复 | **PASS** | paused=false；W 再位移 **2.52 m**（(0,3.480)→(0,0.960)） |
| B9.1 | 设置：真实 DOM 操作六项 | **PASS** | 从暂停面板开设置；`set-volume=35`（标签 35%）、`set-mouse-sensitivity=2.4`（2.4×）、`set-muted=true`、`set-teleport-enabled=false`、`set-haptics=false`、`set-snap-turn=45`；控件类型 range/range/checkbox/checkbox/checkbox/select |
| B9.2 | 设置写入 localStorage | **PASS** | `ember-corridor.save.v1` → `settings={snapTurnDeg:45, teleportEnabled:false, muted:true, volume:0.35, mouseSensitivity:2.4}`（白名单键）；`ember-corridor.renderer-prefs.v1` 不存在（无头环境默认未写入）；`08-settings.png` 已截并读图 |
| B9.3 | 刷新并重开设置，六项恢复 | **PASS** | 刷新后 `phase=lobby`；六项值全部恢复：35%、2.4×、45°、teleport 未勾选、haptics 未勾选、muted 已勾选；`08b-settings-persisted.png` 已截并读图 |
| B10.1 | 无 XR 时点击 `btn-enter-vr` | **PASS** | 未弹安全层（headless `navigator.xr` 对象存在但 `isSupported` 为假）；顶部 toast 文案：**“当前设备未检测到 VR（桌面预览模式）。连接 PICO 4 并通过 HTTPS / PICO Browser 访问后可进入 VR。”**；`xr-status` 文案：**“当前设备未检测到 VR（桌面预览模式）”**；`isXR=false`，仍 lobby/标题可见，无新增 pageerror；`11-xr-unsupported.png` 已截并读图 |
| B10.2 | XR 偏好键/确认标记检查 | **PASS（按实际路径）** | 未触发安全确认（`safetyConfirmedInTest=false`），故不产生 `vrSafetyAcknowledged=true`；`ember-corridor.renderer-prefs.v1` 不存在；存档 key 存在且正常 |
| B11.1 | 390×844 非 debug 标题页响应式 | **PASS** | `innerWidth=390`、`docScrollWidth=390`、`bodyScrollWidth=390`，溢出元素 `[]`；标题全屏可见；`.game-title` (34.94,204.55) 320.13×80.02；`btn-start` (22,380.56) 346×56（高 56 ≥ 40）；snapshot 可读（lobby, seed "777"）；`killAll/setHp=undefined`；`09-mobile-title.png` 已截并读图 |
| B12.1 | 全程错误计数 | **PASS** | `pageErrors=0`、`consoleErrors=0`、`consoleWarnings=0`、`requestFailures=0` |

说明：`S3.3`–`S3.5` 执行顺序为先冲刺、右键格挡，再做鼠标视角（功能编号保持唯一），以确保冲刺朝开阔方向能验证真实位移；均使用真实键盘/鼠标事件（仅“无敌”与清房/设血使用 debug 钩子完成闭环）。

## 5. C. 截图视觉审查（均使用 `read_image` 逐张实际查看）

| 截图 | 大小 | 视觉结论 |
|---|---|---|
| `01-title.png` (1440×900) | 844,744 B | **通过**。背景为立体熔炉竞技场（右侧巨大炉体/红金柱、地面网格与中央法阵、前景巨剑），非纯黑/花屏；标题“余烬回廊”与副标题完整可读；按钮与操作说明分区清晰，无相互遮挡；右上“进入 VR（当前设备不支持）”语气明确 |
| `02-combat.png` (1440×900) | 202,374 B | **通过**。战斗场景清晰：2 个红色敌人、中央法阵与熔炉立柱；左上生命 100/100、冲刺条；顶部“第 1 / 7 层 · 余烬前厅”/“敌人 2”；准星、持剑手、底部操作条均可见且不重叠 |
| `03-fight.png` (1440×900) | 177,129 B | **通过（附说明）**。真实攻击过程中截取：HUD 显示敌人已降为 1、余烬得分 10、冲刺冷却 2.5s，画面为竞技场立柱/墙面/地面网格与右下剑身，运行无异常。此帧准星朝向未把剩余敌人收入画面，作为“战斗画面展示”略弱，但击杀由日志中 enemies 2→1、score 0→10 证实，非功能缺陷 |
| `04-reward.png` (1440×900) | 342,905 B | **通过**。三张奖励卡并排完整：疾风羽/霜触/霜甲，均显示稀有度“普通”、流派、`Lv.0 → Lv.1`、描述与 1/2/3 按键提示；文字对比度足够可读，背景压暗；标题、卡面、下方提示无重叠裁剪 |
| `05-boss.png` (1440×900) | 289,075 B | **通过**。Boss“熔炉典狱长”居中巨型红金机甲，顶部 Boss 血条 260/260 与名称；房名“第 7 / 7 层 · 熔炉王座”、敌人 1；两侧熔炉火盆/立柱与地面网格构成王座氛围，场景充实可辨识，非空白；右上 5 个词条 chip 不遮挡主场景/标题 |
| `06-victory.png` (1440×900) | 407,463 B | **通过**。居中结算卡：“VICTORY · RUN COMPLETE / 胜利”，用时 00:16、到达第 7/7 层、击杀 22、余烬得分 354、已选祝福 chip 行、种子 777 与历史最佳；按钮“再次挑战/返回大厅”完整可见，无文字溢出；背景竞技场压暗仍可辨 |
| `07-defeat.png` (1440×900) | 341,299 B | **通过**。结算卡“DEFEATED · RUN COMPLETE / 失败”，HP 0/100，四项数值 00:00/第 1/7 层/0/0，已选祝福“暂无词条”，种子 778，历史最佳与按钮正常显示；无重叠或裁剪 |
| `08-settings.png` (1440×900) | 262,256 B | **通过**。设置弹窗完整显示主音量 35%、鼠标灵敏度 2.4×、VR 瞬转 45°、遥杆传送未勾选、震动未勾选、静音已勾选、完成按钮；左下性能面板为前一步保留显示，与设置弹窗分处两侧、不遮挡 |
| `08b-settings-persisted.png` (1440×900) | 419,887 B | **通过**。刷新后从标题打开设置，六项控件值与修改后一致；背景标题页压暗，弹窗居中无遮挡裁剪 |
| `09-mobile-title.png` (390×844) | 228,091 B | **通过**。竖屏标题与开始按钮完整、显眼；`进入 VR（当前设备不支持）` 在窄按钮内换成两行但仍完整显示且未溢出；副标题、操作说明、历史记录（已试炼 2 局 · 胜利 1 次）与底部说明均可读，无横向滚动/遮挡 |
| `10-perf-panel.png` (1440×900) | 346,122 B | **通过**。暂停弹窗“已暂停”与四个按钮清晰；左下性能面板显示 FPS 14 / 帧耗时 69.7 ms / 绘制 21 meshes / 场景 21 网格·0 弹丸，未遮挡暂停按钮 |
| `11-xr-unsupported.png` (1440×900) | 854,374 B | **通过**。标题页正常渲染，顶部出现中文 toast 说明当前设备未检测到 VR 及 PICO 4/HTTPS/PICO Browser 建议；标题按钮可用，无错误覆盖层或崩溃痕迹 |

通用结论：所有关键截图均非纯黑/花屏；标题与 HUD 不互相遮挡；奖励卡与结算层文字可读；Boss 场景可辨识；移动端无横向溢出。软件渲染下截图角落 FPS 为 4–16 属 SwiftShader 现象，不作为真实设备性能结论。

## 6. 错误与持久化摘要

- **pageerror：0**；**console.error：0**；**console.warn：0**；**requestfailed：0**（主流程 S1–S12 全周期监听，结果 JSON 可核对）。
- 实际存档 key：`ember-corridor.save.v1`（非 debug 路径刷新后仍保持：`runs=2, victories=1, bestRoom=6, bestFloor=7, lastSeed="778"`，history 2 条）。
- 胜利时：`runs=1, victories=1, bestRoom=6, bestFloor=7, lastSeed="777"`。
- 设置持久化：`save.settings` 白名单键 `{snapTurnDeg, teleportEnabled, muted, volume, mouseSensitivity}`；刷新后六项控件全部恢复。
- 渲染偏好 key：`ember-corridor.renderer-prefs.v1` 在无头默认环境未创建（无头无 XR，偏好取默认 false，符合实现）。
- `vrSafetyAcknowledged`：由于 `isSupported=false` 直接走中文提示、不弹安全层，本轮未产生该标记；安全确认分支需在支持 XR 的设备上验证。

## 7. 环境与限制

1. **软件渲染**：Edge headless + SwiftShader；FPS 仅作“可渲染、不崩溃”的冒烟，不代表 PICO 4 或硬件浏览器帧率，本报告不声称达到 72 FPS。
2. **无 PICO 真机 / WebXR 不可用**：仅验证了“不支持路径”的中文提示、不进入 XR、无异常；无法验证真实手柄输入、摇杆传送、分段瞬转、震动、VR 安全确认层及 PICO 端 72 FPS。`S10.1` 中 headless `navigator.xr` 存在但 `isSupported` 为假，因此未出现 `screen-vr-safety`。
3. **真实战斗范围**：真实键鼠完成移动、视角、Shift、右键格挡与 7.4s 连续左键攻击（真实击杀 1 个）；完整 7 层循环用 debug `invincible/killAll` 加速清房（任务允许），未进行真人纯键鼠全流程通关，也未验证帧率与难度平衡。
4. **格挡反馈**：右键格挡只断言了无异常/未暂停/状态保持，未强断言格挡视觉、减伤或弹反逻辑（由核心单测覆盖）；首次站立测 FPS 时若未开无敌会先掉血，脚本已改为先开无敌并验证站桩 FPS 期间 HP 保持 100。
5. **03-fight 构图**：该帧在真实攻击中截取但剩余敌人不在视野内（HUD 已显示敌人 1/得分 10），功能证据由快照与日志提供。

## 8. 缺陷与建议（非阻断）

| 级别 | 项 | 详情 / 复现 | 期望 vs 实际 | 涉及文件 |
|---|---|---|---|---|
| 低（文档不一致） | 文档中的存档键名/设置字段与实际不一致 | 复现：对照文档与 localStorage——`docs/GAME_DESIGN.md:134` 与 `docs/ARCHITECTURE.md:163` 写 `ember-corridor-save-v1`，并称 `haptics`/`vrSafetyAcknowledged` 位于该存档；实际存档 key 为 `ember-corridor.save.v1`（`docs/CORE_API.md:578`、`src/core/save.ts:9`），`save.settings` 白名单仅含 `snapTurnDeg/teleportEnabled/muted/volume/mouseSensitivity`，`haptics`/`vrSafetyAcknowledged` 由渲染端独立的 `ember-corridor.renderer-prefs.v1` 保存（见 `docs/render-evidence.txt:100,189`） | 期望文档与实现一致；实际旧键名/字段说明会误导排查与手工清理存档。功能本身正常 | `docs/GAME_DESIGN.md:134`、`docs/ARCHITECTURE.md:163,199`（建议按 CORE_API 与实现修订）；实现 `src/core/save.ts:9`、`src/ui/settings.ts` |
| 提示（非缺陷） | 08 设置截图左下仍显示性能面板 | 复现：暂停→开性能面板→打开设置→截图 | 非遮挡、按钮均可点；若追求最简视觉可在进入设置时隐藏或忽略 | `src/ui/screens.ts` / `src/styles.css`（无需为本验收修复） |
| 建议（测试资产） | 03-fight 构图可更直观 | 复现：完成视角转动后立即攻击并 1.6s 截图，剩余敌人可能不在画面中心 | 功能已验证；若需宣传级截图，可在截图前将准星转回最近敌人 | `scripts/browser-acceptance.mjs`（仅验收脚本，不涉及应用源码） |

**无阻断/功能缺陷，无需应用源码修复。**

## 9. 复现方式与证据索引

```bat
cd /d E:\deepseek\ember-corridor
pnpm typecheck
pnpm test
pnpm build
node scripts\browser-acceptance.mjs
```

- 脚本自动在 `127.0.0.1:4199` 启停静态服务、启动 headless Edge（临时 profile）、执行全部检查与截图，结束后关闭浏览器与服务进程树；找不到 Edge 或 puppeteer-core 时会给出清晰错误。可用 `EDGE_PATH`、`PUPPETEER_CORE_PATH`、`ACCEPTANCE_PORT` 覆盖路径/端口。
- 机器可读结果：`docs/acceptance/browser-result.json`（38 results、12 screenshots、耗时 50,976 ms、错误计数 0）。
- 最终浏览器日志：`docs/acceptance/logs/browser.log`；首轮脚本断言问题历史日志：`docs/acceptance/logs/browser-run1.log`。
- 工程日志：`docs/acceptance/logs/typecheck.log`、`docs/acceptance/logs/test.log`、`docs/acceptance/logs/build.log`。
- 截图目录：`docs/acceptance/screenshots/`（01、02、03、04、05、06、07、08、08b、09、10、11 共 12 张）。
- 清理核验：验收结束后 `127.0.0.1:4199` 无 LISTEN  socket，任务创建的 Edge 进程已退出（仅剩执行检查的 shell/harness 自身）。

---

## 2026-12-30 XR 黑屏修复复核

- 复核时间：2026-12-30 10:33–10:37（Asia/Shanghai）
- 复核范围：独立复核 PICO「进入 VR」黑屏修复；只读应用源码/配置/依赖，只写入 `docs/acceptance/**`（含本轮重新生成的验收结果与截图）。
- 被测范围：`src/main.ts`、`src/render/xr.ts`、`docs/XR_FIX_NOTES.md`；未改核心、数据、测试与构建配置。
- **独立 verdict = pass（代码级 + 桌面回归层面）**。未进行 PICO 真机复测，不能把本结论解读为“已在头显上确认黑屏消失”；真机限制见下文。

### 1. 原因摘要与代码复核

**原因链路（与 Babylon 9.40.0 实际源码核对一致）**：旧 `src/main.ts` 用自建 `window.requestAnimationFrame(frame)` 驱动并直接 `scene.render()`，从未调用 `engine.runRenderLoop(frame)`。Babylon `WebXRSessionManager.runXRRenderLoop()`（`node_modules/.pnpm/@babylonjs+core@9.40.0/node_modules/@babylonjs/core/XR/webXRSessionManager.js:474-512`）会挂上 `customAnimationFrameRequester`，把帧调度切到 `XRSession.requestAnimationFrame`，随后只调用一次 `engine._renderLoop()`；而 `AbstractEngine._renderLoop()`（`.../Engines/abstractEngine.pure.js:503-510`）只有在 `_activeRenderLoops.length > 0` 时才会排下一帧。旧实现下 `_activeRenderLoops` 为空 → 不会请求第二个 XR 帧 → `onXRFrameObservable` 不再触发 → `WebXRExperienceHelper.enterXRAsync()` 中等待首帧的 `addOnce` 永不完成 → 状态停在 `ENTERING_XR`、无新帧上屏，与真机黑屏卡在进入阶段一致。新实现把 `frame` 注册进 engine，帧循环前提成立。

| 复核点 | 结论 | 证据（源码位置） |
|---|---|---|
| 主循环确由 `engine.runRenderLoop` 驱动 | **PASS**。启动处只有一次 `engine.runRenderLoop(frame)`；`frame()` 为无参函数，内部取 `performance.now()`，不再调用 `window.requestAnimationFrame` 或 `scene.render` 外的自调度 | `src/main.ts:1124-1150`（`frame` 定义与说明）、`src/main.ts:1345`（唯一注册点）；全 `src/` 搜索无剩余真正 rAF 调用（仅注释） |
| 无重复循环 / 未处理重入 | **PASS**。`runRenderLoop` 只出现一次；`renderFailed` 闸门防止失败后继续执行；`frame` 回调按 engine 顺序调用，无自递归或二次 `_renderLoop` 触发 | `src/main.ts:1134`、`src/main.ts:1345`；`abstractEngine.pure.js:543-551` 对同一函数去重 |
| 渲染异常停止循环与桌面保护 | **PASS**。`scene.render()` 抛错时设置 `renderFailed=true`、调用 `engine.stopRenderLoop(frame)`、记录 `[ember] render failed`；XR 中额外 toast 并 `void xr.exit()`，桌面仍走原有中文错误页 | `src/main.ts:1226-1242`；`abstractEngine.pure.js:395-416,482-510`：`_processFrame` 先清 `_frameHandler`，`stopRenderLoop` 移除回调后 `_activeRenderLoops` 为空，`_renderLoop` 不再排下一帧；桌面待处理帧由 `_cancelFrame` 取消 |
| XR 进出重置帧时钟/性能累计 | **PASS**。`onStateChanged(true/false)` 均重置 `lastFrameTime`、`perfLast/perfFrames/perfAccum`、`pendingYaw`、首帧日志标记，并经 `clearInputState()` 清残留输入；进入时挂 XR 武器、退出时恢复桌面武器与当前覆盖层 | `src/main.ts:1019-1054`、`src/main.ts:384-387` |
| 用户手势内进入 XR | **PASS（代码路径）**。`onEnterVrClick` → `enterVrNow()`（`onVrSafetyConfirm` 同样）同步调用 `xr.enter()`，其首个 `await` 前即调用 `experience.baseExperience.enterXRAsync(...)`，最终同步发起 `navigator.xr.requestSession`，保持点击激活；失败有中文 `xr-status` 与 toast | `src/main.ts:232-265,273-277`、`src/render/xr.ts:228-240` |
| XR 初始化选项存在且按预期生效 | **PASS（类型 + Babylon 实现核对）**。`disableNearInteraction: true`、`disableHandTracking: true`、`inputOptions: { doNotLoadControllerMeshes: true }` 均为 `WebXRDefaultExperience.CreateAsync` 的公开选项；Babylon 中前两者只跳过可选的 `WebXRNearInteraction` / `WebXRHandTracking` 功能插件，`WebXRInput` 仍无条件创建 | `src/render/xr.ts:150-163`；`@babylonjs/core/XR/webXRDefaultExperience.d.ts`；`.../XR/webXRDefaultExperience.js:59-66,86-103` |
| 关闭近交互/手部追踪/控制器模型不破坏手柄输入 | **PASS（静态映射核对）**。`WebXRInput._addAndRemoveControllers` 仍为每个输入源创建 `WebXRInputSource`，`doNotLoadControllerMeshes` 只透传为 `doNotLoadControllerMesh` 并仅跳过 `.loadModel()`；`pointer` 与 `grip` 网格在模型加载前创建，仍每 XR 帧从 `targetRaySpace/gripSpace` 更新位姿，`getWorldPointerRayToRef` 使用 grip/pointer。`xr.poll` 直接读取输入源 `inputSource.gamepad` 按键/摇杆，不依赖近交互或手部网格：右扳机 button 0、左 squeeze button 1、A/X button 4、B/Y button 5、右摇杆横轴瞬转、左摇杆传送瞄准/松开落点 | `.../XR/webXRInput.js:77-92`、`.../XR/webXRInputSource.js:43-48,57,112-117,126-159`；`src/render/xr.ts:361-469`、`src/main.ts:953-1000,1014-1017` |
| 控制器 → 游戏动作映射保持 | **PASS（静态核对）**。扳机边沿：大厅开始 / 结算重开 / 奖励面板射线选卡；战斗中 `triggerHeld` → 攻击、`blockHeld` → 格挡、`skillEdge` → 技能、`snapDir` → 瞬转、`teleportRelease` → 经 `isWalkable` 二次校验后写 `player.x/z`；VR 武器挂在 `grip ?? pointer` | `src/main.ts:954-1000,1197-1207,1014-1017`；`src/render/xr.ts:251-269` |
| 核心/数据/测试/配置未改 | **PASS（mtime 证据，非 Git diff）**。项目无 `.git` 目录，无法给出提交 diff；以时间戳核对：排除 `dist/**` 与 `docs/acceptance/**` 后，2026-12-29 21:00 之后更新的文件只有 `src/main.ts`（10:30:10）、`src/render/xr.ts`（10:31:15）、`docs/XR_FIX_NOTES.md`（10:33:04）。`tests/*` 最新 12-29 19:26:34，`src/core/save.ts`/`run.ts` 19:04:31，`vite.config.ts`/`package.json` 未更新；本轮工程哈希已记入 `docs/acceptance/logs/xr-regression-engineering.log` 对应会话（`vite.config.ts` SHA256 前缀 `70388C307C7633B7`、`package.json` `C844B81CBE02C81E`） | 文件 mtime 清单；核心/测试时间见上文 |
| Chrome 105 兼容性静态抽查 | **PASS（静态，不替代真机/旧内核实测）**。`vite.config.ts:13` 明确 `build.target: 'es2022'`；检查 `dist/assets/index-ByoWN9y3.js`（1,834,070 B）：`toSorted/toReversed/toSpliced/findLast/findLastIndex/Object.groupBy/Map.groupBy/structuredClone/Promise.withResolvers/Iterator.from/RegExp.escape/URL.canParse/Array.fromAsync/Float16Array/Set.prototype.union` 等均 0 命中；仅有的晚于 Chrome 105 API 引用为受运行时守卫的 `Uint8Array.fromBase64`（2 处，`typeof ... === 'function'` 分支）、`Uint8Array.prototype.toBase64`（2 处，`typeof ... === 'function'` 守卫）与 `import.meta.resolve`（2 处，`import.meta.resolve ? ... : new URL(...)` 三元回退）；6 处 `.resize(` 均为 Babylon 引擎/渲染目标/窗口 resize 方法，不是 `ArrayBuffer.prototype.resize`。未见无保护的 Chrome 110+ API 或高于 ES2022 的必需语法；未发现明显阻断性新不兼容 | `vite.config.ts:13`；`dist/assets/index-ByoWN9y3.js` 静态扫描；完整构建日志 `docs/acceptance/logs/xr-regression-engineering.log` |

### 2. 本轮独立命令结果（真实重跑）

| verdict | command（项目根 `E:\deepseek\ember-corridor`，经 `cmd.exe /d /c`） | 退出码 | 关键输出 |
|---|---|---|---|
| **PASS** | `pnpm typecheck` | 0 | `tsc --noEmit` 无诊断；PowerShell 计时 578 ms |
| **PASS** | `pnpm test` | 0 | `Test Files 3 passed (3)`、`Tests 145 passed (145)`；`tests/smoke.test.ts` 1、`tests/core-save.test.ts` 30、`tests/core-engine.test.ts` 114；Vitest Duration 275 ms（外层 788 ms） |
| **PASS** | `pnpm build` | 0 | Vite 8.4.6 构建成功，`✓ built in 385ms`（外层 1,128 ms）；仅 >500 kB chunk 提示；主 chunk `dist/assets/index-ByoWN9y3.js` = **1,834,070 bytes**（1,834.07 kB，gzip 456.53 kB） |
| **PASS** | `node scripts\browser-acceptance.mjs`（输出重定向至 `docs/acceptance/logs/browser-xr-regression.log`） | 0 | 结果 JSON：`verdict=pass`、`checks 38/38 passed`、`failed=0`、`pageErrors=0`、`consoleErrors=0`、`consoleWarnings=0`、`requestFailures=0`；`durationMs=58,463`（外层 59,105 ms）；12 张截图；Edge `Edg/159.0.4402.72` + SwiftShader 软件渲染 |

证据文件：

- 工程日志：`docs/acceptance/logs/xr-regression-engineering.log`（含三条命令 exit code、耗时与完整输出）。
- 浏览器日志：`docs/acceptance/logs/browser-xr-regression.log`（38 条逐项 PASS 与明细；汇总行 `PASS | checks 38/38 passed | pageErrors=0 consoleErrors=0 requestFailures=0`）。
- 机器可读结果：`docs/acceptance/browser-result.json`（本轮已由脚本重新生成；`summary={total:38,passed:38,failed:0,pageErrors:0,consoleErrors:0,requestFailures:0}`）。
- 截图：`docs/acceptance/screenshots/`（本轮已重新生成，共 12 张；`01-title.png` 840,923 B、`02-combat.png` 203,701 B、`03-fight.png` 169,775 B、`04-reward.png` 342,538 B、`05-boss.png` 291,653 B、`06-victory.png` 406,320 B、`07-defeat.png` 340,887 B、`08-settings.png` 270,774 B、`08b-settings-persisted.png` 421,492 B、`09-mobile-title.png` 228,209 B、`10-perf-panel.png` 345,793 B、`11-xr-unsupported.png` 855,699 B）。
- 本 § 之前的 2026-12-29 报告内容与数字作为历史快照保留，未改写；上表均为 2026-12-30 本轮实测值。

### 3. 本轮检查清单

| 检查项 | 结果 | 备注 |
|---|---|---|
| XR 根因复核、主循环 `engine.runRenderLoop` 单注册、无自调度/重复循环、`stopRenderLoop` 与异常路径 | **PASS** | 静态核对 `src/main.ts` 与 Babylon 9.40.0 实现，详见第 1 节 |
| XR 初始化三个新选项与手柄/摇杆/扳机/传送映射不被破坏 | **PASS** | 类型 + Babylon 源码路径核对；真机手感未测 |
| 核心/数据/测试/构建配置未被本次修复改动 | **PASS** | 无 `.git`，采用 mtime 与文件清单证据（见第 1 节） |
| `pnpm typecheck` / `pnpm test` / `pnpm build` | **PASS / PASS / PASS** | exit 0 / 0 / 0；145/145；构建成功 |
| 桌面全量浏览器验收脚本（启动→战斗→真实输入→奖励循环→Boss→胜利→重开→失败→大厅→暂停/性能→设置持久化→无 XR 提示→移动端） | **PASS** | 38/38，耗时 58,463 ms（结果 JSON）；本轮重新生成全部截图 |
| 渲染/控制台回归 | **PASS** | `pageErrors=0`、`consoleErrors=0`、`consoleWarnings=0`、`requestFailures=0` |
| 本轮视觉抽查 | **PASS** | 重新读图查看 `02-combat.png` 与 `05-boss.png`：竞技场与 Boss/熔炉王座场景正常渲染、HUD/词条/血条清晰、非纯黑非花屏；12 张截图均非空。历史完整 12 张读图审查见前一 § |
| 进程/端口清理 | **PASS** | 验收结束后 `127.0.0.1:4199` 无 LISTEN；`msedge.exe` 进程数 0；无残留 `browser-acceptance.mjs`/vite preview 子进程（仅 harness 自身进程） |
| 真机 PICO 4 复测 | **未执行（限制，不计 FAIL）** | 本机无 PICO 头显；headless Edge 无可用 XR 会话，只覆盖了“无 XR 中文提示”路径，不能直接验证沉浸帧循环修复在真机生效 |

**本轮未发现阻断缺陷，无 FAIL 项。**

### 4. 环境、限制与真机复测建议

1. **仍未真机验证**：修复针对 PICO 4 / PicoBrowser Chromium 105 的沉浸式会话帧循环，而本机仅有 Edge headless（`Edg/159.0.4402.72`、SwiftShader），无 WebXR 设备。`src/main.ts` 的 `runRenderLoop` 修复与 Babylon XR 帧循环链路已在源码级核对成立，桌面回归 38/38 通过，但“点击进入 VR 后不再黑屏、能进入 IN_XR 并看到场景”仍需在 PICO 上确认；手柄实际按键/摇杆/传送/震动、VR 面板、退出会话恢复与真实帧率同样未在真机验证。
2. **Chrome 105 未实机运行**：兼容性结论来自 `build.target='es2022'` 与主 chunk 静态扫描；无 Chrome 105 / PicoBrowser 可执行环境，不排除运行时行为或设备固件差异。
3. **XR 异常恢复路径未真实触发**：`scene.render()` 抛错时 `stopRenderLoop(frame)` 后尝试 `xr.exit()` 的路径仅做了静态核对（`_frameHandler=0` 时不会再排帧，`_activeRenderLoops` 为空；退出后覆盖层恢复逻辑在 `src/main.ts:1038-1053`）；真机上异常退出及再进入未测。
4. **建议的真机复测步骤**（不改代码）：
   - 通过 HTTPS 访问构建产物（例如原 PICO 使用的隧道地址），打开 `/?xrdebug=1&seed=42&debug=1`（至少带 `?xrdebug=1`）。
   - PICO 浏览器开启 USB/无线调试后，用电脑 Chrome `chrome://inspect/#devices` 或 `adb logcat | grep -i -E "ember-xr|chromium|console"` 观察控制台。
   - 点「进入 VR」（如出现安全确认先确认）；正常日志应依次为 `boot ok, engine.runRenderLoop(frame) started` → `immersive-vr supported: true` → `WebXRDefaultExperience init: true` → `enter requested` → `enter resolved (等待首个 XR 帧切换为 IN_XR)` → `state changed in-xr` → `first in-xr frame processed Nms`。
   - 头显中确认：① 不再黑屏且场景/双手武器/VR 面板可见；② 右手扳机攻击与面板选卡、左手 squeeze 格挡、A/X 技能、B/Y 暂停/恢复、右摇杆分段瞬转、左摇杆传送标记与合法落点；③ 设置中的震动开关与手柄震动（若有）生效；④ 退出 VR 后桌面标题/HUD/输入恢复正常，并可再次进入 VR。
   - 若仍卡在 `enter resolved` 且无 `state changed in-xr`，记录该段日志与 `xrdebug` 输出；若停在 `enter requested`/`enter failed`，记录中文失败原因与浏览器权限/HTTPS 情况。
5. **非阻断观察（既有错误路径，非本次修复引入）**：`WebXRDefaultExperience.CreateAsync` 内部捕获异常时会返回未装好 `baseExperience` 的部分对象（`.../XR/webXRDefaultExperience.js:112-115`），`src/render/xr.ts:164` 的 `attach(experience)` 随后可能抛出 `TypeError`，导致 `init` 保存的 `lastError` 变成属性访问错误而非原始初始化原因（`src/render/xr.ts:166-170`）。它不影响正常进入 XR 的本次修复结论；建议后续在 `attach` 前检查 `experience.baseExperience`/`experience.input` 是否就绪并保留原始错误，本次只读验收未改动源码。

---

## 2027-01-02 追加回归（剑气能量制 + 坐姿模式）

- 回归时间：2027-01-02 19:30–19:35（Asia/Shanghai）；改动范围：剑气 6s 冷却改为**近战充能能量制**（`SaveSettings`/`PlayerState` 新增 seatedMode 与剑气能量字段，`src/core/run.ts`、`src/ui/hud.ts`、`src/render/vrpanel.ts`、`src/render/xr.ts` 坐姿抬升、设置面板新「坐姿模式」勾选框），文档与验收脚本同步。
- 回归结果：`tsc --noEmit` exit 0；Vitest **204/204**（10 文件，含重写的 `tests/sword-qi.test.ts` 8 项与扩展的 `tests/core-save.test.ts` seatedMode 白名单断言）；`vite build` exit 0（`dist/assets/index-DDG23800.js` 2,499.89 kB / gzip 603.15 kB）；`node scripts/browser-acceptance.mjs` exit 0，`browser-result.json` verdict=pass、**40/40 PASS**（S3.7 重写为能量制：先普通攻击充能至 HUD「就绪」，按 `Q` 后能量清空且敌人被击杀/清房；S9.1–S9.3 设置七控件含新增坐姿开关，`seatedMode:true` 写入 `save.settings` 并在刷新后恢复），pageErrors/consoleErrors/requestFailures 均 0。
- 注意：本文正文第 4/6 节的「六项设置」「5 键白名单」为历史快照；当前实际为**七项控件 / 6 键白名单**（新增 `seatedMode`），以 `docs/acceptance/browser-result.json` 与 `docs/CORE_API.md` 为准。
- 仍不覆盖 PICO 4 真机：坐姿模式抬升观感、扳机释放能量剑气的真机手感，见 `docs/PICO_CHECKLIST.md` §5/§6.2a。

## 2027-01-02 追加回归（剑气充能节奏调优）

- 问题：初版 +16/命中且 `enterRoom` 每次清空能量，首房 2 只噬烬者共 6 次命中仅 96 能量（未暴击即攒不满），实测经常攒不到 100。
- 改动：`swordQiEnergyPerHit` 16→25（4 次命中满槽）、暴击 +37.5；新增 `swordQiEnergyParry = 20`（弹反成功充能）；移除 `enterRoom` 的能量清零，改为跨房间保留，仅释放或新开一局清零。
- 回归：Vitest **206/206**（新增首房真实敌数可满槽、弹反充能、跨房保留用例）、`tsc --noEmit` exit 0、`vite build` exit 0（`index-DbYpPPuU.js` 2,499.93 kB / gzip 603.16 kB）、无头验收 **40/40 PASS**（S3.7 由「就绪」按 Q 释放并清空，`energyDrained:true` / `damageOrKill:true`，pageErrors/consoleErrors/requestFailures 均 0）。
- 注意：正文及上一附录中「+16/命中」「换房重置」为历史快照；当前以 `src/data/content.ts` 与 `docs/GAME_DESIGN.md` 为准。
