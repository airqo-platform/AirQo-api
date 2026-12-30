// Signing in with Google and other OAuth providers.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const {
  setGoogleAuth,
  setOAuthProvider,
  authGoogleCallback,
  authOAuth,
  authOAuthCallback,
  authGoogle,
} = require("@middleware/passport");
const rateLimiter = require("@middleware/rate-limiter");

module.exports = (router) => {
  // GOOGLE OAUTH ROUTES
  // Legacy routes kept for backward compatibility with existing frontends.
  // These must be declared before the generic /auth/:provider routes so that
  // Express matches them first (more specific → less specific).
  router.get(
    "/auth/google/callback",
    setGoogleAuth,
    authGoogleCallback,
    userController.googleCallback,
  );

  router.get("/auth/google", setGoogleAuth, authGoogle);

  // GENERIC OAUTH ROUTES (new providers)
  // These handle any future provider: /auth/linkedin, /auth/callback/linkedin, etc.
  // Placed after the specific Google routes to avoid shadowing them.
  router.get(
    "/auth/callback/:provider",
    setOAuthProvider,
    authOAuthCallback,
    userController.oauthCallback,
  );

  // Opt-in OAuth code flow: exchange the single-use code from the callback
  // redirect (started with ?response_mode=code) for the access token.
  router.post(
    "/auth/token-exchange",
    rateLimiter.login,
    userValidations.exchangeOAuthCode,
    userController.exchangeOAuthCode,
  );

  router.get("/auth/:provider", setOAuthProvider, authOAuth);
};
