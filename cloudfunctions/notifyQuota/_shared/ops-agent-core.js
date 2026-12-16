/**
 * 7×24 云端自愈运维 Agent 纯核心引擎（参考 DeepSeek Harness `dsh` 插件化 + Router-Worker 架构）。
 *
 * 零 wx-server-sdk / 零网络依赖，全可本地单测：
 * 1. Everything is a Plugin：工具以插件注册到 createOpsHarness，自动导出 OpenAI Function Calling Schema，
 *    单一数据源避免 Schema 与实现漂移；
 * 2. Lifecycle Hooks：beforeTool / afterTool 统一收口权限校验、maxCalls 配额与审计轨迹；
 * 3. Router → Worker：routeEvent 负责健康态 0 Token 跳过与冷却防抖，runAgentLoop 负责有界 ReAct 推理
 *    与确定性规则兜底。
 */

const DEFAULT_MIN_RUN_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_ISSUE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_STEPS = 4;
const DEFAULT_MAX_HISTORY = 10;

const SYSTEM_PROMPT = [
  '你是微信小程序「开播喊我」的 7×24 线上自愈运维工程师（opsAgent）。',
  '你的职责：分析云端巡检状态与未办事故，按需调用只读探针与安全自愈插件定位根因，并输出简洁中文诊断结论。',
  '操作规范：',
  '1. 遇到 stream-fail:<uniqueId> 事故时，优先调用 probe_douyin_streamer 实测该主播是否已恢复或确实失效；若实测已恢复（ok=true），可调用 resolve_transient_incident 自动消警。',
  '2. 仅当心跳停摆（heartbeatAgeMin > 20）时才调用 heal_watch_live，单轮最多调用一次。',
  '3. 仅当确认存在严重故障（疑似抖音页面结构改版导致连续多轮全站失败、心跳补跑仍失败、或额度账本持续异常）时，才调用 create_github_issue（severity 填 critical 或 high）。',
  '4. 严禁虚构指标；最终回复请输出纯 JSON 对象（不要用 markdown 代码块包裹），字段：',
  '   {"severity":"ok|warn|critical","summary":"一句话结论","rootCauses":["根因1"],"recommendations":["建议1"]}'
].join('\n');

/**
 * 事件驱动唤醒门控：健康态零 Token 跳过，冷却期内防抖。
 */
function shouldWakeAgent({
  now = Date.now(),
  openIncidents = [],
  healthLevel = 'ok',
  lastRunAt = 0,
  force = false,
  minIntervalMs = DEFAULT_MIN_RUN_INTERVAL_MS
} = {}) {
  if (force) return { wake: true, reason: 'forced' };
  const openCount = Array.isArray(openIncidents) ? openIncidents.length : 0;
  const unhealthy = healthLevel && healthLevel !== 'ok';
  if (openCount === 0 && !unhealthy) {
    return { wake: false, reason: 'healthy' };
  }
  const prev = Number(lastRunAt) || 0;
  if (prev > 0 && now - prev < minIntervalMs) {
    return { wake: false, reason: 'cooldown' };
  }
  return {
    wake: true,
    reason: openCount > 0 ? `open-incidents:${openCount}` : `health:${healthLevel}`
  };
}

/**
 * Router 层（借鉴 dsh-superagent-prototype Router-Worker 分流）：
 * 决定直接 skip（0 Token）还是派发 Worker 执行。
 */
function routeEvent({ snapshot = {}, prevDoc = null, now = Date.now(), force = false, minIntervalMs } = {}) {
  const verdict = shouldWakeAgent({
    now,
    openIncidents: snapshot.openIncidents,
    healthLevel: snapshot.health && snapshot.health.level,
    lastRunAt: prevDoc && prevDoc.lastRunAt,
    force,
    minIntervalMs
  });
  return {
    route: verdict.wake ? 'worker' : 'skip',
    reason: verdict.reason
  };
}

/**
 * GitHub Issue 创建门禁：仅高危放行，且同一指纹 24h 内只提一次。
 */
