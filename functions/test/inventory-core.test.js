const test = require('node:test');
const assert = require('node:assert/strict');
const {
    getDailySpendCents,
    getProductBalance,
    normalizeInventoryMutation
} = require('../inventory-core');

test('normalizes valid inventory creates and rejects invalid dates or amounts', () => {
    assert.deepEqual(normalizeInventoryMutation({
        operation: 'create',
        type: 'INWARD',
        branchId: 'br-01',
        date: '2026-12-05',
        product: '  rice ',
        qty: '2.5',
        rate: '4.2',
        invoiceNo: ' INV-1 '
    }), {
        operation: 'create',
        type: 'INWARD',
        branchId: 'br-01',
        date: '2026-12-05',
        product: 'RICE',
        qty: 2.5,
        rate: 4.2,
        invoiceNo: 'INV-1'
    });

    assert.throws(() => normalizeInventoryMutation({
        operation: 'create',
        type: 'OUTWARD',
        branchId: 'br-01',
        date: '2026-02-30',
        product: 'Rice',
        qty: 1,
        rate: 2
    }), /valid entry date/);
    assert.throws(() => normalizeInventoryMutation({
        operation: 'create',
        type: 'OUTWARD',
        branchId: 'br-01',
        date: '2026-12-05',
        product: 'Rice',
        qty: -1,
        rate: 2
    }), /positive numbers/);
    assert.throws(() => normalizeInventoryMutation({
        operation: 'create',
        type: 'INWARD',
        branchId: 'br-01',
        date: '2026-12-05',
        product: 'Rice',
        qty: 1e308,
        rate: 1e308
    }), /positive numbers/);
});

test('calculates case-insensitive stock balance and daily spend in cents', () => {
    const inward = [
        { id: 'in-1', product: 'Rice', qty: 10, rate: 2, createdBy: 'u1', date: '2026-12-05' },
        { id: 'in-2', product: 'Sugar', qty: 3, rate: 1, createdBy: 'u1', date: '2026-12-05' }
    ];
    const outward = [
        { id: 'out-1', product: 'RICE', qty: 4, rate: 2, createdBy: 'u1', date: '2026-12-05' },
        { id: 'out-2', product: 'Rice', qty: 2, rate: 2, createdBy: 'u2', date: '2026-12-05' }
    ];

    assert.equal(getProductBalance(inward, outward, 'rice'), 4);
    assert.equal(getProductBalance(inward, outward, 'rice', 'out-1'), 8);
    assert.equal(getDailySpendCents(inward, outward, 'u1', '2026-12-05'), 3100);
    assert.equal(getDailySpendCents(inward, outward, 'u1', '2026-12-05', 'out-1'), 2300);
});
