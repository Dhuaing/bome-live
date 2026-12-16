# AGENTS.md — AI 协作者手册（开播喊我 bome-live）

> 本文件是给 AI 代理（OpenCode / Claude / Copilot 等）和新人工程师的项目热启动手册。
> 每次踩到新坑请追加到「已知坑位」表格——这是项目的飞轮：踩坑一次，永久受益。

## 项目是什么

微信小程序「开播喊我」：追抖音主播直播，核心卖点是**电脑关机也能收到开播提醒**。

- 前端：Taro 4 + React，构建微信小程序（`dist-weapp`）
- 后端：微信云开发（免费环境）+ 云函数 + 定时触发器 + 订阅消息推送
- 本机脚本 `scripts/watch-live.js` 是旧架构（必须开机），已由云端接管，仅作备用

## 关键事实卡（改动前先读）

| 主题 | 事实 |
|---|---|
| 云环境 ID | `bome-livedongyailongwang-d91c6e8`（免费、文档型数据库） |
| appid | `wx47127cae29fda7e6`（project.config.json） |
| 订阅模板 | 「直播开播通知」公共模板，ID `N923NAse66knou-8SdrzLwYjQqtE5vVCoL3jqYn6aQo` |
| 模板字段 | 达人名称/直播间名称/开播时间/备注 → thing1/thing2/time3/thing4（**无 number 字段**） |
| 订阅模型 | 一次性订阅：用户每点一次「允许」= 1 条额度，推送 1 次消费 1 条 |
| 额度账本 | 微信无「查余额」API → 自建 `subsQuota` 集合（docId=openid）。攒：前端 accept→`notifyQuota(action:'earn')`；花：watchLive 推送成功→spend；43101→zero 归零校准。展示宁虚低不虚高（`_shared/quota-ledger.js`） |
| 收集集合 | `follows`（关注关系，`uniqueId`/`_openid`）、`watchState`（状态+心跳+指标；用户文档含 `sessionKey`/`roomTitle`/`lastPushAt`——同场合并窗的证据字段，坑 #8）、`subsQuota`（额度账本） |
| 触发器 | SCF timer `watch-live-timer`，cron `0 */1 * * * * *`（每分钟） |
| 巡检节奏 | 自适应：有主播在播→分钟级；全员离线/失败→按 `watch-config.json` 的 `pacing` 冷却跳轮，跳轮也会写 `meta__pacing`（= 定时器心跳） |

## 构建与部署 SOP（顺序敏感）

```powershell
# 前端构建：环境变量必须显式传，否则模板 ID/环境 ID 落默认值（坑 #5）
$env:TCB_ENV_ID = 'bome-livedongyailongwang-d91c6e8'
$env:SUBS_TEMPLATE_ID = 'N923NAse66knou-8SdrzLwYjQqtE5vVCoL3jqYn6aQo'
npm run build:weapp          # 内含 sync-cloud-shared.js 前置

# 云函数部署（共享代码已同步进各函数目录）：
& "C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat" cloud functions deploy `
  --env bome-livedongyailongwang-d91c6e8 `
  --names watchLive --project "D:\小程序" --remote-npm-install
# 输出末尾表格才是真相（PowerShell 报 exit 1 是噪音，别信）

# 改了 cloudfunctions/_shared/ 后必须先跑同步再部署：
node scripts/sync-cloud-shared.js

# 本机脚本退役/状态清零：
node scripts/watch-live.js --reset
```

部署后验证链路：调用 watchLive → 查 `watchState` 的 `meta__pacing.lastRoundAt` 是否推进（定时器心跳）。

## AI 自我维护 SOP（运行时自护 + 少量人工干预）

分层设计目标：**AI 自己发现 → 自己修复 → 只在『验收』和『授权』两点打扰人**。

### 自动层（无人值守持续生效）

| 机制 | 文档依据 | 自愈动作 |
|---|---|---|
| 巡检自适应（含连败指数退避） | `meta__pacing.failStreak` | 失败持续 → 冷却 ×2/×4/×8 自动放大到 30min；恢复 一轮即清零 |
| 心跳停摆自愈 | `meta__pacing.lastRoundAt` | `guardian` 云函数每天 08:00/20:00 自检，停摆 >20min → 补调一轮 watchLive |
| 无主关注隔离 | `meta__orphans` | 巡检自动跳过订阅、不产生脏状态档 |
| 额度账本校准 | `subsQuota`（43101→zero） | 账本永远向平台真实回答对齐 |
| 7×24 云端自愈运维 Agent | `meta__ops_agent` | 仅存在未办事故时由 `guardian` 唤醒（平时 0 Token）；支持 OpenAI 兼容协议 + 确定性规则兜底，自动探针复测/消警瞬时故障，高危按 24h 去重提 GitHub Issue |

