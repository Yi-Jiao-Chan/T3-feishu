# 系统架构与核心数据流

本文介绍 T3-feishu 的整体拓扑、模块依赖分层、双向同步链路、事件驱动调度机制，以及本地 SQLite 状态机如何保证崩溃恢复与幂等投递。

## 1. 系统拓扑

T3-feishu 作为单进程守护服务运行在远端 Linux 主机上，分别通过长连接和 HTTP/WS 与飞书开放平台及本地/远端 T3 Code 通信，所有持久化状态集中在本地 SQLite 数据库中。

```mermaid
flowchart LR
  Feishu["飞书客户端 / 开放平台"]
  Gateway["FeishuGateway (src/feishu.ts)"]
  Bridge["Bridge 协调器 (src/bridge.ts)"]
  Store[("SQLite 状态库 (bridge.sqlite)")]
  T3Client["T3Client (src/t3.ts)"]
  T3Server["T3 Code 服务 (协议 2)"]
  Chrome["本地 Chromium 沙箱 (可选)"]

  Feishu <-->|"长连接事件/卡片回调 + REST API"| Gateway
  Gateway <--> Bridge
  Bridge <--> Store
  Bridge <--> T3Client
  Bridge -->|"HTML 可视化截图"| Chrome
  T3Client <-->|"HTTP /bounded + WS 订阅/RPC"| T3Server
```

## 2. 模块分层与依赖方向

`src/` 下全部 27 个模块构成严格有向无环图（DAG），不存在循环依赖。高层模块通过窄上下文接口（如 `ActionContext`、`SessionRoutingContext`）或纯函数调用下层模块。

```mermaid
flowchart TD
  CLI["cli.ts"]
  Bridge["bridge.ts"]
  Actions["bridge-actions.ts"]
  Routing["session-routing.ts"]
  Media["media-sync.ts"]
  Footer["reply-footer.ts"]
  CotDel["cot-delivery.ts"]
  Queue["queue.ts"]
  Store["store.ts"]
  Feishu["feishu.ts / feishu-ws.ts"]
  T3["t3.ts"]
  T3Proj["t3-projection.ts / reply-timeline.ts / usage-limits.ts"]
  T3Cache["t3-projection-cache.ts"]
  T3Metrics["t3-metrics.ts"]
  Cards["cards.ts / message-body.ts / cot.ts / tool-preview.ts / cot-tool-content.ts"]
  Core["types.ts / config.ts / notifications.ts / lock.ts / html-screenshot.ts"]

  CLI --> Bridge
  CLI --> Feishu
  CLI --> T3
  CLI --> Store
  Bridge --> Actions
  Bridge --> Routing
  Bridge --> Media
  Bridge --> Footer
  Bridge --> CotDel
  Bridge --> Queue
  Actions --> Routing
  Actions --> Media
  Bridge --> Store
  CotDel --> Store
  Queue --> Store
  Feishu --> Cards
  T3 --> T3Proj
  T3 --> T3Cache
  T3 --> T3Metrics
  T3Proj --> T3Metrics
  Bridge --> Core
  T3 --> Core
```

全部 27 个文件的逐一职责与导出列表见 [模块清单](modules.md)。

## 3. 核心数据流

### 3.1 飞书入站到 T3 执行

飞书消息或卡片点击进入桥接服务时，严格分离「持久化接收」与「异步执行」，确保长连接 ACK 不会被外部 I/O 阻塞：

1. **快速收单**：`FeishuGateway` 解码 `im.message.receive_v1` 或 `card.action.trigger` 事件后调用 `Bridge.accept()` / `Bridge.acceptClick()`。入口仅做配对校验、权限检查、消息超限拦截（`> 48,000` 字或 `> 8` 附件）及 `inbox` 去重落库，然后立刻唤醒增量调度。
2. **命令与路由解析**：`handleMessage()` / `handleClick()` 从 `inbox` 消费待处理行，判断角色权限与话题归属：
   - 桥接保留命令（如 `/new`、`/bind`、`/btw`、`/status`、`/agents`、`/stop`、`/notify`、`/allow`、`/open`）直接在本地或通过 T3 控制 RPC 处理。
   - 普通输入与透传斜杠命令（如 `/goal`、`/compact`）先经 `uploadIncomingResources()` 将附件下载并上传至 T3，再写入 `submission` 与 `origins` 映射，随后调用 `t3.send()` 提交。
