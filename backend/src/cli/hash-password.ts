/**
 * Prints a password hash for AUTH_USERS.
 *
 *   Local:   npm run -s hash-password --workspace=backend
 *   Docker:  docker run --rm -it <image> dist/cli/hash-password.js
 *
 * The password is read from a hidden prompt (asked twice) or from stdin when
 * piped. Only the hash goes to stdout, so it can be captured directly.
 */
import { createInterface } from 'readline';
import { hashPasswordSync } from '../auth/password';

const MIN_LENGTH = 12;

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    });
    let muted = false;
    // Echo the prompt, hide what is typed.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput =
      (s: string) => {
        if (!muted) process.stderr.write(s);
      };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

async function readStdin(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.replace(/\r?\n$/, '');
}

async function main() {
  let password: string;
  if (process.stdin.isTTY) {
    password = await askHidden('Password: ');
    const repeated = await askHidden('Repeat password: ');
    if (password !== repeated) {
      console.error('Passwords do not match.');
      process.exit(1);
    }
  } else {
    password = await readStdin();
  }

  if (!password) {
    console.error('Password must not be empty.');
    process.exit(1);
  }
  if (password.length < MIN_LENGTH) {
    console.error(
      `Warning: password is shorter than ${MIN_LENGTH} characters.`,
    );
  }

  console.log(hashPasswordSync(password));
}

main();
