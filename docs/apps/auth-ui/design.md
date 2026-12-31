---
title: "Sentin8:Auth-UI - Architecture (DDD)"
sidebar_label: "Architecture (DDD)"
mdx:
  format: md
custom_edit_url: https://github.com/Sentin8/sentin8-auth-ui/edit/main/DESIGN.md
---
# Sentin8 Auth Hosted UI (auth-ui) - Detailed Design Document

> Audience: maintainers, reviewers, and architects modifying the hosted auth
> UI. For the overview read `auth-ui/README.md`; for the business view read
> `auth-ui/BUSINESS.md`. All endpoints and claims below describe Sentin8:Auth
> as implemented - the UI never calls another service.

## 1. Scope & Context

**Owns (UI responsibilities):**

- Rendering of all human-facing auth steps: sign-in, sign-up, MFA, password
  reset (request + confirm), email verification, OAuth consent with FDX
  account selection, RFC 8628 device approval, CIBA Assisted Login
  confirmation, EUDI wallet sign-in.
- Client-side design-system implementation (theme, branding application,
  logo fallback chain), per-page form validation and error rendering.
- Client-side observability: correlation ids, in-memory log ring buffer,
  flow metrics, alert thresholds.
- e2e automation bridge on `window` (`sentin8TestSignUp`, `sentin8TestSignIn`,
  `sentin8TestNavigate`) that drives the same widget code as user clicks.

**Does NOT own (delegated to Sentin8:Auth):**

- Authentication decisions, credential verification, MFA enforcement,
  lockout/rate-limit policy - the UI submits credentials and renders the
  result; the Auth service decides.
- Session durability - the session lives in the Auth cookie; the UI holds no
  durable credentials.
- OAuth authorization logic (PAR, PKCE minting, consent storage,
  `code` issuance) - the UI only round-trips context and follows redirects.
- Password-reset and email-verification token semantics - token generation,
  single-use enforcement, and expiry are Auth-owned.
- Branding storage and resolution (org base → env override) - Auth resolves
  and serves it; the UI consumes `GET /v1/branding`.

```mermaid
graph TD
    subgraph UIBox["apps/auth-ui (Flutter Web bundle)"]
        PAGES["Route pages (sign-in, sign-up, mfa, consent, device, ciba, wallet, ...)"]
        API["AuthApi"]
        BRANDING["BrandingScope / BrandingProvider"]
        THEME["Theme + branding application"]
        OBS["AuthUiLogger / Metrics / Alerts"]
        BRIDGE["window.sentin8Test* bridge"]
    end
    subgraph AuthSvc["Sentin8:Auth - same origin"]
        STATIC["Static UI + SPA fallback"]
        AUTHAPI["/v1/* auth APIs · /oauth/*"]
    end
    PAGES --> API
    BRANDING -->|"GET /v1/branding"| AUTHAPI
    API -->|"session cookie + CSRF"| AUTHAPI
    STATIC -->|"app bundle"| UIBox
    PAGES -->|"browser redirects"| AUTHAPI
    BRIDGE -.->|"drives"| PAGES
    THEME --- PAGES
    OBS --- PAGES
```

### 1.1 System Context

```mermaid
graph TD
    DEV["End user (browser)"] -->|"visits /sign-in, /consent, /device, /ciba/assisted/{id}, /wallet"| UI["auth-ui"]
    BFF["Sentin8:BFF /oauth/login"] -->|"redirect with OAuth context"| UI
    CLI["sentin8-cli device flow"] -->|"opens /device?user_code=..."| UI
    TELLER["Operator (Assisted Login)"] -->|"opens /ciba/assisted/{id}"| UI
    WALLET["EUDI wallet holder"] -->|"opens /wallet"| UI
    UI -->|"same-origin /v1/* · /oauth/*"| AUTH["Sentin8:Auth"]
    AUTH -->|"302 to redirect_uri?code&state"| CLIENT["Relying client (BFF callback, CLI, app)"]
```

## 2. Runtime Architecture

### 2.1 Component View

