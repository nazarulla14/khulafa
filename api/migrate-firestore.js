const { cert, initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { Pool } = require('pg');

const DEFAULT_LIMITS = { maxSingleRM: 500, dailyMaxRM: 1500, editWindowHours: 24 };
const VALID_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'SUPERVISOR', 'CASHIER']);
const VALID_STATUSES = new Set(['PENDING', 'ACTIVE', 'DISABLED']);

function timestampOrNow(value) {
  const date = value && typeof value.toDate === 'function' ? value.toDate() : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) throw new Error('Firestore contains an invalid timestamp.');
  return date;
}

function positiveNumberOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function readCollection(db, name) {
  const snapshot = await db.collection(name).get();
  return snapshot.docs.map(document => ({ id: document.id, ...document.data() }));
}

async function migrate({ db, pool }) {
  const [branches, profiles, inwardEntries, outwardEntries, auditLogs] = await Promise.all([
    readCollection(db, 'branches'),
    readCollection(db, 'profiles'),
    readCollection(db, 'inwardEntries'),
    readCollection(db, 'outwardEntries'),
    readCollection(db, 'auditLogs')
  ]);
  if (!profiles.length) throw new Error('No Firestore profiles were found; refusing to migrate without an account.');

  const profileIds = new Set(profiles.map(profile => profile.id));
  const activeAdmin = profiles.find(profile =>
    VALID_ROLES.has(profile.role) && ['ADMIN', 'SUPER_ADMIN'].includes(profile.role)
    && profile.status === 'ACTIVE');
  if (!activeAdmin) throw new Error('An active Admin profile is required to preserve inventory attribution.');

  for (const branch of branches) {
    await pool.query(
      `INSERT INTO branches (id, code, name, address, phone, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         code = EXCLUDED.code, name = EXCLUDED.name, address = EXCLUDED.address,
         phone = EXCLUDED.phone, status = EXCLUDED.status`,
      [
        branch.id,
        String(branch.code || branch.id).slice(0, 40),
        String(branch.name || branch.id).slice(0, 120),
        typeof branch.address === 'string' ? branch.address.slice(0, 300) : '',
        typeof branch.phone === 'string' ? branch.phone.slice(0, 40) : '',
        branch.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE'
      ]
    );
  }

  for (const profile of profiles) {
    const role = VALID_ROLES.has(profile.role) ? profile.role : 'CASHIER';
    const status = VALID_STATUSES.has(profile.status) ? profile.status : 'PENDING';
    const branchId = ['ADMIN', 'SUPER_ADMIN'].includes(role) || profile.branchId === 'ALL'
      ? null
      : (profile.branchId || null);
    await pool.query(
      `INSERT INTO profiles
       (id, email, username, full_name, mobile, role, branch_id, status, lang, limits)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE SET
         email = EXCLUDED.email, username = EXCLUDED.username, full_name = EXCLUDED.full_name,
         mobile = EXCLUDED.mobile, role = EXCLUDED.role, branch_id = EXCLUDED.branch_id,
         status = EXCLUDED.status, lang = EXCLUDED.lang, limits = EXCLUDED.limits, updated_at = now()`,
      [
        profile.id,
        String(profile.email || `missing+${profile.id}@khulafa.invalid`),
        String(profile.username || `user-${profile.id.slice(0, 12)}`).toLowerCase().slice(0, 80),
        String(profile.fullName || profile.name || 'KHULAFA user').slice(0, 120),
        typeof profile.mobile === 'string' && profile.mobile ? profile.mobile : null,
        role,
        branchId,
        status,
        ['ta', 'en', 'bm'].includes(profile.lang) ? profile.lang : 'ta',
        profile.limits && typeof profile.limits === 'object'
          ? {
            maxSingleRM: positiveNumberOr(profile.limits.maxSingleRM, DEFAULT_LIMITS.maxSingleRM),
            dailyMaxRM: positiveNumberOr(profile.limits.dailyMaxRM, DEFAULT_LIMITS.dailyMaxRM),
            editWindowHours: Math.min(
              8760,
              Math.max(1, Math.round(positiveNumberOr(profile.limits.editWindowHours, DEFAULT_LIMITS.editWindowHours)))
            )
          }
          : DEFAULT_LIMITS
      ]
    );
  }

  const branchIds = new Set(branches.map(branch => branch.id));
  for (const [type, records] of [['INWARD', inwardEntries], ['OUTWARD', outwardEntries]]) {
    for (const entry of records) {
      if (!branchIds.has(entry.branchId)) {
        throw new Error(`Firestore entry ${entry.id} references missing branch ${entry.branchId}.`);
      }
      const ownerId = profileIds.has(entry.createdBy) ? entry.createdBy : activeAdmin.id;
      const createdAt = timestampOrNow(entry.createdAt || entry.createdAtMs);
      if (type === 'INWARD') {
        await pool.query(
          `INSERT INTO inward_entries
           (id, branch_id, invoice_no, entry_date, product, qty, rate, created_by, created_by_name,
            legacy_created_by, legacy_created_by_name, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO NOTHING`,
          [
            entry.id, entry.branchId, String(entry.invoiceNo || '').slice(0, 100), entry.date,
            String(entry.product || '').trim().toUpperCase(), Number(entry.qty), Number(entry.rate),
            ownerId, String(entry.createdByName || ''), String(entry.createdBy || ''),
            String(entry.createdByName || ''), createdAt
          ]
        );
      } else {
        await pool.query(
          `INSERT INTO outward_entries
           (id, branch_id, entry_date, product, qty, rate, note, created_by, created_by_name,
            legacy_created_by, legacy_created_by_name, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO NOTHING`,
          [
            entry.id, entry.branchId, entry.date, String(entry.product || '').trim().toUpperCase(),
            Number(entry.qty), Number(entry.rate), String(entry.note || '').slice(0, 500),
            ownerId, String(entry.createdByName || ''), String(entry.createdBy || ''),
            String(entry.createdByName || ''), createdAt
          ]
        );
      }
    }
  }

  for (const log of auditLogs) {
    const actorId = profileIds.has(log.actorId) ? log.actorId : activeAdmin.id;
    await pool.query(
      `INSERT INTO audit_logs (source_id, actor_id, actor_name, branch_id, action, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source_id) DO NOTHING`,
      [
        log.id,
        actorId,
        String(log.actorName || ''),
        branchIds.has(log.branchId) ? log.branchId : null,
        String(log.action || 'LEGACY EVENT'),
        String(log.detail || ''),
        timestampOrNow(log.createdAt || Date.now())
      ]
    );
  }

  return {
    branches: branches.length,
    profiles: profiles.length,
    inwardEntries: inwardEntries.length,
    outwardEntries: outwardEntries.length,
    auditLogs: auditLogs.length
  };
}

async function main() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON || !process.env.DATABASE_URL) {
    throw new Error('Set FIREBASE_SERVICE_ACCOUNT_JSON and DATABASE_URL in your local environment.');
  }
  const credentials = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const firebase = initializeApp({ credential: cert(credentials) }, 'khulafa-firestore-migration');
  const db = getFirestore(firebase);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const totals = await migrate({ db, pool });
    console.log('Firestore migration finished:', totals);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Firestore migration stopped:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { migrate, timestampOrNow };
