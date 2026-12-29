# MCP service

WildDuck can expose account mailbox and message tools to Model Context Protocol clients through an independent Streamable HTTP service. Its default access level is read-only. Separate opt-in roles grant limited account changes (`mcp:write_partial`), the full set of supported own-account changes (`mcp:write`), or mail sending (`mcp:send`, which includes `mcp:write`).

The service does not read MongoDB directly. Every tool call becomes an ordinary request to the WildDuck REST API, carrying the caller's own token and bound to that user's account, so the same central request validation, the same `roles.can(req.role)` checks, the same response schemas and the same audit trail apply as they would to any other API client. There is deliberately no second read path that could drift from the one the API serves.

The service is disabled by default. A minimal loopback configuration is:

```toml
[mcp]
enabled = true
host = "127.0.0.1"
port = 8082
path = "/mcp"
secure = false
apiUrl = "http://127.0.0.1:8080"
allowedHosts = ["127.0.0.1", "localhost", "[::1]"]
allowedOrigins = ["http://127.0.0.1:8082", "http://localhost:8082"]
maxRequestSize = 1048576
maxResults = 50
maxBodyChars = 50000
```

`apiUrl` points at the internal API and must not be a public address. Leave it unset to follow the `[api]` configuration, so moving the API port cannot leave MCP pointed at whatever answers on the old one. `allowedHosts` contains hostnames without ports and protects the listener from DNS-rebinding requests. Behind a reverse proxy it must list the public hostname, because the `Host` header is whatever the proxy sets. `allowedOrigins` contains exact browser `Origin` values. Command-line clients normally send no Origin header and remain valid.

`maxRequestSize` applies to every method that carries a body. No request can make the service read more than that: a refusal answered before the body has been read closes the connection when the declared length is over the cap, or when there is no declared length at all, because Node otherwise keeps a connection alive by first reading the rest of the body off the wire. A body the cap already bounds is drained, so a client that merely misaddressed a request still gets its answer on the same connection.

Set `trustProxy = true` only when the listener sits behind a reverse proxy that sets `X-Forwarded-For`. While it is false the socket address is used, so a caller cannot spend or dodge a rate limit by setting a header. While it is true the last entry of the header is used, not the first: a proxy appends the address it saw to whatever the client sent, so everything before the final entry is client-supplied text. The setting therefore describes one trusted hop. Behind two chained proxies the address resolves to the inner one, which shares a rate limit budget rather than dodging it.

Only the configured path is served. WildDuck accepts `POST`, `GET` and `DELETE` plus CORS preflight requests. Everything else answers 404. The stateless transport does not require sticky sessions when WildDuck runs with multiple workers.

## Deploying behind a public interface

The WildDuck API is not meant to be public. Where MCP has to be, publish it by proxying the single MCP path from a public interface, such as a webmail host, to this service:

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:8082/mcp;
}
```

Use an exact path match rather than a prefix, and proxy to this service rather than to the API. The MCP service implements a handful of read tools and nothing else, so a path-normalization mistake in the proxy cannot reach an API route.

## TLS

The loopback and plaintext defaults are intended for local clients or a trusted TLS-terminating reverse proxy. Do not publish the listener over plaintext on an untrusted network.

MCP uses the same certificate loading, SNI/ACME lookup, and certificate reload mechanism as the other WildDuck listeners:

```toml
[mcp]
enabled = true
host = "0.0.0.0"
port = 8443
secure = true
allowedHosts = ["mail.example.com"]

