# Security

## Reporting

Do not open a public issue for a vulnerability that exposes credentials, allows remote invocation of the local bridge, or escapes the plugin’s file-writing boundaries. Report it privately to the maintainer of the repository where you obtained this project.

## Local bridge

The bridge listens on `127.0.0.1` and accepts only local non-browser clients. It checks the local `Host` header, the public local marker token and the selected model ID. It rejects browser `Origin` headers and does not forward Trae cloud headers, cookies or forwarding chains.

The bridge forwards with the Magpie gateway key from `~/.config/magpie-trae/connection.json`. Treat that file as a credential:

- Do not commit it.
- Do not paste it into issues.
- Do not expose the bridge port through a reverse proxy.

The usage diagnostics in `/health` contain token counts, timestamps, model IDs, message counts and attribution source, never prompts or replies. The session attribution state at `~/.config/magpie-trae/session-state.json` contains only session IDs, salted message hashes, timestamps and call counts.
