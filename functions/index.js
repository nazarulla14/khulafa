const { createHash } = require('node:crypto');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { FieldValue, getFirestore, Timestamp } = require('firebase-admin/firestore');
const { defineString } = require('firebase-functions/params');
const { HttpsError, onCall } = require('firebase-functions/v2/https');
const {
  getDailySpendCents,
  getProductBalance,
  normalizeInventoryMutation
} = require('./inventory-core');
const { normalizeLegacySnapshot } = require('./legacy-migration-core');
const { isAdminRole } = require('./roles');

initializeApp();

const db = getFirestore();
const webApiKey = defineString('FIREBASE_WEB_API_KEY');
const initialSuperAdminEmail = defineString('INITIAL_SUPER_ADMIN_EMAIL');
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

exports.bootstrapSuperAdmin = onCall(
  { region: 'asia-southeast1', enforceAppCheck: true, maxInstances: 2 },
  async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in before activating Super Admin access.');
    }

    const configuredEmail = initialSuperAdminEmail.value().trim().toLowerCase();
    const authEmail = request.auth.token.email;
    if (typeof authEmail !== 'string' || authEmail.trim().toLowerCase() !== configuredEmail) {
      return { promoted: false };
    }
    if (request.auth.token.email_verified !== true) {
      return { promoted: false, verificationRequired: true };
    }

    const profileRef = db.collection('profiles').doc(request.auth.uid);
    return db.runTransaction(async transaction => {
      const profileSnapshot = await transaction.get(profileRef);
      if (!profileSnapshot.exists) {
        throw new HttpsError('failed-precondition', 'Create your account before activating Super Admin access.');
      }

      const profileEmail = profileSnapshot.get('email');
      if (typeof profileEmail !== 'string' || profileEmail.trim().toLowerCase() !== configuredEmail) {
        throw new HttpsError('permission-denied', 'The account profile does not match the verified email.');
      }

      transaction.update(profileRef, {
        role: 'SUPER_ADMIN',
        branchId: 'ALL',
        status: 'ACTIVE',
        updatedAt: FieldValue.serverTimestamp()
      });
      return { promoted: true };
    });
  }
);

