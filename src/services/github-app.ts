import { createPrivateKey, createSign } from 'node:crypto';

/** What the rest of the code needs: a token that is valid right now. */
export type TokenSource = string | (() => Promise<string>);

export function resolveToken(source: TokenSource): Promise<string> {
  return typeof source === 'string' ? Promise.resolve(source) : source();
}

export interface GithubAppOptions {
  appId: string;
  installationId: string;
  /** The App's private key: PEM text, PEM with literal "\n", or the PEM base64-encoded. */
  privateKey: string;
  /** Overridable for tests. */
  fetchFn?: typeof fetch;
  now?: () => number;
}

/** An installation token is renewed this long before GitHub expires it. */
const RENEW_BEFORE_MS = 5 * 60_000;

/**
 * Signs in as a GitHub App. The App's private key makes a short-lived JWT, which GitHub
 * trades for an installation token (about an hour, limited to the repositories the App is
 * installed on). The token is cached and renewed shortly before it expires, so no long-lived
 * token is ever stored.
 */
export class GithubApp {
  private cached: { token: string; expiresAt: number } | null = null;
  private pending: Promise<string> | null = null;
  private readonly key: string;

  constructor(private readonly options: GithubAppOptions) {
    this.key = normalisePem(options.privateKey);
    // Fail at start-up, not on the first save, if the key is not a usable RSA key.
    try {
      createPrivateKey(this.key);
    } catch {
      throw new Error(
        'PAGES_GITHUB_APP_PRIVATE_KEY is not a readable private key. Store the .pem file the GitHub App gave you, unchanged (or base64-encoded).',
      );
    }
  }

  token = (): Promise<string> => {
    const now = (this.options.now ?? Date.now)();
    if (this.cached && this.cached.expiresAt - RENEW_BEFORE_MS > now) {
      return Promise.resolve(this.cached.token);
    }
    // One request at a time: concurrent callers share it.
    this.pending ??= this.renew().finally(() => {
      this.pending = null;
    });
    return this.pending;
  };

  /** The signed JWT GitHub accepts as "I am this App" (10 minutes at most). */
  jwt(): string {
    const nowSeconds = Math.floor((this.options.now ?? Date.now)() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      // Backdated a minute for clock drift between this host and GitHub.
      iat: nowSeconds - 60,
      exp: nowSeconds + 9 * 60,
      iss: this.options.appId,
    })}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(this.key)
      .toString('base64url');
    return `${unsigned}.${signature}`;
  }

  private async renew(): Promise<string> {
    const doFetch = this.options.fetchFn ?? fetch;
    const response = await doFetch(
      `https://api.github.com/app/installations/${encodeURIComponent(this.options.installationId)}/access_tokens`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.jwt()}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'looma-service',
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub App sign-in failed: ${response.status}`);
    }
    const body = (await response.json()) as { token?: string; expires_at?: string };
    if (!body.token || !body.expires_at) throw new Error('GitHub App sign-in returned no token');
    this.cached = { token: body.token, expiresAt: Date.parse(body.expires_at) };
    return body.token;
  }
}

/**
 * Parameter stores and CLIs flatten the PEM's line breaks (to spaces, or to a literal "\n"),
 * or the whole PEM is stored base64-encoded. Accept all of those: find the BEGIN/END lines,
 * keep only the base64 between them and lay it out as a PEM again.
 */
export function normalisePem(value: string): string {
  const trimmed = value.trim();
  const text = trimmed.includes('BEGIN')
    ? trimmed
    : Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
  const match = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (!match) return text;
  const body = (match[2] ?? '').replace(/\\n|\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${match[1]}-----\n${lines.join('\n')}\n-----END ${match[1]}-----\n`;
}
