# looma-service

Backend for Looma's **pages**. A page is a Markdown file in git (`looma-templates`,
`content/pages/<slug>.md`), edited in [Decap CMS](https://decapcms.org) and published
through GitHub checks. There is **no database**: no MySQL, no documents, no audit table.
GitHub is the audit trail.

The admin UI (`web-looma`) calls this service directly. There is no API gateway
or external IdP in front of it: browser requests go from the UI to this service, and
this service talks to git/GitHub itself. Allowed browser origins are listed in
`CORS_ALLOWED_ORIGINS`.

## How a page goes live

1. Sign-in: Looma's own password sign-in (below). There are no publishing roles or
   maker/checker rules: anyone signed in, including a guest session, can publish their
   own change. Admins (`LOOMA_USERS`) can also edit the public guest pages.
2. **Save** in Decap makes the bot (GitHub App "Looma Publisher") push `cms/<id>` and
   open a pull request into `main`. The PR body and commits carry the saver's name
   and email.
3. The `validate-pages` workflow runs on the PR. Decap shows _In review_ until the
   checks are green, then _Ready_. Publish is refused while checks run or fail.
4. **Publish** merges the PR through the GitHub API (`Looma-Maker` and
   `Looma-Published-By` trailers on the commit), then waits (default 60s) for the
   page-live callback.
5. The `page-live` workflow in looma-templates calls
   `POST /looma-service/internal/pages/published` with `x-looma-callback-secret`. The
   cache clears and Publish returns.

Without GitHub publishing (`PAGES_PUBLISH_VIA_PR=false`), any editor can approve and
publish a change directly in the local bare repository.

## Sign-in, registration and guests (`AUTH_MODE=jwt`)

Username and password only, no email. Sessions are JWTs and nothing else, sent as
HttpOnly, SameSite=Lax cookies (never in a response body, never readable by script):

- `looma_at`: access token, short-lived (`JWT_ACCESS_TTL_SECONDS`, 15 min), sent to
  the whole service.
- `looma_rt`: refresh token, long-lived (`JWT_REFRESH_TTL_SECONDS`, 30 days), sent
  only to `/auth` and rotated every time it is used. Removing an account takes effect
  at its next refresh.

| Route                 | Purpose                                                    |
| --------------------- | ---------------------------------------------------------- |
| `POST /auth/register` | `{ username, password }`: creates the account and signs in |
| `POST /auth/login`    | `{ username, password }`; rate limited                     |
| `POST /auth/refresh`  | New access + refresh cookies from the refresh cookie       |
| `POST /auth/logout`   | Clears both cookies                                        |
| `GET /auth/options`   | `{ registration }`: whether the UI should offer Register   |
| `POST /auth/guest`    | Starts a guest session (no account)                        |

**Accounts live in GitHub**: `accounts/<username>/account.md` on the pages branch,
holding a scrypt hash of `HMAC-SHA256(PASSWORD_PEPPER, password)`. No email, no plain
password, and the file is useless without the pepper. Unset `PASSWORD_PEPPER` and
registration is off.

**Guests** need nothing: choose "Browse as guest" for a guest session. A guest can add
new pages to `content/pages/<slug>.md` but cannot change a guest page that is already
live; admins (`LOOMA_USERS`, `{ username, name?, passwordHash }`; `npm run user:hash`)
can edit guest pages. Everyone else who registers gets a folder,
`content/users/<username>/<slug>.md`, that only they can write (and read through the
management API `GET /content/me/pages[/:slug]`); published pages also have a public
link at `/<username>/<slug>` but are not listed on `/guest`. The service refuses a
write into anyone else's folder.

Browsers on a sibling origin call this service with credentials: list the UI origin in
`CORS_ALLOWED_ORIGINS`, set `COOKIE_DOMAIN` to the shared parent domain when needed,
and writes from any other origin are refused (CSRF).

## Routes (all under `/looma-service`)

| Route                            | Auth                      | Purpose                                       |
| -------------------------------- | ------------------------- | --------------------------------------------- |
| `GET /health`                    | none                      | Health check                                  |
| `GET /content/pages`             | none                      | Index of published pages (slug, title)        |
| `GET /content/pages/:slug`       | none                      | Published page, read by the public site       |
| `GET /content/me/pages[/:slug]`  | session cookie            | The signed-in person's own published pages    |
| `GET /admin/me`                  | session cookie            | `{ username, name, admin }`                   |
| `POST /admin/decap`              | session cookie            | Decap `proxy` backend (`{action, params}`)    |
| `POST /internal/pages/published` | `x-looma-callback-secret` | Page-live callback; only if the secret is set |

## Run locally

```sh
cp .env.example .env
npm ci
npm run dev      # http://localhost:4000/looma-service
npm test
```

`AUTH_MODE=local` (the example default) makes every request the configured
`LOCAL_EDITOR_EMAIL`, which is the fastest way to try the UI. For a realistic login,
set `AUTH_MODE=jwt`, generate `JWT_SECRET` and `PASSWORD_PEPPER`, and add an admin to
`LOOMA_USERS` with `npm run user:hash`.

Set `PAGES_GIT_DIR` (a bare repo path) and optionally `PAGES_GIT_REMOTE` to turn the
pages flow on. See `.env.example` for every setting, including the GitHub App
(`PAGES_GITHUB_APP_ID`, `PAGES_GITHUB_APP_INSTALLATION_ID`,
`PAGES_GITHUB_APP_PRIVATE_KEY`; PEM or base64 PEM), `PAGES_PUBLISH_VIA_PR`,
`PAGES_CALLBACK_SECRET` and `PAGES_PUBLISH_WAIT_MS`.

`CORS_ALLOWED_ORIGINS` (env, comma-separated, exact matches) is the allow-list of
browser origins, for example the admin UI's address. It replaces any gateway CORS
plugin. With no gateway, the UI's origin must be listed explicitly.

## PR publishing and durability

With `PAGES_PUBLISH_VIA_PR=true`, Publish is refused until the PR checks pass, then
Looma merges the PR and waits for the `page-live` callback. This needs:

- `PAGES_GIT_REMOTE` pointing at the content repo (GitHub) plus a token or GitHub App
  credentials (`PAGES_GITHUB_APP_*`), and `PAGES_CALLBACK_SECRET` shared with the
  looma-templates repository secret `LOOMA_CALLBACK_SECRET`.
- the `validate-pages` workflow on `main`. With no checks, GitHub reports the PR as
  pending and Publish stays refused. `page-live` sends the merge commit; a callback
  without that commit no longer resolves a waiting Publish.
- a durable `PAGES_GIT_DIR` (persistent disk) or the remote. `PAGES_GIT_DIR` alone is
  ephemeral on Render and is lost on restart/redeploy; accounts live in the same
  repository (`accounts/<username>/account.md`), so they are lost too.

In production also use `AUTH_MODE=jwt`, `COOKIE_SECURE=true`, an exact
`CORS_ALLOWED_ORIGINS`, and real `JWT_SECRET`/`PASSWORD_PEPPER` values.

## Environments

Values come from two places: the checked-in `.env.example` (names and defaults, no
secrets) and the deployment's secret store for real values.

| Environment          | How to get the values                                                                                                                                                          | Notes                                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| local                | `cp .env.example .env`, then generate `JWT_SECRET`, `PASSWORD_PEPPER`, and any `LOOMA_USERS` hash with the npm scripts.                                                        | `AUTH_MODE=local` skips login entirely. Use a temporary bare repo for `PAGES_GIT_DIR`.                                                   |
| staging / production | Inject the same variable names from the platform secret manager (for example AWS Systems Manager Parameter Store, Vault, or your host's secret feature). Do not commit `.env`. | Use `AUTH_MODE=jwt`, `COOKIE_SECURE=true`, and a real `JWT_SECRET`/`PASSWORD_PEPPER`. Set `CORS_ALLOWED_ORIGINS` to the exact UI origin. |

Secrets that must be provisioned per environment:

- `JWT_SECRET` (32+ characters) — signs session tokens.
- `PASSWORD_PEPPER` (16+ characters) — mixes registered passwords before hashing.
- `LOOMA_USERS` — admin accounts as scrypt hashes, not passwords.
- `PAGES_GITHUB_APP_ID`, `PAGES_GITHUB_APP_INSTALLATION_ID`,
  `PAGES_GITHUB_APP_PRIVATE_KEY` — or `PAGES_GIT_TOKEN` for a GitHub token.
- `PAGES_CALLBACK_SECRET` — shared secret with the page-live workflow.
- `PAGES_GIT_TOKEN` — only when pushing to a private GitHub remote with a token.

Rotate any secret that has been committed or shared. The callback URL for the
looma-templates repo secret is
`https://<host>/looma-service/internal/pages/published`; keep it off the public
internet if possible.