function canOpenGithubIssue({
  severity,
  fingerprint,
  issueHistory = {},
  now = Date.now(),
  cooldownMs = DEFAULT_ISSUE_COOLDOWN_MS
} = {}) {
  const sev = String(severity || '').toLowerCase();
  if (sev !== 'high' && sev !== 'critical') {
    return { allowed: false, reason: 'severity-too-low' };
  }
  const fp = String(fingerprint || '').trim();
  if (!fp) {
    return { allowed: false, reason: 'missing-fingerprint' };
  }
  const prev = issueHistory && issueHistory[fp];
  const lastAt = prev && Number(prev.at) ? Number(prev.at) : 0;
  if (lastAt > 0 && now - lastAt < cooldownMs) {
    return { allowed: false, reason: 'dedupe-cooldown', existingUrl: prev.url || '' };
  }
  return { allowed: true, reason: 'ok' };
}

/**
 * 创建 dsh 风格的迷你插件 Harness：
 * - 统一管理插件注册、OpenAI Tool Schema 生成；
 * - 通过 beforeTool / afterTool 中间件收口权限、单轮 maxCalls 配额与审计追踪。
 */
function createOpsHarness({ plugins = [], hooks = {} } = {}) {
  const registry = new Map();
  const callCounts = new Map();
  const trace = {
    toolCalls: [],
    actionsTaken: [],
    probes: [],
    issueUrl: ''
  };

  function registerPlugin(plugin) {
    if (!plugin || typeof plugin.name !== 'string' || !plugin.name.trim()) {
      throw new Error('插件缺少合法 name');
    }
    if (typeof plugin.execute !== 'function') {
      throw new Error(`插件 ${plugin.name} 缺少 execute 函数`);
    }
    registry.set(plugin.name, {
      name: plugin.name,
      description: String(plugin.description || ''),
      parameters: plugin.parameters || { type: 'object', properties: {}, additionalProperties: false },
      permission: plugin.permission || 'read',
      maxCalls: Number.isFinite(Number(plugin.maxCalls)) && Number(plugin.maxCalls) > 0
        ? Math.floor(Number(plugin.maxCalls))
        : 0,
      execute: plugin.execute
    });
  }

  for (const p of plugins) registerPlugin(p);

  function getToolSchemas() {
    return Array.from(registry.values()).map((p) => ({
      type: 'function',
      function: {
        name: p.name,
        description: p.description,
        parameters: p.parameters
      }
    }));
  }

  function hasPlugin(name) {
    return registry.has(name);
  }

  async function invokeTool(name, rawArgs, ctx = {}) {
    const plugin = registry.get(name);
    if (!plugin) {
      const errResult = { ok: false, error: `unknown tool: ${name}` };
      trace.toolCalls.push({ name: String(name || ''), permission: 'unknown', args: {}, ok: false, error: errResult.error });
      return errResult;
    }

    let parsedArgs = {};
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        parsedArgs = JSON.parse(rawArgs);
      } catch {
        const errResult = { ok: false, error: 'invalid JSON tool arguments' };
        trace.toolCalls.push({ name, permission: plugin.permission, args: {}, ok: false, error: errResult.error });
        return errResult;
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      parsedArgs = rawArgs;
    }

    // 单轮插件调用配额护栏
    const used = callCounts.get(name) || 0;
    if (plugin.maxCalls > 0 && used >= plugin.maxCalls) {
      const errResult = { ok: false, blocked: true, error: `插件 ${name} 达到单轮调用上限（${plugin.maxCalls}）` };
      trace.toolCalls.push({ name, permission: plugin.permission, args: parsedArgs, ok: false, error: errResult.error });
      return errResult;
    }

    const callMeta = {
      name,
      permission: plugin.permission,
      args: parsedArgs,
      callIndex: used + 1
    };

    // beforeTool 策略中间件（可拦截越权或高风险参数）
    if (typeof hooks.beforeTool === 'function') {
      const verdict = await hooks.beforeTool(callMeta, ctx);
      if (verdict && verdict.allow === false) {
        const errResult = { ok: false, blocked: true, error: verdict.reason || 'blocked by policy hook' };
        trace.toolCalls.push({ name, permission: plugin.permission, args: parsedArgs, ok: false, error: errResult.error });
        return errResult;
      }
    }

    callCounts.set(name, used + 1);
    let result;
    try {
      result = await plugin.execute(parsedArgs, ctx);
      trace.toolCalls.push({
        name,
        permission: plugin.permission,
        args: parsedArgs,
        ok: !(result && result.ok === false)
      });
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 200);
      result = { ok: false, error: msg };
      trace.toolCalls.push({ name, permission: plugin.permission, args: parsedArgs, ok: false, error: msg });
    }

    // 汇总内置运维指标轨迹
    if (name === 'probe_douyin_streamer' && result) trace.probes.push(result);
    if (name === 'heal_watch_live' && result && result.ok) trace.actionsTaken.push('补跑 watchLive');
    if (name === 'resolve_transient_incident' && result && result.ok) {
      trace.actionsTaken.push(`自动消警 ${parsedArgs.type || ''}`.trim());
    }
    if (name === 'create_github_issue' && result && result.ok && result.url) {
      trace.issueUrl = result.url;
      trace.actionsTaken.push(`已提 GitHub Issue: ${result.url}`);
    }

    if (typeof hooks.afterTool === 'function') {
      try {
        await hooks.afterTool(callMeta, result, ctx);
      } catch {
        // afterTool 观测钩子失败不干扰主流程
      }
    }

    return result;
  }

  return {
    registerPlugin,
    hasPlugin,
    getToolSchemas,
    invokeTool,
    getTrace: () => ({
      toolCalls: trace.toolCalls.slice(),
      actionsTaken: trace.actionsTaken.slice(),
      probes: trace.probes.slice(),
      issueUrl: trace.issueUrl
    })
  };
}

