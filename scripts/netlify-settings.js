// Writes the encryption key to type into Netlify. An existing file is never replaced.
import crypto from 'node:crypto';
import fs from 'node:fs';

const FILE = 'NETLIFY-SETTINGS.txt';
try {
  fs.writeFileSync(FILE, `Add these two in Netlify: Project configuration > Environment variables

Key:   PORTAL_PASSWORD
Value: choose your own password, at least 12 characters

Key:   ENCRYPTION_KEY
Value: ${crypto.randomBytes(32).toString('hex')}

Keep this file private and do not delete it. Without the encryption key, the saved keys and tokens cannot be read.
`, { flag: 'wx' });
  console.log(`Saved in ${FILE}.`);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log(`${FILE} already exists and was kept.`);
}
