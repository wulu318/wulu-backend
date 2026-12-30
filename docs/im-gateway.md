# IM gateway core

This backend module migrates IM credentials, allowlists, replay protection and
queues without claiming direct vendor protocol support.

## Configuration

`IM_CHANNEL_SECRETS` is a host-managed JSON object. It is read from the process
environment and is never stored in SQLite or returned by an endpoint.

```json
{
  "support-1": {
    "platform": "telegram",
    "userId": "wulu-user-id",
    "secret": "at-least-32-random-characters",
    "senders": ["allowed-platform-sender-id"]
  }
}
```

Unknown platforms, missing or malformed configuration, and missing senders are
denied. Secrets are never accepted from webhook request bodies.

## Inbound webhook

`POST /api/im/inbound` receives raw JSON before the general JSON parser. The
sender must provide:

- `x-wulu-channel`
- `x-wulu-platform`
- `x-wulu-timestamp` (Unix seconds, within 300 seconds)
- `x-wulu-nonce` (8-128 safe characters)
- `x-wulu-signature` (lowercase hex HMAC-SHA256)

The signed bytes are:

```text
platform.channel.timestamp.nonce. + raw_request_body
```

The endpoint accepts only configured platform/channel pairs and configured
sender IDs. A channel nonce and `(channel, eventId)` are both unique. Replays
return `409`. The request body limit is 64 KiB and text is limited to 4,096
characters. Responses do not echo message text or secrets.

Authenticated users can read their pending inbound messages through
`GET /api/im/inbound` and acknowledge one with `POST /api/im/inbound/:id/ack`.
Tenant ownership is checked for every read and acknowledgement.

## Targets and outbound queue

Authenticated users bind targets with `POST /api/im/targets`. Targets are
scoped by user and can be revoked with `DELETE /api/im/targets/:id`. Binding,
enqueueing and worker delivery all check `IM_TARGET_ALLOWLIST`, a host-owned JSON
map of `userId -> platform -> [externalId]`; missing or invalid allowlist data
denies the operation for every platform. This prevents an ordinary user from
borrowing a globally configured bot/webhook to message an unrelated group.

`POST /api/im/outbox` queues a message only to an active target owned by the
same user. `idempotencyKey` makes retries return the original queue item. Queue
responses and lists omit message text. The worker and bundled vendor adapters
are disabled by default and use mock transports in tests; enabling real
delivery requires explicit host configuration, reviewed credentials and an
allowlisted target.

## Audit and rollback

Database tables use the `im_` prefix and do not alter existing user, package or
memory tables. Removing the feature disables the `/api/im` router; queued rows
can then be backed up or deleted independently. Database backup must be treated
as private because inbound and outbound queue rows contain message content.

The generic authenticated webhook and delivery queue now include reviewed
host-owned Telegram, Feishu/Lark, DingTalk, WeCom, Slack and Discord outbound
adapters. This is not a claim that every platform or real credential has been
accepted online; each platform still needs official permission scopes and
sandbox credentials before production enablement.

## Outbox worker core

`src/services/imOutboxWorker.js` provides a default-disabled delivery core. The
process never starts a vendor transport by itself. The host creates
`createOutboxWorker({ db, transport })` with a reviewed object implementing:

```js
async send({
  provider, platform, targetExternalId, payload,
  idempotencyKey, outboxId, attempt,
}) {
  // Return one of:
  // { ok: true }
  // { ok: false, retryable: true, notDelivered: true, code: 'rate_limited' }
  // { ok: false, retryable: false, code: 'recipient_rejected' }
}
```

The transport receives private payload only at the delivery boundary. It must
not log it. `provider`, `platform`, target and provider id come from host code
and database bindings; queued API input cannot select an endpoint, command or
credential.

Set `IM_OUTBOX_WORKER_ENABLED=true` and `IM_OUTBOX_PROVIDERS` only when a host
transport is installed. Providers are a JSON object keyed by supported
platform:

```json
{
  "telegram": {
    "id": "host-reviewed-adapter",
    "maxAttempts": 5,
    "leaseSeconds": 60,
    "baseDelaySeconds": 5,
    "maxDelaySeconds": 3600
  }
}
```

