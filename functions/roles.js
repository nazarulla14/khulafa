const ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

function isAdminRole(role) {
  return ADMIN_ROLES.has(role);
}

module.exports = { isAdminRole };
