const express = require("express");
const router = express.Router();
const guestUserController = require("@controllers/guest-user.controller");
const guestUserValidations = require("@validators/guest-user.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const { systemAdminOnly } = require("@middleware/adminAccess");
const { validate, headers, pagination } = require("@validators/common");

router.use(headers); // Keep headers global

router.post(
  "/",
  guestUserValidations.create,
  validate,
  guestUserController.create
);
router.post(
  "/convert",
  guestUserValidations.convertGuest,
  enhancedJWTAuth,
  validate,
  guestUserController.convertGuest
);
router.get(
  "/",
  guestUserValidations.list,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  systemAdminOnly,
  validate,
  guestUserController.list
);
router.put(
  "/:id",
  guestUserValidations.update,
  enhancedJWTAuth,
  systemAdminOnly,
  validate,
  guestUserController.update
);
router.delete(
  "/:id",
  guestUserValidations.delete,
  enhancedJWTAuth,
  systemAdminOnly,
  validate,
  guestUserController.delete
);
router.get(
  "/:id",
  guestUserValidations.getOne,
  enhancedJWTAuth,
  systemAdminOnly,
  validate,
  guestUserController.getOne
);

module.exports = router;
