import { hashPassword, PASSWORD_MIN_LENGTH } from '../src/common/password';

/**
 * Prints the scrypt hash of a password, for an entry in LOOMA_USERS:
 *
 *   npm run user:hash          (asks for the password, hidden)
 *   echo -n 'the password' | npm run user:hash --silent
 *
 * The password is read from the terminal or stdin, never from an argument, so it
 * stays out of shell history and the process list.
 */
async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks)
      .toString('utf8')
      .replace(/\r?\n$/, '');
  }
  process.stderr.write('Password (hidden): ');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve) => {
    let value = '';
    process.stdin.on('data', (key: string) => {
      for (const ch of key) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    });
  });
}

void (async () => {
  const password = await readPassword();
  if (password.length < PASSWORD_MIN_LENGTH) {
    console.error(`Use at least ${PASSWORD_MIN_LENGTH} characters.`);
    process.exit(1);
  }
  console.log(await hashPassword(password));
})();
