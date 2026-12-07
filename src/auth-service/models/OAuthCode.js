const mongoose = require("mongoose");
const isEmpty = require("is-empty");
const crypto = require("crypto");
const constants = require("@config/constants");
const { getModelByTenant } = require("@config/database");

/**
 * OAuthCode — short-lived, single-use authorization codes for the opt-in
 * OAuth "code" response mode.
 *
 * When a client starts social sign-in with `response_mode=code`, the callback
 * redirects with `?code=<code>` instead of `#token=<jwt>`. The client then
 * exchanges the code server-side (POST /users/auth/token-exchange) for the
 * access token. Only a SHA-256 hash of the code is stored, the document is
 * deleted on first use, and a TTL index removes unused codes after expiry.
 */
const OAUTH_CODE_TTL_SECONDS = 60;

const OAuthCodeSchema = new mongoose.Schema(
  {
    code_hash: { type: String, required: true, unique: true },
    token: { type: String, required: true },
    user_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    provider: { type: String },
    // Optional PKCE binding (S256). When present, the exchange must supply
    // the matching code_verifier.
    code_challenge: { type: String },
    expires_at: { type: Date, required: true },
  },
  { timestamps: true },
);

OAuthCodeSchema.index({ expires_at: 1 }, { expireAfterSeconds: 0 });

const hashCode = (code) =>
  crypto.createHash("sha256").update(String(code)).digest("hex");

const toS256Challenge = (verifier) =>
  crypto.createHash("sha256").update(String(verifier)).digest("base64url");

OAuthCodeSchema.statics = {
  /**
   * Creates a code for the given token and returns the plaintext code.
   * The plaintext is never persisted.
   */
  async issue({ token, userId, provider, codeChallenge } = {}) {
    const code = crypto.randomBytes(32).toString("base64url");
    await this.create({
      code_hash: hashCode(code),
      token,
      user_id: userId,
      provider,
      ...(codeChallenge ? { code_challenge: codeChallenge } : {}),
      expires_at: new Date(Date.now() + OAUTH_CODE_TTL_SECONDS * 1000),
    });
    return code;
  },

  /**
   * Atomically consumes a code. Returns { success, token } on success or
   * { success: false, reason } when the code is unknown, used, expired or
   * fails PKCE verification. A code is consumed even when PKCE fails, so a
   * stolen code cannot be retried with guessed verifiers.
   */
  async consume({ code, codeVerifier } = {}) {
    if (typeof code !== "string" || code.length === 0) {
      return { success: false, reason: "invalid_code" };
    }
    const doc = await this.findOneAndDelete({
      code_hash: hashCode(code),
      expires_at: { $gt: new Date() },
    }).lean();
    if (!doc) return { success: false, reason: "invalid_code" };

    if (doc.code_challenge) {
      if (typeof codeVerifier !== "string" || codeVerifier.length === 0) {
        return { success: false, reason: "invalid_verifier" };
      }
      const expected = Buffer.from(doc.code_challenge);
      const actual = Buffer.from(toS256Challenge(codeVerifier));
      if (
        expected.length !== actual.length ||
        !crypto.timingSafeEqual(expected, actual)
      ) {
        return { success: false, reason: "invalid_verifier" };
      }
    }
    return {
      success: true,
      token: doc.token,
      userId: doc.user_id,
      provider: doc.provider,
    };
  },
};

const OAuthCodeModel = (tenant) => {
  const defaultTenant = constants.DEFAULT_TENANT || "airqo";
  const dbTenant = isEmpty(tenant) ? defaultTenant : tenant;
  try {
    return mongoose.model("oauthcodes");
  } catch (error) {
    return getModelByTenant(dbTenant, "oauthcode", OAuthCodeSchema);
  }
};

OAuthCodeModel.OAUTH_CODE_TTL_SECONDS = OAUTH_CODE_TTL_SECONDS;
OAuthCodeModel.hashCode = hashCode;
OAuthCodeModel.toS256Challenge = toS256Challenge;

module.exports = OAuthCodeModel;