/**
 * 从字符串中尽力提取合法 JSON 诊断结论（兼容大模型偶尔包一层 ```json ```）。
 */
function parseStructuredVerdict(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const stripped = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const candidates = [stripped];
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object' && typeof obj.summary === 'string') {
        const sev = ['ok', 'warn', 'critical'].includes(obj.severity) ? obj.severity : 'warn';
        return {
          severity: sev,
          summary: obj.summary.slice(0, 300),
          rootCauses: Array.isArray(obj.rootCauses)
            ? obj.rootCauses.map((s) => String(s).slice(0, 200)).slice(0, 6)
            : [],
          recommendations: Array.isArray(obj.recommendations)
            ? obj.recommendations.map((s) => String(s).slice(0, 200)).slice(0, 6)
            : []
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

/**
 * 确定性规则诊断器（无 API Key 或 LLM 调用失败时的保底大脑）。
 */
function buildDeterministicReport(snapshot, probes = []) {
  const health = (snapshot && snapshot.health) || { level: 'bad', reasons: [] };
  const open = Array.isArray(snapshot && snapshot.openIncidents) ? snapshot.openIncidents : [];
  const types = open.map((x) => String((x && x.type) || ''));
  const rootCauses = [];
  const recommendations = [];

  if (health.level === 'bad') {
    rootCauses.push(`健康分级为 bad：${(health.reasons || []).join('；') || '巡检或守护链路异常'}`);
    recommendations.push('检查 watchLive 定时触发器与最近一次云函数日志，必要时手动触发补跑');
  }
  if (types.includes('fail-streak')) {
    rootCauses.push('连续多轮全站巡检失败，疑似抖音 SSR 页面结构变更或出口 IP 风控');
    recommendations.push('核查 getStreamerStatus / douyin-ssr.js 的 roomInfo 提取规则与 HTTP 状态码');
  }
  const streamFails = open.filter((x) => String(x.type || '').startsWith('stream-fail:'));
  if (streamFails.length > 0) {
    const recovered = (probes || []).filter((p) => p && p.ok).map((p) => p.uniqueId);
    const stillBad = (probes || []).filter((p) => p && !p.ok).map((p) => `${p.uniqueId}(${p.error || 'fail'})`);
    if (recovered.length) {
      rootCauses.push(`主播 ${recovered.join(', ')} 探针复测已恢复，属瞬时抖动`);
    }
    if (stillBad.length) {
      rootCauses.push(`主播探针仍失败：${stillBad.join('；')}`);
      recommendations.push('核实对应抖音号是否改号、封禁或直播间关闭');
    } else if (!recovered.length) {
      rootCauses.push(`存在 ${streamFails.length} 条单主播连续查询失败事故`);
      recommendations.push('使用 probe_douyin_streamer 复核具体主播状态');
    }
  }
  if (types.includes('quota-earn-fail')) {
    rootCauses.push('用户订阅额度记账出现失败记录（资产链路需优先核查）');
    recommendations.push('排查 notifyQuota 云函数日志与 subsQuota / subsQuotaEvents 集合写入权限');
  }
  if (types.includes('client-error')) {
    rootCauses.push('小程序前端累计上报未捕获异常');
    recommendations.push('检查 watchState 中 cerr__* 文档堆栈并定位页面兼容性问题');
  }
  if (types.includes('orphans')) {
    rootCauses.push('存在缺少 _openid 的无主关注记录（已自动跳过订阅）');
    recommendations.push('核查历史脏数据并清理无主 follows 记录');
  }

  let severity = 'ok';
  if (health.level === 'bad' || types.includes('fail-streak') || types.includes('quota-earn-fail')) {
    severity = 'critical';
  } else if (health.level === 'warn' || open.length > 0) {
    severity = 'warn';
  }

  const summary =
    severity === 'ok'
      ? '云端巡检与守护链路正常，当前无待处理事故。'
      : `检测到 ${open.length} 条待处理事故（健康级别 ${health.level}）：${rootCauses[0] || (health.reasons || [])[0] || '需进一步核查'}`;

  return {
    severity,
    summary: summary.slice(0, 300),
    rootCauses,
    recommendations
  };
}

/**
 * Worker 层：通过 Harness 插件管线执行有界 ReAct 循环（或确定性规则兜底）。
 */
async function runAgentLoop({
  llmCall,
  harness,
  snapshot = {},
  maxSteps = DEFAULT_MAX_STEPS,
  deadlineMs = Date.now() + 45 * 1000,
  nowFn = Date.now
} = {}) {
  const activeHarness = harness || createOpsHarness();

  // 未配置 LLM：走确定性规则 Worker（同样经由 Harness 插件与策略钩子，保持统一治理）
  if (typeof llmCall !== 'function') {
    const open = Array.isArray(snapshot.openIncidents) ? snapshot.openIncidents : [];
    const streamFails = open
      .filter((x) => String((x && x.type) || '').startsWith('stream-fail:'))
      .slice(0, 2);
    for (const inc of streamFails) {
      if (nowFn() >= deadlineMs) break;
      const uid = String(inc.type).slice('stream-fail:'.length);
      if (uid && activeHarness.hasPlugin('probe_douyin_streamer')) {
        const probe = await activeHarness.invokeTool('probe_douyin_streamer', { uniqueId: uid });
        if (probe && probe.ok && activeHarness.hasPlugin('resolve_transient_incident')) {
          await activeHarness.invokeTool('resolve_transient_incident', {
            type: inc.type,
            note: `opsAgent 探针复测已恢复（status=${probe.status || 'ok'}）`
          });
        }
      }
    }
    const trace = activeHarness.getTrace();
    const verdict = buildDeterministicReport(snapshot, trace.probes);
    return {
      mode: 'rule-fallback',
      ...verdict,
      actionsTaken: trace.actionsTaken,
      toolCalls: trace.toolCalls,
      issueUrl: trace.issueUrl,
      steps: 0
    };
  }

  const toolSchemas = activeHarness.getToolSchemas();
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'user',
      content: `请基于以下云端运维快照完成诊断与必要自愈：\n${JSON.stringify(snapshot)}`
    }
  ];

  let finalVerdict = null;
  let steps = 0;
  let llmError = '';

  for (let step = 0; step < maxSteps; step++) {
    if (nowFn() >= deadlineMs) {
      llmError = 'agent-deadline-exceeded';
      break;
    }
    steps = step + 1;
    let reply;
    try {
      reply = await llmCall(messages, toolSchemas);
    } catch (e) {
      llmError = String((e && e.message) || e).slice(0, 200);
      break;
    }

    const calls = reply && Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    if (calls.length === 0) {
      finalVerdict = parseStructuredVerdict(reply && reply.content);
      if (!finalVerdict && reply && reply.content) {
        finalVerdict = {
          severity: snapshot.health && snapshot.health.level === 'bad' ? 'critical' : 'warn',
          summary: String(reply.content).trim().slice(0, 300),
          rootCauses: [],
          recommendations: []
        };
      }
      break;
    }

    messages.push({
      role: 'assistant',
      content: (reply && reply.content) || '',
      tool_calls: calls
    });

    for (const tc of calls.slice(0, 4)) {
      if (nowFn() >= deadlineMs) break;
      const fnName = tc && tc.function && tc.function.name;
      const fnArgs = tc && tc.function && tc.function.arguments;
      const result = await activeHarness.invokeTool(fnName, fnArgs);
      messages.push({
        role: 'tool',
        tool_call_id: (tc && tc.id) || `call_${step}_${fnName}`,
        content: JSON.stringify(result).slice(0, 4000)
      });
    }
  }

  const trace = activeHarness.getTrace();
  if (!finalVerdict) {
    const fallback = buildDeterministicReport(snapshot, trace.probes);
    return {
      mode: llmError ? 'rule-fallback' : 'llm-truncated',
      ...fallback,
      llmError,
      actionsTaken: trace.actionsTaken,
      toolCalls: trace.toolCalls,
      issueUrl: trace.issueUrl,
      steps
    };
  }

  return {
    mode: 'llm',
    ...finalVerdict,
    actionsTaken: trace.actionsTaken,
    toolCalls: trace.toolCalls,
    issueUrl: trace.issueUrl,
    steps
  };
}