值班脚本 `scripts/duty.js`（本机/AI 都能跑）：
1. `node scripts/duty.js` —— 手动/AI 值守：本地体检 + 读云端自检 → 写 `docs/运维日志/YYYY-MM-DD.md`
2. `--auto` —— 只提交日志，供计划任务调用
3. Windows 计划任务 `bome-duty`（每天 21:00）→ `scripts/duty-task.bat` → `duty.js --auto`

值班脚本的 CDP 读数坑（新踩 2026-11-05）：
- `tcbQueryRecords` 条件查询必须同时带 `mgoQuery`（JSON 字符串）+ `mgoLimit`，缺 mgoLimit 报 MissingParameter
- cdp-eval.js 返回值包了一层 `{type, value}`——读数在 `.value` 里，忘解包会把「读失败」报销成「无事故」
- 脚本已内置防失真：五份 meta__ 文档全空时按「读数不可用」降级，不假报平安

### AI 接手维护的标准动作（每次会话维护开场）

1. 读 `docs/运维日志/ 最新一篇` → 有没有待处理事故
2. `node scripts/doctor.js && npm test` → 本地有没有野火
3. 有 incidents → 按坑位表修复 → 部署 → 修复后把 `meta__incidents` 已办清单注释进运维日志
4. 无事 → 一句话回报「今日值班：无事故」，结束

### 开发者的少量干预点（唯一打扰面）

- 「验收」：修复涉及真人接收到推送（额度/模板内容变化）→ AI 修复后请你真机确认一次
- 「授权」：动权限配置、删用户数据、换云环境类不可逆动作 → AI 必须先问你
- 其余（修 bug/部署/写代码/查指标）AI 全自动，无需等待

## 已知坑位表（飞轮核心，按踩坑时间倒序追加）

