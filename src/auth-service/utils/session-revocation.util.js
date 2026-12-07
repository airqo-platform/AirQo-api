// session-revocation.util.js
// Session revocation for login JWTs.
//
// Login JWTs are stateless, so a leaked token stays usable until it expires
// (and can be refreshed long after). Revocation works per user: setting
// User.sessionsRevokedAt rejects every token for that user issued before that
// moment, including tokens refreshed from them. Tokens issued afterwards
// (a fresh login, or the replacement token handed back on revoke) still work.
//
// Users without sessionsRevokedAt are never affected, so existing sessions
// keep working until someone revokes them.

/**
 * Whether a decoded JWT was issued before the user's sessions were revoked.
 *
 * @param {object} decoded - verified JWT payload
 * @param {object} user    - user document (lean or hydrated)
 * @returns {boolean}
 */
const isTokenRevoked = (decoded, user) => {
  const revokedAt = user && user.sessionsRevokedAt;
  if (!revokedAt) return false;

  const revokedAtMs = new Date(revokedAt).getTime();
  if (!Number.isFinite(revokedAtMs)) return false;

  // A token without an issue time can't be shown to postdate the revocation.
  const issuedAt = decoded && decoded.iat;
  if (!Number.isFinite(issuedAt)) return true;

  // iat has one-second precision, so a token issued in the revocation's own
  // second can't be ordered against it: treat it as revoked. A replacement
  // token handed back on revoke survives because that revocation is stored
  // one second early (see revokedAtKeepingNewTokens).
  return issuedAt <= Math.floor(revokedAtMs / 1000);
};

/**
 * Revocation time to store when a replacement token is issued right after:
 * one second in the past, so the replacement (issued this second) stays valid
 * while every token from earlier seconds is revoked.
 */
const revokedAtKeepingNewTokens = (now = Date.now()) => new Date(now - 1000);

/** Reads an optional boolean flag sent as a JSON boolean or string. */
const readFlag = (value) => value === true || value === "true";

const REVOKED_SESSION_MESSAGE =
  "Your session has been revoked. Please log in again.";

module.exports = {
  isTokenRevoked,
  readFlag,
  revokedAtKeepingNewTokens,
  REVOKED_SESSION_MESSAGE,
};
