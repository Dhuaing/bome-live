/**
 * 7×24 云端自愈运维 Agent（dsh 风格 Harness + Router-Worker）纯逻辑单测。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const {
  shouldWakeAgent,
  routeEvent,
  canOpenGithubIssue,
  createOpsHarness,
  parseStructuredVerdict,
  buildDeterministicReport,
  runAgentLoop,
  mergeAgentHistory
} = require('../cloudfunctions/_shared/ops-agent-core');

const NOW = 1_700_000_000_000;

test('routeEvent / shouldWakeAgent：健康态零 Token 跳过、有未办事故唤醒、冷却期内拦截、force 穿透', () => {
  assert.deepStrictEqual(
    routeEvent({ snapshot: { health: { level: 'ok' }, openIncidents: [] }, now: NOW }),
    { route: 'skip', reason: 'healthy' }
  );
  assert.deepStrictEqual(
    routeEvent({
      snapshot: { health: { level: 'warn' }, openIncidents: [{ type: 'stream-fail:123' }] },
      prevDoc: { lastRunAt: NOW - 2 * 60 * 1000 },
      now: NOW
    }),
    { route: 'skip', reason: 'cooldown' }
  );
  assert.deepStrictEqual(
    routeEvent({
      snapshot: { health: { level: 'warn' }, openIncidents: [{ type: 'stream-fail:123' }] },
      prevDoc: { lastRunAt: NOW - 20 * 60 * 1000 },
      now: NOW
    }),
    { route: 'worker', reason: 'open-incidents:1' }
  );
  assert.deepStrictEqual(
    shouldWakeAgent({ openIncidents: [], healthLevel: 'ok', lastRunAt: NOW - 1000, force: true, now: NOW }),
    { wake: true, reason: 'forced' }
  );
});

test('createOpsHarness：插件自动导出 OpenAI Schema，maxCalls 与 beforeTool 策略钩子生效', async () => {
  const afterLog = [];
  const harness = createOpsHarness({
    plugins: [
      {
        name: 'heal_watch_live',
        description: '补跑 watchLive',
        permission: 'write',
        maxCalls: 1,
        execute: async () => ({ ok: true })
      },
      {
        name: 'resolve_transient_incident',
        description: '消警',
        permission: 'write',
        execute: async ({ type }) => ({ ok: true, type })
      }
    ],
    hooks: {
      beforeTool(call) {
        if (call.name === 'resolve_transient_incident' && !String(call.args.type || '').startsWith('stream-fail:')) {
          return { allow: false, reason: '只允许消警 stream-fail:*' };
        }
        return { allow: true };
      },
      afterTool(call, res) {
        afterLog.push({ name: call.name, ok: res.ok });
      }
    }
  });

  const schemas = harness.getToolSchemas();
  assert.strictEqual(schemas.length, 2);
  assert.strictEqual(schemas[0].type, 'function');
  assert.strictEqual(schemas[0].function.name, 'heal_watch_live');

  // 第 1 次成功，第 2 次撞 maxCalls 上限被拦
  const r1 = await harness.invokeTool('heal_watch_live', {});
  assert.strictEqual(r1.ok, true);
  const r2 = await harness.invokeTool('heal_watch_live', {});
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.blocked, true);

  // beforeTool 策略拦截非 stream-fail 消警
  const r3 = await harness.invokeTool('resolve_transient_incident', { type: 'quota-earn-fail' });
  assert.strictEqual(r3.ok, false);
  assert.strictEqual(r3.blocked, true);

  // 非法 JSON 参数安全收敛不抛错
  const r4 = await harness.invokeTool('resolve_transient_incident', '{bad-json');
  assert.strictEqual(r4.ok, false);
  assert.match(r4.error, /invalid JSON/);

  assert.deepStrictEqual(afterLog, [{ name: 'heal_watch_live', ok: true }]);
});

test('canOpenGithubIssue：仅高危放行且同一指纹 24 小时内去重', () => {
  assert.strictEqual(canOpenGithubIssue({ severity: 'warn', fingerprint: 'x', now: NOW }).allowed, false);
  assert.strictEqual(canOpenGithubIssue({ severity: 'critical', fingerprint: '', now: NOW }).allowed, false);
  assert.strictEqual(canOpenGithubIssue({ severity: 'high', fingerprint: 'fail-streak', now: NOW }).allowed, true);
  const hist = { 'fail-streak': { at: NOW - 2 * 3600 * 1000, url: 'https://github.com/a/b/issues/1' } };
  const blocked = canOpenGithubIssue({ severity: 'critical', fingerprint: 'fail-streak', issueHistory: hist, now: NOW });
  assert.strictEqual(blocked.allowed, false);
  assert.strictEqual(blocked.reason, 'dedupe-cooldown');
  assert.strictEqual(blocked.existingUrl, 'https://github.com/a/b/issues/1');
  // 超过 24 小时后允许再建
  const oldHist = { 'fail-streak': { at: NOW - 25 * 3600 * 1000, url: 'https://github.com/a/b/issues/1' } };
  assert.strictEqual(
    canOpenGithubIssue({ severity: 'critical', fingerprint: 'fail-streak', issueHistory: oldHist, now: NOW }).allowed,
    true
  );
});

test('runAgentLoop：多步 LLM 工具调用正常收敛，输出结构化诊断并记录动作', async () => {
  const harness = createOpsHarness({
    plugins: [
      {
        name: 'probe_douyin_streamer',
        permission: 'read',
        execute: async ({ uniqueId }) => ({ ok: true, uniqueId, status: 'offline' })
      },
      {
        name: 'resolve_transient_incident',
        permission: 'write',
        execute: async ({ type }) => ({ ok: true, type })
      }
    ]
  });

  let turn = 0;
  const llmCall = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'probe_douyin_streamer', arguments: '{"uniqueId":"54681081079"}' } }]
      };
    }
    if (turn === 2) {
      return {
        content: '',
        tool_calls: [
          {
            id: 'c2',
            function: {
              name: 'resolve_transient_incident',
              arguments: '{"type":"stream-fail:54681081079","note":"探针恢复"}'
            }
          }
        ]
      };
    }
    return {
      content: '```json\n{"severity":"ok","summary":"冻腰探针已恢复并自动消警","rootCauses":["偶发抖动"],"recommendations":[]}\n```',
      tool_calls: []
    };
  };

  const out = await runAgentLoop({
    llmCall,
    harness,
    snapshot: { health: { level: 'warn' }, openIncidents: [{ type: 'stream-fail:54681081079' }] },
    maxSteps: 4
  });

  assert.strictEqual(out.mode, 'llm');
  assert.strictEqual(out.severity, 'ok');
  assert.strictEqual(out.steps, 3);
  assert.ok(out.actionsTaken.includes('自动消警 stream-fail:54681081079'));
  assert.strictEqual(out.toolCalls.length, 2);
});

test('runAgentLoop：无 LLM 时确定性 Worker 自动复测并消警；LLM 报错时安全降级规则报告', async () => {
  const resolved = [];
  const harness = createOpsHarness({
    plugins: [
      {
        name: 'probe_douyin_streamer',
        permission: 'read',
        execute: async ({ uniqueId }) => ({ ok: true, uniqueId, status: 'offline' })
      },
      {
        name: 'resolve_transient_incident',
        permission: 'write',
        execute: async ({ type }) => {
          resolved.push(type);
          return { ok: true, type };
        }
      }
    ]
  });

  const ruleOut = await runAgentLoop({
    llmCall: null,
    harness,
    snapshot: { health: { level: 'warn', reasons: [] }, openIncidents: [{ type: 'stream-fail:123' }] }
  });
  assert.strictEqual(ruleOut.mode, 'rule-fallback');
  assert.deepStrictEqual(resolved, ['stream-fail:123']);
  assert.ok(ruleOut.actionsTaken.includes('自动消警 stream-fail:123'));

  // LLM 抛错时自动降级，不炸云函数
  const errOut = await runAgentLoop({
    llmCall: async () => {
      throw new Error('gateway timeout');
    },
    harness: createOpsHarness(),
    snapshot: { health: { level: 'bad', reasons: ['心跳停摆'] }, openIncidents: [{ type: 'fail-streak' }] }
  });
  assert.strictEqual(errOut.mode, 'rule-fallback');
  assert.strictEqual(errOut.severity, 'critical');
  assert.strictEqual(errOut.llmError, 'gateway timeout');
});

test('parseStructuredVerdict / buildDeterministicReport / mergeAgentHistory：边界与历史 10 条封口', () => {
  assert.strictEqual(parseStructuredVerdict('not json'), null);
  const det = buildDeterministicReport({
    health: { level: 'ok', reasons: [] },
    openIncidents: [{ type: 'quota-earn-fail' }]
  });
  assert.strictEqual(det.severity, 'critical');

  let doc = null;
  for (let i = 1; i <= 12; i++) {
    doc = mergeAgentHistory(doc, {
      at: NOW + i * 1000,
      trigger: 'guardian',
      mode: 'llm',
      severity: 'warn',
      summary: `run ${i}`,
      issueFingerprint: i === 5 ? 'fp-5' : '',
      issueUrl: i === 5 ? 'https://github.com/a/b/issues/5' : ''
    });
  }
  assert.strictEqual(doc.history.length, 10);
  assert.strictEqual(doc.latest.summary, 'run 12');
  assert.strictEqual(doc.issueHistory['fp-5'].url, 'https://github.com/a/b/issues/5');
});
