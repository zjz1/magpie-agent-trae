# 上游项目说明 / Upstream Notice

## 中文

本项目基于 [lmy414/magpie-agent-trae](https://github.com/lmy414/magpie-agent-trae) v0.4.1（commit `52c9f5b37444e8e6cfa7c6dba44e1f05b82f3f0d`）修改。上游项目使用 MIT License。

0.5.0 主要增加了：

- Trae 流式 Chat Completions 请求的 token 用量统计；
- 桥接 `/health` 中的 usage 诊断信息；
- `magpie-trae usage` 用量查询命令；
- 对应的单元测试、真实 Magpie 验收测试、文档和 CI。

0.5.1 增加了 Trae 请求的自动会话归因：在 Trae 不发送会话头时，桥接使用请求体中的会话 ID，或根据首条用户文本的加盐哈希和本地续接状态生成稳定的 `X-Magpie-Session`。状态文件只保存会话 ID、哈希、时间和调用次数，不保存提示词或回复正文。

模型目录同步、Trae 凭据读取、Trae 账号模型写入和恢复逻辑沿用上游实现。

0.5.2 拆分身份、指纹归因与状态存储，新增真实会话 ID 只读关联、多快照续接及 Windows 3.4.33 单库适配。相关实现由本仓库维护；原生构建哈希和兼容性事实参考上游 v0.4.4/v0.4.5。

感谢 lmy414 和 magpie-agent-trae 原项目的所有贡献者，提供了 Trae CN 接入 Magpie 的模型同步、凭据处理和本地桥接基础。感谢 Magpie 提供 Agent 插件接口、网关、Usage 记录和 provider 路由能力。感谢 magpie-community/plugins 提供 Trae 登录信息解码的参考实现。

第三方代码与素材：

- `vendor/trae-client-codec.mjs` 复用自 `magpie-community/plugins` 的 `packages/trae/index.mjs`，来源版本为 `bc9f611e346a29d92e4ef96f225b8f73c2abbfca`，许可证见 `vendor/LICENSE-magpie-community`。
- `assets/trae.svg` 使用 Magpie 官方仓库中的 Trae 图标路径 `internal/gui/assets/icons/trae.svg`。Trae 图标及名称归其权利人所有。

更多说明见 `THIRD_PARTY.md` 和 `ASSET_NOTICE.md`。

本项目继续使用 MIT License，并保留上游版权声明。再分发时请保留 `LICENSE`、`NOTICE.md`、`THIRD_PARTY.md` 和 `ASSET_NOTICE.md`。

## English

This project is a modified version of [lmy414/magpie-agent-trae](https://github.com/lmy414/magpie-agent-trae), based on upstream v0.4.1 (commit `52c9f5b37444e8e6cfa7c6dba44e1f05b82f3f0d`). The upstream project is MIT licensed.

Version 0.5.0 adds streaming token accounting for Trae Chat Completions requests, usage diagnostics on the bridge `/health` endpoint, the `magpie-trae usage` command, and the related unit tests, real-Magpie acceptance coverage, documentation and CI.

Version 0.5.1 adds automatic session attribution for Trae requests. When Trae sends no session header, the bridge uses a request-body conversation ID or derives a stable `X-Magpie-Session` from a salted first-user hash and local continuation state. The state file stores only session IDs, hashes, timestamps and call counts, never prompt or reply text.

The model catalog sync, Trae credential handling, account model writes and rollback logic remain based on the upstream implementation.

Version 0.5.2 separates identity, fingerprint attribution and state storage, adds read-only real-session correlation, multi-snapshot continuation and Windows 3.4.33 single-library support. These changes are maintained here; native build hashes and compatibility facts refer to upstream v0.4.4/v0.4.5.

Thanks to lmy414 and all upstream contributors for the Trae CN model sync, credential handling and local bridge foundation; to Magpie for its Agent interface, gateway, usage ledger and provider routing; and to magpie-community/plugins for the Trae login-state decoder reference.

Third-party code and assets:

- `vendor/trae-client-codec.mjs` is reused from `magpie-community/plugins` `packages/trae/index.mjs` at `bc9f611e346a29d92e4ef96f225b8f73c2abbfca`; see `vendor/LICENSE-magpie-community`.
- `assets/trae.svg` uses the Trae icon path from Magpie’s official repository at `internal/gui/assets/icons/trae.svg`. The Trae icon and name belong to their respective owners.

See `THIRD_PARTY.md` and `ASSET_NOTICE.md` for details.

This project remains under the MIT License and retains the upstream copyright notice. Redistributions should keep `LICENSE`, `NOTICE.md`, `THIRD_PARTY.md` and `ASSET_NOTICE.md`.
