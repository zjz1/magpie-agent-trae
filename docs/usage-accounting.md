# Trae 用量统计：根因、修复与验证

本文记录 `magpie-agent-trae` 0.5.0 的用量统计修复。它解释为什么 0.4.1 在 Magpie 的 Usage 页里能看到 Trae 请求、却看不到 token 和费用，以及 0.5.0 为什么选择在桥接层补字段，而不是另建上报通道。

## 现象

在 Magpie 0.1.5282 上检查 `/v1/magpie/usage/requests?agent=trae-local&period=all`：

```text
total=420
all rows: in=0, out=0, cache_read=0, cost=0
endpoint: /v1/chat/completions
model: deepseek-v4.1-flash:1017
provider: ollama-cloud
```

同一模型由 Codex 通过 `/v1/responses` 发起的请求有正常 token，说明不是模型或 Magpie 价格表的问题，而是原生 Chat Completions 路径没有拿到 usage。

## 根因

Trae 通过本地桥接调用 Magpie 的 `/v1/chat/completions`。这是原生 Chat 请求，Magpie 会把请求体按原样转给上游的 OpenAI 兼容 Chat 接口。

OpenAI 兼容的流式 Chat 接口默认不返回 usage。只有请求带：

```json
{
  "stream": true,
  "stream_options": {
    "include_usage": true
  }
}
```

上游才会在流末尾发送一个 `choices: []` 的 usage chunk。Trae 默认不发 `stream_options`，所以 Ollama Cloud 不返回 usage，Magpie 的 `usageSniffer` 只能记下 0。

Codex 走 `/v1/responses` 时，Magpie 会在内部翻译成 Chat 请求并自动补 `stream_options.include_usage`，因此 Codex 的用量正常。这不是 Ollama Cloud 的独有问题，而是原生 Chat 转发路径的共同边界。

## 为什么不再用外部上报

Magpie 的 `POST /v1/magpie/usage/requests` 确实是给“客户端自己调用厂商、没有经过 Magpie”的请求补账用的。Trae 的请求已经经过 Magpie 网关：

```text
Trae -> 本地桥接 -> Magpie /v1/chat/completions -> Ollama Cloud
```

如果桥接再把这些调用 POST 回去，会产生两条记录：一条网关记录、一条 reported 记录。即使 rid 不同，调用次数和费用也会翻倍。因此 0.5.0 不使用该接口，而是修好网关已经能看到的那条请求。

## 修复

桥接在转发前只做一件事：

```js
if (body.stream) {
  body.stream_options = { ...body.stream_options, include_usage: true };
}
```

具体行为：

- 只对 `stream: true` 的 Chat 请求生效。
- 保留调用方已有的其他 `stream_options` 字段。
- 正常结束的 SSE 流按原始字节转发；仅在成功流缺少标准结束帧时补齐缺失的 `finish_reason` 或 `[DONE]`。
- 默认开启，可通过插件选项 `"includeUsage": false` 关闭。
- Magpie 的 usage sniffer 正常记账，不经过外部上报接口，不会重复计数。

桥接还会以只读方式解析响应中的 usage，写入 `/health` 的 `usage` 和 `lastRequest.usage`，用于确认“上游到底有没有返回 token”。这不参与 Magpie 记账，也不保存提示词或回复正文。

## 0.5.1 会话归因

0.5.0 解决了「概览有 token、会话页没有 Trae」中的 token 部分；0.5.1 继续补上会话键。根因是 Trae 不发送 `X-Magpie-Session` 等会话头，usage 行因此没有 `session`。桥接现在会优先使用显式头或请求体中的会话 ID，否则用加盐的用户消息哈希和本地续接状态匹配或创建 `trae-...` 会话。详细设计和边界见 [`session-attribution.md`](session-attribution.md)。

## 0.5.3 分页与检查

Magpie 的用量接口每页最多返回 500 条明细。0.5.2 及以前的 `usage` 命令直接请求 `limit=1000`，可能只拿到被截断的结果；如果零 token 行落在未读取部分，`--check` 也可能错误通过。

0.5.3 改为：

1. 先用 `limit=1` 读取当前期间的 `total`；
2. 再按 `limit <= 500` 和递增的 `offset` 读取明细；
3. 在结果中返回 `total`、`returned`、`complete`、`sampled` 和 `zeroTokens`；
4. 默认最多读取 5,000 条，显式 `--all` 最多读取 100,000 条；
5. 达到安全上限、接口提前结束或读取期间 `total` 变化时，将结果标记为不完整，并让 `--check` 返回退出码 2。

分页只调用本机 Magpie 网关，网关密钥仍不会发送到远程地址。历史 `usage.jsonl` 不会被改写。

