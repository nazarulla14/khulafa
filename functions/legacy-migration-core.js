function normalizeLegacySnapshot(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Invalid legacy data snapshot.');
    }
    if (typeof data.sourceId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(data.sourceId)) {
        throw new Error('A valid source ID is required.');
    }
    if (!Array.isArray(data.branches) || !Array.isArray(data.inwardEntries) || !Array.isArray(data.outwardEntries)) {
        throw new Error('Legacy branches and inventory entries are required.');
    }
    const entryCount = data.inwardEntries.length + data.outwardEntries.length;
    if (data.branches.length > 100 || entryCount > 350
        || data.branches.length + entryCount + Math.min(data.branches.length, entryCount) + 2 > 500) {
        throw new Error('The legacy snapshot is too large to import safely.');
    }

    const branchIds = new Set();
    const branches = data.branches.map(branch => {
        if (!branch || typeof branch.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(branch.id)
            || branchIds.has(branch.id)) {
            throw new Error('The legacy snapshot contains an invalid or duplicate branch.');
        }
        if (typeof branch.name !== 'string' || !branch.name.trim() || branch.name.length > 120
            || typeof branch.code !== 'string' || !branch.code.trim() || branch.code.length > 40) {
            throw new Error('Each legacy branch needs a valid name and code.');
        }
        branchIds.add(branch.id);
        return {
            id: branch.id,
            name: branch.name.trim(),
            code: branch.code.trim(),
            address: typeof branch.address === 'string' ? branch.address.slice(0, 300) : '',
            phone: typeof branch.phone === 'string' ? branch.phone.slice(0, 40) : '',
            status: branch.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE'
        };
    });

    const normalizeEntries = (entries, type) => {
        const ids = new Set();
        return entries.map(entry => {
            if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 128
                || ids.has(entry.id)) {
                throw new Error(`The legacy ${type.toLowerCase()} entries contain an invalid or duplicate ID.`);
            }
            if (typeof entry.branchId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(entry.branchId)
                || typeof entry.date !== 'string' || !isValidDate(entry.date)
                || typeof entry.product !== 'string' || !entry.product.trim() || entry.product.length > 120) {
                throw new Error(`A legacy ${type.toLowerCase()} entry has invalid branch, date, or product data.`);
            }
            const qty = Number(entry.qty);
            const rate = Number(entry.rate);
            if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate < 0
                || !Number.isSafeInteger(Math.round(qty * rate * 100))) {
                throw new Error(`A legacy ${type.toLowerCase()} entry has an invalid quantity or rate.`);
            }
            ids.add(entry.id);
            return {
                id: entry.id,
                branchId: entry.branchId,
                date: entry.date,
                product: entry.product.trim().toUpperCase(),
                qty,
                rate,
                invoiceNo: typeof entry.invoiceNo === 'string' ? entry.invoiceNo.slice(0, 100) : '',
                note: typeof entry.note === 'string' ? entry.note.slice(0, 500) : '',
                legacyCreatedBy: typeof entry.createdBy === 'string' ? entry.createdBy.slice(0, 128) : '',
                legacyCreatedByName: typeof entry.createdByName === 'string'
                    ? entry.createdByName.slice(0, 120)
                    : '',
                createdAtMs: Number.isFinite(entry.createdAtMs)
                    && entry.createdAtMs > 0
                    && entry.createdAtMs <= Date.now() + 24 * 60 * 60 * 1000
                    ? entry.createdAtMs
                    : null
            };
        });
    };

    const inwardEntries = normalizeEntries(data.inwardEntries, 'INWARD');
    const outwardEntries = normalizeEntries(data.outwardEntries, 'OUTWARD');
    const knownBranchIds = new Set(branches.map(branch => branch.id));
    if ([...inwardEntries, ...outwardEntries].some(entry =>
        !knownBranchIds.has(entry.branchId))) {
        throw new Error('Every legacy inventory entry must reference a branch in the snapshot.');
    }

    return { sourceId: data.sourceId, branches, inwardEntries, outwardEntries };
}

function isValidDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

module.exports = { normalizeLegacySnapshot };
