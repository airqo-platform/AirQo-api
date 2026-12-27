const passport = require("passport");
const LocalStrategy = require("passport-local");
const userUtil = require("@utils/user.util");
const { AbstractTokenFactory } = require("@services/atf.service");
const {
  isTokenRevoked,
  REVOKED_SESSION_MESSAGE,
} = require("@utils/session-revocation.util");
const httpStatus = require("http-status");
const Validator = require("validator");
const UserModel = require("@models/User");
const AccessTokenModel = require("@models/AccessToken");
const ClientModel = require("@models/Client");
const constants = require("@config/constants");
const PermissionModel = require("@models/Permission");
const { mailer, stringify, winstonLogger } = require("@utils/common");
const { Strategy: JwtStrategy, ExtractJwt } = require("passport-jwt");
const AuthTokenStrategy = require("passport-auth-token");
const jwt = require("jsonwebtoken");
const analyticsService = require("@services/analytics.service");
const {
  logObject,
  logText,
  logElement,
  HttpError,
  extractErrorsFromRequest,
} = require("@utils/shared");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- passport-middleware`,
);
const { configureStrategies } = require("@config/passport-strategies");
const bcrypt = require("bcrypt");

const INVALID_CREDENTIALS_MESSAGE = "incorrect username or password";
// Compared against when no usable hash exists, so a missing account costs
// the same bcrypt work as a wrong password.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  "airqo-login-timing-equaliser",
  constants.SALT_ROUNDS || 10,
);

const verifyLocalCredentials = (user, password) => {
  const candidate = typeof password === "string" ? password : "";
  const hasUsableHash =
    !!user && typeof user.password === "string" && user.password.length > 0;
  try {
    if (!hasUsableHash) {
      bcrypt.compareSync(candidate, DUMMY_PASSWORD_HASH);
      return false;
    }
    return user.authenticateUser(candidate) === true;
  } catch (error) {
    return false;
  }
};

// --- Token Lifecycle Configuration ---
const TOKEN_LIFE_SECONDS = constants.JWT_EXPIRES_IN_SECONDS;
const REFRESH_WINDOW_SECONDS = constants.JWT_REFRESH_WINDOW_SECONDS;
const GRACE_PERIOD_SECONDS = constants.JWT_GRACE_PERIOD_SECONDS;
const REFRESH_MAX_AGE_SECONDS = constants.JWT_REFRESH_MAX_AGE_SECONDS;

const setLocalOptions = (req, res, next) => {
  try {
    const rawUserName = req.body && req.body.userName;
    const userName =
      typeof rawUserName === "string" ? rawUserName.trim() : rawUserName;
    if (typeof userName === "string") {
      req.body.userName = userName;
    }

    if (
      !userName ||
      typeof userName !== "string" ||
      Validator.isEmpty(userName)
    ) {
      throw new HttpError(
        "the userName field is missing or empty",
        httpStatus.BAD_REQUEST,
      );
    }

    const authenticationFields = {};
    if (Validator.isEmail(userName)) {
      authenticationFields.usernameField = "email";
      authenticationFields.passwordField = "password";
    } else {
      authenticationFields.usernameField = "userName";
      authenticationFields.passwordField = "password";
    }

    return {
      success: true,
      message: "all the auth fields have been set",
      authenticationFields,
    };
  } catch (error) {
    if (error instanceof HttpError) {
      return next(error);
    }
    logger.error(`Error in setLocalOptions: ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

const authenticateWithEmailOptions = {
  usernameField: "email",
  passwordField: "password",
};

const authenticateWithUsernameOptions = {
  usernameField: "userName",
  passwordField: "password",
};

const jwtOpts = {
  jwtFromRequest: ExtractJwt.fromAuthHeaderWithScheme("jwt"),
  secretOrKey: constants.JWT_SECRET,
};

