# looma-service

Backend for **Looma**, a small Markdown CMS. A page is a Markdown file in git
([`looma-templates`](https://github.com/Bhupendra-Gehlot1/looma-templates)), edited in
[Decap CMS](https://decapcms.org) and published through GitHub pull requests and checks.
There is **no database**: git is the store and GitHub is the audit trail.

| Part                | Where                                                                       |
| ------------------- | --------------------------------------------------------------------------- |
| **looma-service** (this) | https://looma-service.onrender.com/looma-service/health                |
| Admin UI            | https://looma-cms.netlify.app/ — [repo](https://github.com/Bhupendra-Gehlot1/looma) |
| Content repo        | [looma-templates](https://github.com/Bhupendra-Gehlot1/looma-templates)     |

Every route lives under the `/looma-service` prefix; the bare host (`/`) returns 404 by design.

## Architecture

```mermaid
flowchart LR
  UI[looma UI on Netlify] -->|/looma-service/* proxy| S[looma-service on Render]
  S -->|GitHub App: push cms/<id>, open PR, merge| R[(looma-templates)]
  R -->|validate-pages check on the PR| R
  R -->|page-live workflow: POST /internal/pages/published| S
  S -->|cached reads| P[Public pages]
```

- A local bare git clone (`PAGES_GIT_DIR`) is a working cache. On startup and before every write it is
  re-synced from `PAGES_GIT_REMOTE`, so the **remote is the source of truth** and the local disk can be
  thrown away.
- Auth is Looma's own username/password sign-in with JWT session cookies. No external IdP, no gateway.

## How a page goes live

1. **Sign in** (see below). Anyone signed in, including a guest session, can publish their own change.
   Admins (`LOOMA_USERS`) can also edit the public guest pages.
2. **Save** in Decap makes the bot (the "Looma Publisher" GitHub App) push a `cms/<id>` branch and open a
   pull request into `main`. The PR and commits carry the saver's name.
3. The `validate-pages` workflow runs on the PR. Decap shows _In review_ until the check is green, then
   _Ready_. Publish is refused while checks run or fail.
4. **Publish** merges the PR through the GitHub API (`Looma-Maker` / `Looma-Published-By` trailers), then
   waits up to `PAGES_PUBLISH_WAIT_MS` for the callback.
5. The `page-live` workflow posts `{ slugs, commit }` to `POST /looma-service/internal/pages/published`
   with the shared secret. The service clears its cache and resolves the waiting Publish. The callback
   must carry the merge commit SHA; a callback without it does not release a waiting Publish.

With `PAGES_PUBLISH_VIA_PR=false`, any editor approves and publishes directly in the local bare repo
(local development only).

## Sign-in, registration and guests

Set `AUTH_MODE=jwt`. Username and password only, no email. Sessions are JWTs sent as `HttpOnly`,
`SameSite=Lax` cookies and never appear in a response body:

- `looma_at`: access token, 15 minutes (`JWT_ACCESS_TTL_SECONDS`), sent to the whole service.
- `looma_rt`: refresh token, 30 days (`JWT_REFRESH_TTL_SECONDS`), sent only to `/auth`, rotated on use.

**Accounts live in git**: `accounts/<username>/account.md` on the pages branch, holding a scrypt hash of
`HMAC-SHA256(PASSWORD_PEPPER, password)`. With `PASSWORD_PEPPER` unset, registration is off.

| Kind       | Can do                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| Guest      | Starts with one click (`POST /auth/guest`), adds **new** pages under `content/pages/`; cannot change a guest page that is already live |
| Registered | Gets `content/users/<username>/`; only they can write there; published pages have a public link at `/<username>/<slug>` (not listed anywhere) |
| Admin      | Listed in `LOOMA_USERS` (`npm run user:hash` creates the entry); can also edit guest pages              |

The service refuses a write into anyone else's folder.

## Routes (all under `/looma-service`)

| Route                              | Auth                      | Purpose                                              |
| ---------------------------------- | ------------------------- | ---------------------------------------------------- |
| `GET /health`                      | none                      | Health check                                         |
| `POST /auth/register`              | none                      | `{ username, password }`: create account, sign in   |
| `POST /auth/login`                 | none (rate limited)       | `{ username, password }`                             |
| `POST /auth/guest`                 | none (rate limited)       | Start a guest session                                |
| `POST /auth/refresh`               | refresh cookie            | New cookies; rotates the refresh token               |
| `POST /auth/logout`                | none                      | Clears both cookies                                  |
| `GET /auth/options`                | none                      | `{ registration }`: whether Register is offered      |
| `GET /content/pages`               | none                      | Index of published guest pages                       |
| `GET /content/pages/:slug`         | none                      | One published guest page                             |
| `GET /content/users/:username/:slug` | none                    | One person's published page (link only, no index)    |
| `GET /content/me/pages[/:slug]`    | session cookie            | The signed-in person's own published pages           |
| `GET /admin/me`                    | session cookie            | `{ username, name, admin }`                          |
| `POST /admin/decap`                | session cookie            | Decap `proxy` backend (`{ action, params }`)         |
| `POST /internal/pages/published`   | `x-looma-callback-secret` | page-live callback (exists only if the secret is set) |

State-changing requests from an origin not in `CORS_ALLOWED_ORIGINS` are refused (CSRF).

## Configuration

Copy `.env.example` to `.env` for local work. In deployment, set the same names in the host's
environment settings; never commit secrets.

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV` | yes | `production` in the Docker image |
| `APP_ENVIRONMENT` | no | Label for logs (`production`) |
| `PORT` | no | Default 4000. On Render set `PORT=4000` explicitly to match the image |
| `AUTH_MODE` | yes | `jwt` in production. `local` makes every request an anonymous editor and is **refused when `NODE_ENV=production`** |
| `JWT_SECRET` | with `jwt` | 32+ characters (`openssl rand -hex 32`) |
| `PASSWORD_PEPPER` | for registration | 16+ characters. **Never change it**: it locks every registered user out |
| `LOOMA_USERS` | with `jwt` | JSON list of admins with scrypt hashes. Required if no `PASSWORD_PEPPER` |
| `CORS_ALLOWED_ORIGINS` | yes (prod) | Exact origins, comma-separated, no trailing slash: `https://looma-cms.netlify.app` |
| `COOKIE_DOMAIN` | no | Leave unset: behind the Netlify proxy cookies are host-only |
| `COOKIE_SECURE` | no | Defaults to `true` in production |
| `PAGES_GIT_DIR` | yes | Bare repo path, e.g. `/tmp/looma-pages.git`. Without it the service boots **but has no pages or editor routes** |
| `PAGES_GIT_REMOTE` | yes | `https://github.com/Bhupendra-Gehlot1/looma-templates.git` |
| `PAGES_BASE_BRANCH` | no | `main` (must match the UI's `VITE_PAGES_BASE_BRANCH`) |
| `PAGES_PUBLISH_VIA_PR` | yes (prod) | `true`. If the remote or GitHub credentials are wrong this can silently fall back to direct publishing, so check the boot log |
| `PAGES_PUBLISH_WAIT_MS` | no | Default 60000. **Use 20000** behind Netlify (its proxy times out at 26 s) |
| `PAGES_CALLBACK_SECRET` | yes (prod) | 16+ characters; must equal the repo secret `LOOMA_CALLBACK_SECRET` |
| `PAGES_GITHUB_APP_ID`, `PAGES_GITHUB_APP_INSTALLATION_ID`, `PAGES_GITHUB_APP_PRIVATE_KEY` | yes (prod) | Set all three or none. Key is PEM or base64 PEM. (`PAGES_GIT_TOKEN` is the token alternative.) |
| `DELIVERY_CACHE_MAX_AGE_SECONDS` | no | `Cache-Control` max-age on public pages (60) |

Also available: `PAGES_CONTENT_DIR`, `PAGES_USERS_DIR`, `ACCOUNTS_DIR`, `LOG_LEVEL`,
`JWT_ACCESS_TTL_SECONDS`, `JWT_REFRESH_TTL_SECONDS`. See `.env.example`.

## Run locally

Requires Node 22+ and `git`.

```sh
cp .env.example .env
npm ci
npm run dev          # http://localhost:4000/looma-service/health
npm test
```

`AUTH_MODE=local` (the example default) is the fastest way to try the UI. For a realistic login set
`AUTH_MODE=jwt`, generate `JWT_SECRET` and `PASSWORD_PEPPER`, and create an admin entry:

```sh
npm run user:hash    # prints a scrypt hash for LOOMA_USERS
```

| Script | Does |
| --- | --- |
| `npm run dev` | `tsx watch` |
| `npm run build` / `npm start` | Compile to `dist/`, run `node dist/server.js` |
| `npm run typecheck` / `lint` / `format:check` | Static checks |
| `npm test` | Node's test runner (`test/**/*.test.ts`) |

## Deploy (Render)

- **Runtime:** Docker (the `Dockerfile` is two-stage, installs `git`, runs under `pm2-runtime`).
- **Health check path:** `/looma-service/health`.
- **Instances: exactly one.** Rate limits, the publish-wait and the registration lock live in memory.
  Do not enable autoscaling or run more than one instance.
- **Plan:** a paid instance. The free plan spins down after 15 minutes idle (about a minute to wake) and its
  disk is wiped on restart. State is recoverable from `PAGES_GIT_REMOTE`, but a cold start behind the
  Netlify proxy will time out the first request.
- Set the variables above in Render's Environment tab. GitHub Actions calls this service **directly** at
  `https://looma-service.onrender.com/looma-service/internal/pages/published`, not through Netlify.
- `trust proxy` is on, so the client IP comes from `X-Forwarded-For`. Behind Netlify **and** Render, check
  that rate limits are per person and not shared by everyone.

### Content repo requirements (`looma-templates`)

- The GitHub App needs: Contents (read/write), Pull requests (read/write), Checks (read), Commit statuses
  (read), Metadata (read), installed on that repo only.
- Merge commits must be allowed (Publish uses the merge method).
- Workflows `validate-pages` (on pull requests) and `page-live` (on push to `main`) must exist on `main`.
  With no checks at all GitHub reports the PR as pending and Publish stays refused.
- Do not require pull requests or status checks on `main` without letting the App bypass them: account
  registration commits straight to `main`.
- Keep the repo **private**. It holds account password hashes and people's drafts.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Boot fails with `EnvValidationError` | The message lists the missing variable (`JWT_SECRET`, `LOOMA_USERS`, …) |
| `/admin/decap` and `/content/pages` are 404 | `PAGES_GIT_DIR` is not set |
| Publish never waits for checks | `PAGES_PUBLISH_VIA_PR` off, or the remote/credentials not valid |
| Publish returns "merged, going live" | The `page-live` callback did not arrive: secret mismatch, wrong URL, or the workflow failed |
| 403 on register/save | Origin not in `CORS_ALLOWED_ORIGINS` |
| Everyone is rate limited at once | All requests share one IP behind the two proxies; adjust `trust proxy` |

## Project layout

```
src/
  app.ts, server.ts, container.ts   wiring, listen, dependency graph
  configs/        env schema (zod), dotenv loading
  middlewares/    authenticate, same-origin guard, validation, errors
  models/         request/response schemas
  routes/         auth, admin (me, decap), content, internal, health
  controllers/    thin HTTP handlers
  services/       auth, accounts, pages, git store, GitHub App client
scripts/hash-password.ts   creates LOOMA_USERS entries
test/                      node:test suites
```