```mermaid
graph TD
    subgraph App["AuthApp (lib/main.dart)"]
        ENTRY["main(): semantics + test bridge + branding scope"]
        ROUTER["onGenerateRoute route table<br/>reads path + window.location.search"]
        subgraph Pages
            SIGNIN["SignInPage"]
            SIGNUP["SignUpPage"]
            MFA["MfaPage"]
            FORGOT["ForgotPasswordPage"]
            RESET["ResetPasswordPage"]
            VERIFY["EmailVerifyPage"]
            CONSENT["ConsentPage"]
            RECOVER["AccountRecoveryPage (placeholder)"]
            DEVICE["DevicePage"]
            ASSISTED["AssistedLoginPage"]
            WALLET["WalletSignInPage"]
            PASSKEY["PasskeyEnroll/VerifyPage (unrouted)"]
        end
        APICLIENT["AuthApi + DTOs + AuthApiException"]
        BRAND["BrandingScope → BrandingProvider"]
        THEME["theme.dart design system<br/>+ AuthUiFooter (legal links + Powered by)"]
        OBS["observability.dart"]
    end
    ENTRY --> ROUTER --> Pages
    Pages --> APICLIENT
    ENTRY --> BRAND --> THEME
    OBS -.-> Pages
```

### 2.2 Request Lifecycle - Identifier-first sign-in with MFA and OAuth completion

`SignInPage` is a two-step state machine on ONE route (`/sign-in`):
step 1 collects the email and calls the identify endpoint; step 2
renders the credential UI the identify answer prescribes (password
field, passkey button, MFA expectation label). All 13 OAuth context
params live in widget state across the steps - they never round-trip
through URLs. A refresh lands back on step 1 (standard identifier-first
behavior). `POST /v1/sign-in` itself is unchanged: the same single-shot
password path serves the HTML `/oauth/login` surface, the one-shot
test bridge, and the device/assisted operator forms.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant UI as auth-ui (SignInPage)
    participant A as Auth API
    B->>UI: GET /sign-in?client_id&redirect_uri&state&code_challenge&scope
    UI->>B: step 1 - email field + Continue
    B->>UI: email submitted
    UI->>A: POST /v1/sign-in/identify {email}
    A-->>UI: {continuation_token, methods, mfa_required}
    UI->>B: step 2 - locked email chip + password field / passkey button
    alt password path (always available)
        UI->>A: POST /v1/sign-in {email, password}
        alt mfa_required
            A-->>UI: {status: needs_mfa, pending_token_id, factor_id}
            UI->>B: navigate /mfa?pending_token_id=...
        else ok
            UI->>A: POST /oauth/authorize/continue {...} (consent-gated)
            UI->>B: location.href = redirect_url
        end
    else passkey path (methods contains passkey)
        UI->>A: POST /v1/passkey/sign-in/begin {continuation_token}
        A-->>UI: {challenge, rp_id, allow_credentials, challenge_id}
        UI->>B: navigator.credentials.get() (userVerification=required)
        UI->>A: POST /v1/passkey/sign-in/finish {challenge_id, assertion fields}
        A-->>UI: {status: active, session_cookie}
        UI->>A: POST /oauth/authorize/continue {...}
        UI->>B: location.href = redirect_url
    end
    Note over UI,A: The one-shot test bridge fills email, advances to step 2,<br/>fills password, and submits - `sentin8TestSignIn(email, password)`<br/>keeps its single-call contract for the OIDF battery.
```

The WebAuthn browser calls go through the typed `package:web`
bindings (`webauthn.dart`: `PublicKeyCredentialRequestOptions`,
`CredentialsContainer.get()`); the former JS-unsafe
getProperty/callMethod helpers are deleted with the dead unrouted
passkey pages they served.

### 2.3 Request Lifecycle - Consent with FDX account selection

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant C as ConsentPage
    participant A as Auth API
    B->>C: GET /consent?client_id&scope&user_id&session_token&consent_flow...
    opt consent_flow present
        C->>A: GET /v1/auth/consent/accounts?user_id&session_token
        A-->>C: accounts [{nickname, type, masked_number, balance}]
        C->>B: render account list (pre-selected, All/None)
    end
    C->>A: POST /oauth/authorize/continue {..., selected_account_ids}
    alt approved
        A-->>C: {redirect_url}
        C->>B: location.href = redirect_url
    else error
        C->>B: fallback navigate /oauth/authorize
    end
    note over C,A: Deny path: redirect_uri?error=access_denied&state=...
```

### 2.4 Request Lifecycle - Device approval (RFC 8628)

