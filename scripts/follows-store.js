/**
 * 关注列表本地存储（唯一真源）
 * 同时被 serve-h5.js（网页读写）和 watch-live.js（巡检读取）使用，
 * 保证网页上关注的主播，巡检脚本能立刻读到。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'follows.json');

/** 把用户输入规整成抖音号：支持直接填数字、或粘贴直播间地址 */
function normalizeUniqueId(input) {
  let v = String(input || '').trim();
  v = v.replace(/^https?:\/\/live\.douyin\.com\//i, '');
  v = v.replace(/[?#].*$/, '');
  return v.replace(/\/+$/, '').trim();
}

function readFollows() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch (e) {
    return [];
  }
}

function writeFollows(list) {
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
}

module.exports = { FILE, normalizeUniqueId, readFollows, writeFollows };