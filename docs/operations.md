# 部署、CLI 与运维手册

本文介绍 T3-feishu 的全部 CLI 命令、退出码约定、systemd 服务管理、待核对条目（`needs-review` / `unknown`）处置流程、T3 token 续期及常见故障排查。

## 1. CLI 子命令参考

所有非帮助命令均支持 `--config <path>`（或环境变量 `T3_FEISHU_CONFIG`）指定配置文件路径。

| 命令 | 锁要求 | 说明与输出 |
| --- | --- | --- |
| `node dist/cli.js help` | 无 | 打印命令行帮助信息 |
| `node dist/cli.js setup --credentials <file> [--origin <url>]` | 无 | 解析飞书凭据文件并签发 30 天 T3 token，在配置目录生成 `config.json` 与 `0600` 凭据文件；目标配置已存在时拒绝覆盖 |
| `node dist/cli.js doctor` | 无 | 分项体检 T3 协议与连接、会话列表、飞书凭据、所有者配对、本地 Chromium 可用性与 token 文件时长；输出完整 JSON 体检结果 |
| `node dist/cli.js serve` | 独占锁 | 前台运行桥接服务；收到 `SIGTERM`/`SIGINT` 时等待在途写操作完成并优雅退出，飞书长连接不可恢复故障时以退出码 `1` 退出 |
| `node dist/cli.js pair-code` | 无 | 读取 `feishu.pairingTokenFile` 并输出用于所有者私聊发送的 `/pair <token>` 命令 |
| `node dist/cli.js status` | 只读无锁 | 输出 `{ initialized, paired, bindings, lastSuccessfulPoll, inbox, outbox, groups, cot }` 状态统计 |
| `node dist/cli.js review list` | 只读无锁 | 列出 `outbox`、`groups`、`cot_streams` 中处于 `needs-review` 或 `unknown` 状态的条目摘要（仅含表名、key、状态、群 ID 与创建时间，不含正文与凭据） |
| `node dist/cli.js review retry <key>` | 独占锁 | 将指定待核对条目重新放回自动处理队列 |
| `node dist/cli.js review dismiss <key>` | 独占锁 | 将指定待核对条目标记为已关闭或已忽略，停止后续处理 |
| `node dist/cli.js service install` | 无 | 在 Linux 下生成 `~/.config/systemd/user/t3-feishu.service` 并启用启动 |
| `node dist/cli.js service uninstall` | 无 | 停用并移除 systemd 用户服务 |

### 退出码约定

- `0`：命令正常结束，或 `serve` 收到 `SIGTERM`/`SIGINT` 优雅停止。
- `1`：配置或参数校验失败（stderr 输出含脱敏 `message` 的 JSON）、外部服务异常、`doctor` 关键项失败（`!t3Connected || threadCount === null || !feishuCredentialsValid`），或 `serve` 飞书长连接致命断开。
- `73`：抢占 `<stateDirectory>/bridge.lock` 失败（已有 `serve` 实例正在运行），同时输出 `{"event":"already-running"}`。

## 2. systemd 服务管理

`service install` 生成的 user unit 位于 `~/.config/systemd/user/t3-feishu.service`，默认配置：
- `Restart=on-failure`、`RestartSec=5`、`TimeoutStopSec=40`
- `UMask=0077`、`NoNewPrivileges=true`
- `After=network-online.target t3code.service`

日常管理命令：

```sh
systemctl --user status t3-feishu.service
systemctl --user restart t3-feishu.service
systemctl --user stop t3-feishu.service
journalctl --user -u t3-feishu.service -n 100 --no-pager
journalctl --user -u t3-feishu.service -f
```

## 3. 待核对条目（`needs-review` / `unknown`）排查与处置

当建群、发送消息或推进 CoT 在等待响应时发生断连且无法确认远端是否成功时，状态库会将对应条目记为 `unknown`；其中未确认创建的新消息或新群超过 50 分钟后会转为 `needs-review` 并暂停自动重试，防止超出飞书 UUID 去重窗口导致重复建群或重复发卡。

处置步骤：