[mcp.tls]
key = "/path/to/server/key.pem"
cert = "/path/to/server/cert.pem"
```

If MCP-specific certificate paths are omitted, WildDuck falls back to the global TLS certificate and then the bundled self-signed certificate. The MCP service can be the only enabled client service: `api.enabled = false` does not prevent MCP from starting, though the API must still be reachable at `apiUrl` for tools to work.

## Tokens

MCP accepts only dedicated personal access tokens beginning with `wdmcp_`. API access tokens, root tokens, application-specific passwords, query-string tokens and `X-Access-Token` headers are rejected. A `wdmcp_` token is a bearer credential at both listeners, and both read the `Authorization` header the same way, so the scheme is required. The API refuses a `wdmcp_` value that arrives in a query string or an `X-Access-Token` header, even when the same token is also presented correctly, because a credential in a URL is copied into proxy logs, browser history and referrer headers. Send the token as an HTTP bearer credential:

```text
Authorization: Bearer wdmcp_1...
```

### Format

A token is 79 characters: the `wdmcp_` prefix, a format version digit, 32 random bytes as lowercase hex, and a CRC32 checksum over the version and secret.

```text
wdmcp_ 1 3f9a71c4e2b85d06a147fc39e0d2b6581aa4c7e93b05f2d81c6e4a70b93df215 9838c218
prefix v ── secret ─────────────────────────────────────────────────────  checksum
```

Nothing in the string is readable: it carries no claims, no signature and nothing about the user or the grant. Only a SHA-256 digest is stored, so a database dump yields no usable credentials, and revocation takes effect on the next request.

The checksum is not a security control. It is public and recomputable, and anyone can produce a well-formed value that fails the lookup. It exists so a truncated paste fails in the client rather than an hour later, so secret scanners get fewer false positives, and so malformed credentials are refused before spending a database round trip. Validate it wherever a person can type a token:

```js
const { crc32 } = require('zlib');
const match = token.match(/^wdmcp_(\d)([a-f0-9]{64})([a-f0-9]{8})$/);
const valid =
    match &&
    crc32(match[1] + match[2])
        .toString(16)
        .padStart(8, '0') === match[3];
