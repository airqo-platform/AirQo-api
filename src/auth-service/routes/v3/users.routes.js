// users.routes.js
const express = require("express");
const router = express.Router();
const userValidations = require("@validators/users.validators");
const { headers } = require("@validators/common");
const registerFeatures = require("@routes/register-features");

router.use(headers);
router.use(userValidations.pagination);

// The endpoints live in ./users, one file per feature. Each name is also the
// feature's folder in the API docs. Keep "users" last: its /:user_id routes
// would catch single-word paths of the other features.
registerFeatures(router, {
  "sign-in": require("@routes/v3/users/sign-in.routes"),
  "social-sign-in": require("@routes/v3/users/social-sign-in.routes"),
  "sign-up": require("@routes/v3/users/sign-up.routes"),
  passwords: require("@routes/v3/users/passwords.routes"),
  "user-permissions": require("@routes/v3/users/user-permissions.routes"),
  sessions: require("@routes/v3/users/sessions.routes"),
  "account-deletion": require("@routes/v3/users/account-deletion.routes"),
  feedback: require("@routes/v3/users/feedback.routes"),
  subscriptions: require("@routes/v3/users/subscriptions.routes"),
  firebase: require("@routes/v3/users/firebase.routes"),
  "user-reports": require("@routes/v3/users/user-reports.routes"),
  users: require("@routes/v3/users/users.routes"),
});

router.use("*", (req, res) => {
  res.status(404).json({
    success: false,
    message: "user route endpoint not found",
  });
});

module.exports = router;
