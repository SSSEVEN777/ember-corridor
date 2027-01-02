#!/usr/bin/env node
/**
 * 《余烬回廊》 independent browser acceptance (standalone, re-runnable).
 *
 * Usage (from project root, after `pnpm build`):
 *   node scripts/browser-acceptance.mjs
 *
 * Serves ./dist on 127.0.0.1:4199 with an in-process static server, launches
 * headless Edge (SwiftShader) through the pre-installed puppeteer-core, drives
 * the real game with keyboard/mouse/UI clicks, writes screenshots to
 * docs/acceptance/screenshots and a machine-readable result to
 * docs/acceptance/browser-result.json. No npm dependencies are installed.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = path.join(ROOT, 'dist');
const ACCEPTANCE_DIR = path.join(ROOT, 'docs', 'acceptance');
const SHOTS_DIR = path.join(ACCEPTANCE_DIR, 'screenshots');
const RESULT_JSON = path.join(ACCEPTANCE_DIR, 'browser-result.json');
const HOST = '127.0.0.1';
const PORT = Number(process.env.ACCEPTANCE_PORT || 4199);
const BASE_URL = `http://${HOST}:${PORT}`;
const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\EdgeCore\\159.0.4402.72\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);
const PUPPETEER_CANDIDATES = [
  process.env.PUPPETEER_CORE_PATH,
  'E:\\deepseek\\konbini-verify\\node_modules\\puppeteer-core',
].filter(Boolean);
const SAVE_KEY = 'ember-corridor.save.v1';
const RENDERER_PREFS_KEY = 'ember-corridor.renderer-prefs.v1';
const MODIFIER_NAMES = ['killAll', 'setHp', 'skipToRoom', 'invincible'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const pageErrors = [];
const consoleErrors = [];
const consoleWarnings = [];
const requestFailures = [];
const screenshots = [];
let currentStep = 'boot';

function fail(msg) {
  throw new Error(msg);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}
function firstLine(err) {
  return String(err && err.message ? err.message : err).split('\n')[0];
}
function log(msg) {
  process.stdout.write(`${msg}\n`);
}

let browser = null;
let server = null;

function attachListeners(page, tag) {
  page.on('pageerror', (err) => {
    const item = { tag, step: currentStep, message: String(err && err.stack ? err.stack : err) };
    pageErrors.push(item);
    log(`  [pageerror:${tag}] ${String(err && err.message ? err.message : err)}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const loc = msg.location();
      const item = {
        tag,
        step: currentStep,
        text: msg.text(),
        location: loc && loc.url ? `${loc.url}:${loc.lineNumber}:${loc.columnNumber}` : '',
      };
      consoleErrors.push(item);
      log(`  [console.error:${tag}] ${item.text}`);
    } else if (msg.type() === 'warning') {
      consoleWarnings.push({ tag, step: currentStep, text: msg.text() });
    }
  });
  page.on('requestfailed', (req) => {
    const item = {
      tag,
      step: currentStep,
      url: req.url(),
      error: req.failure() ? req.failure().errorText : 'unknown',
    };
    requestFailures.push(item);
    log(`  [requestfailed:${tag}] ${item.url} (${item.error})`);
  });
}

async function step(id, name, fn) {
  currentStep = id;
  try {
    const detail = await fn();
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
    results.push({ id, name, pass: true, detail: detail ?? null });
    log(`PASS [${id}] ${name} :: ${text}`);
  } catch (err) {
    const message = firstLine(err);
    results.push({ id, name, pass: false, detail: message });
    log(`FAIL [${id}] ${name} :: ${message}`);
  }
}

async function getSnap(page) {
  return await page.evaluate(() => {
    const d = window.__emberDebug;
    return d && typeof d.snapshot === 'function' ? d.snapshot() : null;
  });
}

async function waitSnap(page, expr, timeout, label) {
  const fn = new Function(`const s = window.__emberDebug && window.__emberDebug.snapshot && window.__emberDebug.snapshot(); return !!(s && (${expr}));`);
  try {
    await page.waitForFunction(fn, { timeout, polling: 100 });
  } catch (err) {
    const s = await getSnap(page).catch(() => null);
    const extra = await page
      .evaluate(() => ({
        titleVisible: !!document.querySelector('[data-testid="screen-title"]') && !document.querySelector('[data-testid="screen-title"]').hidden,
        rewardVisible: !!document.querySelector('[data-testid="screen-reward"]') && !document.querySelector('[data-testid="screen-reward"]').hidden,
        resultVisible: !!document.querySelector('[data-testid="screen-result"]') && !document.querySelector('[data-testid="screen-result"]').hidden,
        pauseVisible: !!document.querySelector('[data-testid="screen-pause"]') && !document.querySelector('[data-testid="screen-pause"]').hidden,
      }))
      .catch(() => null);
    fail(`${label || 'snapshot 条件'} 超时 ${timeout}ms: ${firstLine(err)}; snapshot=${JSON.stringify(s)}; dom=${JSON.stringify(extra)}`);
  }
  return await getSnap(page);
}

async function isVisible(page, selector) {
  return await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0 && r.width > 0 && r.height > 0;
  }, selector);
}

async function waitVisible(page, selector, timeout = 6000) {
  try {
    await page.waitForFunction(
      (sel) => {
        const el = document.querySelector(sel);
        if (!el) return false;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0 && r.width > 0 && r.height > 0;
      },
      { timeout, polling: 100 },
      selector,
    );
  } catch {
    fail(`元素未可见: ${selector} (${timeout}ms)`);
  }
}

async function clickSel(page, selector, timeout = 6000) {
  let handle;
  try {
    handle = await page.waitForSelector(selector, { visible: true, timeout });
  } catch {
    fail(`找不到可点击元素: ${selector} (${timeout}ms)`);
  }
  await handle.click();
}

async function readText(page, selector) {
  return await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : null;
  }, selector);
}

async function shot(page, filename) {
  const target = path.join(SHOTS_DIR, filename);
  await page.screenshot({ path: target, type: 'png' });
  const st = await fsp.stat(target);
  screenshots.push({ file: filename, bytes: st.size });
  log(`  [screenshot] ${filename} (${st.size} bytes)`);
  return target;
}

async function holdKey(page, key, ms) {
  await page.keyboard.down(key);
  try {
    await sleep(ms);
  } finally {
    await page.keyboard.up(key).catch(() => {});
  }
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}
function r3(n) {
  return Math.round(n * 1000) / 1000;
}

async function readCards(page) {
  return await page.evaluate(() => {
    return [...document.querySelectorAll('[data-testid^="reward-card-"]')].map((el) => ({
      testid: el.getAttribute('data-testid'),
      index: el.getAttribute('data-index'),
      upgradeId: el.getAttribute('data-upgrade-id'),
      rarity: el.getAttribute('data-rarity'),
      name: String(el.querySelector('.reward-name')?.textContent || '').trim(),
      rarityText: String(el.querySelector('.reward-rarity')?.textContent || '').trim(),
      archetype: String(el.querySelector('.reward-archetype')?.textContent || '').trim(),
      stacks: String(el.querySelector('.reward-stacks')?.textContent || '').trim(),
      desc: String(el.querySelector('.reward-desc')?.textContent || '').trim(),
      key: String(el.querySelector('.reward-key')?.textContent || '').trim(),
      aria: el.getAttribute('aria-label') || '',
      visible: el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
    }));
  });
}

async function readChips(page) {
  return await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="upgrade-list"] [data-upgrade-id]')].map((el) => ({
      id: el.getAttribute('data-upgrade-id'),
      text: String(el.textContent || '').replace(/\s+/g, ' ').trim(),
    })),
  );
}

async function waitReward(page, expectedRoom, timeout = 8000) {
  try {
    await page.waitForFunction(
      (room) => {
        const s = window.__emberDebug && window.__emberDebug.snapshot && window.__emberDebug.snapshot();
        const screen = document.querySelector('[data-testid="screen-reward"]');
        const cs = screen ? getComputedStyle(screen) : null;
        const cards = [...document.querySelectorAll('[data-testid^="reward-card-"]')];
        return !!(
          s &&
          s.phase === 'reward' &&
          s.roomIndex === room &&
          s.enemies === 0 &&
          screen &&
          !screen.hidden &&
          cs.display !== 'none' &&
          cs.visibility !== 'hidden' &&
          cards.length === 3
        );
      },
      { timeout, polling: 100 },
      expectedRoom,
    );
  } catch (err) {
    const s = await getSnap(page).catch(() => null);
    const cards = await page.evaluate(() => document.querySelectorAll('[data-testid^="reward-card-"]').length).catch(() => -1);
    fail(`等待 room ${expectedRoom} 奖励界面失败: ${firstLine(err)}; snapshot=${JSON.stringify(s)}; cards=${cards}`);
  }
  return await getSnap(page);
}

async function assertRewardCards(page, expectedRoom) {
  await waitVisible(page, '[data-testid="screen-reward"]', 4000);
  await waitVisible(page, '[data-testid="reward-card-0"]', 4000);
  const cards = await readCards(page);
  assert(cards.length === 3, `room ${expectedRoom} 奖励卡应为 3 张，实际 ${cards.length}`);
  const ids = cards.map((c) => c.upgradeId);
  assert(ids.every((id) => id && id.trim()), `奖励卡存在空 data-upgrade-id: ${JSON.stringify(ids)}`);
  assert(new Set(ids).size === ids.length, `奖励卡 data-upgrade-id 重复: ${JSON.stringify(ids)}`);
  for (const c of cards) {
    assert(c.testid === `reward-card-${c.index}`, `奖励卡 testid/index 不一致: ${JSON.stringify(c)}`);
    assert(c.name && c.rarityText && c.stacks, `奖励卡缺少名称/稀有度/层数: ${JSON.stringify(c)}`);
    assert(c.visible, `奖励卡不可见/尺寸为 0: ${c.testid}`);
  }
  return cards;
}

async function readSaveState(page) {
  return await page.evaluate(
    ({ saveKey, prefsKey }) => {
      const parse = (key) => {
        const raw = localStorage.getItem(key);
        if (raw === null) return { raw: null, value: null, parseError: null };
        try {
          return { raw, value: JSON.parse(raw), parseError: null };
        } catch (err) {
          return { raw, value: null, parseError: String(err) };
        }
      };
      return {
        keys: Object.keys(localStorage),
        save: parse(saveKey),
        prefs: parse(prefsKey),
      };
    },
    { saveKey: SAVE_KEY, prefsKey: RENDERER_PREFS_KEY },
  );
}

async function setControl(page, testid, value) {
  return await page.evaluate(
    ({ testid, value }) => {
      const el = document.querySelector(`[data-testid="${testid}"]`);
      if (!el) throw new Error(`找不到设置控件 ${testid}`);
      if (el.type === 'checkbox') {
        if (el.checked !== value) el.click();
        return { id: testid, type: 'checkbox', checked: el.checked };
      }
      if (el.tagName === 'SELECT') {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(el, String(value));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { id: testid, type: 'select', value: el.value };
      }
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, String(value));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { id: testid, type: el.type, value: el.value };
    },
    { testid, value },
  );
}

async function readControls(page) {
  return await page.evaluate(() => {
    const q = (id) => document.querySelector(`[data-testid="${id}"]`);
    const item = (id) => {
      const el = q(id);
      return el ? { value: el.value, checked: el.checked, type: el.type, tag: el.tagName } : null;
    };
    return {
      volume: item('set-volume'),
      volumeLabel: String(q('set-volume-value')?.textContent || '').trim(),
      sensitivity: item('set-mouse-sensitivity'),
      sensitivityLabel: String(q('set-mouse-sensitivity-value')?.textContent || '').trim(),
      snapTurn: item('set-snap-turn'),
      teleport: item('set-teleport-enabled'),
      seated: item('set-seated-mode'),
      haptics: item('set-haptics'),
      muted: item('set-muted'),
    };
  });
}

/** Static file server for the freshly built dist/. */
function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  return (
    {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.wasm': 'application/wasm',
      '.glb': 'model/gltf-binary',
      '.woff2': 'font/woff2',
      '.mp3': 'audio/mpeg',
      '.ogg': 'audio/ogg',
      '.wav': 'audio/wav',
    }[ext] || 'application/octet-stream'
  );
}