| # | 坑 | 症状 | 解法/要点 |
|---|---|---|---|
| 40 | **`waitUntil` 锚定结束时刻叠加整分钟冷却＝每次多跳 1 分钟（2 分变 3 分、1 分变 2 分）** | `watchLive` 每分钟整点触发，巡检耗时 ~4s（`15:00:04` 结束），旧代码写 `waitUntil = Date.now() + cooldown * 60000`：`idleMinutes=2` 写出 `15:02:04` 把 `15:02:00` 再次跳过变成 3 分钟；`activeMinutes=1` 写出 `15:01:04` 把 `15:01:00` 跳过变成 2 分钟，导致开播通知常态晚 2–3 分钟 | `_shared/pacing.js` 新增 `computeWaitUntil(roundStartedAt, cooldownMinutes)`：`<=1` 分钟直接写 `0`（永不跳过下一分钟）；`>1` 分钟锚定 `roundStartedAt` 并预扣 15 秒 cron 抖动裕量。同时抽取 `_shared/douyin-ssr.js` 供 `watchLive` 进程内直连 + 30min 单飞 `ttwid` 缓存，在 1 分钟触发内跑 28 秒双扫（平均延迟 ~15s、云函数调用量反降 ~75%） |
| 39 | **冷启动 `usePolling` 空列表误触发＝首页 60 秒假离线** | 冷启动时 `follows` 异步尚未返回，`uniqueIdsKey === ''`，`usePolling` 首轮空跑完成后进入 60s 计时；随后 `follows` 拉回但 `taskRef` 变化不会重触轮询，导致在播主播在首页卡死显示「未开播」整整 1 分钟（订阅页因较晚进入反而正常） | `useFollowsWithStatus` 传 `enabled: uniqueIdsKey !== ''` 与 `refreshKey: `${uniqueIdsKey}#${refreshKey}``，并在 `usePolling` 内增加 `pendingRerunRef` 尾随合并机制，确保 `inFlight` 期间的显式刷新/关注变更不被静默丢弃；取关最后一位主播时清空状态快照 |
| 38 | **微信小程序 `<image>` 不渲染 `data:image/svg+xml` 内联 URI＝全站图标隐身** | 微信开发者工具与真机 `<wx-image>` 会直接忽略 SVG data URI（且不报错），导致铃铛、`+`、返回箭头、右箭头等所有线性图标一片空白 | `src/components/Icon/index.tsx` 改用 `<View>` + CSS `backgroundImage: url("...")`、`background-size: contain` 渲染 SVG data URI；同时 `iconDataUri()` 转义 `(` / `)` 为 `%28` / `%29`，`scripts/icon.test.js` 锁死全量图标不含破坏 CSS `url()` 的字符 |
| 37 | **同一份代码被建成两套提交链＝默认分支永久落后** | 远端 `master` 根是 11-05 的孤儿提交 `6dbbf89`（作者 Dhuaing），本地根是 10-27 的 `5f678f6`；两边无共同祖先，`git push` 非快进被拒。远端 tip tree 与本地 12-01 `2eeb117` 完全相同 → 内容一样、哈希全不同。默认分支因此停在 12-01，缺 22 个提交 | 以本地链为主线，先建 `archive/remote-master` 指向旧 tip 再 `git push --force origin master`，`main` 一并 force 到同一提交，`git branch -u origin/master` 设 upstream；回滚 `PATCH /git/refs/heads/master {sha: 旧tip, force:true}`。不要再对未备份的 master 强推（配合坑位 #36） |
| 36 | **`api-push.js` 默认 force master＝自动化随时改写默认分支历史** | 脚本写死 `/git/refs/heads/master` 且 `force: true`，无参数也能跑；两条本地/远端历史本已无共同祖先，再跑一次会生成第三套哈希并抹掉远端提交记录 | 改为必须显式 `--branch`、默认拒绝 master（要 `--allow-master`）、默认只快进（要 `--force` 才强推）、目标分支必须已存在；`scripts/api-push.test.js` 锁住 fail-closed 行为 |
| 35 | **内部事故只写不送＝链路断了没人知道** | 额度记账失败只有用户 toast + 云函数日志；唯一消费者 duty 的定时任务在搬库后仍指向 `D:\小程序\scripts\duty-task.bat`（12-01 21:00 起失败），且夜间云端读数依赖 IDE CDP，实际经常降级 | 额度失败写 `meta__incidents`（`quota-earn-fail`，24h 去重、openid 脱敏、2s 超时、best-effort）；duty 报告单独拎出额度异常行；修 `duty-task.bat` 与计划任务路径；前端 earn 失败补 `reportClientError` 兜底函数调用级失败 |
| 34 | **错误码优先取值＝重复键误判成真失败，老用户额度永久不再增长** | `isDupKeyError` 写成 `e.errCode !== undefined ? e.errCode : e.errMsg`；云开发 add 冲突的真实形状是 `errCode:-502001`（通用失败）+ `errMsg` 含 `E11000 duplicate key`。取错分支后永远匹配不到 duplicate，账本已存在的用户每次 `earn` 都被当失败抛出，前端提示「额度同步暂未完成」，`totalEarned` 冻住（2026-11-17 引入，12-02 用户报告才发现） | 最终判据不看错误文案，改行为验证：add 失败后对该 `_id` 原子 update，命中 1 行=文档确实存在（并发首建/已存在）→ 照常记账；命中 0 行=真不存在→抛原始错误；events 幂等占位同样改成 add 失败后查档是否存在。新增删除 `isDupKeyError`。单测覆盖：真实 -502001 形状→inc、集合不存在→抛错、文案不含重复键但文档存在→必须 +1、文案写 `already exists` 但文档不存在→必须抛错 |
| 33 | **判定审计只记状态转场＝「为什么没推」永远不可复盘** | 审计条件 `!prev || notify || prev.status !== currentStatus` 会漏掉 living→living 且 notify=false 的两类关键判定：`living-same-session-merge`（create_time 漂移 5~90min、标题相同）与 `living-time-missing`（开播时间缺失）；抖音数据波动时无法证明「该推没推 / 不该推没推」 | 抽 `_shared/watch-rules.js` 的 `shouldAuditDecision`：首见/推送/状态转场必记，另记 `living-same-session-merge` 与 `living-time-missing`；`living-time-noise` 不记防刷屏。同时落 `meta__audit`（最近 100 条，无 openid），验收不依赖 CLS 保留期。单测钉住四类条件 |
| 32 | **故障告警借用开播模板＝冒充开播通知 + 烧掉真实提醒额度** | 日常触发：关注的主播改抖音号/注销/被封 → `getStreamerStatus` 拿不到 roomInfo 抛错 → watchLive 连续 3 轮记失败 → 回退主模板发订阅消息。用户收到一条「开播查询异常」，模板字段却是达人/直播间/开播时间，观感就是开播通知；且额度是模板级全局池，会挤掉真实开播提醒。| 失败只写 `meta__incidents`（`stream-fail:<uniqueId>`，1h 去重）+ 云函数日志；健康摘要/值班脚本消费。订阅消息通道只服务真实开播。移除 `notify-data` 的 alert 构造器、`watch-config` 的 `alertTemplateId/alertKeys`，并在单测里守卫它们不得回归 |
| 31 | **ErrorBoundary 重试无上限＝确定性错误无限复崩** | `handleRetry` 只清 `hasError`；同一渲染错误会立刻再次触发，用户点「重试」后错误页闪一下又回来 | 状态加 `retryCount` + `MAX_RETRIES=2`；达到上限收起重试按钮、只留「回首页」；回首页同时重置计数 |
| 30 | **状态合并只有「沿用」没有「过期」＝弱网修复变成长期假在播** | 第一批为防假离线保留了上一轮状态，但主播持续查询失败时会一直显示「正在直播」，比假离线更误导 | `src/hooks/statusMapMerge.ts`：`statuses` 与 `lastGoodAt` 放同一快照；5 分钟窗口内沿用、超窗丢弃、已取关清理；纯函数单测钉边界 |
| 29 | **持续性异常每天刷新事故档＝把 50 条上限刷满** | guardian 每天两次，`round-truncated` 等问题每次都写一条，几天就把真事故挤掉 | 事故支持 `dedupeMs`：同类型、未办、窗口内不重复追加（`_shared/incidents.js`），`dedupeMs` 本身不落库；`round-truncated` 按 24h 去重 |
| 28 | **CI 跑在废弃 Node 上＝annotation 噪音 + 未来红灯** | GitHub Actions 提示 `actions/checkout@v4`/`setup-node@v4` 目标 Node 20 已弃用、被强制跑在 Node 24；两条 workflow 的 `node-version` 还分别是 20/22 | 两条流水线统一 Node 22，actions 升到 `checkout@v5` / `setup-node@v5`；仓库加 `.nvmrc`（22）与 `engines.node >=20`，本地/CI 同版本 |
| 27 | **前端纯逻辑因「没有测试框架」长期零覆盖** | 合并排序、时间格式化、额度文案都是纯函数，却因 `src` 是 TS、测试只跑 `scripts/*.test.js` 而没有任何测试；`npm test` 绿灯不代表前端逻辑正确 | 用仓库已有 `ts-node/register/transpile-only` 在 `node --test` 里直接 require `src` 纯模块（只测 type-only import 的模块，不加载 React/Taro）。新增 `scripts/frontend-logic.test.js` 12 个用例 |
| 26 | **构建环境默认值＝静默连错环境** | `config/index.ts` 曾硬编码 `bome-app-*` 旧环境；忘传 `TCB_ENV_ID` 时构建「成功」但产物连到废弃库，只有 doctor 事后才发现 | 构建期强制 `TCB_ENV_ID`：缺失直接抛错（`config/index.ts`）；`src/constants/cloud.ts` 不再给默认值。无 env 的 `npm run build:weapp` 必须失败，CI 显式传 env |
| 25 | **巡检串行 + 无轮级预算＝主播一多必超时** | 单轮逐个查主播、逐个推订阅者，主播数增长后超过 60s 函数超时，实例被硬杀 → 锁过期、状态不落、推送丢失 | `_shared/concurrency.js`：`mapLimit` 限并发 4、`withTimeout` 给单查询 15s 硬超时；`ROUND_BUDGET_MS=35s`，到点剩余主播计入 `skippedStreamers` 下一轮续扫；`meta__metrics` 新增 skippedStreamers，pacing mode=`deadline-truncated` |
| 24 | **后端长期不在 lint 范围内＝真 bug 藏了半年** | `.eslintrc` 的 `ignorePatterns` 含 `*.js`，lint 脚本只跑 `src`；`guardian.recordIncident` 的 `patch` 在 catch 里越界（ReferenceError 被内层 catch 吞掉，事故重试写入一直静默失败） | lint 扩到 `src config cloudfunctions scripts`；去掉 `*.js` ignore，仅忽略各函数 `_shared` 副本；JS override 用 `sourceType:'script'`。扩面当天即抓出 guardian 越界并修复 |
| 23 | **云函数查询无用户级限流＝可枚举 uniqueId 刷调用/触发抖音风控** | `getStreamerStatus` 接受任意 uniqueId，每次触发两次外网抓取；同一用户可绕过前端缓存直接调用，刷云调用量并把出口 IP 打进抖音风控 | `_shared/rate-limit.js` 滑动窗口：单用户 240/min、单实例 600/min；无 OPENID 的服务端调用（watchLive）放行不计数；超限返回 code -1，由前端沿用旧状态 |
| 22 | **前端状态表整表替换＝一次弱网把在播主播演成「未开播」** | `fetchStatuses` 只返回查询成功的主播；`useStatusMap` 若 `setStatuses(整表)`，失败项会从状态表消失，`mergeStreamer` 回落 `status:'offline'`，卡片从「正在直播」闪回「暂未开播」，首页主打卡片也会跳走 | `setStatuses` 改增量合并 + 按当前关注集合裁剪：`fresh[id] || prev[id]`，失败项沿用上一轮；已取关的 id 清掉防累积。状态「未知」时保留旧值，而不是伪造离线 |
| 21 | **告警模板留空/字段错配＝故障告警静默失效**（**已被 #32 推翻**） | `alertTemplateId:""` 时 `sendSubs` 直接返回 `CONFIG`，README 宣称的「连续失败 ≥3 轮告警」从未发出；直接复用主模板又会因 `alertKeys`（thing1/time2）与主模板字段（thing1/thing2/time3/thing4）错配报 47003 | 当时用 `buildAlertDataWithFallback` 回退主模板——这个方向本身是错的（见 #32）。现在故障只写 `meta__incidents`，不再走订阅消息通道 |
| 20 | **未知 room.status 静默归一成 offline＝抖音改版时全站静默失效** | 旧逻辑 `room.status === 2` 判直播，其余全是 offline；抖音换状态码后查询全部「成功」、全员离线、失败计数不涨、告警不响——比解析抛错更危险 | `_shared/douyin.js` 的 `classifyRoomStatus` 只认 2（living）/4（offline），未知值/缺失值一律抛错，交给 watchLive 的失败计数→告警链路暴露。单测 scripts/douyin-status.test.js |
| 19 | **把 undefined 当 false 判失败＝更新路径被误报成「超出上限」** | `toggleFollow` 的 `follow()` 更新已有记录时 `return`（undefined），主流程 `if (!ok)` 把它当成「每个用户最多关注 50 个主播」返回 code -1；换设备/本地状态过期时用户看到误导性错误 | 三态返回值的主流程必须用 `=== false` 判失败；`follow()` 更新分支显式 `return true`。凡是「成功但不新建」的分支，都要显式返回成功值 |
| 18 | **watchState 读失败被当成「文档不存在」＝假自愈/绕冷却/假健康** | `doc().get()` 对不存在的文档抛错，与网络抖动、权限错误共用一条 catch；旧代码一律 `return null`。后果：节奏档读不通→当成没冷却→每轮全量巡检白烧调用；守护档读不通→当成「guardian 从未运行」→触发假自愈；健康摘要读不通→伪造 🔴「巡检从未运行」；`putStateDoc` 还会走 add 撞 `_id` 冲突，把数据库故障伪装成写成功 | 统一走 `_shared/state-doc.js` 的 `readDocOrNull`：**只有 `-502005`/not exists 判 null，其余一律抛错**，由调用方决定跳轮/退避/报错。watchLive 的轮锁与节奏档、guardian 的心跳档、metaReader 的 `mode:'health'` 全部改用它；健康摘要读失败返回 `code:-1`（前端显示「状态未知」），不再编造停摆。无主关注档案只存前 20 个样本 + `sampled`，防单文档膨胀 |
| 17 | **定时任务没有「守护者的守护者」＝静默死亡** | guardian 的定时触发器 2026-11-05 丢失，直到 11-23 才被发现——整整 18 天没有任何人/机制知道守护者已死。根因：出事后它只往 `meta__incidents` 写一条，而**没人会主动去看数据库**；CLI 重部署也不会恢复 `config.json` 里的 `triggers`/`timeout` | ① 让每分钟都在跑的 watchLive 顺手看守 guardian（`_shared/watchdog.js` 纯决策 + `meta__watchdog` 档案）：超过 26h 没自检就补跑，补跑失败冷却 6h 防刷量；**先写 lastHealAt 再调用**，否则 guardian 反向补跑 watchLive 会递归互调；② 健康度汇总 `metaReader({mode:'health'})`（level/心跳年龄/守护者年龄/连败/事故数），前端「我的」页有徽标，用户和 AI 都看得见；③ 云函数 `config.json` 只是声明，真实配置必须用 cloudApi 设（见坑 #2） |
| 16 | **账本/轮锁的并发三坑：读失败≠不存在、条件更新做不了 CAS、写-推时序丢推送** | ① 账本 read→apply→write 三步非原子，并发 earn/spend 交错丢事件（丢 spend=虚高，用户白等推送）；读失败被当「不存在」→ 瞬时抖动用空账本覆盖真实账本；② watchLive 双轮并发（定时器 + guardian healWatch 补调）双推送双扣额度；「lockUntil<now 条件更新」抢锁时两个并发实例都能成功——条件更新没有 CAS；③ 状态先写+推送后发，实例中途被杀→推送永久丢失 | ① 账本全部改数据库端原子 op：earn=add 首档冲突退 inc、spend=`where quota>0` 条件 inc（扣不到负）、zero=无条件写 0；读失败（非 not-exists）一律抛错；earn 加 requestId 幂等（subsQuotaEvents 占位，`_id=openid__requestId`）；② 轮锁用 **旧值当条件做 CAS**（`where lockUntil=旧值` update，后写者对已改文档求值必失配），无档用 add 占位，LOCK_MS=5min 过期兜底 + finally 带 token 释放；③ 推送改「先发后按结果写」：瞬时失败不落状态→下轮按旧 prev 重判自动重试（at-least-once）；43101/配置错误落 next 防重试风暴。fake-db 单测钉语义（scripts/quota-ledger.test.js） |
| 15 | **Git Data API 重放的两个隐形坑：删除静默丢失 + 中间提交 CI 漏跑** | Tree API `base_tree` 是**叠加**语义——重放带删文件的提交时省略条目≠删除，远端 5 个 H5 文件残留但其余全对（tree sha 对不上才暴露）；API PATCH ref 逐提交重放时中间提交永远不成为 head → 按 paths 过滤的 workflow（weapp-build-smoke）对它们一次都不跑，绿灯是假象 | 删除必须显式提交 `{path, mode:'100644', type:'blob', sha:null}` 条目；重放后**逐提交校验 tree sha 与本地一致**（不一致立即中止，api-push.js 已内置）；paths 过滤的工作流加 `workflow_dispatch`，API 推送后手动 dispatch 补跑；远端头被坏重放污染时锚点改为「远端近 30 提交 tree 集合 ∩ 本地链」找最深匹配 + force 更新 ref |
| 14 | **删端不只删代码，还要拆 CI/文档/探针的整条链** | 删 H5 端：src 分支、config h5 段、serve-h5.js 都清了，但 ci.yml 的质量门 5/6（build:h5 + serve:h5&探针）还在跑会直接红；security-probe/http-body/security 三个只被 H5 链用的脚本成了孤儿；README/AGENTS/tsconfig/.gitignore/measure-complexity IGNORE 里全是 dist-h5 残留 | 删端按依赖反查：`grep serve-h5\|test:security\|dist-h5` 全仓（含 .github、tsconfig exclude、eslint ignorePatterns、.gitignore）；`npm uninstall <dep>` 更新 lock（不能只手改 package.json）；文档里的架构图/质量门清单要同步，历史文档（.trae/报告）留原样不追改 |
| 13 | **计划任务脚本的编码/行尾双杀 + 临时目录依赖会被清理** | duty-task.bat 是 UTF-8+LF：cmd 按 GBK 解析 → `cd /d D:\小程序` 中文路径乱码失败 → 连续 6 晚 exit 1 无日志（LF 还让 `@echo off`/`rem` 全失效，每行被当命令跑）；CDP 助手放 %TEMP% 被系统周期清理 → duty 云端读数静默降级 | bat 必须 **ANSI(GBK) 编码 + CRLF 行尾**（注释用英文更稳）；仓库内脚本依赖（cdp-eval.js）**收进 repo**，不落 %TEMP%；新增云函数目录记得加入 sync-cloud-shared.js 的 FUNCTIONS 名单（否则 doctor 漂移告警硬性失败）；部署走 `--no-proxy-server` 启动的 IDE（IDE 缓存死代理 127.0.0.1:7890 会 ECONNRESET） |
| 12 | **生成物手改 + CI 红灯没人看，两个洞一起漏** | 手改 `_shared/follow-record.js` 加 helper（未进生成器）→ check:rules 一跑重新生成即洗掉；更早 11-6 起 CI quality-gates 两跑 failure 无人察觉 | 铁律：**一切改动走生成器**（generate-follow-rules.js 模板），改规则源→gen:rules→提交；CI 红灯是「有事故未处理」信号，**每次推后必看 Actions 结果**（可从 `/commits/master/check-runs` API 查）。绿灯验证方法：`npm run check:rules` 退出 0 |
| 11 | **`git ls-tree` 默认把非 ASCII 路径转义成带引号坏名** | GitHub API 推送脚本直接拿 ls-tree 输出当路径 → 远端 13 个中文文档路径变成 `"docs/\345\274\200..."`（引号+八进制转义全进了真实文件名） | `git ls-tree -r -z`（NUL 分隔不转义）且用二进制读出再按 UTF-8 解析；`Temp\opencode\api-push.js` 已修。远端树可用 `GET /git/trees/master?recursive=1` 数 `path -match '["\\]'` 条目终检（盘点应为 0） |
| 10 | **CDP 管理端 `tcbUpdateItem` 的 `mgoUpdate` 是整文档替换，不是 $set patch** | 运维迁移只补一个字段（`mgoUpdate:{_openid}`）→ 其余字段（uniqueId/name/status）被整个洗掉，巡检 streamers 数骤降 | 云函数内 `doc().update({data:patch})` 才是增量语义；CDP 管理端更新必须**先读全文档→拼完整替换体→再写**（坑 #6 的姊妹教训，管理端更凶）；恢复验证以 `meta__metrics.streamers/records` 计数为终检证据 |
| 9 | **add 依赖 SDK 自动注入 `_openid`，部分调用上下文会失效** | 新端点添加的关注落库后 `_openid` 字段整个缺失 → 该用户自己都查不到这条关注，巡检端还为 `undefined__*` 白跑状态档 | 写库方必须**显式**带 `_openid`（云函数用 `getWXContext().OPENID`），与读取端显式 `where` 对称；别赌 wx-server-sdk 自动注入。历史坑 #1 的姊妹教训 |
| 8 | **抖音 create_time 推流重连漂移 → 同场双推送** | 同标题连收两条推送（开播时间 15:00/15:43，间隔 43min），白烧用户订阅额度 | 合并窗解决：`SESSION_MERGE_MS`=90min，`living→living` 漂移≤窗且标题不变→同场静默更新 sessionKey；`offline→living` 回看 `lastPushAt`（掉线秒重开离线轮观察不到）。代价：90min 内同标题真重开不推（可接受，见 `_shared/watch-rules.js`） |
| 7 | **SCF 容器是 UTC** | 订阅消息开播时间显示 06:59，实际北京 14:59 | `formatTime` 一律 +8h 后用 `getUTC*` 渲染（见 `_shared/notify-data.js`）；**本地 Win 是 +8 看不出这坑**，凡时间渲染必须钉住时区测试。**测试自身也会踩**：`new Date(y,m,d,h)` 按宿主机时区构造，Windows 绿、CI 的 UTC 容器炸——测试里构造绝对时刻必须用 `Date.UTC()` 或带偏移的 `Date.parse`（本地复现法：`$env:TZ='UTC'; npm test`） |
| 6 | **`doc().update()` 对不存在文档是静默空操作** | 首轮巡检「成功」但 watchState 永远 0 条 | 不能靠「update 失败再 add」建文档；`putStateDoc` 先读后写 + add 兜底 + 并发竞态回退 update |
| 5 | **构建环境变量必须显式传** | 产物里模板 ID/环境 ID 为空或旧默认值 → 订阅按钮消失/连错环境 | build 前设 `TCB_ENV_ID` + `SUBS_TEMPLATE_ID`；`scripts/doctor.js` 可验 |
| 4 | **React 子组件 effect 先于父组件执行** | `wx.cloud.init` 写在 App 的 useEffect → store 首拉报「please call wx.cloud.init first」且被吞，关注列表空白 | init 提到模块加载期；`services/cloud.ts` 有 ensureCloudInit 兜底 |
| 3 | **`scfGetFunctionLogs` 对微信环境永远空** | 用它验证定时器是否触发→假阴性 | 查 `watchState` 心跳文档/指标文档；`tcbGetFunctionLogs`/`tcbSearchClsLog` 需开日志服务 |
| 2 | **IDE CLI/HTTP 通道做不到云 API 配置**（触发器、超时） | CLI 路由表无这些端点；`cli cloud functions deploy` 也不会应用函数目录 `config.json` 的 `timeout`（2026-11-26 实测：重部署后服务端原 60s 会保留，但这是「保留旧配置」不是「应用 config.json」，新函数/被重置时仍会是默认 3s） | IDE 带 `--remote-debugging-port=9223` 启动 → CDP 驱动 cloudconsolev1 webview 里的 `window.cloudApi`（小驼峰参数：functionName/namespace/timeout/region）；**每次 deploy 后用 `cli cloud functions info` 复核 timeout**；完整配方见「CDP 驱动 IDE」一节 |
| 1 | **微信数据库权限模型** | 客户端查询只见自己的文档（`_openid` 过滤）；服务端 read 全量 | 巡检函数刻意不按 openid 过滤；写库方（toggleFollow）责任带 `_openid` |

