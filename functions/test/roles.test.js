const test = require('node:test');
const assert = require('node:assert/strict');
const { isAdminRole } = require('../roles');

test('grants admin-level access only to admin roles', () => {
    assert.equal(isAdminRole('ADMIN'), true);
    assert.equal(isAdminRole('SUPER_ADMIN'), true);
    assert.equal(isAdminRole('SUPERVISOR'), false);
    assert.equal(isAdminRole('CASHIER'), false);
});