Configuration contains no secrets. Missing or invalid configuration leaves the
worker disabled and reports `invalid`; `IM_OUTBOX_POLL_MS` defaults to 2000 and
is bounded from 250 to 60000. The host owns the scheduling loop and calls
`runOnce()`; this module never opens an unconfigured network connection or
starts an external command.

Delivery safety rules:

- A row is claimed in a SQLite immediate transaction with an owner and lease.
- Concurrent workers cannot claim the same in-flight row.
- An expired lease becomes terminal `failed / lease_expired` and is never
  replayed because the earlier send result is unknown.
- Only an explicit `notDelivered: true` plus `retryable: true` result returns to
  `queued` with exponential backoff. Exceptions, malformed results and ambiguous
  outcomes fail closed as `uncertain_outcome`.
- Maximum attempts is bounded by both the queue row and host provider policy.
- Revoked targets become terminal `cancelled`; unknown platforms become
  terminal `failed / provider_not_configured` before transport invocation.
- `last_error_code` accepts only lowercase safe identifiers. Message bodies,
  provider secrets and arbitrary exception text are never written to attempt
  history or error codes.
- `im_delivery_attempts` records only outbox id, attempt number, timestamps,
  outcome and safe error code.

The worker is disabled by default. When the host explicitly enables it and
installs a reviewed mock/official transport, the Express bootstrap can run the
scheduler; without valid configuration no external messages are sent.

## Telegram Bot API adapter

`src/services/imTelegramAdapter.js` is the first bundled, host-controlled
adapter. It sends only to the fixed official origin `https://api.telegram.org`
and only calls the `sendMessage` method. The endpoint is never sourced from a
request, target, queue row or model output.

Credentials are read by the host from one of:

- a `secretResolver(providerId)` callback installed by the host;
- `IM_TELEGRAM_BOT_TOKENS`, a JSON object mapping provider IDs to bot tokens;
- `IM_TELEGRAM_BOT_TOKEN` for the conventional provider ID `telegram`.

Tokens are validated but never stored in SQLite, returned in HTTP responses,
included in logs, or copied to delivery-attempt history. Telegram's official
Bot API embeds the token in the request URL, so reverse proxies and fetch
instrumentation must not log request URLs.

Every target `external_id` must be a Telegram numeric chat ID or an
`@channelusername`. Message text is limited to 4,096 JavaScript string units
and cannot contain NUL. The request body is fixed to `chat_id`, `text` and
`disable_web_page_preview: true`; redirects are never followed.

Response policy:

- `200` with `ok: true` and a positive `result.message_id` is a confirmed send.
- `429` is an explicit non-delivery and may use worker backoff.
- `400/401/403` and other explicit 4xx rejections are permanent.
- Redirects, timeouts, transport exceptions, malformed JSON, oversized
  responses and 5xx responses are uncertain and never automatically resent.
- Response bodies are limited to 64 KiB and provider error descriptions are
  never copied into outbox error fields.

## Optional scheduler lifecycle

`src/services/imOutboxScheduler.js` builds the host transport and worker from
environment configuration. It is disabled unless
`IM_OUTBOX_WORKER_ENABLED=true` and `IM_OUTBOX_PROVIDERS` is valid. When enabled,
the Express bootstrap starts one unref'ed interval, prevents overlapping
cycles, logs only aggregate counts, and clears the interval on `SIGINT` or
`SIGTERM`.

The bundled scheduler routes Telegram, Feishu/Lark, DingTalk, WeCom, Slack,
Discord, QQ and WeChat Official Account adapters; remaining platforms stay
rejected until an official adapter
is installed and reviewed. Tests use a mock `fetch` function and never connect
to an external platform.

## Feishu / Lark Open Platform adapter

`src/services/imFeishuAdapter.js` adds a host-controlled Feishu and Lark
transport to the same disabled-by-default worker. It uses only these official
origins and fixed paths:

