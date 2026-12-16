const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate, timestampOrNow } = require('../migrate-firestore');

test('copies Firestore data using Firebase UIDs and preserves legacy attribution', async () => {
  const collections = {
    branches: [{ id: 'branch-1', code: 'BR-1', name: 'Branch One' }],
    profiles: [{
      id: 'firebase-uid-1',
      email: 'admin@example.com',
      username: 'admin',
      fullName: 'Admin User',
      role: 'SUPER_ADMIN',
      branchId: 'ALL',
      status: 'ACTIVE'
    }],
    inwardEntries: [{
      id: 'entry-1',
      branchId: 'branch-1',
      date: '2026-12-05',
      product: 'Rice',
      qty: 5,
      rate: 2,
      createdBy: 'old-local-user',
      createdByName: 'Legacy Cashier',
      createdAtMs: 1796472000000
    }],
    outwardEntries: [],
    auditLogs: [{ id: 'audit-1', action: 'IMPORTED', detail: 'Legacy audit' }]
  };
  const db = {
    collection: name => ({
      get: async () => ({
        docs: (collections[name] || []).map(document => ({
          id: document.id,
          data: () => document
        }))
      })
    })
  };
  const calls = [];
  const pool = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      return { rowCount: 1 };
    }
  };

  const totals = await migrate({ db, pool });
  assert.deepEqual(totals, {
    branches: 1,
    profiles: 1,
    inwardEntries: 1,
    outwardEntries: 0,
    auditLogs: 1
  });
  const profileInsert = calls.find(call => call.sql.includes('INSERT INTO profiles'));
  assert.equal(profileInsert.params[0], 'firebase-uid-1');
  assert.equal(profileInsert.params[5], 'SUPER_ADMIN');
  const entryInsert = calls.find(call => call.sql.includes('INSERT INTO inward_entries'));
  assert.equal(entryInsert.params[7], 'firebase-uid-1');
  assert.equal(entryInsert.params[9], 'old-local-user');
  assert.equal(entryInsert.params[10], 'Legacy Cashier');
});

test('rejects invalid Firestore timestamps instead of silently shifting dates', () => {
  assert.throws(() => timestampOrNow('not-a-date'), /invalid timestamp/);
});
