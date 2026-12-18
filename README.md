# looma-service

Backend for Looma's **pages**. A page is a Markdown file in git (`looma-templates`,
`content/pages/<slug>.md`), edited in [Decap CMS](https://decapcms.org) and published through
GitHub checks. There is **no database**: no MySQL, no documents, no audit table. GitHub is the
audit trail.

This is the `feat/decap-only-password` branch: the same Decap-only service, but Looma signs people
in itself: no Okta, no auth-authz and no Kong. The admin UI calls the service directly, and the
browser origins allowed to do so are listed in `CORS_ALLOWED_ORIGINS`. `feat/decap-only` keeps Kong sign-in.
The database-backed CMS lives on `feat/pages-on-main`.

## How a page goes live

1. Sign-in: Looma's own password sign-in (below). No roles: whoever is in `LOOMA_USERS` can publish.
2. **Save** in Decap makes the bot (GitHub App "Looma Publisher") push `cms/<id>` and open a
   pull request into `develop`. The PR body and commits carry the saver's name and email.
3. The `validate-pages` workflow runs on the PR. Decap shows _In review_ until the checks are
   green, then _Ready_. Publish is refused while checks run or fail.
4. **Publish** merges the PR through the GitHub API (`Looma-Maker` and `Looma-Published-By`
   trailers on the commit), then waits (default 60s) for the page-live callback.
5. The `page-live` workflow in looma-templates calls `POST /looma-service/internal/pages/published`
   with `x-looma-callback-secret`. The cache clears and Publish returns.

## Sign-in, registration and guests (`AUTH_MODE=jwt`)

Username and password only, no email. Sessions are JWTs and nothing else, sent as HttpOnly,
SameSite=Lax cookies (never in a response body, never readable by script):

- `looma_at`: access token, short-lived (`JWT_ACCESS_TTL_SECONDS`, 15 min), sent to the whole service.
- `looma_rt`: refresh token, long-lived (`JWT_REFRESH_TTL_SECONDS`, 30 days), sent only to `/auth`
  and rotated every time it is used. Removing an account takes effect at its next refresh.

| Route                      | Purpose                                                              |
| -------------------------- | -------------------------------------------------------------------- |
| `POST /auth/register`      | `{ username, password }`: creates the account and signs in           |
| `POST /auth/login`         | `{ username, password }`; 8 failures per user / 40 per address: 429  |
| `POST /auth/refresh`       | New access + refresh cookies from the refresh cookie                 |
| `POST /auth/logout`        | Clears both cookies                                                  |
| `GET /auth/options`        | `{ registration }`: whether the UI should offer Register             |

**Accounts live in GitHub**: `accounts/<username>/account.md` on the pages branch, holding a
scrypt hash of `HMAC-SHA256(PASSWORD_PEPPER, password)`. No email, no plain password, and the file
is useless without the pepper (SSM). Unset `PASSWORD_PEPPER` and registration is off.

**Guests** need nothing: guest pages (`content/pages/<slug>.md`) are public and edited by admins
(`LOOMA_USERS`, `{ username, name?, passwordHash }`; `npm run user:hash`). Everyone else who registers
gets a folder, `content/users/<username>/<slug>.md`, that only they can read through the API
(`GET /content/me/pages[/:slug]`) or edit in Decap (collections named `my-*`). The service refuses
a write into anyone else's folder.

Browsers on a sibling host call this service with credentials: list the UI origin in
`CORS_ALLOWED_ORIGINS`, set `COOKIE_DOMAIN` to the shared parent domain, and writes from any other
origin are refused (CSRF).

## Routes (all under `/looma-service`)

| Route                            | Auth                      | Purpose                                       |
| -------------------------------- | ------------------------- | --------------------------------------------- |
| `GET /health`                    | none                      | ALB probe                                     |
| `GET /content/pages`             | none                      | Index of published pages (slug, title)        |
| `GET /content/pages/:slug`       | none                      | Published page, read by the public site       |
| `GET /content/me/pages[/:slug]`  | session cookie            | The signed-in person's own published pages    |
| `GET /admin/me`                  | session cookie            | `{ username, name, admin }`                   |
| `POST /admin/decap`              | session cookie            | Decap `proxy` backend (`{action, params}`)    |
| `POST /internal/pages/published` | `x-looma-callback-secret` | Page-live callback; only if the secret is set |

## Run locally

```sh
cp .env.example .env     # AUTH_MODE=local: every request is LOCAL_EDITOR_EMAIL
npm ci
npm run dev
npm test
```

Set `PAGES_GIT_DIR` (a bare repo path) and `PAGES_GIT_REMOTE` to turn the pages flow on. See
`.env.example` for every setting, including the GitHub App (`PAGES_GITHUB_APP_ID`,
`PAGES_GITHUB_APP_INSTALLATION_ID`, `PAGES_GITHUB_APP_PRIVATE_KEY`; PEM or base64 PEM),
`PAGES_PUBLISH_VIA_PR`, `PAGES_CALLBACK_SECRET` and `PAGES_PUBLISH_WAIT_MS`.

`CORS_ALLOWED_ORIGINS` (env, comma-separated, exact matches) is the allow-list of browser origins,
for example the admin UI's address. It replaces the Kong CORS plugin.

## Deploy

`codepipeline/` holds the Caterpillar configs. Secrets (SSM, `v1`): `PAGES_GITHUB_APP_ID`,
`PAGES_GITHUB_APP_INSTALLATION_ID`, `PAGES_GITHUB_APP_PRIVATE_KEY`, `PAGES_CALLBACK_SECRET`.
The callback URL for the looma-templates repo secret is
`https://<host>/looma-service/internal/pages/published` and should not be routed publicly.
