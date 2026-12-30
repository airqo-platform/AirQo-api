// Newsletter and notification subscriptions.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");

module.exports = (router) => {
  router.post(
    "/newsletter/subscribe",
    userValidations.newsletterSubscribe,
    userController.subscribeToNewsLetter,
  );

  router.post(
    "/newsletter/resubscribe",
    userValidations.newsletterResubscribe,
    userController.reSubscribeToNewsLetter,
  );

  router.post(
    "/newsletter/unsubscribe",
    userValidations.newsletterUnsubscribe,
    userController.unSubscribeFromNewsLetter,
  );

  router.post(
    "/subscribe/:type",
    userValidations.subscribeToNotifications,
    userController.subscribeToNotifications,
  );

  router.post(
    "/unsubscribe/:type",
    userValidations.unSubscribeFromNotifications,
    userController.unSubscribeFromNotifications,
  );

  router.post(
    "/notification-status/:type",
    userValidations.notificationStatus,
    userController.checkNotificationStatus,
  );
};
