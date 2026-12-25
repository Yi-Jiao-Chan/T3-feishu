# T3-feishu

T3-feishu 是连接远端 T3 Code 与飞书的桥接服务，运行在远端 Linux 主机上，与桌面端共享同一个 T3 服务。消息与卡片回传通过飞书官方长连接接收，无需部署公网回调地址。

## 核心能力

- **双向会话同步**：自动发现远端 T3 主会话并创建私有飞书群，或通过 `/bind`、`/new` 将群与话题绑定到指定会话；支持文字、富文本、图片和文件收发。
- **原生 CoT 进度流**：通过飞书 `message_cot` 同步可见推理、阶段进展、计划、待办与工具调用步骤；自动脱敏常见凭据并在单条 CoT 接近上限时自动翻段续写。
- **交互式控制**：直接在飞书卡片中完成工具审批、问答表单提交、排队任务追加引导（steer）、继续执行与移除，以及 `/btw` 独立侧聊话题与子 Agent 话题交互。
- **多 Harness 与性能底栏**：单机器人同时桥接不同 Harness 的会话；回复采用两行底栏，展示模型、思考强度、上下文窗口进度条、缓存命中率、TTFT、输出速率（tok/s）、总耗时及剩余额度重置倒计时。
- **HTML 可视化渲染**：检测到回复中的 HTML 可视化输出时，在无外网沙箱中调用本地 Chromium 渲染截图并随卡片展示，缺失 Chromium 时自动降级为 `.html` 文件附件。
- **崩溃恢复与幂等投递**：使用本地 SQLite 持久化入站、出站、建群与 CoT 游标，在断连或重启后按原 ID / UUID 核对结果，避免重复执行与重复发消息。

## 环境要求

- **操作系统**：Linux（进程互斥锁依赖 `flock`，服务安装依赖 systemd 用户服务）
- **Node.js**：`>= 22.16.0`（使用内置 `node:sqlite`）
- **T3 Code**：远端 T3 服务已启动，且支持 orchestration 协议版本 `2`
- **Chromium（可选）**：用于渲染 HTML 可视化截图；未安装时自动降级为附件发送

## 快速开始

### 1. 安装依赖并构建

在远端 Linux 仓库根目录执行：

```sh
npm ci
npm run build
npm run check
npm test
```

### 2. 准备飞书应用与凭据文件

在飞书开放平台创建企业自建应用并启用机器人能力，开通所需权限，在 **事件与回调** 中将订阅方式设为 **使用长连接接收**，添加事件 `im.message.receive_v1` 与回调 `card.action.trigger`，然后发布应用版本。详细权限表和配置说明见 [配置与飞书接入参考](docs/configuration.md)。

在仓库目录之外创建凭据文件（权限设为 `0600`）：

```dotenv
app_id=<应用的 App ID>
app_secret=<应用的 App Secret>
```

### 3. 初始化配置并体检

`setup` 会读取上述凭据文件，调用当前用户的 `t3` CLI 签发有效期 30 天的会话 token，并在 `~/.config/t3-feishu/` 下生成配置文件与私有凭据（默认连接 `http://127.0.0.1:3773`，如需指定其他地址可加 `--origin <url>`，非回环地址须使用 HTTPS）：

```sh
node dist/cli.js setup --credentials /absolute/path/to/private/.feishu
node dist/cli.js doctor
```

示例配置文件见 [config.example.json](config.example.json)。各命令支持通过 `--config <path>` 或环境变量 `T3_FEISHU_CONFIG` 指定配置路径。

### 4. 启动服务并配对所有者

安装并启动 systemd 用户服务（或使用 `node dist/cli.js serve` 前台运行）：

```sh
node dist/cli.js service install
systemctl --user status t3-feishu.service
```

生成一次性配对命令并由所有者私聊发给机器人：

```sh
node dist/cli.js pair-code
node dist/cli.js status
```

配对完成后，`status` 中的 `paired` 会变为 `true`。所有者自动获得全部权限，并在符合 `discovery` 范围的新会话出现时自动收到托管群。

## 飞书常用命令

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/new [项目] [输入]` | 所有者 | 打开新建会话卡片，按项目 ID 或项目名预选项目；群与话题各自独立绑定，私聊提交会自动新建托管群 |
| `/sessions` | 白名单用户 | 列出最近 25 条可绑定的 T3 主会话 |
| `/bind <会话 ID>` | 所有者 | 将当前未绑定的群或话题绑定到指定会话（不回放绑定前历史） |
| `/status` | 白名单用户 | 查看当前会话状态、模型与思考强度、上下文进度、排队数、待处理请求与活跃子 Agent 数 |
| `/agents` | 白名单用户 | 查看当前会话全部子任务进度与摘要 |
| `/stop` | 白名单用户 | 停止当前会话正在执行的轮次；在子 Agent 话题内停止该子任务 |
| `/btw <问题>`（别名 `/side`） | 白名单用户 | 从当前会话创建侧聊（fork）并在同群开启独立话题 |
| `/answer [ID] <回答>` | 白名单用户 | 回答待处理问题；仅挂起 1 个问题时可省略 `ID`，多问题支持 JSON `{"问题ID":["回答"]}` |
| `@机器人 /allow @成员` | 所有者 | 授权指定成员在本群及话题中通过 `@机器人` 提交普通任务并为自己的排队消息追加引导 |
| `/open [on\|off\|人数]` | 所有者（私聊） | 开关小群自动开放（默认关闭，默认阈值 8 人，查一次群人数后持久化复用）并放开群内已授权成员的全部卡片按钮 |
| `/notify at <子命令>` | 已授权用户 | 管理本人的回复 `@` 提醒（私聊改全局、群聊改当前群、话题改当前话题，优先级：话题 > 群聊 > 全局；支持 `status`、`on`、`off`、`snooze <时长>`、`until <时间>`、`quiet <区间\|off>`、`reset`） |
| `/help`、`/help notify` | 已授权用户 | 查看桥接命令、当前引擎的 T3 斜杠命令或 `@` 提醒帮助 |

不在上述保留词列表中的 `/<命令>`（如 `/goal`、`/compact`、`/plan`）会直接透传给当前会话的 T3 provider 执行。

## 常用运维命令

```sh
node dist/cli.js status                 # 查看绑定数、轮询时间及各表状态计数（只读）
node dist/cli.js doctor                 # 分项检查 T3、飞书凭据、Chromium 与 token 时长
node dist/cli.js review list            # 查看处于 needs-review / unknown 的待核对条目
node dist/cli.js review retry <key>     # 重试指定待核对条目（需停服或在无锁冲突时执行）
node dist/cli.js review dismiss <key>   # 关闭或忽略指定待核对条目
journalctl --user -u t3-feishu.service -f
```

## 文档导航

- [系统架构与核心数据流](docs/architecture.md)：拓扑结构、模块依赖图、双向同步链路、调度模型与 SQLite 状态机。
- [模块清单](docs/modules.md)：`src/` 全部 27 个模块的职责、导出符号与交互边界。
- [配置与飞书接入参考](docs/configuration.md)：`config.json` 全字段 Schema、飞书权限与长连接配置、免 `@` 与联调机器人规则、多 Harness 适配。
- [部署、CLI 与运维手册](docs/operations.md)：CLI 全命令与退出码、systemd 服务管理、`needs-review` 排查处置、30 天 token 续期与故障排查。
- [Agent 开发指南](AGENTS.md)：面向 AI Coding Agent 的代码地图、不变量约束、测试规范与提交检查清单。