The device page is a state machine over the verification journey:
`enter-code → sign-in (if needed) → MFA (if required) → confirm →
terminal(approved|denied|expired)`. Both entry modes are supported: a
`verification_uri_complete` link (`?user_code=XXXX-XXXX`) AND manual code
entry at the bare `verification_uri` (the RFC's canonical typed-code
interaction - the page shows its own code input when the URL carries no
`user_code`).

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant D as DevicePage
    participant A as Auth API
    B->>D: GET /device (with or without ?user_code=)
    alt user_code absent
        D->>B: render code input (uppercase-normalized XXXX-XXXX)
        B->>D: user types code
    end
    D-->>+A: GET /v1/session (deferred 50ms, cookie auth)
    alt active session
        A-->>D: {session_token, user_id}
        D->>B: show code + Approve / Deny buttons
    else no session
        D->>B: render inline sign-in form
        B->>D: credentials
        D->>A: POST /v1/sign-in {email, password}
        alt needs_mfa (status == "needs_mfa")
            A-->>D: {status:"needs_mfa", pending_token_id, factor_id}
            D->>B: render TOTP input
            B->>D: 6-digit code
            D->>A: POST /v1/mfa/verify {code, pending_token_id}
            A-->>D: 200 {status:"active", session_cookie}
            Note over D: cookie is now set - approval proceeds cookie-authenticated
        else ok
            A-->>D: {token}
        end
    end
    D->>A: POST /device/verify {user_code, action} (cookie+CSRF or Bearer)
    alt action=approve → 2xx
        D->>B: terminal "approved" state (CLI completes on next poll)
    else action=deny → 2xx
        D->>B: terminal "denied" state (CLI poll answers access_denied)
    else 404
        D->>B: terminal "expired/invalid" state
    else 401 mfa required
        D->>B: render TOTP step (pending_mfa session rejected)
    end
```

### 2.5 Wallet sign-in polling lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant W as WalletSignInPage
    participant A as Auth API
    B->>W: GET /wallet
    W->>A: GET /v1/auth/wallet/metadata
    A-->>W: {trusted issuer count}
    W->>B: redirect GET /oauth/authorize?prompt=wallet&response_type=vp_token&client_id=sentin8-cli
    loop every 2s (Future.doWhile)
        W->>A: GET /v1/session
        A-->>W: unauthenticated (401/404) until wallet presentation completes
    end
    A-->>W: {user_id}
    W->>B: location.assign('/')
```

## 3. Data Model

The UI is stateless on the server and owns no tables. Client-held ephemeral
state (all in-memory, never persisted):

| State | Holder | Lifetime | Purpose |
|---|---|---|---|
| CSRF token (`_restoredSessionToken`) | `AuthApi` | page session | Arms `x-sentin8-csrf` on cookie-authenticated mutations |
| Correlation id (`a8u-<epoch>-<rand>`) | `observability.dart` | page session | Request tracing across pages of one session |
| Branding (`logoUrl, logoIconUrl, logoUrlLight, logoIconUrlLight, primaryColor, accentColor, fontFamily, themeMode, customCss, signInText, organizationName, privacyUrl, termsUrl`) | `BrandingProvider` | page session | Theme + logo (light/dark) + sign-in text + footer legal links + injected custom CSS |
| Identify answer (`continuationToken, methods, mfaRequired, email`) | `SignInPage` state machine | step 2 of one page visit | Credential step routing (password / passkey / MFA expectation); dropped on Back |
| OAuth context (`client_id, redirect_uri, state, code_challenge, scope, consent_required`) | constructor args + URL params | single page + query-string round-trip | Resume the authorization flow |
| Client display (`logoUri, clientUri, policyUri, tosUri, clientName`) | `SignInPage` state (fetched in initState) | page session | The REQUESTING client's DCR display metadata (RFC 7591 §2.1: the OP displays the client's `logo_uri`/`policy_uri`/`tos_uri` to the End-User) - rendered as the client identity strip |
| Form state (inputs, errors, strength meter) | per-page `StatefulWidget` | page lifecycle | Input and error display |
| Logger ring buffer (500 entries) / metrics / alert windows | `observability.dart` | page session | In-memory diagnostics |

## 4. API Surface

The UI is a **consumer** of the Sentin8:Auth API. It originates calls to the
following surfaces (all same-origin; mutations carry `x-sentin8-csrf` when a
session token id is known; GETs do not):