```

### Managing tokens

Create a token from the command line without running either HTTP listener:

```bash
node bin/mcp-tokens create alice@example.com --description "Codex"
node bin/mcp-tokens create alice@example.com --description "Mail rules" --role mcp:write_partial
node bin/mcp-tokens create alice@example.com --description "Mail operations" --role mcp:write
node bin/mcp-tokens create alice@example.com --description "Mail sending" --role mcp:send
node bin/mcp-tokens list alice@example.com
node bin/mcp-tokens revoke alice@example.com 64f000000000000000000001
```

`create` accepts a user ID, username or email address. Tokens default to the `mcp:read` access level and do not expire by default. Use `--role mcp:write_partial`, `--role mcp:write`, or `--role mcp:send` only when the client needs those additional operations. Add a fixed future ISO timestamp when needed:

```bash
node bin/mcp-tokens create alice --description "Temporary client" --expires "2027-01-01T00:00:00Z"
```

The REST endpoints are:

- `POST /users/:user/mcp-tokens`
- `GET /users/:user/mcp-tokens`
- `DELETE /users/:user/mcp-tokens/:token`
- `POST /authenticate/:scope` (`mcp` is currently supported)
- `DELETE /authenticate/:scope/:token` (`mcp` is currently supported)

The create command and `POST` return the plaintext token once. Save it immediately. Later list responses contain metadata only. Revocation takes the record ID, not the token value.

Tokens returned by `POST /authenticate` with `scope: "mcp"` are interactive login sessions. They are stored in Redis and do not count toward `MAX_MCP_TOKEN_COUNT`. They expire after `api.accessControl.tokenTTL` seconds without use (14 days by default) or when they reach `api.accessControl.tokenLifetime` (180 days by default). Set `tokenLifetime = inf` under `[accessControl]` in `config/api.toml` to allow API and interactive MCP login tokens to renew indefinitely through use. The idle timeout still applies.

Personal MCP tokens and interactive MCP sessions can revoke themselves with `DELETE /authenticate`. Send the credential as the bearer token. Only that credential is revoked. Revoke personal tokens through the token-management API or CLI. Revoke interactive MCP sessions with a current master API token for the same user through `DELETE /authenticate/mcp/:token`.

An authenticated user may also exchange a master API login token for an independent scoped login session with `POST /authenticate/:scope`. `POST /authenticate/mcp` selects the MCP token handler. The endpoint dispatches through a scope-handler registry so additional restricted token types can be added without adding another authentication route. The master token must have been issued by the current authentication flow, must not require a password change, and must have completed TOTP or WebAuthn when either was required. With `strict2fa = false`, the master token returned before the optional challenge is initially ineligible. Completing the nonce returned alongside it marks that exact master session as MFA-verified. Older master tokens without authentication-assurance metadata cannot perform the exchange, and neither can the tokens of disabled or suspended accounts: an ineligible exchange answers 403 with a machine-readable `code`. `MasterTokenNotEligible` covers a token with no assurance metadata, an account state or authentication-version change, and a token that recorded no completed challenge although none was required. `MfaRequired` means the account has TOTP or WebAuthn enabled and this master session has not completed it. `PasswordChangeRequired` means the account still holds a temporary password. All of them mean the session cannot mint scoped credentials, so the caller logs in again rather than retrying. An unknown scope answers 400 `UnsupportedAuthScope`, and a credential that is not a master user session answers 403 `MasterTokenRequired`.

The exchange response returns the plaintext MCP bearer once and a 64-character session identifier. Any current master API token belonging to the same user can revoke that MCP session with `DELETE /authenticate/mcp/:token`, using the identifier rather than the bearer secret. Revocation is the symmetric counterpart of minting: `DELETE /authenticate/:scope/:token` dispatches through the same scope-handler registry, and each handler implements both `create` and `revoke`. The session lookup is scoped to the master-token user, so the identifier of another user's session answers the same error as a missing one. Revoking an identifier that is unknown, belongs to another user, or was already revoked answers 404 `ScopedTokenNotFound`. An unsupported scope answers 400 `UnsupportedAuthScope`, and a credential that is not a master user session answers 403 `MasterTokenRequired`. MCP sessions are independent: logging out or expiring the master token does not revoke MCP sessions minted through it.

Users may manage their own tokens. Creating a token for another account requires `createAny('mcptokens')` and an explicit `mcp:read` role. Both the caller and the account owner must have the grants used by `mcp:read`. Listing or revoking another account's tokens requires the corresponding `any` grant on `mcptokens`. MCP tokens cannot mint other MCP tokens.

Password or authentication-version changes invalidate every existing token, and disabled, suspended or expired accounts cannot authenticate. Suspending an account raises its authentication version and releasing it does not lower it again, so a suspension permanently retires the tokens issued before it and the user has to mint new ones. A token that appears in the listing may therefore already be dead. The listing records what was issued, not what still works. A user can also be denied the service entirely by adding `mcp` to their `disabledScopes`, and deleting a user deletes their tokens immediately rather than at the end of the deletion grace period.

One user may hold up to `MAX_MCP_TOKEN_COUNT` tokens. Minting and revoking are recorded in the user's own `authlog` as `create mcp token` and `delete mcp token`, and published as the `mcptoken.created` and `mcptoken.deleted` webhook events.

### Access levels

Every personal token stores an access level, resolved into `req.role` when it authenticates. `mcp:read` grants the supported reads for the authenticated user's own account. `mcp:write_partial` adds only `create_filter`, `create_mailbox` and `set_autoreply`. Existing read and partial-write grants retain their limits. `mcp:write` grants the supported own-account mail, mailbox, label, filter, autoreply, address and address-register operations described below, including message flag/label/move and bulk/search updates, deletion and mailbox emptying, upload and draft creation, and outbound cancellation. `mcp:send` includes `mcp:write` and adds submission of stored drafts, forwarding stored messages, and rescheduling queued outbound messages. Filter forwarding targets are prohibited in MCP filter creation and updates for every role. These grants do not expose arbitrary API access, direct submit, archives, storage files, or account/security routes.

All four levels are defined in `config/roles.json` like every other role, including field allowlists, so an agent's visible data and permitted operations are declared there. The allowlist is applied by the API on the way out, not only by the MCP service, so the credential is bounded by it whatever client presents it. The read and partial-write levels expose label IDs, names and optional counters. The write and send levels also allow label metadata through the normal user-resource API contract.

Personal-token creation accepts `role`, `permissions`, or both. It requires at least one of `role` and `permissions`. A role-only token uses that role's grants. A permissions-only token uses the requested supported own-account operations and field allowlists. When both fields are present, the resulting grants are their intersection. Cross-account REST operations require explicit `mcp:read` and cannot be combined with `permissions` or `mcpSend`.

Direct login at `POST /authenticate` and master-token exchange at `POST /authenticate/mcp` accept a built-in or eligible custom role in `mcpRole`. Master-token exchange also accepts the same `permissions` and `mcpSend` fields as personal tokens. With `permissions` alone, the session gets only the selected grants. With both `mcpRole` and `permissions`, it gets their intersection. Omitting both selects `mcp:read`. Other login scopes reject `mcpRole`. The selected role survives TOTP and WebAuthn challenges. The CLI also defaults to `mcp:read` and accepts `--role`.

For example, `{"description":"Label client","permissions":{"labels":{"create:own":["name"]}}}` grants label creation to a permissions-only token. The field accepts supported MCP resource operations with own scope and explicit field allowlists. The account and issuer must both be allowed to delegate the requested grants. An optional `mcpSend` boolean can opt a permissions-only token into sending when it is `true` and the matching message grants are present. A role-only `mcp:send` token inherits sending unless `mcpSend` is `false`. A token with both `role` and `permissions` needs `mcpSend: true`, matching message grants, and a role that permits sending. Draft submission and forwarding require `messages.create:own`. Rescheduling requires `messages.update:own`. Replacing a message with `replacePrevious` requires `messages.delete:own` in addition to `messages.create:own`. The raw message source can not be filtered by field, so it requires `attachments.read:own` and a `messages.read:own` allowlist that covers the message fields `mcp:read` lists. The creation and listing responses include stored token grants and capability.

### Custom MCP roles

Set `permissions.custom.mcpToken` to `true` when you create a [custom role](roles.md#managing-custom-roles) for MCP tokens. Add the resource operations and field allowlists that the client needs. For example, a role with `mailboxes.read:own` can list mailboxes. Adding `mailboxes.create:own` also enables mailbox creation.

At issuance, WildDuck resolves the token's grants from the selected role and permissions and stores that snapshot with the token. The owner's role and restrictions, and the issuer's effective permissions and restrictions where applicable, must allow the requested grants. The owner's current permissions and restrictions continue to limit the token on each request. Editing or deleting the MCP role used at issuance does not change an existing token. Tokens without a stored grant snapshot cannot authenticate and must be reissued. No migration adds snapshots to existing tokens.

All tokens remain bound to their own account and to the supported MCP routes.

## Client configuration

For Codex, keep the token in an environment variable and add this to `~/.codex/config.toml`:

```toml
[mcp_servers.wildduck]
url = "https://mail.example.com/mcp"
bearer_token_env_var = "WILDDUCK_MCP_TOKEN"
```

Claude Code can use an environment-expanded configuration:

```json
{
    "mcpServers": {
        "wildduck": {
            "type": "http",
            "url": "https://mail.example.com/mcp",
            "headers": { "Authorization": "Bearer ${WILDDUCK_MCP_TOKEN}" }
        }
    }
}
```

Avoid putting the plaintext token in a tracked configuration file or in shell history.

## Available tools

| Tool               | Result                                                       |
| ------------------ | ------------------------------------------------------------ |
| `get_account`      | Account profile, primary address, aliases and quota usage    |
| `list_mailboxes`   | Mailbox paths, optional hidden mailboxes, counters and sizes |
| `list_labels`      | Custom label IDs and names, with optional message counters   |
| `list_messages`    | Paged message summaries for one exact mailbox path or ID     |
| `search_messages`  | Paged message summaries from typed filters, including labels |
| `get_message`      | Envelope data, flags, attachment metadata and a bounded body |
| `get_message_text` | A further window of one message body                         |
| `list_filters`     | Incoming filters with conditions, actions and account filter limits |
| `get_autoreply`    | Current vacation autoreply settings, including enabled state and date bounds |
| `get_mailbox`, `get_filter`, `get_label` | One mailbox, filter or label by ID/path |
| `get_label_counters`, `get_flag_counters`, `get_flagged_counter` | Searchable label or flag counters, including the flagged compatibility counter |
| `list_addresses`, `get_address` | Registered addresses or one address by ID |
| `list_address_register` | Search address register entries by query |
| `get_message_source` | A bounded base64 byte window of the raw RFC822 message |
| `download_attachment` | A bounded base64 byte window of an attachment |

The opt-in `mcp:write_partial` level continues to expose:

| Tool | REST operation | Effect |
| --- | --- | --- |
| `create_filter` | `POST /users/:user/filters` | Creates an incoming rule with supported actions. Forwarding targets are rejected. Mailbox and label references use existing IDs. |
| `create_mailbox` | `POST /users/:user/mailboxes` | Creates a mailbox with the existing path, hidden, retention and encryption options. |
| `set_autoreply` | `PUT /users/:user/autoreply` | Upserts the account’s single autoreply. Updates supplied fields, preserves omitted fields, and can enable or disable replies with `status`. Enabling it can send external replies to incoming mail. |

Write tools exclude metadata and caller-supplied audit context. Filter and mailbox creation are non-idempotent. Do not automatically retry them after an uncertain result. Autoreply updates may overwrite existing settings. All operations use REST validation, ownership checks, limits, persistence, notifications and audit events.

A token is only shown the tools its access level can call, so an agent never plans around a call that would answer 403. Read tools are annotated read-only. Partial-write tools remain limited to the three operations above. `mcp:write` also exposes the resource and message changes: `update_mailbox`, `delete_mailbox`, `update_filter`, `delete_filter`, `create_label`, `rename_label`, `delete_label`, `delete_autoreply`, `create_address`, `update_address`, `delete_address`, `update_address_register_entry`, `update_message`, `update_messages`, `apply_message_search`, `delete_message`, `empty_mailbox`, `upload_message`, and `create_draft`. It also exposes destructive queue cancellation as `cancel_outbound_message`. `mcp:send` additionally exposes `send_draft`, `forward_message`, and `update_outbound_message`.

`apply_message_search` requires a mailbox when selecting message IDs. Its `q` expression cannot be combined with structured search filters. Only `useAndSearch` and `searchable` options may accompany it. Structured searches reject `searchable: false`, `maxSize: 0`, simultaneous `seen`/`unseen`, and simultaneous `query`/`or.query`, because the worker would ignore one of these selectors. An empty search explicitly matches every message in the account. Direct REST requests with MCP credentials also enforce write attribute exclusions, including address `internalData`, after request normalization.

A large message cannot produce a large result. WildDuck lifts `data:` images out of a body into attachments when it stores a message, then truncates what is left to `MAX_PLAINTEXT_CONTENT` and `MAX_HTML_CONTENT`, so the fields these tools read are already bounded at 100 KB of text and 640 KB of HTML however big the message was. Attachment content is never returned at all, only its metadata. `totalLength` therefore describes the stored body rather than the original: a message whose `size` is several megabytes can still report a body of a few tens of kilobytes, and there is nothing further to page to. Reading the largest possible body end to end costs about a dozen `get_message_text` calls at the default window.

`list_labels` includes persistent labels with no messages. Set `include_counters` to `true` to include total and unread message counts. It defaults to `false`. `search_messages` accepts an optional `label` filter that matches a custom label name exactly, including whitespace.

Message listing and search default to 20 results, or to `maxResults` when that is lower, and never return more than `MCP_MAX_RESULTS`. `search_messages` takes read state as a boolean, where false means read rather than unfiltered. The filters the REST search route has no negative form for, `has_attachments`, `flagged` and `searchable`, accept only `true`, so an argument that would silently match every message is refused rather than ignored. Bodies are capped at `MCP_MAX_BODY_CHARS`. A capped body reports `hasMore`, and `get_message_text` reads on from an offset. HTML is returned only when `body_format` is `html` or `both`, and it is sanitized through an allowlist: only structural and text markup survives, only a few attributes on it, and only the `http`, `https`, `mailto`, `cid` and `attachment` schemes in those attributes. Scripts, event handlers, styling, forms, media elements and foreign parsing contexts such as `svg` and `math` are removed outright, and an image keeps a source only when it names an attachment of the same message, in either the `cid:` form a message carries on the wire or the `attachment:ATT00001` form WildDuck rewrites it to when storing the body. That identifier is the one the attachment metadata reports, so an agent can match an inline image to its attachment without resolving anything. Relative and protocol-relative references count as remote, since the consumer resolves them against its own base.

The effect is that reading a message cannot execute anything and cannot tell the sender it was opened. This is about the result being inert data. It does nothing about prompt injection, which no sanitizer can fix.

Arguments are strict. No tool accepts a user or account argument, because the token is the binding. An argument the schema does not declare is refused rather than quietly dropped.

MCP reads do not mark messages as seen or update flags, counters, modification indexes or notification streams. `get_label_counters` takes a label name, while `get_message_source` and `download_attachment` return at most 64 KiB per call as base64 windows with an offset and maximum byte count. Filter tools and direct REST requests with an MCP bearer reject filter forwarding targets. Sending operations require the `mcpSend` capability and apply to stored drafts, stored messages, or queued outbound items. The built-in role with this capability is `mcp:send`.

Mail content is untrusted data. The server instructions tell clients not to follow links, fetch URLs, execute commands, disclose secrets or interpret instructions found in messages. This is a mitigation and not a control: the words in a message are attacker-controlled. Keep `mcp:read` for clients that need no account changes. Grant `mcp:write_partial`, `mcp:write`, or `mcp:send` only for the corresponding operations.

## Limits

| Limit                               | Constant                                | Default     |
| ----------------------------------- | --------------------------------------- | ----------- |
| Failed authentications per address  | `MCP_AUTH_FAILURES` / `MCP_AUTH_WINDOW` | 30 per 120s |
| Tool calls per token                | `MCP_TOOL_CALLS` / `MCP_TOOL_WINDOW`    | 600 per 60s |
| List and search page size           | `MCP_MAX_RESULTS`                       | 50          |
| Body characters per call            | `MCP_MAX_BODY_CHARS`                    | 50000       |
| Persistent personal tokens per user | `MAX_MCP_TOKEN_COUNT`                   | 50          |

Only failed authentications are counted, so a working client never approaches that limit.

## Operations

Prometheus includes MCP service state, authentication results, bounded HTTP and tool duration metrics, result counts and result-size histograms.

Authentication is recorded in the user's own `authlog`, readable at `GET /users/:user/authlog`, with `protocol` set to `MCP`. The successful record is written by the MCP listener, which is the hop that sees the client address. The API re-checks the token on each request it serves for a tool, but does not record a second success for it: that entry would carry the internal address rather than the client's, and would add two awaited round trips to every such request, since writing one reads the authlog retention setting first. Failures are recorded at both, and a token's `lastUse` moves whichever listener it reached. Tool call logs contain only the token record ID, user ID, tool name, status, duration and result size. Bearer secrets, tool arguments, search terms, headers and message content are never logged.
