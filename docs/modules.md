# 模块清单

`src/` 目录包含 27 个 TypeScript 模块，按职责划分为 6 个域。所有模块间的依赖为严格有向无环图（0 循环依赖）。

## 1. 入口、配置与基础设施

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/cli.ts](../src/cli.ts) | CLI 可执行入口，解析 `setup`、`serve`、`pair-code`、`status`、`doctor`、`review`、`service` 子命令与退出码 | 可执行入口（无导出） |
| [src/config.ts](../src/config.ts) | 加载并校验 `config.json`，通过 `O_NOFOLLOW` 与权限/大小检查安全读取凭据文件，防护 `contextWindowOverrides` 原型污染 | `ConfigError`, `Config`, `readSecret`, `loadConfig` |
| [src/types.ts](../src/types.ts) | 定义全仓共享领域类型、端口接口（`T3Port`、`FeishuPort`）与错误分类 | `ThreadSnapshot`, `ChatMessage`, `CotDocument`, `QueueRun`, `Subagent`, `SubagentActivity`, `UncertainWriteError`, `FeishuRateLimitError`, `CotRejectedError`, `RetryableCotError` 等 |
| [src/lock.ts](../src/lock.ts) | 在 Linux 上通过 `flock` 对 `<stateDirectory>/bridge.lock` 加排他非阻塞锁，冲突时返回退出码 `73` | `runLocked` |
| [src/notifications.ts](../src/notifications.ts) | 解析 `/notify at` 子命令（含 `reset`）、校验 IANA 时区、格式化分级作用域提醒状态、按「话题 > 群聊 > 全局」归并历史策略时间线并判定是否抑制 `@` 提醒 | `DEFAULT_NOTIFICATION_TIMEZONE`, `NOTIFY_HELP`, `validateNotificationTimezone`, `applyNotificationCommand`, `isNotificationResetCommand`, `notificationScopeKey`, `notificationScopeChain`, `mergeNotificationHistory`, `notificationStatus`, `suppressQueuedNotification` |
| [src/html-screenshot.ts](../src/html-screenshot.ts) | 探测本机 Chromium/Chrome，启动临时 `127.0.0.1` 单文件 HTTP 服务与无外网 CSP 沙箱，将 HTML 渲染为 PNG（并发上限 2、超时强杀进程组） | `findChromiumBinary`, `HtmlScreenshotOptions`, `renderHtmlToPng` |

## 2. Bridge 编排与业务处理

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/bridge.ts](../src/bridge.ts) | 顶层协调器：启动协议检查与告警、配对鉴权、事件驱动增量与全量调度、`sync()` 编排、`stageBody()` 分页缓存与两阶段 `flush()` | `Bridge`, `decisionLabel`（re-export） |
| [src/bridge-actions.ts](../src/bridge-actions.ts) | 处理全部飞书斜杠命令、普通用户输入转发、新建会话表单、审批/问答/队列点击回调与持久写操作恢复 | `ActionContext`, `decisionLabel`, `handleMessage`, `handleClick` |
| [src/session-routing.ts](../src/session-routing.ts) | 会话范围白名单校验、自动发现主会话与桌面侧聊、共享建群幂等状态机 `ensureManagedGroup`、统一侧聊/子 Agent 父子路由、话题激活、只读子线程进展穿透与按 `runId`（单卡最多 8 项）分轮看板同步 | `SessionRoutingContext`, `managedGroupName`, `allowed`, `allowedBinding`, `topicRoute`, `recordSideChatRoute`, `parentBindingId`, `activateTopic`, `ensureManagedGroup`, `discover`, `discoverDesktopSides`, `enrichSubagents`, `syncSubagents` |
| [src/reply-footer.ts](../src/reply-footer.ts) | 构建并持久化两行回复底栏（上下文覆盖、缓存命中/写缓存态、TTFT、tok/s、总耗时、额度倒计时），计算 steer 归属并在发送前执行 `@` 免打扰剥离 | `ReplyMetadata`, `ReplyFooter`, `ReplyFooterContext`, `steeredReplies`, `replyFooter`, `pendingReplyMention`, `applyReplyNotification` |
| [src/media-sync.ts](../src/media-sync.ts) | 同步入站附件至 T3、出站附件与视觉预览（含 `realpathSync` 路径白名单校验和 HTML 截图降级）以及溢出全文 `T3-完整正文.md` 上传 | `MediaSyncContext`, `SyncedMessageMedia`, `uploadIncomingResources`, `syncMessageMedia`, `fullBodyFile` |

