// withAlpha 单测：取代 platform.color + 后缀 的拼字符串写法
const test = require('node:test');
const assert = require('node:assert');
require('ts-node/register/transpile-only');
const { withAlpha } = require('../src/utils/color.ts');
const { platformMap } = require('../src/constants/platform.ts');

test('withAlpha: 6 位 hex → rgba', () => {
  assert.strictEqual(withAlpha('#FF6B6B', 0.1), 'rgba(255, 107, 107, 0.1)');
  assert.strictEqual(withAlpha('#000000', 0.08), 'rgba(0, 0, 0, 0.08)');
});

test('withAlpha: 3 位 hex 展开', () => {
  assert.strictEqual(withAlpha('#f60', 0.5), 'rgba(255, 102, 0, 0.5)');
});

test('withAlpha: 大小写不敏感、容忍前后空格', () => {
  assert.strictEqual(withAlpha('  #fb7299 ', 1), 'rgba(251, 114, 153, 1)');
});

test('withAlpha: alpha 越界夹紧，非有限数按 1', () => {
  assert.strictEqual(withAlpha('#FFFFFF', -1), 'rgba(255, 255, 255, 0)');
  assert.strictEqual(withAlpha('#FFFFFF', 2), 'rgba(255, 255, 255, 1)');
  assert.strictEqual(withAlpha('#FFFFFF', NaN), 'rgba(255, 255, 255, 1)');
});

test('withAlpha: alpha 保留 3 位小数', () => {
  assert.strictEqual(withAlpha('#000', 1 / 3), 'rgba(0, 0, 0, 0.333)');
});

test('withAlpha: 无法解析的颜色原样返回，不产出非法值', () => {
  for (const c of ['rgb(0, 0, 0)', 'red', '#12345', '#GGGGGG', '']) {
    assert.strictEqual(withAlpha(c, 0.1), c);
  }
});

test('withAlpha: platformMap 里每个平台色都能解析', () => {
  for (const [key, p] of Object.entries(platformMap)) {
    assert.match(withAlpha(p.color, 0.1), /^rgba\(/, key + ': ' + p.color);
  }
});