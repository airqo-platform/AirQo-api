// Feedback, its handling by staff, and its webhooks.
const userController = require("@controllers/user.controller");

module.exports = (router) => {
  // Decommissioned — responds 410 Gone. Use POST /feedback/submit.
  router.post("/feedback", userController.sendFeedback);
};
