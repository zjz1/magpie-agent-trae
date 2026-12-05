# Changelog

## Unreleased

- Clarify GitHub installation without a fixed tag and document `magpie plugin autoupdate`.
- Add upgrade instructions for users still pinned to `v0.5.0`.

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