## 3. T3 客户端与领域投影

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/t3.ts](../src/t3.ts) | T3 Code HTTP/WebSocket RPC 客户端，负责协议 2 探测、票据鉴权、心跳重连、订阅管理与滞后重拉节流、只读子线程活动按需拉取（不占 WS 订阅）、Provider 目录/额度缓存及写命令与附件传输 | `T3Client` |
| [src/t3-projection-cache.ts](../src/t3-projection-cache.ts) | 维护 64 条目 LRU 的 `#watchedThreads`/`#projections`/`#history` 缓存、WS 增量事件合并与断连/回滚/乱序失效 | `ThreadHistory`, `ProjectionCache` |
| [src/t3-projection.ts](../src/t3-projection.ts) | 将原始投影与历史数据规范化为 `ThreadSnapshot`，处理 Agy/Claude/OpenCode 推理筛选与压缩、HTML 视觉挂载、CoT 组装、子 Agent 与请求映射及子线程活动提取 | `approvedDecisions`, `providerNames`, `effortDescriptor`, `toThread`, `toQueueRuns`, `extractSubagentActivity`, `buildThreadSnapshot` 等 |
| [src/t3-metrics.ts](../src/t3-metrics.ts) | 追踪 WS 实时吐字事件（`STREAM_GAP_MS = 3500` ms 间隙剔除、512 run 容量上限），计算每轮 TTFT、单步/多步工具 tok/s、耗时与 token 用量 | `effortOptionIds`, `RunStreamMetrics`, `RunStreamTracker`, `completedTurnUsages`, `runReplyMetadata` |
| [src/reply-timeline.ts](../src/reply-timeline.ts) | 按轮次时间线与 steering/问答边界判定 assistant 消息应归入独立正文卡还是 CoT 进度流，并提供停顿期实质性汇报识别 | `replyPlacements`, `isSubstantiveUpdate` |
| [src/usage-limits.ts](../src/usage-limits.ts) | 解析 T3 返回的 provider 额度窗口，按引擎和模型池匹配对应窗口并格式化重置倒计时 | `ProviderUsageLimits`, `parseProviderUsageLimits`, `selectProviderQuotaWindows`, `formatQuotaReset` |

## 4. 飞书通道与协议适配

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/feishu.ts](../src/feishu.ts) | 封装飞书长连接收发、单飞 `tenant_access_token` 刷新、消息/卡片/CoT/表情/群/媒体 REST 调用，以及限流和不确定写错误分类 | `decodeMessage`, `decodeCardClick`, `FeishuGateway` |
| [src/feishu-ws.ts](../src/feishu-ws.ts) | 针对 `@larksuiteoapi/node-sdk@1.77.0` 补齐长连接 `type=card` 分片合并与卡片回传帧分发 | `Diagnostic`, `enableCardFrames` |

## 5. 卡片、正文与工具内容渲染

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/cards.ts](../src/cards.ts) | 构建飞书 Card 2.0 交互卡片（正文、帮助、审批、问答、队列、新建会话、子 Agent 单卡与聚合看板）、邮箱脱敏与脱敏错误字段提取 | `card`, `helpCard`, `answeredCard`, `subagentCard`, `subagentBoardCard`, `finishedSubagentStatuses`, `maskEmails`, `feishuSendBody`, `splitText`, `errorCode`, `errorFields` 等 |
| [src/message-body.ts](../src/message-body.ts) | 基于 `mdast` 解析 GFM Markdown，改写链接与图片引用、将适合的表格转为飞书原生表格，并按 29 KB 字节预算、单卡最多 5 个原生表格与 4 页上限分页（保留代码围栏与表头） | `safe`, `safeMarkdown`, `markdown`, `markdownBody`, `rewriteReferences`, `MAX_CARD_REQUEST_BYTES`, `paginateBody` |
| [src/tool-preview.ts](../src/tool-preview.ts) | 线性时间凭据与控制字符脱敏、支持头部/尾部优先的码点截断、以及各类型工具的中文可读摘要标题生成 | `clipPreview`, `publicToolText`, `toolPreview`, `toolSummaryTitle` |
| [src/cot-tool-content.ts](../src/cot-tool-content.ts) | 在飞书单事件 4,096 字节上限内二分平衡工具调用输入与输出的展示长度 | `toolContent` |
| [src/cot.ts](../src/cot.ts) | 飞书原生 CoT 事件流规划器：将 `CotDocument` 编译为事件批次（每批最多 50 事件），在接近 900/1000 事件上限时执行收尾翻段与游标推进 | `CotState`, `CotBatch`, `planCot`, `closeCotSegment`, `nextCotSegment` |

## 6. 持久化与专项投递状态机

| 模块 | 职责 | 核心导出 |
| --- | --- | --- |
| [src/store.ts](../src/store.ts) | 封装 13 张 SQLite 表的读写、可重入 `BEGIN IMMEDIATE` 事务、启动崩溃恢复、出站优先级与依赖门控、指数退避及周期清理/WAL checkpoint | `stableId`, `Binding`, `Inbox`, `Delivery`, `Action`, `Store` |
| [src/cot-delivery.ts](../src/cot-delivery.ts) | 驱动原生 CoT 流在 SQLite 与飞书间推进：管理 `cot_items` 增量 diff、30 秒 origin 等待、限流与前置 GET 指数退避（最多 8 次）及首帧明确拒收时的进度卡降级 | `CotDelivery` |
| [src/queue.ts](../src/queue.ts) | 同步队列控制卡片（追加引导/继续/移除）及原飞书消息表情反应（`OneSecond`/`OnIt`/`CheckMark`/`CrossMark`），支持中断后的 `changing` 状态查询恢复 | `queueCardKey`, `queueActions`, `QueueFeedback` |

## 7. 关键模块边界说明

- **为什么 `bridge.ts` 保留 `stageBody` 与 `flush`**：`stageBody` 持有 `bodyStageCache` 签名缓存以跳过已完成消息的重复分页计算，同时供单测直接验证缓存命中；`flush` 将卡片投递、表情重检与 CoT 推进组织在两阶段投递流程中，保证状态一致性。
- **为什么 `t3-projection-cache.ts` 与 `t3-metrics.ts` 互相独立**：流式指标追踪不依赖缓存是否命中。`t3.ts` 在 `#receive()` 中先写指标再更新投影缓存，既解除模块间耦合，又避免首次冷启动丢失 TTFT。
- **为什么 `cot_items` 与 `cot_streams` 分表存储**：一轮长任务可能包含上百次工具调用，将条目体拆入 `cot_items` 后，每次快照同步只需按哈希 diff 写入新增或变更条目，避免反复序列化整份 CoT 文档。
