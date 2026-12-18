import type { Request, Response } from 'express';

/** Reads one cookie from the request. No cookie-parser: this is all that is needed. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export interface CookieSettings {
  domain?: string | undefined;
  secure: boolean;
}

/** HttpOnly, SameSite=Lax cookie: script on the page can never read a token. */
export function setCookie(
  res: Response,
  name: string,
  value: string,
  opts: CookieSettings & { path: string; maxAgeSeconds: number },
): void {
  res.append(
    'Set-Cookie',
    [
      `${name}=${encodeURIComponent(value)}`,
      `Path=${opts.path}`,
      `Max-Age=${opts.maxAgeSeconds}`,
      'HttpOnly',
      'SameSite=Lax',
      ...(opts.secure ? ['Secure'] : []),
      ...(opts.domain ? [`Domain=${opts.domain}`] : []),
    ].join('; '),
  );
}

export function clearCookie(
  res: Response,
  name: string,
  opts: CookieSettings & { path: string },
): void {
  setCookie(res, name, '', { ...opts, maxAgeSeconds: 0 });
}
