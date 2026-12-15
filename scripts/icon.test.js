// Icon 图标库单测：只测纯函数，不加载 React/Taro
const test = require('node:test');
const assert = require('node:assert');
require('ts-node/register/transpile-only');
const {
  ICON_PATHS,
  DEFAULT_ICON_COLOR,
  normalizeIconColor,
  normalizeStrokeWidth,
  buildIconSvg,
  iconDataUri
} = require('../src/components/Icon/icons.ts');

test('icons: 每个图标都能生成合法的 svg 骨架', () => {
  for (const name of Object.keys(ICON_PATHS)) {
    const svg = buildIconSvg(name, '#FF6B6B');
    assert.match(svg, /^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 24 24'/, name);
    assert.ok(svg.endsWith('</svg>'), name);
    assert.ok(!svg.includes('"'), name + ': 不应含双引号（data URI 内统一单引号）');
  }
});

test('icons: 颜色写进 stroke，hex 各种长度都接受', () => {
  assert.ok(buildIconSvg('eye', '#FF6B6B').includes("stroke='#FF6B6B'"));
  assert.strictEqual(normalizeIconColor('#fff'), '#fff');
  assert.strictEqual(normalizeIconColor(' #11223344 '), '#11223344');
});

test('icons: 非 hex 颜色退回默认色', () => {
  for (const c of [undefined, '', 'red', 'rgb(0,0,0)', 'currentColor', '#12345', "#fff' onload='x"]) {
    assert.strictEqual(normalizeIconColor(c), DEFAULT_ICON_COLOR, String(c));
  }
});

test('icons: 线宽夹紧，非有限数按 2', () => {
  assert.strictEqual(normalizeStrokeWidth(), 2);
  assert.strictEqual(normalizeStrokeWidth(NaN), 2);
  assert.strictEqual(normalizeStrokeWidth(0), 0.5);
  assert.strictEqual(normalizeStrokeWidth(9), 4);
  assert.strictEqual(normalizeStrokeWidth(1.5), 1.5);
});

test('icons: 未知图标名直接抛错，不静默出空图', () => {
  assert.throws(() => buildIconSvg('nope'), /unknown icon: nope/);
});

test('icons: data URI 前缀正确，解码后与 svg 一致', () => {
  const uri = iconDataUri('bell', '#FF6B6B', 1.8);
  const prefix = 'data:image/svg+xml;charset=utf-8,';
  assert.ok(uri.startsWith(prefix));
  assert.strictEqual(decodeURIComponent(uri.slice(prefix.length)), buildIconSvg('bell', '#FF6B6B', 1.8));
  assert.ok(!/[<>#\s]/.test(uri.slice(prefix.length)), '尖括号/井号/空白必须被编码');
});

test('icons: 新增 plus / back 图标存在，且全部图标 URI 兼容 CSS url("...") 语法', () => {
  assert.ok(ICON_PATHS.plus, 'plus 图标必须存在');
  assert.ok(ICON_PATHS.back, 'back 图标必须存在');
  for (const name of Object.keys(ICON_PATHS)) {
    const uri = iconDataUri(name, '#141518', 2.2);
    assert.ok(!/["()\r\n]/.test(uri), `${name}: data URI 不得含未转义引号/括号/换行`);
  }
});