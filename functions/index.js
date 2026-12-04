const { createHash } = require('node:crypto');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { defineString } = require('firebase-functions/params');
const { HttpsError, onCall } = require('firebase-functions/v2/https');

initializeApp();

const db = getFirestore();
const webApiKey = defineString('FIREBASE_WEB_API_KEY');
const windowMs = 15 * 60 * 1000;

function phoneCandidates(value) {
  const input = typeof value === 'string' ? value.trim() : '';
  const digits = input.replace(/\D/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(`+${digits}`)) return [];

  const canonical = `+${digits}`;
  const candidates = [canonical, digits];
  if (digits.startsWith('60')) candidates.push(`0${digits.slice(2)}`);
  return [...new Set(candidates)];
}

async function consumeAttempt(phone, ip) {
  const now = Date.now();
  const keys = [
    { value: `phone:${phone}`, limit: 10 },
    ...(ip ? [{ value: `ip:${ip}`, limit: 50 }] : [])
  ].map(item => ({
    id: createHash('sha256').update(item.value).digest('hex'),
    limit: item.limit
  }));

  await db.runTransaction(async transaction => {
    const refs = keys.map(key => db.collection('authRateLimits').doc(key.id));
    const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)));
    if (snapshots.some((snapshot, index) => {
      const data = snapshot.data();
      return data
        && now - data.windowStart.toMillis() < windowMs
        && data.attempts >= keys[index].limit;
    })) {
      throw new HttpsError('resource-exhausted', 'Too many sign-in attempts.');
    }

    refs.forEach((ref, index) => {
      const data = snapshots[index].data();
      const withinWindow = data && now - data.windowStart.toMillis() < windowMs;
      transaction.set(ref, {
        windowStart: withinWindow ? data.windowStart : Timestamp.fromMillis(now),
        attempts: withinWindow ? data.attempts + 1 : 1
      });
    });
  });
}

exports.signInWithMobile = onCall(
  { region: 'asia-southeast1', enforceAppCheck: true, maxInstances: 10 },
  async request => {
    const candidates = phoneCandidates(request.data && request.data.mobile);
    const password = request.data && request.data.password;
    if (candidates.length === 0 || typeof password !== 'string' || password.length === 0) {
      throw new HttpsError('unauthenticated', 'Invalid mobile or password.');
    }

    await consumeAttempt(candidates[0], request.rawRequest.ip);

    const profiles = await db.collection('profiles')
      .where('mobile', 'in', candidates)
      .limit(2)
      .get();
    if (profiles.size !== 1) {
      throw new HttpsError('unauthenticated', 'Invalid mobile or password.');
    }

    const profile = profiles.docs[0];
    const email = profile.get('email');
    if (typeof email !== 'string' || profile.get('status') !== 'ACTIVE') {
      throw new HttpsError('unauthenticated', 'Invalid mobile or password.');
    }

    const authResponse = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(webApiKey.value())}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true })
      }
    );
    if (!authResponse.ok) {
      throw new HttpsError('unauthenticated', 'Invalid mobile or password.');
    }

    const identity = await authResponse.json();
    if (identity.localId !== profile.id) {
      throw new HttpsError('unauthenticated', 'Invalid mobile or password.');
    }

    return { customToken: await getAuth().createCustomToken(identity.localId) };
  }
);
