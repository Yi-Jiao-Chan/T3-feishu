# 配置与飞书接入参考

本文列出 `config.json` 的完整配置项与校验规则、环境变量、飞书开放平台权限与长连接配置步骤，以及多 Harness 使用注意事项。完整示例见仓库根目录的 [config.example.json](../config.example.json)。

## 1. 配置文件路径与环境变量

- **配置文件查找顺序**：命令行 `--config <path>` 优先，其次环境变量 `T3_FEISHU_CONFIG`，默认 `~/.config/t3-feishu/config.json`。
- **环境变量列表**：
  - `T3_FEISHU_CONFIG`：指定配置文件路径。
  - `T3_FEISHU_CHROME_BIN`：显式指定本地 Chromium 或 Chrome 可执行文件路径；未设置时自动探测 Playwright 缓存与系统浏览器路径。
- **凭据文件安全要求**：`t3.tokenFile`、`feishu.secretFile`、`feishu.pairingTokenFile` 均为独立文件路径，运行时由 `readSecret()` 校验：
  - 必须是普通文件，拒绝符号链接（`O_NOFOLLOW`）；
  - 权限不得包含同组或其他用户读写执行位（建议 `0600`）；
  - 大小不超过 16 KiB，去除首尾空白后非空且不含空白字符（`t3.tokenFile` 还要求仅含可打印 ASCII 字符）。

## 2. `config.json` 全字段参考

| 字段 | 类型 | 必填 | 默认值 | 校验与说明 |
| --- | --- | --- | --- | --- |
| `t3.origin` | `string` | 是 | — | 远端 T3 服务根地址，不含路径、查询串与凭据；非回环地址须使用 `https:`，`http:` 仅允许 `127.0.0.1`、`[::1]`、`localhost` |
| `t3.tokenFile` | `string` | 是 | — | T3 会话 token 文件绝对路径（需具备 `orchestration:read` 与 `orchestration:operate` 权限） |
| `feishu.appId` | `string` | 是 | — | 飞书企业自建应用 App ID |
| `feishu.secretFile` | `string` | 是 | — | 飞书 App Secret 文件绝对路径 |
| `feishu.ownerId` | `string` | 条件必填 | `""` | 所有者在该应用下的 `open_id`；与 `feishu.pairingTokenFile` 至少填写一项 |
| `feishu.pairingTokenFile` | `string` | 条件必填 | `undefined` | 一次性 `/pair` 配对码文件绝对路径；与 `feishu.ownerId` 至少填写一项 |
| `feishu.allowedUsers` | `string[]` | 否 | `[]` | 允许使用桥接服务的其他用户 `open_id` 列表；`ownerId` 会自动合并加入 |
| `feishu.domain` | `'feishu' \| 'lark'` | 否 | `'feishu'` | 飞书国内版填 `feishu`，Lark 国际版填 `lark` |
| `feishu.allowedBots` | `object[]` | 否 | `[]` | 自动化联调用机器人白名单，每项包含 `openId`（`ou_...`）、`chatId`（`oc_...`）和 ISO 时间 `expiresAt` |
| `notifications.timezone` | `string` | 否 | `'Asia/Shanghai'` | 尚未单独设置时区的用户默认采用的 IANA 时区名（拒绝 `Local` 与 `+/-` 固定偏移） |
| `stateDirectory` | `string` | 是 | — | 存放 `bridge.sqlite` 与 `bridge.lock` 的状态目录绝对路径（自动设为 `0700`） |
| `discovery.enabled` | `boolean` | 否 | `true` | 是否启用新会话自动发现并创建私有托管群；仅显式设为 `false` 时关闭 |
| `discovery.projectIds` | `string[]` | 否 | `[]` | 允许发现和绑定的 T3 项目 ID 白名单，空数组表示不限 |
| `discovery.roots` | `string[]` | 否 | `[]` | 允许发现和绑定的工作区目录绝对路径白名单（按 `realpathSync` 校验子目录归属），空数组表示不限 |
| `discovery.providers` | `string[]` | 否 | `[]` | 允许发现和绑定的 provider 白名单（精确匹配或 `provider:` 前缀匹配），空数组表示不限 |
| `defaults.projectId` | `string` | 否 | `undefined` | 飞书 `/new` 表单默认预选的项目 ID |
| `defaults.provider` | `string` | 否 | `'antigravity'` | 飞书 `/new` 创建会话未选中具体模型时的兜底 provider（表单默认预选项取自 T3 服务端的 `defaultModelSelection`） |
| `defaults.runtimeMode` | `'full-access' \| 'auto' \| 'auto-accept-edits' \| 'approval-required'` | 否 | `'full-access'` | 飞书 `/new` 表单默认预选的审批模式（默认全部权限、无需审批） |
| `contextWindowOverrides` | `Record<string, number>` | 否 | `undefined` | 覆盖模型上下文窗口上限，值为 `1000..100000000` 的整数；禁止 `__proto__`、`constructor`、`prototype` 键 |
| `pollMs` | `number` | 否 | `3000` | 定时轮询周期（毫秒），整数，范围 `1000..60000` |
| `maxAttachmentBytes` | `number` | 否 | `31457280` | 单附件下载/上传大小上限（字节），默认 30 MiB，整数，范围 `1..52428800`（50 MiB） |