1. 查看当前待核对条目（服务运行中可直接只读查询）：
   ```sh
   node dist/cli.js status
   node dist/cli.js review list
   ```
2. 根据 `chat_id` 与 `created_at` 到飞书客户端人工确认该消息或托管群是否已经存在。
3. 停止服务释放独占锁，再按确认结果执行 `retry` 或 `dismiss`：
   ```sh
   systemctl --user stop t3-feishu.service
   # 飞书中未找到，允许重新投递或重新建群：
   node dist/cli.js review retry <key>
   # 飞书中已存在，或不需要再补发：
   node dist/cli.js review dismiss <key>
   systemctl --user start t3-feishu.service
   ```

各表在 `retry` 与 `dismiss` 下的精确行为：

| 表名 | `review retry <key>` | `review dismiss <key>` |
| --- | --- | --- |
| `outbox` | 置为 `pending`、`retry_at=0`、`attempts=0`；若 `message_id IS NULL` 同时重置 `first_attempt_at` 与 `attempt_*` | 置为 `dismissed`，不再投递 |
| `groups` | 删除该 `thread_id` 的故障记录，恢复服务后由自动发现以新 nonce 重试建群 | 置为 `dismissed`，跳过该会话的自动建群 |
| `cot_streams` | 仅对 `unknown` 条目重置为 `ready`、`retry_at=0`、`attempts=0` | 仅对 `unknown` 条目置为 `closed` |

## 4. T3 Token 30 天续期

`setup` 签发的 T3 token 有效期为 30 天，可通过 `node dist/cli.js doctor` 中的 `tokenFileAgeDays` 观察已使用天数。到期前按以下步骤原子替换 `t3.tokenFile`（保持权限 `0600`）：

```sh
t3_token_file=/absolute/path/to/private/t3.token
t3_next_token_file=$(mktemp "${t3_token_file}.XXXXXX")
chmod 600 "$t3_next_token_file"
if t3 auth session issue --label t3-feishu \
  --scope orchestration:read --scope orchestration:operate --ttl 30d --token-only \
  > "$t3_next_token_file" && test -s "$t3_next_token_file"; then
  mv -f -- "$t3_next_token_file" "$t3_token_file"
else
  rm -f -- "$t3_next_token_file"
fi
```

替换后先体检，通过后重启服务：

```sh
node dist/cli.js doctor
systemctl --user restart t3-feishu.service
```

## 5. 常见问题排查

- **启动时收到「T3 连接异常」私聊告警**：仅在两种启动保护命中时发送：T3 orchestration 协议版本不是 `2`，或当前 T3 的 `environmentId` 与状态库历史环境不一致（防止串群）。运行 `node dist/cli.js doctor` 查看 `errors.t3` 与 `t3Version`（若为远端服务未启动或 token 过期，不会触发私聊告警，需直接查看 systemd 日志与 `doctor` 输出）；恢复兼容并成功启动后，桥会自动补发「T3 连接已恢复」私聊并清除告警指纹。
- **HTML 可视化没有以截图展示**：运行 `node dist/cli.js doctor` 检查 `chromiumAvailable` 是否为 `true`。若系统安装了浏览器但未自动探测到，可在 systemd unit 或运行环境中配置 `T3_FEISHU_CHROME_BIN=/path/to/chromium` 并重启服务；未安装 Chromium 时会自动降级为上传 `.html` 附件。
- **单人托管群发消息不触发（必须 `@机器人`）**：桥会实时校验群主身份、群人数（1 人）与机器人数（1 个）。如群内拉入了其他成员或第二个机器人，免 `@` 会自动失效，需 `@机器人` 发言或使用 `/allow` 授权群成员。
- **日志里频繁出现 `delivery.deferred` 或 `cot.deferred`**：通常是飞书限流（HTTP 429 / 平台限流码）或网络抖动触发了指数退避，待退避到期会自动恢复；如果持续失败，可通过 `review list` 检查是否有卡住的 `unknown` / `needs-review` 条目。
- **执行 `review retry/dismiss` 返回退出码 `73`**：表示 `t3-feishu.service` 正在运行并持有 `bridge.lock`。先停止服务再执行处置命令，完成后重新启动服务。
