// Signing in with Google and other OAuth providers.
const userController = require("@controllers/user.controller");
const {
  setGoogleAuth,
  authGoogleCallback,
  authGoogle,
} = require("@middleware/passport");

module.exports = (router) => {
  router.get(
    "/auth/google/callback",
    setGoogleAuth,
    authGoogleCallback,
    userController.googleCallback
  );

  router.get("/auth/google", setGoogleAuth, authGoogle, userController.login);
};
