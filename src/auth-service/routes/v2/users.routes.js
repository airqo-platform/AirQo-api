// users.routes.js
const express = require("express");
const router = express.Router();
const { headers } = require("@validators/common");
const registerFeatures = require("@routes/register-features");

router.use(headers);

// The endpoints live in ./users, one file per feature. Each name is also the
// feature's folder in the API docs. Keep "users" last: its /:user_id routes
// would catch single-word paths of the other features.
registerFeatures(router, {
  "sign-in": require("@routes/v2/users/sign-in.routes"),
  "social-sign-in": require("@routes/v2/users/social-sign-in.routes"),
  "sign-up": require("@routes/v2/users/sign-up.routes"),
  passwords: require("@routes/v2/users/passwords.routes"),
  "user-permissions": require("@routes/v2/users/user-permissions.routes"),
  sessions: require("@routes/v2/users/sessions.routes"),
  "account-deletion": require("@routes/v2/users/account-deletion.routes"),
  feedback: require("@routes/v2/users/feedback.routes"),
  subscriptions: require("@routes/v2/users/subscriptions.routes"),
  firebase: require("@routes/v2/users/firebase.routes"),
  "user-reports": require("@routes/v2/users/user-reports.routes"),
  users: require("@routes/v2/users/users.routes"),
});

router.use("*", (req, res) => {
  res.status(404).json({
    success: false,
    message: "user route endpoint not found",
  });
});

module.exports = router;
