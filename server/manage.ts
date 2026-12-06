import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { hashPassword } from './auth.ts';
import { loadConfig } from './config.ts';
import { createDatabaseStore } from './db.ts';

async function main() {
  const [, , command, emailArg] = process.argv;

  if (command !== 'set-password' || !emailArg) {
    console.error('Usage: npm run manage -- set-password <email>');
    process.exit(1);
  }

  const email = emailArg.trim().toLowerCase();
  const config = loadConfig();
  const db = createDatabaseStore({
    databaseUrl: config.databaseUrl,
    sqlitePath: config.sqlitePath,
  });

  await db.init();
  try {
    const user = await db.getUserByEmail(email);
    if (!user) {
      console.error(`No user found with email: ${email}`);
      process.exit(1);
    }

    const rl = readline.createInterface({ input, output });
    const newPassword = (await rl.question('New password (min 10 characters): ')).trim();
    rl.close();

    if (newPassword.length < 10) {
      console.error('Password must be at least 10 characters long.');
      process.exit(1);
    }

    const passwordHash = await hashPassword(newPassword);
    await db.updateUserPassword(email, passwordHash);
    console.log(`Password updated for ${email}.`);
  } finally {
    await db.close();
  }
}

void main();