| Endpoint | Use | Auth |
|---|---|---|
| `POST /v1/sign-in` {email, password} | credential sign-in; response `ok` (token, cookie) or `needs_mfa` (pending_token_id, factor_id) | anonymous → cookie session |
| `POST /v1/sign-up` {email, password, first_name?, last_name?, client_id?} | registration; `client_id` names the requesting app so its `allow_signup` policy is enforced (403 when the app admits no self-registration) | anonymous |
| `GET /v1/session` | session probe (device, assisted, wallet polling) | cookie |
| `POST /v1/mfa/verify` {code, pending_token_id} | TOTP step (sign-in activation; consumes the pending challenge and activates the session) | pending session token |
| `POST /v1/password/reset-request` {email} | reset email send | anonymous (always-success response) |
| `POST /v1/password/reset-confirm` {token, password} | reset completion | anonymous token |
| `POST /v1/email/verify` {token} | email verification | anonymous token |
| `POST /oauth/authorize/continue` {..., selected_account_ids?} | mint authorization code | session + CSRF |
| `GET /v1/auth/consent/accounts?user_id&session_token` | FDX account list for consent | session token |
| `POST /device/verify` {user_code, action: approve\|deny} | device-code approval/denial | cookie+CSRF or Bearer; active session only (pending_mfa → 401) |
| `GET /v1/ciba/assisted/{auth_req_id}` / `POST .../complete` | Assisted Login read/confirm | cookie+CSRF |
| `GET /v1/auth/wallet/metadata` | trusted issuer info for wallet UI | anonymous |
| `GET /v1/branding?client_id=[&origin=]` | tenant + requesting-app merged branding (org → env → app) | cookie, credentials include |
| `GET /v1/auth/client/display?client_id=` | the REQUESTING client's DCR display fields (RFC 7591 §2.1 - logo/policy/TOS rendering on the sign-in page, plus `allow_signup` which hides the Sign up link and sign-up form for an employee app) | anonymous (pre-session surface) |
| `POST /v1/sign-in/identify` | step 1: email → continuation token + method hints (identifier-first) | anonymous, bot-gated |
| `POST /v1/passkey/sign-in/begin` + `/finish` | step 2 passkey factor: assertion ceremony → active session | continuation token; WebAuthn userVerification=required |

Client-side browser navigation surfaces (not API calls, part of flows):
`/oauth/authorize?...` (authorization request, PAR-conserving), final
`redirect_uri?code=&state=` (or `?error=access_denied`), in-app step URLs
(`/mfa?sessionId=`, `/consent?...`, `/sign-up?...`, `/device` (typed code
entry) or `/device?user_code=` (complete-link), `/ciba/assisted/{id}`,
`/wallet`).

Static hosting surface (Auth server): `ServeDir` over the built bundle with
SPA fallback to `index.html`, so any unknown path (e.g. deep link) renders the
matching Flutter route.

## 5. Cross-Cutting Concerns

- **Authentication/token verification**: delegated entirely to Sentin8:Auth -
  the UI sends no bearer tokens for same-origin calls; the cookie session is
  the principal. The only Bearer usage is `POST /device/verify` right after
  sign-in within DevicePage when no cookie session pre-exists.
- **CSRF**: `x-sentin8-csrf: <session token id>` armed in memory by
  `AuthApi` on mutations when the id is known.
- **Correlation / audit**: `x-sentin8-correlation-id` on every request,
  fresh per browsing session; server audit trail lives in Sentin8:Auth.
- **Enumeration protection**: forgot-password always renders success.
- **Error fidelity**: `AuthApiException` carries status + message; pages map
  401/403/409/422/429 to friendly copy; network failures are generic retries.
