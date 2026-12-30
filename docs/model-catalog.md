# Model catalog and source attribution

`MODEL_CATALOG` is maintained through the administrator-only
`GET/PUT /api/admin/model-catalog` endpoints. The catalog describes model IDs,
display names, formats and source attribution. It must not contain API keys,
tokens, passwords, request URLs or other credentials. Provider credentials
belong in the server secret configuration, never in the model catalog.

## Source fields

Each text model reports:

- `modelId`: exact identifier accepted by the upstream request route.
- `modelName`: bounded display label with controls and bidi overrides removed.
- `provider`: normalized provider identifier, or `unverified`.
- `providerLabel`: display label, or `未标注来源`.
- `providerSource`:
  - `server-alias`: the model ID ends in `-YoudaoInner`. These OpenClaw
    `wulu-server/*-YoudaoInner` aliases are fulfilled by NetEase Youdao's
    internal proxy and are always reported as provider `youdaozhiyun` with
    label `网易有道 · Youdao`.
  - `catalog`: an administrator supplied a provider or explicit
    non-placeholder label for a model that is not a Youdao alias.
  - `unverified`: no usable attribution was supplied.

`providerSource: catalog` records explicit administrator metadata. It is not a
cryptographic verification of model weights, ownership or upstream identity.
`server-alias` describes the known OpenClaw routing alias. It is also not a
claim that the backend independently verified model weights.

The alias correction runs while reading as well as saving. Old catalog rows,
administrator edits, or a label such as `WULU 官方 Token Plan` therefore cannot
make a `-YoudaoInner` model appear to be a WULU-owned upstream. For known
Youdao provider slugs (`youdaozhiyun`, `YoudaoInner`, `youdao-inner` and
`youdao_inner`) the canonical label is enforced as well.

## Token Plan versus upstream provenance

WULU Token Plan describes who grants access and accounts for usage. It does not
rename the upstream model provider. The two concepts are returned separately:

- `GET /api/models/available` returns `entitlementSource: "wulu-token-plan"`
  when access comes from the active global Token Plan grant, and
  `"personal-plan"` when the account's own plan is active.
- Each model's `provider`, `providerLabel` and `providerSource` describe the
  upstream model source. A Youdao-backed model can be made available under a
  WULU Token Plan and remains labelled NetEase Youdao.
- `GET /api/models/pricing-catalog` is public metadata and has no entitlement
  source because no account plan is applied to it.

## Reads and cache behavior

- `GET /api/models/pricing-catalog` is public catalog metadata and returns
  `Cache-Control: no-store`.
- `GET /api/models/available` requires authentication, filters by the current
  Token Plan grant, and returns `Cache-Control: private, no-store`.
- Both endpoints include `catalogSource` and `degraded`.
  - `configured`: a valid saved catalog was used.
  - `fallback`: the catalog was derived from active plan access lists.
  - `degraded: true`: a saved catalog existed but was invalid and the safe
    fallback was used. No partial or misattributed catalog is served.

`GET /api/admin/model-catalog` also returns recent change history. Saving and
its `model_catalog_changes` audit row occur in one immediate SQLite transaction.
The audit stores actor and model counts, never credentials or catalog content.

## Validation

The shared `services/modelCatalog.js` normalizer enforces allowed top-level
fields, bounded model arrays and payload size, unique valid model IDs,
normalized formats, source labels and rejection of credential or endpoint keys
including spelling and separator variants.

## Rust read-only compatibility service

`rust/policy` exposes `GET /api/models/pricing-catalog` on loopback alongside
the Token Plan policy endpoint. It reads the same SQLite snapshot, applies the
same Youdao alias correction and secret-key rejection, and falls back to active
plan access lists with `degraded:true` when the stored catalog is invalid.
`rust/policy/check.cjs` compares both the Node Express response and the Rust
response across configured, unsafe, malformed and missing-catalog states.

This is a shadow service for controlled rollout. It does not replace the
Express route or listen on a public interface.
