const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const {
  getDailySpendCents,
  getProductBalance,
  normalizeInventoryMutation
} = require('../functions/inventory-core');
const { normalizeLegacySnapshot } = require('../functions/legacy-migration-core');

const DEFAULT_LIMITS = { maxSingleRM: 500, dailyMaxRM: 1500, editWindowHours: 24 };
const ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);
const API_PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = '5mb';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isAdmin(role) {
  return ADMIN_ROLES.has(role);
}

function profileFromRow(row) {
  const isAdministrator = isAdmin(row.role);
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    name: row.full_name,
    fullName: row.full_name,
    mobile: row.mobile,
    role: row.role,
    branchId: isAdministrator ? 'ALL' : row.branch_id,
    status: row.status,
    lang: row.lang,
    limits: row.limits || DEFAULT_LIMITS
  };
}

function entryFromRow(row) {
  return {
    id: row.id,
    branchId: row.branch_id,
    date: row.entry_date,
    product: row.product,
    qty: Number(row.qty),
    rate: Number(row.rate),
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAtMs: new Date(row.created_at).getTime(),
    ...(row.invoice_no !== undefined ? { invoiceNo: row.invoice_no } : {}),
    ...(row.note !== undefined ? { note: row.note } : {})
  };
}

function branchFromRow(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    address: row.address,
    phone: row.phone,
    status: row.status
  };
}

