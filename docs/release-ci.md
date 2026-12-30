# Backend CI and release evidence

The `Memory API contract` workflow runs Node 24 API tests and the Rust policy
service on Ubuntu, Windows, macOS, and macOS Intel. All four runners represent
`api-node24-rust-policy` support; they do not represent native desktop support.

Each job captures `evidence/checks.log`, uploads it even after failure, and adds
the built `wulu-policy` binary plus `evidence/release-manifest.json`. The
manifest includes commit and tool versions when discoverable, runner details,
declared support, and SHA-256 hashes for explicit artifacts. It contains no
environment variables or service credentials.

Local manifest example from this repository root:

```sh
node scripts/release-manifest.mjs \
  --product wulu-backend --support local-api \
  --output ../release-manifest.json \
  --artifact wulu-policy=../target/release/wulu-policy.exe
```

Live model providers, MCP servers, IM transports, and deployed service
installation are separate acceptance gates. CI uses mock transports and test
examples only; a green matrix does not assert that external credentials were
verified.