- `https://open.feishu.cn` for platform `feishu`;
- `https://open.larksuite.com` for platform `lark`;
- `POST /open-apis/auth/v3/tenant_access_token/internal`;
- `POST /open-apis/im/v1/messages?receive_id_type=chat_id`.

The target `external_id` must be a Feishu/Lark chat ID beginning with `oc_`.
Queued requests cannot select a URL, app ID, app secret, receive-id type or
message type. The only message type is `text` and payload is limited to 4,096
JavaScript string units.

Host credentials can be supplied by:

- `secretResolver(providerId)` returning
  `{ platform, appId, appSecret }`;
- `IM_FEISHU_APPS`, a JSON object mapping provider IDs to those objects;
- `IM_FEISHU_APP_ID` / `IM_FEISHU_APP_SECRET` for provider ID `feishu`;
- `IM_LARK_APP_ID` / `IM_LARK_APP_SECRET` for provider ID `lark`.

Credentials and tenant access tokens are memory-only. They are never written
to SQLite, outbound responses, attempts, logs or error codes. Tokens are cached
in memory only until a conservative expiry. Redirects are never followed and
responses are capped at 64 KiB.

Result classification:

- `code: 0` with a non-empty `data.message_id` confirms delivery.
- HTTP 429 or Feishu rate-limit code `99991400` is explicit non-delivery and
  may use worker exponential backoff.
- Explicit 4xx credential/message rejections are permanent.
- Redirects are rejected.
- Transport errors, timeouts, malformed or oversized message responses and 5xx
  are uncertain and are never automatically resent.
- Tenant-token acquisition failures before a message request are non-delivery;
  explicit 4xx credential rejection is permanent, while transient token
  acquisition failures can be retried.

The configured scheduler routes Telegram to the Telegram adapter and Feishu/
Lark to this adapter. Other platforms still return `provider_not_configured`.
All tests use a mock `fetch`; no real Feishu or Lark credentials are used.

## DingTalk custom robot adapter

`src/services/imDingTalkAdapter.js` adds the official DingTalk custom robot
transport. It sends only to `https://oapi.dingtalk.com/robot/send`, never
follows redirects, and accepts only the `text` message type with payloads up to
4,096 JavaScript string units.

Credentials come from a host-owned `secretResolver(providerId)` returning
`{ accessToken, secret }`, from `IM_DINGTALK_ROBOTS` (a JSON object mapping
provider IDs to those values), or from
`IM_DINGTALK_ACCESS_TOKEN` and `IM_DINGTALK_SIGNING_SECRET` for provider ID
`dingtalk`. Both values must be valid and present. They are memory-only and
never enter SQLite, responses, logs, attempt history or error codes.

For every send, the adapter signs `timestamp + "\n" + secret` with HMAC-SHA256,
base64-encodes it, and places `timestamp` and `sign` together with
`access_token` in the fixed robot URL. The signing secret itself is never put
in the URL. Targets are explicit host-bound safe IDs; the adapter never derives
a URL from a queued target.

Result classification:

- HTTP 2xx with `errcode: 0` confirms delivery.
- HTTP 429 or DingTalk rate-limit code `130101` is explicit non-delivery and
  may use worker backoff.
- Explicit 4xx or DingTalk error codes are permanent non-delivery.
- Redirects are rejected.
- Transport errors, timeouts, malformed/oversized responses and 5xx are
  uncertain and are never automatically resent.

All DingTalk tests use a mock `fetch`; no real DingTalk credentials or network
requests are used. Remaining platforms still require reviewed official
adapters.

## WeCom group robot adapter

`src/services/imWecomAdapter.js` adds the official WeCom group robot webhook
transport. It sends only to
`https://qyapi.weixin.qq.com/cgi-bin/webhook/send`, never follows redirects,
and accepts only `msgtype: "text"`. Message content is limited to 2,048 UTF-8
bytes and cannot contain NUL.

Provider credentials are host-owned webhook keys supplied by:

- a host `secretResolver(providerId)` callback;
- `IM_WECOM_WEBHOOK_KEYS`, a JSON object mapping provider IDs to keys;
- `IM_WECOM_WEBHOOK_KEY` for provider ID `wecom`.