## CDP 驱动 IDE（调试端口手法）

IDE 须带调试端口启动（正常 IDE 没开端口时，先 `cli.bat quit` 再带端口重启）：

```powershell
Start-Process -FilePath "C:\Program Files (x86)\Tencent\微信web开发者工具\微信开发者工具.exe" -ArgumentList @("--remote-debugging-port=9223")
& `...cli.bat` open --project "D:\小程序"
```

- 目标列表：`http://127.0.0.1:9223/json`
- 求值助手：`node scripts/cdp-eval.js "<url子串>" "<base64表达式>"`（simulator-app-session=小程序逻辑层，wx 可用；cloudconsolev1=云控制台 webview，cloudApi 可用）
- 云控制台 webview 平时**不存在**，要先点主窗口顶栏云图标（`i.ui-icon-cloud-develop`，约 927,17）才会出现 `CloudBase Console` target
- IDE 会闪退/被关——CDP 失联先查进程与端口，重启即可
- **云控制台 webview 卡死**时：`cdp-raw.js ... Page.reload` 重载后恢复

### 云函数超时 / 触发器（CLI 做不到，坑 #2 的正解）

```js
// 超时：先 GetFunction 取 runtime/memorySize，再 UpdateFunctionConfiguration
await cloudApi.scfGetFunctionInfo({ functionName:'guardian', region:'ap-shanghai', namespace: ENV })
await cloudApi.scfUpdateFunctionInfo({ functionName:'guardian', region:'ap-shanghai', namespace: ENV, runtime:'Nodejs16.13', memorySize:256, timeout:60 })

// 触发器：cron 是 7 段（秒 分 时 日 月 周 年）
await cloudApi.scfBatchCreateTrigger({ region:'ap-shanghai', namespace: ENV, functionName:'guardian',
  triggers:[{ triggerName:'guardian-daily-check', type:'timer', triggerDesc:'0 0 8,20 * * * *' }] })
```

