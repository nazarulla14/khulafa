function normalizeInventoryMutation(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Invalid inventory request.');
    }

    const operation = data.operation;
    const type = data.type;
    if (!['create', 'update', 'delete'].includes(operation)) {
        throw new Error('Unsupported inventory operation.');
    }
    if (!['INWARD', 'OUTWARD'].includes(type)) {
        throw new Error('Unsupported inventory entry type.');
    }

    const normalized = { operation, type };
    if (operation !== 'create') {
        if (typeof data.id !== 'string' || !data.id.trim() || data.id.includes('/')) {
            throw new Error('A valid entry ID is required.');
        }
        normalized.id = data.id.trim();
    }

    if (operation === 'delete') return normalized;

    if (operation === 'create') {
        if (typeof data.branchId !== 'string' || !data.branchId.trim() || data.branchId.includes('/')) {
            throw new Error('A valid branch is required.');
        }
        normalized.branchId = data.branchId.trim();
        if (typeof data.date !== 'string' || !isValidDate(data.date)) {
            throw new Error('A valid entry date is required.');
        }
        normalized.date = data.date;
    }

    if (typeof data.product !== 'string' || !data.product.trim() || data.product.trim().length > 120) {
        throw new Error('Enter a valid product name.');
    }
    const qty = Number(data.qty);
    const rate = Number(data.rate);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate <= 0
        || !Number.isSafeInteger(Math.round(qty * rate * 100))) {
        throw new Error('Quantity and rate must be positive numbers.');
    }

    normalized.product = data.product.trim().toUpperCase();
    normalized.qty = qty;
    normalized.rate = rate;

    if (operation === 'create' && type === 'INWARD') {
        const invoiceNo = typeof data.invoiceNo === 'string' ? data.invoiceNo.trim() : '';
        if (invoiceNo.length > 100) throw new Error('Invoice number is too long.');
        normalized.invoiceNo = invoiceNo;
    }
    if (operation === 'create' && type === 'OUTWARD') {
        const note = typeof data.note === 'string' ? data.note.trim() : '';
        if (note.length > 500) throw new Error('Note is too long.');
        normalized.note = note;
    }
    if (operation === 'update') {
        const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
        if (!reason || reason.length > 500) throw new Error('Enter a reason for editing this entry.');
        normalized.reason = reason;
    }

    return normalized;
}

function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function getProductBalance(inwardEntries, outwardEntries, product, excludeId) {
    const normalizedProduct = String(product).trim().toUpperCase();
    const sum = entries => entries.reduce((total, entry) => {
        if (entry.id === excludeId || String(entry.product).trim().toUpperCase() !== normalizedProduct) {
            return total;
        }
        return total + Number(entry.qty || 0);
    }, 0);
    return Number((sum(inwardEntries) - sum(outwardEntries)).toFixed(2));
}

function getDailySpendCents(inwardEntries, outwardEntries, userId, date, excludeId) {
    const sum = entries => entries.reduce((total, entry) => {
        if (entry.id === excludeId || entry.createdBy !== userId || entry.date !== date) return total;
        return total + Math.round(Number(entry.qty || 0) * Number(entry.rate || 0) * 100);
    }, 0);
    return sum(inwardEntries) + sum(outwardEntries);
}

module.exports = {
    getDailySpendCents,
    getProductBalance,
    normalizeInventoryMutation
};
