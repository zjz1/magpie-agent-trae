# Magpie Agent for Trae CN

[中文](README.md)

Use Magpie models and routing groups in local Trae CN tasks and track their usage. Version 0.5.6 can update existing managed models on selected Windows builds of 3.4.38, 3.4.42, 3.4.44 and 3.4.45. Management is manual by default; add new entries in Trae.

This project is a modified version of [`lmy414/magpie-agent-trae`](https://github.com/lmy414/magpie-agent-trae), based on upstream v0.4.1 (commit `52c9f5b`). Usage accounting, session attribution, diagnostics, compatibility work and documentation are maintained in this project. See [`NOTICE.md`](NOTICE.md) for the original authors, contributors and third-party notices.

Native-layout support currently covers Windows 3.4.28/3.4.33/3.4.36 and macOS 3.4.28/3.4.32, including single-library builds. Windows 3.4.36 has passed real catalog credential verification, model write/readback, a temporary-model create/update/delete smoke test and provider add/remove synchronization. macOS layout support has fixture-level verification only.

## Compatibility

**Select a local task.** The default bridge listens on `127.0.0.1:3498`. In a cloud task that address refers to the cloud environment itself, not your desktop. Check where the task runs rather than relying on the IDE or Agent label.

**After a Trae update**, an unrecognized version does not disable local forwarding, streaming or usage tracking. Existing models can still work if their endpoints and IDs match. Automatic catalog writes require a listed build. Other builds fall back to manual management without deleting existing entries.

Full automatic sync requires a verified or candidate Trae CN build. Experimental updates to existing entries have separate build and module SHA-256 checks and do not enable full sync.

| Platform and Trae CN version | Integration | Validation |
| --- | --- | --- |
| Windows 3.4.18 | Native sync on verified installs | Catalog sync and DeepSeek chat are verified. |
| Windows 3.4.20 | Native sync on verified installs | Model creation, updates, deletion and readback are verified. |
| Windows 3.4.24 | Native sync on verified installs | Credentials and the sign-in session are verified. A temporary model created during testing was removed. |
| Windows 3.4.25 (build 2.3.108162) | Native sync on verified installs | Background sync and Trae account catalog readback are verified for four existing models. |
| Windows 3.4.28 | Native sync on verified installs | Native-layout and credential-scanner unit tests pass; the client itself has not been tested. |
| Windows 3.4.33 | Native sync with a single `harness.dll` | Installation discovery, native-library hashes and read-only credential adaptation are verified; model-catalog write regression is still pending. |
| Windows 3.4.36 | Native sync with a single `harness.dll` | Real catalog credential verification, eight-model write/readback, a temporary-model create/update/delete smoke test and provider add/remove synchronization have passed. |
| Windows 3.4.38 (2.3.119685) | Manual by default; experimental updates to existing entries | Build detection and simulated readback tested, not live account writes. No initial provisioning. |
| Windows 3.4.42 (2.3.122315) | Manual by default; experimental updates to existing entries | Build detection and simulated readback tested, not live account writes. No initial provisioning. |
| Windows 3.4.44 (2.3.124243) | Manual by default; experimental updates to existing entries | Picker discovery and local chat tested. Catalog changes simulated only. No initial provisioning. |
| Windows 3.4.45 (2.3.125734) | Manual by default; experimental updates to existing entries | Local requests and usage verified. A separate tool renamed and restored one entry. Resident writes and persistence after a Trae restart have not been verified live. |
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

Starting with 0.5.6, Git archives and npm packages ship the same files. A full clone still includes development files. Local paths and GitHub are separate installation sources. For marketplace recognition, use the GitHub spec above and avoid registering both copies.

If Magpie lists `.github/workflows/ci.yml`, `scripts/magpie-acceptance.mjs` or `test/` during the plugin check, the directory includes development files. CI downloads and verifies a Magpie test binary. The acceptance and bridge tests contact local fixtures. The plugin does not need these files at runtime.

For a runtime-only install, download `magpie-agent-trae-<version>.tgz` and `SHA256SUMS.txt` from [Releases](https://github.com/zjz1/magpie-agent-trae/releases), verify the SHA-256 checksum and extract into a dedicated permanent location. Run `magpie plugin add .` from the extracted `package` directory. Keep that directory in place and update local installs manually. Review any findings in other files separately.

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

### Full native sync (supported builds only)

Once the initial sync finishes, open Trae’s model picker and select an entry ending in `· Magpie`. Installation requires no Trae restart.

**Confirm the write before refreshing the picker.** After adding or removing a model in Magpie, wait for sync to finish, then close and reopen the picker. If changes are still missing, try switching projects or restarting Trae. A restart can reload saved entries but cannot create or update them.

When a Magpie provider change alters the model IDs, names, or capabilities exposed to agents, the plugin watches `connection.json` and updates Trae's catalog. Check that `magpie-trae status` reports `sync.state=synced` before reopening the picker or restarting Trae. If only an upstream API key, account, or real endpoint changes while model IDs stay the same, Trae needs no update: requests still go to the local bridge and Magpie routes them to the new upstream.

`sync.state=manual` means the plugin is not writing the catalog. The build may be unsupported, the experiment may be off, or there may be no managed records. The plugin detects in-place version changes. Entering manual mode does not delete existing entries.

**Windows 3.4.38 / 3.4.42 / 3.4.44 / 3.4.45**: Run `magpie-trae sync` to see the bridge URL and available model IDs. Try existing entries first if their endpoint and ID still match. For frequent provider changes, use an existing Magpie routing group ID in Trae and change its target in Magpie without changing the group ID. Add or remove model IDs manually in Trae.

**Read-only check**: Run `magpie-trae compat` before and after sending a message in a local task. For `4028 / ConnectionRefused` with no increase in `received`, check the execution environment, Magpie and the port first. Otherwise compare `rejected`, `requests` and `withUsage`. Check `lastInboundAt` and `lastRequestAt` (UTC) before attributing an earlier HTTP 200 to a new request. Counters reset on bridge restart. `catalogSupport` describes the CLI, while `bridgeVersion` and `runtimeSync` describe the running plugin. A successful request does not prove account synchronization.

In `status`, `sync.catalogChanged` compares the current Magpie catalog with the target of the last warning-free sync, not the live Trae account. The field is omitted without a baseline. In manual mode, the `sync` command reports the bridge model count or `null` when unavailable.

### Windows 3.4.38 / 3.4.42 / 3.4.44 / 3.4.45: experimental updates to existing entries

`syncExistingModels` is off by default. Enabling it lets the resident plugin change **model settings in your Trae account**. Start with one model in a test account. A single rename was visible in both Settings and the picker. If the picker looks stale, open Settings → Models and reopen the picker. Trae controls refresh timing.

**Limit sync to one model:** Set `syncManagedModelId` to the full ID (e.g. `provider/team/model`, not a display name or a `group/` ID) before enabling `syncExistingModels`. `sync.scope=single` means only that model is checked. The plugin can update its name and capabilities or restore it if previously disabled by the plugin. It will not switch providers, disable or create entries. Missing or invalid IDs pause sync. On `trae_scoped_journal_pending`, check outstanding catalog operations first. **An empty ID removes the limit.** Turn off `syncExistingModels` before clearing the ID to stop the experiment.

- Only previously created, fully journaled entries for the same account, tenant and bridge endpoint qualify. Manual, adopted, edited, missing or conflicting entries are skipped.
- Trae uses the display name in its model menu. The plugin normally adds “· Magpie” to the name supplied by Magpie. Renaming alone does not switch models or providers. A manual rename in Trae does not update Magpie; the plugin skips the entire entry while its name differs from the last synced value.
- Without a single-model limit, matching entries can receive name and capability updates. Removal from Magpie attempts to disable rather than delete the entry. Adding the same ID back attempts to restore it. Disconnecting or turning the experiment off does not undo prior changes. New IDs and empty catalogs require manual setup.
- `syncProviderChanges` is off by default and also requires `syncExistingModels`. The plugin matches the entire suffix after the first slash, for example `a/team/model` to `b/team/model`. On repeated switches it prefers a single active source, setting aside old entries only when both the journal and Trae confirm they are disabled. A sole disabled source can still be reused. Groups and ambiguous sources or destinations follow normal addition/removal rules without changing IDs. Future requests may go to a different provider. Turning this off does not undo previous changes.
- When both entries are journaled, each keeps its ID. The plugin checks the destination configuration and enabled status before disabling the source. If you see `trae_replacement_not_ready`, check for a missing, edited or conflicting destination. The source stays enabled in Trae, but an ID removed from Magpie cannot serve requests. With only the source journaled, in-place ID changes remain unverified on a live account.
- After an upgrade, the plugin can confirm an earlier addition or update by reading it back. This does not enable first-time creation on the newer build. When returning to a fully supported build, the resident plugin checks outstanding managed updates first. For `trae_native_change_unconfirmed` or `trae_managed_update_unconfirmed`, check the original account catalog before taking action. Do not delete the journal or add a duplicate.
- `sync.state=managed` means one reconciliation of existing entries finished, not that every model synced. Inspect `reassigned`, `updated`, `disabled`, `restored` and `warnings`. On `trae_managed_update_unconfirmed`, check the Trae catalog before making further changes. In this mode `magpie-trae sync` reports status only; the resident plugin schedules updates.
- The resident plugin waits for its own listener before publishing entries. A busy port reports `trae_bridge_not_listening`. The listener retries after unexpected closure, but not after an intentional stop.
- Missing enablement status, conflicting group records or changes to monitored fields stop the current round.

### Manual setup

Run `magpie-trae setup` for the local bridge URL and token, then `magpie-trae models` for the available model IDs. From a source checkout, you can use `node cli.mjs setup` and `node cli.mjs models`.

Under **Settings → Models** in Trae, add an OpenAI Chat Completions custom model, enable the full URL option, and enter the bridge URL, local token, and model ID. Add, edit, or remove these entries in Trae’s settings. [Trae model settings](https://docs.trae.cn/ide_custom-models)

**Model discovery**: If the add-model dialog supports discovery, select OpenAI Chat Completions, turn off Full URL, enter `http://127.0.0.1:3498/v1` (adjust the port if needed) and the local bridge marker, then open the model ID picker. If it stays empty, use the full URL instructions above. Discovery does not save, edit or delete account entries.

Compare `magpie-trae compat` before and after. `catalogReads` counts successful list requests, `lastCatalogAt` records their latest time, `chatReceived` counts inbound chat POSTs, and `received` covers all non-health requests. Discovery does not generate inference usage. Missing counters on older bridges appear as `null`. `catalogReason` describes the detected installation; `runtimeCode` describes the running plugin.

The plugin retries discovery every minute if no installation directory was found at startup. Restart Magpie after moving an already detected installation. If native sync reports `trae_model_create_unverified`, check the catalog first. The pending record prevents duplicate creation; do not delete it. Install only one package to avoid competing runtimes.

## Features

Catalog and capability sync, along with cleanup on model removal or disconnect, apply to builds with native sync. Manually configured models can also use the local bridge.

| Feature | Behavior |
| --- | --- |
| Model catalog | Syncs Magpie models and routing groups for selection in Trae |
| Model capabilities | Syncs image support, context length, output length, and reasoning effort levels |
| Request forwarding | Preserves streaming, images, tool calls, and reasoning parameters |
| Catalog updates | Reads back changes after writing. The picker may take longer to refresh |
| Removal and disconnect | Full automatic sync only: deletes unedited entries the plugin created and restores the previous configuration of entries it adopted |
| Library | Syncs selected rules, skills, and MCP servers from Magpie Library. On macOS, only rules and skills sync automatically |

Image support, tool calls, and reasoning depend on the upstream model. The bridge passes through upstream errors such as expired plans, rate limits, and insufficient balances.

### macOS Library limitation

`$APPDATA` is empty on macOS, so `$APPDATA/Trae CN/User/mcp.json` expands to the absolute path `/Trae CN/User/mcp.json`. Magpie hits a read-only filesystem error when it tries to create `/Trae CN`, so it cannot write the MCP configuration automatically. Rules and skills use `~/.trae-cn` and still sync.

## How it works

The diagram shows chat routing, catalog updates and credential use in full automatic sync mode. Diagram labels are in Chinese.

![Magpie and Trae chat routing, catalog sync, and credential use](assets/architecture.zh-CN.svg)

### How models reach Trae

`connect()` returns the Magpie gateway URL, key, and selected model capabilities. The Magpie host writes them to `~/.config/magpie-trae/connection.json`. Trae’s discovery directory is separate, so clearing the model selection leaves that directory in place. [`trae.agent.js`](trae.agent.js)

The sync process converts selected models to Trae custom model entries and writes them to Trae’s account service. The entries point to the local bridge. The plugin calls the model management API using the existing local Trae session and leaves Trae’s SQLite model cache untouched. [`sync.mjs`](sync.mjs), [`trae-api.mjs`](trae-api.mjs)

Full automatic sync checks installed native libraries for the detected build. The package excludes Trae’s libraries and embedded keys. Experimental updates to existing entries change model settings without generating new credentials. [`managed-catalog.mjs`](managed-catalog.mjs)

### How chat requests are forwarded

Session orchestration and task execution are separate. The diagram assumes requests can reach the desktop bridge. The plugin does not provide a tunnel from cloud tasks to your computer. Once a request reaches the local bridge, Magpie routes it to the configured provider.

The bridge listens on `127.0.0.1:3498` by default and accepts only local requests. It rejects browser `Origin` headers and checks the local `Host`, local token, and selected model ID. It forwards with the Magpie gateway key and preserves the request body and response stream. Streaming requests get `stream_options.include_usage: true`, so the upstream returns token usage. Normal SSE chunks stay byte-for-byte unchanged; only a successful stream missing its standard terminal frame gets `finish_reason` or `[DONE]` added from explicit completion evidence. If the downstream connection closes early, the bridge closes the corresponding upstream request. [`bridge.mjs`](bridge.mjs)

### Sync and rollback

The diagram shows catalog writes and rollback in full automatic sync mode, not the existing-entry experiment. Diagram labels are in Chinese.

![Model sync, when Trae reads the catalog, and disconnect rollback](assets/lifecycle.zh-CN.svg)

The sync process watches the connection configuration, with a 5-second check and 60-second reconciliation as fallbacks. A catalog change enters a serialized reconciliation immediately; API requests and readback take additional time. Unchanged models are not rewritten. Manual mode still updates status but never calls Trae cloud write APIs. [`sync.mjs`](sync.mjs)

The plugin records each pending write before calling the API, then verifies it by reading the catalog. If a response is lost, the next sync checks the catalog before deciding whether to retry. On removal or disconnect, the plugin acts only on entries in the journal. It preserves user-edited entries and reports `model_edited_in_trae`. If the account changes, the plugin stops using the old account’s journal.

Batch model writes are spaced about 250ms apart by default. Limited backoff is applied to 429, 5xx and explicit temporary network failures. If an add cannot be verified by reading the catalog back, it stays pending for the next reconciliation instead of being retried blindly in the same batch.

If an old port or installation left unused `· Magpie` entries, run `magpie-trae cleanup` to preview them. It considers only loopback entries that are not journaled, not in the current selection and whose bridge does not answer. Deletion happens only with the explicit `magpie-trae cleanup --apply` command.

## Rollback and uninstall

- For manual setup, disable Trae in Magpie and remove unwanted manual entries under **Settings → Models** in Trae before uninstalling.
- Experimental updates to existing entries are not rolled back on disconnect. Review unused entries in Trae before uninstalling.
- For full automatic sync, disable Trae in Magpie and wait for the sync status to become `disconnected` before uninstalling. Keep `managed-models.json` until rollback finishes.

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

Run `magpie-trae status` for bridge and sync status, `magpie-trae sync` for immediate reconciliation on full-sync builds or status on other builds, `magpie-trae cleanup` to preview stale loopback entries, `magpie-trae models` for models available through the bridge, and `magpie-trae usage 30d` for Trae rows on Magpie’s Usage page. From a source checkout, use the corresponding `node cli.mjs` subcommands.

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
