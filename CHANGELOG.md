# Changelog

## 0.5.0

This release is a fork of [`lmy414/magpie-agent-trae`](https://github.com/lmy414/magpie-agent-trae) v0.4.1 (commit `52c9f5b`); see `NOTICE.md`.

- Fix streaming Trae requests showing zero tokens in Magpie Usage. The bridge now adds `stream_options.include_usage: true` and keeps the response stream unchanged.
- Add read-only usage counters to `/health` and `lastRequest.usage`.
- Add `magpie-trae usage [today|7d|30d|all] [--json] [--check]`.
- Add real-Magpie acceptance coverage proving a streamed request reaches the usage ledger with non-zero tokens.
- Add `docs/usage-accounting.md` with the root cause, verification record, upgrade notes and the reason external usage reporting is not used.
- Add open-source maintenance files and document the `includeUsage` compatibility option.

## 0.4.1

- Previous upstream release.