Keys must match the bounded safe charset and are never written to SQLite,
responses, logs, attempt history or error codes. Each provider maps to one
host-approved group robot. `external_id` must be an opaque host binding name
matching `wh_<safe-id>`; it is not used to derive a URL. Queued requests cannot
select an origin, path, key or message type.

Result classification:

- HTTP 2xx with `errcode: 0` and a string `errmsg` confirms delivery.
- HTTP 429 or WeCom rate-limit code `45009` is explicit non-delivery and may
  use worker exponential backoff.
- Explicit HTTP 4xx and client-range WeCom error codes are permanent.
- Redirects are rejected.
- Network failures, timeouts, malformed or oversized responses, 5xx and unknown
  nonzero error codes are uncertain and never automatically resent.
- Responses are capped at 64 KiB; response bodies and provider descriptions do
  not enter error fields.

Tests use a mock `fetch` and never use real WeCom keys or send network requests.

## Discord Bot API transport

`src/services/imDiscordAdapter.js` sends only through the fixed official origin
`https://discord.com/api/v10` and only to
`POST /channels/{channel_id}/messages`. `channel_id` must be a 15-22 digit
snowflake and must also appear in the host-configured allowlist. The queued
request cannot choose a domain, path, HTTP method or header.

Bot credentials come from host `secretResolver(providerId)`, from
`IM_DISCORD_BOTS` JSON mapping provider IDs to `{token, channels}`, or from
`IM_DISCORD_BOT_TOKEN` plus `IM_DISCORD_CHANNELS` for provider ID `discord`.
The token is sent only as `Authorization: Bot <token>`, is memory-only and is
never written to SQLite, outbox responses, attempts, logs or error codes.

Only a JSON `{content}` text message is sent, capped at 2,000 JavaScript string
units with NUL rejected. Redirects are disabled, request timeouts are bounded
and responses are capped at 64 KiB. HTTP 2xx is confirmed only when the
response contains a valid snowflake `id` and the same `channel_id`.
HTTP 429 is explicit non-delivery and may use worker backoff; explicit 4xx and
redirects are permanent refusal; 5xx, timeouts, exceptions, malformed success
responses and oversized responses are uncertain and never automatically resent.

All Discord tests use mock `fetch`; no real token or network request is used.
# Slack Web API transport

`createSlackTransport` is host-owned and only calls the fixed
`https://slack.com/api/chat.postMessage` endpoint. The request supplies only a
pre-authorized Slack channel ID and bounded text (maximum 4,000 characters).
The bot token is read from a host `secretResolver`, from
`IM_SLACK_APPS` JSON, or from `IM_SLACK_BOT_TOKEN` plus `IM_SLACK_CHANNELS`
(JSON array) for provider `slack`. Credentials never enter the outbox, attempt
history, response, or logs.

Requests use `Authorization: Bearer` and JSON, reject redirects, enforce a
timeout and 64 KiB response limit, and validate both the channel allowlist and
Slack `{ok:true,ts}` success response. HTTP 429 or `ratelimited` is a safe
retry before delivery; 4xx refusal is permanent; 5xx, malformed responses,
timeouts, and transport errors are uncertain and are not replayed.

## QQ official Bot API transport

`src/services/imQqAdapter.js` uses only the fixed official origins
`https://bots.qq.com` for `POST /app/getAppAccessToken` and
`https://api.sgroup.qq.com` for group messages at
`POST /v2/groups/{group_openid}/messages`. The queued request cannot choose an
origin, path, HTTP method or header. Group open IDs are bounded host-approved
opaque identifiers; C2C and guild-channel targets are not silently mapped to
the group endpoint.

App credentials come from host `secretResolver(providerId)` as an object or
JSON string, from `IM_QQ_APPS` JSON mapping providers to `{appId, clientSecret}`,
or from `IM_QQ_APP_ID` plus `IM_QQ_CLIENT_SECRET` for provider `qq`. Access tokens
are cached in memory until shortly before expiry and sent only as
`Authorization: QQBot <token>`. App secrets and access tokens are never written
to SQLite, outbox responses, attempt history, logs or error codes.

