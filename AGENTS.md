# AGENTS.md

本文件面向在本仓库中协作开发的 AI Coding Agent，汇总构建校验命令、模块分层边界、必须遵守的工程不变量以及常见平台限制。系统整体架构见 [docs/architecture.md](docs/architecture.md)，全部模块详情见 [docs/modules.md](docs/modules.md)。

## 1. 技术栈与基础约束

- **运行时与语言**：TypeScript 5.9（`type: "module"`，严格 ESM，相对导入必须带 `.js` 后缀）、Node.js `>= 22.16.0`、内置 `node:sqlite`（`DatabaseSync`）。
- **代码卫生**：`src/` 下保持零 `any`、零 `@ts-ignore`；不引入未实际使用的依赖；不随意新增不必要的防御性分支或过度抽象包装。
- **公共仓库红线**：本仓库为公开项目，禁止在代码、测试、配置示例、文档或提交记录中写入任何内网域名、私有路径、真实用户/群 `open_id`/`chat_id`、真实密钥或 token。
- **测试隔离**：所有测试通过本地内存/临时目录 SQLite 与本地 mock server 运行，不得依赖外部网络或真实飞书/T3 服务；唯一例外是 `test/html-screenshot.test.ts`，依赖本机 Chromium。

## 2. 常用开发命令

```sh
npm run check                                       # TypeScript 类型检查（tsc --noEmit）
npm run build                                       # 编译输出至 dist/
timeout 60 npm test                                 # 运行全量测试（16 个文件，226 个用例）
npx tsx --test test/bridge.test.ts                  # 运行单个测试文件
npx tsx --test --test-name-pattern="关键词" test/bridge.test.ts
```

注意事项：
- 在 `tsx` + `node:test` 环境下，不带 `message` 的 `assert(expr)` 失败时偶发源码解析挂起。编写测试断言时尽量使用 `assert.equal` / `assert.deepEqual` 或为 `assert(cond, '清晰原因')` 提供说明，执行测试命令建议套 `timeout 60`。
- 修改涉及多模块或构建产物时，交付前必须完整通过 `npx tsc --noEmit && npm run build && timeout 60 npm test`。

## 3. 代码地图与依赖方向（严格 DAG）

`src/` 共 27 个模块，分为 6 个职责域（与 [docs/modules.md](docs/modules.md) 保持一致），导入关系必须保持严格有向无环图（包含 `import type`），禁止引入任何循环依赖（下方 `A → B` 表示 `B` 导入 `A`）：

- **入口、配置与基础设施**：`types.ts`、`notifications.ts`、`lock.ts`、`html-screenshot.ts`、`config.ts`、`cli.ts`（顶层入口）
- **卡片、正文与工具内容渲染**：`message-body.ts`、`tool-preview.ts`、`cot-tool-content.ts`、`cot.ts`、`cards.ts`
- **T3 客户端与领域投影**：`reply-timeline.ts`、`usage-limits.ts`、`t3-metrics.ts` → `t3-projection.ts`；`t3-projection-cache.ts`、`t3-metrics.ts`、`t3-projection.ts` → `t3.ts`
- **飞书通道与协议适配**：`cards.ts`、`feishu-ws.ts` → `feishu.ts`
- **持久化与专项投递状态机**：`store.ts` → `cot-delivery.ts`、`queue.ts`
- **Bridge 编排与业务处理**：`media-sync.ts`、`session-routing.ts` → `bridge-actions.ts`；`reply-footer.ts`、`media-sync.ts`、`session-routing.ts`、`bridge-actions.ts` → `bridge.ts` → `cli.ts`

拆分子模块时通过纯函数和窄上下文接口组合（如 `ActionContext`、`SessionRoutingContext`），不要将整个 `Bridge` 或 `T3Client` 实例反向传给子模块。

## 4. 必须遵守的工程不变量

修改对应模块时，以下行为契约不可破坏：

### 4.1 持久化与崩溃恢复（`store.ts`、`bridge-actions.ts`、`session-routing.ts`）
- **半状态转 `unknown`**：`Store` 初始化时将 `dispatching`/`sending`/`creating` 统一重置为 `unknown`，确保进程崩溃后不会把已发出的写操作当成未发送盲目重试。
- **50 分钟幂等核对窗**：`outbox`（`message_id IS NULL`）与 `groups` 在 `unknown` 状态超过 50 分钟后必须转入 `needs-review` 停止自动重试，等待人工通过 `review list|retry|dismiss` 核对处置。
- **复合写使用 `store.transaction()`**：`Store.transaction()` 支持同调用栈可重入 `BEGIN IMMEDIATE`；不要在业务代码里另起裸 `BEGIN IMMEDIATE / COMMIT`。新增 `outbox` 存在性检查优先复用 `store.hasOutbox()`。
- **出站优先级与门控**：`deliveries()` 必须维持 `message_id IS NOT NULL` 排后（新消息优先于历史卡片 PATCH），并维持 `cot_key` 和 `after_key` 门控；`hasPendingWork()` 的就绪条件须与 `deliveries()` 对齐，避免被阻塞行引发高频空转。
- **建群与点击恢复**：`operation()` 的 `bind + stage(new-draft) + prepare + state('pending')` 必须在同一事务中提交；`handleClick()` 入口必须先于 action 过期检查恢复 `meta('operation:' + row.id)`；`ensureManagedGroup()` 必须保留私聊 `/new` 遇限流转 `UncertainWriteError` 的行为差异。

