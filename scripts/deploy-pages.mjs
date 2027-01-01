import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();
const isWin = process.platform === 'win32';

function run(cmd, args, env = {}) {
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
}

function out(cmd, args, env = {}) {
  return execFileSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  }).trim();
}

// 1. 重新构建静态产物（vite.config.ts 的 base: './' 保证子路径可用）
if (isWin) run('cmd.exe', ['/c', 'pnpm', 'build']);
else run('pnpm', ['build']);

writeFileSync(join(root, 'dist', '.nojekyll'), '');

// 2. 用临时 index 把 dist/ 作为根目录提交到 gh-pages，不改变当前工作区分支
const tempDir = mkdtempSync(join(tmpdir(), 'ember-pages-'));
const index = join(tempDir, 'index');
try {
  // 拉取远端 gh-pages 作为新提交父节点，保证快进推送
  run('git', ['fetch', 'origin', 'gh-pages']);
  const parent = out('git', ['rev-parse', 'origin/gh-pages']);
  const indexEnv = { GIT_INDEX_FILE: index };
  run('git', ['--work-tree=dist', 'add', '-A'], indexEnv);
  const tree = out('git', ['write-tree'], indexEnv);
  const commit = out('git', [
    'commit-tree', tree, '-p', parent, '-m', 'deploy: GitHub Pages static build (dist)',
  ]);
  run('git', ['push', 'origin', `${commit}:refs/heads/gh-pages`]);
} finally {
  rmSync(index, { force: true });
  rmSync(tempDir, { recursive: true, force: true });
}

console.log('已部署：https://ssseven777.github.io/ember-corridor/');