### `contextWindowOverrides` 匹配规则

当部分模型未上报真实上下文上限、或需要按实际有效窗口展示进度条时，可配置 `contextWindowOverrides`。匹配时大小写不敏感，支持 `agy` → `antigravity`、`claude code` → `claudeagent` 别名归一化，优先级从高到低依次为：

1. `provider:model`（精确到特定引擎下的某模型）
2. `model`（匹配模型名）
3. `provider`（作为该引擎下所有模型的兜底上限）

示例：

```json
"contextWindowOverrides": {
  "antigravity": 512000,
  "antigravity:Gemini 4 Special": 256000
}
```

## 3. 飞书开放平台权限与长连接配置

### 3.1 应用权限清单

在飞书开放平台进入应用 **权限管理**，为应用身份开通所需权限：

| 能力 | 所需权限 | 说明 |
| --- | --- | --- |
| 接收机器人私聊 | `im:message.p2p_msg:readonly` | 用于 `/pair` 配对、私聊 `/new` 与 `/notify` |
| 接收群聊消息 | `im:message.group_msg` 或 `im:message.group_msg.include_bot:read` | 免 `@` 输入和单独发送附件需要收到群内普通消息；仅需 `@机器人` 触发时可用 `im:message.group_at_msg:readonly` |
| 发送、回复与更新卡片 | `im:message:send_as_bot` | 投递正文、审批、队列、CoT 等卡片 |
| 建群与查询群成员 | `im:chat:create`、`im:chat:read`、`im:chat.members:read` | 自动发现建群、核验单人独占群免 `@` 条件 |
| 同步托管群群名 | `im:chat:update` | 自动维护「📌 🤖 标题」与「🤖 标题」前缀；若群配置限制非群主编辑，需同时开通 `im:chat:operate_as_owner` |
| 下载入站图片与文件 | `im:message:readonly` | 拉取用户发来的图片和文件并转传 T3 |
| 上传出站图片与文件 | `im:resource:upload` | 发送 T3 附件、HTML 截图与溢出 Markdown 全文（已有 `im:resource` 时可兼容） |

权限核验提示：使用 `im:message.group_msg.include_bot:read` 时，群内实时消息推送（含免 `@` 图文）可正常工作，但调用群历史列表接口仍可能返回缺少 `im:message.group_msg`。不要以历史列表接口的权限报错判断实时事件接收是否生效。

### 3.2 事件与回调订阅