- **Branding resolution**: Auth resolves **org-base → env-override → app-override** (per field, non-empty wins; the app scope keys on the authorize request's `client_id`, see auth `DESIGN.md` §4.1). The UI falls back per-field (compiled default → branding value → bundled logo).
- **Theme/text propagation rule**: a page NEVER uses a fixed palette style. All text goes through the brightness-aware helpers (`h1For`/`h2For`/`h3For`/`bodyFor`/`bodySecondaryFor`/`captionFor`/`labelFor`) and all muted icons through `iconMutedFor`/`textPrimaryFor`. Those helpers resolve brightness from `Theme.of(context)` and the font from the tenant `fontFamily` (via the `ThemeData.textTheme` that `sentin8ThemeForBranding` builds), so a tenant `theme_mode`, palette, and font reach every page - including MFA, forgot/reset password, email verification, account recovery, device approval, assisted login, and wallet sign-in.
- **Page layout rule**: a page's form panel sits in the horizontal AND vertical middle of the viewport. A scrollable body gives its child unbounded height, so `MainAxisAlignment.center` has no free space to distribute and the panel anchors to the top; the scrollable sign-in body therefore floors its column at the viewport height (`LayoutBuilder` + `BoxConstraints(minHeight: constraints.maxHeight)`), which keeps the panel centred while the form can still scroll on a short screen. The sign-in footer (legal links + Powered by) sits directly under the dialog in the same centring column - never pinned to the bottom of the page. Because the footer takes part in that centring, the column carries a hidden, non-interactive mirror copy of the footer above the dialog so the visible footer and its mirror cancel out and the dialog itself stays at the exact vertical centre (a hardcoded spacer would drift with the footer's height). The other pages centre via a bounded body (`Column` directly or `GlassPanel`'s own `Center`); the widget test `Sign In panel is vertically centred in the viewport` pins the rule.
- **Logo rule**: every page that has a brand header renders `Sentin8Logo`, which resolves `logo_icon_url` → `logo_url` → bundled SVG, and - on a light theme - prefers `logo_icon_url_light`/`logo_url_light` before the dark pair, so a dark wordmark never lands on a light card.
- **Brand typeface**: the tenant face arrives as `font_url` (where the file lives) plus `font_family` (the name to register it under). The UI never loads `font_url` itself: `BrandingFontScope` fetches `/v1/branding/font` - same origin, so `font-src 'self'` admits it - registers the bytes with a `FontLoader` under `font_family`, and only then rebuilds the theme with that family. A missing URL, a failed fetch or an undecodable file leaves the compiled face in place; the guard-rails (https only, timeout, size cap, content-type allowlist) live server-side in Auth.
- **Custom CSS**: the tenant `custom_css` string is injected as a single same-origin `<style id="sentin8-tenant-css">` element (created/updated on branding load; never fetched, never `@import`-ed) so tenant rules apply to the Flutter host document (fonts, scrollbars, focus rings) without a network dependency or CSP break.
- **Tenant/legal links**: the footer legal links always render: tenant `privacyUrl`/`termsUrl` → the platform defaults (`https://sentin8.dev/privacy`, `https://sentin8.dev/terms`) when the tenant set none - an auth page never hides its legal surface. Links open in a new tab (`window.open`) so a legal read never aborts the in-progress sign-in/sign-up flow.
- **Client identity (RFC 7591 §2.1)**: when the authorize
  request carries a `client_id`, the sign-in page fetches the client's
  DCR display metadata and renders the client identity strip - the
  `logo_uri` image, the display name, and the `policy_uri`/`tos_uri`
  links - so the End-User sees WHICH client they are authenticating
  to (the OP's display SHOULD). Absent members render nothing; an
  unknown client falls back to the platform branding alone. The strip
  links open in a new tab (the same footer posture). The name shown is the
  app's own host, derived from the authorize request's `redirect_uri`
  (`https://bff.{app-host}/auth/callback` -> `{app-host}`), so the End-User
  sees the address they are signing in to instead of the DCR's generated
  `app-instance-<uuid>` client name; a missing `redirect_uri` falls back to
  the registered `client_name`.
- **TLS posture**: served only from the Auth TLS origin (platform post-
  quantum TLS); no external CDN dependencies (CanvasKit is force-served from
  `/canvaskit/` on the same origin - air-gapped-safe loading).
- **Graceful degradation**: branding fetch failure never blocks rendering;
  consent account-list failure renders scope consent only.

## 6. Failure Modes & Recovery

```mermaid
flowchart TD
    A[API call issued] -->|2xx| OK[render success / next step]
    A -->|4xx AuthApiException| MAP{status code}
    MAP -->|401| F1[invalid credentials copy]
    MAP -->|403| F2[locked account copy]
    MAP -->|429| F3[rate-limit copy]
    MAP -->|409| F4[duplicate email copy]
    MAP -->|422| F5[invalid format copy]
    MAP -->|other| F6[message passthrough]
    A -->|network error| F7[Network error. Please try again.]
    OK --> NEXT
    F1 & F2 & F3 & F4 & F5 & F6 & F7 --> NEXT[form retryable by user]
```

- **Session probe failures**: `GET /v1/session` 401/404 is treated as "no
  session" (device/assisted flows then present sign-in inline) - never an
  error.
- **Reset-confirm 401** renders "Reset link expired or invalid" as a terminal
  state.
- **Consent fallback**: on `authorize/continue` failure the page navigates to
  `/oauth/authorize` with the round-tripped context so the authorization
  server re-derives the flow.
- **Wallet polling**: unauthenticated poll responses simply continue the
  `Future.doWhile` loop; only completion ends it.
- **Static-asset/SPA fallback**: any unknown route falls back to
  `index.html`; Flutter's default route renders sign-in.

## 7. Concurrency & Performance Model

- Single-isolate Flutter Web build (CanvasKit); no background workers.
- One active HTTP request family per user action; no connection pooling
  beyond the browser default.
- Polling: wallet sign-in polls `GET /v1/session` every 2 s bounded by
  `Future.doWhile` while unauthenticated - the only recurring request loop.
- Branding fetch is fire-and-forget; rendering never blocks on it.
- Release build (`flutter build web --release --dart-define=SENTIN8_VERSION`)
  with tree-shaken icons; assets limited to logo SVGs.

## 8. Invariants, Insecure-Defaults Rejected, Unsafe Rationale

**Consent credential never in a URL (hardening §3.23.10).** The consent
page reads no `session_token` from its query; its API calls
(`/v1/auth/consent/accounts`, `authorizeContinue`) authenticate from the
same-origin `__session` cookie and send `X-Sentin8-CSRF` (armed at sign-in
or by `GET /v1/session`) on the cookie-authenticated mutation.

1. Same-origin only: no API call ever targets another host; there is no
   configurable backend address.
2. Credentials (email/password) are confined to form state and one request
   body; nothing is cached or logged.
3. Durable sessions live only in the Auth cookie; no web-storage tokens.
4. CSRF is applied only to mutations and only when the token id is in memory.
5. OAuth context is never dropped across navigations; sign-up defers
   authorization to a fresh `/oauth/authorize` rather than fabricating a
   code-grant completion client-side.
6. Enumeration is never leaked (reset requests report unconditional success).
7. A client that does not admit sign-up (`allow_signup = false` in its
   display metadata) renders no Sign up link and no sign-up form; a direct
   `/sign-up` visit answers with the unavailable notice. The server enforces
   the same policy, so the hidden link is never the only guard.
8. No `unsafe` Dart interop beyond documented `package:web` bindings; the
   WebAuthn interop pages (unrouted) use plain JS interop without unsafe
   casts, with base64url helpers implemented in Dart.

## 9. Testing Strategy

```mermaid
graph TD
    U["Unit / widget tests (test/widget_test.dart)<br/>form validation, DTO mapping, theme fallbacks"]
    V["Visual regression (test/visual_regression_test.dart)<br/>theme + branding rendering<br/>(dark/light sweep across every page · app scope · logo fallback · CSS injection)"]
    E["E2E browser tests (platform e2e-ts)<br/>via semantics DOM + window.sentin8Test* bridge<br/>drives real UI → real Auth API"]
    U --> V --> E
```

- Widget/unit layer: pure-Dart logic (password strength, DTO parsing, slug/UI
  state) and widget behavior.
- E2E layer: Playwright drives ARIA-labeled DOM (semantics enabled at
  startup); `sentin8TestSignIn/SignUp/Navigate` trigger the same code paths as
  button clicks - no direct API calls from tests.
- Deliberately not tested here: Auth server behavior (Auth's own test suite),
  platform TLS (platform-level), browser matrix beyond the platform's e2e
  targets.

## 10. Open Questions

- The unrouted passkey pages (`PasskeyEnrollPage`, `PasskeyVerifyPage`) define
  WebAuthn wiring that is not reachable; reaching them requires a routing +
  enrollment UX decision.
- `AccountRecoveryPage` awaits a backend recovery endpoint contract before it
  can do more than explain MFA authenticator recovery.
- Enterprise SSO entry remains a stub; a real SAML/OIDC initiation flow needs
  sign-in page integration.
- `customCss` tenant field is injected as a same-origin `<style>` element
  (see §5); a tenant-supplied `@import`/`url()` is left to the browser's CSP
  (the hosted bundle's CSP forbids off-origin fetches), so the field cannot
  exfiltrate or pull third-party assets.
- A sign-out affordance would require UX placement + CSRF semantics on the
  hosted UI that no current flow exercises.

---

**Architecture & Design:** sentin8:auth-ui and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).