exports.mutateInventory = onCall(
  { region: 'asia-southeast1', enforceAppCheck: true, maxInstances: 10 },
  async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in before changing inventory.');
    }

    let mutation;
    try {
      mutation = normalizeInventoryMutation(request.data);
    } catch (error) {
      throw new HttpsError('invalid-argument', error.message);
    }

    const uid = request.auth.uid;
    const collectionName = mutation.type === 'INWARD' ? 'inwardEntries' : 'outwardEntries';
    const collectionRef = db.collection(collectionName);
    const entryRef = mutation.operation === 'create'
      ? collectionRef.doc()
      : collectionRef.doc(mutation.id);
    const profileRef = db.collection('profiles').doc(uid);
    const auditRef = db.collection('auditLogs').doc();
    const now = Date.now();

    return db.runTransaction(async transaction => {
      const [profileSnapshot, entrySnapshot] = await Promise.all([
        transaction.get(profileRef),
        mutation.operation === 'create' ? Promise.resolve(null) : transaction.get(entryRef)
      ]);
      if (!profileSnapshot.exists) {
        throw new HttpsError('permission-denied', 'Your account profile was not found.');
      }

      const profile = profileSnapshot.data();
      if (profile.status !== 'ACTIVE' || !['ADMIN', 'SUPER_ADMIN', 'SUPERVISOR', 'CASHIER'].includes(profile.role)) {
        throw new HttpsError('permission-denied', 'Your account cannot change inventory.');
      }
      if (entrySnapshot && !entrySnapshot.exists) {
        throw new HttpsError('not-found', 'The inventory entry no longer exists.');
      }

      const existing = entrySnapshot ? entrySnapshot.data() : null;
      const branchId = mutation.operation === 'create' ? mutation.branchId : existing.branchId;
      if (typeof branchId !== 'string' || !branchId || branchId.includes('/')) {
        throw new HttpsError('failed-precondition', 'The entry has an invalid branch.');
      }
      if (!isAdminRole(profile.role) && profile.branchId !== branchId) {
        throw new HttpsError('permission-denied', 'You cannot change inventory for this branch.');
      }
      if (mutation.operation !== 'create') {
        if (profile.role === 'CASHIER' && existing.createdBy !== uid) {
          throw new HttpsError('permission-denied', 'Cashiers can only change their own entries.');
        }
        const createdAtMs = existing.createdAt instanceof Timestamp
          ? existing.createdAt.toMillis()
          : null;
        if (!isAdminRole(profile.role)) {
          const editWindowHours = Number(profile.limits?.editWindowHours ?? 24);
          if (!Number.isFinite(editWindowHours) || editWindowHours <= 0 || editWindowHours > 8760) {
            throw new HttpsError('failed-precondition', 'The account has an invalid edit-window setting.');
          }
          if (createdAtMs === null || now - createdAtMs > editWindowHours * 60 * 60 * 1000) {
            throw new HttpsError('permission-denied', 'The entry edit window has expired.');
          }
        }
      }

      const branchRef = db.collection('branches').doc(branchId);
      const branchSnapshot = await transaction.get(branchRef);
      if (!branchSnapshot.exists || branchSnapshot.get('status') !== 'ACTIVE') {
        throw new HttpsError('failed-precondition', 'The branch is not active.');
      }

      const inventoryGuardRef = db.collection('inventoryLocks')
        .doc(createHash('sha256').update(branchId).digest('hex'));
      const dailyOwnerId = mutation.operation === 'create' ? uid : existing.createdBy;
      const dailyDate = mutation.operation === 'create' ? mutation.date : existing.date;
      if (typeof dailyOwnerId !== 'string' || !dailyOwnerId || typeof dailyDate !== 'string') {
        throw new HttpsError('failed-precondition', 'The entry is missing its owner or date.');
      }
      const dailyGuardRef = db.collection('dailyEntryLocks')
        .doc(createHash('sha256').update(`${dailyOwnerId}:${dailyDate}`).digest('hex'));
      const ownerProfileRef = db.collection('profiles').doc(dailyOwnerId);
      const inwardRef = db.collection('inwardEntries');
      const outwardRef = db.collection('outwardEntries');
      const inwardBranchQuery = inwardRef.where('branchId', '==', branchId);
      const outwardBranchQuery = outwardRef.where('branchId', '==', branchId);
      const inwardDailyQuery = inwardRef.where('createdBy', '==', dailyOwnerId);
      const outwardDailyQuery = outwardRef.where('createdBy', '==', dailyOwnerId);

      const [
        inventoryGuardSnapshot,
        dailyGuardSnapshot,
        ownerProfileSnapshot,
        inwardBranchSnapshot,
        outwardBranchSnapshot,
        inwardDailySnapshot,
        outwardDailySnapshot
      ] = await Promise.all([
        transaction.get(inventoryGuardRef),
        transaction.get(dailyGuardRef),
        dailyOwnerId === uid ? Promise.resolve(profileSnapshot) : transaction.get(ownerProfileRef),
        transaction.get(inwardBranchQuery),
        transaction.get(outwardBranchQuery),
        transaction.get(inwardDailyQuery),
        transaction.get(outwardDailyQuery)
      ]);

      const branchEntries = snapshot => snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
      const inwardEntries = branchEntries(inwardBranchSnapshot);
      const outwardEntries = branchEntries(outwardBranchSnapshot);
      const dailyInwardEntries = branchEntries(inwardDailySnapshot);
      const dailyOutwardEntries = branchEntries(outwardDailySnapshot);
      const ownerProfile = ownerProfileSnapshot.data();
      if (!ownerProfile) {
        throw new HttpsError('failed-precondition', 'The entry owner profile was not found.');
      }

      const afterInward = inwardEntries.filter(item =>
        !(mutation.operation !== 'create' && mutation.type === 'INWARD' && item.id === mutation.id));
      const afterOutward = outwardEntries.filter(item =>
        !(mutation.operation !== 'create' && mutation.type === 'OUTWARD' && item.id === mutation.id));
      const resultingEntry = mutation.operation === 'delete'
        ? null
        : {
          id: mutation.operation === 'create' ? entryRef.id : mutation.id,
          branchId,
          date: mutation.operation === 'create' ? mutation.date : existing.date,
          product: mutation.product,
          qty: mutation.qty,
          rate: mutation.rate,
          createdBy: mutation.operation === 'create' ? uid : existing.createdBy
        };
      if (resultingEntry) {
        (mutation.type === 'INWARD' ? afterInward : afterOutward).push(resultingEntry);
      }

      const affectedProducts = new Set([
        ...(mutation.operation === 'create' ? [] : [existing.product]),
        ...(mutation.operation === 'delete' ? [] : [mutation.product])
      ].map(product => String(product).trim().toUpperCase()));
      for (const product of affectedProducts) {
        if (getProductBalance(afterInward, afterOutward, product) < 0) {
          throw new HttpsError('failed-precondition', `Insufficient stock for ${product}.`);
        }
      }

      if (mutation.operation !== 'delete') {
        const limits = ownerProfile.limits || {};
        const maxSingleRM = Number(limits.maxSingleRM ?? 500);
        const dailyMaxRM = Number(limits.dailyMaxRM ?? 1500);
        if (!Number.isFinite(maxSingleRM) || maxSingleRM <= 0
          || !Number.isFinite(dailyMaxRM) || dailyMaxRM <= 0) {
          throw new HttpsError('failed-precondition', 'The account has invalid spending-limit settings.');
        }
        const maxSingleCents = Math.round(maxSingleRM * 100);
        const dailyMaxCents = Math.round(dailyMaxRM * 100);
        const amountCents = Math.round(mutation.qty * mutation.rate * 100);
        const dailyUsedCents = getDailySpendCents(
          dailyInwardEntries,
          dailyOutwardEntries,
          dailyOwnerId,
          dailyDate,
          mutation.operation === 'update' ? mutation.id : undefined
        );
        if (!isAdminRole(ownerProfile.role)
          && (amountCents > maxSingleCents || dailyUsedCents + amountCents > dailyMaxCents)) {
          throw new HttpsError('failed-precondition', 'The entry exceeds the account spending limits.');
        }
      }

      const actorName = profile.fullName;
      const action = mutation.operation === 'create'
        ? `${mutation.type} ${mutation.type === 'INWARD' ? 'ADDED' : 'RECORDED'}`
        : `${mutation.type} ${mutation.operation === 'update' ? 'EDITED' : 'DELETED'}`;
      const itemName = mutation.operation === 'create' ? mutation.product : existing.product;
      const auditTime = new Date(now);
      const auditRecord = {
        actorId: uid,
        actorName,
        branchId,
        action,
        detail: mutation.operation === 'update'
          ? `${existing.product} (${existing.qty} @ RM ${existing.rate}) -> ${mutation.product} (${mutation.qty} @ RM ${mutation.rate}) [${mutation.reason}]`
          : `${itemName} (${mutation.operation === 'delete' ? existing.qty : mutation.qty})`,
        time: `${auditTime.toLocaleDateString('en-GB')} ${auditTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
        createdAt: FieldValue.serverTimestamp()
      };

      if (mutation.operation === 'create') {
        transaction.set(entryRef, {
          branchId,
          date: mutation.date,
          product: mutation.product,
          qty: mutation.qty,
          rate: mutation.rate,
          createdBy: uid,
          createdByName: actorName,
          createdAt: FieldValue.serverTimestamp(),
          ...(mutation.type === 'INWARD' ? { invoiceNo: mutation.invoiceNo } : { note: mutation.note })
        });
      } else if (mutation.operation === 'update') {
        transaction.update(entryRef, {
          product: mutation.product,
          qty: mutation.qty,
          rate: mutation.rate,
          updatedAt: FieldValue.serverTimestamp()
        });
      } else {
        transaction.delete(entryRef);
      }

      transaction.set(inventoryGuardRef, {
        revision: (inventoryGuardSnapshot.exists ? inventoryGuardSnapshot.get('revision') || 0 : 0) + 1,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(dailyGuardRef, {
        revision: (dailyGuardSnapshot.exists ? dailyGuardSnapshot.get('revision') || 0 : 0) + 1,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(auditRef, auditRecord);

      return {
        id: entryRef.id,
        createdAtMs: mutation.operation === 'create'
          ? now
          : existing.createdAt instanceof Timestamp
            ? existing.createdAt.toMillis()
            : Number.isFinite(existing.createdAtMs)
              ? existing.createdAtMs
              : now
      };
    });
  }
);

exports.migrateLegacyInventory = onCall(
  { region: 'asia-southeast1', enforceAppCheck: true, maxInstances: 2 },
  async request => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sign in before importing legacy inventory.');
    }

    let snapshot;
    try {
      snapshot = normalizeLegacySnapshot(request.data);
    } catch (error) {
      throw new HttpsError('invalid-argument', error.message);
    }

    const uid = request.auth.uid;
    const profileRef = db.collection('profiles').doc(uid);
    const migrationId = createHash('sha256')
      .update(`${uid}:${snapshot.sourceId}`)
      .digest('hex');
    const migrationRef = db.collection('legacyMigrations').doc(migrationId);
    const branchRefs = snapshot.branches.map(branch => db.collection('branches').doc(branch.id));
    const entryRecords = [
      ...snapshot.inwardEntries.map(entry => ({ type: 'INWARD', entry })),
      ...snapshot.outwardEntries.map(entry => ({ type: 'OUTWARD', entry }))
    ].map(record => ({
      ...record,
      ref: db.collection(record.type === 'INWARD' ? 'inwardEntries' : 'outwardEntries')
        .doc(`legacy_${createHash('sha256')
          .update(`${uid}:${snapshot.sourceId}:${record.type}:${record.entry.id}`)
          .digest('hex')
          .slice(0, 40)}`)
    }));

    return db.runTransaction(async transaction => {
      const profileSnapshot = await transaction.get(profileRef);
      if (!profileSnapshot.exists
        || profileSnapshot.get('status') !== 'ACTIVE'
        || !isAdminRole(profileSnapshot.get('role'))) {
        throw new HttpsError('permission-denied', 'Only an active Admin can import legacy inventory.');
      }

      const migrationSnapshot = await transaction.get(migrationRef);
      if (migrationSnapshot.exists) {
        return { alreadyImported: true, branchesImported: 0, entriesImported: 0 };
      }

      const [branchSnapshots, entrySnapshots] = await Promise.all([
        Promise.all(branchRefs.map(ref => transaction.get(ref))),
        Promise.all(entryRecords.map(record => transaction.get(record.ref)))
      ]);
      const branchById = new Map(snapshot.branches.map((branch, index) => [
        branch.id,
        branchSnapshots[index]
      ]));
      for (const [branchId, branchSnapshot] of branchById) {
        if (branchSnapshot.exists && branchSnapshot.get('status') !== 'ACTIVE') {
          throw new HttpsError('failed-precondition', `Branch ${branchId} already exists but is inactive.`);
        }
      }

      const newEntryRecords = entryRecords.filter((record, index) => !entrySnapshots[index].exists);
      const touchedBranchIds = [...new Set(newEntryRecords.map(record => record.entry.branchId))];
      const branchInventory = await Promise.all(touchedBranchIds.map(async branchId => {
        const inventoryLockRef = db.collection('inventoryLocks')
          .doc(createHash('sha256').update(branchId).digest('hex'));
        const [inwardSnapshot, outwardSnapshot, lockSnapshot] = await Promise.all([
          transaction.get(db.collection('inwardEntries').where('branchId', '==', branchId)),
          transaction.get(db.collection('outwardEntries').where('branchId', '==', branchId)),
          transaction.get(inventoryLockRef)
        ]);
        return {
          branchId,
          inventoryLockRef,
          lockSnapshot,
          inward: inwardSnapshot.docs.map(item => ({ id: item.id, ...item.data() })),
          outward: outwardSnapshot.docs.map(item => ({ id: item.id, ...item.data() }))
        };
      }));

      const inventoryByBranch = new Map(branchInventory.map(item => [item.branchId, item]));
      let entriesImported = newEntryRecords.length;
      newEntryRecords.forEach(record => {
        const branch = branchById.get(record.entry.branchId);
        if (!branch || (!branch.exists && snapshot.branches.find(item =>
          item.id === record.entry.branchId)?.status !== 'ACTIVE')) {
          throw new HttpsError('failed-precondition', `Branch ${record.entry.branchId} is not active.`);
        }
        const inventory = inventoryByBranch.get(record.entry.branchId);
        (record.type === 'INWARD' ? inventory.inward : inventory.outward).push(record.entry);
      });

      for (const inventory of branchInventory) {
        const products = new Set([...inventory.inward, ...inventory.outward].map(entry => entry.product));
        for (const product of products) {
          if (getProductBalance(inventory.inward, inventory.outward, product) < 0) {
            throw new HttpsError('failed-precondition', `The legacy snapshot has negative stock for ${product}.`);
          }
        }
      }

      const actorName = profileSnapshot.get('fullName');
      let branchesImported = 0;
      snapshot.branches.forEach((branch, index) => {
        if (branchSnapshots[index].exists) return;
        transaction.set(branchRefs[index], branch);
        branchesImported += 1;
      });
      entryRecords.forEach((record, index) => {
        if (entrySnapshots[index].exists) return;
        const createdAt = record.entry.createdAtMs
          ? Timestamp.fromMillis(record.entry.createdAtMs)
          : FieldValue.serverTimestamp();
        transaction.set(record.ref, {
          branchId: record.entry.branchId,
          date: record.entry.date,
          product: record.entry.product,
          qty: record.entry.qty,
          rate: record.entry.rate,
          createdBy: uid,
          createdByName: actorName,
          createdAt,
          legacySourceId: snapshot.sourceId,
          legacyCreatedBy: record.entry.legacyCreatedBy,
          legacyCreatedByName: record.entry.legacyCreatedByName,
          ...(record.type === 'INWARD'
            ? { invoiceNo: record.entry.invoiceNo }
            : { note: record.entry.note })
        });
      });
      branchInventory.forEach(inventory => {
        transaction.set(inventory.inventoryLockRef, {
          revision: (inventory.lockSnapshot.exists ? inventory.lockSnapshot.get('revision') || 0 : 0) + 1,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      });

      transaction.set(migrationRef, {
        uid,
        sourceId: snapshot.sourceId,
        branchesImported,
        entriesImported,
        createdAt: FieldValue.serverTimestamp()
      });
      transaction.set(db.collection('auditLogs').doc(), {
        actorId: uid,
        actorName,
        branchId: null,
        action: 'LEGACY INVENTORY IMPORTED',
        detail: `${branchesImported} branches and ${entriesImported} inventory entries imported.`,
        time: new Date().toISOString(),
        createdAt: FieldValue.serverTimestamp()
      });

      return { alreadyImported: false, branchesImported, entriesImported };
    });
  }
);
