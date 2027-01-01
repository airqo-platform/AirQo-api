// permissions.routes.js
const express = require("express");
const router = express.Router();
const createPermissionController = require("@controllers/permission.controller");
const permissionValidations = require("@validators/permissions.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const { systemAdminOnly } = require("@middleware/adminAccess");
const { validate, headers, pagination } = require("@validators/common");

router.use(headers); // Keep headers global

router.get(
  "/",
  permissionValidations.list,
  enhancedJWTAuth,
  pagination(), // Apply pagination here
  createPermissionController.list
);

router.post(
  "/",
  permissionValidations.create,
  enhancedJWTAuth,
  systemAdminOnly,
  createPermissionController.create
);

router.put(
  "/:permission_id",
  permissionValidations.update,
  enhancedJWTAuth,
  systemAdminOnly,
  createPermissionController.update
);

router.delete(
  "/:permission_id",
  permissionValidations.deletePermission,
  enhancedJWTAuth,
  systemAdminOnly,
  createPermissionController.delete
);

router.get(
  "/:permission_id",
  permissionValidations.getById,
  enhancedJWTAuth,
  createPermissionController.list
);

module.exports = router;
