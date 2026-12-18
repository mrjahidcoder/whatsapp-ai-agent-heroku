import bcrypt from 'bcryptjs';
import readline from 'node:readline';

function readPasswordHidden(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      return;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const origWrite = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (!muted) origWrite(str);
    };
    process.stdout.write(promptText);
    muted = true;
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main() {
  const password = process.argv[2] ?? (await readPasswordHidden('New dashboard password: '));
  if (!password) {
    console.error('Error: password cannot be empty.');
    process.exit(1);
  }
  const salt = await bcrypt.genSalt(10);
  const rawHash = await bcrypt.hash(password, salt);
  // PHP password_hash() uses $2y$; $2b$ and $2y$ are identical for standard passwords
  const phpHash = rawHash.replace(/^\$2[ab]\$/, '$2y$');
  const verified = await bcrypt.compare(password, rawHash);
  if (!verified) {
    console.error('Error: hash verification failed.');
    process.exit(1);
  }
  console.log(phpHash);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