- `ENV` = `bome-livedongyailongwang-d91c6e8`，region = `ap-shanghai`
- **触发器的 name 必须与函数目录 `config.json` 里的 `triggers[].name` 一字不差**，否则云上与仓库漂移，下次「上传触发器」会建出第二个同名 cron 的定时器（重复执行）
- 删除触发器：`cloudApi.tcbCommonServiceAPI` 走 SCF `DeleteTrigger` 会报 `Region` 参数不识别（TCB 会自己注入），实际用控制台「函数详情 → 定时触发器 → 删除」
- 验证：控制台页面 `#/scf/manage-version?functionName=<fn>` 点「函数详情」，能看到超时时间与触发器列表；一次真实触发仍以 `meta__guardian.at` 推进为证据

## 边界与禁区（防 AI 误伤）

1. **不真发推送/不动配额**：订阅额度是用户的资产；除非为验收且用户同意，不通过 openapi.send 消耗额度
2. **不删 follows/watchState 用户数据**（探针文档自建自删，用完即清）
3. **debugProbe 类临时云函数**：删除云函数用 `cloudApi.scfDeleteFunction`，本地目录同步删除，不留垃圾
4. **部署验证只看输出表格**，不看 exit code；`--remote-npm-install` 函数创建中（Creating 状态）等 20s 重试
5. 修改权限/环境配置必须跟用户确认——直接影响线上可用性

