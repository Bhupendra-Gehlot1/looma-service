import type { Logger } from 'pino';

import { ConflictError, NotFoundError } from '../common/errors/domain-errors';
import { hashPassword, peppered, spendPasswordCheck, verifyPassword } from '../common/password';
import type { CurrentUser } from '../common/request-context';
import { isValidSlug, parsePage } from './pages-git.store';
import type { PagesService } from './pages.service';

/** Who writes the account commits. */
const SYSTEM: CurrentUser = {
  id: 'looma',
  username: 'looma',
  email: 'accounts@users.looma.invalid',
  name: 'Looma accounts',
  admin: true,
};

const keyOf = (username: string): string => `${username}/account`;

export interface Account {
  username: string;
}

/**
 * Registered people, kept in GitHub: one folder per username in the private pages repository
 * (same branch as the pages), `accounts/<username>/account.md`. The file holds the username, an
 * optional display name and a scrypt hash of the *peppered* password. No email, and the
 * password itself is never stored.
 *
 * `pages` is a PagesService over a store whose usersDir is the accounts folder (key
 * `<username>/account`), so creating an account is the same audited git commit as any other change.
 */
export class AccountsService {
  constructor(
    private readonly pages: PagesService,
    private readonly pepper: string,
    private readonly logger: Logger,
  ) {}

  async find(username: string): Promise<Account | null> {
    if (!isValidSlug(username)) return null;
    try {
      await this.pages.get(keyOf(username));
      return { username };
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  /** Creates the account. A taken username is a ConflictError. */
  async create(username: string, password: string): Promise<Account> {
    // One registration at a time in this process, so two people cannot claim the same name at once.
    const run = this.creating.then(() => this.createNow(username, password));
    this.creating = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private creating: Promise<void> = Promise.resolve();

  private async createNow(username: string, password: string): Promise<Account> {
    if (await this.find(username)) {
      throw new ConflictError('That username is taken. Pick another one.');
    }
    const passwordHash = await hashPassword(peppered(password, this.pepper));
    const raw =
      '---\n' +
      `title: ${JSON.stringify(username)}\n` +
      `passwordHash: ${JSON.stringify(passwordHash)}\n` +
      `createdAt: ${JSON.stringify(new Date().toISOString())}\n` +
      '---\n';
    try {
      const change = await this.pages.submitRaw(keyOf(username), raw, null, SYSTEM);
      await this.pages.approve(change.id, SYSTEM);
    } catch (error) {
      if (error instanceof ConflictError) {
        throw new ConflictError('That username is taken. Pick another one.');
      }
      throw error;
    }
    this.logger.info({ username }, 'Account registered');
    return { username };
  }

  /** The account when the password is right, else null (same work either way). */
  async verify(username: string, password: string): Promise<Account | null> {
    let hash: string | null = null;
    if (isValidSlug(username)) {
      try {
        const page = await this.pages.get(keyOf(username));
        const { fields } = parsePage(page.raw);
        hash = typeof fields.passwordHash === 'string' ? fields.passwordHash : null;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    if (!hash) {
      await spendPasswordCheck(password);
      return null;
    }
    return (await verifyPassword(peppered(password, this.pepper), hash)) ? { username } : null;
  }
}