1. 在应用后台启用 **机器人** 能力。
2. 进入 **事件与回调**，分别将 **事件配置** 与 **回调配置** 的订阅方式设为 **使用长连接接收**。
3. 在事件中添加 **接收消息**（`im.message.receive_v1`），在回调中添加新版 **卡片回传交互**（`card.action.trigger`）。新版回调与机器人信息查询接口无需额外权限。
4. 若保存长连接配置前后台要求检测在线连接，先启动本机 `t3-feishu` 服务，再保存订阅并发布包含上述变更的应用版本。
5. 手工绑定已有群时，需先将机器人拉入目标群并确保其有发言权限。

## 4. 权限模型、免 `@` 规则与联调机器人

- **角色划分**：
  - **所有者（`ownerId`）**：拥有全部命令、`/allow` 授权、`/bind`、`/new`、审批/问答和队列控制权限。
  - **白名单用户（`allowedUsers`）**：可在已绑定群与话题中提交任务、执行除 `/allow`、`/bind`、`/new` 外的命令、审批/问答，以及操作本人排队消息。
  - **群级授权成员（`/allow`）**：仅限被授权的群及话题内，须明确 `@机器人`；默认允许普通任务输入、`/help`、`/notify` 及对本人排队消息点击 **追加引导**。
  - **小群自动开放与全卡片放开（私聊 `/open`）**：默认关闭。所有者私聊机器人发送 `/open on`、`/open <人数>` 或 `/open off` 开关并自定义人数上限（默认 8 人）。开启后，群内非白名单成员首次 `@机器人` 时仅查询一次飞书群人数并持久化复用；人数不超限时自动开放对话，且全群已授权成员放开全部卡片按钮（审批、问答、队列控制等）。未授权成员在已绑定群/话题中 `@机器人` 时，会在原话题下收到限频的简要提示卡片。
- **群聊免 `@` 条件**：在已绑定群中不 `@机器人` 直接发言，仅当桥实时核验通过「群主即发送者、群内用户数 = 1、机器人数 = 1、当前机器人在群内且成员唯一」的单人独占群条件时才会触发；普通多人群必须 `@机器人`。
- **自动化联调机器人（`feishu.allowedBots`）**：
  - 每项绑定具体的 `openId`（必须是接收端事件中该机器人的 ID）、`chatId` 与过期时间 `expiresAt`。
  - 仅接收该机器人在指定已绑定群中明确 `@本机器人` 的普通消息；机器人不能执行任何 `/` 命令、配对、改绑定或卡片回调，过期后自动失效。
  - 使用前需开通 `im:message.group_at_msg.include_bot:readonly` 或 `im:message.group_msg.include_bot:read`，联调结束后清空配置并重启服务。

## 5. 多 Harness 与附件限制说明

- **多 Harness 共存**：单个飞书应用可同时桥接多个 Harness 的 T3 会话。桥按会话 ID 路由并沿用该会话在 T3 中选定的 provider、模型与选项；`discovery.providers: []` 表示自动发现全部 provider，`defaults.provider` 仅在飞书 `/new` 未选中具体模型时作为兜底 provider。
- **Claude Code 自定义模型端点**：使用第三方模型端点时，T3 中的完整模型 ID 不一定走 Claude 家族别名映射。应在 T3 中直接选用目标模型 ID，如需显示在可选列表中，可配置到 T3 的 `providerInstances.claudeAgent.config.customModels`，桥接层无需额外适配。
- **附件与消息硬限额**：
  - 飞书入站单条消息上限为 48,000 字、8 个附件；超过时私聊或 `@机器人` 会收到超限提示卡。
  - 单文件大小受 `maxAttachmentBytes`（默认 30 MiB，上限 50 MiB）与平台接口限制双重约束：T3 入站图片上限 10 MiB、非图片文件上限 50 MiB；飞书出站图片超过 10 MiB 会自动降级按文件上传，飞书文件接口文档上限为 30 MB。
