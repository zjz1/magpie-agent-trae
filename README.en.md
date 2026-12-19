# Magpie Agent for Trae CN

[中文](README.md)

Use Magpie models and routing groups from Trae CN’s model picker. Automatically synced entries end in `· Magpie`. This guide covers plugin version 0.5.4, including streaming terminal-frame protection, paginated usage, credential-rotation detection, batch write backoff and stale-entry cleanup.

This project is a modified version of [`lmy414/magpie-agent-trae`](https://github.com/lmy414/magpie-agent-trae), based on upstream v0.4.1 (commit `52c9f5b`). Usage accounting, session attribution, diagnostics, compatibility work and documentation are maintained in this project. See [`NOTICE.md`](NOTICE.md) for the original authors, contributors and third-party notices.

Native-layout support currently covers Windows 3.4.28/3.4.33/3.4.36 and macOS 3.4.28/3.4.32, including single-library builds. Windows 3.4.36 has passed real catalog credential verification, model write/readback, a temporary-model create/update/delete smoke test and provider add/remove synchronization. macOS layout support has fixture-level verification only.

## Compatibility

Native sync requires a verified or candidate Trae CN build. The sync process checks native-library SHA-256 hashes and layout before writing models. A candidate build must also decode an existing account catalog credential; otherwise it fails closed without writes.

| Platform and Trae CN version | Integration | Validation |
| --- | --- | --- |
| Windows 3.4.18 | Native sync on verified installs | Catalog sync and DeepSeek chat are verified. |
| Windows 3.4.20 | Native sync on verified installs | Model creation, updates, deletion and readback are verified. |
| Windows 3.4.24 | Native sync on verified installs | Credentials and the sign-in session are verified. A temporary model created during testing was removed. |
| Windows 3.4.25 (build 2.3.108162) | Native sync on verified installs | Background sync and Trae account catalog readback are verified for four existing models. |
| Windows 3.4.28 | Native sync on verified installs | Native-layout and credential-scanner unit tests pass; the client itself has not been tested. |
| Windows 3.4.33 | Native sync with a single `harness.dll` | Installation discovery, native-library hashes and read-only credential adaptation are verified; model-catalog write regression is still pending. |
| Windows 3.4.36 | Native sync with a single `harness.dll` | Real catalog credential verification, eight-model write/readback, a temporary-model create/update/delete smoke test and provider add/remove synchronization have passed. |
| macOS 3.4.20 | Native sync on standard installs | Model addition and removal are verified, including unchanged client files and a valid application code signature. |
| macOS 3.4.28, 3.4.32 | Native sync on standard installs | Layout unit tests only; not yet verified on macOS hardware. |
| Other versions or builds (including macOS 3.4.24 and 3.4.25) | Manual setup | Native sync is unverified. |
| Linux | Desktop integration is unverified | Portable unit tests can run on Linux. |

The standard Windows path is `%LOCALAPPDATA%\Programs\Trae CN`. The plugin also discovers Windows installs registered at other paths. For a moved installation, set `TRAE_APP` to the resources directory containing `product.json`. Thanks to CN-P5 for sharing the Windows multi-drive discovery approach in [Magpie Trae Evergreen](https://github.com/CN-P5/magpie-trae-evergreen).

The standard macOS locations are `/Applications/Trae CN.app` and `~/Applications/Trae CN.app`. Use manual setup for macOS installs at other locations.

## Installation

Install and sign in to Trae CN, then configure a working model in Magpie. Install the plugin with this command.

```sh
magpie plugin add "github:zjz1/magpie-agent-trae"
```

You can also download the current `magpie-agent-trae-<version>.tgz` from the release page, verify its SHA-256 checksum, and extract it. Run `magpie plugin add .` from the extracted `package` directory. [Releases](https://github.com/zjz1/magpie-agent-trae/releases)

The GitHub command above has no `#tag`, so it follows the repository's default branch. A fixed tag such as `#vX.Y.Z` is useful for exact reproducibility, but it stays on that tag and will not discover newer commits. GitHub plugins do not update silently by default; to let Magpie update this one automatically, run:

```sh
magpie plugin autoupdate magpie-agent-trae on
```

Enable Trae on Magpie’s Agents page. If Trae is hidden, expand the remaining agents at the bottom of the list. The plugin uses `dir: '~/.trae-cn'` for discovery on Windows and macOS. `~/.trae-cn` is Trae’s cross-platform product data directory.

### Upgrading an older or pinned installation

Check whether the installed spec is pinned to a tag:

```sh
magpie plugin list --json
```

If the spec contains any fixed `#vX.Y.Z` tag, it will not discover later commits. Reinstall without a tag and enable Magpie's automatic updates:

```sh
magpie plugin add "github:zjz1/magpie-agent-trae"
magpie plugin autoupdate magpie-agent-trae on
```

If you prefer manual updates, still reinstall with the command above, then run `magpie plugin update` when needed. That command updates every installed plugin, not only this one.

### Native sync

Once the initial sync finishes, open Trae’s model picker and select an entry ending in `· Magpie`. Installation requires no Trae restart.

**An already-open picker keeps its current list.** After adding or removing a model in Magpie, wait for sync to finish, then close and reopen the picker. Switching projects or restarting Trae also makes Trae re-read the catalog. This behavior applies on both Windows and macOS.

When a Magpie provider change alters the model IDs, names, or capabilities exposed to agents, the plugin watches `connection.json` and updates Trae's catalog. Check that `magpie-trae status` reports `sync.state=synced` before reopening the picker or restarting Trae. If only an upstream API key, account, or real endpoint changes while model IDs stay the same, Trae needs no update: requests still go to the local bridge and Magpie routes them to the new upstream.

`sync.state=manual` means native sync is unavailable for this Trae build. The status reports the reason and desired model count; manage those entries in Trae manually.

### Manual setup

Run `magpie-trae setup` for the local bridge URL and token, then `magpie-trae models` for the available model IDs. From a source checkout, you can use `node cli.mjs setup` and `node cli.mjs models`.

Under **Settings → Models** in Trae, add an OpenAI Chat Completions custom model, enable the full URL option, and enter the bridge URL, local token, and model ID. Add, edit, or remove these entries in Trae’s settings. [Trae model settings](https://docs.trae.cn/work_models)

Keep Magpie running and Trae signed in. Restart Magpie after moving or upgrading Trae so the plugin can detect the installation again. Install only one of the standalone and community packages to avoid two runtimes managing the same configuration.

## Features

Catalog and capability sync, along with cleanup on model removal or disconnect, apply to builds with native sync. Manually configured models can also use the local bridge.

| Feature | Behavior |
| --- | --- |
| Model catalog | Syncs Magpie models and routing groups for selection in Trae |
| Model capabilities | Syncs image support, context length, output length, and reasoning effort levels |
| Request forwarding | Preserves streaming, images, tool calls, and reasoning parameters |
| Catalog updates | Writes to the Trae account catalog and reads it back. Trae re-reads the catalog when you reopen the picker, switch projects, or restart Trae |
| Removal and disconnect | Deletes unedited entries the plugin created and restores the previous configuration of entries it adopted |
| Library | Syncs selected rules, skills, and MCP servers from Magpie Library. On macOS, only rules and skills sync automatically |

Image support, tool calls, and reasoning depend on the upstream model. The bridge passes through upstream errors such as expired plans, rate limits, and insufficient balances.

### macOS Library limitation

`$APPDATA` is empty on macOS, so `$APPDATA/Trae CN/User/mcp.json` expands to the absolute path `/Trae CN/User/mcp.json`. Magpie hits a read-only filesystem error when it tries to create `/Trae CN`, so it cannot write the MCP configuration automatically. Rules and skills use `~/.trae-cn` and still sync.

## How it works

The diagram shows how the plugin routes chat requests, syncs the catalog, and uses credentials. Trae reads the synced catalog when you reopen the model picker, switch projects, or restart Trae. Diagram labels are in Chinese.

![Magpie and Trae chat routing, catalog sync, and credential use](assets/architecture.zh-CN.svg)

### How models reach Trae

`connect()` returns the Magpie gateway URL, key, and selected model capabilities. The Magpie host writes them to `~/.config/magpie-trae/connection.json`. Trae’s discovery directory is separate, so clearing the model selection leaves that directory in place. [`trae.agent.js`](trae.agent.js)

The sync process converts selected models to Trae custom model entries and writes them to Trae’s account service. The entries point to the local bridge. The plugin calls the model management API using the existing local Trae session and leaves Trae’s SQLite model cache untouched. [`sync.mjs`](sync.mjs), [`trae-api.mjs`](trae-api.mjs)

Trae requires its native encoding for the local token and the empty secret key (SK). The plugin checks the SHA-256 hashes of two installed native libraries (DLLs on Windows and dynamic libraries on macOS) and reads the encoding parameters from them. The package excludes Trae’s libraries and embedded keys. [`trae-local-token.mjs`](trae-local-token.mjs)

### How chat requests are forwarded

Trae’s cloud still orchestrates TraeWork sessions. Model requests reach the local bridge through Trae’s reverse tunnel, then Magpie calls the upstream according to its provider and routing configuration.

The bridge listens on `127.0.0.1:3498` by default and accepts only local requests. It rejects browser `Origin` headers and checks the local `Host`, local token, and selected model ID. It forwards with the Magpie gateway key and preserves the request body and response stream. Streaming requests get `stream_options.include_usage: true`, so the upstream returns token usage. Normal SSE chunks stay byte-for-byte unchanged; only a successful stream missing its standard terminal frame gets `finish_reason` or `[DONE]` added from explicit completion evidence. If the downstream connection closes early, the bridge closes the corresponding upstream request. [`bridge.mjs`](bridge.mjs)

### Sync and rollback

The diagram shows how the plugin syncs models, when Trae reads the catalog, and how the plugin rolls back changes on model removal or disconnect. Diagram labels are in Chinese.

![Model sync, when Trae reads the catalog, and disconnect rollback](assets/lifecycle.zh-CN.svg)

The sync process watches the connection configuration, with a 5-second check and 60-second reconciliation as fallbacks. A catalog change enters a serialized reconciliation immediately; API requests and readback take additional time. Unchanged models are not rewritten. Manual mode still updates status but never calls Trae cloud write APIs. [`sync.mjs`](sync.mjs)

The plugin records each pending write before calling the API, then verifies it by reading the catalog. If a response is lost, the next sync checks the catalog before deciding whether to retry. On removal or disconnect, the plugin acts only on entries in the journal. It preserves user-edited entries and reports `model_edited_in_trae`. If the account changes, the plugin stops using the old account’s journal.

Batch model writes are spaced about 250ms apart by default. Limited backoff is applied to 429, 5xx and explicit temporary network failures. If an add cannot be verified by reading the catalog back, it stays pending for the next reconciliation instead of being retried blindly in the same batch.

If an old port or installation left unused `· Magpie` entries, run `magpie-trae cleanup` to preview them. It considers only loopback entries that are not journaled, not in the current selection and whose bridge does not answer. Deletion happens only with the explicit `magpie-trae cleanup --apply` command.

## Rollback and uninstall

- For manual setup, disable Trae in Magpie and remove unwanted manual entries under **Settings → Models** in Trae before uninstalling.
- For native sync, disable Trae in Magpie and wait for the sync status to become `disconnected` before uninstalling. Keep `managed-models.json` until rollback finishes.

### Legacy client cleanup

The plugin modifies Trae client files only when you run the command to clean up 0.3.x leftovers.

Older Windows installs may have a loader appended to `out/main.js`. For a standard Windows install, run `node cli.mjs restore-client` from a source checkout. The command removes the loader suffix only if it exactly matches the old version and deletes `out/magpie-model-refresh.cjs`. On macOS, the command reports `not_needed`.

## Sessions and usage

Magpie records bridge requests under `trae-local`. The Usage overview sums every request; the Sessions view only includes rows whose `session` is non-empty. The bridge attributes each request automatically:

The bridge uses request-correlated read-only Trae session lookup, multiple fingerprint snapshots for compacted histories, and conservative handling of ambiguous requests. It does not infer identity from the active window or a short time interval. A compacted request containing only one brand-new summary and no request-level correlation ID still creates a conservative new session. Set `"traeSessionSource": false` to disable only log correlation, or `"sessionAttribution": false` to disable all generated attribution. Historical usage is never rewritten.

- an explicit session header wins;
- a request-body `initial_user_message_id` or `conversation_id` is used next when present;
- otherwise the bridge matches local session state using salted user-message hashes and historical snapshots, and creates a new `trae-...` ID when there is no unique match.

The bridge stores only session IDs, hashes, timestamps and call counts, never prompts, replies or image bytes. The state file is `session-state.json` in the same directory. It is retained without an age or session-count limit by default, so all session-attribution records stay available; each record has a fixed upper bound, so the file grows linearly with the number of sessions. Set `"sessionAttribution": false` to disable automatic attribution; explicit headers still pass through. The bridge does not import Trae’s local history. Magpie settings control conversation text recording.

See [`docs/session-attribution.md`](docs/session-attribution.md) for the root cause, limits and acceptance record.

### Token usage

Trae uses native `/v1/chat/completions`. An OpenAI-compatible streaming endpoint returns token usage only when the request carries `stream_options.include_usage: true`; Trae does not send it by default. Without that field, a call can still appear on Magpie’s Requests page while its `in`, `out` and cost remain 0.

The bridge adds that field before forwarding. Magpie’s own usage sniffer then counts the call under `trae-local`. This does not use `POST /v1/magpie/usage/requests`: that endpoint is for calls that did not go through Magpie, and reporting these bridge calls again would double-count them. The bridge also attributes new requests to Magpie’s Sessions view; historical rows without a session are not rewritten.

Restart Magpie after upgrading so the new bridge loads. Historical zero-token rows are not rewritten; only new requests carry tokens. Check the last 7 days with:

```sh
magpie-trae usage 7d
magpie-trae usage 30d --json
magpie-trae usage 7d --check
magpie-trae usage 30d --all
```

The command probes the total first, then reads at most 500 rows per page. The default safety limit is 5,000 rows; `--all` raises it to 100,000. Results are marked incomplete when the safety limit is reached or the total changes during pagination. `--check` exits with code 2 when there are no records, any zero-token rows or an incomplete result, so scripts do not receive a false pass from a sample. The bridge also exposes the latest request’s token counts in `/health` as `usage` and `lastRequest.usage`.

If a provider rejects `stream_options`, set the plugin option `"includeUsage": false`. The bridge then stops adding it, but that provider may keep showing 0 tokens. See [`docs/usage-accounting.md`](docs/usage-accounting.md) for the root cause and verification record.

After a request, run `node cli.mjs status` to see `lastRequest.sessionHeader`, `lastRequest.sessionSource` and `lastRequest.usage`. `sessionHeader` shows the header name the bridge recognized and is `null` for automatic attribution. `sessionSource` is `header`, `body`, `first-user`, `continuation` or `none`.

`/health` also exposes `streamRepair` totals and `lastRequest.streamRepair`. The latter contains only state, booleans and counters, never response text. It helps determine whether a Trae stream-end error coincides with an upstream stream missing `finish_reason` or `[DONE]`.

## Diagnostics

Run `magpie-trae status` for bridge and sync status, `magpie-trae sync` for an immediate reconciliation, `magpie-trae cleanup` to preview stale loopback entries, `magpie-trae models` for models available through the bridge, and `magpie-trae usage 30d` for Trae rows on Magpie’s Usage page. From a source checkout, use the corresponding `node cli.mjs` subcommands.

| File | Location |
| --- | --- |
| Connection configuration | `~/.config/magpie-trae/connection.json` |
| Model recovery journal | `managed-models.json` in the same directory |
| Sync status | `sync-status.json` in the same directory |
| Session attribution state | `session-state.json` in the same directory |

`~` denotes the current user’s home directory, which is `%USERPROFILE%` on Windows. `node cli.mjs restore-client` is only for the separate cleanup of 0.3.x Windows leftovers. To roll back model configuration, follow the uninstall steps above.

Connection configuration and recovery journals may contain credentials. For issue reports, share the plugin and Trae versions, error codes, and status information with credentials removed.

## Development and validation

Run `npm test` with Node.js 20 or later. No npm dependencies are required. Use `npm pack` to check the package contents. macOS compatibility has fixture-level verification only.

`npm run acceptance` requires an installed Magpie and its Bun host. The script uses a temporary home and local test servers to check Agent registration, catalog changes, forwarding, explicit and automatic session grouping, streaming token usage, repair of a missing SSE terminal frame, usage pagination and Library restoration. Its fixture returns usage only when it receives `include_usage`, so it verifies that the bridge’s field actually makes Magpie record tokens. It does not call real model accounts.

`3003` is Trae’s `MODEL_FAIL` code, and `SSE finish` identifies a stream-end failure. The bridge now repairs missing standard terminal frames in successful Chat SSE streams, with real-Magpie acceptance coverage for a complete tool call that ends without one. This addresses the missing-terminal-frame class; Trae cloud HTTP 500 responses, tool-result continuation failures and the remaining root cause in a real Trae long session are not fully confirmed.

## License and sources

The project uses the MIT license and ships without Trae client files. See the license, the upstream notice, the attribution for the reused community login-state decoder, and the notice for the Trae icon. [LICENSE](LICENSE), [NOTICE.md](NOTICE.md), [THIRD_PARTY.md](THIRD_PARTY.md), [ASSET_NOTICE.md](ASSET_NOTICE.md)

The adapter uses Magpie’s Agent interface and references the community plugins. [Magpie Agent docs](https://usemagpie.ai/docs/plugins#agents), [Magpie community plugins](https://github.com/magpie-community/plugins)
