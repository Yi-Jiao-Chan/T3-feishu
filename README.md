# T3-feishu

在飞书里继续 Mac 客户端正在使用的远端 T3 Code 会话。桥接服务运行在 Linux 上，与 Mac 客户端连接同一个远端 T3 服务。飞书消息和卡片回调通过官方 SDK 长连接接收，无需公网回调地址。

当前支持 T3 Code **0.1.15**、orchestration 协议 **2**、Node.js **22.16.0 或更高版本**。远端 T3 服务需要已经启动。使用 `service install` 时，Linux 需要可用的 systemd 用户服务。

Mac 实机和飞书真实接口的验收结果见 [验证记录](VALIDATION.md)。

## 安装与配置

在远端 Linux 的仓库根目录运行：

```sh
npm ci
npm run build
npm run check
npm test
```

在飞书开放平台创建企业自建应用，启用机器人，按下文开通权限并设置应用可用范围，发布包含机器人能力的版本。在仓库外保存私有 `.feishu` 文件，权限设为 `0600`。文件每行一个字段，替换下列占位值：

```dotenv
app_id=<应用的 App ID>
app_secret=<应用的 App Secret>
```

`setup` 读取上述文件，用当前 Linux 用户的 `t3` CLI 签发具有 `orchestration:read` 和 `orchestration:operate` 权限的会话 token。默认配置文件是 `~/.config/t3-feishu/config.json`，默认 T3 地址是 `http://127.0.0.1:3773`。用 `--origin` 指定其他地址时，远程地址须使用 HTTPS。以下命令中的路径换成自己的路径：

```sh
node dist/cli.js setup --credentials /absolute/path/to/private/.feishu
node dist/cli.js doctor
node dist/cli.js service install
systemctl --user status t3-feishu.service
journalctl --user -u t3-feishu.service -f
```

`doctor` 分项检查 T3 版本与连接、会话列表、飞书机器人凭据、所有者配对状态、Chromium 可用性与 token 文件时长，单项失败不中断其余体检项。事件订阅仍需在飞书开发者后台配置。也可以用 `node dist/cli.js serve` 前台运行，同一个状态目录只运行一个实例。各命令支持 `--config /absolute/path/to/config.json` 或设置 `T3_FEISHU_CONFIG` 环境变量覆盖默认配置路径。手工配置可参考 [config.example.json](config.example.json)，其中的 ID 和路径都是占位值；如需自定义模型上下文窗口上限，可配置 `contextWindowOverrides`（`{ "<模型名>": <正整数 token 上限> }`）。配置只保存凭据文件的路径，token 和 App Secret 文件须保持为 `0600`。

### 飞书权限与订阅

在「权限管理」为应用身份开通实际使用的权限。免 @ 输入和单独发送附件需要收到群里的普通用户消息。[接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)