const useLocalStrategy = (tenant, req, res, next) => {
  try {
    const localOptions = setLocalOptions(req, res, next);
    logObject("the localOptions", localOptions);

    if (!localOptions) {
      return;
    }

    if (localOptions.success === true) {
      logText("success state is true");
      const { usernameField } = localOptions.authenticationFields;
      logElement("the username field", usernameField);
      if (usernameField === "email") {
        req.body.email = String(req.body.userName).trim();
        logText("we are using email");
        return useEmailWithLocalStrategy(tenant, req, res, next);
      } else if (usernameField === "userName") {
        logText("we are using username");
        req.body.userName = String(req.body.userName).trim();
        return useUsernameWithLocalStrategy(tenant, req, res, next);
      }
    }
  } catch (error) {
    logger.error(`Critical error in useLocalStrategy: ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

const useEmailWithLocalStrategy = (tenant, req, res, next) =>
  new LocalStrategy(
    authenticateWithEmailOptions,
    async (email, password, done) => {
      try {
        const service = req.headers["service"];
        const user = await UserModel(tenant.toLowerCase())
          .findOne({ email })
          .exec();
        req.auth = {};
        // Unknown accounts, accounts without a password (social-only) and
        // wrong passwords all get the same status, message and comparable
        // timing so the login endpoint cannot be used to discover accounts.
        if (!verifyLocalCredentials(user, password)) {
          req.auth.success = false;
          req.auth.message = INVALID_CREDENTIALS_MESSAGE;
          req.auth.status = httpStatus.BAD_REQUEST;
          next(new HttpError(INVALID_CREDENTIALS_MESSAGE, httpStatus.BAD_REQUEST));
          return;
        }

        const verificationResult = userUtil._handleVerification(user);
        if (!verificationResult.shouldProceed) {
          try {
            if (verificationResult.requiresV3Reminder) {
              await userUtil.verificationReminder(
                { tenant: tenant.toLowerCase(), email: user.email },
                next,
              );
            } else if (verificationResult.requiresV4Reminder) {
              await userUtil.mobileVerificationReminder(
                { tenant: tenant.toLowerCase(), email: user.email },
                next,
              );
            }
          } catch (error) {
            logger.error(`🐛🐛 Internal Server Error --- ${stringify(error)}`);
          }
          const notVerifiedError = new HttpError(
            verificationResult.message,
            httpStatus.FORBIDDEN,
          );
          notVerifiedError.errorCode = verificationResult.errorCode;
          next(notVerifiedError);
          return;
        }
        req.auth.success = true;
        req.auth.message = "successful login";
        req.auth.status = httpStatus.OK;

        if (user && user.email !== user.email.toLowerCase()) {
          try {
            const conflictUser = await UserModel(tenant.toLowerCase()).findOne({
              email: user.email.toLowerCase(),
              _id: { $ne: user._id },
            });
            if (!conflictUser) {
              await UserModel(tenant.toLowerCase()).findByIdAndUpdate(
                user._id,
                { email: user.email.toLowerCase() },
                { new: true },
              );
            }
          } catch (error) {
            logger.warn(
              `Could not migrate email case for user ${user._id}: ${error.message}`,
            );
          }
        }

        (async () => {
          try {
            const DEFAULT_PERMISSIONS = constants.DEFAULTS.DEFAULT_USER;
            const existingPermissions = await PermissionModel(
              tenant.toLowerCase(),
            )
              .find({ permission: { $in: DEFAULT_PERMISSIONS } })
              .select("_id")
              .lean();
            if (existingPermissions.length > 0) {
              const permissionIds = existingPermissions.map((p) => p._id);
              await UserModel(tenant.toLowerCase()).findByIdAndUpdate(
                user._id,
                { $addToSet: { permissions: { $each: permissionIds } } },
              );
            }
          } catch (permError) {
            logger.error(
              `Error updating default permissions for user ${user.email}: ${permError.message}`,
            );
          }
        })();

        try {
          const shouldAutoVerify =
            verificationResult.shouldProceed &&
            user.verified !== true &&
            user.analyticsVersion !== 3 &&
            user.analyticsVersion !== 4;
          const updatePayload = userUtil._constructLoginUpdate(user, null, {
            autoVerify: shouldAutoVerify,
          });
          await UserModel(tenant.toLowerCase())
            .findOneAndUpdate({ _id: user._id }, updatePayload, {
              new: true,
              upsert: false,
              runValidators: true,
            })
            .then(() => {})
            .catch((error) => {
              logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
            });
        } catch (error) {
          logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
        }

        await userUtil.ensureDefaultAirqoRole(user, tenant.toLowerCase());
        winstonLogger.info(
          `successful login through ${service ? service : "unknown"} service`,
          {
            username: user.userName,
            email: user.email,
            service: service ? service : "none",
          },
        );
        return done(null, user);
      } catch (e) {
        req.auth = {};
        req.auth.success = false;
        req.auth.message = "Server Error";
        req.auth.error = e.message;
        req.auth.status = httpStatus.INTERNAL_SERVER_ERROR;
        next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
        return;
      }
    },
  );

const useUsernameWithLocalStrategy = (tenant, req, res, next) =>
  new LocalStrategy(
    authenticateWithUsernameOptions,
    async (userName, password, done) => {
      try {
        const service = req.headers["service"];
        logObject("Service", service);
        const user = await UserModel(tenant.toLowerCase())
          .findOne({ userName })
          .exec();
        req.auth = {};
        // Unknown accounts, accounts without a password (social-only) and
        // wrong passwords all get the same status, message and comparable
        // timing so the login endpoint cannot be used to discover accounts.
        if (!verifyLocalCredentials(user, password)) {
          req.auth.success = false;
          req.auth.message = INVALID_CREDENTIALS_MESSAGE;
          req.auth.status = httpStatus.BAD_REQUEST;
          next(new HttpError(INVALID_CREDENTIALS_MESSAGE, httpStatus.BAD_REQUEST));
          return;
        }

        const verificationResult = userUtil._handleVerification(user);
        if (!verificationResult.shouldProceed) {
          try {
            if (verificationResult.requiresV3Reminder) {
              await userUtil.verificationReminder(
                { tenant: tenant.toLowerCase(), email: user.email },
                next,
              );
            } else if (verificationResult.requiresV4Reminder) {
              await userUtil.mobileVerificationReminder(
                { tenant: tenant.toLowerCase(), email: user.email },
                next,
              );
            }
          } catch (error) {
            logger.error(`🐛🐛 Internal Server Error --- ${stringify(error)}`);
          }
          const notVerifiedError = new HttpError(
            verificationResult.message,
            httpStatus.FORBIDDEN,
          );
          notVerifiedError.errorCode = verificationResult.errorCode;
          next(notVerifiedError);
          return;
        }
        req.auth.success = true;
        req.auth.message = "successful login";

        if (user && user.email !== user.email.toLowerCase()) {
          try {
            const conflictUser = await UserModel(tenant.toLowerCase()).findOne({
              email: user.email.toLowerCase(),
              _id: { $ne: user._id },
            });
            if (!conflictUser) {
              await UserModel(tenant.toLowerCase()).findByIdAndUpdate(
                user._id,
                { email: user.email.toLowerCase() },
                { new: true },
              );
            }
          } catch (error) {
            logger.warn(
              `Could not migrate email case for user ${user._id}: ${error.message}`,
            );
          }
        }

        (async () => {
          try {
            const DEFAULT_PERMISSIONS = constants.DEFAULTS.DEFAULT_USER;
            const existingPermissions = await PermissionModel(
              tenant.toLowerCase(),
            )
              .find({ permission: { $in: DEFAULT_PERMISSIONS } })
              .select("_id")
              .lean();
            if (existingPermissions.length > 0) {
              const permissionIds = existingPermissions.map((p) => p._id);
              await UserModel(tenant.toLowerCase()).findByIdAndUpdate(
                user._id,
                { $addToSet: { permissions: { $each: permissionIds } } },
              );
            }
          } catch (permError) {
            logger.error(
              `Error updating default permissions for user ${user.email}: ${permError.message}`,
            );
          }
        })();

        try {
          const shouldAutoVerify =
            verificationResult.shouldProceed &&
            user.verified !== true &&
            user.analyticsVersion !== 3 &&
            user.analyticsVersion !== 4;
          const updatePayload = userUtil._constructLoginUpdate(user, null, {
            autoVerify: shouldAutoVerify,
          });
          await UserModel(tenant.toLowerCase())
            .findOneAndUpdate({ _id: user._id }, updatePayload, {
              new: true,
              upsert: false,
              runValidators: true,
            })
            .then(() => {})
            .catch((error) => {
              logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
            });
        } catch (error) {
          logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
        }

        await userUtil.ensureDefaultAirqoRole(user, tenant.toLowerCase());
        winstonLogger.info(
          `successful login through ${service ? service : "unknown"} service`,
          {
            username: user.userName,
            email: user.email,
            service: service ? service : "unknown",
          },
        );
        return done(null, user);
      } catch (e) {
        req.auth = {};
        req.auth.success = false;
        req.auth.message = "Internal Server Error";
        req.auth.error = e.message;
        req.auth.status = httpStatus.INTERNAL_SERVER_ERROR;
        next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
        return;
      }
    },
  );

const specificRoutes = [
  {
    uri: ["/api/v2/devices/events"],
    service: "events-registry",
    action: "Events API Access via Query Token",
    description:
      "Blocks JWT for events endpoint - uses query token authentication",
  },
  {
    uri: [
      "/api/v2/devices/measurements",
      "/api/v2/devices/measurements/sites",
      "/api/v2/devices/measurements/devices",
      "/api/v2/devices/measurements/cohorts",
      "/api/v2/devices/measurements/grids",
    ],
    service: "events-registry",
    action: "Measurements API Access via Query Token",
    description:
      "Blocks JWT for all measurements endpoints - uses query token authentication",
  },
  {
    uri: ["/api/v2/devices/readings"],
    service: "events-registry",
    action: "Readings API Access via Query Token",
    description:
      "Blocks JWT for readings endpoint - uses query token authentication",
  },
  {
    uri: ["/api/v2/analytics/raw-data", "/api/v3/public/analytics/raw-data"],
    service: "analytics",
    action: "Raw Data API Access via Query Token",
    description:
      "Blocks JWT for raw data endpoints - uses query token authentication",
  },
  {
    uri: [
      "/api/v2/analytics/data-download",
      "/api/v3/public/analytics/data-download",
    ],
    service: "analytics",
    action: "Data Download API Access via Query Token",
    description:
      "Blocks JWT for data download endpoints - uses query token authentication",
  },
  {
    uri: [
      "/api/v2/analytics/data-export",
      "/api/v3/public/analytics/data-export",
    ],
    service: "analytics",
    action: "Data Export API Access via Query Token",
    description:
      "Blocks JWT for data export endpoints - uses query token authentication",
  },
  {
    uri: [
      "/api/v2/analytics/forecasts/hourly",
      "/api/v2/analytics/forecasts/daily",
      "/api/v3/public/analytics/forecasts/hourly",
      "/api/v3/public/analytics/forecasts/daily",
    ],
    service: "analytics",
    action: "Forecast API Access via Query Token",
    description:
      "Blocks JWT for forecast endpoints - uses query token authentication",
  },
  {
    uri: [
      "/api/v2/devices/measurements/heatmaps",
      "/api/v2/analytics/heatmaps",
    ],
    service: "analytics",
    action: "Heatmap API Access via Query Token",
    description:
      "Blocks JWT for heatmap endpoints - uses query token authentication",
  },
  {
    uri: ["/api/v1/devices"],
    service: "device-registry",
    action: "Deprecated API Version - Query Token Required",
    description: "Blocks JWT for deprecated v1 devices endpoint",
  },
  {
    uri: [
      "/api/v2/metadata/sites",
      "/api/v2/metadata/devices",
      "/api/v2/metadata/grids",
    ],
    service: "metadata",
    action: "Public Metadata API Access via Query Token",
    description:
      "Blocks JWT for public metadata endpoints - uses query token authentication",
  },
];

const routesWithService = [
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/sites"],
    service: "site-registry",
    action: "Site Creation",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/sites"],
    service: "site-registry",
    action: "View Sites",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/sites"],
    service: "site-registry",
    action: "Site Update",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/sites"],
    service: "site-registry",
    action: "Site Deletion",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices?"],
    service: "device-registry",
    action: "Device Deletion",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/soft?"],
    service: "device-registry",
    action: "Device SOFT Deletion",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices?"],
    service: "device-registry",
    action: "Device Update",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/soft?"],
    service: "device-registry",
    action: "Device SOFT Update",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices?"],
    service: "device-registry",
    action: "View Devices",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices?"],
    service: "device-registry",
    action: "Device Creation",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/soft?"],
    service: "device-registry",
    action: "Device SOFT Creation",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/cohorts"],
    service: "cohort-registry",
    action: "View Cohorts",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/cohorts"],
    service: "cohort-registry",
    action: "Create Cohorts",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/cohorts"],
    service: "cohort-registry",
    action: "Update Cohort",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/cohorts"],
    service: "cohort-registry",
    action: "Delete Cohort",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/grids"],
    service: "grid-registry",
    action: "View Grids",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/grids"],
    service: "grid-registry",
    action: "Update Grid",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/grids"],
    service: "grid-registry",
    action: "Delete Grid",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/grids"],
    service: "grid-registry",
    action: "Create Grid",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/airqlouds"],
    service: "airqloud-registry",
    action: "View AirQlouds",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/airqlouds"],
    service: "airqloud-registry",
    action: "AirQloud Creation",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/airqlouds"],
    service: "airqloud-registry",
    action: "AirQloud Update",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/airqlouds"],
    service: "airqloud-registry",
    action: "AirQloud Deletion",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/activities/maintain"],
    service: "device-maintenance",
    action: "Maintain Device",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/activities/recall"],
    service: "device-recall",
    action: "Recall Device",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/activities/deploy"],
    service: "device-deployment",
    action: "Deploy Device",
  },
  {
    method: "POST",
    uriIncludes: ["api/v2/users", "api/v1/users"],
    service: "auth",
    action: "Create User",
  },
  {
    method: "GET",
    uriIncludes: ["api/v2/users", "api/v1/users"],
    service: "auth",
    action: "View Users",
  },
  {
    method: "PUT",
    uriIncludes: ["api/v2/users", "api/v1/users"],
    service: "auth",
    action: "Update User",
  },
  {
    method: "DELETE",
    uriIncludes: ["api/v2/users", "api/v1/users"],
    service: "auth",
    action: "Delete User",
  },
  {
    method: "POST",
    uriIncludes: [
      "api/v1/incentives/transactions/accounts/payments",
      "api/v2/incentives/transactions/accounts/payments",
    ],
    service: "incentives",
    action: "Add Money to Organizational Account",
  },
  {
    method: "POST",
    uriIncludes: [
      "api/v1/incentives/transactions/hosts",
      "api/v2/incentives/transactions/hosts",
    ],
    service: "incentives",
    action: "Send Money to Host",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v1/calibrate", "/api/v2/calibrate"],
    service: "calibrate",
    action: "calibrate device",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v1/locate", "/api/v2/locate"],
    service: "locate",
    action: "Identify Suitable Device Locations",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v1/predict-faults", "/api/v2/predict-faults"],
    service: "fault-detection",
    action: "Detect Faults",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/data"],
    service: "data-mgt",
    action: "Retrieve Data",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/data-proxy"],
    service: "data-proxy",
    action: "Retrieve Data",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/analytics/dashboard/sites"],
    service: "analytics",
    action: "Retrieve Sites on Analytics Page",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/analytics/dashboard/historical/daily-averages"],
    service: "analytics",
    action: "Retrieve Daily Averages on Analytics Page",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/analytics/dashboard/exceedances-devices"],
    service: "analytics",
    action: "Retrieve Exceedances on Analytics Page",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/kya/lessons/users"],
    service: "kya",
    action: "Retrieve KYA lessons",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/kya/lessons/users"],
    service: "kya",
    action: "Create KYA lesson",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/kya/lessons/users"],
    service: "kya",
    action: "Update KYA lesson",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/kya/lessons/users"],
    service: "kya",
    action: "Delete KYA lesson",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/devices/kya/quizzes/users"],
    service: "kya",
    action: "Retrieve KYA quizzes",
  },
  {
    method: "POST",
    uriIncludes: ["/api/v2/devices/kya/quizzes"],
    service: "kya",
    action: "Create KYA quizzes",
  },
  {
    method: "PUT",
    uriIncludes: ["/api/v2/devices/kya/quizzes"],
    service: "kya",
    action: "Update KYA quiz",
  },
  {
    method: "DELETE",
    uriIncludes: ["/api/v2/devices/kya/quizzes"],
    service: "kya",
    action: "Delete KYA quiz",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/view/mobile-app/version-info"],
    service: "mobile-version",
    action: "View Mobile App Information",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/predict/daily-forecast"],
    service: "predict",
    action: "Retrieve Daily Forecasts",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/predict/hourly-forecast"],
    service: "predict",
    action: "Retrieve Hourly Forecasts",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/predict/heatmap"],
    service: "predict",
    action: "Retrieve Heatmap",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/monitor"],
    service: "monitor",
    action: "Retrieve Network Statistics Data",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/meta-data"],
    service: "meta-data",
    action: "Retrieve Metadata",
  },
  {
    method: "GET",
    uriIncludes: ["/api/v2/network-uptime"],
    service: "network-uptime",
    action: "Retrieve Network Uptime Data",
  },
];

function matchesRoute(requestUri, routeUris) {
  if (!requestUri) return false;
  const cleanUri = requestUri.split("?")[0];
  return routeUris.some((routeUri) => {
    if (cleanUri === routeUri) return true;
    if (cleanUri.startsWith(routeUri)) {
      const nextChar = cleanUri[routeUri.length];
      return !nextChar || nextChar === "/" || nextChar === "?";
    }
    return false;
  });
}

const useJWTStrategy = (tenant, req, res, next) =>
  new JwtStrategy(jwtOpts, async (payload, done) => {
    try {
      logObject("req.headers[x-original-uri]", req.headers["x-original-uri"]);
      logObject(
        "req.headers[x-original-method]",
        req.headers["x-original-method"],
      );
      logObject("req.headers['x-host-name']", req.headers["x-host-name"]);
      logObject("req.headers['x-client-ip']", req.headers["x-client-ip"]);
      logObject(
        "req.headers['x-client-original-ip']",
        req.headers["x-client-original-ip"],
      );

      const clientIp = req.headers["x-client-ip"];
      const hostName = req.headers["x-host-name"];
      const endpoint = req.headers["x-original-uri"];
      const clientOriginalIp = req.headers["x-client-original-ip"];
      const requestBody = req.body;
      logObject("Request Body", requestBody);

      let service = req.headers["service"] || "unknown";
      let userAction = "unknown";

      for (const route of specificRoutes) {
        if (matchesRoute(endpoint, route.uri)) {
          service = route.service;
          userAction = route.action;
          return done(null, false, {
            message: "This endpoint requires query token authentication",
            service: service,
            action: userAction,
          });
        }
      }

      const user = await UserModel(tenant.toLowerCase())
        .findOne({ _id: payload._id })
        .exec();

      if (!user) {
        return done(null, false);
      }

      if (isTokenRevoked(payload, user)) {
        return done(null, false, { message: REVOKED_SESSION_MESSAGE });
      }

      routesWithService.forEach(async (route) => {
        const uri = req.headers["x-original-uri"];
        const method = req.headers["x-original-method"];
        if (
          method &&
          route.method === method &&
          uri &&
          (!route.uriEndsWith ||
            route.uriEndsWith.some((suffix) => uri.endsWith(suffix))) &&
          (!route.uriIncludes ||
            route.uriIncludes.some((substring) => uri.includes(substring)))
        ) {
          service = route.service;
          userAction = route.action;
          logObject("Service", service);
          if (["device-deployment", "device-recall"].includes(service)) {
            try {
              const emailResponse = await mailer.siteActivity(
                {
                  email: user.email,
                  firstName: user.firstName,
                  lastName: user.lastName,
                  siteActivityDetails: {
                    service,
                    userAction,
                    actor: user.email,
                  },
                },
                next,
              );
              if (emailResponse && emailResponse.success === false) {
                logger.error(
                  `🐛🐛 Internal Server Error -- ${stringify(emailResponse)}`,
                );
              }
            } catch (error) {
              logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
            }
          }
        }
      });

      try {
        const updatePayload = userUtil._constructLoginUpdate(user, null, {
          autoVerify: false,
        });
        await UserModel(tenant.toLowerCase())
          .findOneAndUpdate({ _id: user._id }, updatePayload, {
            new: true,
            upsert: false,
            runValidators: true,
          })
          .then(() => {})
          .catch((error) => {
            logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
          });
      } catch (error) {
        logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
      }

      await userUtil.ensureDefaultAirqoRole(user, tenant.toLowerCase());

      winstonLogger.info(userAction, {
        username: user.userName,
        email: user.email,
        service: service ? service : "unknown",
        clientIp: clientIp ? clientIp : "unknown",
        hostName: hostName ? hostName : "unknown",
        endpoint: endpoint ? endpoint : "unknown",
        clientOriginalIp: clientOriginalIp ? clientOriginalIp : "unknown",
      });

      return done(null, user);
    } catch (e) {
      logger.error(`🐛🐛 Internal Server Error -- ${stringify(e)}`);
      return done(e, false);
    }
  });

const useAuthTokenStrategy = (tenant, req, res, next) =>
  new AuthTokenStrategy(async function (token, done) {
    const service = req.headers["service"];
    logObject("Service", service);

    await AccessTokenModel(tenant.toLowerCase()).findOne(
      { id: token },
      function (error, accessToken) {
        if (error) {
          return done(error);
        }

        if (!accessToken) {
          return done(null, false);
        }

        // Validate token expiry against current time.
        // The previous token.isValid(accessToken) call was incorrect —
        // token is a raw string and has no isValid method. Check the
        // expires field on the accessToken document instead.
        const expiryDate = accessToken.expires || accessToken.expiresAt || null;
        if (!expiryDate || new Date(expiryDate) <= new Date()) {
          return done(null, false);
        }

        const proceedWithUserLookup = () => {
          UserModel(tenant.toLowerCase()).findOne(
            { id: accessToken.user_id },
            function (error, user) {
              if (error) {
                return done(error);
              }

              if (!user) {
                return done(null, false);
              }

              winstonLogger.info(
                `successful login through ${
                  service ? service : "unknown"
                } service`,
                {
                  username: user.userName,
                  email: user.email,
                  service: service ? service : "unknown",
                },
              );
              return done(null, user);
            },
          );
        };

        // If the client has opted into client-secret enforcement, validate the
        // X-Client-Secret header before allowing the request through.
        // This is user-triggered and opt-in — clients where requireClientSecret
        // is false (the default) are completely unaffected.
        if (!accessToken.client_id) {
          return proceedWithUserLookup();
        }

        ClientModel(tenant.toLowerCase()).findOne(
          { _id: accessToken.client_id },
          function (error, client) {
            if (error) {
              return done(error);
            }

            // Fail closed: if the token references a client that no longer exists,
            // reject the request rather than silently proceeding.
            if (!client) {
              return done(null, false);
            }

            if (client.requireClientSecret === true) {
              const providedSecret = req.headers["x-client-secret"];
              if (!providedSecret || providedSecret !== client.client_secret) {
                return done(null, false);
              }
            }

            return proceedWithUserLookup();
          },
        );
      },
    );
  });

// ============================================
// STRATEGY SETUP FUNCTIONS
// ============================================

const setLocalStrategy = (tenant, req, res, next) => {
  const strategy = useLocalStrategy(tenant, req, res, next);
  if (strategy) {
    passport.use("user-local", strategy);
  }
};

/**
 * Configures all OAuth strategies (Google, and future providers) via the
 * centralized passport-strategies config. Replaces the old setGoogleStrategy.
 */
const setOAuthStrategies = (tenant) => {
  configureStrategies(passport, tenant);
};

const setJWTStrategy = (tenant, req, res, next) => {
  passport.use("jwt", useJWTStrategy(tenant, req, res, next));
};

const setAuthTokenStrategy = (tenant, req, res, next) => {
  passport.use("authtoken", useAuthTokenStrategy(tenant, req, res, next));
};

// ============================================
// MIDDLEWARE FUNCTIONS
// ============================================

function setLocalAuth(req, res, next) {
  try {
    const errors = extractErrorsFromRequest(req);
    if (errors) {
      next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
      return;
    }
    const tenant = req.query.tenant || "airqo";
    setLocalStrategy(tenant, req, res, next);
    next();
  } catch (e) {
    logger.error(`the error in setLocalAuth is: ${e.message}`);
    logObject("the error in setLocalAuth is", e);
  }
}

/**
 * Builds the set of URL origins that are permitted as redirect_after targets.
 * Always includes NEXUS_BASE_URL and VERTEX_BASE_URL. ALLOWED_REDIRECT_ORIGINS
 * (comma-separated) can extend the list. Localhost is added in non-production.
 */
function resolveAllowedRedirectOrigins() {
  const origins = new Set();
  const candidates = [
    constants.NEXUS_BASE_URL,
    constants.VERTEX_BASE_URL,
    constants.ALLOWED_REDIRECT_ORIGINS,
  ];
  for (const entry of candidates) {
    if (!entry) continue;
    for (const raw of entry.split(",")) {
      try {
        origins.add(new URL(raw.trim()).origin);
      } catch (_) {
        // skip malformed entries
      }
    }
  }
  if (process.env.NODE_ENV !== "production") {
    origins.add("http://localhost:3000");
    origins.add("http://localhost:5000");
  }
  return origins;
}

// Computed once at module load — inputs are fixed env vars.
const ALLOWED_ORIGINS = resolveAllowedRedirectOrigins();

// Deep-link scheme prefixes allowed as redirect_after targets.
// Custom schemes (e.g. vertex://, airqo://) cannot be exploited for web phishing since
// the OS routes them to the registered app, not a website.
const ALLOWED_CUSTOM_SCHEME_PREFIXES = (
  constants.ALLOWED_CUSTOM_SCHEME_PREFIXES || "vertex://,airqo://"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// Origin of the Nexus frontend. Used to select the correct failure-redirect
// path: nexus uses /user/login, vertex and others use /login.
const NEXUS_ORIGIN = (() => {
  try {
    return constants.NEXUS_BASE_URL
      ? new URL(constants.NEXUS_BASE_URL).origin
      : null;
  } catch {
    return null;
  }
})();

function isAllowedRedirect(url, allowedOrigins) {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      // Custom schemes (e.g. vertex://) are checked against an explicit prefix
      // allowlist rather than by origin, since custom protocols have no web origin.
      // Schemes are case-insensitive per RFC 3986, so normalise before comparing.
      const urlLower = url.toLowerCase();
      return ALLOWED_CUSTOM_SCHEME_PREFIXES.some((prefix) =>
        urlLower.startsWith(prefix.toLowerCase())
      );
    }
    return allowedOrigins.has(parsed.origin);
  } catch (_) {
    return false;
  }
}

/**
 * Backward-compatible middleware for the legacy /auth/google routes.
 * Persists tenant to session before the OAuth redirect so it can be
 * recovered in makeStrategyCallback on the callback request, where
 * req.query.tenant is no longer present.
 */
function setGoogleAuth(req, res, next) {
  try {
    logText("setGoogleAuth: configuring OAuth strategies");
    const errors = extractErrorsFromRequest(req);
    if (errors) {
      next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
      return;
    }
    const tenant = req.query.tenant || "airqo";

    // Persist tenant in session so it survives the provider redirect
    // round-trip. req.query.tenant is not present on the callback request.
    if (req.session) {
      req.session.oauthTenant = tenant;
    }

    // Persist redirect_after in a shared-domain cookie so it survives the
    // cross-server OAuth round-trip (vertex initiates → analytics handles
    // callback). The session is kept as a same-server fallback.
    const cookieDomain = constants.OAUTH_COOKIE_DOMAIN;
    const clearOpts = { path: "/" };
    if (cookieDomain) clearOpts.domain = cookieDomain;
    res.clearCookie("_oauth_redirect_after", clearOpts);
    if (req.session) delete req.session.oauthRedirectAfter;

    const redirectAfter = req.query.redirect_after;
    if (redirectAfter) {
      if (isAllowedRedirect(redirectAfter, ALLOWED_ORIGINS)) {
        const cookieOpts = {
          httpOnly: true,
          secure: process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test",
          sameSite: "lax",
          maxAge: 600 * 1000,
          path: "/",
        };
        if (cookieDomain) cookieOpts.domain = cookieDomain;
        res.cookie("_oauth_redirect_after", redirectAfter, cookieOpts);
        if (req.session) req.session.oauthRedirectAfter = redirectAfter;
      } else {
        let rejectedOrigin;
        try { rejectedOrigin = new URL(redirectAfter).origin; } catch (_) { rejectedOrigin = "invalid"; }
        logger.warn("setGoogleAuth: ignoring redirect_after with disallowed origin", { rejectedOrigin });
      }
    }

    const responseModeError = persistOAuthResponseMode(req, res);
    if (responseModeError) return next(responseModeError);

    setOAuthStrategies(tenant);
    next();
  } catch (e) {
    logObject("setGoogleAuth error", e);
    logger.error(`setGoogleAuth error: ${e.message}`);
    next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
  }
}

const OAUTH_RESPONSE_MODE_COOKIE = "_oauth_response_mode";
const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;

/**
 * Opt-in OAuth "code" response mode. When the start request carries
 * `response_mode=code` (optionally with a PKCE `code_challenge`), remember it
 * in a short-lived cookie so the callback redirects with a single-use code
 * instead of `#token=`. Without the parameter nothing changes.
 * Returns an HttpError for malformed input, otherwise null.
 */
function persistOAuthResponseMode(req, res) {
  // The callback request passes through this middleware too. Capture any
  // value stored by the start request before it is cleared below, so the
  // callback controller can still read it.
  req.oauthResponseModeRaw =
    (req.cookies && req.cookies[OAUTH_RESPONSE_MODE_COOKIE]) ||
    (req.session && req.session.oauthResponseMode) ||
    null;

  const cookieDomain = constants.OAUTH_COOKIE_DOMAIN;
  const clearOpts = { path: "/" };
  if (cookieDomain) clearOpts.domain = cookieDomain;
  res.clearCookie(OAUTH_RESPONSE_MODE_COOKIE, clearOpts);
  if (req.session) delete req.session.oauthResponseMode;

  const mode = req.query && req.query.response_mode;
  if (mode === undefined || mode === "") return null;
  if (mode !== "code") {
    return new HttpError("bad request errors", httpStatus.BAD_REQUEST, {
      response_mode: "response_mode must be 'code' when provided",
    });
  }

  const challenge = req.query.code_challenge;
  const method = req.query.code_challenge_method || "S256";
  if (challenge !== undefined) {
    if (method !== "S256") {
      return new HttpError("bad request errors", httpStatus.BAD_REQUEST, {
        code_challenge_method: "only S256 is supported",
      });
    }
    if (typeof challenge !== "string" || !PKCE_CHALLENGE_PATTERN.test(challenge)) {
      return new HttpError("bad request errors", httpStatus.BAD_REQUEST, {
        code_challenge: "code_challenge must be a 43-128 character base64url string",
      });
    }
  }

  const value = JSON.stringify({ mode: "code", code_challenge: challenge || null });
  const cookieOpts = {
    httpOnly: true,
    secure: process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test",
    sameSite: "lax",
    maxAge: 600 * 1000,
    path: "/",
  };
  if (cookieDomain) cookieOpts.domain = cookieDomain;
  res.cookie(OAUTH_RESPONSE_MODE_COOKIE, value, cookieOpts);
  if (req.session) req.session.oauthResponseMode = value;
  return null;
}

/**
 * Generic OAuth provider middleware for the new /auth/:provider routes.
 * Validates the provider, persists tenant to session before the redirect
 * so it can be recovered in makeStrategyCallback on the callback request
 * (where req.query.tenant is no longer present), and configures strategies.
 */
function setOAuthProvider(req, res, next) {
  try {
    logText("setOAuthProvider: configuring OAuth strategies");
    const errors = extractErrorsFromRequest(req);
    if (errors) {
      next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
      return;
    }
    const tenant = req.query.tenant || "airqo";
    const provider = (req.params.provider || "google").toLowerCase();

    if (!SUPPORTED_OAUTH_PROVIDERS.has(provider)) {
      return next(
        new HttpError(
          `Unsupported OAuth provider: ${provider}`,
          httpStatus.BAD_REQUEST,
          {
            message: `Supported providers: ${[...SUPPORTED_OAUTH_PROVIDERS].join(", ")}`,
          },
        ),
      );
    }

    // Persist tenant in session so it survives the provider redirect
    // round-trip. req.query.tenant is not present on the callback request
    // because the provider only appends code and state to the redirect URL.
    if (req.session) {
      req.session.oauthTenant = tenant;
    }

    // Persist redirect_after in a shared-domain cookie so it survives the
    // cross-server OAuth round-trip (vertex initiates → analytics handles
    // callback). The session is kept as a same-server fallback.
    const cookieDomain = constants.OAUTH_COOKIE_DOMAIN;
    const clearOpts = { path: "/" };
    if (cookieDomain) clearOpts.domain = cookieDomain;
    res.clearCookie("_oauth_redirect_after", clearOpts);
    if (req.session) delete req.session.oauthRedirectAfter;

    const redirectAfter = req.query.redirect_after;
    if (redirectAfter) {
      if (isAllowedRedirect(redirectAfter, ALLOWED_ORIGINS)) {
        const cookieOpts = {
          httpOnly: true,
          secure: process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test",
          sameSite: "lax",
          maxAge: 600 * 1000,
          path: "/",
        };
        if (cookieDomain) cookieOpts.domain = cookieDomain;
        res.cookie("_oauth_redirect_after", redirectAfter, cookieOpts);
        if (req.session) req.session.oauthRedirectAfter = redirectAfter;
      } else {
        let rejectedOrigin;
        try { rejectedOrigin = new URL(redirectAfter).origin; } catch (_) { rejectedOrigin = "invalid"; }
        logger.warn("setOAuthProvider: ignoring redirect_after with disallowed origin", { rejectedOrigin });
      }
    }

    const responseModeError = persistOAuthResponseMode(req, res);
    if (responseModeError) return next(responseModeError);

    req.oauthProvider = provider;
    setOAuthStrategies(tenant);

    // After registering strategies, verify the requested provider was
    // actually configured. If credentials are missing, configureStrategies
    // skips that strategy silently, and calling passport.authenticate()
    // with an unregistered provider would produce a cryptic 500.
    const strategyRegistered =
      passport &&
      passport._strategies &&
      Object.prototype.hasOwnProperty.call(passport._strategies, provider);

    if (!strategyRegistered) {
      return next(
        new HttpError(
          `OAuth provider not configured: ${provider}`,
          httpStatus.BAD_REQUEST,
          {
            message:
              `The "${provider}" OAuth provider is not currently enabled. ` +
              `Please contact the system administrator.`,
          },
        ),
      );
    }

    next();
  } catch (e) {
    logObject("setOAuthProvider error", e);
    logger.error(`setOAuthProvider error: ${e.message}`);
    next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
  }
}

function setJWTAuth(req, res, next) {
  try {
    if (req.body && req.body.user_id) {
      logText("Skipping setJWTAuth due to user_id in request body.");
      next();
      return;
    }
    const errors = extractErrorsFromRequest(req);
    if (errors) {
      next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
      return;
    }
    const tenant = req.query.tenant || "airqo";
    setJWTStrategy(tenant, req, res, next);
    next();
  } catch (e) {
    logger.error(`the error in setJWTAuth is: ${e.message}`);
    logObject("the error in setJWTAuth is", e);
    next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
    return;
  }
}

const setGuestToken = (req, res) => {
  const guest = { guest: true, role: "guest" };
  const token = jwt.sign(guest, constants.JWT_SECRET);
  res.json({ token });
};

// ============================================
// PASSPORT AUTHENTICATE WRAPPERS
// ============================================

const authLocal = passport.authenticate("user-local", {
  session: false,
  failureFlash: true,
});

/**
 * Initiates Google OAuth flow (legacy route support).
 */
const authGoogle = passport.authenticate("google", {
  scope: ["profile", "email"],
  prompt: "select_account",
});

// Single authoritative provider allowlist used for validation (setOAuthProvider)
// and log sanitisation (handleOAuthCallbackError). Defined once here to prevent
// the two lists from drifting out of sync.
const SUPPORTED_OAUTH_PROVIDERS = new Set([
  "google",
  "github",
  "linkedin",
  "microsoft",
  "twitter",
]);

/**
 * Safely appends ?error=oauth_failed (or &error=oauth_failed) to a redirect
 * URL regardless of whether it already contains a query string.
 * Falls back to "/" when base is missing or not a string so the error handler
 * never throws on an unconfigured GMAIL_VERIFICATION_FAILURE_REDIRECT.
 */
function buildOAuthFailureRedirect(base) {
  const safeBase = typeof base === "string" && base.trim() !== "" ? base : "/";
  const separator = safeBase.includes("?") ? "&" : "?";
  return `${safeBase}${separator}error=oauth_failed`;
}

/**
 * Shared handler for InternalOAuthError inside passport callback wrappers.
 * Logs a sanitised message (no raw OAuth payloads) and redirects to the
 * configured failure URL.
 */
function handleOAuthCallbackError(err, provider, res, next) {
  if (err.name === "InternalOAuthError" || err.oauthError) {
    const safeProvider = SUPPORTED_OAUTH_PROVIDERS.has(provider) ? provider : "unknown";
    // Do not log err.message or oauthError.message — they may contain raw
    // OAuth tokens or secrets returned by the upstream provider.
    logger.error("OAuth token exchange failed", {
      provider: safeProvider,
      errorType: err.name || "OAuthError",
    });
    return res.redirect(
      buildOAuthFailureRedirect(constants.GMAIL_VERIFICATION_FAILURE_REDIRECT),
    );
  }
  return next(err);
}

/**
 * Handles the Google OAuth callback (legacy route support).
 * Wraps passport.authenticate so that transient network errors during the
 * token exchange (e.g. ECONNRESET / InternalOAuthError) redirect to the
 * failure URL instead of surfacing as an unhandled 500.
 */
const authGoogleCallback = (req, res, next) => {
  const rawRedirect = req.cookies && req.cookies["_oauth_redirect_after"];
  let validatedOrigin = null;
  if (rawRedirect && isAllowedRedirect(rawRedirect, ALLOWED_ORIGINS)) {
    try {
      const parsed = new URL(rawRedirect);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        validatedOrigin = parsed.origin;
      }
      // Custom-scheme URLs (e.g. vertex://) have no web origin — leave null so
      // failure redirects fall through to the default Nexus failure URL.
    } catch {}
  }
  const failureBase = validatedOrigin && validatedOrigin !== NEXUS_ORIGIN
    ? `${validatedOrigin}/login`
    : constants.GMAIL_VERIFICATION_FAILURE_REDIRECT
      || (validatedOrigin ? `${validatedOrigin}/user/login` : "/");
  passport.authenticate("google", {
    failureRedirect: buildOAuthFailureRedirect(failureBase),
    session: false,
  })(req, res, (err) => {
    if (err) return handleOAuthCallbackError(err, "google", res, next);
    next();
  });
};


/**
 * Dynamically initiates OAuth flow for any supported provider.
 * Used by the generic GET /auth/:provider route.
 */
const authOAuth = (req, res, next) => {
  const provider = req.oauthProvider || (req.params.provider || "").toLowerCase() || "google";

  // Provider-specific scopes. Twitter uses OAuth 1.0a and does not accept
  // a scope option. All other providers use OAuth 2.0 with scopes tailored
  // to what each provider's API requires for email + basic profile access.
  const providerScopes = {
    google: ["profile", "email"],
    github: ["user:email"],
    linkedin: ["openid", "profile", "email"],
    microsoft: ["user.read"],
  };

  const options =
    provider === "twitter"
      ? {}
      : {
          scope: providerScopes[provider] || ["profile", "email"],
          ...(provider === "google" ? { prompt: "select_account" } : {}),
        };

  passport.authenticate(provider, options)(req, res, next);
};

/**
 * Dynamically handles the OAuth callback for any supported provider.
 * Used by the generic GET /auth/callback/:provider route.
 *
 * All errors — InternalOAuthError (token exchange failures), application-level
 * errors (e.g. email not returned by provider), and session errors (e.g.
 * "Failed to find request token in session" in OAuth 1.0a) — redirect to the
 * failure URL instead of propagating a 500.
 *
 * Returning a 500 here was causing a double-request bug in the Twitter OAuth
 * 1.0a flow: passport-oauth1 destroys the request token from the session
 * before invoking the verify callback, so any 500 that triggers a load-balancer
 * or browser retry hits the callback a second time with no session token and
 * logs a spurious "Failed to find request token in session" error.
 *
 * Note: this is NOT passport's custom-callback form
 * (passport.authenticate(strategy, callbackFn)). It calls the middleware
 * returned by passport.authenticate(provider, options) with an overridden
 * next function. In this form, failureRedirect in options still applies to
 * authentication failures (cb(null,false) paths such as state mismatch or
 * user-denied consent) and redirects before the custom next is invoked.
 * Errors (cb(err) paths) bypass failureRedirect and go through the custom
 * next, where we redirect them explicitly below.
 */
const authOAuthCallback = (req, res, next) => {
  const provider = req.oauthProvider || (req.params.provider || "").toLowerCase() || "google";
  const rawRedirect = req.cookies && req.cookies["_oauth_redirect_after"];
  let validatedOrigin = null;
  if (rawRedirect && isAllowedRedirect(rawRedirect, ALLOWED_ORIGINS)) {
    try {
      const parsed = new URL(rawRedirect);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        validatedOrigin = parsed.origin;
      }
      // Custom-scheme URLs (e.g. vertex://) have no web origin — leave null so
      // failure redirects fall through to the default Nexus failure URL.
    } catch {}
  }
  const failureBase = validatedOrigin && validatedOrigin !== NEXUS_ORIGIN
    ? `${validatedOrigin}/login`
    : constants.GMAIL_VERIFICATION_FAILURE_REDIRECT
      || (validatedOrigin ? `${validatedOrigin}/user/login` : "/");
  const failureRedirectUrl = buildOAuthFailureRedirect(failureBase);
  passport.authenticate(provider, {
    session: false,
    failureRedirect: failureRedirectUrl,
  })(req, res, (err) => {
    if (!err) return next();
    const safeProvider = SUPPORTED_OAUTH_PROVIDERS.has(provider)
      ? provider
      : "unknown";
    if (err.name === "InternalOAuthError" || err.oauthError) {
      // Log the underlying provider error body (statusCode + data) to diagnose
      // OAuth rejections. Avoid logging err.message which may contain tokens.
      const oauthErr = err.oauthError || {};
      logger.error("OAuth token exchange failed", {
        provider: safeProvider,
        errorType: err.name || "OAuthError",
        oauthStatusCode: oauthErr.statusCode,
        oauthData: String(
          Buffer.isBuffer(oauthErr.data)
            ? oauthErr.data.toString()
            : typeof oauthErr.data === "object" && oauthErr.data !== null
              ? JSON.stringify(oauthErr.data)
              : oauthErr.data ?? "",
        ).slice(0, 500),
      });
    } else if (err.name === "AuthorizationError") {
      logger.warn(`[passport] OAuth authorization declined for ${safeProvider}`, {
        provider: safeProvider,
        errorType: err.name,
        message: err.message,
      });
    } else if (
      err.message &&
      err.message.includes("Failed to find request token in session")
    ) {
      // OAuth 1.0a request token missing from session. Common causes:
      // (1) session cookie overwritten by another service sharing Domain=.airqo.net,
      // (2) Redis session store unavailable — the app fell back to MongoStore (MongoDB-backed),
      // (3) browser back-button replay after the token was already consumed.
      // Logged at ERROR so it surfaces in ArgoCD / alerting pipelines.
      logger.error(`[passport] OAuth 1.0a session token missing for ${safeProvider}`, {
        provider: safeProvider,
        errorType: err.name || "Error",
        message: err.message,
        sessionExists: !!req.session,
        hasOauthKey: !!(req.session && req.session.oauth),
      });
    } else if (err.name === "TokenError" && err.code === "invalid_grant") {
      // Authorization code expired or already used — user-triggered (slow
      // browser, back-button replay, or double-submit). Not a code bug.
      logger.warn(`[passport] OAuth code rejected by ${safeProvider}`, {
        provider: safeProvider,
        errorType: err.name,
        code: err.code,
      });
    } else {
      logger.error(`[passport] OAuth callback error for ${safeProvider}`, {
        provider: safeProvider,
        errorType: err.name || "Error",
        message: err.message,
      });
    }
    return res.redirect(failureRedirectUrl);
  });
};

const authGuest = (req, res, next) => {
  try {
    const user = jwt.verify(req.headers.authorization, constants.JWT_SECRET);
    if (user.role === "guest" || user.role === "authenticated") {
      req.user = user;
      return next();
    } else {
      return res.status(401).json({ message: "Unauthorized" });
    }
  } catch (err) {
    return res.status(401).json({ message: "Unauthorized" });
  }
};

function authJWT(req, res, next) {
  if (req.body && req.body.user_id) {
    logText("Skipping authJWT due to user_id in request body.");
    next();
    return;
  }
  passport.authenticate("jwt", { session: false })(req, res, next);
}

function parseJWTokenFromHeader(authHeader) {
  const match = authHeader && authHeader.match(/^JWT\s+(.+)$/i);
  if (!match || !match[1].trim()) return null;
  return match[1].trim();
}

const enhancedJWTAuth = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return next(
        new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
          message: "Authorization header is missing",
        }),
      );
    }

    const token = parseJWTokenFromHeader(authHeader);
    if (!token) {
      return next(
        new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
          message:
            "Invalid Authorization header format. Expected 'JWT <token>'",
        }),
      );
    }

    const endpoint =
      req.headers["x-original-uri"] || req.originalUrl || req.url;

    for (const route of specificRoutes) {
      if (matchesRoute(endpoint, route.uri)) {
        logger.warn(
          `JWT blocked for endpoint: ${endpoint} - requires query token`,
        );
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message:
              "This endpoint requires query token authentication, JWT is not allowed",
            route:
              route.description ||
              "JWT authentication not permitted for this endpoint",
          }),
        );
      }
    }

    jwt.verify(
      token,
      constants.JWT_SECRET,
      { ignoreExpiration: true },
      async (err, decoded) => {
        try {
          if (err) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: `Invalid token: ${err.message}`,
              }),
            );
          }

          const now = Math.floor(Date.now() / 1000);

          if (decoded.exp + GRACE_PERIOD_SECONDS < now) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: "Your session has expired. Please log in again.",
              }),
            );
          }

          const tenantRaw =
            req.query.tenant ||
            req.body.tenant ||
            constants.DEFAULT_TENANT ||
            "airqo";
          const tenant = String(tenantRaw).toLowerCase();

          if (decoded.exp < now + REFRESH_WINDOW_SECONDS) {
            try {
              const userIdForRefresh = decoded.id || decoded._id;
              const userForRefresh = await UserModel(tenant)
                .findById(userIdForRefresh)
                .lean();
              // Never hand a replacement to a revoked token; the request is
              // rejected by the revocation check below.
              if (userForRefresh && !isTokenRevoked(decoded, userForRefresh)) {
                const tokenFactory = new AbstractTokenFactory(tenant);
                const strategy =
                  userUtil._getEffectiveTokenStrategy(userForRefresh);
                const newToken = await tokenFactory.createToken(
                  userForRefresh,
                  strategy,
                  { expiresIn: `${TOKEN_LIFE_SECONDS}s` },
                );
                res.set("X-Access-Token", `JWT ${newToken}`);
                res.set("Access-Control-Expose-Headers", "X-Access-Token");
              }
            } catch (refreshError) {
              // Best-effort background refresh — the existing token is still
              // valid, so the request proceeds. A persistent failure here will
              // surface through DB health alerts rather than per-request noise.
              logger.warn(
                `Failed to refresh token for user ${decoded.id || decoded._id}: ${refreshError.message}`,
              );
            }
          }

          const userId = decoded.userId || decoded.id || decoded._id;
          const user = await UserModel(tenant).findById(userId).lean();

          const analyticsId =
            typeof userId === "string" ? userId : userId?.toString?.();
          if (analyticsId) {
            req.analyticsUserId = analyticsId;
          }

          if (!user) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: "User from token no longer exists",
              }),
            );
          }

          if (isTokenRevoked(decoded, user)) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: REVOKED_SESSION_MESSAGE,
              }),
            );
          }

          // Server-owned: the tenant whose database this user was loaded from.
          // Downstream code that must stay scoped to it (e.g. usage recording)
          // reads this instead of re-deriving it from client-supplied input.
          req.authTenant = tenant;
          req.user = { ...decoded, ...user };
          next();
        } catch (callbackError) {
          const authLogger = global.dedupLogger || logger;
          authLogger.warn(
            `🐛🐛 Enhanced JWT Auth callback Error: ${callbackError.message}`,
            callbackError.stack,
          );
          next(
            new HttpError(
              "Internal Server Error",
              httpStatus.INTERNAL_SERVER_ERROR,
              { message: "Internal Server Error" },
            ),
          );
        }
      },
    );
  } catch (error) {
    logger.error(`🐛🐛 Enhanced JWT Auth Error: ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

const optionalJWTAuth = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return next();

    const token = parseJWTokenFromHeader(authHeader);
    if (!token) return next();

    const endpoint =
      req.headers["x-original-uri"] || req.originalUrl || req.url;

    for (const route of specificRoutes) {
      if (matchesRoute(endpoint, route.uri)) {
        logger.warn(
          `JWT blocked for endpoint: ${endpoint} - requires query token`,
        );
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message:
              "This endpoint requires query token authentication, JWT is not allowed",
            route:
              route.description ||
              "JWT authentication not permitted for this endpoint",
          }),
        );
      }
    }

    jwt.verify(
      token,
      constants.JWT_SECRET,
      { ignoreExpiration: true },
      async (err, decoded) => {
        try {
          if (err || !decoded) return next();

          const now = Math.floor(Date.now() / 1000);
          if (decoded.exp && decoded.exp + GRACE_PERIOD_SECONDS < now) {
            return next();
          }

          const tenantRaw =
            req.query.tenant ||
            req.body.tenant ||
            constants.DEFAULT_TENANT ||
            "airqo";
          const tenant = String(tenantRaw).toLowerCase();
          const userId = decoded.userId || decoded.id || decoded._id;
          const user = await UserModel(tenant).findById(userId).lean();
          // A revoked token is treated like no token at all.
          if (user && !isTokenRevoked(decoded, user)) {
            req.user = { ...decoded, ...user };
          }
          return next();
        } catch (err) {
          logger.warn(`optionalJWTAuth verify callback error: ${err.message}`);
          return next();
        }
      },
    );
  } catch (error) {
    logger.warn(`optionalJWTAuth unexpected error: ${error.message}`);
    return next();
  }
};

function authenticateJWT(req, res, next) {
  try {
    if (req.body && req.body.user_id) {
      logText("Skipping setJWTAuth due to user_id in request body.");
      next();
      return;
    }
    const errors = extractErrorsFromRequest(req);
    if (errors) {
      next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
      return;
    }
    setJWTStrategy("airqo", req, res, next);
    passport.authenticate("jwt", { session: false })(req, res, next);
  } catch (e) {
    logger.error(`the error in authenticateJWT is: ${e.message}`);
    next(new HttpError(e.message, httpStatus.INTERNAL_SERVER_ERROR));
  }
}

// ============================================
// REFRESH TOKEN AUTH MIDDLEWARE
// ============================================
// A lenient variant of enhancedJWTAuth used exclusively on POST /token/refresh.
// Accepts tokens that are still valid or that expired within the last
// REFRESH_MAX_AGE_SECONDS (default 7 days), so the mobile app can silently
// obtain a fresh token without forcing re-login.

const refreshTokenAuth = (req, _res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      return next(
        new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
          message: "Authorization header is missing",
        }),
      );
    }

    const token = parseJWTokenFromHeader(authHeader);
    if (!token) {
      return next(
        new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
          message:
            "Invalid Authorization header format. Expected 'JWT <token>'",
        }),
      );
    }

    jwt.verify(
      token,
      constants.JWT_SECRET,
      { ignoreExpiration: true, algorithms: ["HS256"] },
      async (err, decoded) => {
        try {
          if (err) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: `Invalid token: ${err.message}`,
              }),
            );
          }

          const now = Math.floor(Date.now() / 1000);

          // Guard: exp must be a finite number; tokens without exp are rejected.
          if (!Number.isFinite(decoded.exp)) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: "Invalid token: missing expiry claim",
              }),
            );
          }

          // Reject tokens older than the max refresh window
          if (decoded.exp + REFRESH_MAX_AGE_SECONDS < now) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message:
                  "Token has expired beyond the refresh window. Please log in again.",
              }),
            );
          }

          const tenantRaw =
            req.query.tenant ||
            req.body.tenant ||
            constants.DEFAULT_TENANT ||
            "airqo";
          const tenant = String(tenantRaw).toLowerCase();

          const rawUserId = decoded.userId || decoded.id || decoded._id;
          const userId =
            rawUserId !== undefined && rawUserId !== null
              ? String(rawUserId)
              : null;
          if (!userId) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: "Invalid token: missing user identifier",
              }),
            );
          }

          const user = await UserModel(tenant).findById(userId).lean();

          if (!user) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: "User from token no longer exists",
              }),
            );
          }

          if (isTokenRevoked(decoded, user)) {
            return next(
              new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
                message: REVOKED_SESSION_MESSAGE,
              }),
            );
          }

          req.user = { ...decoded, ...user };
          next();
        } catch (callbackError) {
          const authLogger = global.dedupLogger || logger;
          authLogger.error(
            `🐛🐛 refreshTokenAuth callback error: ${callbackError.message}`,
          );
          next(
            new HttpError(
              "Internal Server Error",
              httpStatus.INTERNAL_SERVER_ERROR,
              { message: "Internal Server Error" },
            ),
          );
        }
      },
    );
  } catch (error) {
    logger.error(`🐛🐛 refreshTokenAuth error: ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

// ============================================
// ROUTE CONFIGURATION VALIDATION
// ============================================

function validateRouteConfiguration() {
  const errors = [];
  const allUris = new Set();

  specificRoutes.forEach((route, index) => {
    if (!route.uri || !Array.isArray(route.uri)) {
      errors.push(`Route at index ${index} missing or invalid 'uri' array`);
    }
    if (!route.service) {
      errors.push(`Route at index ${index} missing 'service' field`);
    }
    if (!route.action) {
      errors.push(`Route at index ${index} missing 'action' field`);
    }
    if (route.uri && Array.isArray(route.uri)) {
      route.uri.forEach((uri) => {
        if (allUris.has(uri)) {
          errors.push(`Duplicate URI found: ${uri}`);
        }
        allUris.add(uri);
      });
    }
  });

  if (errors.length > 0) {
    logger.error("❌ Route configuration validation failed:");
    errors.forEach((error) => logger.error(`  - ${error}`));
    throw new Error("Invalid route configuration");
  }

  return true;
}

try {
  validateRouteConfiguration();
} catch (error) {
  logger.error("Failed to validate route configuration:", error);
}

// Flat list of every URI that blocks JWT and requires query-token auth.
// Exported so consumers (e.g. rate limiting) can match on the same set
// without duplicating the route definitions.
const specificRouteUris = specificRoutes.flatMap((r) => r.uri);

module.exports = {
  verifyLocalCredentials,
  persistOAuthResponseMode,
  OAUTH_RESPONSE_MODE_COOKIE,
  setLocalAuth,
  setJWTAuth,
  setGoogleAuth,
  setOAuthProvider,
  setGuestToken,
  authLocal,
  authJWT,
  authGoogle,
  authGoogleCallback,
  authOAuth,
  authOAuthCallback,
  authGuest,
  enhancedJWTAuth,
  refreshTokenAuth,
  authenticateJWT,
  optionalJWTAuth,
  specificRouteUris,
  matchesRoute,
};