function makeApp({ pool, auth, webApiKey, initialSuperAdminEmail, allowedOrigins }) {
  const app = express();
  const origins = new Set(allowedOrigins);
  let lastRateLimitCleanup = 0;
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: MAX_BODY_BYTES }));
  app.use((req, res, next) => {
    if (!req.body) req.body = {};
    next();
  });
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && origins.has(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    } else if (origin) {
      return next(new ApiError(403, 'This app origin is not allowed.'));
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    return next();
  });

  const authenticate = async (req, res, next) => {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer (.+)$/i);
    if (!match) return next(new ApiError(401, 'Sign in to continue.'));
    try {
      req.identity = await auth.verifyIdToken(match[1], true);
      return next();
    } catch (error) {
      return next(new ApiError(401, 'Your sign-in has expired. Sign in again.'));
    }
  };

  const route = handler => (req, res, next) => {
    Promise.resolve(handler(req, res)).catch(next);
  };

  async function getProfile(client, uid, lock = false) {
    const result = await client.query(
      `SELECT id, email, username, full_name, mobile, role, branch_id, status, lang, limits
       FROM profiles WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
      [uid]
    );
    return result.rows[0] || null;
  }

  async function requireActiveProfile(uid, client = pool, lock = false) {
    const profile = await getProfile(client, uid, lock);
    if (!profile || profile.status !== 'ACTIVE') {
      throw new ApiError(403, 'An active account is required.');
    }
    return profile;
  }

  async function requireAdmin(uid, client = pool) {
    const profile = await requireActiveProfile(uid, client, client !== pool);
    if (!isAdmin(profile.role)) throw new ApiError(403, 'Only an Admin can perform this action.');
    return profile;
  }

  async function writeAudit(client, actor, action, detail, branchId = null) {
    await client.query(
      `INSERT INTO audit_logs (actor_id, actor_name, action, detail, branch_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [actor.id, actor.full_name, action, detail, branchId]
    );
  }

  app.get('/health', route(async (req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok' });
  }));

  app.post('/api/auth/mobile-signin', route(async (req, res) => {
    if (!webApiKey) throw new ApiError(503, 'Mobile sign-in is not configured.');
    const mobile = typeof req.body.mobile === 'string' ? req.body.mobile.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const digits = mobile.replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(digits) || !password) throw new ApiError(401, 'Invalid mobile or password.');

    const limiter = await pool.connect();
    try {
      await limiter.query('BEGIN');
      if (Date.now() - lastRateLimitCleanup > 60 * 60 * 1000) {
        await limiter.query(
          "DELETE FROM auth_rate_limits WHERE window_start < now() - interval '1 day'"
        );
        lastRateLimitCleanup = Date.now();
      }
      const rateKeys = [
        { raw: `phone:${digits}`, limit: 10 },
        { raw: `ip:${req.ip || 'unknown'}`, limit: 50 }
      ];
      for (const rateKey of rateKeys) {
        const key = crypto.createHash('sha256').update(rateKey.raw).digest('hex');
        const attempt = await limiter.query(
          `INSERT INTO auth_rate_limits (key, window_start, attempts)
           VALUES ($1, now(), 1)
           ON CONFLICT (key) DO UPDATE SET
             attempts = CASE
               WHEN auth_rate_limits.window_start <= now() - interval '15 minutes' THEN 1
               ELSE auth_rate_limits.attempts + 1
             END,
             window_start = CASE
               WHEN auth_rate_limits.window_start <= now() - interval '15 minutes' THEN now()
               ELSE auth_rate_limits.window_start
             END
           RETURNING attempts`,
          [key]
        );
        if (attempt.rows[0].attempts > rateKey.limit) {
          throw new ApiError(429, 'Too many sign-in attempts. Try again later.');
        }
      }
      await limiter.query('COMMIT');
    } catch (error) {
      await limiter.query('ROLLBACK');
      throw error;
    } finally {
      limiter.release();
    }

    const mobileVariants = [...new Set([
      `+${digits}`,
      digits,
      digits.startsWith('60') ? `0${digits.slice(2)}` : ''
    ].filter(Boolean))];
    const matches = await pool.query(
      `SELECT id, email, status FROM profiles WHERE mobile = ANY($1::text[]) LIMIT 2`,
      [mobileVariants]
    );
    if (matches.rowCount !== 1 || matches.rows[0].status !== 'ACTIVE') {
      throw new ApiError(401, 'Invalid mobile or password.');
    }
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(webApiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: matches.rows[0].email, password, returnSecureToken: true })
      }
    );
    if (!response.ok) throw new ApiError(401, 'Invalid mobile or password.');
    const identity = await response.json();
    if (identity.localId !== matches.rows[0].id) throw new ApiError(401, 'Invalid mobile or password.');
    res.json({ customToken: await auth.createCustomToken(identity.localId) });
  }));

  app.use('/api', authenticate);

  app.post('/api/profiles', route(async (req, res) => {
    const { uid, email } = req.identity;
    const fullName = typeof req.body.fullName === 'string' ? req.body.fullName.trim() : '';
    const username = typeof req.body.username === 'string'
      ? req.body.username.trim().toLowerCase()
      : '';
    const mobile = typeof req.body.mobile === 'string' ? req.body.mobile.trim() : '';
    if (typeof email !== 'string' || email.trim().toLowerCase() !== String(req.body.email || '').trim().toLowerCase()
      || !fullName || fullName.length > 120 || !/^[a-z0-9._-]{3,40}$/.test(username)
      || !/^\+[1-9]\d{7,14}$/.test(mobile)) {
      throw new ApiError(400, 'Enter a valid name, email, username, and mobile number.');
    }
    try {
      const result = await pool.query(
        `INSERT INTO profiles (id, email, username, full_name, mobile, role, branch_id, status, lang, limits)
         VALUES ($1, $2, $3, $4, $5, 'CASHIER', NULL, 'PENDING', $6, $7)
         RETURNING id, email, username, full_name, mobile, role, branch_id, status, lang, limits`,
        [uid, email, username, fullName, mobile, ['ta', 'en', 'bm'].includes(req.body.lang) ? req.body.lang : 'ta', DEFAULT_LIMITS]
      );
      res.status(201).json({ profile: profileFromRow(result.rows[0]) });
    } catch (error) {
      if (error.code === '23505') throw new ApiError(409, 'That username, email, or mobile is already registered.');
      throw error;
    }
  }));

  app.post('/api/auth/bootstrap-super-admin', route(async (req, res) => {
    const email = req.identity.email;
    if (!initialSuperAdminEmail || typeof email !== 'string'
      || email.trim().toLowerCase() !== initialSuperAdminEmail.trim().toLowerCase()) {
      return res.json({ promoted: false });
    }
    if (req.identity.email_verified !== true) {
      return res.json({ promoted: false, verificationRequired: true });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const profile = await getProfile(client, req.identity.uid, true);
      if (!profile || profile.email.trim().toLowerCase() !== email.trim().toLowerCase()) {
        throw new ApiError(412, 'Create an account profile with the verified email first.');
      }
      await client.query(
        `UPDATE profiles SET role = 'SUPER_ADMIN', branch_id = NULL, status = 'ACTIVE', updated_at = now()
         WHERE id = $1`,
        [req.identity.uid]
      );
      await writeAudit(client, { ...profile, full_name: profile.full_name }, 'SUPER ADMIN ACTIVATED',
        `${profile.full_name} activated as Super Admin.`);
      await client.query('COMMIT');
      res.json({ promoted: true });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.get('/api/session', route(async (req, res) => {
    const profileRow = await getProfile(pool, req.identity.uid);
    if (!profileRow) throw new ApiError(404, 'Your account profile was not found.');
    const profile = profileFromRow(profileRow);
    if (profile.status !== 'ACTIVE') {
      return res.json({ profile, pending: true, branches: [], users: [], inwardEntries: [], outwardEntries: [], auditLogs: [] });
    }

    const admin = isAdmin(profile.role);
    const branchParams = admin ? [] : [profile.branchId];
    if (!admin && !profile.branchId) throw new ApiError(412, 'Your account has no assigned branch.');
    const branchRows = await pool.query(
      `SELECT id, code, name, address, phone, status FROM branches ${admin ? '' : 'WHERE id = $1'} ORDER BY name`,
      branchParams
    );
    const entryFilter = admin
      ? { sql: '', values: [] }
      : profile.role === 'CASHIER'
        ? { sql: 'WHERE branch_id = $1 AND created_by = $2', values: [profile.branchId, profile.id] }
        : { sql: 'WHERE branch_id = $1', values: [profile.branchId] };
    const auditFilter = admin
      ? { sql: '', values: [] }
      : profile.role === 'CASHIER'
        ? { sql: 'WHERE branch_id = $1 AND actor_id = $2', values: [profile.branchId, profile.id] }
        : { sql: 'WHERE branch_id = $1', values: [profile.branchId] };
    const [inward, outward, audits, profiles] = await Promise.all([
      pool.query(`SELECT *, entry_date::text AS entry_date FROM inward_entries ${entryFilter.sql} ORDER BY created_at`, entryFilter.values),
      pool.query(`SELECT *, entry_date::text AS entry_date FROM outward_entries ${entryFilter.sql} ORDER BY created_at`, entryFilter.values),
      pool.query(
        `SELECT id, actor_id, actor_name, branch_id, action, detail, created_at
         FROM audit_logs ${auditFilter.sql} ORDER BY created_at DESC LIMIT 2000`,
        auditFilter.values
      ),
      admin
        ? pool.query(
          `SELECT id, email, username, full_name, mobile, role, branch_id, status, lang, limits
           FROM profiles ORDER BY created_at`
        )
        : Promise.resolve({ rows: [profileRow] })
    ]);
    res.json({
      profile,
      pending: false,
      branches: branchRows.rows.map(branchFromRow),
      users: profiles.rows.map(profileFromRow),
      inwardEntries: inward.rows.map(entryFromRow),
      outwardEntries: outward.rows.map(entryFromRow),
      auditLogs: audits.rows.map(row => ({
        id: String(row.id),
        actorId: row.actor_id,
        actorName: row.actor_name,
        branchId: row.branch_id,
        action: row.action,
        detail: row.detail,
        time: row.created_at.toISOString()
      }))
    });
  }));

  app.patch('/api/profile', route(async (req, res) => {
    if (!['ta', 'en', 'bm'].includes(req.body.lang)) throw new ApiError(400, 'Unsupported language.');
    const result = await pool.query(
      `UPDATE profiles SET lang = $1, updated_at = now()
       WHERE id = $2 AND status = 'ACTIVE'
       RETURNING id, email, username, full_name, mobile, role, branch_id, status, lang, limits`,
      [req.body.lang, req.identity.uid]
    );
    if (!result.rowCount) throw new ApiError(403, 'An active account is required.');
    res.json({ profile: profileFromRow(result.rows[0]) });
  }));

  app.post('/api/inventory', route(async (req, res) => {
    let mutation;
    try {
      mutation = normalizeInventoryMutation(req.body);
    } catch (error) {
      throw new ApiError(400, error.message);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const profile = await getProfile(client, req.identity.uid, true);
      if (!profile || profile.status !== 'ACTIVE'
        || !['ADMIN', 'SUPER_ADMIN', 'SUPERVISOR', 'CASHIER'].includes(profile.role)) {
        throw new ApiError(403, 'Your account cannot change inventory.');
      }
      const table = mutation.type === 'INWARD' ? 'inward_entries' : 'outward_entries';
      const existingResult = mutation.operation === 'create'
        ? { rows: [] }
        : await client.query(`SELECT *, entry_date::text AS entry_date FROM ${table} WHERE id = $1 FOR UPDATE`, [mutation.id]);
      if (mutation.operation !== 'create' && existingResult.rowCount === 0) {
        throw new ApiError(404, 'The inventory entry no longer exists.');
      }
      const existing = existingResult.rows[0];
      const branchId = mutation.operation === 'create' ? mutation.branchId : existing.branch_id;
      if (!isAdmin(profile.role) && profile.branch_id !== branchId) {
        throw new ApiError(403, 'You cannot change inventory for this branch.');
      }
      if (existing && profile.role === 'CASHIER' && existing.created_by !== req.identity.uid) {
        throw new ApiError(403, 'Cashiers can only change their own entries.');
      }
      const entryDate = mutation.operation === 'create' ? mutation.date : existing.entry_date;
      const ownerId = mutation.operation === 'create' ? req.identity.uid : existing.created_by;
      const branch = await client.query('SELECT status FROM branches WHERE id = $1 FOR SHARE', [branchId]);
      if (!branch.rowCount || branch.rows[0].status !== 'ACTIVE') {
        throw new ApiError(412, 'The branch is not active.');
      }
      if (existing && !isAdmin(profile.role)) {
        const editWindowHours = Number((profile.limits || DEFAULT_LIMITS).editWindowHours ?? 24);
        const createdAtMs = new Date(existing.created_at).getTime();
        if (!Number.isFinite(editWindowHours) || editWindowHours <= 0 || editWindowHours > 8760
          || Date.now() - createdAtMs > editWindowHours * 60 * 60 * 1000) {
          throw new ApiError(403, 'The entry edit window has expired.');
        }
      }
      const lockKeys = [`inventory:${branchId}`, `daily:${ownerId}:${entryDate}`].sort();
      for (const lockKey of lockKeys) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      }
      const [inwardRows, outwardRows, ownerProfile] = await Promise.all([
        client.query('SELECT *, entry_date::text AS entry_date FROM inward_entries WHERE branch_id = $1', [branchId]),
        client.query('SELECT *, entry_date::text AS entry_date FROM outward_entries WHERE branch_id = $1', [branchId]),
        getProfile(client, ownerId, true)
      ]);
      if (!ownerProfile) throw new ApiError(412, 'The entry owner profile was not found.');
      const toCoreEntries = result => result.rows.map(row => ({
        id: row.id,
        product: row.product,
        qty: Number(row.qty),
        rate: Number(row.rate),
        createdBy: row.created_by,
        date: row.entry_date
      }));
      const inward = toCoreEntries(inwardRows);
      const outward = toCoreEntries(outwardRows);
      const removedId = mutation.operation === 'create' ? null : mutation.id;
      const afterInward = inward.filter(item => !(mutation.type === 'INWARD' && item.id === removedId));
      const afterOutward = outward.filter(item => !(mutation.type === 'OUTWARD' && item.id === removedId));
      const resultingEntry = mutation.operation === 'delete' ? null : {
        id: mutation.operation === 'create' ? '' : mutation.id,
        product: mutation.product,
        qty: mutation.qty,
        rate: mutation.rate,
        createdBy: ownerId,
        date: entryDate
      };
      if (resultingEntry) (mutation.type === 'INWARD' ? afterInward : afterOutward).push(resultingEntry);
      const affectedProducts = new Set([
        ...(existing ? [existing.product] : []),
        ...(mutation.operation === 'delete' ? [] : [mutation.product])
      ].map(value => value.toUpperCase()));
      for (const product of affectedProducts) {
        if (getProductBalance(afterInward, afterOutward, product) < 0) {
          throw new ApiError(412, `Insufficient stock for ${product}.`);
        }
      }
      if (mutation.operation !== 'delete') {
        const limits = ownerProfile.limits || DEFAULT_LIMITS;
        const maxSingleRM = Number(limits.maxSingleRM ?? DEFAULT_LIMITS.maxSingleRM);
        const dailyMaxRM = Number(limits.dailyMaxRM ?? DEFAULT_LIMITS.dailyMaxRM);
        if (!Number.isFinite(maxSingleRM) || maxSingleRM <= 0
          || !Number.isFinite(dailyMaxRM) || dailyMaxRM <= 0) {
          throw new ApiError(412, 'The account has invalid spending-limit settings.');
        }
        const dailyEntries = rows => rows.rows.map(row => ({
          id: row.id,
          qty: Number(row.qty),
          rate: Number(row.rate),
          createdBy: row.created_by,
          date: row.entry_date
        }));
        const [dailyInward, dailyOutward] = await Promise.all([
          client.query('SELECT *, entry_date::text AS entry_date FROM inward_entries WHERE created_by = $1 AND entry_date = $2', [ownerId, entryDate]),
          client.query('SELECT *, entry_date::text AS entry_date FROM outward_entries WHERE created_by = $1 AND entry_date = $2', [ownerId, entryDate])
        ]);
        const amountCents = Math.round(mutation.qty * mutation.rate * 100);
        const usedCents = getDailySpendCents(
          dailyEntries(dailyInward),
          dailyEntries(dailyOutward),
          ownerId,
          entryDate,
          mutation.operation === 'update' ? mutation.id : undefined
        );
        if (!isAdmin(ownerProfile.role)
          && (amountCents > maxSingleRM * 100 || usedCents + amountCents > dailyMaxRM * 100)) {
          throw new ApiError(412, 'The entry exceeds the account spending limits.');
        }
      }

      let savedId = mutation.id;
      let savedCreatedAt = existing ? new Date(existing.created_at).getTime() : Date.now();
      if (mutation.operation === 'create') {
        const inserted = await client.query(
          mutation.type === 'INWARD'
            ? `INSERT INTO inward_entries (id, branch_id, invoice_no, entry_date, product, qty, rate, created_by, created_by_name)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at`
            : `INSERT INTO outward_entries (id, branch_id, entry_date, product, qty, rate, note, created_by, created_by_name)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, created_at`,
          mutation.type === 'INWARD'
            ? [crypto.randomUUID(), branchId, mutation.invoiceNo, entryDate, mutation.product, mutation.qty, mutation.rate, req.identity.uid, profile.full_name]
            : [crypto.randomUUID(), branchId, entryDate, mutation.product, mutation.qty, mutation.rate, mutation.note, req.identity.uid, profile.full_name]
        );
        savedId = inserted.rows[0].id;
        savedCreatedAt = new Date(inserted.rows[0].created_at).getTime();
      } else if (mutation.operation === 'update') {
        await client.query(
          `UPDATE ${table} SET product = $1, qty = $2, rate = $3, updated_at = now() WHERE id = $4`,
          [mutation.product, mutation.qty, mutation.rate, mutation.id]
        );
      } else {
        await client.query(`DELETE FROM ${table} WHERE id = $1`, [mutation.id]);
      }
      const action = mutation.operation === 'create'
        ? `${mutation.type} ${mutation.type === 'INWARD' ? 'ADDED' : 'RECORDED'}`
        : `${mutation.type} ${mutation.operation === 'update' ? 'EDITED' : 'DELETED'}`;
      const detail = mutation.operation === 'update'
        ? `${existing.product} (${existing.qty} @ RM ${existing.rate}) -> ${mutation.product} (${mutation.qty} @ RM ${mutation.rate}) [${mutation.reason}]`
        : `${mutation.operation === 'create' ? mutation.product : existing.product} (${mutation.operation === 'delete' ? existing.qty : mutation.qty})`;
      await writeAudit(client, profile, action, detail, branchId);
      await client.query('COMMIT');
      res.json({ id: savedId, createdAtMs: savedCreatedAt });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '40001') throw new ApiError(409, 'Inventory changed concurrently. Please retry.');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.get('/api/admin/profiles', route(async (req, res) => {
    await requireAdmin(req.identity.uid);
    const result = await pool.query(
      `SELECT id, email, username, full_name, mobile, role, branch_id, status, lang, limits
       FROM profiles ORDER BY created_at`
    );
    res.json({ profiles: result.rows.map(profileFromRow) });
  }));

  app.patch('/api/admin/profiles/:uid', route(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await requireAdmin(req.identity.uid, client);
      const target = await getProfile(client, req.params.uid, true);
      if (!target) throw new ApiError(404, 'Account not found.');
      const requestedRole = req.body.role ?? target.role;
      const requestedStatus = req.body.status ?? target.status;
      const requestedBranch = req.body.branchId === undefined ? target.branch_id : req.body.branchId;
      const requestedLimits = req.body.limits ?? target.limits ?? DEFAULT_LIMITS;
      const requestedName = req.body.fullName === undefined ? target.full_name : String(req.body.fullName).trim();
      const requestedLang = req.body.lang ?? target.lang;
      if (!['ADMIN', 'SUPER_ADMIN', 'SUPERVISOR', 'CASHIER'].includes(requestedRole)
        || !['PENDING', 'ACTIVE', 'DISABLED'].includes(requestedStatus)
        || !['ta', 'en', 'bm'].includes(requestedLang)
        || !requestedName || requestedName.length > 120
        || (requestedBranch !== null && (typeof requestedBranch !== 'string' || !requestedBranch))) {
        throw new ApiError(400, 'Invalid account role, status, or branch.');
      }
      if (target.id === req.identity.uid
        && (requestedStatus !== 'ACTIVE' || requestedRole !== target.role)) {
        throw new ApiError(400, 'You cannot change your own account role or status.');
      }
      if ((target.role === 'SUPER_ADMIN' || requestedRole === 'SUPER_ADMIN') && actor.role !== 'SUPER_ADMIN') {
        throw new ApiError(403, 'Only a Super Admin can change Super Admin access.');
      }
      if (target.role === 'SUPER_ADMIN'
        && (requestedRole !== 'SUPER_ADMIN' || requestedStatus !== 'ACTIVE')) {
        const activeSuperAdmins = await client.query(
          `SELECT count(*)::integer AS total FROM profiles
           WHERE role = 'SUPER_ADMIN' AND status = 'ACTIVE' AND id <> $1`,
          [target.id]
        );
        if (activeSuperAdmins.rows[0].total === 0) {
          throw new ApiError(409, 'The last active Super Admin cannot be removed.');
        }
      }
      if (isAdmin(requestedRole) && requestedBranch !== null) {
        throw new ApiError(400, 'Admin accounts must not be assigned to a single branch.');
      }
      if (!isAdmin(requestedRole) && requestedStatus === 'ACTIVE' && !requestedBranch) {
        throw new ApiError(400, 'Assign a branch to non-Admin accounts.');
      }
      if (!requestedLimits || !Number.isFinite(Number(requestedLimits.maxSingleRM))
        || Number(requestedLimits.maxSingleRM) <= 0
        || !Number.isFinite(Number(requestedLimits.dailyMaxRM))
        || Number(requestedLimits.dailyMaxRM) <= 0
        || !Number.isInteger(Number(requestedLimits.editWindowHours))
        || Number(requestedLimits.editWindowHours) < 1 || Number(requestedLimits.editWindowHours) > 8760) {
        throw new ApiError(400, 'Invalid spending limits.');
      }
      if (requestedBranch) {
        const branch = await client.query('SELECT id FROM branches WHERE id = $1', [requestedBranch]);
        if (!branch.rowCount) throw new ApiError(400, 'The selected branch does not exist.');
      }
      const updated = await client.query(
        `UPDATE profiles
         SET full_name = $1, role = $2, status = $3, branch_id = $4, limits = $5, lang = $6, updated_at = now()
         WHERE id = $7
         RETURNING id, email, username, full_name, mobile, role, branch_id, status, lang, limits`,
        [requestedName, requestedRole, requestedStatus, requestedBranch, {
          maxSingleRM: Number(requestedLimits.maxSingleRM),
          dailyMaxRM: Number(requestedLimits.dailyMaxRM),
          editWindowHours: Number(requestedLimits.editWindowHours)
        }, requestedLang, req.params.uid]
      );
      await writeAudit(client, actor, 'USER UPDATED',
        `${target.username} (${requestedRole}, ${requestedStatus})`, requestedBranch);
      await client.query('COMMIT');
      res.json({ profile: profileFromRow(updated.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.post('/api/admin/branches', route(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await requireAdmin(req.identity.uid, client);
      const code = typeof req.body.code === 'string' ? req.body.code.trim().toUpperCase() : '';
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      const address = typeof req.body.address === 'string' ? req.body.address.trim() : '';
      const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
      if (!code || code.length > 40 || !name || name.length > 120 || address.length > 300 || phone.length > 40) {
        throw new ApiError(400, 'Enter valid branch details.');
      }
      const result = await client.query(
        `INSERT INTO branches (id, code, name, address, phone)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, code, name, address, phone, status`,
        [crypto.randomUUID(), code, name, address, phone]
      );
      await writeAudit(client, actor, 'BRANCH CREATED', `${code} - ${name}`, result.rows[0].id);
      await client.query('COMMIT');
      res.status(201).json({ branch: branchFromRow(result.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') throw new ApiError(409, 'That branch code already exists.');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.patch('/api/admin/branches/:id', route(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await requireAdmin(req.identity.uid, client);
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      const code = typeof req.body.code === 'string' ? req.body.code.trim().toUpperCase() : '';
      const address = typeof req.body.address === 'string' ? req.body.address.trim() : '';
      const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
      const status = req.body.status;
      if (!name || name.length > 120 || !code || code.length > 40
        || address.length > 300 || phone.length > 40 || !['ACTIVE', 'INACTIVE'].includes(status)) {
        throw new ApiError(400, 'Enter valid branch details.');
      }
      const result = await client.query(
        `UPDATE branches SET name = $1, code = $2, address = $3, phone = $4, status = $5
         WHERE id = $6 RETURNING id, code, name, address, phone, status`,
        [name, code, address, phone, status, req.params.id]
      );
      if (!result.rowCount) throw new ApiError(404, 'Branch not found.');
      await writeAudit(client, actor, 'BRANCH UPDATED', `${code} - ${name} (${status})`, req.params.id);
      await client.query('COMMIT');
      res.json({ branch: branchFromRow(result.rows[0]) });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') throw new ApiError(409, 'That branch code already exists.');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.delete('/api/admin/branches/:id', route(async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await requireAdmin(req.identity.uid, client);
      const result = await client.query(
        `DELETE FROM branches b
         WHERE b.id = $1
           AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.branch_id = b.id)
           AND NOT EXISTS (SELECT 1 FROM inward_entries i WHERE i.branch_id = b.id)
           AND NOT EXISTS (SELECT 1 FROM outward_entries o WHERE o.branch_id = b.id)
         RETURNING b.id`,
        [req.params.id]
      );
      if (!result.rowCount) throw new ApiError(409, 'Branch has records or assigned users. Set it inactive instead.');
      await writeAudit(client, actor, 'BRANCH DELETED', `Branch ${req.params.id} removed.`);
      await client.query('COMMIT');
      res.json({ deleted: true });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.post('/api/admin/legacy-import', route(async (req, res) => {
    let snapshot;
    try {
      snapshot = normalizeLegacySnapshot(req.body);
    } catch (error) {
      throw new ApiError(400, error.message);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actor = await requireAdmin(req.identity.uid, client);
      const prior = await client.query(
        'SELECT id FROM legacy_imports WHERE user_id = $1 AND source_id = $2',
        [req.identity.uid, snapshot.sourceId]
      );
      if (prior.rowCount) {
        await client.query('COMMIT');
        return res.json({ alreadyImported: true, branchesImported: 0, entriesImported: 0 });
      }
      const locks = [...new Set(snapshot.branches.map(branch => `inventory:${branch.id}`))].sort();
      for (const lock of locks) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lock]);

      const branchCounts = await client.query(
        'SELECT id, status FROM branches WHERE id = ANY($1::text[]) FOR SHARE',
        [snapshot.branches.map(branch => branch.id)]
      );
      const existingBranches = new Map(branchCounts.rows.map(branch => [branch.id, branch]));
      for (const branch of snapshot.branches) {
        if (existingBranches.has(branch.id) && existingBranches.get(branch.id).status !== 'ACTIVE') {
          throw new ApiError(412, `Branch ${branch.id} already exists but is inactive.`);
        }
        if (!existingBranches.has(branch.id) && branch.status !== 'ACTIVE') {
          throw new ApiError(412, `Branch ${branch.id} is inactive in the legacy snapshot.`);
        }
        if (!existingBranches.has(branch.id)) {
          await client.query(
            `INSERT INTO branches (id, code, name, address, phone, status)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [branch.id, branch.code, branch.name, branch.address, branch.phone, branch.status]
          );
        }
      }
      const records = [
        ...snapshot.inwardEntries.map(entry => ({ type: 'INWARD', entry })),
        ...snapshot.outwardEntries.map(entry => ({ type: 'OUTWARD', entry }))
      ];
      const namespaceId = record => `legacy_${crypto.createHash('sha256')
        .update(`${req.identity.uid}:${snapshot.sourceId}:${record.type}:${record.entry.id}`)
        .digest('hex').slice(0, 40)}`;
      const count = await client.query(
        `SELECT id FROM (
           SELECT id FROM inward_entries WHERE id = ANY($1::text[])
           UNION ALL
           SELECT id FROM outward_entries WHERE id = ANY($1::text[])
         ) existing`,
        [records.map(namespaceId)]
      );
      const existingIds = new Set(count.rows.map(row => row.id));
      const newRecords = records.filter(record => !existingIds.has(namespaceId(record)));
      const branchInventory = new Map();
      for (const branchId of [...new Set(newRecords.map(record => record.entry.branchId))]) {
        const [inward, outward] = await Promise.all([
          client.query('SELECT *, entry_date::text AS entry_date FROM inward_entries WHERE branch_id = $1', [branchId]),
          client.query('SELECT *, entry_date::text AS entry_date FROM outward_entries WHERE branch_id = $1', [branchId])
        ]);
        branchInventory.set(branchId, {
          inward: inward.rows.map(row => ({ id: row.id, product: row.product, qty: Number(row.qty) })),
          outward: outward.rows.map(row => ({ id: row.id, product: row.product, qty: Number(row.qty) }))
        });
      }
      for (const record of newRecords) {
        const inventory = branchInventory.get(record.entry.branchId);
        (record.type === 'INWARD' ? inventory.inward : inventory.outward).push(record.entry);
      }
      for (const inventory of branchInventory.values()) {
        const products = new Set([...inventory.inward, ...inventory.outward].map(entry => entry.product));
        for (const product of products) {
          if (getProductBalance(inventory.inward, inventory.outward, product) < 0) {
            throw new ApiError(412, `The legacy snapshot has negative stock for ${product}.`);
          }
        }
      }
      for (const record of newRecords) {
        const entry = record.entry;
        const id = namespaceId(record);
        const createdAt = entry.createdAtMs ? new Date(entry.createdAtMs) : new Date();
        if (record.type === 'INWARD') {
          await client.query(
            `INSERT INTO inward_entries
             (id, branch_id, invoice_no, entry_date, product, qty, rate, created_by, created_by_name, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [id, entry.branchId, entry.invoiceNo, entry.date, entry.product, entry.qty, entry.rate,
              req.identity.uid, actor.full_name, createdAt]
          );
        } else {
          await client.query(
            `INSERT INTO outward_entries
             (id, branch_id, entry_date, product, qty, rate, note, created_by, created_by_name, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [id, entry.branchId, entry.date, entry.product, entry.qty, entry.rate, entry.note,
              req.identity.uid, actor.full_name, createdAt]
          );
        }
      }
      const branchesImported = snapshot.branches.filter(branch => !existingBranches.has(branch.id)).length;
      await client.query(
        `INSERT INTO legacy_imports (user_id, source_id, branches_imported, entries_imported)
         VALUES ($1, $2, $3, $4)`,
        [req.identity.uid, snapshot.sourceId, branchesImported, newRecords.length]
      );
      await writeAudit(client, actor, 'LEGACY INVENTORY IMPORTED',
        `${branchesImported} branches and ${newRecords.length} inventory entries imported.`);
      await client.query('COMMIT');
      res.json({ alreadyImported: false, branchesImported, entriesImported: newRecords.length });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '40001') throw new ApiError(409, 'Inventory changed concurrently. Retry the import.');
      if (error.code === '23505') throw new ApiError(409, 'A branch code or legacy record already exists.');
      throw error;
    } finally {
      client.release();
    }
  }));

  app.use((req, res, next) => next(new ApiError(404, 'API endpoint not found.')));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error('API request failed:', error);
    return res.status(status).json({
      error: status >= 500 ? 'The server could not complete the request.' : error.message
    });
  });
  return app;
}

function createServerApp() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is required.');
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const firebase = getApps().length
    ? getApps()[0]
    : initializeApp({ credential: cert(serviceAccount) });
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
    max: 10,
    idleTimeoutMillis: 30000
  });
  return makeApp({
    pool,
    auth: getAuth(firebase),
    webApiKey: process.env.FIREBASE_WEB_API_KEY,
    initialSuperAdminEmail: process.env.INITIAL_SUPER_ADMIN_EMAIL || '',
    allowedOrigins: (process.env.CORS_ORIGINS || '').split(',').map(origin => origin.trim()).filter(Boolean)
  });
}

if (require.main === module) {
  const app = createServerApp();
  app.listen(API_PORT, '0.0.0.0', () => {
    console.log(`KHULAFA API listening on ${API_PORT}`);
  });
}

module.exports = { ApiError, isAdmin, makeApp, profileFromRow };