3. **失败与重试隔离**：明确被 T3 或飞书拒绝的 4xx 错误或超限附件立即标记 `inbox.state = 'failed'` 并回复原因卡片；网络抖动或写确认丢失（`UncertainWriteError`）保持 `pending`/`unknown` 并按指数退避重试（3 秒起步，封顶 60 秒）。

### 3.2 T3 变更到飞书投递

```mermaid
flowchart LR
  WS["T3 WS 事件帧"] --> Metrics["RunStreamTracker 采集 TTFT/吐字窗口"]
  Metrics --> Cache["ProjectionCache 增量合并"]
  Cache --> Notify["Bridge.scheduleTick('thread', threadId)"]
  Notify --> Sync["Bridge.sync(binding)"]
  Sync --> Snapshot["buildThreadSnapshot 领域投影"]
  Snapshot --> QueueSync["QueueFeedback 同步排队卡与表情"]
  Snapshot --> CotStage["CotDelivery.stage 规划 CoT 增量"]
  Snapshot --> MediaSync["syncMessageMedia 同步图片/文件/HTML 截图"]
  Snapshot --> BodyStage["stageBody 分页与两行回复底栏入队"]
  QueueSync & CotStage & MediaSync & BodyStage --> Flush["Bridge.flush 两阶段投递"]
```

关键处理顺序：
- **先记指标再查缓存**：`T3Client.#receive()` 收到事件帧时，先调用 `streamTracker.record()` 再调用 `cache.applyEvent()`，保证即使对应会话尚未缓存 projection，也不会丢失首字时间（TTFT）与活跃吐字窗口。
- **CoT 优先于正文**：正文卡片的 `outbox` 行记录 `cot_key`。只要关联的原生 CoT 流尚未发出首条消息，`deliveries()` 会暂缓对应正文卡片投递，保证飞书聊天流中 CoT 进度位于最终回复上方。
- **长程停顿期进 CoT**：当运行中的 `pending` 助手播报文本静止超时（常规 5 秒，挂有活跃子 Agent 或 `schedule` 等待时 2 秒），即便上游仍保留 `streaming: true`，也会自动放行进入原生 CoT 进度流；聊天底部始终保留活跃 CoT 以便确认执行状态，仅在整轮结束或明确边界时发送正式回复卡片。
- **附件紧跟主卡**：`syncMessageMedia()` 产出的文件附件与错误提示放入 `deferredOutbox`，在 `stageBody()` 完成后以 `after_key = message:<threadId>:<msgId>:0` 入队，确保主卡先送达，附件再按需回复在主卡话题内。
- **两阶段 `flush()`**：`flush()` 先投递就绪的 `outbox` 卡片，随即针对刚送达正文卡的会话重新同步队列状态并刷新飞书消息表情（如 `OnIt` 切为 `CheckMark`），再推进 `cot.flush()`，最后再补一轮 `flushCards()` 与表情同步，消除状态滞后。

## 4. 调度与缓存模型

`Bridge` 采用事件驱动与定时兜底结合的调度方式，避免空转轮询也避免遗漏状态变化：

| 机制 | 触发源与参数 | 作用 |
| --- | --- | --- |
| 线程事件节流（首尾触发） | `T3Client.onChange(threadId)`，200 ms | 合并高频流式事件，距上次执行满 200 ms 立即同步，窗口内合并后尾触发，只同步 `dirtyThreads` 中的变更会话 |
| Shell 事件节流 | `T3Client.onChange(undefined)`，2,000 ms（首尾触发） | 节流处理会话创建、标题变更与桌面侧聊发现 |
| 入站立即唤醒 | `accept()` / `acceptClick()` | 跳过等待，立即消费新入站的 `inbox` 行 |
| 定时轮询 | `pollMs`（默认 3,000 ms） | 仅在存在活跃会话、待处理队列（inbox/outbox/CoT/表情）或距上次全量对账满 120 秒时唤醒；空闲时跳过 |
| 兜底全量对账 | 每 120,000 ms（2 分钟） | 扫描未归档且未 settled 的绑定会话，并发度为 6 的 worker pool 执行同步 |
| 周期清理 | 每 3,600,000 ms（1 小时） | 在全量对账后调用 `store.pruneExpired()` 清理过期记录，并按 24 小时周期执行 WAL checkpoint |