async function startServer() {
  const indexFile = path.join(DIST, 'index.html');
  if (!fs.existsSync(indexFile)) {
    throw new Error(`未找到构建产物 ${indexFile}，请先在项目根执行 pnpm build`);
  }
  server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' });
        res.end('Method Not Allowed');
        return;
      }
      const url = new URL(req.url, BASE_URL);
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = path.resolve(DIST, `.${rel}`);
      const inside = file === DIST || file.startsWith(DIST + path.sep);
      if (!inside) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const data = await fsp.readFile(file);
      res.writeHead(200, {
        'Content-Type': contentType(file),
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${PORT} 已被占用；请关闭占用 ${BASE_URL} 的进程或设置 ACCEPTANCE_PORT`));
      } else reject(err);
    };
    server.once('error', onError);
    server.listen(PORT, HOST, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

function cleanupBrowserTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000 });
    } catch {
      /* ignore */
    }
  } else {
    try {
      proc.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

async function run() {
  // Resolve tools first, with clear errors and zero side effects on failure.
  const edgePath = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
  if (!edgePath) {
    throw new Error(`找不到 Edge。可设置 EDGE_PATH。已尝试: ${EDGE_CANDIDATES.join(' ; ')}`);
  }
  const require = createRequire(import.meta.url);
  let puppeteer = null;
  let puppeteerResolved = null;
  const loadErrors = [];
  for (const candidate of PUPPETEER_CANDIDATES) {
    try {
      puppeteer = require(candidate);
      puppeteerResolved = candidate;
      break;
    } catch (err) {
      loadErrors.push(`${candidate}: ${firstLine(err)}`);
    }
  }
  if (!puppeteer || typeof puppeteer.launch !== 'function') {
    throw new Error(`无法加载 puppeteer-core（不会自动安装依赖）。可设置 PUPPETEER_CORE_PATH。已尝试:\n${loadErrors.join('\n')}`);
  }

  await fsp.mkdir(SHOTS_DIR, { recursive: true });
  await startServer();

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  log(`独立浏览器验收启动: ${BASE_URL} | Edge=${edgePath} | puppeteer-core=${puppeteerResolved}`);

  browser = await puppeteer.launch({
    executablePath: edgePath,
    headless: true,
    defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 1 },
    args: [
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--window-size=1440,900',
    ],
  });
  const browserProc = browser.process();
  const launchInfo = { executablePath: edgePath, puppeteerCore: puppeteerResolved, headless: true, viewport: '1440x900 (desktop) / 390x844 (mobile)' };
  let contextForReport = { launch: launchInfo, startedAt, baseUrl: BASE_URL };

  const page = await browser.newPage();
  attachListeners(page, 'main');
  let canvasBox = { x: 0, y: 0, width: 1440, height: 900, cx: 720, cy: 450 };

  // ------------------------------------------------------------------ 1. boot
  await step('S1.1', 'debug 页面启动 / canvas 与标题层可见 / snapshot 可读', async () => {
    await page.goto(`${BASE_URL}/?seed=777&debug=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="game-canvas"]', { timeout: 30000 });
    await page.waitForFunction(() => !!(window.__emberDebug && typeof window.__emberDebug.snapshot === 'function'), { timeout: 30000, polling: 100 });
    await waitVisible(page, '[data-testid="screen-title"]', 10000);
    const snap = await getSnap(page);
    assert(snap && snap.phase === 'lobby', `初始 snapshot.phase 应为 lobby，实际 ${JSON.stringify(snap && snap.phase)}`);
    const dom = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="game-canvas"]');
      const r = canvas ? canvas.getBoundingClientRect() : null;
      const api = window.__emberDebug || {};
      return {
        canvas: r ? { x: r.x, y: r.y, width: r.width, height: r.height, pixelW: canvas.width, pixelH: canvas.height } : null,
        titleVisible: !!document.querySelector('[data-testid="screen-title"]') && !document.querySelector('[data-testid="screen-title"]').hidden,
        titleText: String(document.querySelector('.game-title')?.textContent || '').trim(),
        apiTypes: Object.fromEntries(['killAll', 'setHp', 'skipToRoom', 'invincible', 'snapshot'].map((k) => [k, typeof api[k]])),
      };
    });
    assert(dom.canvas && dom.canvas.width > 100 && dom.canvas.height > 100, `canvas 尺寸异常: ${JSON.stringify(dom.canvas)}`);
    assert(dom.titleVisible, '标题层不可见');
    assert(dom.titleText.includes('余烬回廊'), `标题文字异常: ${dom.titleText}`);
    for (const k of MODIFIER_NAMES) assert(dom.apiTypes[k] === 'function', `debug API ${k} 缺失: ${JSON.stringify(dom.apiTypes)}`);
    canvasBox = {
      x: dom.canvas.x,
      y: dom.canvas.y,
      width: dom.canvas.width,
      height: dom.canvas.height,
      cx: dom.canvas.x + dom.canvas.width / 2,
      cy: dom.canvas.y + dom.canvas.height / 2,
    };
    return { snapshot: snap, dom, canvasBox };
  });

  await step('S1.2', '标题截图 01-title.png', async () => {
    await sleep(1200); // let title/Vite modules/Babylon frames settle
    await shot(page, '01-title.png');
    return 'docs/acceptance/screenshots/01-title.png';
  });

  await step('S1.3', '无 debug 参数 ?seed=777：snapshot 可读，修改 API 不存在/无效', async () => {
    const aux = await browser.newPage();
    attachListeners(aux, 'nondebug');
    try {
      await aux.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
      await aux.goto(`${BASE_URL}/?seed=777`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await aux.waitForSelector('[data-testid="game-canvas"]', { timeout: 30000 });
      await aux.waitForFunction(() => !!(window.__emberDebug && typeof window.__emberDebug.snapshot === 'function'), { timeout: 30000, polling: 100 });
      await waitVisible(aux, '[data-testid="screen-title"]', 10000);
      const info = await aux.evaluate((names) => {
        const api = window.__emberDebug || {};
        const before = api.snapshot();
        const types = Object.fromEntries(names.map((k) => [k, typeof api[k]]));
        const calls = {};
        for (const k of names) {
          if (typeof api[k] !== 'function') continue;
          try {
            calls[k] = { returned: api[k](k === 'setHp' ? 0 : k === 'skipToRoom' ? 6 : true) };
          } catch (err) {
            calls[k] = { threw: String(err) };
          }
        }
        const after = api.snapshot();
        return { types, before, after, calls };
      }, MODIFIER_NAMES);
      assert(info.before && info.before.phase === 'lobby', `无 debug snapshot 不可读/phase 异常: ${JSON.stringify(info.before)}`);
      const present = MODIFIER_NAMES.filter((k) => info.types[k] === 'function');
      if (present.length) {
        // The task allows no-op stubs as long as the state cannot be modified.
        assert(info.after && info.after.phase === 'lobby' && info.after.roomIndex === info.before.roomIndex && info.after.hp === info.before.hp, `无 debug 页面修改 API 产生了状态变化: ${JSON.stringify(info)}`);
      }
      return { snapshotPhase: info.before.phase, apiTypes: info.types, functionsPresent: present, calls: info.calls };
    } finally {
      await aux.close().catch(() => {});
    }
  });

  // ------------------------------------------------------------------ 2. combat start
  await step('S2.1', '真实点击 btn-start 进入 combat (roomIndex 0, enemies 2)', async () => {
    assert(await isVisible(page, '[data-testid="btn-start"]'), '开始按钮不可见');
    await clickSel(page, '[data-testid="btn-start"]');
    const snap = await waitSnap(page, "s.phase === 'combat' && s.roomIndex === 0 && s.enemies === 2", 8000, '进入 room0 combat');
    await sleep(700);
    assert(await isVisible(page, '[data-testid="hud"]'), '进入 combat 后 HUD 不可见');
    return { phase: snap.phase, roomIndex: snap.roomIndex, enemies: snap.enemies, hp: snap.hp, seed: snap.seed, paused: snap.paused };
  });

  await step('S2.2', 'HUD hp-text / room-label 可见且合理', async () => {
    const hpText = await readText(page, '[data-testid="hp-text"]');
    const roomLabel = await readText(page, '[data-testid="room-label"]');
    const enemyText = await readText(page, '[data-testid="enemy-count"]');
    assert(await isVisible(page, '[data-testid="hp-text"]'), 'hp-text 不可见');
    assert(await isVisible(page, '[data-testid="room-label"]'), 'room-label 不可见');
    assert(/\b100\s*\/\s*100\b/.test(hpText || ''), `hp-text 不合理: ${hpText}`);
    assert((roomLabel || '').includes('第 1 / 7 层'), `room-label 不合理: ${roomLabel}`);
    await shot(page, '02-combat.png');
    return { hpText, roomLabel, enemyText };
  });

  await step('S2.3', '真实开启 debug invincible(true)（仅用于站桩输入测试）', async () => {
    const res = await page.evaluate(() => window.__emberDebug.invincible(true));
    assert(res === true, `invincible(true) 返回 ${JSON.stringify(res)}`);
    // Let the core tick a little; invincible must not alter phase/room/seed.
    await sleep(350);
    const snap = await getSnap(page);
    assert(snap.phase === 'combat' && snap.roomIndex === 0 && snap.enemies === 2, `开启无敌后战斗状态异常: ${JSON.stringify(snap)}`);
    return { invincibleReturn: res, phase: snap.phase, hp: snap.hp, maxHp: snap.maxHp };
  });

  let softwareFps = null;
  await step('S2.4', '记录 SwiftShader 软件渲染 FPS（仅烟雾测试）', async () => {
    await sleep(2000);
    const rafFps = await page.evaluate(
      () =>
        new Promise((resolve) => {
          let n = 0;
          const start = performance.now();
          const tick = (t) => {
            n += 1;
            if (t - start >= 1500) resolve(Math.round((n * 1000 * 10) / (t - start)) / 10);
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
    );
    const snap = await getSnap(page);
    softwareFps = { snapshotFps: snap.fps, rafFps, hp: snap.hp, engine: 'Edge headless + SwiftShader (software)', caveat: '仅烟雾测试，不代表 PICO 4 或硬件浏览器帧率' };
    assert(Number.isFinite(rafFps) && rafFps > 0, `rAF FPS 无效: ${rafFps}`);
    assert(snap.hp === 100, `开启无敌后站桩测 FPS 期间 HP 不应下降: ${snap.hp}/${snap.maxHp}`);
    return softwareFps;
  });

  // ------------------------------------------------------------------ 3. real input
  await step('S3.1', '真实按住 KeyW 约 0.8s：位移 > 0.3m', async () => {
    const before = await getSnap(page);
    assert(before.phase === 'combat' && !before.paused, `W 测试前不在可操作 combat: ${JSON.stringify(before)}`);
    await holdKey(page, 'KeyW', 800);
    await sleep(180);
    const after = await getSnap(page);
    const moved = dist(before, after);
    assert(moved > 0.3, `按 W 后位移不足: ${r3(moved)}m (${JSON.stringify({ from: [before.x, before.z], to: [after.x, after.z] })})`);
    return { from: { x: r3(before.x), z: r3(before.z) }, to: { x: r3(after.x), z: r3(after.z) }, deltaMeters: r3(moved), paused: after.paused };
  });

  await step('S3.2', '真实按住 KeyA 约 0.8s：位移 > 0.3m', async () => {
    const before = await getSnap(page);
    await holdKey(page, 'KeyA', 800);
    await sleep(180);
    const after = await getSnap(page);
    const moved = dist(before, after);
    assert(moved > 0.3, `按 A 后位移不足: ${r3(moved)}m (${JSON.stringify({ from: [before.x, before.z], to: [after.x, after.z] })})`);
    return { from: { x: r3(before.x), z: r3(before.z) }, to: { x: r3(after.x), z: r3(after.z) }, deltaMeters: r3(moved), paused: after.paused };
  });

  // Test Shift dash and right-click block before mouse-look changes yaw, so the
  // dash starts facing open ground and its real displacement can be observed.
  await step('S3.3', '真实 Shift 冲刺：HUD/位移与无新增页面错误', async () => {
    const before = await getSnap(page);
    assert(before.phase === 'combat' && !before.paused, `冲刺前状态异常: ${JSON.stringify(before)}`);
    const errBefore = pageErrors.length;
    const dashBefore = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="dash-fill"]');
      return { width: el ? getComputedStyle(el).width : null, text: String(document.querySelector('[data-testid="dash-text"]')?.textContent || '').trim() };
    });
    await page.keyboard.down('ShiftLeft');
    await sleep(150);
    await page.keyboard.up('ShiftLeft');
    await sleep(400);
    const after = await getSnap(page);
    const dashAfter = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="dash-fill"]');
      return { width: el ? getComputedStyle(el).width : null, text: String(document.querySelector('[data-testid="dash-text"]')?.textContent || '').trim() };
    });
    const moved = dist(before, after);
    assert(pageErrors.length === errBefore, `冲刺产生 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
    assert(moved > 0.3 || dashBefore.width !== dashAfter.width || dashBefore.text !== dashAfter.text, `Shift 冲刺无位移也无 HUD 变化: moved=${r3(moved)} before=${JSON.stringify(dashBefore)} after=${JSON.stringify(dashAfter)}`);
    return { movedMeters: r3(moved), dashBefore, dashAfter, newPageErrors: pageErrors.length - errBefore };
  });

  await step('S3.4', '真实右键格挡：无页面错误，状态保持战斗', async () => {
    const before = await getSnap(page);
    const errBefore = pageErrors.length;
    const blockBefore = await page.evaluate(() => {
      const c = document.querySelector('[data-testid="crosshair"]');
      return { className: c ? c.className : null, style: c ? c.getAttribute('style') : null, data: c ? { ...c.dataset } : null };
    });
    await page.mouse.move(canvasBox.cx, canvasBox.cy);
    await page.mouse.down({ button: 'right' });
    try {
      await sleep(450);
      const blockDuring = await page.evaluate(() => {
        const c = document.querySelector('[data-testid="crosshair"]');
        return { className: c ? c.className : null, style: c ? c.getAttribute('style') : null, data: c ? { ...c.dataset } : null };
      });
      const snapDuring = await getSnap(page);
      assert(snapDuring.phase === 'combat' && !snapDuring.paused, `格挡期间状态异常: ${JSON.stringify(snapDuring)}`);
      assert(pageErrors.length === errBefore, `右键格挡产生 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
      return { blockBefore, blockDuring, pausedDuring: snapDuring.paused, hpDuring: snapDuring.hp, newPageErrors: pageErrors.length - errBefore };
    } finally {
      await page.mouse.up({ button: 'right' }).catch(() => {});
    }
  });

  await step('S3.5', '真实鼠标视角：点击 canvas 尝试 pointer lock，失败则拖动', async () => {
    const before = await getSnap(page);
    await page.mouse.move(canvasBox.cx, canvasBox.cy);
    await page.mouse.down({ button: 'left' });
    await page.mouse.up({ button: 'left' });
    await sleep(350);
    let locked = await page.evaluate(() => document.pointerLockElement === document.querySelector('[data-testid="game-canvas"]'));
    let method = 'pointerlock-relative-move';
    await page.mouse.move(canvasBox.cx + 260, canvasBox.cy - 20, { steps: 16 });
    await sleep(350);
    let after = await getSnap(page);
    let yawDelta = Math.abs(after.yaw - before.yaw);
    if (yawDelta <= 0.02) {
      // Fallback: explicit drag (mousedown -> mouse.move -> mouseup).
      method = 'drag-fallback';
      const preDrag = await getSnap(page);
      await page.mouse.move(canvasBox.cx - 150, canvasBox.cy);
      await page.mouse.down({ button: 'left' });
      await page.mouse.move(canvasBox.cx + 190, canvasBox.cy - 10, { steps: 20 });
      await page.mouse.up({ button: 'left' });
      await sleep(400);
      after = await getSnap(page);
      yawDelta = Math.abs(after.yaw - preDrag.yaw);
      assert(yawDelta > 0.02, `pointer lock=${locked ? '已获得' : '未获得'}，拖动也未改变 yaw（delta=${r3(yawDelta)}, paused=${after.paused}）`);
    }
    assert(yawDelta > 0.02, `真实鼠标移动未改变 yaw（pointer lock=${locked ? '已获得' : '未获得'}, delta=${r3(yawDelta)}）`);
    return {
      pointerLockAcquired: locked,
      method,
      yawBefore: r3(before.yaw),
      yawAfter: r3(after.yaw),
      yawDelta: r3(yawDelta),
      pausedAfter: after.paused,
      note: locked ? 'headless Edge accepted real pointer lock' : 'headless pointer lock unavailable; drag fallback used',
    };
  });

  await step('S3.6', '真实按住左键连续攻击（最多 7.4s，击杀首个敌人即停）：击杀至少 1 个敌人，截图 03-fight.png', async () => {
    let before = await getSnap(page);
    assert(before.phase === 'combat' && !before.paused, `攻击前状态异常: ${JSON.stringify(before)}`);
    const errBefore = pageErrors.length;
    await page.mouse.move(canvasBox.cx, canvasBox.cy);
    await page.mouse.down({ button: 'left' });
    let after;
    let shotTaken = false;
    let heldMs = 0;
    let maxComboSeen = 0;
    let bannerSeen = '';
    const readFeedback = () => page.evaluate(() => {
      const badge = document.querySelector('[data-testid="combo-badge"]');
      const count = document.querySelector('[data-testid="combo-count"]');
      const banner = document.querySelector('[data-testid="kill-banner"]');
      return {
        comboVisible: badge ? !badge.hidden : false,
        comboCount: count ? Number.parseInt(String(count.textContent || '0'), 10) || 0 : 0,
        banner: banner && !banner.hidden ? String(banner.textContent || '').trim() : '',
      };
    });
    const sampleFeedback = async () => {
      const fb = await readFeedback();
      if (fb.comboVisible && fb.comboCount > maxComboSeen) maxComboSeen = fb.comboCount;
      if (fb.banner) bannerSeen = fb.banner;
    };
    try {
      await sleep(1600);
      await sampleFeedback();
      await shot(page, '03-fight.png');
      shotTaken = true;
      heldMs = 1600;
      // 击杀首个敌人即松开，保留至少 1 个敌人供下一步 S3.7 剑气测试
      while (heldMs < 7400) {
        await sleep(250);
        heldMs += 250;
        await sampleFeedback();
        after = await getSnap(page);
        if (after.enemies < before.enemies || after.phase === 'reward') break;
      }
      after = await getSnap(page);
    } finally {
      await page.mouse.up({ button: 'left' }).catch(() => {});
    }
    await sleep(300);
    const finalSnap = await getSnap(page);
    const killsOrClear = finalSnap.phase === 'reward' || finalSnap.phase === 'victory' || finalSnap.enemies < before.enemies || finalSnap.score > before.score;
    const detail = {
      heldMs,
      enemiesBefore: before.enemies,
      enemiesAfter: after ? after.enemies : null,
      phaseAfter: after ? after.phase : null,
      finalPhase: finalSnap.phase,
      finalEnemies: finalSnap.enemies,
      scoreBefore: before.score,
      scoreAfter: finalSnap.score,
      pausedAfter: finalSnap.paused,
      newPageErrors: pageErrors.length - errBefore,
      shotTaken,
      maxComboSeen,
      bannerSeen,
    };
    assert(after && !after.paused, `连续攻击期间意外暂停: ${JSON.stringify(detail)}`);
    assert(killsOrClear, `真实连续按住左键后敌人数量未下降且未清房/未加分: ${JSON.stringify(detail)}`);
    assert(pageErrors.length === errBefore, `连续攻击产生 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
    return detail;
  });

  await step('S3.7', '真实按 Q 释放剑气（近战攒能能量制）：先普通攻击把剑气能量充满（HUD 显示「就绪」），按 Q 释放后能量清空且敌人被击杀/清房，截图 03b-sword-qi.png', async () => {
    const errBefore = pageErrors.length;
    const readQi = () => page.evaluate(() => {
      const fill = document.querySelector('[data-testid="qi-fill"]');
      const label = document.querySelector('[data-testid="qi-text"]');
      const row = document.querySelector('.qi-row');
      return {
        text: label ? String(label.textContent || '').trim() : null,
        width: fill ? parseFloat(getComputedStyle(fill).width) : null,
        wrapWidth: fill && fill.parentElement ? parseFloat(getComputedStyle(fill.parentElement).width) : null,
        rowVisible: row ? getComputedStyle(row).display !== 'none' && row.getBoundingClientRect().height > 0 : false,
      };
    });
    // 能量制：剑气需要近战命中充能（每命中 +16）。先持续攻击直到 HUD 显示「就绪」；
    // 若攻击期间清房（phase 离开 combat），视为战斗有效即可。
    let charged = false;
    for (let i = 0; i < 40 && !charged; i++) {
      await page.mouse.down({ button: 'left' });
      await sleep(700);
      await page.mouse.up({ button: 'left' }).catch(() => {});
      await sleep(150);
      const snap = await getSnap(page);
      if (snap.phase !== 'combat' || snap.paused) break;
      const qi = await readQi();
      charged = qi.text === '就绪';
    }
    const before = await getSnap(page);
    const clearedWhileCharging = before.phase !== 'combat';
    const qiBefore = await readQi();
    assert(qiBefore.rowVisible, `剑气 HUD 在战斗中不可见: ${JSON.stringify(qiBefore)}`);
    if (!clearedWhileCharging) {
      assert(before.paused !== true, `充能期间意外暂停: ${JSON.stringify(before)}`);
      assert(charged && qiBefore.text === '就绪', `近战攻击后剑气应充满（HUD 显示「就绪」），实际 ${JSON.stringify(qiBefore)}`);
      assert(qiBefore.width !== null && qiBefore.wrapWidth !== null && qiBefore.width > qiBefore.wrapWidth * 0.8, `剑气 HUD 读条满槽应接近满格: ${JSON.stringify(qiBefore)}`);
      await page.keyboard.press('KeyQ');
      await sleep(120); // 在 0.33s 剑气推进过程中截图，便于看到 X 型双剑气
      await shot(page, '03b-sword-qi.png');
      await sleep(780);
    }
    const after = await getSnap(page);
    const qiAfter = await readQi();
    // 能量制释放后：读条清空（显示百分比而非「就绪」）
    const energyDrained = qiAfter.width !== null && qiBefore.width !== null && qiAfter.width < qiBefore.width * 0.95;
    const damageOrKill = after.phase === 'reward' || after.phase === 'victory' || after.enemies < before.enemies || after.score > before.score;
    const detail = {
      phaseBefore: before.phase,
      charged,
      clearedWhileCharging,
      enemiesBefore: before.enemies,
      enemiesAfter: after.enemies,
      scoreBefore: before.score,
      scoreAfter: after.score,
      qiBefore,
      qiAfter,
      energyDrained,
      damageOrKill,
      newPageErrors: pageErrors.length - errBefore,
      shot: clearedWhileCharging ? null : 'docs/acceptance/screenshots/03b-sword-qi.png',
    };
    assert(after.paused !== true, `释放剑气后意外暂停: ${JSON.stringify(detail)}`);
    assert(energyDrained || clearedWhileCharging, `按 Q 后剑气能量未被消耗（读条未清空）: ${JSON.stringify(detail)}`);
    assert(damageOrKill, `按 Q 剑气未观察到敌人被击杀/清房/加分: ${JSON.stringify(detail)}`);
    assert(pageErrors.length === errBefore, `释放剑气产生 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
    return detail;
  });

  // Ensure we are in reward phase for the reward checks, whether the real attack cleared the room or not.
  await page.evaluate(() => {
    const s = window.__emberDebug.snapshot();
    if (s.phase === 'combat') window.__emberDebug.killAll();
  }).catch(() => {});

  // ------------------------------------------------------------------ 4. reward
  let firstRewardCards = null;
  let firstRewardUpgradeId = null;
  await step('S4.1', '清房 → reward 面：生成 3 张不重复奖励卡，名称/稀有度/层数可读', async () => {
    const snap = await waitReward(page, 0, 9000);
    firstRewardCards = await assertRewardCards(page, 0);
    return { phase: snap.phase, roomIndex: snap.roomIndex, enemies: snap.enemies, cards: firstRewardCards.map(({ testid, upgradeId, rarity, rarityText, name, stacks }) => ({ testid, upgradeId, rarity, rarityText, name, stacks })) };
  });

  await step('S4.2', '奖励截图 04-reward.png', async () => {
    assert(firstRewardCards, '奖励卡未成功读取，无法继续截图断言');
    await sleep(500);
    await shot(page, '04-reward.png');
    return 'docs/acceptance/screenshots/04-reward.png';
  });

  await step('S4.3', '真实点击奖励卡 0 → roomIndex 1 / combat / chip 数 1 且 id 匹配', async () => {
    assert(firstRewardCards && firstRewardCards.length === 3, '此前未读取到 3 张奖励卡');
    firstRewardUpgradeId = firstRewardCards[0].upgradeId;
    await clickSel(page, '[data-testid="reward-card-0"]');
    const snap = await waitSnap(page, "s.phase === 'combat' && s.roomIndex === 1", 8000, '选卡0进入 room1 combat');
    await sleep(500);
    const chips = await readChips(page);
    const detail = { selectedUpgradeId: firstRewardUpgradeId, phase: snap.phase, roomIndex: snap.roomIndex, enemies: snap.enemies, hp: snap.hp, paused: snap.paused, chips };
    assert(snap.hp > 0 && snap.hp <= snap.maxHp, `选卡后 HP 非法: ${JSON.stringify(detail)}`);
    assert(snap.paused !== true, `选卡后意外暂停: ${JSON.stringify(detail)}`);
    assert(chips.length === 1, `选卡后 upgrade-list chip 数应为 1，实际 ${chips.length}: ${JSON.stringify(chips)}`);
    assert(chips[0].id === firstRewardUpgradeId, `HUD chip id (${chips[0].id}) 与所点卡 (${firstRewardUpgradeId}) 不一致`);
    return detail;
  });

  // ------------------------------------------------------------------ 5. reward loop -> boss
  const loopLog = [];
  const loopStart = Date.now();
  const picksPlan = [
    { afterRoom: 1, method: 'click', cardIndex: 1, nextRoom: 2 },
    { afterRoom: 2, method: 'key', key: 'Digit1', cardIndex: 0, nextRoom: 3 },
    { afterRoom: 3, method: 'click', cardIndex: 2, nextRoom: 4 },
    { afterRoom: 4, method: 'click', cardIndex: 0, nextRoom: 5 },
    { afterRoom: 5, method: 'click', cardIndex: 1, nextRoom: 6 },
  ];

  for (const plan of picksPlan) {
    await step(`S5.${plan.afterRoom}`, `roomIndex ${plan.afterRoom} 清房→奖励(3卡/敌0)→真实${plan.method === 'key' ? '按 Digit1' : `点击卡${plan.cardIndex}`}→roomIndex ${plan.nextRoom}`, async () => {
      const before = await waitSnap(page, `s.phase === 'combat' && s.roomIndex === ${plan.afterRoom} && !s.paused`, 9000, `room${plan.afterRoom} combat`);
      const hpBefore = before.hp;
      assert(hpBefore > 0 && hpBefore <= before.maxHp, `room${plan.afterRoom} 开始时 HP 非法: ${JSON.stringify(before)}`);
      const killed = await page.evaluate(() => window.__emberDebug.killAll());
      assert(killed === true, `room${plan.afterRoom} killAll 返回 ${JSON.stringify(killed)}`);
      const rewardSnap = await waitReward(page, plan.afterRoom, 8000);
      assert(rewardSnap.enemies === 0, `room${plan.afterRoom} 奖励面 enemy 数不为 0: ${rewardSnap.enemies}`);
      const cards = await assertRewardCards(page, plan.afterRoom);
      const picked = cards[plan.cardIndex];
      let selectedBy = '';
      if (plan.method === 'click') {
        await sleep(250);
        await clickSel(page, `[data-testid="reward-card-${plan.cardIndex}"]`);
        selectedBy = `click reward-card-${plan.cardIndex}`;
      } else {
        await page.keyboard.press(plan.key);
        selectedBy = `keyboard ${plan.key}`;
      }
      const after = await waitSnap(page, `s.phase === 'combat' && s.roomIndex === ${plan.nextRoom}`, 8000, `选卡后进入 room${plan.nextRoom} combat`);
      await sleep(450);
      const chips = await readChips(page);
      const hpAfter = after.hp;
      assert(after.paused !== true, `room${plan.afterRoom} 选卡后意外暂停: ${JSON.stringify(after)}`);
      assert(hpAfter > 0 && hpAfter <= after.maxHp, `room${plan.afterRoom} 选卡后 HP 非法: ${hpAfter}/${after.maxHp}`);
      assert(chips.some((c) => c.id === picked.upgradeId), `room${plan.afterRoom} 所选词条 ${picked.upgradeId} 未出现在 HUD chip 中: ${JSON.stringify(chips)}`);
      if (plan.nextRoom < 6) assert(after.enemies > 0, `room${plan.nextRoom} 普通房敌人应 >0，实际 ${after.enemies}`);
      else {
        assert(after.enemies === 1, `Boss 房敌人应为 1，实际 ${after.enemies}`);
        await waitVisible(page, '[data-testid="boss-bar-wrap"]', 5000);
      }
      const entry = {
        clearedRoom: plan.afterRoom,
        rewardCards: cards.map((c) => ({ id: c.upgradeId, name: c.name, rarity: c.rarityText, stacks: c.stacks })),
        selected: { id: picked.upgradeId, name: picked.name, by: selectedBy },
        rewardEnemies: rewardSnap.enemies,
        nextRoom: after.roomIndex,
        nextPhase: after.phase,
        enemiesAfterPick: after.enemies,
        hpBefore: r3(hpBefore),
        hpAfter: r3(hpAfter),
        maxHp: after.maxHp,
        chips: chips.map((c) => c.id),
      };
      loopLog.push(entry);
      return entry;
    });
    await page.evaluate(() => window.__emberDebug.invincible(true)).catch(() => {});
  }

  await step('S5.boss', '第 6 次选卡后进入 roomIndex 6 Boss 房：1 敌人 / boss-bar-wrap / 熔炉王座 / 第 7 / 7 层 / 05-boss.png', async () => {
    const snap = await waitSnap(page, "s.phase === 'combat' && s.roomIndex === 6 && s.enemies === 1", 9000, 'Boss 房');
    await waitVisible(page, '[data-testid="boss-bar-wrap"]', 5000);
    await sleep(700);
    const roomLabel = await readText(page, '[data-testid="room-label"]');
    const bossName = await readText(page, '[data-testid="boss-name"]');
    const bossHp = await readText(page, '[data-testid="boss-hp-text"]');
    const enemyCount = await readText(page, '[data-testid="enemy-count"]');
    assert((roomLabel || '').includes('熔炉王座'), `Boss 房 room-label 未含“熔炉王座”: ${roomLabel}`);
    assert((roomLabel || '').includes('第 7 / 7 层'), `Boss 房 room-label 未含“第 7 / 7 层”: ${roomLabel}`);
    assert(snap.hp > 0 && snap.hp <= snap.maxHp, `Boss 房 HP 非法: ${snap.hp}/${snap.maxHp}`);
    await shot(page, '05-boss.png');
    return {
      phase: snap.phase,
      roomIndex: snap.roomIndex,
      enemies: snap.enemies,
      paused: snap.paused,
      hp: snap.hp,
      maxHp: snap.maxHp,
      roomLabel,
      bossName,
      bossHp,
      enemyCount,
      totalFlowMsIncludingFirstReward: Date.now() - loopStart,
      loopLogCount: loopLog.length,
    };
  });

  await step('S5.boss-feedback', 'Boss 房真实连续攻击：连击 HUD / 升档播报 / 顿帧不破坏战斗', async () => {
    const hpBefore = await readText(page, '[data-testid="boss-hp-text"]');
    const errBefore = pageErrors.length;
    let maxComboSeen = 0;
    let bannerSeen = '';
    const sample = () => page.evaluate(() => {
      const badge = document.querySelector('[data-testid="combo-badge"]');
      const count = document.querySelector('[data-testid="combo-count"]');
      const banner = document.querySelector('[data-testid="kill-banner"]');
      return {
        comboVisible: badge ? !badge.hidden : false,
        comboCount: count ? Number.parseInt(String(count.textContent || '0'), 10) || 0 : 0,
        banner: banner && !banner.hidden ? String(banner.textContent || '').trim() : '',
      };
    });
    await page.mouse.move(canvasBox.cx, canvasBox.cy);
    // 仅用 debug 钩子摆正朝向，位移与攻击仍由真实键鼠完成
    const aimAndApproach = async (rounds = 10) => {
      let last = null;
      for (let i = 0; i < rounds; i++) {
        const s = await getSnap(page);
        const t = (s.targets || []).find((e) => e.isBoss) || (s.targets || [])[0];
        if (!t) return last;
        const wanted = Math.atan2(t.x - s.x, t.z - s.z);
        await page.evaluate((v) => window.__emberDebug.setYaw(v), wanted);
        const dist = Math.hypot(t.x - s.x, t.z - s.z);
        last = { dist, wanted };
        if (dist <= 2.0) break;
        await page.keyboard.down('KeyW');
        await sleep(Math.min(420, Math.max(150, (dist - 1.8) / 2.6 * 1000)));
        await page.keyboard.up('KeyW');
      }
      return last;
    };
    const aimed = await aimAndApproach(12);
    await page.mouse.down({ button: 'left' });
    try {
      for (let i = 0; i < 28; i++) {
        await sleep(230);
        const fb = await sample();
        if (fb.comboVisible && fb.comboCount > maxComboSeen) maxComboSeen = fb.comboCount;
        if (fb.banner) bannerSeen = fb.banner;
        if (i % 4 === 3) {
          const s = await getSnap(page);
          const t = (s.targets || []).find((e) => e.isBoss) || (s.targets || [])[0];
          if (t) await page.evaluate((v) => window.__emberDebug.setYaw(v), Math.atan2(t.x - s.x, t.z - s.z));
        }
      }
    } finally {
      await page.mouse.up({ button: 'left' }).catch(() => {});
    }
    const hpAfter = await readText(page, '[data-testid="boss-hp-text"]');
    const snap = await getSnap(page);
    const parseHp = (t) => {
      const m = /^(\d+)/.exec(String(t || ''));
      return m ? Number.parseInt(m[1], 10) : null;
    };
    const beforeHp = parseHp(hpBefore);
    const afterHp = parseHp(hpAfter);
    const detail = {
      hpBefore,
      hpAfter,
      aimed,
      damagedBoss: beforeHp !== null && afterHp !== null && afterHp < beforeHp,
      maxComboSeen,
      bannerSeen,
      phase: snap.phase,
      newPageErrors: pageErrors.length - errBefore,
    };
    assert(detail.damagedBoss, `Boss 房真实攻击未造成伤害: ${JSON.stringify(detail)}`);
    assert(maxComboSeen >= 2, `Boss 房真实连击未出现连击 HUD: ${JSON.stringify(detail)}`);
    assert(bannerSeen.length > 0, `Boss 房真实连击未出现升档/多杀播报: ${JSON.stringify(detail)}`);
    assert(pageErrors.length === errBefore, `Boss 房反馈产生 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
    return detail;
  });

  // ------------------------------------------------------------------ 6. victory
  let victorySave = null;
  let victorySnap = null;
  await step('S6.1', 'Boss 房 killAll → victory 结算层，胜利标题与 6 项结果字段有效', async () => {
    victorySnap = await getSnap(page);
    assert(victorySnap.phase === 'combat' && victorySnap.roomIndex === 6, `胜利前状态异常: ${JSON.stringify(victorySnap)}`);
    const killed = await page.evaluate(() => window.__emberDebug.killAll());
    assert(killed === true, `Boss killAll 返回 ${JSON.stringify(killed)}`);
    const snap = await waitSnap(page, "s.phase === 'victory'", 9000, 'victory');
    await waitVisible(page, '[data-testid="screen-result"]', 5000);
    await sleep(500);
    const texts = {};
    for (const id of ['result-title', 'result-subtitle', 'result-time', 'result-room', 'result-kills', 'result-score', 'result-upgrades', 'result-seed', 'result-best']) {
      texts[id] = await readText(page, `[data-testid="${id}"]`);
    }
    const fails = [];
    if (!(texts['result-title'] || '').includes('胜利')) fails.push(`result-title 不含“胜利”: ${texts['result-title']}`);
    if (!texts['result-time'] || !/\d/.test(texts['result-time'])) fails.push(`result-time 空/无效: ${texts['result-time']}`);
    if (!(texts['result-room'] || '').includes('7 / 7')) fails.push(`result-room 非 7 / 7: ${texts['result-room']}`);
    if (!(Number(texts['result-kills']) > 0)) fails.push(`result-kills 非正数: ${texts['result-kills']}`);
    if (!(Number(texts['result-score']) > 0)) fails.push(`result-score 非正数: ${texts['result-score']}`);
    if (!texts['result-upgrades'] || /暂无/.test(texts['result-upgrades'])) fails.push(`result-upgrades 为空: ${texts['result-upgrades']}`);
    if (!(texts['result-seed'] || '').trim()) fails.push(`result-seed 为空: ${texts['result-seed']}`);
    if (!(texts['result-best'] || '').trim()) fails.push(`result-best 为空: ${texts['result-best']}`);
    assert(fails.length === 0, fails.join('; ') + ` | all=${JSON.stringify(texts)}`);
    await shot(page, '06-victory.png');
    return { snapshot: snap, texts };
  });

  await step('S6.2', 'localStorage 胜利存档 (SAVE_KEY) runs/victories/bestRoom 合理', async () => {
    // Give finishRun a moment to persist (and verify in a poll).
    let state = null;
    for (let i = 0; i < 20; i++) {
      state = await readSaveState(page);
      const sv = state.save && state.save.value;
      if (sv && sv.victories >= 1 && sv.runs >= 1 && sv.bestRoom === 6 && sv.bestFloor === 7) break;
      await sleep(100);
    }
    assert(state && state.save && state.save.value, `无法读取存档 ${SAVE_KEY}: ${JSON.stringify(state)}`);
    victorySave = state.save.value;
    const sv = victorySave;
    assert(sv.runs >= 1, `save.runs 应 >=1，实际 ${sv.runs}`);
    assert(sv.victories >= 1, `save.victories 应 >=1，实际 ${sv.victories}`);
    // CORE_API.md:594-595 / src/core/save.ts:197: bestRoom 是 0 起的最高房间索引(0..6)，bestFloor 是最高清房数(0..7)。
    assert(sv.bestRoom === 6, `save.bestRoom 应为 6（Boss 房索引 6），实际 ${sv.bestRoom}`);
    assert(sv.bestFloor === 7, `save.bestFloor 应为 7（通关清空 7 层），实际 ${sv.bestFloor}`);
    assert(sv.version === 1, `save.version 应为 1，实际 ${sv.version}`);
    assert(sv.lastSeed === '777' || sv.lastSeed === 777, `save.lastSeed 应为本局 seed 777，实际 ${JSON.stringify(sv.lastSeed)}`);
    assert(Array.isArray(sv.history) && sv.history.length >= 1, `save.history 应至少 1 条，实际 ${JSON.stringify(sv.history)}`);
    const last = sv.history[sv.history.length - 1];
    assert(last && last.seed === '777' && last.result === 'victory' && last.room === 6, `save.history 最后一条不是本局胜利: ${JSON.stringify(last)}`);
    return { keys: state.keys, saveKey: SAVE_KEY, rawParseError: state.save.parseError, save: sv, prefs: state.prefs };
  });

  // ------------------------------------------------------------------ 7. retry / defeat / lobby
  let firstSeed = null;
  await step('S7.1', '真实点击 btn-retry：room0 combat / seed +1 / HP 100 / upgrades 空 / enemies 2', async () => {
    const pre = await getSnap(page);
    firstSeed = pre.seed;
    await clickSel(page, '[data-testid="btn-retry"]');
    // snapshot.seed 是字符串（'777'）；数值比较用 String()，避免等待条件永假让敌人白打 8 秒。
    const snap = await waitSnap(page, "s.phase === 'combat' && s.roomIndex === 0 && s.enemies === 2 && String(s.seed) === '778'", 5000, '重开 room0');
    assert(String(snap.seed) === '778', `seed 应从 777 变为 778，实际 ${JSON.stringify(snap.seed)}`);
    // New RunEngine resets debugInvincible, so re-enable it immediately after proving HP reset.
    const inv = await page.evaluate(() => window.__emberDebug.invincible(true));
    await sleep(400);
    const chips = await readChips(page);
    assert(snap.hp === 100 && snap.maxHp === 100, `重开 HP 应为 100/100，实际 ${snap.hp}/${snap.maxHp}`);
    // snapshot.upgrades is a map of upgradeId -> stacks (or an array in some shapes); no positive stacks means cleared.
    const up = snap.upgrades;
    const activeUpgrades = Array.isArray(up)
      ? up
      : up && typeof up === 'object'
        ? Object.entries(up).filter(([, v]) => typeof v === 'number' && v > 0).map(([k, v]) => [k, v])
        : [];
    assert(activeUpgrades.length === 0, `重开 upgrades 未清空: ${JSON.stringify(snap.upgrades)}`);
    assert(chips.length === 0, `重开 HUD 词条未清空: ${JSON.stringify(chips)}`);
    assert(snap.paused !== true, '重开后意外暂停');
    assert(inv === true, `重开后 invincible(true) 返回 ${JSON.stringify(inv)}`);
    return { seedBefore: firstSeed, seedAfter: snap.seed, hp: snap.hp, maxHp: snap.maxHp, enemies: snap.enemies, upgradesRaw: snap.upgrades, activeUpgrades, chips, paused: snap.paused, invincibleReturn: inv };
  });

  await step('S7.2', 'invincible(true) 后 setHp(0) → defeat，result-title 含“失败”，截图 07-defeat.png', async () => {
    const inv = await page.evaluate(() => window.__emberDebug.invincible(true));
    const set = await page.evaluate(() => window.__emberDebug.setHp(0));
    const t = Date.now();
    const snap = await waitSnap(page, "s.phase === 'defeat'", 3000, 'setHp(0)→defeat');
    await waitVisible(page, '[data-testid="screen-result"]', 4000);
    await sleep(450);
    const title = await readText(page, '[data-testid="result-title"]');
    const time = await readText(page, '[data-testid="result-time"]');
    const room = await readText(page, '[data-testid="result-room"]');
    assert(set !== false, `setHp(0) 返回 false`);
    assert((title || '').includes('失败'), `defeat result-title 不含“失败”: ${title}`);
    assert(time && room, `defeat 结算字段为空: time=${time}, room=${room}`);
    await shot(page, '07-defeat.png');
    return { invincibleResult: inv, setHpResult: set, defeatLatencyMs: Date.now() - t, phase: snap.phase, hp: snap.hp, title, time, room };
  });

  await step('S7.3', '点击 btn-back-lobby 回大厅：screen-title 可见，phase lobby，HUD 隐藏，不新增 runs', async () => {
    const saveBefore = await readSaveState(page);
    await clickSel(page, '[data-testid="btn-back-lobby"]');
    const snap = await waitSnap(page, "s.phase === 'lobby'", 6000, '回到大厅');
    await waitVisible(page, '[data-testid="screen-title"]', 5000);
    await sleep(500);
    assert(snap.phase === 'lobby', `回大厅 phase 应为 lobby，实际 ${snap.phase}`);
    assert(!(await isVisible(page, '[data-testid="screen-result"]')), '回大厅后 screen-result 仍可见');
    assert(await isVisible(page, '[data-testid="screen-title"]'), '回大厅后 screen-title 不可见');
    assert(!(await isVisible(page, '[data-testid="hud"]')), '回大厅后 HUD 应隐藏');
    const saveAfter = await readSaveState(page);
    const runsBefore = saveBefore.save.value?.runs;
    const runsAfter = saveAfter.save.value?.runs;
    assert(runsAfter === runsBefore, `仅回大厅不应修改 runs: ${runsBefore} -> ${runsAfter}`);
    return { phase: snap.phase, hp: snap.hp, titleVisible: true, hudVisible: false, runsBefore, runsAfter, save: saveAfter.save.value };
  });

  // ------------------------------------------------------------------ 8. pause / freeze / perf / resume
  let pauseRunSnap = null;
  await step('S8.1', '开始新局 → Esc 暂停：screen-pause 可见，暂停下按 W 0.5s 位置不变', async () => {
    await clickSel(page, '[data-testid="btn-start"]');
    pauseRunSnap = await waitSnap(page, "s.phase === 'combat' && s.roomIndex === 0 && s.enemies === 2", 8000, '暂停测试新局');
    await sleep(500);
    await page.evaluate(() => window.__emberDebug.invincible(true));
    const beforePos = await getSnap(page);
    await page.keyboard.press('Escape');
    const pausedSnap = await waitSnap(page, 's.paused === true', 3000, 'Esc 暂停');
    await waitVisible(page, '[data-testid="screen-pause"]', 3000);
    await sleep(400);
    const start = await getSnap(page);
    await holdKey(page, 'KeyW', 520);
    await sleep(220);
    const end = await getSnap(page);
    const moved = dist(start, end);
    assert(end.paused === true, `暂停下 W 抑制期间 paused 变为 ${end.paused}`);
    assert(moved < 1e-6, `暂停下按 W 位置应不变，实际位移 ${moved}m (${JSON.stringify({ from: [start.x, start.z], to: [end.x, end.z] })})`);
    return { seed: pauseRunSnap.seed, toggledPaused: pausedSnap.paused, screenPauseVisible: true, movedMetersWhilePaused: r3(moved), from: { x: r3(start.x), z: r3(start.z) }, to: { x: r3(end.x), z: r3(end.z) } };
  });

  await step('S8.2', '暂停下点击 btn-perf-toggle → perf-panel 可见，fps/frame/draw 非空', async () => {
    await clickSel(page, '[data-testid="btn-perf-toggle"]');
    await waitVisible(page, '[data-testid="perf-panel"]', 3000);
    // FPS text refreshes at ~4 Hz; poll for non-empty values.
    let perf = null;
    for (let i = 0; i < 30; i++) {
      perf = await page.evaluate(() => {
        const t = (id) => {
          const el = document.querySelector(`[data-testid="${id}"]`);
          return el ? String(el.textContent || '').trim() : null;
        };
        const panel = document.querySelector('[data-testid="perf-panel"]');
        const cs = panel ? getComputedStyle(panel) : null;
        return {
          visible: !!panel && !panel.hidden && cs.display !== 'none' && cs.visibility !== 'hidden',
          mode: t('perf-mode'),
          fps: t('perf-fps'),
          frame: t('perf-frame'),
          draw: t('perf-draw'),
          meshes: t('perf-meshes'),
          paused: window.__emberDebug.snapshot().paused,
        };
      });
      if (perf.visible && perf.fps && perf.frame && perf.draw) break;
      await sleep(150);
    }
    assert(perf && perf.visible, `perf-panel 不可见: ${JSON.stringify(perf)}`);
    assert(perf.fps && perf.frame && perf.draw, `perf 面板字段为空: ${JSON.stringify(perf)}`);
    assert(perf.paused === true, `打开性能面板不应解除暂停: ${JSON.stringify(perf)}`);
    await shot(page, '10-perf-panel.png');
    return perf;
  });

  await step('S8.3', 'Esc 恢复：暂停层隐藏，按 W 又能真实移动', async () => {
    await page.keyboard.press('Escape');
    const snap = await waitSnap(page, 's.paused === false', 3000, 'Esc 恢复');
    await waitVisible(page, '[data-testid="hud"]', 3000);
    const pauseStillVisible = await isVisible(page, '[data-testid="screen-pause"]');
    assert(!pauseStillVisible, '恢复后 screen-pause 仍可见');
    await sleep(300);
    const before = await getSnap(page);
    await holdKey(page, 'KeyW', 750);
    await sleep(180);
    const after = await getSnap(page);
    const moved = dist(before, after);
    assert(after.phase === 'combat' && !after.paused, `恢复后状态异常: ${JSON.stringify(after)}`);
    assert(moved > 0.3, `恢复后按 W 位移不足: ${moved}m`);
    return { pausedAfterEsc: snap.paused, pauseStillVisible, movedMeters: r3(moved), from: { x: r3(before.x), z: r3(before.z) }, to: { x: r3(after.x), z: r3(after.z) } };
  });

  await step('S8.4', '再次 Esc 暂停 → 点击 btn-resume 生效，按 W 又能移动', async () => {
    await sleep(420); // clear the 320ms pause debounce margin
    await page.keyboard.press('Escape');
    await waitSnap(page, 's.paused === true', 3000, '再次 Esc 暂停');
    await waitVisible(page, '[data-testid="screen-pause"]', 3000);
    await sleep(250);
    await clickSel(page, '[data-testid="btn-resume"]');
    const snap = await waitSnap(page, 's.paused === false', 3000, '点击 btn-resume 恢复');
    await sleep(300);
    assert(!(await isVisible(page, '[data-testid="screen-pause"]')), 'btn-resume 后暂停层仍可见');
    const before = await getSnap(page);
    await holdKey(page, 'KeyW', 700);
    await sleep(180);
    const after = await getSnap(page);
    const moved = dist(before, after);
    assert(moved > 0.3, `btn-resume 后按 W 位移不足: ${moved}m`);
    return { paused: snap.paused, movedMeters: r3(moved), from: { x: r3(before.x), z: r3(before.z) }, to: { x: r3(after.x), z: r3(after.z) } };
  });

  // ------------------------------------------------------------------ 9. settings & persistence
  let savedSettingsState = null;
  await step('S9.1', '暂停面板 → 设置：真实 DOM 操作改 6 项并读取标签/控件', async () => {
    await sleep(420);
    await page.keyboard.press('Escape');
    await waitSnap(page, 's.paused === true', 3000, '设置前暂停');
    await waitVisible(page, '[data-testid="screen-pause"]', 3000);
    await clickSel(page, '[data-testid="btn-pause-settings"]');
    await waitVisible(page, '[data-testid="screen-settings"]', 3000);
    const initial = await readControls(page);
    const changes = [];
    changes.push(await setControl(page, 'set-volume', 35));
    changes.push(await setControl(page, 'set-mouse-sensitivity', 2.4));
    changes.push(await setControl(page, 'set-muted', true));
    changes.push(await setControl(page, 'set-teleport-enabled', false));
    changes.push(await setControl(page, 'set-seated-mode', true));
    changes.push(await setControl(page, 'set-haptics', false));
    changes.push(await setControl(page, 'set-snap-turn', 45));
    await sleep(350);
    const after = await readControls(page);
    assert(after.volume && String(after.volume.value) === '35', `音量控件应为 35，实际 ${JSON.stringify(after.volume)}`);
    assert(after.sensitivity && Number(after.sensitivity.value) === 2.4, `灵敏度控件应为 2.4，实际 ${JSON.stringify(after.sensitivity)}`);
    assert(after.muted && after.muted.checked === true, `静音应为 true，实际 ${JSON.stringify(after.muted)}`);
    assert(after.teleport && after.teleport.checked === false, `传送应为 false，实际 ${JSON.stringify(after.teleport)}`);
    assert(after.seated && after.seated.checked === true, `坐姿模式应为 true，实际 ${JSON.stringify(after.seated)}`);
    assert(after.haptics && after.haptics.checked === false, `震动应为 false，实际 ${JSON.stringify(after.haptics)}`);
    assert(after.snapTurn && String(after.snapTurn.value) === '45', `瞬转应为 45，实际 ${JSON.stringify(after.snapTurn)}`);
    await shot(page, '08-settings.png');
    return { initial, changes, after };
  });

  await step('S9.2', '设置写入 localStorage：save.settings 白名单值 + renderer-prefs 实际键', async () => {
    await sleep(250);
    const state = await readSaveState(page);
    savedSettingsState = state;
    const sv = state.save && state.save.value;
    assert(sv && sv.settings, `save.settings 不存在: ${JSON.stringify(state.save)}`);
    const s = sv.settings;
    const fails = [];
    if (Math.abs(s.volume - 0.35) > 1e-9) fails.push(`settings.volume=${s.volume} (期望 0.35)`);
    if (Math.abs(s.mouseSensitivity - 2.4) > 1e-9) fails.push(`settings.mouseSensitivity=${s.mouseSensitivity} (期望 2.4)`);
    if (s.muted !== true) fails.push(`settings.muted=${s.muted}`);
    if (s.teleportEnabled !== false) fails.push(`settings.teleportEnabled=${s.teleportEnabled}`);
    if (s.seatedMode !== true) fails.push(`settings.seatedMode=${s.seatedMode}`);
    if (s.snapTurnDeg !== 45) fails.push(`settings.snapTurnDeg=${s.snapTurnDeg}`);
    assert(fails.length === 0, fails.join('; ') + ' | raw=' + state.save.raw);
    // prerenderer prefs are intentionally separate from the settings whitelist.
    assert(!('haptics' in s) && !('vrSafetyAcknowledged' in s), `save.settings 不应包含 renderer 偏好 (白名单泄露): ${JSON.stringify(s)}`);
    let prefs = state.prefs;
    if (prefs.value) assert(prefs.value.haptics === false, `renderer-prefs.haptics 应为 false，实际 ${JSON.stringify(prefs)}`);
    return { keys: state.keys, saveKey: SAVE_KEY, settings: s, prefsKey: RENDERER_PREFS_KEY, prefs: prefs.value, prefsRawPresent: prefs.raw !== null, rawPrefs: prefs.raw };
  });

  await step('S9.3', '关闭设置 → 刷新页面 → 从标题重开设置：6 项控件值恢复', async () => {
    await clickSel(page, '[data-testid="btn-settings-close"]');
    await sleep(250);
    assert(!(await isVisible(page, '[data-testid="screen-settings"]')), '点击完成后设置层仍可见');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="game-canvas"]', { timeout: 30000 });
    await page.waitForFunction(() => !!(window.__emberDebug && typeof window.__emberDebug.snapshot === 'function'), { timeout: 30000, polling: 100 });
    await waitVisible(page, '[data-testid="screen-title"]', 8000);
    await sleep(500);
    const bootSnap = await getSnap(page);
    assert(bootSnap.phase === 'lobby', `刷新后应在大厅，实际 ${bootSnap.phase}`);
    await clickSel(page, '[data-testid="btn-title-settings"]');
    await waitVisible(page, '[data-testid="screen-settings"]', 3000);
    await sleep(200);
    const controls = await readControls(page);
    const fails = [];
    if (String(controls.volume?.value) !== '35') fails.push(`volume=${controls.volume?.value}`);
    if (Number(controls.sensitivity?.value) !== 2.4) fails.push(`sensitivity=${controls.sensitivity?.value}`);
    if (controls.muted?.checked !== true) fails.push(`muted=${controls.muted?.checked}`);
    if (controls.teleport?.checked !== false) fails.push(`teleport=${controls.teleport?.checked}`);
    if (controls.seated?.checked !== true) fails.push(`seated=${controls.seated?.checked}`);
    if (controls.haptics?.checked !== false) fails.push(`haptics=${controls.haptics?.checked}`);
    if (String(controls.snapTurn?.value) !== '45') fails.push(`snapTurn=${controls.snapTurn?.value}`);
    assert(fails.length === 0, `刷新后设置控件未恢复: ${fails.join('; ')} | ${JSON.stringify(controls)}`);
    await shot(page, '08b-settings-persisted.png');
    await clickSel(page, '[data-testid="btn-settings-close"]');
    await sleep(250);
    assert(!(await isVisible(page, '[data-testid="screen-settings"]')), '刷新后设置层无法关闭');
    return { bootPhase: bootSnap.phase, controls };
  });

  // ------------------------------------------------------------------ 10. XR unsupported path
  let xrOutcome = null;
  await step('S10.1', 'headless 无 XR：真实点击 btn-enter-vr → 中文提示、不进入 XR、不崩溃、无新增 pageerror', async () => {
    assert(await isVisible(page, '[data-testid="screen-title"]'), 'XR 测试前标题层不可见');
    assert(await isVisible(page, '[data-testid="btn-enter-vr"]'), 'btn-enter-vr 不可见');
    const errBefore = pageErrors.length;
    await clickSel(page, '[data-testid="btn-enter-vr"]');
    await sleep(500);
    let safetyShown = await isVisible(page, '[data-testid="screen-vr-safety"]');
    let confirmed = false;
    if (safetyShown) {
      await clickSel(page, '[data-testid="btn-vr-safety-confirm"]');
      confirmed = true;
      await sleep(900);
    }
    // Poll for a visible toast or a non-empty xr-status explanation.
    let dom = null;
    for (let i = 0; i < 20; i++) {
      dom = await page.evaluate(() => {
        const visibleText = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return { text: '', visible: false };
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          const visible = !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0 && r.width > 0 && r.height > 0;
          return { text: String(el.textContent || '').replace(/\s+/g, ' ').trim(), visible };
        };
        const snap = window.__emberDebug.snapshot();
        return {
          toast: visibleText('[data-testid="toast"]'),
          xrStatus: visibleText('[data-testid="xr-status"]'),
          titleVisible: (() => {
            const el = document.querySelector('[data-testid="screen-title"]');
            return !!el && !el.hidden && el.getBoundingClientRect().width > 0;
          })(),
          safetyVisible: (() => {
            const el = document.querySelector('[data-testid="screen-vr-safety"]');
            return !!el && !el.hidden && el.getBoundingClientRect().width > 0;
          })(),
          snapshot: snap,
          xrPresent: typeof navigator.xr !== 'undefined',
        };
      });
      const hasChinese = (s) => /[\u4e00-\u9fff]/.test(s || '');
      const explained = (dom.toast.visible && hasChinese(dom.toast.text)) || hasChinese(dom.xrStatus.text);
      if (explained || i === 19) break;
      await sleep(150);
    }
    const detail = {
      safetyShownInitially: safetyShown,
      confirmed,
      toast: dom.toast,
      xrStatus: dom.xrStatus,
      finalSnapshot: dom.snapshot,
      titleStillVisible: dom.titleVisible,
      safetyStillVisible: dom.safetyVisible,
      navigatorXrPresent: dom.xrPresent,
      pageErrorsBefore: errBefore,
      pageErrorsAfter: pageErrors.length,
    };
    xrOutcome = detail;
    const hasChinese = (s) => /[\u4e00-\u9fff]/.test(s || '');
    assert(pageErrors.length === errBefore, `点击进入 VR 后出现 pageerror: ${pageErrors.slice(errBefore).map((e) => e.message).join(' | ')}`);
    assert(safetyShown || confirmed === false, '安全层状态记录异常');
    assert(dom.snapshot && dom.snapshot.phase === 'lobby', `点击 VR 后不应离开大厅/进入 XR: ${JSON.stringify(dom.snapshot)}`);
    assert(!dom.snapshot.isXR, `headless 下不应进入 XR: ${JSON.stringify(dom.snapshot)}`);
    assert(dom.titleVisible && !dom.safetyStillVisible, `点击 VR 后界面异常: titleVisible=${dom.titleVisible}, safetyVisible=${dom.safetyStillVisible}`);
    assert((dom.toast.visible && hasChinese(dom.toast.text)) || hasChinese(dom.xrStatus.text), `未找到中文 XR 说明文案: ${JSON.stringify({ toast: dom.toast, xrStatus: dom.xrStatus })}`);
    await shot(page, '11-xr-unsupported.png');
    return detail;
  });

  await step('S10.2', '检查 localStorage renderer-prefs / vrSafetyAcknowledged（若触发确认则必须为 true）', async () => {
    const state = await readSaveState(page);
    const prefs = state.prefs && state.prefs.value;
    const confirmed = !!(xrOutcome && xrOutcome.confirmed);
    if (confirmed) assert(prefs && prefs.vrSafetyAcknowledged === true, `已确认 VR 安全提示但 prefs.vrSafetyAcknowledged 未持久化为 true: ${JSON.stringify(state.prefs)}`);
    if (prefs) {
      assert(typeof prefs.vrSafetyAcknowledged === 'boolean' || typeof prefs.vrSafetyAcknowledged === 'undefined', `prefs.vrSafetyAcknowledged 类型异常: ${JSON.stringify(prefs)}`);
      assert(prefs.haptics === false, `prefs.haptics 应为 false，实际 ${JSON.stringify(prefs)}`);
    }
    return { prefsKey: RENDERER_PREFS_KEY, keyPresent: state.prefs.raw !== null, prefs, saveKeyPresent: state.save.raw !== null, safetyConfirmedInTest: confirmed, note: confirmed ? '确认路径已触发并核对 true' : 'headless 无 XR 时应用直接提示，未弹出安全层，故未产生 vrSafetyAcknowledged=true；偏好键缺省即 false' };
  });

  // ------------------------------------------------------------------ 11. responsive (mobile, non-debug)
  await step('S11.1', '390×844 非 debug 标题页：无横向溢出，标题/开始按钮可见，按钮高 ≥ 40px，09-mobile-title.png', async () => {
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.goto(`${BASE_URL}/?seed=777`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForSelector('[data-testid="game-canvas"]', { timeout: 30000 });
    await page.waitForFunction(() => !!(window.__emberDebug && typeof window.__emberDebug.snapshot === 'function'), { timeout: 30000, polling: 100 });
    await waitVisible(page, '[data-testid="screen-title"]', 8000);
    await sleep(900);
    const m = await page.evaluate(() => {
      const rect = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom, visible: !el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0 };
      };
      const start = document.querySelector('[data-testid="btn-start"]');
      return {
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        docClientWidth: document.documentElement.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        title: rect('[data-testid="screen-title"]'),
        gameTitle: rect('.game-title'),
        gameTitleText: String(document.querySelector('.game-title')?.textContent || '').trim(),
        startBtn: rect('[data-testid="btn-start"]'),
        startText: String(start?.textContent || '').trim(),
        snapshot: window.__emberDebug.snapshot(),
        apiTypes: { killAll: typeof window.__emberDebug.killAll, setHp: typeof window.__emberDebug.setHp },
        overflowEls: [...document.querySelectorAll('body *')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return cs.position !== 'fixed' && r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && (r.right > window.innerWidth + 1 || r.left < -1) && !el.closest('[hidden]');
          })
          .slice(0, 12)
          .map((el) => ({ tag: el.tagName, cls: el.className || null, id: el.id || null, testid: el.getAttribute('data-testid'), rect: (() => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) }; })() })),
      };
    });
    await shot(page, '09-mobile-title.png');
    const fails = [];
    if (!(m.docScrollWidth <= m.innerWidth + 1)) fails.push(`documentElement.scrollWidth=${m.docScrollWidth} > innerWidth=${m.innerWidth}+1`);
    if (!(m.title && m.title.visible)) fails.push('screen-title 不可见');
    if (!(m.gameTitle && m.gameTitle.visible && m.gameTitleText.includes('余烬回廊'))) fails.push(`标题不可见/文字异常: ${JSON.stringify(m.gameTitle)} ${m.gameTitleText}`);
    if (!(m.startBtn && m.startBtn.visible)) fails.push(`btn-start 不可见: ${JSON.stringify(m.startBtn)}`);
    if (!(m.startBtn && m.startBtn.height >= 40)) fails.push(`btn-start 高度 ${m.startBtn && m.startBtn.height} < 40`);
    if (!(m.snapshot && m.snapshot.phase === 'lobby')) fails.push(`移动端 snapshot.phase=${m.snapshot && m.snapshot.phase}`);
    if (m.apiTypes.killAll === 'function' || m.apiTypes.setHp === 'function') fails.push(`无 debug 移动页面不应有修改 API: ${JSON.stringify(m.apiTypes)}`);
    assert(fails.length === 0, fails.join('; ') + ' | metrics=' + JSON.stringify(m));
    return m;
  });

  // ------------------------------------------------------------------ error summary
  await step('S12.1', '全程 pageerror / console.error / requestfailed 计数', async () => {
    const summary = { pageErrors: pageErrors.length, consoleErrors: consoleErrors.length, consoleWarnings: consoleWarnings.length, requestFailures: requestFailures.length };
    const fails = [];
    if (summary.pageErrors !== 0) fails.push(`pageErrors=${summary.pageErrors}`);
    if (summary.consoleErrors !== 0) fails.push(`consoleErrors=${summary.consoleErrors}`);
    if (summary.requestFailures !== 0) fails.push(`requestFailures=${summary.requestFailures}`);
    assert(fails.length === 0, fails.join(', ') + ' | details=' + JSON.stringify({ pageErrors, consoleErrors, requestFailures }).slice(0, 3000));
    return summary;
  });

  contextForReport = {
    ...contextForReport,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    browserVersion: await browser.version().catch(() => null),
    userAgent: await page.evaluate(() => navigator.userAgent).catch(() => null),
    softwareRenderer: await page.evaluate(() => {
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        if (!gl) return 'no-webgl-context';
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      } catch (err) {
        return String(err);
      }
    }).catch(() => null),
    softwareFps,
    launch: launchInfo,
    baseUrl: BASE_URL,
    viewportDesktop: '1440x900',
    viewportMobile: '390x844',
    saveKey: SAVE_KEY,
    rendererPrefsKey: RENDERER_PREFS_KEY,
  };
  return { contextForReport };
}

let exitCode = 1;
const startedAt = new Date().toISOString();
let report = null;
let fatal = null;
try {
  const r = await run();
  report = { ...r.contextForReport, results, pageErrors, consoleErrors, consoleWarnings, requestFailures, screenshots };
} catch (err) {
  fatal = String(err && err.stack ? err.stack : err);
  log(`FATAL: ${firstLine(err)}`);
  report = {
    launch: null,
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
    pageErrors,
    consoleErrors,
    consoleWarnings,
    requestFailures,
    screenshots,
    fatal,
  };
} finally {
  currentStep = 'cleanup';
  const proc = browser ? browser.process() : null;
  if (browser) {
    await browser.close().catch((err) => log(`  [cleanup] browser.close: ${firstLine(err)}`));
  }
  cleanupBrowserTree(proc);
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

if (report) {
  const failed = results.filter((r) => !r.pass);
  report.verdict = !fatal && failed.length === 0 ? 'pass' : 'fail';
  report.summary = {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: failed.length,
    pageErrors: pageErrors.length,
    consoleErrors: consoleErrors.length,
    requestFailures: requestFailures.length,
  };
  await fsp.mkdir(ACCEPTANCE_DIR, { recursive: true }).catch(() => {});
  await fsp.writeFile(RESULT_JSON, JSON.stringify(report, null, 2), 'utf8').catch((err) => log(`无法写入 ${RESULT_JSON}: ${firstLine(err)}`));
  log('');
  log(`==== SUMMARY: ${report.verdict.toUpperCase()} | checks ${report.summary.passed}/${report.summary.total} passed | pageErrors=${report.summary.pageErrors} consoleErrors=${report.summary.consoleErrors} requestFailures=${report.summary.requestFailures} ====`);
  for (const r of results) log(`${r.pass ? 'PASS' : 'FAIL'} [${r.id}] ${r.name}`);
  exitCode = report.verdict === 'pass' ? 0 : 1;
}
process.exit(exitCode);
