// api-push 安全约束单测：只测参数解析与目标分支校验，不触网、不调用 git
const test = require('node:test');
const assert = require('node:assert');
const { parseArgs, validateTarget } = require('./api-push.js');

test('api-push: 不传 --branch 直接拒绝，不再默认推 master', () => {
  const opts = parseArgs(['D:\\projects\\bome-live']);
  assert.strictEqual(opts.branch, '');
  assert.throws(() => validateTarget(opts), /必须显式指定 --branch/);
});

test('api-push: 拒绝推 master，除非显式 --allow-master', () => {
  assert.throws(() => validateTarget(parseArgs(['--branch', 'master'])), /拒绝推 master/);
  assert.strictEqual(validateTarget(parseArgs(['--branch', 'master', '--allow-master'])), 'master');
});

test('api-push: 分支名白名单校验', () => {
  assert.strictEqual(validateTarget(parseArgs(['--branch', 'feat/ui-redesign'])), 'feat/ui-redesign');
  assert.strictEqual(validateTarget(parseArgs(['--branch=fix/x'])), 'fix/x');
  for (const bad of ['-x', '../evil', '/abs', 'a/', 'a b', 'a.lock', '']) {
    assert.throws(() => validateTarget(parseArgs(['--branch', bad])), /分支|非法/, JSON.stringify(bad));
  }
});

test('api-push: 默认快进、显式 --force 才强推', () => {
  assert.strictEqual(parseArgs(['--branch', 'feat/ui-redesign']).force, false);
  assert.strictEqual(parseArgs(['--branch', 'feat/ui-redesign', '--force']).force, true);
});

test('api-push: 未知参数报错，位置参数作仓库目录', () => {
  assert.throws(() => parseArgs(['--branhc', 'x']), /未知参数/);
  const opts = parseArgs(['--branch', 'feat/ui-redesign', 'D:\\projects\\bome-live']);
  assert.strictEqual(opts.repoDir, 'D:\\projects\\bome-live');
});
