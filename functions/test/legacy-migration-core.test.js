const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeLegacySnapshot } = require('../legacy-migration-core');

test('normalizes legacy branch and inventory data without carrying user credentials', () => {
    const snapshot = normalizeLegacySnapshot({
        sourceId: '0123456789abcdef',
        branches: [{ id: 'br-01', code: 'BR-01', name: 'Branch 1', status: 'ACTIVE' }],
        inwardEntries: [{
            id: 'in-1',
            branchId: 'br-01',
            date: '2026-12-02',
            product: ' rice ',
            qty: 2,
            rate: 3.5,
            createdBy: 'legacy-user',
            createdByName: 'Legacy User',
            pin: '1234',
            createdAtMs: 1000
        }],
        outwardEntries: []
    });

    assert.equal(snapshot.inwardEntries[0].product, 'RICE');
    assert.equal(snapshot.inwardEntries[0].createdAtMs, 1000);
    assert.equal(snapshot.inwardEntries[0].legacyCreatedByName, 'Legacy User');
    assert.equal('pin' in snapshot.inwardEntries[0], false);
    assert.equal('createdBy' in snapshot.inwardEntries[0], false);
});

test('rejects invalid dates, unknown branches, and oversized imports', () => {
    const base = {
        sourceId: '0123456789abcdef',
        branches: [{ id: 'br-01', code: 'BR-01', name: 'Branch 1' }],
        inwardEntries: [],
        outwardEntries: []
    };
    assert.throws(() => normalizeLegacySnapshot({
        ...base,
        inwardEntries: [{
            id: 'in-1', branchId: 'br-01', date: '2026-02-30',
            product: 'RICE', qty: 2, rate: 3
        }]
    }), /invalid branch, date, or product/);
    assert.throws(() => normalizeLegacySnapshot({
        ...base,
        inwardEntries: [{
            id: 'in-1', branchId: 'br-other', date: '2026-12-02',
            product: 'RICE', qty: 2, rate: 3
        }]
    }), /reference a branch/);
    assert.throws(() => normalizeLegacySnapshot({
        ...base,
        inwardEntries: Array(351).fill({})
    }), /too large/);
});