| 能力 | 权限 |
| --- | --- |
| 接收发给机器人的私聊消息 | `im:message.p2p_msg:readonly` |
| 接收群里的普通用户消息（含免 @ 和独立附件） | `im:message.group_msg`（仅用户消息），或 `im:message.group_msg.include_bot:read`（用户和其他机器人的消息）；接收后仍按桥的允许名单过滤。仅需接收用户 @ 机器人时可用 `im:message.group_at_msg:readonly` |
| 发送、回复和更新机器人发出的卡片 | `im:message:send_as_bot` |
| 建群，查询群信息、成员及机器人是否在群 | `im:chat:create`、`im:chat:read`、`im:chat.members:read` |
| 同步自动创建群的群名 | `im:chat:update`。若群内编辑限制要求应用以创建者身份操作，需同时开通 `im:chat:operate_as_owner` |
| 从收到的消息下载图片和文件 | `im:message:readonly`。[附件下载](https://open.feishu.cn/document/server-docs/im-v1/message/get-2.md) |
| 上传要发到飞书的图片和文件 | `im:resource:upload`（已有 `im:resource` 时也可使用）。[上传文件](https://open.feishu.cn/document/server-docs/im-v1/file/create.md) |

开通机器人能力后，在「事件与回调」分别将事件和回调的订阅方式设为**使用长连接接收**。事件添加「接收消息」`im.message.receive_v1`，回调添加新版「卡片回传交互」`card.action.trigger`。新版回调和本项目使用的机器人身份查询接口均无独立权限项。若后台要求先检测长连接，保持远端服务运行，再保存订阅并发布应用版本。为要手工绑定的群添加机器人，并确保它可发言。[长连接配置](https://open.feishu.cn/document/ukTMukTMukTM/uYDNxYjL2QTM24iN0EjN/event-subscription-configure-) · [卡片回传交互](https://open.feishu.cn/document/feishu-cards/card-callback-communication) · [获取机器人信息](https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info)

实时群消息事件与群历史批量读取应分别核验。本次部署已用 `im:message.group_msg.include_bot:read` 验证免 @ 文字及图文接收，而群历史列表接口仍返回 `230027 / need scope: im:message.group_msg`；该列表接口的拒绝不能作为实时接收失败的判据。

### 配对所有者

```sh
node dist/cli.js pair-code
node dist/cli.js status
```

`pair-code` 会输出一条含一次性配对码的 `/pair` 命令。用所有者的飞书账号把整条命令发给机器人私聊。服务收到后，用该账号在**当前飞书应用下**的 `open_id` 保存所有者身份。机器人会回复配对结果，配对成功后 `status` 显示 `paired: true`。已经知道该应用下的 `open_id` 时，也可手工设置 `feishu.ownerId`。

所有者自动加入允许名单。其他账号通过 `feishu.allowedUsers` 配置，值也必须是此应用下的 `open_id`。桥仅处理名单内用户的消息和卡片操作。已绑定群要免 @，桥会实时核对群里只有发消息的群主这一位用户和当前应用机器人。平台的群消息接收范围见上方权限说明；是否实际收到推送须结合部署环境验证，不能单凭群历史列表接口的权限错误判断实时接收失败。手工绑定新群时，先 @ 机器人。

自动化联调可临时配置 `feishu.allowedBots`：每项包含 `openId`、`chatId` 和 ISO 格式的 `expiresAt`。`openId` 须是接收应用事件中该机器人的 ID，不能直接使用发送应用查到的自身 ID。仅接收指定机器人在指定群中明确 @ 本机器人的普通消息；机器人不能配对、执行斜杠命令、改绑定或代人审批，过期即停止接收。默认不配置。平台还须开通 `im:message.group_at_msg.include_bot:readonly` 或 `im:message.group_msg.include_bot:read`，发送机器人的应用也须已加入该群；当前机器人自身发出的消息始终忽略。测试结束后清空该名单并重启服务。

## 使用

配对后，在客户端连接同一个远端 T3，创建主会话并发送第一条用户消息。自动发现会为符合 `discovery` 范围的会话创建私有飞书群，直接投递用户消息。自动管理的群名为「🤖 会话标题」，T3 尚未标记完成时为「📌 🤖 会话标题」。可以通过 `discovery.projectIds`、`roots` 和 `providers` 限制自动发现的范围。

同一个飞书机器人可以同时连接不同 Harness 的 T3 会话。桥按 T3 的会话 ID 路由，沿用该会话选择的 provider、模型和选项；无需为每个 Harness 新建飞书应用。`discovery.providers: []` 表示不限 provider，`defaults.provider` 只决定飞书 `/new` 创建会话时的默认实例。新增 Harness 先在 T3 配置好，再从 Mac 创建相应会话即可。

已有主会话用 `/sessions` 查看，在目标群内由所有者发送 `@机器人 /bind <会话 ID>`。也可以在未绑定的群或话题里 `/new` 打开选择卡，挑选项目与模型后创建会话并绑定当前位置：群绑定一个会话，话题绑定各自的会话，两者互不影响；在私聊里 `/new` 则会新建一个飞书群承载会话（私聊只保留选择卡和确认提示）。话题群主时间线发出的消息各自开话题，会话按话题绑定。绑定后从此刻起同步，旧历史不批量导入（私聊建群的会话例外，discovery 会把整段对话带入新群）。普通输入进入同一个 T3 会话的队列。回答、附件、可见进度、审批和问答均通过 T3 的通用协议处理；回复来源按当轮的 provider 标注。

飞书消息进入等待队列时，机器人会在原消息上加排队表情，并发一张队列卡片。当前轮支持引导时可点「追加引导」。队列暂停后可点「继续执行」启动这条任务，也可点「移除」。卡片随 T3 状态更新，已处理的按钮会收起。

用户消息与回复使用同一种卡片底栏。回复采用 Fusion C 两行底栏：第一行展示 Harness、模型、思考强度与上下文进度条（已用/上限与占比，可通过 `contextWindowOverrides` 覆盖未知模型的窗口上限）；第二行展示缓存命中率、首字耗时（TTFT）、输出速率（tok/s）、本轮总耗时，以及可用的模型剩余额度与重置倒计时。机器人在完成回复中 @ 飞书原发送者，自动建群中的 T3 客户端输入完成后 @ 配对所有者。追加引导沿用原轮次时，最终回复按本次引导的发送者提醒一次。

飞书原生 **CoT 消息**通过 `message_cot` 同步 T3 的可见 `reasoning`、公开进展、计划、待办和通用工具步骤。桥同时读取当前窗口和分页历史中的同轮条目。过程播报归入可展开的 CoT。T3 已标明的答复、引导前保留的答复和收尾结果各自发卡，过程卡建立后即可投递，无需等整轮结束。审批、问答和附件各自独立发送。已确认来自侧聊的回传会在主群标为「侧聊回传」。CoT 找不到原始输入时可引用这条回传，或直接在群里显示进度，让最终回复继续投递。工具详情过长时保留首尾并标注省略，常见凭据会脱敏。T3 省略正文时会核验会话、轮次、条目 ID 和类型并补取。原消息已结束后取回的详情会追加到一条新的原生 CoT。思考的内容和粒度取决于 Harness 通过 T3 提供的可见记录。

飞书中的 Agy 原始思考按完成的条目筛选，省略长段英文叙述，保留中文及中英混排、简短条目和代码块。公开进展、计划、待办、命令输出和失败信息照常同步。Agy 在继续调用工具前发出的阶段播报归入 CoT，独立回复按轮次结束、追加引导和交互边界识别。追加引导后或旧轮次移出 T3 的当前窗口后，已归入 CoT 的进展沿用原投递位置。

群聊正文按 Markdown 段落、代码行和表格行分页。续页保留代码围栏与表头，宽表和较长的表优先用飞书原生表格。分页按发送请求的 UTF-8 字节数计算。四张卡片仍放不下时发预览与完整 Markdown 附件，文件超过上传上限时在预览卡提示回 T3 查看。普通 HTTPS 图片降级为链接，T3 本地图片在正文保留名称，由原有附件通道发送。当回复包含 HTML 可视化文件且本机存在 Chromium 时，桥会在本地沙箱内渲染截图并随回复卡片发送；可通过环境变量 `T3_FEISHU_CHROME_BIN` 指定 Chromium 可执行文件路径，否则自动探测 Playwright 缓存或系统 Chromium。

每次追加最多 50 个事件，每个事件序列化后最多 4096 个 UTF-8 字节。每条 CoT 的硬上限是 1000 个事件，通常在 900 个事件时开始收尾，为结束事件预留空间。桥封口后用新的飞书消息和 CoT ID 继续追加，确认的游标在重启后保留。

仅在首次创建原生 CoT 被飞书明确拒绝时回退到进度卡。创建、追加或结束的结果不明时，记录为 `unknown`，不盲目重发；可用 `status` 的 `cot` 计数检查。升级前已存在的普通思考卡片保留，新轮次使用原生 CoT。

Claude Code 使用第三方模型端点时，T3 的完整模型 ID 不一定经过 Claude 的家族别名映射。例如全局把 `haiku` 映射到 `glm-5.3-flash[1m]`，在 T3 中选择 `claude-haiku-5-5` 仍可能请求后者。应在 T3 选择实际模型 ID；需要显示在模型列表时，可把它加入 T3 的 `providerInstances.claudeAgent.config.customModels`。端点和凭据仍由 Claude Code 配置管理，飞书桥无需增加 GLM 适配。

| 命令 | 用法 |
| --- | --- |
| `/sessions`、`/bind <会话 ID>` | 查看可绑定会话，由所有者绑定到当前群或话题。 |
| `/new [项目名] [输入]` | 所有者在未绑定的群或话题发出选择卡：选项目、模型（优先展示 T3 中收藏的模型，无收藏时回退各 Harness 默认模型）与思考强度，填写首轮输入后创建会话、提交首轮任务并绑定当前位置；会话标题由首轮输入自动生成。群一个会话，每个话题一个会话，互不共用；私聊里发送则新建一个飞书群承载会话。首参数匹配项目 ID 或项目名时预选该项目，其余参数预填首轮输入；单项目或配置了 `defaults.projectId` 时预选项目。提交后选择卡变为只读确认。 |
| `@机器人 /allow @成员` | 所有者授权一位成员在本群及话题中 @ 机器人提交普通任务，并为自己的排队消息追加引导。 |
| `/goal <目标>` | 把包含 `/goal` 的原指令交给当前会话的 provider，由 provider 处理目标生命周期。 |
| `/btw <问题>`（别名 `/side`） | 从当前会话创建 T3 fork 侧聊，并在对应飞书话题里继续。已绑定会话从 T3 客户端发起的侧聊也会出现在同群的独立话题里。 |
| `/stop` | 停止当前会话正在执行的轮次。在子 Agent 的话题内，停止该子任务及其后台工作。 |
| `/answer <请求 ID> <回答>` | 回答待处理问题。多个问题可用 JSON，例如 `{"问题ID":["回答"]}`。 |
| `/notify at status`、`/help notify` | 查看或修改本人跨所有会话的回复 @ 设置。 |
| `/status`、`/help` | 查看当前会话状态（含模型、上下文窗口、累计 Token 用量、运行状态、队列与待处理审批/问答）或显示帮助。 |

在机器人私聊或有权限的群里发送 `/notify at off`，即可关闭自己在本部署所有会话的回复 @。用 `on` 重新开启并清除当前暂停，`snooze 2h` 暂停一段时间，`until YYYY-MM-DD HH:mm` 暂停到未来时间，`quiet 23:00-08:00` 设置每日免打扰，`quiet off` 清除免打扰。各子命令均接在 `/notify at` 后，也可以用 `/help /notify` 查看说明。默认时区为 `Asia/Shanghai`，可通过 `notifications.timezone` 为尚未保存设置的用户设置默认值。静默期间正文继续同步，相关 @ 到期后也不补发。

待处理的审批和问答会显示为飞书卡片。可以在卡片上审批或提交回答，也可以回 Mac 处理同一个请求。已处理的请求会更新卡片。

### 子 Agent 话题

T3 委派的子 Agent 在父会话所在群显示一张状态卡，包含 Harness、模型、状态和进展或结果摘要。主会话结束一轮后，后台子任务的状态仍会更新。每个有独立本地 T3 会话的委派任务都可以通过卡片的「回复话题」继续。子 Agent 的回复、附件、审批和问答在自己的话题内同步，可使用「追加引导」和 `/stop`。从飞书发给子 Agent 的消息会在原消息上显示排队、执行和回复送达的表情反馈。只有状态记录的任务会显示只读卡片。升级会接入仍在运行或等待中的任务，以及后续的新任务。

支持文字、富文本、图片和文件输入，支持把 T3 消息附件发回飞书。桥的单附件上限默认是 **30 MiB**（`31457280` 字节），通过 `maxAttachmentBytes` 可调至 **50 MiB**。附件仍受两端的文件类型和大小限制，例如 T3 图片上传上限为 **10 MiB**，飞书文件上传接口的文档上限为 **30 MB**。[飞书文件上传限制](https://open.feishu.cn/document/server-docs/im-v1/file/create.md)

## 重启与凭据续期

SQLite 状态库保存在 `stateDirectory`。它记录会话绑定、已接收事件与待投递操作。重启时沿用该目录，桥复用消息或回调标识、T3 操作 ID 和飞书 UUID 去重，并核对未确认的操作。首次建群或发送消息的结果不明时，桥最多用原 UUID 核对 50 分钟。超时后标为 `needs-review`，暂停自动重试。可在 `status` 的 `outbox`、`groups` 和 `cot` 计数中查看待核对条目，并用 `review` 子命令排查或处置：

```sh
node dist/cli.js review list
node dist/cli.js review retry <key>
node dist/cli.js review dismiss <key>
```

`review list` 只读输出 `outbox`、`groups`、`cot_streams` 中处于 `needs-review` 或 `unknown` 状态的条目摘要（不含消息正文）；`review retry <key>` 和 `review dismiss <key>` 在排他锁保护下重排或关闭对应条目（执行前建议先停止服务，并在飞书确认群或消息是否已存在）。

`setup` 签发的 T3 token 有效期为 **30 天**，到期前需要续期。重新签发相同权限的 token，替换 `t3.tokenFile` 指向的文件。示例使用临时文件，签发成功后再覆盖：

```sh
t3_token_file=/absolute/path/to/private/t3.token
t3_next_token_file=$(mktemp "${t3_token_file}.XXXXXX")
if t3 auth session issue --label t3-feishu \
  --scope orchestration:read --scope orchestration:operate --ttl 30d --token-only \
  > "$t3_next_token_file" && test -s "$t3_next_token_file"; then
  mv -f -- "$t3_next_token_file" "$t3_token_file"
else
  rm -f -- "$t3_next_token_file"
fi
```

替换后先运行 `node dist/cli.js doctor`，通过后用 `systemctl --user restart t3-feishu.service` 重新建立连接。