### 4.2 T3 客户端与事件顺序（`t3.ts`、`t3-projection-cache.ts`、`t3-projection.ts`、`t3-metrics.ts`）
- **流式指标先于缓存判定**：`T3Client.#receive` 收到 `event` 时，必须在 `cache.applyEvent()` 之前调用 `streamTracker.record()`，即使该 thread 尚未缓存 projection 也必须捕获首字时间（TTFT）与吐字窗口。
- **64 条目 LRU 与 WS 退订一致**：`ProjectionCache.watch()` 淘汰旧 thread 时须联动删除 `#projections`/`#history`，且 `T3Client` 须立即向 WS 发送 `Interrupt` 退订；`setWatched()` 不得把已淘汰 thread 复活写回。
- **视觉预览与懒加载顺序**：`buildThreadSnapshot()` 遍历 `orderedItems` 时必须保留 `html_preview` → `html_render` → 后续非 `progress`/`pending` 的 `assistant_message` 挂载顺序（含末尾 `pendingVisualsByRun` 回落），且仅在通过 `housekeepingTool` 与状态过滤后才调用 `resolveItemBody`。
- **指标真实性**：对于从头观测的轮次（`observedFromStart`），不得静默丢弃异常大的 TTFT 或耗时指标。

### 4.3 Bridge 编排与测试 Hook（`bridge.ts`、`reply-footer.ts`、`cot-delivery.ts`）
- **`stageBody` 保留在 `Bridge` 类上**：`test/bridge.test.ts` 通过私有方法 Hook 断言已完成且未变更的正文不重复分页，重构时 `sync()` 必须继续通过 `this.stageBody(...)` 调用。
- **`flush()` 两阶段顺序**：保持 `flushCards() → recheckDeliveredReactions() → queue.flushReactions() → cot.flush() → flushCards() → recheckDeliveredReactions() → queue.flushReactions()`，并在实际发送前执行 `applyReplyNotification()` 持久化静音状态。
- **话题即时唤醒**：任何路径调用 `activateTopic()` 都必须传入必填的 `onTopicActivated` 回调，将新话题加入 `activeBindings`、`dirtyThreads` 并唤醒同步。
- **出站附件顺序**：`deferredOutbox` 必须在 `stageBody()` 之后以 `afterKey = ${key}:0` 入队，确保主卡先送达。

### 4.4 安全边界（`config.ts`、`tool-preview.ts`、`media-sync.ts`、`html-screenshot.ts`）
- **凭据文件**：所有 secret/token 必须经 `readSecret()` 读取（`O_NOFOLLOW`、`0600` 或更严、`<= 16 KiB`），禁止在日志或报错中输出凭据正文。
- **原型污染防护**：`contextWindowOverrides` 等外部键值映射使用 `Object.create(null)` 并显式拒绝 `__proto__`、`constructor`、`prototype`。
- **本地视觉路径白名单**：`visual.pngPath` 必须经 `realpathSync` 校验严格位于 `~/.t3` 或 `os.tmpdir()` 内部；`htmlAttachmentId` 仅允许 `/^[a-zA-Z0-9_-]+$/`。
- **HTML 截图沙箱**：保持 `127.0.0.1` 临时单文件服务 + 严格 CSP + `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` + 独立 `--user-data-dir` + 并发上限 2 + 超时进程组强杀。
- **脱敏与 ReDoS 防护**：`publicToolText()` 须维持线性时间正则，先清控制字符/ANSI 转义再脱敏凭据。

## 5. 飞书与第三方依赖注意事项

- **卡片邮箱过滤**：飞书会扫描整张卡片 JSON（包括行内代码块），`cards.ts` 的 `maskEmails()` 必须对所有包含合法字母 TLD 的邮箱脱敏，同时放行 `pkg@1.2.3` 类数字版本号。
- **单卡与 CoT 平台限额**：飞书单卡请求体受 30 KB 限制（`MAX_CARD_REQUEST_BYTES = 29_000`）；原生 CoT 单批最多 50 事件、单事件 `<= 4096` UTF-8 字节、单段硬上限 1000 事件（软上限 900 翻段）。
- **SDK 精确版本绑定**：`package.json` 将 `@larksuiteoapi/node-sdk` 精确锁定在 `1.77.0`，因为 `src/feishu-ws.ts` 依赖其内部私有属性补齐 `type=card` 长连接帧。升级该依赖前必须检查 `src/feishu-ws.ts` 与 `test/feishu-ws.test.ts`。
- **群消息实时接收与历史接口权限差异**：`im:message.group_msg.include_bot:read` 允许实时接收免 `@` 群消息，但群历史列表接口仍可能报缺 `im:message.group_msg`，不能以历史列表接口报错判定实时推送失败。

## 6. 变更后的核对清单

1. 逻辑变更附带对应单测，且 `npm run check && npm run build && timeout 60 npm test` 全绿。
2. 核对模块依赖仍为严格 DAG，未遗留未使用的导出符号或死代码。
3. 新增或修改配置项、CLI 命令、斜杠命令、模块结构或平台阈值时，同步更新 `README.md`、`config.example.json` 与 `docs/` 对应文档。
4. 确认 `git diff` 不含任何敏感信息、私密路径或内部域名；commit 信息保持简洁明确，不附带无关署名信息。
