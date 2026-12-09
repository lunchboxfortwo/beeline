# @beeline/server

Beeline's production monolith is one framework-free TypeScript process backed by one PostgreSQL database. It serves the token-authenticated phone and daemon contracts, mounts the GitHub identity routes, and owns monolith GitHub App callbacks and webhooks.

## Surfaces

- `/v1/auth/github/exchange`, `/v1/auth/refresh`: opaque access tokens (15 minutes) and a durable credential for each device sign-in. Renewal keeps that credential; lost replies, inactivity and server restarts do not sign the device out. Legacy sealed rotation replies recover into the same session. Credentials remain hashed in the database and protected by device storage. A credential remains usable until revoked, so its theft requires revoking the session rather than waiting for age-based expiry.
- `/v1/auth/logout`: idempotent revocation of the presented device session and its access tokens; other devices remain signed in. The phone erases local credentials even when offline revocation cannot reach the server. Account deletion also removes its sessions through foreign-key cascades.
- `/v1/auth/github/reconnect`: authenticated replacement of the current
  identity's server-side GitHub credential from a fresh, same-subject GitHub
  ticket; an account mismatch returns `409` and leaves the phone session intact.
- `/v1/avatars/:id`: public, unguessable, non-enumerable URLs for immutable, durable Workspace-avatar WebP bytes; owner/admin writes remain authenticated.
- `/v1/auth/daemon/exchange`: one-use exchange into an opaque daemon token.
- `/v1/phone/*`: the complete indexed phone read surface, named writes from `@beeline/api-contract/phone`, read marks, media, GitHub room tokens, push registration, and OTA receipts.
- `/v1/phone/live`: authenticated WebSocket invalidation plus draft, thought, and presence overlays.
- `/v1/daemon/operations/:name`: only names in `DaemonOperationMap`. There is no event filter, event query, or generic publish endpoint.
- `/v1/releases/helper-minimum`: release-secret-authenticated, per-Machine live raise of the minimum helper version.
- `/v1/github/install/callback`: one-use GitHub App installation completion.
- `/v1/github/webhook`: signature-checked, delivery-ID-deduplicated GitHub events.
- `/healthz`: process health.

All state shared by the two configured Fly Machines is in PostgreSQL. At boot, the server reads PostgreSQL's `max_connections`, reserves at least six connections for releases and operations, and divides the remainder across `BEELINE_SERVER_MACHINES` (default two). Within each machine's budget it caps the app pool at `DATABASE_POOL_MAX` (default five), then allocates enrichment, diagnostics, two job slots, and one separate listener. `/health` reports the measured budget and pressure in each pool. One jobs connection elects the sole push/maintenance owner; its peer takes ownership when the connection dies. The listener uses a session-persistent connection for cross-machine live fanout. Set `DATABASE_LISTENER_URL` when `DATABASE_URL` points through a transaction pooler; it must be a direct PostgreSQL connection string.

Schema migration sets the database default to `jit=off` to avoid compilation cost
on large reads, including through transaction poolers that discard connection
startup options. If database ownership is unavailable (`insufficient_privilege`),
it sets the current role's default instead. These defaults apply to new PostgreSQL
sessions; existing pooler backend sessions need to be replaced to pick them up.
This is a performance setting. Regression coverage: `src/database-jit-default.test.ts`.

Set `BEELINE_MIN_HELPER_VERSION=vX.Y.Z` to enforce a minimum helper release at boot. A helper sends `x-beeline-helper-version` on every daemon HTTP POST and `helperVersion` plus `sourceSha` in its live WebSocket URL; the socket hello echoes the reported helper identity. Once a minimum is active, missing or older versions receive HTTP `426 {"error":"update_required","minVersion":"vX.Y.Z"}` before authentication or database access. A connected older helper receives `{"type":"force-update","minVersion":"vX.Y.Z"}` and the socket closes with code `1008`. Before raising a minimum, deploy helpers that send these fields; earlier servers ignore them. The release owner may raise the minimum without restarting a Machine by POSTing `{"minVersion":"vX.Y.Z"}` to `/v1/releases/helper-minimum` with `BEELINE_RELEASE_NOTIFY_SECRET` as a bearer token on **each pinned Machine**. The endpoint only raises; set the same environment value for restart persistence. `/version` reports the active minimum so the release owner can verify both Machines.

## Local development

```sh
createdb beeline_server_local
DATABASE_URL='postgresql://USER@localhost/beeline_server_local?host=%2Fvar%2Frun%2Fpostgresql' \
  NODE_ENV=development npm run dev -w @beeline/server
```