内存缓存全部设有容量上限：
- `ProjectionCache`：`#watchedThreads`、`#projections`、`#history` 各上限 64 条；淘汰最旧线程时联动清理投影与历史，并向 T3 WS 发送 `Interrupt` 退订。
- `T3Client.#itemBodies`：4,096 条；`T3Client.#subagentActivities`：256 条（活跃态 12 秒 TTL）；`RunStreamTracker`：512 个 run；`agyReasoningCache`：1,024 条（单条 `<= 32,768` 字符）。
- `Bridge.lastSnapshots`：64 条；`Bridge.bodyStageCache`：4,000 条（超限批量淘汰最旧 1,000 条）；`CotDelivery.closedCache`：2,000 条。

## 5. SQLite 状态机与可靠性设计

状态库位于 `<stateDirectory>/bridge.sqlite`（目录权限 `0700`，文件权限 `0600`），启用 `journal_mode=WAL`、`busy_timeout=5000` 和 `foreign_keys=ON`。

### 5.1 13 张表职责概览

| 表名 | 职责 |
| --- | --- |
| `meta` | 全局元数据（`appId`、`ownerId`、`lastSuccessfulPoll`、功能水位线）及按前缀隔离的状态记录（`operation:*`、`route:*`、`replyMetadata:*`、`notification:*`、`queueCard:*`、`queueReaction:*`、`subagentBoards:*`、`discoverRetry:*`、`attachmentRetry:*`） |
| `bindings` | T3 `thread_id` 与飞书 `(chat_id, root_id)` 一对一映射，含唯一约束 `UNIQUE(chat_id, root_id)`、`cutoff` 与 `subagent_parent_id` |
| `inbox` | 入站消息与卡片回调的持久队列及重试退避状态 |
| `outbox` | 出站消息与卡片更新队列，记录幂等 `nonce`、内容哈希、`attempt_payload`、依赖门控（`cot_key`/`after_key`）及退避状态 |
| `actions` | 卡片按钮与表单令牌（24 小时有效期），绑定 `chat_id`、`thread_id` 与 `request_id` |
| `groups` | 自动创建托管群的幂等记录与状态机 |
| `group_members` | 群级 `/allow` 授权成员白名单 |
| `notification_rules` | 用户按作用域（全局 / 群聊 / 话题）记录的 `@` 提醒策略变更历史（用于分级覆盖与判断队列延迟后是否跨越免打扰窗口） |
| `attachments` | 入站上传至 T3、出站上传至飞书的媒体与全文附件缓存 |
| `origins` | T3 消息 ID 到飞书 `inbox.id` 的反向索引，用于防回声与定位原始发送者 |
| `cot_streams` | 原生 CoT 流的状态、确认游标、当前段 `cot_id` 及重试退避状态 |
| `cot_items` | CoT 步骤条目体拆分表（与 `cot_streams` 元信息分离，支持增量 diff 写入） |
| `thread_turn_usage` | 已完成轮次的 token 用量记录（同轮冲突按列取最大值防回退，查询时按会话求和） |
| `thread_context_messages` | 已进入对应 T3 会话上下文的飞书消息 ID 索引，避免重复引用已入上下文的消息或卡片 |

### 5.2 崩溃恢复与幂等边界

- **启动恢复**：打开数据库时，将上一进程异常退出遗留的所有飞行中状态统一转为 `unknown`（`inbox.dispatching`、`outbox.sending`、`groups.creating`、`cot_streams.dispatching`），避免直接当作未发送重复执行。
- **出站优先级**：`deliveries()` 按 `message_id IS NOT NULL, retry_at, created_at` 排序，确保新消息投递严格优先于历史卡片 PATCH 更新，避免大量流式卡片更新阻塞新回复。
- **50 分钟 `needs-review` 保护**：飞书新消息发送和建群的 UUID 去重窗口有限。当未拿到 `message_id` 的 `outbox` 行或未拿到 `chat_id` 的 `groups` 行在 `unknown` 状态超过 50 分钟后，系统将其标为 `needs-review` 并停止自动重试，交由管理员使用 `review list|retry|dismiss` 核对处置。
- **存储瘦身与清理**：`outbox` 卡片送达进入 `sent` 后立即清空 `attempt_payload` 与 `attempt_hash`，避免双倍存储卡片 JSON；`pruneExpired()` 定期清理过期 `actions`、30 天前终态且未被 `origins` 引用的 `inbox` 行，以及已过期的冷却键，并每 24 小时执行一次 `PRAGMA wal_checkpoint(TRUNCATE)`。
