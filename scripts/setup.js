// Asks for the owner's settings and writes them to .env. Existing values are kept unless replaced.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { hashPassword } from '../src/secrets.js';

const FILE = '.env';
const current = fs.existsSync(FILE) ? parseEnv(fs.readFileSync(FILE, 'utf8')) : {};
if (!process.stdin.isTTY) {
  console.error('Run this in a terminal, so you can type your settings.');
  process.exit(1);
}

// Typed or pasted keys wait here until a question reads them.
const keys = [];
let onKeys = () => {};
process.stdin.setRawMode(true).setEncoding('utf8').on('data', (chunk) => { keys.push(...chunk); onKeys(); });

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    let value = '';
    onKeys = () => {
      while (keys.length) {
        const key = keys.shift();
        if (key === '\u0003') process.exit(1);
        if (key === '\r' || key === '\n') {
          onKeys = () => {};
          process.stdout.write('\n');
          return resolve(value.trim());
        }
        if (key === '\u007f' || key === '\b') {
          if (value) { value = value.slice(0, -1); if (!hidden) process.stdout.write('\b \b'); }
        } else if (key >= ' ') { value += key; process.stdout.write(hidden ? '*' : key); }
      }
    };
    onKeys();
  });
}

const kept = (name) => (current[name] ? ' (press Enter to keep the current one)' : ' (press Enter to add it later)');
const next = { ...current };

console.log('Settings are saved in the .env file on this computer. Hidden entries show as *.\n');
for (;;) {
  const password = await ask(`Portal password, at least 12 characters${current.PASSWORD_HASH ? kept('PASSWORD_HASH') : ''}: `, true);
  if (!password && current.PASSWORD_HASH) break;
  if (password.length < 12) { console.log('Please use at least 12 characters.'); continue; }
  if (await ask('Type it again: ', true) !== password) { console.log('The two did not match.'); continue; }
  next.PASSWORD_HASH = hashPassword(password);
  break;
}
next.BASE_URL = await ask(`Web address of the portal [${current.BASE_URL || 'http://localhost:3000'}]: `)
  || current.BASE_URL || 'http://localhost:3000';
for (const [name, label] of [
  ['META_APP_SECRET', 'Meta app secret'],
  ['INSTAGRAM_APP_SECRET', 'Instagram app secret'],
]) next[name] = await ask(`${label}${kept(name)}: `, true) || current[name] || '';

next.ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('hex');
next.VERIFY_TOKEN ||= crypto.randomBytes(24).toString('hex');

fs.writeFileSync(FILE, Object.entries(next).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
console.log('\nSaved. Start the portal with: npm start');
console.log('Keep a safe copy of .env. Without its ENCRYPTION_KEY, saved Meta tokens cannot be read.');
process.stdin.pause();
