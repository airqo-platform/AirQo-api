// Deleting your own account, confirmed by email.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");

module.exports = (router) => {
  router.get(
    "/deleteMobileUserData/:userId/:token",
    userValidations.deleteMobileUserData,
    userController.deleteMobileUserData
  );
};