Messages contain only bounded text, are limited to 4,096 characters with NUL
rejected, disable redirects and enforce timeouts plus a 64 KiB response cap.
HTTP 2xx with a non-empty message `id` confirms delivery. HTTP 429 is explicit
non-delivery and retryable; token-stage 429/5xx/network errors are also known
not to have sent a message and may retry. Explicit 4xx/redirects are permanent;
message-stage 5xx, malformed success responses, timeouts and transport errors
are uncertain and are never automatically resent.

All QQ tests use mock `fetch`; no real QQ credentials or network requests are
used.

## WeChat Official Account customer-service transport

`src/services/imWechatAdapter.js` implements text-only customer-service
messages for an official WeChat Official Account. It uses only the fixed
origins and paths `https://api.weixin.qq.com/cgi-bin/token` and
`https://api.weixin.qq.com/cgi-bin/message/custom/send`; queued data cannot
select an origin, path, HTTP method or header. Message text is bounded to 2,048
UTF-8 bytes and NUL is rejected.

Account credentials and the per-provider OpenID allowlist come from:

- `secretResolver(providerId)` returning `{ appId, appSecret, openIds }`;
- `IM_WECHAT_ACCOUNTS`, a JSON object mapping provider IDs to those objects;
- `IM_WECHAT_APP_ID`, `IM_WECHAT_APP_SECRET` and `IM_WECHAT_OPENIDS` for the
  conventional provider ID `wechat`.

Every queued target must be in that provider's explicit OpenID allowlist.
Credentials and access tokens are memory-only; they are never written to
SQLite, responses, logs, attempt history or error codes. Official API calls
necessarily carry account credentials or access tokens in their fixed HTTPS
query parameters. Access tokens are cached per provider/account until shortly
before expiry.

Result classification:

- HTTP 2xx with `errcode: 0` confirms delivery.
- Explicit expired/invalid access-token codes `40001`, `40014` and `42001`
  may invalidate the cached token, acquire one replacement token and retry the
  rejected message exactly once. A second credential rejection is permanent;
  later network/5xx/unknown results are uncertain and never replayed.
- HTTP 429 or WeChat rate-limit codes `45009` and `45011` are explicit
  non-delivery and may use worker exponential backoff.
- Token acquisition failures occur before a message is sent: transient token
  network/5xx/429 failures are explicitly not delivered, while explicit
  credential/4xx rejections are permanent.
- HTTP 5xx, `errcode: -1`, timeouts, malformed/oversized message responses and
  unknown message-stage results are uncertain and never automatically resent.
- Redirects and explicit message-stage 4xx/client errors are permanent
  non-delivery; responses are capped at 64 KiB.

All WeChat tests use a mock `fetch`; no real Official Account credentials or
network requests are used. Other WeChat products (Mini Programs, payment
messages, subscription notifications and enterprise application callbacks)
remain separate, unsupported protocols.

## Administrator operations and safe cancellation

`GET /api/admin/im/status` is restricted to active administrators and returns
`private, no-store`. It exposes only:

- worker enablement, invalid-configuration flag and poll interval;
- allowlisted provider platform, opaque provider ID and retry/lease limits;
- aggregate counts by queue status and expired-lease/delayed-retry counts;
- the last 20 safe cancellation audit records.

It never returns outbox payloads, target external IDs or labels, channel or bot
secrets, provider URLs, account IDs or vendor error bodies. Invalid worker
configuration is reported as disabled/invalid rather than echoing the setting.

`POST /api/admin/im/outbox/:id/cancel` requires administrator authentication
and `{ "confirm": true }`. An immediate SQLite transaction updates only rows in
`queued`, so it serializes with worker claims. Cancelling an already cancelled
row is idempotent. Rows in `sending`, `sent`, `failed` or any other status are
refused with `409`; in particular, an in-flight or uncertain delivery is never
reclassified as cancelled. Successful cancellation records the actor, outbox
ID, action, result and timestamp in `im_admin_audit`, but never the message or
target.

