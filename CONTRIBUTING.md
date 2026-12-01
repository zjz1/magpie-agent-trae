# Contributing

## Requirements

- Node.js 20 or newer.
- No npm dependencies are required for unit tests.
- For `npm run acceptance`, a local Magpie installation and its Bun host are required.

## Checks

```sh
npm test
npm pack --dry-run
```

Run the real-Magpie acceptance suite on Windows or macOS:

```powershell
$env:MAGPIE_BIN = 'C:\Users\<you>\AppData\Local\Programs\magpie\magpie.exe'
$env:MAGPIE_BUN = 'C:\Users\<you>\.cache\magpie\bun\<version>\magpie-bun.exe'
npm run acceptance
```

The acceptance suite uses a temporary home, temporary ports and a local fixture provider. It does not call real model accounts.

## Usage changes

Streaming requests must keep `stream_options.include_usage: true` enabled by default. This is what makes Magpie record tokens for Trae. If you change the request path, add a test that proves the usage chunk still reaches Magpie’s ledger.

Do not add a second `POST /v1/magpie/usage/requests` report for the same bridge call. These requests already pass through Magpie and would be counted twice.

## Pull requests

- Keep changes focused and preserve the existing MIT license and third-party notices.
- Do not include real credentials, `connection.json`, Trae client files or user usage exports.
- Describe the user-visible behavior change and the commands used to verify it.