/**
 * 合并写入 meta__ops_agent 文档（最新报告 + 最近 10 条历史 + Issue 去重表）。
 */
function mergeAgentHistory(prevDoc, report, maxHistory = DEFAULT_MAX_HISTORY) {
  const prevHistory = prevDoc && Array.isArray(prevDoc.history) ? prevDoc.history : [];
  const prevIssues =
    prevDoc && prevDoc.issueHistory && typeof prevDoc.issueHistory === 'object'
      ? { ...prevDoc.issueHistory }
      : {};

  if (report && report.issueFingerprint && report.issueUrl) {
    prevIssues[report.issueFingerprint] = {
      at: report.at || Date.now(),
      url: report.issueUrl
    };
  }

  const issueKeys = Object.keys(prevIssues);
  if (issueKeys.length > 30) {
    issueKeys
      .sort((a, b) => (Number(prevIssues[b].at) || 0) - (Number(prevIssues[a].at) || 0))
      .slice(30)
      .forEach((k) => delete prevIssues[k]);
  }

  const compact = {
    at: report.at || Date.now(),
    trigger: report.trigger || 'manual',
    mode: report.mode || 'rule-fallback',
    severity: report.severity || 'ok',
    summary: String(report.summary || '').slice(0, 300),
    actionsTaken: Array.isArray(report.actionsTaken) ? report.actionsTaken.slice(0, 8) : [],
    issueUrl: report.issueUrl || ''
  };

  return {
    lastRunAt: compact.at,
    latest: {
      ...compact,
      rootCauses: Array.isArray(report.rootCauses) ? report.rootCauses.slice(0, 6) : [],
      recommendations: Array.isArray(report.recommendations) ? report.recommendations.slice(0, 6) : [],
      steps: Number(report.steps) || 0,
      llmError: report.llmError || ''
    },
    history: [compact, ...prevHistory].slice(0, maxHistory),
    issueHistory: prevIssues,
    updatedAt: compact.at
  };
}

module.exports = {
  SYSTEM_PROMPT,
  DEFAULT_MIN_RUN_INTERVAL_MS,
  DEFAULT_ISSUE_COOLDOWN_MS,
  DEFAULT_MAX_STEPS,
  shouldWakeAgent,
  routeEvent,
  canOpenGithubIssue,
  createOpsHarness,
  parseStructuredVerdict,
  buildDeterministicReport,
  runAgentLoop,
  mergeAgentHistory
};
