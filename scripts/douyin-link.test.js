/**
 * 抖音分享口令 / 短链解析与 SSRF 域名白名单单测。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const {
  isAllowedShareUrl,
  parseShareInput,
  extractIdFromResolvedTarget
} = require('../cloudfunctions/_shared/douyin-link');

test('isAllowedShareUrl：放行白名单抖音域名并统一升级 https', () => {
  assert.strictEqual(
    isAllowedShareUrl('http://v.douyin.com/iY3xK9Ab/'),
    'https://v.douyin.com/iY3xK9Ab/'
  );
  assert.strictEqual(
    isAllowedShareUrl('https://live.douyin.com/54681081079?foo=1'),
    'https://live.douyin.com/54681081079?foo=1'
  );
  assert.strictEqual(
    isAllowedShareUrl('https://webcast.amemv.com/douyin/webcast/reflow/12345。'),
    'https://webcast.amemv.com/douyin/webcast/reflow/12345'
  );
});

test('isAllowedShareUrl：拒绝第三方域名、内网 IP、带凭证或非标准端口（SSRF 防护）', () => {
  const bad = [
    '',
    'https://evil.com/v.douyin.com/abc',
    'https://v.douyin.com.evil.com/abc',
    'https://v.douyin.com@127.0.0.1/abc',
    'https://169.254.169.254/latest/meta-data/',
    'https://localhost/abc',
    'https://v.douyin.com:8443/abc',
    'file:///etc/passwd',
    'javascript:alert(1)'
  ];
  for (const url of bad) {
    assert.strictEqual(isAllowedShareUrl(url), '', `应拒绝: ${url}`);
  }
});

test('parseShareInput：解析裸抖音号、带前后中文的长链、抖音号文案与短链口令', () => {
  assert.deepStrictEqual(parseShareInput('54681081079'), {
    kind: 'uniqueId',
    uniqueId: '54681081079'
  });
  assert.deepStrictEqual(
    parseShareInput('快来看直播 https://live.douyin.com/32707556121qu?enter=1 很精彩！'),
    { kind: 'uniqueId', uniqueId: '32707556121qu' }
  );
  assert.deepStrictEqual(
    parseShareInput('5.89 复制打开抖音，看看【冻腰的直播间】 https://v.douyin.com/iY3xK9Ab/ 02/15'),
    { kind: 'shareUrl', url: 'https://v.douyin.com/iY3xK9Ab/' }
  );
  assert.deepStrictEqual(parseShareInput('主播抖音号：66611144541 欢迎来玩'), {
    kind: 'uniqueId',
    uniqueId: '66611144541'
  });
  assert.deepStrictEqual(parseShareInput('一段和抖音无关的中文'), { kind: 'invalid' });
  assert.deepStrictEqual(parseShareInput('https://example.com/12345'), { kind: 'invalid' });
});

test('extractIdFromResolvedTarget：从重定向终点 URL、query 或 SSR HTML 提取 ID', () => {
  assert.strictEqual(
    extractIdFromResolvedTarget('https://live.douyin.com/54681081079?enter_from=share', ''),
    '54681081079'
  );
  assert.strictEqual(
    extractIdFromResolvedTarget('https://webcast.amemv.com/reflow/1?web_rid=66611144541', ''),
    '66611144541'
  );
  assert.strictEqual(
    extractIdFromResolvedTarget(
      'https://webcast.amemv.com/reflow/1',
      '<html>\\"unique_id\\":\\"32707556121qu\\"</html>'
    ),
    '32707556121qu'
  );
  assert.strictEqual(
    extractIdFromResolvedTarget(
      'https://www.iesdouyin.com/share/user/MS4wLjAB',
      '{"user":{"display_id":"dongyao_01"}}'
    ),
    'dongyao_01'
  );
  // 忽略保留路径与空值
  assert.strictEqual(extractIdFromResolvedTarget('https://live.douyin.com/home', '{"unique_id":"null"}'), '');
});

test('parseShareInput：链接紧贴中文无空格时精准截断，且拒绝超长 URL', () => {
  assert.deepStrictEqual(
    parseShareInput('5.89 复制此链接https://v.douyin.com/iY3xK9Ab/打开抖音直接观看'),
    { kind: 'shareUrl', url: 'https://v.douyin.com/iY3xK9Ab/' }
  );
  assert.deepStrictEqual(
    parseShareInput('快来看https://live.douyin.com/54681081079快来围观'),
    { kind: 'uniqueId', uniqueId: '54681081079' }
  );
  const longUrl = 'https://v.douyin.com/' + 'a'.repeat(520);
  assert.strictEqual(isAllowedShareUrl(longUrl), '');
});

test('extractIdFromResolvedTarget：HTML 首处为占位 0/null 时继续向后扫描命中真实 ID', () => {
  const html =
    '{"initial":{"web_rid":"0","unique_id":"null"},"real":{"web_rid":"54681081079","unique_id":"32707556121qu"}}';
  assert.strictEqual(extractIdFromResolvedTarget('https://webcast.amemv.com/reflow/1', html), '54681081079');
  const html2 = '{\\"unique_id\\":\\"undefined\\"}...{\\"unique_id\\":\\"32707556121qu\\"}';
  assert.strictEqual(extractIdFromResolvedTarget('https://www.iesdouyin.com/share/user/x', html2), '32707556121qu');
});