## 常用诊断

```powershell
npm test                        # node --test scripts/*.test.js（云函数 + 前端纯逻辑）
node scripts/doctor.js          # 配置/同步/产物/环境 一键体检（AI 热启动先跑这个）
npm run typecheck && npm run lint
```

云侧（IDE CDP 可用时，cloudconsolev1 webview）：
- `cloudApi.tcbCountRecords/tcbQueryRecords({envId, tableName, mgoQuery})` 查集合（**注意 `tcbQueryRecords`/`tcbDeleteItem` 不接受 `region` 参数**，传了报 `UnknownParameter`；`mgoLimit` 必填）
- `cloudApi.scfGetFunctionInfo({functionName:'watchLive', namespace:'bome-livedongyailongwang-d91c6e8'})`
- 心跳证据：`watchState` 的 `meta__pacing.lastRoundAt`（每轮必写，含跳轮）
- 健康度一句话：`metaReader({mode:'health'})` → `{level:'ok|warn|bad', reasons[], heartbeatAgeMin, guardianAgeMin, lastHealOk}`
- 守护者补跑档案：`meta__watchdog`（`lastHealReason`/`lastHealOk`/`lastHealError`）
- 运维 Agent 档案：`meta__ops_agent`（`latest` + 最近 10 次 `history` + 24h `issueHistory` 去重表）。云端环境变量（全部可选）：`OPS_AGENT_BASE_URL`（默认 `https://api.deepseek.com/v1`）、`OPS_AGENT_API_KEY`、`OPS_AGENT_MODEL`（默认 `deepseek-chat`）、`OPS_AGENT_GITHUB_TOKEN`、`OPS_AGENT_GITHUB_REPO`（默认 `Dhuaing/bome-live`）、`OPS_AGENT_WEBHOOK_URL`、`ADMIN_OPENIDS`
- 前端异常上报：`guardian({action:'clientError', kind, message, stack, page})` → `cerr__<openid>`（60s/用户节流，累计 3 条自动补一条 `meta__incidents`）
- 环境资源总览（判「日志/备份是否真开」的唯一可信源）：
  `cloudApi.tcbGetEnvironments({})` → `envList[0]` 里的
  `logServices[0].period`（云函数日志保留天数，**有值即已开启**，个人版默认 7 天免费）
  `databases[0].instanceId`（形如 `tnt-9lytqnvps`，**不是 envId**）
