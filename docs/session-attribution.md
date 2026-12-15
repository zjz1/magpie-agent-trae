# Trae 会话用量归因

本文记录 `magpie-agent-trae` 0.5.1 和 0.5.2 的会话归因修复：为什么 Trae 的 token 已出现在 Magpie 用量概览中，却不进入「用量 → 会话」，以及桥接如何补上缺失的会话键。

## 现象

Magpie 的「概览」汇总所有网关请求；「会话」只列出 `session` 非空的记录。Trae 请求经过桥接进入 Magpie 后，token 能正常记账，但早期记录没有 `session`，因此只贡献概览总量，不出现在会话列表。

0.5.1 之前的本机检查结果：

```text
usage.jsonl 当日 trae-local: 19 次调用，session 非空 0 次
GET /v1/magpie/usage: sessionCount=3，全部为 codex
桥接 /health: 19 次请求均有 usage，lastRequest.sessionHeader=null
```

这同时说明 token 明细没有丢失；缺的是会话标识。

## 根因

Magpie 的 usage 行按请求记录 token，字段 `session` 表示调用所属对话。Magpie 的说明指出，该字段来自 `X-Magpie-Session`，或 Claude Code、Codex、OpenCode 等客户端发送的会话头。Trae 的模型请求没有这些头，所以桥接只能把记录写成无会话。

本地 agent 的会话文件可以帮助 Magpie 显示会话名称或正文，但不是网关用量分组的必要条件。Trae 不在 Magpie 的本地会话读取器列表中，仿造 Codex/Claude 文件既不可靠，也不会自动把 usage 行关联起来。

## 方案

桥接按以下顺序解析会话 ID：

1. 显式请求头：`x-magpie-session`、`x-magpie-conversation`、`x-session-id` 等；
2. 请求体中的 `initial_user_message_id`、`conversation_id` 或嵌套的 `metadata` / `user_message_context` 字段；
3. 请求中存在消息 ID 或首条用户消息 ID 时，只读关联 Trae 渲染日志中的真实 `sessionId`；没有请求级 ID 时不扫描或猜测当前窗口。
4. 首条用户文本的加盐哈希 + 本地续接跟踪：保存多个历史指纹快照，按前缀或共享历史匹配已有会话；匹配不到时创建新 ID。

新会话的 ID 是随机生成的 `trae-<24位十六进制>`，哈希只用于判断是否属于同一会话；匹配不到时创建新 ID。同一首条消息的多个独立请求不会仅因开场相同而合并。

## 状态与隐私

状态文件为 `~/.config/magpie-trae/session-state.json`，默认既不按天数过期，也不按会话数量截断。它只包含：

- 随机生成的本地 salt；
- 会话 ID；
- 首条用户消息的 HMAC 哈希；
- 最近用户消息的哈希；
- 最后活跃时间和调用次数。

0.5.2 的状态为 v2，读取 v1 后自然迁移。每个会话最多保留 12 组指纹快照，每组最多 32 个近期哈希；会话本身不按数量或时间淘汰。哈希索引按记录增量更新，串行解析、原子替换与短时合并写入降低了重复遍历和磁盘开销。

不保存提示词、回复、工具结果或图片正文。状态文件随使用过的会话数线性增长，但单条记录有固定上限；只有显式配置 TTL 或数量上限时才会清理旧记录。状态文件损坏或手动删除时会自动重建；重建后旧会话可能被拆成新会话，但不会影响已经写入 Magpie 的账本。

## 边界

- 只影响升级后的新请求；历史无 `session` 的记录不会回填。
- Trae 若只发送此前未出现过的一条用户消息，桥接无法可靠判断它属于哪个旧会话，会创建新会话；曾在历史中出现的单条消息可做唯一匹配。压缩后只剩一条全新摘要且没有请求级关联 ID 时仍属于这一限制。
- 相同开场或多个会话共享相同消息时保留歧义，不按“最近活跃窗口”强行合并。
- 会话标题是否显示取决于 Magpie 的会话正文/标题能力；0.5.1 保证的是会话归集和 token 汇总。
- 设置 `"sessionAttribution": false` 可以关闭自动归因，只保留显式请求头透传。

## 验证

单元测试覆盖：历史增长时复用会话、不同开场分离、长会话截断后仍能续接、重启后从状态文件恢复、请求体 ID 优先、显式头优先、关闭自动归因和无用户文本时不生成会话。

真实 Magpie 验收会连续发送同一会话的两条请求，确认 `usage.jsonl` 中两行共享同一个 `trae-...` session，并确认 `/v1/magpie/usage` 的 `sessions` 数组出现该 `agent=trae-local` 会话。
