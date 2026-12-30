# Changelog

## 0.5.6

- Exclude CI workflows, tests and development scripts from Git archives. Full clones retain the development files.
- Compare Git and npm file lists in CI and clarify how local installs differ from GitHub marketplace installs.
- No changes to runtime code, model synchronization, session attribution or usage history.

## 0.5.5

- Add experimental updates for existing plugin-created models on Windows Trae CN 3.4.38 (2.3.119685), 3.4.42 (2.3.122315), 3.4.44 (2.3.124243) and 3.4.45 (2.3.125734). These builds require a matching module checksum and manual first-time setup. Local forwarding and token usage do not depend on the catalog build list.
- Keep `syncExistingModels` and `syncProviderChanges` off by default. Set `syncManagedModelId` to limit updates to one existing model. A missing target never triggers a provider switch or disables an entry in single-model mode.
- Protect manual edits, verify writes by readback and recover interrupted changes without replaying them. Check the new destination before disabling the old one on consecutive provider switches.
- Add authenticated model discovery at `/models` and `/v1/models` with display labels. Separate discovery, chat and usage counters in `magpie-trae compat` and distinguish CLI capability from the running bridge.
- Retry installation discovery and listener startup, recheck the active build and local bridge before writes, and omit account and sign-in paths from catalog messages.
- Verified local requests and usage on 3.4.45. A separate tool renamed and restored one managed entry; resident automatic writes and persistence after restart remain unverified on a live account.

## 0.5.4

- Add conservative terminal-frame repair for successful Chat SSE streams. Normal chunks stay byte-for-byte unchanged; when an upstream ends without `finish_reason` or `[DONE]`, the bridge adds only the missing standard terminal event and keeps the original content and ordering.
- Repair only when the stream has clear completion evidence: an existing `finish_reason`, complete tool-call arguments, or an explicit empty-delta end hint. Ordinary text EOF, incomplete tool arguments and upstream error events are not turned into success.
- Expose `streamRepair` totals in `/health` and a safe `lastRequest.streamRepair` summary with state, counters and booleans only.
- Add unit coverage for missing tool-call termination, missing `[DONE]`, a missing `finish_reason` before `[DONE]`, incomplete tool arguments, ordinary text EOF and upstream error frames.
- Add real-Magpie acceptance coverage that ends a complete tool call without `finish_reason` or `[DONE]` and verifies the bridge completes the stream before Trae.
- Verify the 0.5.3 synchronization changes against a real Trae CN 3.4.36 account with a controlled temporary model create, update, delete and catalog readback; all temporary state was removed and the existing 8 managed models remained intact.

## 0.5.3

- Read Magpie Trae usage with a `limit=1` total probe followed by pages of at most 500 rows, so accounts with more than one page are no longer silently truncated.
- Add `--all` for complete reads up to a hard safety cap and make `--check` fail on incomplete samples, zero-token rows or empty periods.
- Separate configuration fingerprints from credential digests. A plugin credential re-encoded with a fresh nonce is accepted, while a genuinely user-edited key or model configuration remains preserved and reported.
- Prevent a same-name loopback entry from creating another `· Magpie` model, and add `magpie-trae cleanup [--apply]` for dead, unmanaged local leftovers. Preview is the default.
- Throttle batch model writes and retry limited 429, 5xx and timeout failures. An add whose result cannot be verified stays pending rather than retrying into a duplicate.
- Clarify GitHub installation without a fixed tag, document `magpie plugin autoupdate`, and add upgrade instructions for users still pinned to `v0.5.0`.
- Remove stale 0.5.1 asset and tag examples from the installation documentation and document pagination, cleanup and sync behavior.

## 0.5.2

- Preserve multiple fingerprint snapshots so compacted conversations with surviving history anchors, single-message continuations and restarts do not unnecessarily split a conversation. Ambiguous or independent Side Chats are never merged by a time-window heuristic.
- Split session identity, attribution and v2 state storage; retain all session mappings by default, cap each session at 12 snapshots, index hashes, serialize concurrent attribution and debounce writes.
- Keep incremental in-memory indexing and atomic replacement so each request touches only the matched session rather than rebuilding and serializing the complete history.
- Add optional request-correlated, read-only Trae renderer-log lookup for real session IDs. No active-window guessing, cloud API calls, database writes or prompt/reply persistence.
- Keep a fingerprint snapshot when a trusted real or body session ID is observed, so a later request without that correlation can fall back without splitting. Do not rename existing sessions or merge identical openings.
- Add verified Windows 3.4.28/3.4.33 and macOS 3.4.28/3.4.32 credential layouts, including single-library builds. Windows 3.4.33 passed local installation discovery and read-only credential verification on the development machine.
- Add Windows 3.4.36 single-library support, verified with real catalog credentials, model write/readback and provider add/remove synchronization on the development machine.
- Watch `connection.json` and reconcile Trae's catalog after Magpie provider/model changes, with a 5-second fallback and immediate `magpie-trae sync`. Manual mode now reports the real reason and desired catalog instead of leaving stale pending status.
- Add bounded session diagnostics to `/health` and `magpie-trae sessions list|explain`.

## 0.5.1

- Attribute Trae requests to Magpie’s Usage → Sessions view when Trae sends no session header.
- Prefer explicit request headers, then request-body conversation IDs, then a salted first-user hash with a local continuation tracker.
- Persist only session IDs, hashes, timestamps and call counts in `session-state.json`; keep the complete session-attribution history by default, with no age or count limit; never store prompt or reply text.
- Add the `sessionAttribution` plugin option and automatic-attribution acceptance coverage against real Magpie.

## 0.5.0

This release is based on [`lmy414/magpie-agent-trae`](https://github.com/lmy414/magpie-agent-trae) v0.4.1 (commit `52c9f5b`); see `NOTICE.md`.

- Fix streaming Trae requests showing zero tokens in Magpie Usage. The bridge now adds `stream_options.include_usage: true` and keeps the response stream unchanged.
- Add read-only usage counters to `/health` and `lastRequest.usage`.
- Add `magpie-trae usage [today|7d|30d|all] [--json] [--check]`.
- Add real-Magpie acceptance coverage proving a streamed request reaches the usage ledger with non-zero tokens.
- Add `docs/usage-accounting.md` with the root cause, verification record, upgrade notes and the reason external usage reporting is not used.
- Add open-source maintenance files and document the `includeUsage` compatibility option.

## 0.4.1

- Previous upstream release.