## 0.5.4 流式终止帧保护

Trae 将 `3003` 定义为 `MODEL_FAIL`，界面中的 `SSE finish` 表示流结束阶段失败。Magpie 的公共问题 [`#5289`](https://github.com/yetone/magpie/issues/5289) 记录了一类相关现象：长上下文或工具调用时，上游以 HTTP 200 正常关闭，却没有发送 `finish_reason` 或 `[DONE]`；严格 OpenAI 客户端会把整轮判为未完成。

桥接现在会检查成功的 Chat SSE 响应。正常分片保持原字节不变；只有缺少标准结束帧且存在明确完成证据时才修复：

- 已有 `finish_reason` 但缺少 `[DONE]`：只追加 `data: [DONE]`。
- 工具调用参数已完整闭合，但缺少 `finish_reason`：补 `finish_reason: "tool_calls"`，再补 `[DONE]`。
- 上游发出明确的空增量结束提示，且已有文本或推理内容：补 `finish_reason: "stop"`，再补 `[DONE]`。
- 普通文本断尾、不完整工具参数、JSON 损坏或上游错误事件：不伪装成成功，只记录诊断。

`/health` 的 `streamRepair` 汇总和 `lastRequest.streamRepair` 只暴露状态、布尔值和计数，不包含提示词、回复或工具参数正文。

## 验证

### 单元测试

`npm test` 覆盖：

- 流式请求补 `include_usage`，并保留其他 `stream_options`。
- 非流式请求不补。
- 关闭选项后不补。
- 正常流保持原始 SSE 字节；缺少结束帧的成功流仅补齐标准结束帧。
- 完整工具调用断尾、缺失 `[DONE]`、`[DONE]` 前缺失 `finish_reason`、普通文本断尾、不完整工具参数和上游错误事件。
- `/health` 统计 prompt、completion、cache read 等 token。
- CLI 用量汇总和本地网关校验。
- 总数探测、超过 500 条的多页读取、安全上限、空结果、零 token 和 HTTP 错误。
- `--check` 对不完整样本返回退出码 2，使用 `--all` 完整读取后返回 0。

### 真实 Magpie 验收

`npm run acceptance` 使用临时用户目录、临时端口和本地夹具启动真实 Magpie。夹具只有在收到 `stream_options.include_usage` 时才返回 usage。验收检查：

```text
Real Magpie records token usage for a streamed Trae request
```

这说明补字段确实穿过了 Magpie 的原生 Chat 转发路径，并写入真实 usage ledger。

验收还包含：

```text
Real Magpie completes a missing SSE terminal frame before Trae
```

夹具在完整工具调用后直接断开，不发送 `finish_reason` 或 `[DONE]`；桥接必须在真实 Magpie 转发路径之后补齐标准结束帧。

### 真实 Ollama Cloud

在 Magpie 0.1.5282 和 `ollama-cloud/deepseek-v4.1-flash:1017` 上发起一次最小流式请求，返回：

```json
{
  "prompt_tokens": 37,
  "completion_tokens": 1,
  "total_tokens": 38
}
```

Magpie 随后记录：

```text
agent=trae-local
in=37
out=1
cost=0.00000615
```

同一轮还通过临时桥接复测，`/health` 显示 `promptTokens=37`、`completionTokens=1`，Magpie 的最新 `trae-local` 行同样为 `37/1`。

## 升级与回滚

升级到 0.5.0 后：

1. 重新安装插件或覆盖本地插件目录。
2. 重启 Magpie，让新的桥接进程加载。
3. 在 Trae 中发起一个新的流式对话。
4. 运行 `magpie-trae usage 7d`，确认零 token 条数不再增长。

历史行不会被重写。0.4.1 时期的 420 条零 token 记录没有原始 token 数据，不能用估算值回填；估算会让费用和上下文统计失真。需要历史数据时，应以当时的厂商账单为准。

如果某个供应商拒绝 `stream_options`，可设置：

```sh
magpie plugin options "github:zjz1/magpie-agent-trae" '{"port":3498,"includeUsage":false}'
```

关闭后该供应商可能继续显示 0 token。这是兼容性回退，不是推荐配置。

## 已知限制

- Trae 可能把一个用户回合拆成多次上游请求；Usage 记录的是上游请求级用量，不是用户对话级。
- 下游提前断开时，最后一个 usage chunk 可能没有到达；该次请求的 token 可能为 0 或不完整。
- 不同供应商对 `stream_options` 的支持不同。OpenAI 兼容接口通常支持，非兼容接口可能忽略或拒绝。
- 历史零 token 行不会被修改，也不会自动补账。
