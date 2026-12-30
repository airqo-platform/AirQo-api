// Firebase accounts.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");

module.exports = (router) => {
  router.post(
    "/firebase/lookup",
    userValidations.firebaseLookup,
    userController.lookUpFirebaseUser,
  );

  router.post(
    "/firebase/create",
    userValidations.firebaseCreate,
    userController.createFirebaseUser,
  );

  router.post(
    "/firebase/login",
    userValidations.firebaseLogin,
    userController.loginWithFirebase,
  );

  router.post(
    "/firebase/signup",
    userValidations.firebaseSignup,
    userController.signUpWithFirebase,
  );

  router.post(
    "/syncAnalyticsAndMobile",
    userValidations.syncAnalyticsAndMobile,
    userController.syncAnalyticsAndMobile,
  );

  router.post(
    "/firebase/verify",
    userValidations.firebaseVerify,
    userController.verifyFirebaseCustomToken,
  );
};
