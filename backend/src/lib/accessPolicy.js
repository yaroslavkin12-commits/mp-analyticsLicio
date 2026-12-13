// Главный администратор — только учётная запись владельца.
const OWNER_LOGIN = 'evgeniy';
const isOwner = req => req.user?.login === OWNER_LOGIN && req.user?.role === 'owner';
const canUseFbs = req => isOwner(req) || req.user?.fbsAccess === true;
const isAdmin = req => isOwner(req) || req.user?.role === 'admin';
const isProtected = user => user?.login === OWNER_LOGIN || user?.role === 'owner';
function userFields(req) {
  return isOwner(req)
    ? 'id, login, name, role, disabled, access_scope, fbs_access, created_at, last_login, (pass_cipher IS NOT NULL) AS password_saved'
    : 'id, login, name, role, disabled, access_scope';
}
module.exports = { OWNER_LOGIN, isOwner, isAdmin, isProtected, userFields, canUseFbs };