`local:<github-login>` is accepted as the exchange token only outside production. Production mounts auth on the same listener and consumes GitHub tickets in-process. There is no remote exchange override.

GitHub account/install/repository operations are enabled when `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_APP_SLUG` are all present. `GITHUB_WEBHOOK_SECRET` enables signed webhook intake. FCM push sending runs when `GOOGLE_APPLICATION_CREDENTIALS_JSON` holds the complete Firebase service-account JSON secret; without it, devices remain registered but no FCM delivery claims are created. `GOOGLE_CLOUD_PROJECT` optionally overrides the project ID from that JSON. Startup verifies that the selected credential can mint an access token and fails with a configuration error if it cannot. Never commit the service-account JSON.

Direct iOS delivery uses APNs token authentication. Set `APNS_KEY_P8_BASE64` to the base64-encoded Apple `.p8` key and `APNS_KEY_ID` to its key ID. `APNS_TEAM_ID` defaults to `89KT3SWYAF`, `APNS_BUNDLE_ID` defaults to `app.usebeeline.mobile`, and `APNS_ENVIRONMENT` accepts `production` (the default) or `sandbox`. If `APNS_KEY_P8_BASE64` is absent, iOS delivery remains disabled while Android Firebase delivery continues. Never commit the APNs key.

The mounted auth routes also require `PUBLIC_ORIGIN`, `BEELINE_AUTH_TENANTS_JSON`, and the six `BEELINE_AUTH_OIDC_*` values listed under [Auth configuration](#auth-configuration). The tenants JSON must contain an entry whose host and origin match `PUBLIC_ORIGIN`; production uses `server.usebeeline.app`.

Dictation uses a server-only `GROQ_API_KEY`. With it, phones post each piece
of a dictation's recorded audio to `/v1/phone/transcriptions` as the piece
closes, one at a time, and get back Groq `whisper-large-v3-turbo` text prompted
with the Room lexicon and the text before that piece. Without it, the
route answers 503 and phones keep their on-device transcript. Unset the key to
turn Groq off without an app release.

Managed app sign-in uses a server-only `BEELINE_COMPOSIO_API_KEY`. Configure the
provider's callback verifier to `${PUBLIC_ORIGIN}/v1/apps/oauth/verify` before
enabling the API key.
The verifier sends a single-use session URI to the signed-in phone; the server
completes it with that person's Beeline identity ID and checks the exact pending
account and toolkit. The API key, provider credentials, and tool execution stay
on the server. Each Google Workspace product (Gmail, Calendar, Drive, Docs,
Sheets) is a separate app connection. Existing first-party Google grants are
disconnected during schema migration because their OAuth client cannot be
transferred; people must sign in again through Connect an app. The new server
does not use the old token tables. They remain during the rolling update for
older server images and are removed by a later release migration.

Link Agent Wallet uses a separate, per-consumer hosted OAuth grant. Apply for a
[confidential Link OAuth client](https://docs.stripe.com/agentic-commerce/link-agent-wallet/oauth)
with application name **Beeline**, description **Agents request a specific purchase;
the customer approves it in Link before a one-time payment credential is issued**,
and exact production redirect URI
`https://server.usebeeline.app/v1/link/oauth/callback`. Register the matching
local/test origin separately if needed. Set `BEELINE_LINK_CLIENT_ID`,
`BEELINE_LINK_CLIENT_SECRET`, `BEELINE_LINK_PUBLISHABLE_KEY` (`pk_live_...` in
production), and `BEELINE_LINK_TOKEN_KEY` (stable base64-encoded 32 random
bytes) on the server only. Request `payment_methods.agentic userinfo:read`;
the latter lets Workbench state the consumer's US/Canada eligibility. A Stripe
secret API key does not authenticate Link. Agent spend requests use the
consumer OAuth token at `api.link.com`; the server alone stores and refreshes
that encrypted grant. Link's own approval is the purchase decision. The Link
approval card goes to the owner's private Link DM; the agent's wait tool gets
the approved one-time card or Shared Payment Token and can fill ordinary
checkout fields with Squire. Link test mode is selected per spend request and
does not charge the underlying method.

Apps connect through one front door: an agent's `connect_app` or Workbench →
Connect an app. The server chooses the route in a fixed order — an app already
connected in Workbench, managed OAuth for a supported app, then Trusty Squire
with an API key, then Squire in a browser only when the app has no API — and
records each choice in `workspace_app_routes`. An existing Registry MCP
connection remains usable, but new route decisions do not select one. Every
use is authorized as `app:<key>` and recorded in `workspace_app_usage`
(`src/app-connections.ts`).

The browser client is hosted separately at `https://web.usebeeline.app`. Set
`BEELINE_WEB_APP_ORIGINS=https://web.usebeeline.app` in production so the server
answers that exact origin's API preflights and admits its exact
`/beeline/github-callback` app-completion URL. The same origin gate covers the
GitHub completion-recovery endpoints used while the browser popup is open. It does not change
`PUBLIC_ORIGIN`, the GitHub provider callback, app-link hosts, or the landing site at
`https://usebeeline.app`.

```sh
npm run typecheck -w @beeline/server
npm test -w @beeline/server
```

The one-time legacy workspace migration is complete. Historical results are recorded in
[production-import-rehearsal-2026-08-31.md](docs/production-import-rehearsal-2026-08-31.md).

The legacy `BUZZY_AUTH_TENANTS_JSON` name still works; `BEELINE_AUTH_TENANTS_JSON` wins when both are set.

## Auth configuration

Required configuration:

- `DATABASE_URL`
- `BEELINE_AUTH_TENANTS_JSON`, for example
  `[{"host":"auth.example","community":"stable-identity-namespace","roomCommunityIds":["community-uuid-a","community-uuid-b"],"origin":"https://auth.example"}]`.
  `community` namespaces durable identity links and may intentionally remain the old host across
  aliases. `roomCommunityIds` is the non-empty allowlist of server-stamped tenant UUIDs from
  `channels.community_id` whose Rooms this auth tenant serves. Do not use the client-authored
  `community` tag from a Room create event for this list.
- `BEELINE_AUTH_OIDC_ISSUER`
- `BEELINE_AUTH_OIDC_AUTHORIZATION_ENDPOINT`
- `BEELINE_AUTH_OIDC_TOKEN_ENDPOINT`
- `BEELINE_AUTH_OIDC_JWKS_URI`
- `BEELINE_AUTH_OIDC_CLIENT_ID`
- `BEELINE_AUTH_OIDC_CLIENT_SECRET` (mandatory when `NODE_ENV=production`)
- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `GITHUB_APP_ID`
- `GITHUB_APP_SLUG`
- `GITHUB_APP_PRIVATE_KEY` (PEM; `\\n`-escaped environment values are accepted)
- `GITHUB_WEBHOOK_SECRET`
- `BEELINE_AUTH_SETUP_TOKEN` (optional) — shared secret that gates the GitHub App
  manifest setup page (`/auth/github/app-setup`) and the on-demand drift
  endpoint (`/auth/github/app-drift`). When unset both surfaces refuse; they
  are operator-only, never public.

### Creating the GitHub App: use the manifest setup page

THE way to create the Beeline GitHub App is the manifest flow — do not
hand-assemble checkboxes on github.com. A hand-created app once shipped with
`"events": []`: webhook URL and secret were right, but GitHub delivered
nothing and the repository-activity feed was silently dead.

1. Set `BEELINE_AUTH_SETUP_TOKEN` on the Beeline server and open
   `https://<tenant>/auth/github/app-setup?token=<BEELINE_AUTH_SETUP_TOKEN>`.
2. Submit the form. It POSTs a prebuilt manifest to GitHub's
   `github.com/settings/apps/new` with everything preconfigured: the webhook
   URL, the events the product
   consumes (`star`, `issues`, `pull_request`, `pull_request_review`, `push`, `check_run`, `check_suite`, `status`), and exactly the permission set
   the code paths need (`apps/server/src/auth/github-manifest.ts` documents each one).
   GitHub generates the webhook secret during creation.
3. GitHub redirects back to the same page with a one-time code; the service
   exchanges it via `POST /app-manifests/{code}/conversions` and renders a
   copy-paste `GITHUB_*` environment block. The block is shown once
   and never logged — stage it in the Beeline server environment for the next release.
4. Set the App webhook URL to `https://<tenant>/v1/github/webhook` before installing the App on your account or organization.

The startup drift check compares the live App (`GET /app`) against the same
required events + existing-feature permissions every time the service boots and logs one plain,
actionable line naming anything missing plus the fix URL
(`https://github.com/settings/apps/<slug>/permissions`); the same check runs
on demand at `/auth/github/app-drift?token=<BEELINE_AUTH_SETUP_TOKEN>`. The
check is best-effort — an unreachable api.github.com logs one line and never
crashes the service.

### Updating an existing App for repository secrets and environments

The manifest change only affects newly created Apps. The owner must update the existing
Beeline App on github.com; deploying this code does not change its registration.

1. Open the App owner's **Settings → Developer settings → GitHub Apps** (for an
   organization-owned App, start at that organization's Settings), then **Edit**
   beside the Beeline App.
2. Open **Permissions & events → Repository permissions**. Set **Secrets** and
   **Environments** to **Read and write**, then **Save changes**. Leave other grants unchanged.
3. As lunchboxfortwo, open GitHub's permission-update notification email
   and follow **Review permission request** for that installation. Review and accept
   the two added permissions. The installation can also be reached from
   **Settings → Applications → Installed GitHub Apps → Configure** beside the Beeline App.
4. Retry the repository secrets request with a newly minted installation token:
   `gh api repos/lunchboxfortwo/beeline/actions/secrets`. It should return HTTP 200.
   Do not put secret values in logs or chat.

GitHub retains the installation's previous permissions until its owner approves the update.
Existing Beeline features continue to work without the new grants. See GitHub's
[registration update guide](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration)
and [permission approval guide](https://docs.github.com/en/apps/using-github-apps/approving-updated-permissions-for-a-github-app).

### GitHub user-token rotation

The GitHub App requests user authorization during installation, so its User
authorization callback is `https://<tenant>/auth/github/callback` and GitHub's
Setup URL field is intentionally unavailable. Keep **Redirect on update**
enabled: the same callback dispatches `installation_id`/`setup_action` returns
from installs and repository-selection updates before deep-linking to Beeline.
An organization that requires approval returns `setup_action=request` with no
`installation_id` while the install is still pending; that is an unfinished
installation, never a dead link — the callback says so, spends nothing, and
lets GitHub's later approval callback complete the same state. Reconciliation
(every five minutes) picks up an approved install even if that callback never
lands.
Enable the GitHub App dashboard's **Expiring user authorization tokens** setting.
It is a GitHub App setting, not an OAuth scope: when GitHub returns a refresh
token and expiry, Beeline seals them in server-side credential storage and uses
the refresh grant to rotate an expiring user token. Without a usable refresh
grant, an expired or rejected credential requires the person to reconnect
GitHub; temporary GitHub API failures do not make that determination. This
repository cannot verify the production App setting.
The webhook URL is `https://<tenant>/v1/github/webhook` with the `installation`
and `installation_repositories` events enabled. The older
`/auth/github/installed` and `/auth/github/install/callback` routes remain only
as compatibility aliases. Body daemons obtain short-lived tokens from this
service for clone, fetch, push, pull-request operations, repository settings,
rename, preview, and CI reads; the App private key stays here.

Monolith production uses `https://server.usebeeline.app/auth/github/callback`.
`usebeeline.app` is the static Pages origin, not an auth tenant. Retired service
domains must not be restored to production tenant configuration.

HTTP OIDC endpoints are accepted only for local emulators when
`BEELINE_AUTH_ALLOW_INSECURE_OIDC=true` and `NODE_ENV` is not `production`.

## Google sign-in

Google sign-in is on for every user. `/auth/capabilities` always reports
`google: true`, and any verified Google account may sign in.

The browser requests `openid email profile`; only verified email supplies the
initial handle. The OAuth client, nonce, PKCE, issuer, audience and one-use
ticket remain server verified. `/auth/oidc/completion` recovers dropped
redirects through the state-bound recovery secret on native, web and desktop.
Profiles are initialized once and are preserved on subsequent sign-ins.
Accounts are never linked by email.

Android store builds with the `GoogleAccountPicker` module use Credential
Manager's explicit Sign in with Google picker. The server provides its web
client ID and a one-use nonce through `/auth/oidc/native/start`; completion
checks Google's signature, issuer, web audience, nonce, expiry and authorized
party before issuing the existing recovery ticket. Configure
`BEELINE_AUTH_GOOGLE_ANDROID_CLIENT_IDS` with the comma-separated Android
OAuth client IDs registered in the same Google Cloud project for
`app.usebeeline`, including the Play app-signing and EAS development SHA-1
certificates. Never substitute an Android client ID for the server's web
client ID. The native start route fails closed until the Android clients are
configured. Any native-picker or native-route failure falls back to browser
Google sign-in, including unregistered test signing keys and servers without
these routes or client configuration. Native and browser attempts use separate
recovery secrets, so a failed native flow cannot block the browser retry.
Browser sign-in on iOS and existing Android binaries is unchanged.
Shipping the picker requires a new Android store build, not an OTA alone.

See [environment naming and compatibility](../../docs/environment-names.md) for the full migration and production staging rules.

## Server sign-in attempt history

This is not a defect report: this adds observation without changing sign-in.
The monolith stores a separate append-only `signin_attempt_events` ledger for
Google and GitHub, including native Android picker starts/completions. Each
server attempt has its own ID; `funnel_attempt_id` joins the client's existing
attempt, and may be shared by browser fallback attempts. Missing/invalid funnel
context leaves install/platform/version NULL; the attempt is still logged.
No names, email addresses, tokens, authorization codes or ID tokens are stored.
Only allowlisted provider error codes are retained; other values become
`provider_error`. `failed` means server verification failed.

Run this query for the last stage and the last checkpoint before expiry.
Expiry means the server never saw a successful exchange by the deadline; it
does not prove whether the person closed the picker, killed the app, lost
connectivity or left it open. Provider denial is recorded separately from an
explicit app cancel. A successful exchange means the server issued its successful
response; receipt by the device cannot be proven by the server.

The shared `TokenAuth` session-issuance path records `ticket_exchanged` for both
phone HTTP exchanges and Rooms MCP browser callbacks. MCP sign-in does not call
the phone exchange endpoint. Do not interpret a missing phone endpoint request
as an unredeemed ticket, or compare successes predating this ledger with its
later attempts. Investigation and device-proof limits: [October 29 sign-in
investigation](../../docs/signin-oct29-investigation.md).

```sql
WITH history AS (
  SELECT e.*, row_number() OVER (
    PARTITION BY attempt_id
    ORDER BY occurred_at DESC, error_code IS NOT NULL DESC,
      CASE stage WHEN 'expired' THEN 7 WHEN 'ticket_exchanged' THEN 6
        WHEN 'cancelled' THEN 5 WHEN 'failed' THEN 4 WHEN 'ticket_issued' THEN 3
        WHEN 'provider_returned' THEN 2 ELSE 1 END DESC
  ) AS recency
  FROM signin_attempt_events e
), checkpoints AS (
  SELECT DISTINCT ON (attempt_id) attempt_id, stage
  FROM signin_attempt_events WHERE stage <> 'expired'
  ORDER BY attempt_id, occurred_at DESC, error_code IS NOT NULL DESC,
    CASE stage WHEN 'ticket_exchanged' THEN 6 WHEN 'cancelled' THEN 5
      WHEN 'failed' THEN 4 WHEN 'ticket_issued' THEN 3
      WHEN 'provider_returned' THEN 2 ELSE 1 END DESC
)
SELECT h.attempt_id, h.install_id, h.funnel_attempt_id, h.provider,
       h.platform, h.version, s.occurred_at AS started_at,
       CASE WHEN c.expires_at < now()
              AND h.stage NOT IN ('ticket_exchanged','cancelled','failed')
              AND h.error_code IS NULL THEN 'expired'
            ELSE h.stage END AS last_stage,
       p.stage AS last_checkpoint, h.error_code,
       CASE WHEN c.expires_at < now()
              AND h.stage NOT IN ('ticket_exchanged','cancelled','failed')
              AND h.error_code IS NULL THEN c.expires_at
            ELSE h.occurred_at END AS last_stage_at
FROM history h
JOIN signin_attempt_events s ON s.attempt_id=h.attempt_id AND s.stage='started'
JOIN checkpoints p ON p.attempt_id=h.attempt_id
LEFT JOIN signin_attempt_correlations c ON c.attempt_id=h.attempt_id
LEFT JOIN signin_funnel_installs i ON i.install_id=h.install_id
WHERE h.recency=1 AND NOT (h.internal OR COALESCE(i.internal,false))
ORDER BY started_at DESC;
```

GitHub installation onboarding preserves one attempt across both provider callbacks.
Each callback is appended; a denial at installation reports `provider_returned`
with `access_denied`, and successful app exchange reports `ticket_exchanged`.

Join `signin_funnel_events` on both `install_id` and
`attempt_id = funnel_attempt_id`. Internal installs are excluded using their
current funnel classification, including accounts classified after sign-in.
The ledger retains whole attempts for ninety days from their start, matching
sign-in funnel detail retention. Existing funnel maintenance appends expiry and
removes expired correlation hashes; the query infers expiry before maintenance.
The separate correlation table contains only hashes, IDs and deadlines, never
the deleted continuation secrets. Log errors are swallowed and sent to Sentry
without SQL errors or parameter values.
