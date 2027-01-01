// checklist.routes.js
const express = require("express");
const router = express.Router();
const createChecklistController = require("@controllers/checklist.controller");
const checklistValidations = require("@validators/checklist.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const { requireOwnRecords } = require("@middleware/user-access");
const { validate, headers, pagination } = require("@validators/common");

router.use(headers); // Keep headers global

router.post(
  "/upsert",
  enhancedJWTAuth,
  checklistValidations.upsert,
  requireOwnRecords(),
  createChecklistController.upsert
);

router.put(
  "/:user_id",
  enhancedJWTAuth,
  checklistValidations.update,
  requireOwnRecords(),
  createChecklistController.update
);

router.post(
  "/",
  enhancedJWTAuth,
  checklistValidations.create,
  requireOwnRecords(),
  createChecklistController.create
);

router.get(
  "/",
  enhancedJWTAuth,
  pagination(), // Apply pagination here
  checklistValidations.list,
  requireOwnRecords(),
  createChecklistController.list
);

router.delete(
  "/:user_id",
  // No pagination for DELETE
  enhancedJWTAuth,
  checklistValidations.deleteChecklist,
  requireOwnRecords(),
  createChecklistController.delete
);

router.get(
  "/:user_id",
  enhancedJWTAuth,
  checklistValidations.getChecklistByUserId,
  requireOwnRecords(),
  createChecklistController.list
);

module.exports = router;
