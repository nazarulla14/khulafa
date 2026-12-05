// Usage (from repo root, after `npm --prefix functions install`):
//   gcloud auth application-default login   (or set GOOGLE_APPLICATION_CREDENTIALS)
//   node scripts/create-admin.mjs you@example.com "Full Name"
// The password is prompted for and never stored.
import { createRequire } from 'node:module';
import readline from 'node:readline';

const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore } = require('firebase-admin/firestore');

const [email, fullName = 'Administrator'] = process.argv.slice(2);
if (!email) {
  console.error('Usage: node scripts/create-admin.mjs <email> [full name]');
  process.exit(1);
}

function promptHidden(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = text => { if (text.includes(question)) rl.output.write(text); };
    rl.question(question, answer => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

const password = await promptHidden('Password (min 6 chars): ');
if (password.length < 6) {
  console.error('Password too short.');
  process.exit(1);
}

initializeApp({ projectId: 'khulafa-group' });
const auth = getAuth();
const db = getFirestore();

let user;
try {
  user = await auth.getUserByEmail(email);
  await auth.updateUser(user.uid, { password });
} catch (error) {
  if (error.code !== 'auth/user-not-found') throw error;
  user = await auth.createUser({ email, password, displayName: fullName });
}

await db.collection('profiles').doc(user.uid).set({
  email,
  username: email.split('@')[0],
  fullName,
  mobile: '',
  role: 'ADMIN',
  branchId: null,
  status: 'ACTIVE',
  lang: 'en',
  limits: {},
  createdAt: FieldValue.serverTimestamp()
}, { merge: true });

console.log(`Admin ready: ${email} (uid ${user.uid})`);
