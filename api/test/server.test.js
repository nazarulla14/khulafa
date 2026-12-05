const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApp } = require('../server');

async function withServer(run, overrides = {}) {
  const app = makeApp({
    pool: {},
    auth: {
      verifyIdToken: async token => {
        if (token !== 'valid-token') throw new Error('Invalid token');
        return { uid: 'user-1', email: 'user@example.com' };
      }
    },
    webApiKey: '',
    initialSuperAdminEmail: '',
    allowedOrigins: ['https://khulafa.example'],
    ...overrides
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('requires a valid Firebase ID token for protected API routes', async () => {
  await withServer(async baseUrl => {
    const response = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'Sign in to continue.' });
  });
});

test('new profiles are always pending Cashiers regardless of submitted role fields', async () => {
  let insertedSql = '';
  const pool = {
    query: async (sql, params) => {
      insertedSql = sql;
      return {
        rows: [{
          id: params[0],
          email: params[1],
          username: params[2],
          full_name: params[3],
          mobile: params[4],
          role: 'CASHIER',
          branch_id: null,
          status: 'PENDING',
          lang: params[5],
          limits: params[6]
        }]
      };
    }
  };
  await withServer(async baseUrl => {
    const response = await fetch(`${baseUrl}/api/profiles`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-token'
      },
      body: JSON.stringify({
        email: 'user@example.com',
        fullName: 'New Staff',
        username: 'newstaff',
        mobile: '+60123456789',
        role: 'SUPER_ADMIN',
        branchId: 'ALL',
        status: 'ACTIVE'
      })
    });
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.profile.role, 'CASHIER');
    assert.equal(result.profile.status, 'PENDING');
    assert.match(insertedSql, /'CASHIER', NULL, 'PENDING'/);
  }, { pool });
});

test('allows only configured browser origins', async () => {
  await withServer(async baseUrl => {
    const allowed = await fetch(`${baseUrl}/api/profiles`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://khulafa.example',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://khulafa.example');

    const denied = await fetch(`${baseUrl}/api/profiles`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://untrusted.example',
        'Access-Control-Request-Method': 'POST'
      }
    });
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'This app origin is not allowed.' });
  });
});