- 备份是否真在跑：`cloudApi.flexdbDescribeRestoreTime({instanceId})` → `restoreTimeRanges`（可回档范围）+ `restoreTimes`（每日备份点）。
  **注意 `flexdbDescribeRestoreTime` 不接受 `region`**，`instanceId` 传 envId 会报 `InvalidParameter`
- 控制台「概览」的待办提醒**不可全信**：曾长期显示「启用数据备份与回档」，而 API 与 数据库回档 页都证明备份每日在跑（11-16 起）。核对以 `tcbGetEnvironments` + `flexdbDescribeRestoreTime` 为准

mp 后台（外部 Chrome 开 `--remote-debugging-port=9222` 时）：
- `scripts/cdp-eval.js` 支持 `CDP_PORT` 环境变量（默认 9223 开发者工具，9222 公众号后台）
- 提审会**复用上次表单值秒提**：同一版本提审过（含撤回）就直接带旧文案提交，不给编辑机会。
  改描述须直开 `/wxamp/wadevelopcode/get_class?action=get_class&token=…&openid=…&user_name=…`，
  textarea 要用 `HTMLTextAreaElement.prototype.value` 的原生 setter + `input` 事件（React 受控），
  以字数计数器（如 `151/200`）变化为准；提交按钮是 `a.btn_primary`
- 带错文案已提交：审核版本右侧 `∨` → 撤回审核 → 确认（未进入审核系统时撤回无副作用）。**确认按钮用 `element.click()`，CDP 坐标点击在该弹窗上不生效**
- 「介绍」「用户隐私保护指引」的编辑入口都会跳 `wxverifyAudit`（需扫码微信验证）
- 名称/认证结果看 `/wxamp/basicprofile/index`（名称在页首「小程序名称」）
