const UserModel = require("@models/User");
const { pickSignupProfileFields } = require("@utils/common/signup-fields.util");
const {
  removeProtectedUserFields,
} = require("@utils/common/protected-user-fields.util");
const OAuthCodeModel = require("@models/OAuthCode");
const SubscriptionModel = require("@models/Subscription");
const DashboardAnalyticsModel = require("@models/DashboardAnalytics");
const VerifyTokenModel = require("@models/VerifyToken");
const AccessRequestModel = require("@models/AccessRequest");
const RoleModel = require("@models/Role");
const PermissionModel = require("@models/Permission");
const { LogModel } = require("@models/log");
const EmailLogModel = require("@models/EmailLog");
const EmailQueueModel = require("@models/EmailQueue");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const ObjectId = mongoose.Types.ObjectId;
const crypto = require("crypto");
const isEmpty = require("is-empty");
const firebaseAuth = require("firebase-admin/auth");
const httpStatus = require("http-status");
const analyticsService = require("@services/analytics.service");
const constants = require("@config/constants");
const mailchimp = require("@config/mailchimp");
const md5 = require("md5");
const accessCodeGenerator = require("generate-password");
const createGroupUtil = require("@utils/group.util.js");
const createRequestUtil = require("@utils/request.util.js");
const moment = require("moment-timezone");
const admin = require("firebase-admin");
const { db, getDb } = require("@config/firebase-admin");
const {
  redisGetAsync,
  redisSetAsync,
  redisExpireAsync,
  redisDelAsync,
  redisSetWithTTLAsync,
  redisSetNXAsync,
} = require("@config/redis");
const { tokenConfig } = require("@config/tokenStrategyConfig");

const log4js = require("log4js");
const GroupModel = require("@models/Group");
const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- user util`);
const { logObject, logText, HttpError, stringify } = require("@utils/shared");

const {
  mailer,
  generateFilter,
  generateDateFormatWithoutHrs,
} = require("@utils/common");

const RBACService = require("@services/rbac.service");
const { AbstractTokenFactory } = require("@services/atf.service");
const {
  readFlag,
  revokedAtKeepingNewTokens,
} = require("@utils/session-revocation.util");
const {
  parseUserAgent,
  computeDeviceFingerprint,
  getIpLocation,
  extractIp,
} = require("@utils/common/device.util");

const EXPORT_STATS_DEFAULT_LIMIT = 500;
const EXPORT_STATS_MAX_LIMIT = 1000;

function generateNumericToken(length) {
  const charset = "0123456789";
  let token = "";

  const byteLength = Math.ceil(length * 0.5); // Each byte can represent two characters from the charset

  while (token.length < length) {
    const randomBytes = crypto.randomBytes(byteLength);

    for (let i = 0; i < randomBytes.length && token.length < length; i++) {
      const randomIndex = randomBytes[i] % charset.length;
      token += charset[randomIndex];
    }
  }

  return token;
}

const normalizeName = (name) => {
  if (!name || typeof name !== "string") {
    return "";
  }
  return name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_\s-]/g, "") // Keep underscores, spaces, hyphens
    .replace(/[\s-]+/g, "_") // Replace spaces and hyphens with a single underscore
    .replace(/_+/g, "_"); // Collapse multiple underscores into one
};
async function deleteCollection({ db, collectionPath, batchSize } = {}) {
  const collectionRef = db.collection(collectionPath);
  const query = collectionRef.orderBy("__name__").limit(batchSize);

  return new Promise((resolve, reject) => {
    deleteQueryBatch({ db, query, batchSize, resolve, reject });
  });
}
function deleteQueryBatch({ db, query, batchSize, resolve, reject } = {}) {
  query
    .get()
    .then((snapshot) => {
      // When there are no documents left, we are done
      if (snapshot.size === 0) {
        return 0;
      }

      // Delete documents in a batch
      const batch = db.batch();
      snapshot.docs.forEach((doc) => {
        batch.delete(doc.ref);
      });

      return batch.commit().then(() => {
        return snapshot.size;
      });
    })
    .then((numDeleted) => {
      if (numDeleted === 0) {
        resolve();
        return;
      }

      // Recurse on the next process tick, to avoid
      // exploding the stack.
      process.nextTick(() => {
        deleteQueryBatch({ db, query, batchSize, resolve, reject });
      });
    })
    .catch(reject);
}

const cascadeUserDeletion = async ({ userId, tenant } = {}) => {
  try {
    const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;
    const user = await UserModel(dbTenant).findById(userId).lean();

    if (isEmpty(user)) {
      throw new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
        message: `User ${userId} not found in the system`,
      });
    }

    const updatedGroup = await GroupModel(dbTenant).updateMany(
      { grp_manager: userId },
      {
        $set: {
          grp_manager: null,
          grp_manager_username: null,
          grp_manager_firstname: null,
          grp_manager_lastname: null,
        },
      },
    );

    if (!isEmpty(updatedGroup.err)) {
      logger.error(
        `error while attempting to delete User from the corresponding Group ${stringify(
          updatedGroup.err,
        )}`,
      );
    }


    return {
      success: true,
      message: "Successfully Cascaded the User deletion",
      data: [],
      status: httpStatus.OK,
    };
  } catch (error) {
    logger.error(`🐛🐛 Internal Server Error --- ${stringify(error)}`);
    if (error instanceof HttpError) {
      throw error;
    }
    throw new HttpError(
      "Internal Server Error",
      httpStatus.INTERNAL_SERVER_ERROR,
      { message: error.message },
    );
  }
};

const generateCacheID = (request, next) => {
  const {
    privilege,
    id,
    userName,
    active,
    email_address,
    role_id,
    email,
    resetPasswordToken,
    user,
    user_id,
  } = { ...request.body, ...request.query, ...request.params };
  const currentTime = new Date().toISOString();
  const day = generateDateFormatWithoutHrs(currentTime, next);
  return `list_users_${privilege ? privilege : "no_privilege"}_${
    id ? id : "no_id"
  }_${userName ? userName : "no_userName"}_${active ? active : "no_active"}_${
    email_address ? email_address : "no_email_address"
  }_${role_id ? role_id : "no_role_id"}_${email ? email : "no_email"}_${
    resetPasswordToken ? resetPasswordToken : "no_resetPasswordToken"
  }_${user ? user : "no_user"}_${user_id ? user_id : "no_user_id"}_${
    day ? day : "noDay"
  }`;
};
const setCache = async ({ data, request } = {}, next) => {
  try {
    const cacheID = generateCacheID(request, next);
    await redisSetAsync(
      cacheID,
      stringify({
        isCache: true,
        success: true,
        message: "Successfully retrieved the users",
        data,
      }),
    );
    // FIX: Change from 0 to 600 (10 minutes = 600 seconds)
    await redisExpireAsync(cacheID, 600); // 10 minutes = 600 seconds

    return {
      success: true,
      message: "Response stored in cache",
      status: httpStatus.OK,
    };
  } catch (error) {
    logger.error(`🐛🐛 Internal Server Error ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};
const getCache = async (request, next) => {
  try {
    const cacheID = generateCacheID(request, next);
    logObject("cacheID", cacheID);

    const result = await redisGetAsync(cacheID);

    logObject("result", result);
    const resultJSON = JSON.parse(result);
    logObject("resultJSON", resultJSON);

    if (result) {
      return {
        success: true,
        message: "Utilizing cache...",
        data: resultJSON,
        status: httpStatus.OK,
      };
    } else {
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: "No cache present",
          },
        ),
      );
    }
  } catch (error) {
    logger.error(`🐛🐛 Internal Server Error ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

/**
 * Atomically claims a rate-limit slot using a time-bucketed unique MongoDB key.
 *
 * DESIGN — First-writer-wins via upsertedCount inspection:
 *   We use updateOne() with upsert:true and inspect writeResult.upsertedCount.
 *   - upsertedCount === 1  → this pod performed the INSERT → allowed
 *   - upsertedCount === 0  → document already existed → UPDATE ran → rate-limited
 *
 *   This correctly handles the case where a second concurrent request reaches
 *   the same bucket after the first pod's INSERT. The second pod's updateOne
 *   will succeed (no E11000 because we match on bucketKey) but upsertedCount
 *   will be 0, returning { allowed: false }. This is the key fix over the
 *   previous findOneAndUpdate approach which always returned { allowed: true }
 *   for any successful operation, including updates of existing documents.
 *
 *   We keep the E11000 catch as a defence-in-depth fallback for any edge case
 *   where two pods submit their upserts at exactly the same millisecond and
 *   MongoDB's duplicate-key detection fires before one of them can match.
 *
 * FAIL BEHAVIOUR on DB errors (non-duplicate):
 *   - failClosed: false (default) — fails OPEN: returns { allowed: true }.
 *     Use for registration flows where blocking a legitimate new user on a
 *     transient DB hiccup is worse than briefly skipping rate-limiting.
 *   - failClosed: true — fails CLOSED: returns { allowed: false }.
 *     Use for security-sensitive flows (e.g. mobile_email_verify_attempt)
 *     where a DB outage must not disable brute-force protection.
 *
 * @param {string}  tenant                    - The DB tenant
 * @param {string}  email                     - The user's email
 * @param {string}  emailType                 - Action identifier
 * @param {number}  windowMs                  - Cooldown window in milliseconds
 * @param {object}  [options]
 * @param {boolean} [options.failClosed=false] - If true, DB errors deny access
 * @returns {{ allowed: boolean, remainingMs: number }}
 */
const dbRateLimiter = async (
  tenant,
  email,
  emailType,
  windowMs,
  { failClosed = false } = {},
) => {
  try {
    // Guard: windowMs must be a finite positive number. Division by zero or
    // NaN would make Math.floor(now / windowMs) produce Infinity or NaN,
    // resulting in a nonsensical bucketKey that either blocks everyone forever
    // or allows everyone through. We fail open with a warning so a misconfigured
    // constant never causes persistent false throttling in production.
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      logger.warn(
        `dbRateLimiter: invalid windowMs (${windowMs}) for ${emailType}/${email} — failing open`,
      );
      return { allowed: true, remainingMs: 0 };
    }

    const EmailLog = EmailLogModel(tenant);
    const now = new Date();
    const normalizedEmail = email.toLowerCase().trim();

    // Compute the time bucket. All requests within the same windowMs period
    // produce the same windowBucket number → same bucketKey → compete for the
    // same unique slot.
    // Example: windowMs=30000, t=0 → bucket 0; t=15s → bucket 0 (same slot);
    // t=31s → bucket 1 (new slot, allowed again).
    const windowBucket = Math.floor(now.getTime() / windowMs);
    const bucketKey = `${normalizedEmail}:${emailType}:${windowBucket}`;

    try {
      // Use updateOne so we get a raw WriteResult we can inspect.
      // - Filter matches the bucket if it already exists (→ UPDATE path).
      // - If no match, upsert inserts a new document (→ INSERT path).
      // $setOnInsert only runs on the INSERT path; $inc runs on both paths
      // to keep sentCount accurate for observability.
      const writeResult = await EmailLog.updateOne(
        { bucketKey },
        {
          $setOnInsert: {
            bucketKey,
            email: normalizedEmail,
            emailType,
            lastSentAt: now,
            metadata: {},
            sentCount: 0,
          },
          $inc: { sentCount: 1 },
        },
        { upsert: true },
      );

      // upsertedCount === 1 means we performed the INSERT → we are the first
      // writer for this bucket → allowed.
      // upsertedCount === 0 means the document already existed and we only
      // did an UPDATE → another pod (or a prior request in this pod) already
      // claimed this bucket → rate-limited.
      if (writeResult.upsertedCount === 1) {
        return { allowed: true, remainingMs: 0 };
      }

      // Document existed — compute how long until the next bucket opens.
      const bucketStartMs = windowBucket * windowMs;
      const bucketEndMs = bucketStartMs + windowMs;
      const remainingMs = Math.max(0, bucketEndMs - now.getTime());
      return { allowed: false, remainingMs };
    } catch (err) {
      // Defence-in-depth: if two pods hit the upsert at exactly the same
      // millisecond, MongoDB may fire a duplicate key error before one of
      // them can match. Treat this as rate-limited.
      if (err.code === 11000) {
        const bucketStartMs = windowBucket * windowMs;
        const bucketEndMs = bucketStartMs + windowMs;
        const remainingMs = Math.max(0, bucketEndMs - now.getTime());
        return { allowed: false, remainingMs };
      }
      // Re-throw unexpected errors to the outer catch (fail-open handler).
      throw err;
    }
  } catch (err) {
    // Non-duplicate DB error (network issue, DB down, etc.).
    // Behaviour is controlled by the failClosed option:
    //   false (default) → fail open  (allow) — safe for registration flows
    //   true            → fail closed (deny) — required for verify/login flows
    if (failClosed) {
      logger.warn(
        `dbRateLimiter DB error for ${emailType}/${email} — failing CLOSED (strict mode): ${err.message}`,
      );
      return { allowed: false, remainingMs: windowMs };
    }
    logger.warn(
      `dbRateLimiter DB error for ${emailType}/${email} — failing open: ${err.message}`,
    );
    return { allowed: true, remainingMs: 0 };
  }
};

/**
 * Records a rate-limited action independently of the check.
 *
 * IMPORTANT: Only call this when you need to record AFTER a successful
 * downstream operation (e.g. after a verification email actually sends) AND
 * you did NOT call dbRateLimiter for this action in the same request.
 *
 * For flood protection flows (registration), dbRateLimiter already writes the
 * record atomically on the allowed path — do NOT call this additionally or
 * you will double-count and block the user prematurely.
 */
const dbRateLimiterRecord = async (tenant, email, emailType, metadata = {}) => {
  try {
    const EmailLog = EmailLogModel(tenant);
    await EmailLog.findOneAndUpdate(
      { email: email.toLowerCase().trim(), emailType },
      {
        $set: { lastSentAt: new Date(), metadata },
        $inc: { sentCount: 1 },
      },
      { upsert: true, new: true },
    );
  } catch (err) {
    logger.warn(
      `dbRateLimiterRecord failed for ${emailType}/${email}: ${err.message}`,
    );
  }
};

/**
 * Rate limit windows for distributed (MongoDB-backed) flood protection.
 * These values are tuned for UX vs. security balance — see inline comments.
 * Changing these affects all Kubernetes pods simultaneously (no restart needed).
 */
const RATE_LIMIT_WINDOWS = {
  /** Short flood guard: prevents double-tap POSTs from impatient users or retry logic. */
  MOBILE_REGISTRATION_MS: 30 * 1000, // 30 seconds
  WEB_REGISTRATION_MS: 30 * 1000, // 30 seconds

  ADMIN_REGISTRATION_MS: 45000,

  /** Long enough to prevent spam, short enough for a legitimate user to retry. */
  MOBILE_VERIFICATION_REMINDER_MS: 3 * 60 * 1000, // 3 minutes
  WEB_VERIFICATION_REMINDER_MS: 5 * 60 * 1000, // 5 minutes — web flow slower

  /** Brute-force guard on token submission. Failed attempts count against this. */
  MOBILE_EMAIL_VERIFY_ATTEMPT_MS: 3 * 60 * 1000, // 3 minutes per attempt
};

// Sent as `code` in login errors so clients can tell an unconfirmed email from
// other 403s without matching on the message text. Do not rename.
const EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED";

/**
 * Builds the authMethods object for a user document.
 *
 * Priority:
 *   1. hasSetPassword === true  — explicit signal; set by setPassword,
 *      updateKnownPassword, and reset-password flows.
 *   2. hasSetPassword == null (undefined/null) && !!password — legacy accounts
 *      created before the hasSetPassword field existed. Works for both pure
 *      email/password accounts and mixed accounts (email+OAuth) because lean()
 *      queries return undefined for fields absent from the raw document.
 *   3. !hasOAuthProvider && !!password — accounts where hasSetPassword
 *      defaulted to false (non-lean Mongoose query) but no OAuth provider is
 *      linked, safely identifying pure email/password accounts.
 *
 * Note: call this function while the password hash is still present on the
 * user object. Strip the hash from the API response separately.
 */
const FORGOT_PASSWORD_GENERIC_MESSAGE =
  "If an account with that email exists, you will receive password reset instructions shortly.";

function buildAuthMethods(user) {
  const hasOAuthProvider = !!(
    user.google_id ||
    user.github_id ||
    user.linkedin_id ||
    user.microsoft_id ||
    user.twitter_id ||
    user.facebook_id ||
    user.apple_id
  );
  // hasSetPassword is authoritative when explicitly true (new accounts / after setPassword).
  // For legacy accounts created before hasSetPassword existed, fall back to !!user.password
  // so mixed accounts (email+OAuth) that predate the field are not incorrectly shown as false.
  const hasKnownPassword =
    user.hasSetPassword === true || (user.hasSetPassword == null && !!user.password) || (!hasOAuthProvider && !!user.password);
  return {
    password: hasKnownPassword,
    google: !!user.google_id,
    github: !!user.github_id,
    linkedin: !!user.linkedin_id,
    microsoft: !!user.microsoft_id,
    twitter: !!user.twitter_id,
    facebook: !!user.facebook_id,
    apple: !!user.apple_id,
  };
}

// Extracted as a pure function (rather than inlined date math) so the
// month-boundary arithmetic is independently unit-testable without needing
// to fake the system clock: clamping to day 1 before subtracting months
// avoids setMonth() overflowing into the following month when "now" falls
// on the 29th-31st and the subtraction lands on a shorter month.
const computeMonthRangeStart = (referenceDate, monthsBack) => {
  const start = new Date(referenceDate);
  start.setDate(1);
  start.setMonth(start.getMonth() - (monthsBack - 1));
  start.setHours(0, 0, 0, 0);
  return start;
};

const createUserModule = {
  _validatePassword: (password) => {
    if (!password || !constants.PASSWORD_REGEX.test(password)) {
      return {
        isValid: false,
        error: new HttpError("Validation Error", httpStatus.BAD_REQUEST, {
          message:
            "The password does not meet the security requirements. It must be at least 6 characters long and contain at least one letter and one digit. Special characters (@#?!$%^&*,.()+_-) are allowed.",
        }),
      };
    }
    return { isValid: true };
  },
  _getEnhancedProfile: async ({ userId, tenant }, next) => {
    try {
      // Get user permissions context
      const permissionsRequest = {
        body: { userId },
        query: { tenant },
      };

      const permissionsResult =
        await createUserModule.getUserContextPermissions(
          permissionsRequest,
          next,
        );

      if (!permissionsResult.success) {
        logger.error("Failed to get user permissions for profile", {
          userId,
          tenant,
          error: permissionsResult.message,
        });
        return permissionsResult;
      }

      // Fetch password field so buildAuthMethods can compute the legacy fallback
      // correctly for accounts created before hasSetPassword existed.
      // Password is stripped from the response before returning.
      const basicUser = await UserModel(tenant)
        .findById(userId)
        .select(
          "-resetPasswordToken -resetPasswordExpires -signInToken -signInTokenExpires -deletionToken -deletionTokenExpires",
        )
        .lean();

      if (!basicUser) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
          errors: { message: "User profile not found" },
        };
      }

      // Manually populate group_roles.group if they exist
      let populatedUser = { ...basicUser };

      if (basicUser.group_roles && basicUser.group_roles.length > 0) {
        try {
          const GroupModel = require("@models/Group");
          const groupIds = basicUser.group_roles.map((gr) => gr.group);

          const groups = await GroupModel(tenant)
            .find({ _id: { $in: groupIds } })
            .select("grp_title grp_status organization_slug")
            .lean();

          populatedUser.group_roles = basicUser.group_roles.map(
            (groupRole) => ({
              ...groupRole,
              group:
                groups.find(
                  (g) => g._id.toString() === groupRole.group.toString(),
                ) || groupRole.group,
            }),
          );
        } catch (error) {
          logger.warn(`Could not populate group roles: ${error.message}`);
          populatedUser.group_roles = basicUser.group_roles;
        }
      }

      delete populatedUser.networks;
      delete populatedUser.my_networks;
      delete populatedUser.network_roles;

      // Compute authMethods while password hash is still present, then
      // destructure it out so it is never included in the API response.
      const computedAuthMethods = buildAuthMethods(populatedUser);
      const { password: _pw, ...user } = populatedUser;

      const enhancedProfile = {
        ...user,
        ...permissionsResult.data.permissions,
        authMethods: computedAuthMethods,
        profileLastUpdated: new Date().toISOString(),
        hasEnhancedPermissions: true,
        contextSummary: {
          totalPermissions:
            permissionsResult.data.permissions?.allPermissions?.length || 0,
          groupMemberships:
            permissionsResult.data.permissions?.groupMemberships?.length || 0,
          isSuperAdmin:
            permissionsResult.data.permissions?.isSuperAdmin || false,
        },
      };

      return {
        success: true,
        message: "Enhanced profile retrieved successfully",
        data: enhancedProfile,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 _getEnhancedProfile util error: ${error.message}`);
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: "Failed to retrieve enhanced profile" },
      };
    }
  },

  listKnownDevices: async ({ userId, tenant }, next) => {
    try {
      const user = await UserModel(tenant)
        .findById(userId)
        .select("knownDevices")
        .lean();

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
          errors: { message: "User not found" },
        };
      }

      const knownDevices = [...(user.knownDevices || [])].sort(
        (a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt),
      );

      return {
        success: true,
        message: "Known devices retrieved successfully",
        data: knownDevices,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 listKnownDevices util error: ${error.message}`);
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: "Failed to retrieve known devices" },
      };
    }
  },

  listEmailQueue: async (request, next) => {
    try {
      const { query } = request;
      const tenant = query.tenant || constants.DEFAULT_TENANT;

      const MAX_LIMIT = 500;
      const rawSkip = parseInt(query.skip, 10);
      const rawLimit = parseInt(query.limit, 10);
      const skip = Number.isFinite(rawSkip) ? Math.max(0, rawSkip) : 0;
      const limit = Number.isFinite(rawLimit)
        ? Math.min(MAX_LIMIT, Math.max(1, rawLimit))
        : 100;

      const filter = {};
      if (query.status) filter.status = query.status;
      if (query.email) {
        filter["mailOptions.to"] = query.email.toLowerCase().trim();
      }
      if (query.subject) {
        const escapedSubject = query.subject
          .trim()
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter["mailOptions.subject"] = {
          $regex: escapedSubject,
          $options: "i",
        };
      }

      const EmailQueue = EmailQueueModel(tenant);
      const [jobs, total] = await Promise.all([
        EmailQueue.find(filter)
          .select("-mailOptions.html -mailOptions.attachments")
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        EmailQueue.countDocuments(filter),
      ]);

      const data = jobs.map((job) => ({
        _id: job._id,
        status: job.status,
        to: job.mailOptions && job.mailOptions.to,
        subject: job.mailOptions && job.mailOptions.subject,
        attempts: job.attempts,
        lastAttemptAt: job.lastAttemptAt,
        errorMessage: job.errorMessage,
        metadata: job.metadata,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
      }));

      return {
        success: true,
        message: "Email queue retrieved successfully",
        data,
        meta: { total, skip, limit },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 listEmailQueue util error: ${error.message}`);
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: "Failed to retrieve email queue" },
      };
    }
  },

  listLogs: async (request, next) => {
    try {
      const { tenant, limit = 1000, skip = 0 } = request.query;
      const filter = generateFilter.logs(request, next);
      const responseFromListLogs = await LogModel(tenant).list(
        {
          filter,
          limit,
          skip,
        },
        next,
      );
      if (responseFromListLogs.success === true) {
        return {
          success: true,
          message: responseFromListLogs.message,
          data: responseFromListLogs.data,
          status: responseFromListLogs.status
            ? responseFromListLogs.status
            : httpStatus.OK,
        };
      } else if (responseFromListLogs.success === false) {
        const errorObject = responseFromListLogs.errors
          ? responseFromListLogs.errors
          : { message: "Internal Server Error" };
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            {
              message: responseFromListLogs.message,
              ...errorObject,
            },
          ),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  listStatistics: async (tenant, next) => {
    try {
      const responseFromListStatistics =
        await UserModel(tenant).listStatistics(next);
      return responseFromListStatistics;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  getStatsBreakdown: async (request, next) => {
    try {
      const { tenant, months: rawMonths, limit: rawLimit } = request.query;
      const months = Number.isFinite(Number(rawMonths))
        ? Math.min(36, Math.max(1, parseInt(rawMonths, 10)))
        : 12;
      const limit = Number.isFinite(Number(rawLimit))
        ? Math.min(50, Math.max(1, parseInt(rawLimit, 10)))
        : 8;

      // Pure caching: a miss or Redis error just falls through to the live
      // aggregation below, it never affects correctness of the response.
      const cacheKey = `user_stats_breakdown_${tenant}_${months}_${limit}`;
      try {
        const cached = await redisGetAsync(cacheKey);
        if (cached) {
          return {
            success: true,
            message: "User statistics breakdown retrieved successfully",
            data: JSON.parse(cached),
            status: httpStatus.OK,
          };
        }
      } catch (cacheError) {
        logger.error(
          `🐛🐛 Cache read error in getStatsBreakdown: ${cacheError.message}`,
        );
      }

      const now = new Date();
      const signupsRangeStart = computeMonthRangeStart(now, months);

      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

      const aggregationPipeline = [
        {
          $facet: {
            accountStatus: [
              {
                $group: {
                  _id: { $ifNull: ["$isActive", false] },
                  count: { $sum: 1 },
                },
              },
            ],
            verificationStatus: [
              {
                $group: {
                  _id: { $ifNull: ["$verified", false] },
                  count: { $sum: 1 },
                },
              },
            ],
            organizations: [
              { $match: { organization: { $nin: [null, ""] } } },
              { $group: { _id: "$organization", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: limit },
            ],
            loginActivity: [
              {
                $bucket: {
                  groupBy: { $ifNull: ["$loginCount", 0] },
                  boundaries: [0, 1, 6, 11, 21],
                  default: "21+",
                  output: { count: { $sum: 1 } },
                },
              },
            ],
            signupsOverTime: [
              { $match: { createdAt: { $gte: signupsRangeStart } } },
              {
                $group: {
                  _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                  count: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
            topGroups: [
              { $unwind: "$group_roles" },
              { $group: { _id: "$group_roles.group", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: limit },
              {
                $lookup: {
                  from: "groups",
                  localField: "_id",
                  foreignField: "_id",
                  as: "groupInfo",
                },
              },
              {
                $project: {
                  _id: 0,
                  group: { $arrayElemAt: ["$groupInfo.grp_title", 0] },
                  count: 1,
                },
              },
            ],
            newUsersLast30Days: [
              { $match: { createdAt: { $gte: thirtyDaysAgo } } },
              { $count: "count" },
            ],
            newUsersPrevious30Days: [
              {
                $match: {
                  createdAt: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo },
                },
              },
              { $count: "count" },
            ],
            activeUsersLast30Days: [
              { $match: { lastLogin: { $gte: thirtyDaysAgo } } },
              { $count: "count" },
            ],
            activeUsersPrevious30Days: [
              {
                $match: {
                  lastLogin: { $gte: sixtyDaysAgo, $lt: thirtyDaysAgo },
                },
              },
              { $count: "count" },
            ],
            roles: [
              {
                $project: {
                  roleIds: { $ifNull: ["$group_roles.role", []] },
                },
              },
              { $unwind: "$roleIds" },
              {
                $lookup: {
                  from: "roles",
                  localField: "roleIds",
                  foreignField: "_id",
                  as: "roleInfo",
                },
              },
              {
                $project: {
                  role: { $arrayElemAt: ["$roleInfo.role_name", 0] },
                },
              },
              { $match: { role: { $ne: null } } },
              // Group by resolved role_name (not role _id) so the same role
              // name defined per-network/per-group isn't split into
              // duplicate rows or truncated by $limit before names merge.
              { $group: { _id: "$role", count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: limit },
              { $project: { _id: 0, role: "$_id", count: 1 } },
            ],
            geography: [
              {
                $group: {
                  _id: {
                    $cond: [
                      { $in: [{ $ifNull: ["$country", ""] }, ["", null]] },
                      "Unspecified",
                      "$country",
                    ],
                  },
                  count: { $sum: 1 },
                },
              },
              { $sort: { count: -1 } },
              { $limit: limit },
            ],
            verificationByCohort: [
              { $match: { createdAt: { $gte: signupsRangeStart } } },
              {
                $group: {
                  _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                  total: { $sum: 1 },
                  verified: {
                    $sum: { $cond: [{ $eq: ["$verified", true] }, 1, 0] },
                  },
                },
              },
              { $sort: { _id: 1 } },
            ],
            unverifiedAging: [
              { $match: { verified: { $ne: true } } },
              {
                $bucket: {
                  groupBy: {
                    $divide: [
                      { $subtract: [now, "$createdAt"] },
                      1000 * 60 * 60 * 24,
                    ],
                  },
                  boundaries: [0, 8, 31, 91],
                  default: "90d+",
                  output: { count: { $sum: 1 } },
                },
              },
            ],
          },
        },
      ];

      const results = await UserModel(tenant).aggregate(aggregationPipeline);
      const facets = results[0] || {};

      const accountStatus = { active: 0, inactive: 0 };
      (facets.accountStatus || []).forEach((entry) => {
        if (entry._id === true) accountStatus.active = entry.count;
        else accountStatus.inactive = entry.count;
      });

      const verificationStatus = { verified: 0, unverified: 0 };
      (facets.verificationStatus || []).forEach((entry) => {
        if (entry._id === true) verificationStatus.verified = entry.count;
        else verificationStatus.unverified = entry.count;
      });

      const organizations = (facets.organizations || []).map((entry) => ({
        organization: entry._id,
        count: entry.count,
      }));

      const bucketLabels = { 0: "0", 1: "1-5", 6: "6-10", 11: "11-20" };
      const loginActivity = (facets.loginActivity || []).map((entry) => ({
        range: bucketLabels[entry._id] || "21+",
        count: entry.count,
      }));

      const signupsOverTime = (facets.signupsOverTime || []).map((entry) => ({
        period: entry._id,
        count: entry.count,
      }));

      const topGroups = (facets.topGroups || [])
        .filter((entry) => entry.group)
        .map((entry) => ({ group: entry.group, count: entry.count }));

      const newUsersCurrent = facets.newUsersLast30Days?.[0]?.count || 0;
      const newUsersPrevious = facets.newUsersPrevious30Days?.[0]?.count || 0;
      const activeUsersCurrent = facets.activeUsersLast30Days?.[0]?.count || 0;
      const activeUsersPrevious =
        facets.activeUsersPrevious30Days?.[0]?.count || 0;

      const percentChange = (current, previous) =>
        previous > 0
          ? ((current - previous) / previous) * 100
          : current > 0
            ? 100
            : 0;

      const growth = {
        newUsers: {
          current: newUsersCurrent,
          previous: newUsersPrevious,
          percentChange: percentChange(newUsersCurrent, newUsersPrevious),
        },
        activeUsers: {
          current: activeUsersCurrent,
          previous: activeUsersPrevious,
          percentChange: percentChange(
            activeUsersCurrent,
            activeUsersPrevious,
          ),
        },
      };

      const roles = (facets.roles || [])
        .filter((entry) => entry.role)
        .map((entry) => ({ role: entry.role, count: entry.count }));

      const geography = (facets.geography || []).map((entry) => ({
        country: entry._id,
        count: entry.count,
      }));

      const verificationByCohort = (facets.verificationByCohort || []).map(
        (entry) => ({
          period: entry._id,
          total: entry.total,
          verified: entry.verified,
          verificationRate:
            entry.total > 0 ? (entry.verified / entry.total) * 100 : 0,
        }),
      );

      const agingLabels = { 0: "0-7d", 8: "8-30d", 31: "31-90d" };
      const unverifiedAging = (facets.unverifiedAging || []).map((entry) => ({
        range: agingLabels[entry._id] || "90d+",
        count: entry.count,
      }));

      const data = {
        accountStatus,
        verificationStatus,
        organizations,
        loginActivity,
        signupsOverTime,
        topGroups,
        growth,
        roles,
        geography,
        verificationFunnel: {
          byCohort: verificationByCohort,
          unverifiedAging,
        },
      };

      try {
        await redisSetWithTTLAsync(cacheKey, JSON.stringify(data), 300);
      } catch (cacheError) {
        logger.error(
          `🐛🐛 Cache write error in getStatsBreakdown: ${cacheError.message}`,
        );
      }

      return {
        success: true,
        message: "User statistics breakdown retrieved successfully",
        data,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in getStatsBreakdown: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  // Lightweight, unpaginated contact list behind each User Statistics card
  // (total / active / verified / api). Segments mirror the card definitions.
  // Each row carries `unsubscribed` (email notifications switched off in the
  // local subscriptions collection, the same flag the mailer enforces).
  // Newsletter unsubscribes live only in Mailchimp and are not visible here.
  exportStatsSegment: async (request, next) => {
    try {
      const {
        tenant,
        segment,
        exclude_unsubscribed,
        skip: rawSkip,
        limit: rawLimit,
      } = request.query;
      const skip = Number.isFinite(Number(rawSkip))
        ? Math.max(0, parseInt(rawSkip, 10))
        : 0;
      const limit = Number.isFinite(Number(rawLimit))
        ? Math.min(
            EXPORT_STATS_MAX_LIMIT,
            Math.max(1, parseInt(rawLimit, 10)),
          )
        : EXPORT_STATS_DEFAULT_LIMIT;

      const pipeline = [
        { $match: { email: { $nin: [null, ""] } } },
      ];

      if (segment === "active") {
        pipeline.push({ $match: { isActive: true } });
      } else if (segment === "verified") {
        pipeline.push({ $match: { verified: true } });
      } else if (segment === "api") {
        pipeline.push(
          {
            $lookup: {
              from: "clients",
              localField: "_id",
              foreignField: "user_id",
              as: "clients",
            },
          },
          { $match: { "clients.0": { $exists: true } } },
        );
      }

      pipeline.push(
        {
          $lookup: {
            from: "subscriptions",
            localField: "email",
            foreignField: "email",
            as: "subscription",
          },
        },
        {
          $project: {
            _id: 1,
            email: 1,
            firstName: 1,
            lastName: 1,
            userName: 1,
            organization: 1,
            country: 1,
            isActive: { $ifNull: ["$isActive", false] },
            verified: { $ifNull: ["$verified", false] },
            loginCount: { $ifNull: ["$loginCount", 0] },
            lastLogin: 1,
            createdAt: 1,
            unsubscribed: {
              $eq: [
                { $arrayElemAt: ["$subscription.notifications.email", 0] },
                false,
              ],
            },
          },
        },
      );

      const excludeUnsubscribed = exclude_unsubscribed === true;
      pipeline.push({
        $facet: {
          users: [
            ...(excludeUnsubscribed
              ? [{ $match: { unsubscribed: false } }]
              : []),
            { $sort: { createdAt: -1, _id: -1 } },
            { $skip: skip },
            { $limit: limit },
          ],
          counts: [{ $group: { _id: "$unsubscribed", count: { $sum: 1 } } }],
        },
      });

      const [facets = {}] = await UserModel(tenant)
        .aggregate(pipeline)
        .allowDiskUse(true);

      const users = facets.users || [];
      const countFor = (flag) =>
        ((facets.counts || []).find((c) => c._id === flag) || {}).count || 0;
      const unsubscribedTotal = countFor(true);
      const total = excludeUnsubscribed
        ? countFor(false)
        : countFor(false) + unsubscribedTotal;

      return {
        success: true,
        message: `Successfully retrieved the ${segment} users`,
        data: {
          segment,
          total,
          unsubscribed_total: unsubscribedTotal,
          skip,
          limit,
          has_more: skip + users.length < total,
          users,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in exportStatsSegment: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  listUsersAndAccessRequests: async (request, next) => {
    try {
      const { query, body } = request;
      const { tenant, skip: rawSkip, limit: rawLimit } = { ...body, ...query };
      const skip = Number.isFinite(Number(rawSkip))
        ? Math.max(0, parseInt(rawSkip, 10))
        : 0;
      const limit = Number.isFinite(Number(rawLimit))
        ? Math.max(1, parseInt(rawLimit, 10))
        : 100;
      const filter = generateFilter.users(request, next);

      // Step 1: Get paginated users and total count in one aggregation
      const userAggregationResult = await UserModel(tenant).aggregate([
        { $match: filter },
        {
          $facet: {
            paginatedUsers: [
              { $sort: { _id: 1 } },
              { $skip: skip },
              { $limit: limit },
              // Project necessary fields for the user list and for the subsequent lookup
              {
                $project: {
                  _id: 1,
                  email: 1,
                  firstName: 1,
                  lastName: 1,
                  isActive: 1,
                  jobTitle: 1,
                  verified: 1,
                },
              },
            ],
            totalUsersCount: [{ $count: "count" }],
          },
        },
      ]);

      const paginatedUsers = userAggregationResult[0].paginatedUsers || [];
      const totalCount =
        userAggregationResult[0].totalUsersCount[0]?.count || 0;

      // Step 2: Extract emails from the paginated users
      const paginatedUserEmails = paginatedUsers.map((user) => user.email);

      // Step 3: Fetch access requests only for the paginated users
      const accessRequests = await AccessRequestModel(tenant)
        .find({
          email: { $in: paginatedUserEmails },
        })
        .lean();

      const data = { users: paginatedUsers, access_requests: accessRequests };
      const safeLimit = limit > 0 ? limit : 1;

      return {
        success: true,
        message: "Successfully retrieved the combined results",
        data,
        status: httpStatus.OK,
        meta: {
          total: totalCount,
          skip,
          limit,
          page: Math.floor(skip / safeLimit) + 1,
          pages: Math.ceil(totalCount / safeLimit) || 1,
        },
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  listCache: async (request, next) => {
    try {
      return {
        success: false,
        status: httpStatus.SERVICE_UNAVAILABLE,
        message: "Service Unavailable",
        errors: { message: "Service Temporarily Disabled" },
      };
      let missingDataMessage = "";
      const { query } = request;
      const { tenant, limit, skip } = query;

      try {
        const cacheResult = await Promise.race([
          getCache(request),
          new Promise((resolve) =>
            setTimeout(resolve, 60000, {
              success: false,
              message: "Internal Server Error",
              status: httpStatus.INTERNAL_SERVER_ERROR,
              errors: { message: "Cache timeout" },
            }),
          ),
        ]);

        logObject("Cache result", cacheResult);

        if (cacheResult.success === true) {
          logText(cacheResult.message);
          return cacheResult.data;
        }
      } catch (error) {
        logger.error(`🐛🐛 Internal Server Errors -- ${stringify(error)}`);
      }

      const filter = generateFilter.users(request, next);
      const responseFromListUser = await UserModel(tenant).list(
        {
          filter,
          limit,
          skip,
        },
        next,
      );

      if (responseFromListUser.success === true) {
        const data = responseFromListUser.data;
        logObject("data", data);
        data[0].data = !isEmpty(missingDataMessage) ? [] : data[0].data;

        logText("Setting cache...");

        try {
          const resultOfCacheOperation = await Promise.race([
            setCache(data, request),
            new Promise((resolve) =>
              setTimeout(resolve, 60000, {
                success: false,
                message: "Internal Server Error",
                status: httpStatus.INTERNAL_SERVER_ERROR,
                errors: { message: "Cache timeout" },
              }),
            ),
          ]);
          if (resultOfCacheOperation.success === false) {
            const errors = resultOfCacheOperation.errors
              ? resultOfCacheOperation.errors
              : { message: "Internal Server Error" };
            logger.error(`🐛🐛 Internal Server Error -- ${stringify(errors)}`);
          }
        } catch (error) {
          logger.error(`🐛🐛 Internal Server Errors -- ${stringify(error)}`);
        }

        logText("Cache set.");

        return {
          success: true,
          message: !isEmpty(missingDataMessage)
            ? missingDataMessage
            : isEmpty(data[0].data)
              ? "no users for this search"
              : responseFromListUser.message,
          data,
          status: responseFromListUser.status || "",
          isCache: false,
        };
      } else {
        logger.error(
          `Unable to retrieve events --- ${stringify(
            responseFromListUser.errors,
          )}`,
        );

        const errorObject = responseFromListUser.errors || { message: "" };
        next(
          new HttpError(
            "Internal Server Error",
            responseFromListUser.status || httpStatus.INTERNAL_SERVER_ERROR,
            {
              message: responseFromListUser.message,
              ...errorObject,
            },
          ),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  list: async (request, next) => {
    try {
      const { query } = request;
      const { tenant, limit, skip } = query;

      const filter = generateFilter.users(request, next);
      const response = await UserModel(tenant).list(
        { filter, limit, skip },
        next,
      );

      if (response && response.success && Array.isArray(response.data)) {
        response.data = response.data.map((user) => ({
          ...user,
          onboarding_checklist: computeUserOnboardingChecklist(user),
        }));
      }

      return response;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  getDetailedUserInfo: async (request, next) => {
    try {
      const { query, params } = request;
      const { tenant } = query;
      const { user_id } = params;

      const filter = { _id: user_id };
      const responseFromListUser = await UserModel(tenant).list(
        {
          filter,
          limit: 1,
          skip: 0,
        },
        next,
      );

      return responseFromListUser;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
    }
  },
  update: async (request, next) => {
    try {
      const { query, body, params } = request;
      const { tenant } = { ...body, ...query, ...params };
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      // ── 1. Sanitize the update payload ───────────────────────────────────────

      // Roles, permissions, verification, credentials, billing and the like
      // must never be mutated through this endpoint (see the util for the list).
      const { update: sanitizedUpdate, dropped } =
        removeProtectedUserFields(body);

      // Identity fields are often sent along by clients; only the rest is odd.
      const unexpected = dropped.filter(
        (field) =>
          !["_id", "id", "user_id", "email", "userName"].includes(field),
      );
      if (unexpected.length > 0) {
        logger.warn(
          `User update ignored protected fields: ${unexpected.join(", ")}`,
        );
      }

      // Coerce `interests` to a clean string array.
      if ("interests" in sanitizedUpdate) {
        const interestsValue = sanitizedUpdate.interests;
        if (typeof interestsValue === "string") {
          sanitizedUpdate.interests = interestsValue.trim()
            ? [interestsValue.trim()]
            : [];
        } else if (Array.isArray(interestsValue)) {
          sanitizedUpdate.interests = interestsValue
            .map((item) => (item ? String(item).trim() : ""))
            .filter(Boolean);
        } else {
          delete sanitizedUpdate.interests;
        }
      }

      // Drop keys whose value is explicitly undefined.
      Object.keys(sanitizedUpdate).forEach((key) => {
        if (sanitizedUpdate[key] === undefined) {
          delete sanitizedUpdate[key];
        }
      });

      if (Object.keys(sanitizedUpdate).length === 0) {
        return {
          success: false,
          message: "No updatable fields provided",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "Payload contains no mutable fields" },
        };
      }

      // ── 2. Resolve the target user ────────────────────────────────────────────

      const filter = generateFilter.users(request, next);
      const user = await UserModel(dbTenant)
        .findOne(filter)
        .select("_id email firstName lastName consent")
        .lean();

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
          errors: { message: "User not found" },
        };
      }

      // ── 3. Persist the update ─────────────────────────────────────────────────

      const responseFromModifyUser = await UserModel(dbTenant).modify(
        {
          filter,
          update: { $set: sanitizedUpdate },
        },
        next,
      );

      logObject("responseFromModifyUser", responseFromModifyUser);

      if (responseFromModifyUser.success !== true) {
        return responseFromModifyUser;
      }

      // ── 4. PostHog analytics ──────────────────────────────────────────────────
      //
      // All tracking — including PII — is gated behind the DNT check.
      // PII is additionally gated behind the user's consent and the global
      // ANALYTICS_PII_ENABLED flag.

      try {
        const distinctId = (user && user._id && user._id.toString()) || null;
        if (distinctId) {
          const dnt =
            request?.headers?.["dnt"] === "1" ||
            request?.headers?.["sec-gpc"] === "1";

          if (!dnt) {
            const allowPII = String(constants.ANALYTICS_PII_ENABLED) === "true";
            const userConsented =
              user.consent && user.consent.analytics === true;
            const userProperties = {};

            const baseProperties = ["organization", "jobTitle", "website"];
            for (const key of baseProperties) {
              if (Object.prototype.hasOwnProperty.call(sanitizedUpdate, key)) {
                userProperties[key] = sanitizedUpdate[key];
              }
            }

            if (allowPII && userConsented) {
              if (
                Object.prototype.hasOwnProperty.call(
                  sanitizedUpdate,
                  "firstName",
                )
              ) {
                userProperties.firstName = sanitizedUpdate.firstName;
              }
              if (
                Object.prototype.hasOwnProperty.call(
                  sanitizedUpdate,
                  "lastName",
                )
              ) {
                userProperties.lastName = sanitizedUpdate.lastName;
              }
            }

            if (Object.keys(userProperties).length > 0) {
              // analyticsService.identify is synchronous and internally handles its own errors.
              analyticsService.identify(distinctId, userProperties);
            }
          }
        }
      } catch (analyticsError) {
        logger.error(
          `PostHog identify/update error: ${analyticsError.message}`,
        );
      }

      // ── 5. Build response data ────────────────────────────────────────────────

      const emailUpdatePayload = { ...sanitizedUpdate };

      const apiResponseData = responseFromModifyUser.data.toJSON
        ? responseFromModifyUser.data.toJSON()
        : responseFromModifyUser.data;

      // Only send emails in production. Any other value — including unset,
      // null, or empty string — is treated as non-production and skips email.
      if (constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT") {
        return {
          success: true,
          message: responseFromModifyUser.message,
          data: apiResponseData,
        };
      }

      // Some accounts (e.g. phone-only Firebase sign-ups) have no email.
      // mailer.update requires `email` and will call `next` with a 400 if it's
      // missing, so skip the notification flow entirely in that case rather
      // than surfacing a misleading follow-up error.
      if (!user.email) {
        return {
          success: true,
          message: responseFromModifyUser.message,
          data: apiResponseData,
        };
      }

      // ── 6. Conditional email notification ─────────────────────────────────────
      //
      // Only send the "Your AirQo Account Updated" email when a user-facing
      // identity/contact field has changed. Updates to internal or preference
      // fields (e.g. jobTitle, interests, website) complete silently with no
      // email. email and password changes are deliberately excluded here since
      // they already trigger their own dedicated notifications elsewhere
      // (verification / password-reset emails).
      //
      // hasOwnProperty is used intentionally — a field set to "" or null still
      // warrants a notification. Only its complete absence from the payload skips it.
      //
      // To notify on additional fields in future, add them to this array.
      const NOTIFIABLE_FIELDS = [
        "firstName",
        "lastName",
        "profilePicture",
        "phoneNumber",
      ];
      const hasNotifiableChange = NOTIFIABLE_FIELDS.some((field) =>
        Object.prototype.hasOwnProperty.call(emailUpdatePayload, field),
      );

      if (!hasNotifiableChange) {
        return {
          success: true,
          message: responseFromModifyUser.message,
          data: apiResponseData,
        };
      }

      // ── 7. Send notification email ────────────────────────────────────────────
      //
      // Prefer updated name values from the payload so the email salutation
      // reflects the new name when firstName/lastName are part of this update.
      // Fall back to the pre-update values from `user` for unchanged fields.
      const emailFirstName = Object.prototype.hasOwnProperty.call(
        emailUpdatePayload,
        "firstName",
      )
        ? emailUpdatePayload.firstName
        : user.firstName;

      const emailLastName = Object.prototype.hasOwnProperty.call(
        emailUpdatePayload,
        "lastName",
      )
        ? emailUpdatePayload.lastName
        : user.lastName;

      const responseFromSendEmail = await mailer.update(
        {
          email: user.email,
          firstName: emailFirstName,
          lastName: emailLastName,
          updatedUserDetails: emailUpdatePayload,
        },
        next,
      );

      if (responseFromSendEmail && responseFromSendEmail.success === true) {
        return {
          success: true,
          message: responseFromModifyUser.message,
          data: apiResponseData,
        };
      } else if (
        responseFromSendEmail &&
        responseFromSendEmail.success === false
      ) {
        return responseFromSendEmail;
      } else {
        logger.error("mailer.update did not return a response");
        return next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            { message: "Failed to send update email" },
          ),
        );
      }
    } catch (error) {
      logObject("the util error", error);
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  lookUpFirebaseUser: async (request, next) => {
    try {
      const { body } = request;
      const { email, phoneNumber, providerId, providerUid } = body;
      let userIdentificationArray = [];

      if (isEmpty(email) && !isEmpty(phoneNumber)) {
        userIdentificationArray.push({ phoneNumber });
      } else if (!isEmpty(email) && isEmpty(phoneNumber)) {
        userIdentificationArray.push({ email });
      } else {
        userIdentificationArray.push({ phoneNumber });
        userIdentificationArray.push({ email });
      }

      const getUsersResult = await firebaseAuth.getAuth().getUsers(userIdentificationArray);
      logObject("getUsersResult", getUsersResult);

      const successResponses = getUsersResult.users.map((userRecord) => ({
        success: true,
        message: "Successfully fetched user data",
        status: httpStatus.OK,
        data: [],
        userRecord,
      }));

      const errorResponses = getUsersResult.notFound.map((user_identifier) => ({
        success: false,
        message: "Unable to find users corresponding to these identifiers",
        status: httpStatus.NOT_FOUND,
        data: user_identifier,
      }));

      return [...successResponses, ...errorResponses];
    } catch (error) {
      logObject("Internal Server Error", error);
      if (typeof next === "function") {
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            { message: error.message },
          ),
        );
      }
      return [
        {
          success: false,
          message: "Internal Server Error",
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: { message: error.message },
        },
      ];
    }
  },
  createFirebaseUser: async (request, next) => {
    try {
      const { body } = request;
      const { email, password, phoneNumber } = body;
      logText("createFirebaseUser util......");

      // Check if either email or phoneNumber is provided
      if (isEmpty(email) && isEmpty(phoneNumber)) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Please provide either email or phoneNumber",
          }),
        );
        // return [
        //   {
        //     success: false,
        //     message: "Please provide either email or phoneNumber",
        //     status: httpStatus.BAD_REQUEST,
        //   },
        // ];
      }

      if (!isEmpty(email) && isEmpty(phoneNumber) && isEmpty(password)) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "password must be provided when using email",
          }),
        );

        // return [
        //   {
        //     success: false,
        //     message: "Bad Request",
        //     errors: { message: "password must be provided when using email" },
        //     status: httpStatus.BAD_REQUEST,
        //   },
        // ];
      }

      // Create the user object with either email or phoneNumber
      let userObject;
      if (!isEmpty(email)) {
        userObject = {
          email,
          password, // Password is required when creating a user with email
        };
      } else {
        userObject = {
          phoneNumber,
        };
      }

      // Create the user using the createUser method from Firebase Auth
      const userRecord = await firebaseAuth.getAuth().createUser(userObject);

      // Extract the user ID from the created user record
      const { uid } = userRecord;

      // You can add more data to the userRecord using the update method if needed
      // For example, to set custom claims, use: await updateCustomClaims(firebaseAuth.getAuth(), uid, { isAdmin: true });

      // Return the success response with the user ID
      return [
        {
          success: true,
          message: "User created successfully",
          status: httpStatus.CREATED,
          data: { uid },
        },
      ];
    } catch (error) {
      logObject("Internal Server Error:", error);
      logObject("error.code", error.code);
      if (error.code && error.code === "auth/email-already-exists") {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: error.message,
          }),
        );
      }

      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
      // return [
      //   {
      //     success: false,
      //     message: "Internal Server Error",
      //     errors: { message: error.message },
      //     status: httpStatus.INTERNAL_SERVER_ERROR,
      //   },
      // ];
    }
  },
  syncAnalyticsAndMobile: async (request, next) => {
    try {
      const { body, query } = request;
      const { tenant } = query;
      const { email, phoneNumber, firebase_uid } = body;
      let { firstName, lastName } = body;
      const password = accessCodeGenerator.generate(
        constants.RANDOM_PASSWORD_CONFIGURATION(10),
      );

      const userExistsLocally = await UserModel(tenant).findOne({
        $or: [{ email }],
      });

      if (!userExistsLocally) {
        let newAnalyticsUserDetails = {};
        newAnalyticsUserDetails.firebase_uid = firebase_uid;
        newAnalyticsUserDetails.userName = email;
        newAnalyticsUserDetails.email = email;
        newAnalyticsUserDetails.phoneNumber = phoneNumber || null;
        newAnalyticsUserDetails.firstName = firstName || "Unknown";
        newAnalyticsUserDetails.lastName = lastName || "Unknown";
        newAnalyticsUserDetails.password = password;

        logObject("newAnalyticsUserDetails:", newAnalyticsUserDetails);

        const responseFromCreateUser = await UserModel(tenant).register(
          newAnalyticsUserDetails,
          next,
        );
        if (responseFromCreateUser.success === true) {
          const createdUser = await responseFromCreateUser.data;
          logObject("created user in util", createdUser._doc);
          if (firstName === "Unknown" || firstName === undefined) {
            firstName = "User";
          }
          if (lastName === "Unknown" || lastName === undefined) {
            lastName = "";
          }

          const responseFromSendEmail = await mailer.user(
            {
              firstName,
              lastName,
              email,
              password,
              tenant,
              type: "user",
            },
            next,
          );
          logObject("responseFromSendEmail", responseFromSendEmail);
          if (responseFromSendEmail.success === false) {
            return responseFromSendEmail;
          }
        } else if (responseFromCreateUser.success === false) {
          return responseFromCreateUser;
        }
        return {
          success: true,
          message: "User created successfully.",
          status: httpStatus.CREATED,
          user: responseFromCreateUser.data,
          syncOperation: "Created",
        };
      } else if (userExistsLocally) {
        let updatedAnalyticsUserDetails = {};
        updatedAnalyticsUserDetails.firebase_uid = firebase_uid;
        if (!userExistsLocally.phoneNumber) {
          updatedAnalyticsUserDetails.phoneNumber = phoneNumber || null;
        }
        if (!userExistsLocally.firstName) {
          updatedAnalyticsUserDetails.firstName = firstName || "Unknown";
        }
        if (!userExistsLocally.lastName) {
          updatedAnalyticsUserDetails.lastName = lastName || "Unknown";
        }

        const responseFromUpdateUser = await UserModel(tenant).modify(
          {
            filter: { _id: userExistsLocally._id },
            update: updatedAnalyticsUserDetails,
          },
          next,
        );
        const updatedUser = await UserModel(tenant).list(
          {
            filter: { _id: userExistsLocally._id },
          },
          next,
        );

        if (responseFromUpdateUser.success === true) {
          logObject("updated user in util", updatedUser);
          return {
            success: true,
            message: "User updated successfully.",
            status: httpStatus.OK,
            user: updatedUser.data,
            syncOperation: "Updated",
          };
        }
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  signUpWithFirebase: async (request, next) => {
    try {
      const { body, query } = request;
      const { tenant } = query;
      const { email, phoneNumber, firstName, lastName, userName, password } =
        body;

      // Step 1: Check if the user exists on Firebase using lookUpFirebaseUser function
      const firebaseUserResponse =
        await createUserModule.lookUpFirebaseUser(request);
      logObject("firebaseUserResponse[0]:", firebaseUserResponse[0]);

      if (
        firebaseUserResponse[0].success === true &&
        firebaseUserResponse[0].data.length > 0
      ) {
        // Step 2: User exists on Firebase, send error message

        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message:
              "User already exists on Firebase. Please login using Firebase.",
          }),
        );
      } else {
        // Step 3: User does not exist on Firebase, create user on Firebase first
        // Create the user on Firebase using createFirebaseUser function
        const firebaseCreateResponse =
          await createUserModule.createFirebaseUser({
            body: { email, phoneNumber, password },
          });
        logObject("firebaseCreateResponse[0]:", firebaseCreateResponse[0]);

        if (firebaseCreateResponse[0].success === false) {
          return firebaseCreateResponse[0];
        } else if (firebaseCreateResponse[0].success === true) {
          // Step 4: Firebase user created successfully, proceed with local user creation
          // Check if user exists locally in your MongoDB using UserModel
          const userExistsLocally = await UserModel(tenant).findOne({
            $or: [{ email }, { phoneNumber }],
          });

          if (!userExistsLocally) {
            // User does not exist locally, perform create operation
            let newAnalyticsUserDetails = {
              ...(!isEmpty(phoneNumber) && { phoneNumber }),
            };
            newAnalyticsUserDetails.userName = userName || email;
            newAnalyticsUserDetails.firstName = firstName || "Unknown";
            newAnalyticsUserDetails.lastName = lastName || "Unknown";
            newAnalyticsUserDetails.password = accessCodeGenerator.generate(
              constants.RANDOM_PASSWORD_CONFIGURATION(10),
            );

            logObject("newAnalyticsUserDetails:", newAnalyticsUserDetails);
            const newUser = await UserModel(tenant).create(
              newAnalyticsUserDetails,
            );
            return {
              success: true,
              message: "User created successfully.",
              status: httpStatus.CREATED,
              data: newUser,
            };
          }
        }
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  generateMobileUserCacheID: (request) => {
    const { tenant } = request.query;
    const { context } = request;
    if (isEmpty(context) || isEmpty(tenant)) {
      logger.error(`the request is either missing the context or the tenant`);

      next(
        new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
          message: "the request is either missing the context or tenant",
        }),
      );
    }
    return `${context}_${tenant}`;
  },
  setMobileUserCache: async ({ data, cacheID } = {}, next) => {
    try {
      logObject("cacheID supplied to setMobileUserCache", cacheID);
      // Use the consistent wrapper function
      const result = await redisSetWithTTLAsync(cacheID, stringify(data), 3600);
      return result;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  getMobileUserCache: async (cacheID, next) => {
    try {
      logText("we are getting the cache......");
      logObject("cacheID supplied", cacheID);

      const result = await redisGetAsync(cacheID);
      logObject("ze result....", result);
      if (isEmpty(result)) {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message:
              "Invalid Request -- Either Token or Email provided is invalid",
          }),
        );
      }
      return JSON.parse(result);
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  deleteCachedItem: async (cacheID, next) => {
    try {
      const result = await redisDelAsync(cacheID);
      return {
        success: true,
        data: { numberOfDeletedKeys: result },
        message: "successfully deleted the cached item",
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return {
        success: false,
        message: "Internal Server Error",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },
  loginWithFirebase: async (request, next) => {
    try {
      const { body } = request;
      const { email } = body;

      // Step 1: Check if the user exists on Firebase using lookUpFirebaseUser function
      const firebaseUserResponse =
        await createUserModule.lookUpFirebaseUser(request);
      logObject("firebaseUserResponse[0]...", firebaseUserResponse[0]);
      if (
        firebaseUserResponse &&
        firebaseUserResponse.length > 0 &&
        firebaseUserResponse[0].success === true &&
        !isEmpty(firebaseUserResponse[0].userRecord)
      ) {
        // Step 2: User exists on Firebase, update or create locally using UserModel
        const firebaseUser = firebaseUserResponse[0].userRecord;
        logObject("firebaseUser", firebaseUser);
        logObject("firebaseUser.uid", firebaseUser.uid);
        const firebase_uid = firebaseUser.uid;

        // Generate the custom token
        const token = generateNumericToken(5);

        let generateCacheRequest = Object.assign({}, request);
        const userIdentifier = firebaseUser.email
          ? firebaseUser.email
          : firebaseUser.phoneNumber;
        generateCacheRequest.context = userIdentifier;
        const cacheID =
          createUserModule.generateMobileUserCacheID(generateCacheRequest);
        logObject("cacheID", cacheID);
        if (cacheID.success && cacheID.success === false) {
          return cacheID;
        } else {
          const data = {
            token,
            ...firebaseUser,
          };

          const responseFromSettingCache =
            await createUserModule.setMobileUserCache(data, cacheID);
          if (
            responseFromSettingCache.success &&
            responseFromSettingCache.success === false
          ) {
            return responseFromSettingCache;
          } else {
            logObject("Cache set successfully", responseFromSettingCache);
            logObject("token", token);

            const responseFromSendEmail = await mailer.verifyMobileEmail(
              {
                token,
                email,
                firebase_uid,
              },
              next,
            );

            if (responseFromSendEmail) {
              logObject("responseFromSendEmail", responseFromSendEmail);
              if (responseFromSendEmail.success === true) {
                return {
                  success: true,
                  message: "An Email sent to your account, please verify",
                  data: firebaseUser,
                  status: responseFromSendEmail.status
                    ? responseFromSendEmail.status
                    : "",
                };
              } else if (responseFromSendEmail.success === false) {
                return responseFromSendEmail;
              }
            } else {
              logger.error(
                "mailer.verifyMobileEmail did not return a response",
              );
              return next(
                new HttpError(
                  "Internal Server Error",
                  httpStatus.INTERNAL_SERVER_ERROR,
                  { message: "Failed to send after email verification email" },
                ),
              );
            }
          }
        }
      } else {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Unable to Login, User does not exist on Firebase",
          }),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  verifyFirebaseCustomToken: async (request, next) => {
    try {
      logText("we are in verifying things");
      const { tenant } = request.query;
      const { email, phoneNumber, token } = request.body;

      let generateCacheRequest = Object.assign({}, request);
      const userIdentifier = email ? email : phoneNumber;
      generateCacheRequest.context = userIdentifier;

      const cacheID =
        createUserModule.generateMobileUserCacheID(generateCacheRequest);
      logObject("the cacheID search results", cacheID);

      if (cacheID.success && cacheID.success === false) {
        return cacheID;
      }

      const cachedData = await createUserModule.getMobileUserCache(
        cacheID,
        next,
      );

      if (!cachedData) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Invalid or expired token",
          }),
        );
      }

      if (cachedData.success === false) {
        return cachedData;
      } else {
        logObject("the cachedData", cachedData);

        if (!isEmpty(cachedData.token) && cachedData.token !== token) {
          return next(
            new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
              message: "Either Token or Email are Incorrect",
            }),
          );
        }

        const firebaseUser = cachedData;

        if (!firebaseUser.email && !firebaseUser.phoneNumber) {
          return next(
            new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
              message: "Email or phoneNumber is required.",
            }),
          );
        }

        let filter = {};
        if (email) {
          filter.email = email;
        }
        if (phoneNumber) {
          filter.phoneNumber = phoneNumber;
        }
        const userExistsLocally = await UserModel(tenant)
          .findOne(filter)
          .exec();

        logObject("userExistsLocally", userExistsLocally);

        if (userExistsLocally) {
          const updatedFields = {};
          if (
            typeof firebaseUser.firstName === "string" &&
            firebaseUser.firstName.trim()
          ) {
            updatedFields.firstName = firebaseUser.firstName.trim();
          }
          if (
            typeof firebaseUser.lastName === "string" &&
            firebaseUser.lastName.trim()
          ) {
            updatedFields.lastName = firebaseUser.lastName.trim();
          }
          const updatedUser = isEmpty(updatedFields)
            ? null
            : await UserModel(tenant).updateOne(
                { _id: userExistsLocally._id },
                {
                  $set: updatedFields,
                },
                { runValidators: true, context: "query" },
              );
          logObject("updatedUser", updatedUser);
          const responseFromDeleteCachedItem =
            await createUserModule.deleteCachedItem(cacheID, next);
          logObject(
            "responseFromDeleteCachedItem after updating existing user",
            responseFromDeleteCachedItem,
          );
          if (
            responseFromDeleteCachedItem &&
            responseFromDeleteCachedItem.success === true
          ) {
            return {
              success: true,
              message: "Successful login!",
              status: httpStatus.CREATED,
              data: userExistsLocally.toAuthJSON(),
            };
          } else {
            return next(
              new HttpError(
                "Internal Sever Error",
                httpStatus.INTERNAL_SERVER_ERROR,
                {
                  message:
                    "Unable to delete the token after successful operation",
                },
              ),
            );
          }
        } else {
          // User does not exist locally, perform create operation
          logText("this user does not exist locally");
          const generatedUserName =
            firebaseUser.displayName || firebaseUser.email;
          const generatedFirstName = firebaseUser.firstName || "Unknown";
          const generatedLastName = firebaseUser.lastName || "Unknown";
          const generatedPassword = accessCodeGenerator.generate(
            constants.RANDOM_PASSWORD_CONFIGURATION(10),
          );
          const generatedProfilePicture = firebaseUser.photoURL || "";
          const newUser = await UserModel(tenant).create({
            email: firebaseUser.email,
            phoneNumber: firebaseUser.phoneNumber,
            firstName: generatedFirstName,
            lastName: generatedLastName,
            userName: generatedUserName,
            password: generatedPassword,
            firebase_uid: firebaseUser.uid,
            profilePicture: generatedProfilePicture,
          });
          logObject("newUser", newUser);
          const responseFromDeleteCachedItem =
            await createUserModule.deleteCachedItem(cacheID, next);
          logObject(
            "responseFromDeleteCachedItem after creating new user",
            responseFromDeleteCachedItem,
          );
          if (
            responseFromDeleteCachedItem &&
            responseFromDeleteCachedItem.success === true
          ) {
            return {
              success: true,
              message: "Successful login!",
              status: httpStatus.CREATED,
              data: newUser.toAuthJSON(),
            };
          } else {
            return next(
              new HttpError(
                "Internal Sever Error",
                httpStatus.INTERNAL_SERVER_ERROR,
                {
                  message:
                    "Unable to delete the token after successful operation",
                },
              ),
            );
          }
        }
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  generateSignInWithEmailLink: async (request, next) => {
    try {
      const { body, query } = request;
      const { email } = body;
      const { purpose } = query;
      const tenant = (query && query.tenant) || "airqo";

      const userExists = await UserModel(tenant).exists({ email });
      if (!userExists) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message:
              "Sorry, the provided email does not belong to a registered user. Please make sure you have entered the correct information or sign up for a new account.",
          }),
        );
      }

      const responseFromGenerateToken = createUserModule.generateResetToken();
      if (responseFromGenerateToken.success !== true) {
        return responseFromGenerateToken;
      }
      const signInToken = responseFromGenerateToken.data;

      const responseFromModifyUser = await UserModel(tenant).modify(
        {
          filter: { email },
          update: {
            signInToken,
            signInTokenExpires: Date.now() + 15 * 60 * 1000,
          },
        },
        next,
      );
      if (!responseFromModifyUser || responseFromModifyUser.success !== true) {
        return responseFromModifyUser;
      }

      const link = `${constants.SIGN_IN_LINK}?token=${signInToken}&email=${encodeURIComponent(email)}`;

      let responseFromSendEmail = {};
      let token = 10000;
      if (email !== constants.EMAIL) {
        token = generateNumericToken(5);
      }
      if (purpose === "mobileAccountDelete") {
        responseFromSendEmail = await mailer.deleteMobileAccountEmail(
          {
            email,
            token,
          },
          next,
        );
      }
      if (purpose === "auth") {
        responseFromSendEmail = await mailer.authenticateEmail(
          { email, token },
          next,
        );
      }
      if (purpose === "login") {
        responseFromSendEmail = await mailer.signInWithEmailLink(
          { email, token, link },
          next,
        );
      }

      if (responseFromSendEmail && responseFromSendEmail.success === true) {
        return {
          success: true,
          message: "process successful, check your email for token",
          status: httpStatus.OK,
          // The sign-in code goes out by email only. `link` and
          // `emailLinkCode` stay in the response for existing clients, but
          // must never carry it.
          data: {
            link: constants.SIGN_IN_LINK || "",
            token,
            email,
            emailLinkCode: "",
          },
        };
      } else {
        logger.error(`email sending process unsuccessful`);
        const errorObject =
          responseFromSendEmail && responseFromSendEmail.errors
            ? responseFromSendEmail.errors
            : {};
        return next(
          new HttpError(
            "Internal Sever Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            {
              message: "email sending process unsuccessful",
              ...errorObject,
            },
          ),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  completeSignInWithEmailLink: async (request, next) => {
    try {
      const { email, token } = request.body;
      const tenant = (request.query && request.query.tenant) || "airqo";

      const validLink = {
        email,
        signInToken: token,
        signInTokenExpires: { $gt: new Date() },
      };
      const completeLogin = () =>
        createUserModule.loginWithEnhancedTokens(
          { body: { email }, query: request.query, headers: request.headers },
          next,
          { skipPasswordCheck: true },
        );

      // Login refuses an account whose email isn't confirmed, so leave its
      // link unspent: it still works once the email has been confirmed.
      const linkOwner = await UserModel(tenant).findOne(validLink);
      if (
        linkOwner &&
        !createUserModule._handleVerification(linkOwner).shouldProceed
      ) {
        return await completeLogin();
      }

      const user = await UserModel(tenant).findOneAndUpdate(
        validLink,
        {
          $set: {
            signInToken: null,
            signInTokenExpires: null,
          },
        },
        { new: true, context: "query" },
      );

      if (!user) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "This sign-in link is invalid or has expired.",
          }),
        );
      }

      return await completeLogin();
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  getDashboardAnalyticsFromCache: async (request, next) => {
    try {
      const { tenant } = request.query;
      const analyticsData = await DashboardAnalyticsModel(tenant)
        .findOne({ tenant })
        .lean();

      if (analyticsData) {
        return {
          success: true,
          message: "Analytics retrieved successfully",
          data: analyticsData,
          status: httpStatus.OK,
        };
      } else {
        // Data is not yet available. The cron job will populate this soon.
        return next(
          new HttpError("Service Unavailable", httpStatus.SERVICE_UNAVAILABLE, {
            message:
              "Analytics data is currently being generated. Please try again in a few moments.",
          }),
        );
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in getDashboardAnalyticsFromCache: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  getDashboardAnalyticsDirect: async (request, next) => {
    try {
      const { tenant } = request.query;
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const twoMonthsAgo = new Date();
      twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);
      const startOfTwoMonthsAgo = new Date(
        twoMonthsAgo.getFullYear(),
        twoMonthsAgo.getMonth(),
        1,
      );
      const endOfTwoMonthsAgo = new Date(
        twoMonthsAgo.getFullYear(),
        twoMonthsAgo.getMonth() + 1,
        0,
      );

      const aggregationPipeline = [
        {
          $facet: {
            totalUsers: [{ $count: "count" }],
            dailyActiveUsers: [
              { $match: { lastLogin: { $gte: twentyFourHoursAgo } } },
              { $count: "count" },
            ],
            dailyActiveUsersTwoMonthsAgo: [
              {
                $match: {
                  lastLogin: {
                    $gte: startOfTwoMonthsAgo,
                    $lte: endOfTwoMonthsAgo,
                  },
                },
              },
              { $count: "count" },
            ],
            featureAdoption: [
              {
                $group: {
                  _id: null,
                  total: { $sum: 1 },
                  withInterests: {
                    $sum: {
                      $cond: [
                        {
                          $gt: [{ $size: { $ifNull: ["$interests", []] } }, 0],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            userContribution: [
              {
                $group: {
                  _id: null,
                  total: { $sum: 1 },
                  withProfilePicture: {
                    $sum: {
                      $cond: [{ $ifNull: ["$profilePicture", false] }, 1, 0],
                    },
                  },
                  withDescription: {
                    $sum: {
                      $cond: [{ $ifNull: ["$description", false] }, 1, 0],
                    },
                  },
                },
              },
            ],
            sessionDurationProxy: [
              {
                $group: {
                  _id: null,
                  averageLoginCount: { $avg: "$loginCount" },
                },
              },
            ],
            userSegments: [
              { $unwind: "$interests" },
              {
                $group: {
                  _id: "$interests",
                  count: { $sum: 1 },
                  averageLoginCount: { $avg: "$loginCount" },
                },
              },
              { $sort: { count: -1 } },
            ],
            behavioralInsights: [
              {
                $group: {
                  _id: null,
                  usersWithProfilePic: {
                    $sum: { $cond: ["$profilePicture", 1, 0] },
                  },
                },
              },
            ],
          },
        },
      ];

      const results = await UserModel(tenant).aggregate(aggregationPipeline);
      const analytics = results[0];

      const totalUsers = analytics.totalUsers[0]?.count || 0;
      const dau = analytics.dailyActiveUsers[0]?.count || 0;
      const featureAdoption = analytics.featureAdoption[0] || {};
      const dauTwoMonthsAgo =
        analytics.dailyActiveUsersTwoMonthsAgo[0]?.count || 0;
      const { withInterests = 0 } = analytics.featureAdoption[0] || {};
      const { withProfilePicture = 0, withDescription = 0 } =
        analytics.userContribution[0] || {};
      const { averageLoginCount = 0 } = analytics.sessionDurationProxy[0] || {};
      const userSegments = analytics.userSegments || [];
      const behavioralInsights = analytics.behavioralInsights[0] || {};

      const dauChange =
        dauTwoMonthsAgo > 0
          ? ((dau - dauTwoMonthsAgo) / dauTwoMonthsAgo) * 100
          : dau > 0
            ? 100
            : 0;

      const response = {
        userSatisfaction: null, // Placeholder
        dailyActiveUsers: dau,
        dailyActiveUsersChange: dauChange,
        featureAdoptionRate:
          totalUsers > 0 ? (withInterests / totalUsers) * 100 : 0,
        featureAdoptionRateChange: null, // Placeholder
        extendedUserSessionDuration: averageLoginCount,
        increasedUserDataContribution:
          totalUsers > 0
            ? ((withProfilePicture + withDescription) / (totalUsers * 2)) * 100
            : 0,
        stakeholderDecisionMaking: null, // Placeholder
        userSegments: userSegments.map((segment) => ({
          segment: segment._id,
          userCount: segment.count,
          engagementScore: segment.averageLoginCount || 0,
          trends: "Stable",
          recommendations: `Target ${segment._id} with specific content.`,
        })),
        behavioralInsights: {
          usersWithProfilePic: behavioralInsights.usersWithProfilePic || 0,
          profilePicAdoptionRate:
            totalUsers > 0
              ? (behavioralInsights.usersWithProfilePic / totalUsers) * 100
              : 0,
        },
      };

      return {
        success: true,
        message: "Live dashboard analytics retrieved successfully",
        data: response,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in getDashboardAnalyticsDirect: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  initiateAccountDeletion: async (request, next) => {
    try {
      logObject("the request query in initiateAccountDeletion", request.query);
      const { tenant } = request.query;
      const { email } = request.body;
      const user = request.user;

      logObject("the tenant in initiateAccountDeletion", tenant);

      if (user.email.toLowerCase() !== email.toLowerCase()) {
        return {
          success: false,
          message: "Forbidden",
          status: httpStatus.FORBIDDEN,
          errors: {
            message: "You can only initiate deletion for your own account.",
          },
        };
      }

      const responseFromGenerateResetToken =
        createUserModule.generateResetToken();
      if (!responseFromGenerateResetToken.success) {
        return responseFromGenerateResetToken;
      }

      const token = responseFromGenerateResetToken.data;
      const update = {
        deletionToken: token,
        deletionTokenExpires: Date.now() + 3600000, // 1 hour
      };

      const responseFromModifyUser = await UserModel(tenant).modify(
        {
          filter: { _id: user._id },
          update,
        },
        next,
      );

      if (responseFromModifyUser.success) {
        const mailerResponse = await mailer.sendAccountDeletionConfirmation({
          email: user.email,
          token,
          tenant,
          firstName: user.firstName,
        });

        if (mailerResponse.success) {
          return {
            success: true,
            message:
              "Account deletion process initiated. Please check your email for a confirmation link.",
            status: httpStatus.OK,
          };
        } else {
          return mailerResponse;
        }
      } else {
        return responseFromModifyUser;
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in initiateAccountDeletion: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  initiateMobileAccountDeletion: async (request, next) => {
    try {
      const { tenant: tenantFromQuery } = request.query;
      const tenant = tenantFromQuery || constants.DEFAULT_TENANT;
      const { email } = request.body;
      const user = request.user;

      if (user.email.toLowerCase() !== email.toLowerCase()) {
        return {
          success: false,
          message: "Forbidden",
          status: httpStatus.FORBIDDEN,
          errors: {
            message: "You can only initiate deletion for your own account.",
          },
        };
      }

      const token = generateNumericToken(5); // 5-digit code
      const update = {
        deletionToken: token,
        deletionTokenExpires: Date.now() + 3600000, // 1 hour
      };

      const responseFromModifyUser = await UserModel(tenant).modify(
        {
          filter: { _id: user._id },
          update,
        },
        next,
      );

      if (responseFromModifyUser.success) {
        const mailerResponse = await mailer.sendMobileAccountDeletionCode({
          email: user.email,
          token,
          firstName: user.firstName,
        });

        if (mailerResponse.success) {
          return {
            success: true,
            message:
              "Account deletion process initiated. Please check your email for a 5-digit confirmation code.",
            status: httpStatus.OK,
          };
        } else {
          return mailerResponse;
        }
      } else {
        return responseFromModifyUser;
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in initiateMobileAccountDeletion: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  confirmMobileAccountDeletion: async (request, next) => {
    // This re-uses the logic from the web confirmation, but is called from a different route.
    // The logic is identical because it just needs a token and tenant.
    // The mobile app will pass the numeric code as the token.
    return createUserModule.confirmAccountDeletion(request, next);
  },

  confirmAccountDeletion: async (request, next) => {
    try {
      const { tenant } = request.query;
      const token = request.params.token || request.body.token;
      const authenticatedUser = request.user; // This may be undefined for mobile flow
      const timeZone = moment.tz.guess();

      // If user is authenticated (web flow), verify the token belongs to them.
      // Otherwise (mobile flow), just find a valid token.
      const filter = authenticatedUser
        ? {
            _id: authenticatedUser._id,
            deletionToken: token,
            deletionTokenExpires: { $gt: moment().tz(timeZone).toDate() },
          }
        : {
            deletionToken: token,
            deletionTokenExpires: { $gt: moment().tz(timeZone).toDate() },
          };

      const user = await UserModel(tenant).findOne(filter).lean();

      if (!user) {
        return {
          success: false,
          message: "Invalid or expired token",
          status: httpStatus.BAD_REQUEST,
          errors: {
            message:
              "Your account deletion token is invalid or has expired. Please try again.",
          },
        };
      }

      const deleteRequest = {
        query: { tenant, id: user._id.toString() },
      };

      const deletionResult = await createUserModule.delete(deleteRequest);

      if (deletionResult.success) {
        await mailer.sendAccountDeletionSuccess({
          email: user.email,
          firstName: user.firstName,
        });
        return {
          success: true,
          message: "Your account has been successfully deleted.",
          status: httpStatus.OK,
        };
      } else {
        return deletionResult;
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in confirmAccountDeletion: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
    }
  },

  delete: async (request) => {
    try {
      const { tenant } = request.query;
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;
      const filter = generateFilter.users(request);
      const userId = filter._id;
      const responseFromCascadeDeletion = await cascadeUserDeletion({
        userId,
        tenant,
      });
      if (
        responseFromCascadeDeletion &&
        responseFromCascadeDeletion.success === true
      ) {
        const responseFromRemoveUser = await UserModel(dbTenant).remove({
          filter,
        });
        return responseFromRemoveUser;
      } else {
        return responseFromCascadeDeletion;
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      if (error instanceof HttpError) {
        throw error;
      }
      throw new HttpError(
        "Internal Server Error",
        httpStatus.INTERNAL_SERVER_ERROR,
        { message: error.message },
      );
    }
  },

  registerMobileUser: async (request, next) => {
    try {
      const { tenant, email, firstName, lastName, password } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      // ── STEP 1: Enhanced input validation ─────────────────────────────────────
      if (!email || typeof email !== "string" || !firstName || !password) {
        return {
          success: false,
          message: "Missing required fields for mobile registration",
          errors: {
            email: !email ? "Email is required" : undefined,
            firstName: !firstName ? "First name is required" : undefined,
            password: !password ? "Password is required" : undefined,
          },
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ── STEP 2: Distributed flood protection ──────────────────────────────────
      const floodCheck = await dbRateLimiter(
        dbTenant,
        normalizedEmail,
        "mobile_registration_attempt",
        RATE_LIMIT_WINDOWS.MOBILE_REGISTRATION_MS,
      );

      if (!floodCheck.allowed) {
        const remainingSecs =
          Math.ceil(floodCheck.remainingMs / 10000) * 10 || 30;
        logger.warn(
          `Duplicate mobile registration attempt rate-limited (DB) for ${normalizedEmail}`,
          { email: normalizedEmail, tenant, remainingSecs },
        );
        return {
          success: false,
          message: "Registration already in progress",
          errors: {
            email: `A mobile registration for this email is currently being processed. Please try again in about ${remainingSecs} seconds.`,
          },
        };
      }

      // ── STEP 3: Check for existing user ───────────────────────────────────────
      const existingUser = await UserModel(dbTenant)
        .findOne({ email: normalizedEmail })
        .lean();

      if (!isEmpty(existingUser)) {
        if (existingUser.verified) {
          return {
            success: false,
            message: "Account already exists",
            errors: {
              email:
                "This email is already registered. Please use the login option or 'Forgot Password' if needed.",
            },
            data: {
              accountExists: true,
              verified: true,
              shouldLogin: true,
              userId: existingUser._id,
            },
          };
        } else {
          // Unverified user exists — attempt to send a reminder but do NOT
          // surface rate-limiting internals to the end user.
          let reminderSent = false;
          try {
            const reminderResult =
              await createUserModule.mobileVerificationReminder(
                { tenant: dbTenant, email: normalizedEmail },
                next,
              );
            reminderSent = !!(reminderResult && reminderResult.success);
          } catch (emailError) {
            logger.error(
              `Failed to send mobile verification reminder: ${emailError.message}`,
              { email: normalizedEmail, tenant: dbTenant },
            );
          }

          const message = reminderSent
            ? "Account exists but not verified. A new verification code has been sent to your email."
            : "Account exists but not verified. Please check your email for a verification code.";

          return {
            success: false,
            message,
            errors: { email: message },
            data: {
              accountExists: true,
              verified: false,
              verificationEmailSent: reminderSent,
              userId: existingUser._id,
            },
          };
        }
      }

      // ── STEP 4: Prepare user data ──────────────────────────────────────────────
      const userData = {
        ...pickSignupProfileFields(request.body),
        email: normalizedEmail,
        userName: normalizedEmail,
        analyticsVersion: 4,
        ...(request.body.interests && { interests: request.body.interests }),
        ...(request.body.interestsDescription && {
          interestsDescription: request.body.interestsDescription,
        }),
        ...(request.body.country && { country: request.body.country }),
        registrationSource: "mobile_app",
        userAgent:
          request.headers &&
          request.headers["user-agent"] &&
          request.headers["user-agent"].substring(0, 200),
      };

      // ── STEP 5: Create user ────────────────────────────────────────────────────
      // Even after passing Steps 2 and 3, a concurrent pod may have created this
      // user between our findOne and now. We detect the E11000 duplicate key
      // response and return a safe "already registered" response rather than
      // calling mobileVerificationReminder (which would cause concurrent calls
      // that trip the rate limiter and produce spurious log entries).
      let newUserResponse;
      try {
        newUserResponse = await UserModel(dbTenant).register(userData, next, {
          sendDuplicateEmail: false,
        });
      } catch (registrationThrow) {
        logger.error(
          `Mobile registration unexpected throw: ${registrationThrow.message}`,
          {
            email: normalizedEmail,
            tenant: dbTenant,
            stack: registrationThrow.stack,
          },
        );
        return {
          success: false,
          message: "An unexpected error occurred during mobile registration",
          errors: { server: "Please try again or contact support." },
        };
      }

      // ── STEP 5B: Detect race-condition duplicate precisely ─────────────────────
      if (newUserResponse && newUserResponse.success === false) {
        // Only treat as a duplicate-key race if the error explicitly signals a
        // uniqueness violation. Do NOT use CONFLICT status alone — UserModel.register()
        // may return CONFLICT for non-duplicate errors too, and treating those as
        // success would mask real failures.
        const hasUniqueConstraintMessage =
          newUserResponse.errors &&
          Object.values(newUserResponse.errors).some(
            (v) => typeof v === "string" && v.includes("must be unique"),
          );
        const isDuplicateKeyError =
          newUserResponse.status === httpStatus.CONFLICT &&
          hasUniqueConstraintMessage;

        if (isDuplicateKeyError) {
          // Lost the creation race — the winning pod is already handling the
          // verification email. Return a safe response without calling
          // mobileVerificationReminder.
          logger.info(
            `registerMobileUser: lost creation race for ${normalizedEmail} — returning safe response`,
            { email: normalizedEmail, tenant: dbTenant },
          );
          return {
            success: true,
            message:
              "Mobile user registered successfully. Please verify your email.",
            // top-level `user` preserved for backward compatibility with controller
            user: null,
            data: {
              verificationEmailSent: true,
              nextStep: "Check your email for a 5-digit verification code",
            },
          };
        }

        // Genuine failure — validation error, DB write error, etc.
        logger.error("Mobile user creation failed (non-duplicate)", {
          email: normalizedEmail,
          tenant: dbTenant,
          error: newUserResponse.message,
        });
        return newUserResponse && Object.keys(newUserResponse).length > 0
          ? newUserResponse
          : {
              success: false,
              message: "Failed to create mobile user account",
            };
      }

      if (!newUserResponse || newUserResponse.success !== true) {
        return {
          success: false,
          message: "Failed to create mobile user account",
        };
      }

      const newUser = newUserResponse.data;
      const userId = newUser._doc._id;

      // ── STEP 6: Generate mobile verification token ─────────────────────────────
      // 5-digit tokens match the mobile app's verification input field length.
      // Retry logic handles the rare collision in the 100,000-value space.
      const tokenExpiry = 86400; // 24 hrs in seconds
      let verifyTokenResponse;
      let verificationToken; // hoisted so STEP 7 email send can reference it

      const MAX_TOKEN_ATTEMPTS = 2;
      for (let attempt = 1; attempt <= MAX_TOKEN_ATTEMPTS; attempt++) {
        verificationToken = generateNumericToken(5);
        verifyTokenResponse = await VerifyTokenModel(dbTenant).register(
          {
            token: verificationToken,
            name: newUser._doc.firstName,
            expires: new Date(Date.now() + tokenExpiry * 1000),
          },
          next,
        );
        if (
          verifyTokenResponse.success ||
          verifyTokenResponse.status !== httpStatus.CONFLICT
        ) {
          break;
        }
        if (attempt < MAX_TOKEN_ATTEMPTS) {
          logger.warn(
            `Verification token collision on attempt ${attempt} for mobile user ${normalizedEmail} — retrying`,
          );
        } else {
          logger.warn(
            `Verification token collision on attempt ${attempt} for mobile user ${normalizedEmail} — no more retries`,
          );
        }
      }

      if (verifyTokenResponse && verifyTokenResponse.success === false) {
        logger.error(
          `Failed to create verification token for mobile user ${normalizedEmail}: ${verifyTokenResponse.message}`,
          { email: normalizedEmail, userId, tenant: dbTenant },
        );

        try {
          await UserModel(dbTenant).findByIdAndDelete(userId);
          logger.info(
            `Rolled back user creation due to token failure: ${userId}`,
          );
        } catch (rollbackError) {
          logger.error(
            `Failed to rollback user creation: ${rollbackError.message}`,
          );
        }

        return verifyTokenResponse;
      }

      // ── STEP 7: Send verification email ───────────────────────────────────────
      const userDoc = newUser._doc;

      try {
        const emailResult = await mailer.sendVerificationEmail({
          email: normalizedEmail,
          token: verificationToken,
          priority: "high", // Set as high priority
          tenant: dbTenant,
        });

        if (emailResult && emailResult.success === true) {
          return {
            success: true,
            message:
              "Mobile user registered successfully. Please verify your email.",
            // top-level `user` preserved for backward compatibility with controller
            user: userDoc,
            data: {
              user: {
                _id: userDoc._id,
                email: userDoc.email,
                firstName: userDoc.firstName,
                lastName: userDoc.lastName,
                verified: userDoc.verified,
                analyticsVersion: userDoc.analyticsVersion,
              },
              verificationEmailSent: true,
              nextStep: "Check your email for a 5-digit verification code",
            },
          };
        } else {
          logger.error("Mobile verification email failed", {
            email: normalizedEmail,
            userId,
            tenant: dbTenant,
            emailError:
              (emailResult && emailResult.message) || "Unknown email error",
          });

          return {
            success: false,
            message: "User created but verification email failed",
            // top-level `user` preserved for backward compatibility with controller
            user: userDoc,
            data: {
              user: {
                _id: userDoc._id,
                email: userDoc.email,
                firstName: userDoc.firstName,
                lastName: userDoc.lastName,
                verified: false,
              },
              verificationEmailSent: false,
              emailError:
                (emailResult && emailResult.message) ||
                "Email service unavailable",
            },
          };
        }
      } catch (emailError) {
        logger.error(
          `Mobile verification email exception: ${emailError.message}`,
          { email: normalizedEmail, userId, tenant: dbTenant },
        );

        return {
          success: false,
          message: "User created but email delivery failed",
          // top-level `user` preserved for backward compatibility with controller
          user: userDoc,
          data: {
            user: {
              _id: userDoc._id,
              email: userDoc.email,
              firstName: userDoc.firstName,
              lastName: userDoc.lastName,
              verified: false,
            },
            verificationEmailSent: false,
            emailError: emailError.message,
          },
        };
      }
    } catch (error) {
      logger.error(`🐛🐛 Mobile registration error: ${error.message}`, {
        email: request.body && request.body.email,
        tenant: request.query && request.query.tenant,
        stack: error.stack,
      });

      return {
        success: false,
        message: "An unexpected error occurred during mobile registration",
        errors: {
          server:
            "Please try again or contact support if the problem persists.",
        },
      };
    }
  },

  verificationReminder: async (request, next) => {
    try {
      const { tenant, email } = request;
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      if (!email) {
        return {
          success: false,
          message: "Email is required for verification reminder",
          status: httpStatus.BAD_REQUEST,
          errors: { email: "Email address is required" },
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ✅ STEP 1: DB-backed rate limiting.
      // dbRateLimiter atomically checks AND records on the allowed path.
      // Do NOT call dbRateLimiterRecord after email success — that would double-count
      // and block the user from requesting a reminder until the window resets.
      const rateCheck = await dbRateLimiter(
        dbTenant,
        normalizedEmail,
        "web_verification_reminder",
        RATE_LIMIT_WINDOWS.WEB_VERIFICATION_REMINDER_MS,
      );

      if (!rateCheck.allowed) {
        const remainingMins = Math.ceil(rateCheck.remainingMs / 60000);
        logger.warn(
          `Verification reminder rate-limited (DB) for ${normalizedEmail}`,
          { email: normalizedEmail, tenant, remainingMins },
        );
        return {
          success: false,
          message: "Please wait before requesting another verification email",
          status: httpStatus.TOO_MANY_REQUESTS,
          errors: {
            rateLimit: `Please wait ${remainingMins} minute(s) before requesting another verification email.`,
          },
        };
      }

      // ✅ STEP 2: Enhanced user lookup with verification status check
      const user = await UserModel(dbTenant)
        .findOne({ email: normalizedEmail })
        .select(
          "_id email firstName lastName verified createdAt lastLogin analyticsVersion",
        )
        .lean();

      if (isEmpty(user)) {
        logger.warn(
          `Verification reminder requested for non-existent user: ${normalizedEmail}`,
          { email: normalizedEmail, tenant },
        );
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
          errors: {
            email:
              "No account found with this email address. Please check the email or register a new account.",
          },
        };
      }

      // ✅ STEP 3: Check if user is already verified
      if (user.verified) {
        return {
          success: false,
          message: "Account is already verified",
          status: httpStatus.BAD_REQUEST,
          errors: {
            verification:
              "Your account is already verified. You can proceed to login.",
          },
          data: { alreadyVerified: true, canLogin: true },
        };
      }

      const user_id = user._id;

      // ✅ STEP 4: Generate new verification token
      const token = accessCodeGenerator
        .generate(
          constants.RANDOM_PASSWORD_CONFIGURATION(constants.TOKEN_LENGTH),
        )
        .toUpperCase();

      const tokenCreationBody = {
        token,
        name: user.firstName,
        user_id,
        expires: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
      };

      // ✅ STEP 5: Create verification token with cleanup of expired tokens
      try {
        await VerifyTokenModel(dbTenant).deleteMany({
          name: user.firstName,
          expires: { $lt: new Date() },
        });

        const responseFromCreateToken = await VerifyTokenModel(
          dbTenant,
        ).register(tokenCreationBody, next);

        if (!responseFromCreateToken) {
          logger.error(
            `🐛🐛 Error creating verification reminder token: responseFromCreateToken is undefined`,
            { email: normalizedEmail, userId: user_id, tenant },
          );
          return {
            success: false,
            message: "Failed to create verification token",
            status: httpStatus.INTERNAL_SERVER_ERROR,
            errors: { token: "Unable to generate verification token" },
          };
        }

        if (responseFromCreateToken.success === false) {
          logger.error("Verification token creation failed", {
            email: normalizedEmail,
            userId: user_id,
            tenant,
            tokenError: responseFromCreateToken.message,
          });
          return responseFromCreateToken;
        }

        // ✅ STEP 6: Send verification email
        // NOTE: dbRateLimiter already recorded this action on the allowed path above.
        // Do not call dbRateLimiterRecord here — it would cause double-counting.
        try {
          const responseFromSendEmail = await mailer.verifyEmail(
            {
              user_id,
              token,
              email: normalizedEmail,
              firstName: user.firstName,
              category: "reminder",
            },
            next,
          );

          if (responseFromSendEmail) {
            if (responseFromSendEmail.success === true) {
              return {
                success: true,
                message: "Verification email sent successfully",
                data: {
                  firstName: user.firstName,
                  lastName: user.lastName,
                  email: user.email,
                  verified: user.verified,
                  reminderSent: true,
                  expiresIn: "24 hours",
                },
                status: responseFromSendEmail.status || httpStatus.OK,
              };
            } else if (responseFromSendEmail.success === false) {
              logger.error("Verification reminder email failed", {
                email: normalizedEmail,
                userId: user_id,
                tenant,
                emailError: responseFromSendEmail.message,
              });
              return responseFromSendEmail;
            }
          } else {
            logger.error(
              "mailer.verifyEmail did not return a response for reminder",
            );
            return {
              success: false,
              message: "Email service unavailable",
              status: httpStatus.SERVICE_UNAVAILABLE,
              errors: {
                email: "Unable to send verification email at this time",
              },
            };
          }
        } catch (emailError) {
          logger.error(
            `Verification reminder email exception: ${emailError.message}`,
            { email: normalizedEmail, userId: user_id, tenant },
          );
          return {
            success: false,
            message: "Failed to send verification email",
            status: httpStatus.INTERNAL_SERVER_ERROR,
            errors: { email: emailError.message },
          };
        }
      } catch (tokenError) {
        logger.error(
          `Token creation error for verification reminder: ${tokenError.message}`,
          { email: normalizedEmail, userId: user_id, tenant },
        );
        return {
          success: false,
          message: "Failed to create verification token",
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: { token: tokenError.message },
        };
      }
    } catch (error) {
      logger.error(`🐛🐛 Verification reminder error: ${error.message}`, {
        email: request.email,
        tenant: request.tenant,
        stack: error.stack,
      });
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { server: "An unexpected error occurred" },
      };
    }
  },

  mobileVerificationReminder: async (request, next) => {
    try {
      const { tenant, email } = request;
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      if (!email) {
        return {
          success: false,
          message: "Email is required for mobile verification reminder",
          errors: { email: "Email address is required" },
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ✅ STEP 1: DB-backed rate limiting.
      // dbRateLimiter atomically checks AND records on the allowed path.
      // Do NOT call dbRateLimiterRecord after email success — that would double-count.
      const rateCheck = await dbRateLimiter(
        dbTenant,
        normalizedEmail,
        "mobile_verification_reminder",
        RATE_LIMIT_WINDOWS.MOBILE_VERIFICATION_REMINDER_MS,
      );

      if (!rateCheck.allowed) {
        const remainingMins = Math.ceil(rateCheck.remainingMs / 60000);
        logger.warn(
          `Mobile verification reminder rate-limited (DB) for ${normalizedEmail}`,
          { email: normalizedEmail, tenant, remainingMins },
        );
        return {
          success: false,
          message: "Please wait before requesting another verification code",
          errors: {
            rateLimit: `Please wait ${remainingMins} minute(s) before requesting another code.`,
          },
        };
      }

      // ✅ STEP 2: Enhanced user lookup
      const user = await UserModel(dbTenant)
        .findOne({ email: normalizedEmail })
        .select(
          "_id email firstName lastName verified analyticsVersion createdAt",
        )
        .lean();

      if (isEmpty(user)) {
        logger.warn(
          `Mobile verification reminder for non-existent user: ${normalizedEmail}`,
          { email: normalizedEmail, tenant },
        );
        return {
          success: false,
          message: "User not found",
          errors: {
            email:
              "No mobile account found with this email. Please register first.",
          },
        };
      }

      // ✅ STEP 3: Check verification status
      if (user.verified) {
        return {
          success: false,
          message: "Account already verified",
          errors: {
            verification:
              "Your mobile account is already verified. You can proceed to login.",
          },
          data: { alreadyVerified: true, canLogin: true },
        };
      }

      // ✅ STEP 4: Generate mobile verification token (5-digit numeric)
      // 5-digit tokens match the mobile app's verification input field length.

      // ✅ STEP 5: Create token with cleanup of old expired tokens
      try {
        await VerifyTokenModel(dbTenant).deleteMany({
          name: user.firstName,
          token: { $regex: /^\d{5,6}$/ },
          expires: { $lt: new Date() },
        });

        let responseFromCreateToken;
        let token; // hoisted so STEP 6 email send can reference it

        const MAX_TOKEN_ATTEMPTS = 2;
        for (let attempt = 1; attempt <= MAX_TOKEN_ATTEMPTS; attempt++) {
          token = generateNumericToken(5);
          responseFromCreateToken = await VerifyTokenModel(dbTenant).register(
            {
              token,
              name: user.firstName,
              expires: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
            },
            next,
          );
          if (
            responseFromCreateToken.success ||
            responseFromCreateToken.status !== httpStatus.CONFLICT
          ) {
            break;
          }
          if (attempt < MAX_TOKEN_ATTEMPTS) {
            logger.warn(
              `Verification token collision on attempt ${attempt} for mobile resend ${normalizedEmail} — retrying`,
            );
          } else {
            logger.warn(
              `Verification token collision on attempt ${attempt} for mobile resend ${normalizedEmail} — no more retries`,
            );
          }
        }

        if (
          responseFromCreateToken &&
          responseFromCreateToken.success === false
        ) {
          logger.error("Mobile verification token creation failed", {
            email: normalizedEmail,
            userId: user._id,
            tenant,
            error: responseFromCreateToken.message,
          });
          return responseFromCreateToken;
        }

        // ✅ STEP 6: Send mobile verification email
        // NOTE: dbRateLimiter already recorded this action on the allowed path above.
        // Do not call dbRateLimiterRecord here — it would cause double-counting.
        try {
          const emailResponse = await mailer.sendVerificationEmail(
            { email: normalizedEmail, token, tenant },
            next,
          );

          if (emailResponse && emailResponse.success === true) {
            return {
              success: true,
              message: "Verification code sent to your email.",
              data: {
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                verified: user.verified,
                reminderSent: true,
                codeLength: 5,
                expiresIn: "24 hours",
              },
            };
          } else {
            logger.error("Mobile verification reminder email failed", {
              email: normalizedEmail,
              userId: user._id,
              tenant,
              emailError: emailResponse && emailResponse.message,
            });
            return (
              emailResponse || {
                success: false,
                message: "Failed to send verification code",
              }
            );
          }
        } catch (emailError) {
          logger.error(
            `Mobile verification reminder email exception: ${emailError.message}`,
            { email: normalizedEmail, userId: user._id, tenant },
          );
          return {
            success: false,
            message: "Email delivery failed",
            errors: { email: emailError.message },
          };
        }
      } catch (tokenError) {
        logger.error(
          `Mobile verification token creation error: ${tokenError.message}`,
          { email: normalizedEmail, userId: user._id, tenant },
        );
        return {
          success: false,
          message: "Failed to generate verification code",
          errors: { token: tokenError.message },
        };
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Mobile verification reminder error: ${error.message}`,
        { email: request.email, tenant: request.tenant, stack: error.stack },
      );
      return {
        success: false,
        message: "An unexpected error occurred",
        errors: { server: "Please try again or contact support" },
      };
    }
  },

  verifyMobileEmail: async (request, next) => {
    try {
      const {
        email,
        token,
        tenant,
        skip = 0,
        limit = 1000,
      } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };

      // ✅ STEP 1: Enhanced input validation
      if (!email || !token) {
        return {
          success: false,
          message: "Email and verification code are required",
          errors: {
            email: !email ? "Email is required" : undefined,
            token: !token ? "Verification code is required" : undefined,
          },
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ✅ STEP 2: Token format validation for mobile (5-digit numeric; 6-digit accepted during transition for already-issued codes)
      if (!/^\d{5,6}$/.test(token)) {
        logger.warn(
          `Invalid mobile verification token format for ${normalizedEmail}`,
          {
            email: normalizedEmail,
            tenant,
            tokenFormat: "invalid",
            providedToken: token.replace(/./g, "*"),
          },
        );

        return {
          success: false,
          message: "Invalid verification code format",
          errors: {
            token: "Verification code must be a 5-digit number",
          },
        };
      }

      // ✅ STEP 3: DB-backed rate limiting for verification attempts.
      // A window between attempts prevents brute force while allowing legitimate
      // users to retry promptly. Works across all Kubernetes pods.
      // Failed attempts count against this limit intentionally — this is the
      // brute-force guard. dbRateLimiter atomically checks AND records on the
      // allowed path, so no separate dbRateLimiterRecord call is needed here.
      const verifyRateCheck = await dbRateLimiter(
        tenant,
        normalizedEmail,
        "mobile_email_verify_attempt",
        RATE_LIMIT_WINDOWS.MOBILE_EMAIL_VERIFY_ATTEMPT_MS,
      );

      if (!verifyRateCheck.allowed) {
        const remainingMins = Math.ceil(verifyRateCheck.remainingMs / 60000);
        logger.warn(
          `Mobile verification rate-limited (DB) for ${normalizedEmail}`,
          { email: normalizedEmail, tenant },
        );
        return {
          success: false,
          message: "Too many verification attempts",
          errors: {
            rateLimit: `Please wait ${remainingMins} minute(s) before trying again.`,
          },
        };
      }

      const timeZone = moment.tz.guess();
      let filter = {
        token,
        expires: {
          $gt: moment().tz(timeZone).toDate(),
        },
      };

      // ✅ STEP 4: Enhanced user lookup with verification status
      const userDetails = await UserModel(tenant)
        .find({ email: normalizedEmail })
        .select(
          "_id firstName lastName userName email verified analyticsVersion",
        )
        .lean();

      const user = userDetails[0];

      if (isEmpty(user)) {
        logger.warn(
          `Mobile verification attempted for non-existent user: ${normalizedEmail}`,
          {
            email: normalizedEmail,
            tenant,
            token: token.replace(/./g, "*"),
          },
        );

        return {
          success: false,
          message: "User not found",
          errors: {
            email: "No account found with this email address",
          },
        };
      }

      // ✅ STEP 5: Check if already verified
      if (user.verified) {
        return {
          success: true,
          message: "Account already verified",
          data: {
            user: {
              _id: user._id,
              email: user.email,
              firstName: user.firstName,
              lastName: user.lastName,
              verified: true,
            },
            alreadyVerified: true,
          },
        };
      }

      // ✅ STEP 6: Validate verification token
      const responseFromListAccessToken = await VerifyTokenModel(tenant).list(
        {
          skip,
          limit,
          filter,
        },
        next,
      );

      if (responseFromListAccessToken.success === true) {
        if (responseFromListAccessToken.status === httpStatus.NOT_FOUND) {
          logger.warn(
            `Invalid or expired mobile verification token for ${normalizedEmail}`,
            {
              email: normalizedEmail,
              userId: user._id,
              tenant,
              tokenStatus: "not_found_or_expired",
            },
          );

          return {
            success: false,
            message: "Invalid or expired verification code",
            errors: {
              token:
                "The verification code is invalid or has expired. Please request a new code.",
            },
          };
        } else if (responseFromListAccessToken.status === httpStatus.OK) {
          // ✅ STEP 7: Update user as verified
          filter = { email: normalizedEmail };
          let update = { verified: true };

          const responseFromUpdateUser = await UserModel(tenant).modify(
            {
              filter,
              update,
            },
            next,
          );

          if (responseFromUpdateUser.success === true) {
            if (responseFromUpdateUser.status === httpStatus.BAD_REQUEST) {
              return responseFromUpdateUser;
            }

            // Fire-and-forget: now that the email is actually verified, see
            // if its domain matches a group's grp_email_domains.
            createRequestUtil.autoSuggestGroupsByDomain(
              user._id,
              user.email,
              tenant,
            );

            // ✅ STEP 8: Delete verification token
            filter = { token };
            const responseFromDeleteToken = await VerifyTokenModel(
              tenant,
            ).remove({ filter }, next);

            if (responseFromDeleteToken.success === true) {
              // ✅ STEP 9: Send welcome email for mobile users
              try {
                const responseFromSendEmail =
                  await mailer.afterEmailVerification(
                    {
                      firstName: user.firstName,
                      username: user.userName,
                      email: user.email,
                      analyticsVersion: user.analyticsVersion || 4,
                    },
                    next,
                  );

                if (
                  responseFromSendEmail &&
                  responseFromSendEmail.success === true
                ) {
                  return {
                    success: true,
                    message: "Email verified successfully! Welcome to AirQo.",
                    data: {
                      user: {
                        _id: user._id,
                        email: user.email,
                        firstName: user.firstName,
                        lastName: user.lastName,
                        verified: true,
                        analyticsVersion: user.analyticsVersion,
                      },
                      verificationCompleted: true,
                      welcomeEmailSent: true,
                    },
                    status: httpStatus.OK,
                  };
                } else {
                  // Verification successful but welcome email failed — not a blocker
                  return {
                    success: true,
                    message: "Email verified successfully!",
                    data: {
                      user: {
                        _id: user._id,
                        email: user.email,
                        firstName: user.firstName,
                        lastName: user.lastName,
                        verified: true,
                        analyticsVersion: user.analyticsVersion,
                      },
                      verificationCompleted: true,
                      welcomeEmailSent: false,
                      welcomeEmailError: responseFromSendEmail?.message,
                    },
                    status: httpStatus.OK,
                  };
                }
              } catch (emailError) {
                logger.error(
                  `Welcome email error after mobile verification: ${emailError.message}`,
                  {
                    email: normalizedEmail,
                    userId: user._id,
                    tenant,
                    error: emailError.message,
                  },
                );

                // Still return success since verification completed
                return {
                  success: true,
                  message: "Email verified successfully!",
                  data: {
                    user: {
                      _id: user._id,
                      email: user.email,
                      firstName: user.firstName,
                      lastName: user.lastName,
                      verified: true,
                    },
                    verificationCompleted: true,
                    welcomeEmailSent: false,
                  },
                  status: httpStatus.OK,
                };
              }
            } else if (responseFromDeleteToken.success === false) {
              logger.error(
                "Failed to delete verification token after mobile verification",
                {
                  email: normalizedEmail,
                  userId: user._id,
                  tenant,
                  deleteError: responseFromDeleteToken.message,
                },
              );

              return {
                success: false,
                message: "Verification process incomplete",
                status:
                  responseFromDeleteToken.status ||
                  httpStatus.INTERNAL_SERVER_ERROR,
                errors: responseFromDeleteToken.errors || {
                  message: "Token cleanup failed",
                },
              };
            }
          } else if (responseFromUpdateUser.success === false) {
            logger.error("Failed to update user verification status", {
              email: normalizedEmail,
              userId: user._id,
              tenant,
              updateError: responseFromUpdateUser.message,
            });

            return {
              success: false,
              message: "Failed to update verification status",
              status:
                responseFromUpdateUser.status ||
                httpStatus.INTERNAL_SERVER_ERROR,
              errors: responseFromUpdateUser.errors || {
                message: "Database update failed",
              },
            };
          }
        }
      } else if (responseFromListAccessToken.success === false) {
        logger.error("Token lookup failed for mobile verification", {
          email: normalizedEmail,
          userId: user._id,
          tenant,
          tokenError: responseFromListAccessToken.message,
        });

        return responseFromListAccessToken;
      }
    } catch (error) {
      logger.error(`🐛🐛 Mobile email verification error: ${error.message}`, {
        email: request.body?.email,
        tenant: request.query?.tenant,
        stack: error.stack,
      });

      return {
        success: false,
        message: "An unexpected error occurred during verification",
        errors: {
          server:
            "Please try again or contact support if the problem persists.",
        },
      };
    }
  },
  verifyEmail: async (request, next) => {
    try {
      const {
        tenant,
        limit = 1000,
        skip = 0,
        user_id,
        token,
      } = {
        ...request.query,
        ...request.params,
      };

      // ✅ STEP 1: Enhanced input validation
      if (!user_id || !token) {
        return {
          success: false,
          message: "User ID and verification token are required",
          status: httpStatus.BAD_REQUEST,
          errors: {
            user_id: !user_id ? "User ID is required" : undefined,
            token: !token ? "Verification token is required" : undefined,
          },
        };
      }

      // ✅ STEP 2: Enhanced user lookup
      const userDetails = await UserModel(tenant)
        .find({ _id: ObjectId(user_id) })
        .select(
          "_id firstName lastName userName email verified analyticsVersion",
        )
        .lean();

      if (isEmpty(userDetails)) {
        logger.warn(
          `Web verification attempted for non-existent user ID: ${user_id}`,
          {
            userId: user_id,
            tenant,
            token: token.substring(0, 5) + "...",
          },
        );

        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
          errors: { user: "User account not found" },
        };
      }

      const user = userDetails[0];

      // ✅ STEP 3: Check if already verified
      if (user.verified) {
        return {
          success: true,
          message: "Account already verified",
          status: httpStatus.OK,
          data: {
            user: {
              _id: user._id,
              email: user.email,
              firstName: user.firstName,
              lastName: user.lastName,
              verified: true,
            },
            alreadyVerified: true,
          },
        };
      }

      // ✅ STEP 4: Validate token with expiration check
      const timeZone = moment.tz.guess();
      let filter = {
        token,
        expires: {
          $gt: moment().tz(timeZone).toDate(),
        },
      };

      const responseFromListAccessToken = await VerifyTokenModel(tenant).list(
        {
          skip,
          limit,
          filter,
        },
        next,
      );

      if (responseFromListAccessToken.success === true) {
        if (responseFromListAccessToken.status === httpStatus.NOT_FOUND) {
          logger.warn(
            `Invalid or expired web verification token for user: ${user.email}`,
            {
              email: user.email,
              userId: user_id,
              tenant,
              tokenStatus: "not_found_or_expired",
            },
          );

          return {
            success: false,
            message: "Invalid or expired verification link",
            status: httpStatus.BAD_REQUEST,
            errors: {
              token:
                "The verification link is invalid or has expired. Please request a new verification email.",
            },
          };
        } else if (responseFromListAccessToken.status === httpStatus.OK) {
          // ✅ STEP 5: Update user as verified
          let update = { verified: true };
          filter = { _id: user_id };

          const responseFromUpdateUser = await UserModel(tenant).modify(
            {
              filter,
              update,
            },
            next,
          );

          if (responseFromUpdateUser.success === true) {
            if (responseFromUpdateUser.status === httpStatus.BAD_REQUEST) {
              return responseFromUpdateUser;
            }

            // Fire-and-forget: now that the email is actually verified, see
            // if its domain matches a group's grp_email_domains.
            createRequestUtil.autoSuggestGroupsByDomain(
              user._id,
              user.email,
              tenant,
            );

            // ✅ STEP 6: Delete verification token
            filter = { token };
            const responseFromDeleteToken = await VerifyTokenModel(
              tenant,
            ).remove({ filter }, next);

            if (responseFromDeleteToken.success === true) {
              // ✅ STEP 7: Send welcome email
              try {
                const responseFromSendEmail =
                  await mailer.afterEmailVerification(
                    {
                      firstName: user.firstName,
                      username: user.userName,
                      email: user.email,
                      analyticsVersion: user.analyticsVersion || 3,
                    },
                    next,
                  );

                if (
                  responseFromSendEmail &&
                  responseFromSendEmail.success === true
                ) {
                  return {
                    success: true,
                    message: "Email verified successfully! Welcome to AirQo.",
                    status: httpStatus.OK,
                    data: {
                      user: {
                        _id: user._id,
                        email: user.email,
                        firstName: user.firstName,
                        lastName: user.lastName,
                        verified: true,
                      },
                      verificationCompleted: true,
                      welcomeEmailSent: true,
                    },
                  };
                } else if (
                  responseFromSendEmail &&
                  responseFromSendEmail.success === false
                ) {
                  // Verification successful but welcome email failed
                  return {
                    success: true,
                    message: "Email verified successfully!",
                    status: httpStatus.OK,
                    data: {
                      user: {
                        _id: user._id,
                        email: user.email,
                        firstName: user.firstName,
                        lastName: user.lastName,
                        verified: true,
                      },
                      verificationCompleted: true,
                      welcomeEmailSent: false,
                    },
                  };
                }
              } catch (emailError) {
                logger.error(
                  `Welcome email error after web verification: ${emailError.message}`,
                  {
                    email: user.email,
                    userId: user_id,
                    tenant,
                    error: emailError.message,
                  },
                );

                // Still return success since verification completed
                return {
                  success: true,
                  message: "Email verified successfully!",
                  status: httpStatus.OK,
                  data: {
                    user: {
                      _id: user._id,
                      email: user.email,
                      firstName: user.firstName,
                      lastName: user.lastName,
                      verified: true,
                    },
                    verificationCompleted: true,
                    welcomeEmailSent: false,
                  },
                };
              }
            } else if (responseFromDeleteToken.success === false) {
              logger.error(
                "Failed to delete verification token after web verification",
                {
                  email: user.email,
                  userId: user_id,
                  tenant,
                  deleteError: responseFromDeleteToken.message,
                },
              );

              return {
                success: false,
                message: "Verification process incomplete",
                status:
                  responseFromDeleteToken.status ||
                  httpStatus.INTERNAL_SERVER_ERROR,
                errors: responseFromDeleteToken.errors || {
                  message: "Token cleanup failed",
                },
              };
            }
          } else if (responseFromUpdateUser.success === false) {
            logger.error("Failed to update user verification status", {
              email: user.email,
              userId: user_id,
              tenant,
              updateError: responseFromUpdateUser.message,
            });

            return {
              success: false,
              message: "Failed to update verification status",
              status:
                responseFromUpdateUser.status ||
                httpStatus.INTERNAL_SERVER_ERROR,
              errors: responseFromUpdateUser.errors || {
                message: "Database update failed",
              },
            };
          }
        }
      } else if (responseFromListAccessToken.success === false) {
        logger.error("Token lookup failed for web verification", {
          email: user.email,
          userId: user_id,
          tenant,
          tokenError: responseFromListAccessToken.message,
        });

        return responseFromListAccessToken;
      }
    } catch (error) {
      logger.error(`🐛🐛 Web email verification error: ${error.message}`, {
        userId: request.params?.user_id,
        tenant: request.query?.tenant,
        stack: error.stack,
      });

      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { server: "An unexpected error occurred during verification" },
      };
    }
  },
  create: async (request, next) => {
    try {
      const { tenant, firstName, email, password, category } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      // ── STEP 1: Email validation before calling dbRateLimiter ─────────────────
      // Guard against calling email.toLowerCase() on a non-string/empty value.
      if (!email || typeof email !== "string" || !email.trim()) {
        return {
          success: false,
          message: "Email is required",
          status: httpStatus.BAD_REQUEST,
          errors: [
            {
              param: "email",
              message: "A valid email address is required.",
              location: "body",
            },
          ],
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ── STEP 2: Distributed flood protection ──────────────────────────────────
      const floodCheck = await dbRateLimiter(
        dbTenant,
        normalizedEmail,
        "web_registration_attempt",
        RATE_LIMIT_WINDOWS.WEB_REGISTRATION_MS,
      );

      if (!floodCheck.allowed) {
        const remainingSecs =
          Math.ceil(floodCheck.remainingMs / 10000) * 10 || 30;
        logger.warn(
          `Duplicate web registration attempt blocked (DB) for ${normalizedEmail}`,
        );
        return {
          success: false,
          message: "Registration already in progress for this email",
          status: httpStatus.CONFLICT,
          errors: [
            {
              param: "email",
              message: `A registration for this email is currently being processed. Please try again in about ${remainingSecs} seconds.`,
              location: "body",
            },
          ],
        };
      }

      // ── STEP 3: Check for existing user ───────────────────────────────────────
      const existingUser = await UserModel(dbTenant)
        .findOne({ email: normalizedEmail })
        .lean();

      if (!isEmpty(existingUser)) {
        if (existingUser.verified) {
          // Preserve loginUrl and forgotPasswordUrl for backward compatibility
          // with existing API clients. See BACKWARD COMPATIBILITY NOTE above.
          return {
            success: false,
            message:
              "An account with this email already exists and is verified",
            status: httpStatus.CONFLICT,
            errors: [
              {
                param: "email",
                message:
                  "This email is already registered. Please use the 'Forgot Password' feature if you need to reset your password.",
                location: "body",
              },
            ],
            data: {
              accountExists: true,
              verified: true,
              loginUrl: `${constants.NEXUS_BASE_URL}/user/login`,
              forgotPasswordUrl: `${constants.NEXUS_BASE_URL}/user/forgotPwd`,
            },
          };
        } else {
          // Unverified user — attempt reminder but do NOT surface rate-limiting
          // internals to the end user.
          let reminderSent = false;
          try {
            const reminderResult = await createUserModule.verificationReminder(
              { tenant, email: existingUser.email },
              next,
            );
            reminderSent = !!(reminderResult && reminderResult.success);
          } catch (emailError) {
            logger.error(
              `Failed to send verification reminder: ${emailError.message}`,
            );
          }

          const message = reminderSent
            ? "Account exists but is not verified. A new verification email has been sent."
            : "Account exists but is not verified. Please check your email for the verification link.";

          return {
            success: false,
            message,
            status: httpStatus.CONFLICT,
            errors: [
              {
                param: "email",
                message,
                location: "body",
              },
            ],
            data: {
              accountExists: true,
              verified: false,
              verificationEmailSent: reminderSent,
            },
          };
        }
      }

      // ── STEP 4: Proceed with user creation ────────────────────────────────────
      // Only profile fields come from the caller; verification, roles,
      // permissions and the like are server-set (see signup-fields.util).
      const userBody = pickSignupProfileFields(request.body);
      const newRequest = Object.assign(
        {
          userName: normalizedEmail,
          password,
          hasSetPassword: true,
          analyticsVersion: 3,
          ...(userBody.interests && { interests: userBody.interests }),
          ...(userBody.interestsDescription && {
            interestsDescription: userBody.interestsDescription,
          }),
          ...(userBody.country && { country: userBody.country }),
        },
        userBody,
        // Override email with normalised version to be safe
        { email: normalizedEmail },
      );

      const responseFromCreateUser = await UserModel(dbTenant).register(
        newRequest,
        next,
        { sendDuplicateEmail: true },
      );

      if (!responseFromCreateUser) {
        return {
          success: false,
          message: "Failed to create user",
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: [{ message: "User creation failed" }],
        };
      }

      // ── STEP 4B: Detect race-condition duplicate precisely ─────────────────────
      // Only treat as a duplicate-key race if the error explicitly signals a
      // uniqueness violation. Do NOT use CONFLICT status alone.
      if (responseFromCreateUser.success === false) {
        const errors = responseFromCreateUser.errors;
        const errorValues = Array.isArray(errors)
          ? errors.map((e) => (typeof e === "string" ? e : e?.message || ""))
          : errors && typeof errors === "object"
            ? Object.values(errors)
            : [];

        const hasUniqueConstraintMessage = errorValues.some(
          (v) => typeof v === "string" && v.includes("must be unique"),
        );
        const isDuplicateKeyError =
          responseFromCreateUser.status === httpStatus.CONFLICT &&
          hasUniqueConstraintMessage;

        if (isDuplicateKeyError) {
          // Lost the creation race — the winning pod is handling verification.
          logger.info(
            `create: lost creation race for ${normalizedEmail} — returning safe response`,
            { email: normalizedEmail, tenant: dbTenant },
          );
          return {
            success: true,
            message:
              "Registration successful! Please check your email for verification instructions.",
            data: {
              email: normalizedEmail,
              verificationEmailSent: true,
            },
            status: httpStatus.OK,
          };
        }

        return responseFromCreateUser;
      }

      if (responseFromCreateUser.status === httpStatus.NO_CONTENT) {
        return responseFromCreateUser;
      }

      const createdUser = await responseFromCreateUser.data;
      const user_id = createdUser._doc._id;

      try {
        const dnt =
          request?.headers?.["dnt"] === "1" ||
          request?.headers?.["sec-gpc"] === "1";
        if (!dnt) {
          const distinctId =
            createdUser?._id?.toString() ||
            createdUser?._doc?._id?.toString() ||
            null;
          if (distinctId) {
            analyticsService.track(distinctId, "user_registered", {
              method: "email_password",
              category,
            });
          }
        }
      } catch (analyticsError) {
        logger.error(
          `PostHog registration track error: ${analyticsError.message}`,
        );
      }

      // autoSuggestGroupsByDomain intentionally does NOT run here — an
      // unverified email address isn't a trustworthy signal of domain
      // ownership. It's fired from verifyEmail/verifyMobileEmail instead,
      // once the address is actually confirmed.

      const token = accessCodeGenerator
        .generate(
          constants.RANDOM_PASSWORD_CONFIGURATION(constants.TOKEN_LENGTH),
        )
        .toUpperCase();

      const tokenCreationBody = {
        token,
        name: createdUser._doc.firstName,
        user_id,
      };

      const responseFromCreateToken = await VerifyTokenModel(dbTenant).register(
        tokenCreationBody,
        next,
      );

      if (responseFromCreateToken.success === false) {
        return responseFromCreateToken;
      }

      // ── STEP 5: Send verification email ───────────────────────────────────────
      const responseFromSendEmail = await mailer.verifyEmail(
        {
          user_id,
          token,
          email: createdUser._doc.email,
          firstName: createdUser._doc.firstName,
          category,
        },
        next,
      );

      if (responseFromSendEmail) {
        if (responseFromSendEmail.success === true) {
          const userDetails = {
            firstName: createdUser._doc.firstName,
            lastName: createdUser._doc.lastName,
            email: createdUser._doc.email,
            verified: createdUser._doc.verified,
          };

          return {
            success: true,
            message:
              "Registration successful! Please check your email for verification instructions.",
            data: userDetails,
            status: responseFromSendEmail.status || httpStatus.OK,
          };
        } else if (responseFromSendEmail.success === false) {
          return responseFromSendEmail;
        }
      } else {
        logger.error("mailer.verifyEmail did not return a response");
        return {
          success: false,
          message: "User created but verification email failed to send",
          status: httpStatus.PARTIAL_CONTENT,
          errors: [
            {
              message: "Please contact support to resend verification email",
            },
          ],
        };
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in user creation: ${error.message}`,
        {
          email: request.body && request.body.email,
          tenant: request.query && request.query.tenant,
          stack: error.stack,
        },
      );

      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: [
          { message: "An unexpected error occurred during registration" },
        ],
      };
    }
  },

  register: async (request, next) => {
    try {
      const {
        firstName,
        lastName,
        email,
        organization,
        long_organization,
        network_id,
        tenant,
      } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };

      // ── STEP 1: Input validation ───────────────────────────────────────────────
      if (!email || typeof email !== "string" || !firstName || !lastName) {
        return {
          success: false,
          message: "Missing required fields",
          status: httpStatus.BAD_REQUEST,
          errors: {
            email: !email ? "Email is required" : undefined,
            firstName: !firstName ? "First name is required" : undefined,
            lastName: !lastName ? "Last name is required" : undefined,
          },
        };
      }

      const normalizedEmail = email.toLowerCase().trim();

      // ── STEP 2: Distributed flood protection ──────────────────────────────────
      // Replaces the previous in-memory registrationLocks Map which provided
      // zero cross-pod protection in Kubernetes (each pod had its own Map).
      // dbRateLimiter uses a time-bucketed unique MongoDB index for true
      // distributed atomicity.
      const floodCheck = await dbRateLimiter(
        tenant,
        normalizedEmail,
        "admin_registration_attempt",
        RATE_LIMIT_WINDOWS.ADMIN_REGISTRATION_MS,
      );

      if (!floodCheck.allowed) {
        const remainingSecs = Math.ceil(floodCheck.remainingMs / 1000) || 45;
        logger.warn(
          `Duplicate admin registration attempt rate-limited (DB) for ${normalizedEmail}`,
          {
            email: normalizedEmail,
            tenant,
            remainingSecs,
            requestedBy: (request.user && request.user.email) || "unknown",
          },
        );
        return {
          success: false,
          message: "Registration already in progress for this user",
          status: httpStatus.CONFLICT,
          errors: {
            email: `A registration for this email is currently being processed. Please try again in about ${remainingSecs} seconds.`,
          },
        };
      }

      // ── STEP 3: Check for existing user ───────────────────────────────────────
      const existingUser = await UserModel(tenant)
        .findOne({ email: normalizedEmail })
        .lean();

      if (!isEmpty(existingUser)) {
        if (existingUser.verified && existingUser.isActive) {
          return {
            success: false,
            message: "User already exists and is active",
            status: httpStatus.CONFLICT,
            errors: {
              email:
                "This email is already registered with an active, verified account.",
            },
            data: {
              accountExists: true,
              verified: true,
              isActive: true,
              userId: existingUser._id,
              createdAt: existingUser.createdAt,
            },
          };
        } else if (existingUser.verified && !existingUser.isActive) {
          return {
            success: false,
            message: "User exists but account is inactive",
            status: httpStatus.CONFLICT,
            errors: {
              email:
                "This email belongs to an inactive account. Consider reactivating instead of creating a new account.",
            },
            data: {
              accountExists: true,
              verified: true,
              isActive: false,
              canReactivate: true,
              userId: existingUser._id,
            },
          };
        } else {
          return {
            success: false,
            message: "User exists but is not verified",
            status: httpStatus.CONFLICT,
            errors: {
              email:
                "This email is registered but not verified. Consider resending the verification email instead.",
            },
            data: {
              accountExists: true,
              verified: false,
              canResendVerification: true,
              userId: existingUser._id,
            },
          };
        }
      }

      // ── STEP 4: Generate secure password ──────────────────────────────────────
      const password = accessCodeGenerator.generate(
        constants.RANDOM_PASSWORD_CONFIGURATION(10),
      );

      const requestBody = {
        firstName,
        lastName,
        email: normalizedEmail,
        organization,
        long_organization,
        userName: normalizedEmail,
        password,
        network_id,
        ...(request.body.interests && { interests: request.body.interests }),
        ...(request.body.interestsDescription && {
          interestsDescription: request.body.interestsDescription,
        }),
        ...(request.body.country && { country: request.body.country }),
        createdByAdmin: true,
        adminCreatorEmail: (request.user && request.user.email) || "unknown",
      };

      // ── STEP 5: Create user ────────────────────────────────────────────────────
      const responseFromCreateUser = await UserModel(tenant).register(
        requestBody,
        next,
        { sendDuplicateEmail: false },
      );

      if (responseFromCreateUser && responseFromCreateUser.success === true) {
        const createdUser = responseFromCreateUser.data;

        try {
          const dnt =
            request?.headers?.["dnt"] === "1" ||
            request?.headers?.["sec-gpc"] === "1";
          if (!dnt) {
            const distinctId =
              createdUser?._id?.toString() ||
              createdUser?._doc?._id?.toString();
            if (distinctId) {
              analyticsService.track(distinctId, "user_registered", {
                method: "admin_creation",
                organization,
              });
            }
          }
        } catch (analyticsError) {
          logger.error(
            `PostHog registration track error: ${analyticsError.message}`,
          );
        }

        // ── STEP 6: Send welcome email ─────────────────────────────────────────
        try {
          const responseFromSendEmail = await mailer.user(
            {
              firstName,
              lastName,
              email: normalizedEmail,
              password,
              tenant,
              type: "user",
            },
            next,
          );

          if (responseFromSendEmail && responseFromSendEmail.success === true) {
            return {
              success: true,
              message: "User successfully created and welcome email sent",
              data: {
                user: createdUser._doc,
                emailSent: true,
                loginUrl: `${constants.LOGIN_PAGE}`,
                tempPassword: "Sent via email",
              },
            };
          } else {
            logger.error("Admin registration email failed", {
              email: normalizedEmail,
              userId: createdUser._doc && createdUser._doc._id,
              tenant,
              emailError:
                responseFromSendEmail && responseFromSendEmail.message,
            });
            return {
              success: true,
              message: "User created but welcome email failed to send",
              data: {
                user: createdUser._doc,
                emailSent: false,
                tempPassword: password,
                emailError:
                  responseFromSendEmail && responseFromSendEmail.message,
              },
              status: httpStatus.PARTIAL_CONTENT,
            };
          }
        } catch (emailError) {
          logger.error(
            `Admin registration email error: ${emailError.message}`,
            {
              email: normalizedEmail,
              userId: createdUser._doc && createdUser._doc._id,
              tenant,
            },
          );
          return {
            success: true,
            message: "User created but email delivery failed",
            data: {
              user: createdUser._doc,
              emailSent: false,
              tempPassword: password,
              emailError: emailError.message,
            },
            status: httpStatus.PARTIAL_CONTENT,
          };
        }
      } else if (
        responseFromCreateUser &&
        responseFromCreateUser.success === false
      ) {
        logger.error("Admin user creation failed", {
          email: normalizedEmail,
          tenant,
          error: responseFromCreateUser.message,
        });
        return responseFromCreateUser;
      }

      return {
        success: false,
        message: "Failed to create user — unexpected response from database",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { server: "Please try again or contact support." },
      };
    } catch (error) {
      logger.error(`🐛🐛 Admin registration error: ${error.message}`, {
        email: request.body && request.body.email,
        tenant: request.query && request.query.tenant,
        requestedBy: (request.user && request.user.email) || "unknown",
      });

      return {
        success: false,
        message: "Internal Server Error during user registration",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server:
            "An unexpected error occurred. Please try again or contact support.",
        },
      };
    }
  },

  forgotPassword: async (request, next) => {
    try {
      const { query, body } = request;
      const { version, slug } = body;
      const { tenant } = query;

      const filter = generateFilter.users(request, next);

      const userExists = await UserModel(tenant).exists(filter);

      // Same status and message whether or not the account exists, so this
      // endpoint cannot be used to discover registered emails.
      if (!userExists) {
        logger.warn(
          `Forgot-password requested for an unregistered account in tenant: ${tenant}`,
        );
        return {
          success: true,
          message: FORGOT_PASSWORD_GENERIC_MESSAGE,
          status: httpStatus.OK,
        };
      }

      const responseFromGenerateResetToken =
        createUserModule.generateResetToken();

      if (responseFromGenerateResetToken.success === true) {
        const token = responseFromGenerateResetToken.data;
        const update = {
          resetPasswordToken: token,
          resetPasswordExpires: Date.now() + 3600000,
        };
        const responseFromModifyUser = await UserModel(
          tenant.toLowerCase(),
        ).modify(
          {
            filter,
            update,
          },
          next,
        );
        if (responseFromModifyUser.success === true) {
          /**
           * Based on the version number, return something different
           */
          const responseFromSendEmail = await mailer.forgot(
            {
              email: filter.email,
              token,
              tenant,
              version,
              slug,
              priority: "high",
            },
            next,
          );

          if (responseFromSendEmail) {
            logObject("responseFromSendEmail", responseFromSendEmail);
            if (responseFromSendEmail.success === true) {
              return {
                success: true,
                message: FORGOT_PASSWORD_GENERIC_MESSAGE,
                status: httpStatus.OK,
              };
            } else if (responseFromSendEmail.success === false) {
              return responseFromSendEmail;
            }
          } else {
            logger.error("mailer.forgot did not return a response");
            return next(
              new HttpError(
                "Internal Server Error",
                httpStatus.INTERNAL_SERVER_ERROR,
                { message: "Failed to send forgot password email" },
              ),
            );
          }
        } else if (responseFromModifyUser.success === false) {
          return responseFromModifyUser;
        }
      } else if (responseFromGenerateResetToken.success === false) {
        return responseFromGenerateResetToken;
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  updateForgottenPassword: async (request, next) => {
    try {
      const { resetPasswordToken, password, revokeSessions } = request.body;
      const { tenant } = request.query;

      // 1. Manually validate the new password
      const validationResult = createUserModule._validatePassword(password);
      if (!validationResult.isValid) {
        return next(validationResult.error);
      }

      const timeZone = moment.tz.guess();
      const filter = {
        resetPasswordToken,
        resetPasswordExpires: {
          $gt: moment().tz(timeZone).toDate(),
        },
      };

      const updatedUser = await UserModel(
        tenant.toLowerCase(),
      ).findOneAndUpdate(
        filter,
        {
          $set: {
            password: password, // pre-hook will hash this
            hasSetPassword: true,
            resetPasswordToken: null,
            resetPasswordExpires: null,
            // Opt-in: sign out every existing session with the old password.
            ...(readFlag(revokeSessions) && { sessionsRevokedAt: new Date() }),
          },
        },
        { new: true, context: "query" }, // No runValidators
      );

      if (!updatedUser) {
        // This check now covers both existence and expiration
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Password reset token is invalid or has expired.",
          }),
        );
      }
      // 2. Use findOneAndUpdate WITHOUT runValidators
      const { email, firstName, lastName } = updatedUser;
      // Asynchronously send email without blocking the response.
      mailer
        .updateForgottenPassword(
          {
            email,
            firstName,
            lastName,
          },
          next,
        )
        .catch((error) => {
          logger.error(
            `Failed to send password reset confirmation email to ${email}: ${error.message}`,
          );
        });

      return {
        success: true,
        message: "Password has been reset successfully",
        data: updatedUser.toJSON(),
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  updateKnownPassword: async (request, next) => {
    try {
      const {
        old_password,
        password: new_password,
        revokeSessions,
      } = request.body || {};
      const { tenant } = request.query || {};
      const userId = request.user && request.user._id;
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;

      if (!old_password || !new_password) {
        return next(
          new HttpError("Bad Request", httpStatus.BAD_REQUEST, {
            message: "old_password and new password are required",
          }),
        );
      }

      if (!userId) {
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message: "Missing authenticated user",
          }),
        );
      }

      // 1. Manually validate the new password
      const validationResult = createUserModule._validatePassword(new_password);
      if (!validationResult.isValid) {
        return next(validationResult.error);
      }

      const user = await UserModel(dbTenant).findById(userId);

      if (!user) {
        return next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "User not found",
          }),
        );
      }

      // Check if the old password is correct
      const isPasswordValid = await user.authenticateUser(old_password);
      if (!isPasswordValid) {
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message: "Invalid old password",
          }),
        );
      }

      if (old_password === new_password) {
        return next(
          new HttpError("Bad Request", httpStatus.BAD_REQUEST, {
            message: "New password must be different from old password",
          }),
        );
      }

      // 2. Use findOneAndUpdate to avoid .save() validation issues
      const updatedUser = await UserModel(dbTenant).findByIdAndUpdate(
        userId,
        {
          $set: {
            password: new_password, // pre-hook will hash this
            hasSetPassword: true,
            resetPasswordToken: null,
            resetPasswordExpires: null,
            // Opt-in: sign out every session, including the caller's.
            ...(readFlag(revokeSessions) && { sessionsRevokedAt: new Date() }),
          },
        },
        { new: true, context: "query" }, // No runValidators
      );

      if (!updatedUser) {
        return next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            {
              message: "Failed to update password",
            },
          ),
        );
      }

      return {
        success: true,
        message: "Password updated successfully",
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in updateKnownPassword: ${error.message}`,
      );
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  updateConsent: async (request, next) => {
    try {
      const { body, query, user } = request;
      const { tenant } = query;
      const { analytics } = body;

      if (typeof analytics !== "boolean") {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message:
              "The 'analytics' field must be a boolean value (true or false).",
          }),
        );
      }

      const filter = { _id: user._id };
      const update = {
        $set: {
          "consent.analytics": analytics,
          "consent.lastUpdated": new Date(),
        },
      };

      const updatedUser = await UserModel(tenant).findOneAndUpdate(
        filter,
        update,
        {
          new: true,
        },
      );

      if (!updatedUser) {
        return next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "User not found.",
          }),
        );
      }

      // TEMPORARILY DISABLED FOR STABILITY: Sync consent status with PostHog
      // if (updatedUser) {
      //   try {
      //     analyticsService.identify(updatedUser._id.toString(), {
      //       analytics_consent: analytics,
      //     });
      //   } catch (analyticsError) {
      //     logger.error(
      //       `PostHog identify/consent error: ${analyticsError.message}`
      //     );
      //   }
      // }

      return {
        success: true,
        message: "Consent settings updated successfully.",
        data: updatedUser.consent,
        status: httpStatus.OK,
      };
    } catch (error) {
      return next(error);
    }
  },

  assignCohorts: async (request, next) => {
    try {
      const { user_id } = request.params;
      const { cohort_ids } = request.body;
      const { tenant } = request.query;

      const user = await UserModel(tenant).findByIdAndUpdate(
        user_id,
        {
          $addToSet: {
            cohorts: { $each: cohort_ids.map((id) => new ObjectId(id)) },
          },
        },
        { new: true },
      );

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
        };
      }

      return {
        success: true,
        message: "Cohorts successfully assigned to user",
        data: {
          _id: user._id,
          email: user.email,
          cohorts: user.cohorts,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  listCohorts: async (request, next) => {
    try {
      const { user_id } = request.params;
      const { tenant } = request.query;
      const user = await UserModel(tenant)
        .findById(user_id)
        .select("cohorts")
        .lean();
      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
        };
      }
      return {
        success: true,
        message: "User cohorts listed successfully",
        data: user.cohorts || [],
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  initiatePasswordReset: async ({ email, token, tenant }) => {
    try {
      const update = {
        resetPasswordToken: token,
        resetPasswordExpires: Date.now() + 3600000, // 1 hour
      };

      // Use findOneAndUpdate to atomically update the document
      // This avoids running schema validators on the entire document
      const updatedUser = await UserModel(tenant)
        .findOneAndUpdate({ email }, update, { new: true })
        .lean();

      // If a user was found and updated, send the email.
      if (updatedUser) {
        await mailer.sendPasswordResetEmail({
          email: updatedUser.email,
          token,
          tenant,
          priority: "high",
        });
      } else {
        // Log that the user was not found, but do not throw an error to the client.
        logger.warn(
          `Password reset requested for non-existent email: ${email} in tenant: ${tenant}`,
        );
      }

      // Always return a success message to prevent user enumeration.
      return {
        success: true,
        message:
          "If an account with that email exists, you will receive a password reset code shortly.",
      };
    } catch (error) {
      // This will catch database errors or mailer errors.
      logger.error(
        `🐛🐛 Internal Server Error in initiatePasswordReset: ${error.message}`,
      );
      // Re-throw a generic error to be handled by the controller.
      throw new HttpError(
        "Unable to initiate password reset",
        httpStatus.INTERNAL_SERVER_ERROR,
        {
          message:
            "An internal error occurred during the password reset process.",
        },
      );
    }
  },

  // Supports a two-step login flow (email first, then password/SSO based on
  // the response). Unlike initiatePasswordReset, this intentionally reveals
  // account existence — that's the point of the feature — mitigated by
  // rate limiting at the route layer rather than a generic response here.
  checkEmailExists: async ({ email, tenant }) => {
    try {
      const normalizedEmail = (email || "").toLowerCase().trim();
      const user = await UserModel(tenant)
        .findOne({ email: normalizedEmail })
        .select(
          "password hasSetPassword google_id github_id linkedin_id microsoft_id twitter_id facebook_id apple_id",
        )
        .lean();

      if (!user) {
        return { success: true, exists: false };
      }

      return {
        success: true,
        exists: true,
        authMethods: buildAuthMethods(user),
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in checkEmailExists: ${error.message}`,
      );
      throw new HttpError(
        "Unable to check email",
        httpStatus.INTERNAL_SERVER_ERROR,
        { message: "An internal error occurred while checking the email." },
      );
    }
  },

  exchangeOAuthCode: async (request, next) => {
    try {
      const { code, code_verifier } = request.body || {};
      const tenant = isEmpty(request.query && request.query.tenant)
        ? constants.DEFAULT_TENANT || "airqo"
        : request.query.tenant;

      const result = await OAuthCodeModel(tenant).consume({
        code,
        codeVerifier: code_verifier,
      });

      if (!result.success) {
        logger.warn(`OAuth code exchange rejected: ${result.reason}`);
        return next(
          new HttpError("Invalid authorization code", httpStatus.BAD_REQUEST, {
            message:
              "The authorization code is invalid, expired, already used, or the code_verifier does not match.",
          }),
        );
      }

      return {
        success: true,
        message: "Authorization code exchanged successfully",
        token: result.token,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  setPassword: async (request, next) => {
    try {
      const { password, confirmPassword } = request.body;
      const tenant =
        isEmpty(request.query.tenant)
          ? constants.DEFAULT_TENANT || "airqo"
          : request.query.tenant;

      if (password !== confirmPassword) {
        return next(
          new HttpError("Passwords do not match", httpStatus.BAD_REQUEST, {
            message: "password and confirmPassword must be identical",
          }),
        );
      }

      const validationResult = createUserModule._validatePassword(password);
      if (!validationResult.isValid) {
        return next(validationResult.error);
      }

      // Atomic conditional update: only matches when hasSetPassword is not true.
      // Prevents both the TOCTOU race and existing-password bypass in one query.
      const updated = await UserModel(tenant).findOneAndUpdate(
        { _id: request.user._id, hasSetPassword: { $ne: true } },
        { $set: { password, hasSetPassword: true } },
        { new: false, context: "query" },
      );

      if (!updated) {
        // Either the user doesn't exist or hasSetPassword was already true.
        const exists = await UserModel(tenant)
          .exists({ _id: request.user._id })
          .lean();
        if (!exists) {
          return next(
            new HttpError("User not found", httpStatus.NOT_FOUND, {
              message: "Authenticated user record could not be found",
            }),
          );
        }
        return next(
          new HttpError("Password already set", httpStatus.BAD_REQUEST, {
            message:
              "A password is already configured for this account. Use the change password flow instead.",
          }),
        );
      }

      // Audit and notify the owner: a password added through this path
      // becomes a new sign-in method on the account.
      logger.info("Password set on account without a prior password", {
        userId: String(request.user._id),
        tenant,
      });
      if (updated.email) {
        mailer
          .passwordSet({
            email: updated.email,
            firstName: updated.firstName,
            lastName: updated.lastName,
          })
          .catch((mailError) => {
            logger.error(
              `Failed to send password-set notification for user ${request.user._id}: ${mailError.message}`,
            );
          });
      }

      return {
        success: true,
        message: "Password set successfully. You can now log in with your email and password.",
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  resetPassword: async ({ token, password, tenant, revokeSessions }, next) => {
    try {
      // 1. Manually validate the new password
      const validationResult = createUserModule._validatePassword(password);
      if (!validationResult.isValid) {
        return next(validationResult.error);
      }

      const resetPasswordToken = token;
      const timeZone = moment.tz.guess();
      const filter = {
        resetPasswordToken,
        resetPasswordExpires: {
          $gt: moment().tz(timeZone).toDate(),
        },
      };

      const updatedUser = await UserModel(tenant).findOneAndUpdate(
        filter,
        {
          $set: {
            password: password, // pre-hook will hash this
            hasSetPassword: true,
            resetPasswordToken: null,
            resetPasswordExpires: null,
            // Opt-in: sign out every existing session with the old password.
            ...(readFlag(revokeSessions) && { sessionsRevokedAt: new Date() }),
          },
        },
        { new: true, context: "query" }, // No runValidators
      );

      if (!updatedUser) {
        // This check now covers both existence and expiration
        return next(
          new HttpError(
            "Password reset token is invalid or has expired.",
            httpStatus.BAD_REQUEST,
          ),
        );
      }
      // 2. Use findOneAndUpdate WITHOUT runValidators
      const { email, firstName, lastName } = updatedUser;
      // Asynchronously send email without blocking the response.
      mailer
        .updateForgottenPassword(
          {
            email,
            firstName,
            lastName,
          },
          next,
        )
        .catch((error) => {
          logger.error(
            `Failed to send password reset confirmation email to ${email}: ${error.message}`,
          );
        });

      return {
        success: true,
        message: "Password reset successful",
        data: updatedUser.toJSON(),
        status: httpStatus.OK,
      };
    } catch (error) {
      logObject("error", error);
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  generateResetToken: () => {
    try {
      const token = crypto.randomBytes(20).toString("hex");
      return {
        success: true,
        message: "token generated successfully",
        data: token,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          message: error.message,
        },
      };
    }
  },
  isPasswordTokenValid: async (
    { tenant = "airqo", filter = {} } = {},
    next,
  ) => {
    try {
      const dbTenant = tenant ? String(tenant).toLowerCase() : tenant;
      const responseFromListUser = await UserModel(dbTenant).list(
        {
          filter,
        },
        next,
      );
      logObject("responseFromListUser", responseFromListUser);
      if (responseFromListUser.success === true) {
        if (
          isEmpty(responseFromListUser.data) ||
          responseFromListUser.data.length > 1
        ) {
          return next(
            new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
              message: "password reset link is invalid or has expired",
            }),
          );
        } else if (responseFromListUser.data.length === 1) {
          return {
            success: true,
            message: "password reset link is valid",
            status: httpStatus.OK,
            data: responseFromListUser.data[0],
          };
        }
      } else if (responseFromListUser.success === false) {
        return responseFromListUser;
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  subscribeToNewsLetter: async (request, next) => {
    try {
      const {
        email,
        tags,
        firstName,
        lastName,
        address,
        city,
        state,
        zipCode,
      } = request.body;

      const subscriberHash = md5(email);
      const listId = constants.MAILCHIMP_LIST_ID;

      const mergeFields = {
        ...(firstName && { FNAME: firstName }),
        ...(lastName && { LNAME: lastName }),
        ...(city && { CITY: city }),
        ...(state && { STATE: state }),
        ...(zipCode && { ZIP: zipCode }),
        // ADDRESS requires a complete structured object; omit it when city/state/zip are missing
        ...(address &&
          city &&
          state &&
          zipCode && {
            ADDRESS: { addr1: address, city, state, zip: zipCode },
          }),
      };

      const responseFromMailChimp = await mailchimp.lists.setListMember(
        listId,
        subscriberHash,
        {
          email_address: email,
          status_if_new: "subscribed",
          merge_fields: mergeFields,
        },
      );
      const existingTags = responseFromMailChimp.tags.map((tag) => tag.name);

      const allUniqueTags = [...new Set([...existingTags, ...tags])];
      const formattedTags = allUniqueTags.map((tag) => {
        return {
          name: tag,
          status: "active",
        };
      });

      const responseFromUpdateSubscriberTags =
        await mailchimp.lists.updateListMemberTags(
          constants.MAILCHIMP_LIST_ID,
          subscriberHash,
          {
            body: {
              tags: formattedTags,
            },
          },
        );

      if (responseFromUpdateSubscriberTags === null) {
        return {
          success: true,
          status: httpStatus.OK,
          message:
            "successfully subscribed the email address to the AirQo newsletter",
        };
      } else {
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            {
              message:
                "unable to Update Subsriber Tags for the newsletter subscription",
            },
          ),
        );
      }
    } catch (error) {
      const errBody = error.response?.body || {};
      logObject("error.response.body", errBody);
      logger.error(`🐛🐛 Internal Server Error ${stringify(errBody)}`);
      return next(
        new HttpError(
          "Internal Server Error",
          errBody.status || httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message, ...errBody },
        ),
      );
    }
  },
  unSubscribeFromNewsLetter: async (request, next) => {
    try {
      const { email } = request.body;

      const subscriberHash = md5(email.toLowerCase());
      const listId = constants.MAILCHIMP_LIST_ID;

      const responseFromMailChimp = await mailchimp.lists.setListMember(
        listId,
        subscriberHash,
        { email_address: email, status: "unsubscribed" },
      );

      logObject("responseFromMailChimp", responseFromMailChimp);

      if (responseFromMailChimp.status !== "unsubscribed") {
        return next(
          new HttpError(
            `Failed to unsubscribe from newsletter`,
            httpStatus.INTERNAL_SERVER_ERROR,
          ),
        );
      }

      return {
        success: true,
        status: httpStatus.OK,
        message: `Successfully unsubscribed ${email} from the AirQo newsletter`,
      };
    } catch (error) {
      logObject("error", error);
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  reSubscribeToNewsLetter: async (request, next) => {
    try {
      return {
        success: false,
        status: httpStatus.NOT_IMPLEMENTED,
        message: "work in progress",
        errors: {
          message: "not yet implemented, work in progress",
        },
      };
      const { email } = request.body;

      const subscriberHash = md5(email.toLowerCase());
      const listId = constants.MAILCHIMP_LIST_ID;

      // Add member to the list
      const responseFromMailChimp = await mailchimp.lists.addListMember(
        listId,
        subscriberHash,
        {
          email_address: email,
          status: "subscribed",
        },
      );

      logObject("responseFromMailChimp", responseFromMailChimp);

      return {
        status: httpStatus.OK,
        success: true,
        message: "Successfully resubscribed to the AirQo newsletter",
      };
    } catch (error) {
      logObject("resubscribe error", error.response.body);
      logger.error(
        `🐛🐛 Internal Server Error ${stringify(error.response.body)}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message, ...error.response.body },
        ),
      );
    }
  },
  unSubscribeFromNewsLetterV2: async (request, next) => {
    try {
      const { email } = request.body;

      const subscriberHash = md5(email.toLowerCase());
      const listId = constants.MAILCHIMP_LIST_ID;

      // Delete member permanently
      const responseFromMailChimp =
        await mailchimp.lists.deleteListMemberPermanent(listId, subscriberHash);
      logObject("responseFromMailChimp", responseFromMailChimp);

      if (responseFromMailChimp.status_code !== 200) {
        logObject("responseFromMailChimp", responseFromMailChimp);
        return next(
          new HttpError(
            `Failed to unsubscribe from newsletter: ${responseFromMailChimp.error}`,
            httpStatus.INTERNAL_SERVER_ERROR,
          ),
        );
      }

      res.status(httpStatus.NO_CONTENT).json({
        success: true,
        message: "Successfully unsubscribed from the AirQo newsletter",
      });
    } catch (error) {
      logObject("error.response.body", error.response.body);

      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError("Internal Server Error", error.response.body.status, {
          message: error.message,
          ...error.response.body,
        }),
      );
    }
  },
  deleteMobileUserData: async (request, next) => {
    try {
      const { userId, token } = request.params;

      const userRecord = await admin.auth().getUser(userId);

      let creationTime = userRecord.metadata.creationTime;
      creationTime = creationTime.replace(/\D/g, "");

      const tokenString = `${userId}+${creationTime}`;

      const verificationToken = crypto
        .createHash("sha256")
        .update(tokenString)
        .digest("hex");

      if (token !== verificationToken) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Invalid token",
          }),
        );
      }

      try {
        await firebaseAuth.getAuth().deleteUser(userId);
        const collectionList = [
          constants.FIREBASE_COLLECTION_KYA,
          constants.FIREBASE_COLLECTION_ANALYTICS,
          constants.FIREBASE_COLLECTION_NOTIFICATIONS,
          constants.FIREBASE_COLLECTION_FAVORITE_PLACES,
        ];
        const firebaseDb = getDb();
        const userCollectionRef = firebaseDb.collection(
          `${constants.FIREBASE_COLLECTION_USERS}`,
        );
        await userCollectionRef.doc(userId).delete();

        for (const collection of collectionList) {
          await deleteCollection({
            db: firebaseDb,
            collectionPath: `${collection}/${userId}/${userId}`,
            batchSize: 100,
          });
          await firebaseDb.collection(`${collection}`).doc(userId).delete();
        }
        logText("Document successfully deleted!");

        return {
          success: true,
          message: "User account has been deleted.",
          status: httpStatus.OK,
        };
      } catch (error) {
        logger.error(`🐛🐛 Internal Server Error ${error.message}`);
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            { message: error.message },
          ),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  emailReport: async (request, next) => {
    try {
      const { body, files } = request;
      const { senderEmail, recepientEmails } = body;
      const pdfFile = files.pdf;
      const csvFile = files.csv;

      const normalizedRecepientEmails = Array.isArray(recepientEmails)
        ? recepientEmails
        : [recepientEmails];

      let responseFromSendEmail = {};

      responseFromSendEmail = await mailer.sendReport(
        {
          senderEmail,
          normalizedRecepientEmails,
          pdfFile,
          csvFile,
        },
        next,
      );

      if (responseFromSendEmail.success === true) {
        return {
          success: true,
          message: "Successfully sent the Report File",
          status: httpStatus.OK,
        };
      } else if (responseFromSendEmail.success === false) {
        logger.error(`Failed to send Report`);
        const errorObject = responseFromSendEmail.errors
          ? responseFromSendEmail.errors
          : {};
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            {
              message: "Failed to send Report",
              ...errorObject,
            },
          ),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  subscribeToNotifications: async (request, next) => {
    try {
      let { email, type, tenant, user_id } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };

      if (!isEmpty(user_id)) {
        const user = await UserModel(tenant)
          .findOne({ _id: user_id })
          .select("email")
          .lean();
        if (isEmpty(user)) {
          return {
            success: false,
            message: "Bad Request Error",
            status: httpStatus.BAD_REQUEST,
            errors: { message: `Provided user_id ${user_id} does not exist` },
          };
        }
        logObject("the email", user.email);
        email = user.email;
      }

      const updatedSubscription = await SubscriptionModel(
        tenant,
      ).findOneAndUpdate(
        { email },
        { $set: { [`notifications.${type}`]: true } },
        { new: true, upsert: true },
      );

      if (updatedSubscription) {
        return {
          success: true,
          message: `Successfully Subscribed to ${type} notifications`,
          status: httpStatus.OK,
        };
      } else {
        return {
          success: false,
          message: `Internal Server Error`,
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: {
            message: `Failed to subscribe users to ${type} notifications`,
          },
        };
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
      return;
    }
  },
  unSubscribeFromNotifications: async (request, next) => {
    try {
      let { email, type, tenant, user_id } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };
      if (!isEmpty(user_id)) {
        const user = await UserModel(tenant)
          .findOne({ _id: user_id })
          .select("email")
          .lean();
        if (isEmpty(user)) {
          return {
            success: false,
            message: "Bad Request Error",
            status: httpStatus.BAD_REQUEST,
            errors: { message: `Provided user_id ${user_id} does not exist` },
          };
        }
        email = user.email;
      }

      const updatedSubscription = await SubscriptionModel(
        tenant,
      ).findOneAndUpdate(
        { email },
        { $set: { [`notifications.${type}`]: false } },
        { new: true, upsert: true },
      );

      if (updatedSubscription) {
        return {
          success: true,
          message: `Successfully UnSubscribed user from ${type} notifications`,
          status: httpStatus.OK,
        };
      } else {
        return {
          success: false,
          message: `Internal Server Error`,
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: {
            message: `Failed to UnSubscribe the user from ${type} notifications`,
          },
        };
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
      return;
    }
  },
  checkNotificationStatus: async (request, next) => {
    try {
      let { email, type, tenant, user_id } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };

      // If user_id is provided, get the email from the user record
      if (!isEmpty(user_id)) {
        const user = await UserModel(tenant)
          .findOne({ _id: user_id })
          .select("email")
          .lean();

        if (isEmpty(user)) {
          return {
            success: false,
            message: "Bad Request Error",
            status: httpStatus.BAD_REQUEST,
            errors: { message: `Provided user_id ${user_id} does not exist` },
          };
        }

        email = user.email;
      }

      // Validate that we have an email
      if (isEmpty(email)) {
        return {
          success: false,
          message: "Bad Request Error",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "Email or user_id is required" },
        };
      }

      // Use the SubscriptionModel's checkNotificationStatus method
      const result = await SubscriptionModel(tenant).checkNotificationStatus(
        {
          email,
          type,
        },
        next,
      );

      return result;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);

      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: error.message },
      };
    }
  },
  getOrganizationBySlug: async (request, next) => {
    try {
      const { params, query } = request;
      const { org_slug } = params;
      const { tenant } = query;

      const group = await GroupModel(tenant).findOne({
        organization_slug: org_slug,
      });

      if (!group) {
        next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "Organization not found",
          }),
        );
      }

      return {
        success: true,
        message: "Organization found successfully",
        data: {
          name: group.grp_title,
          slug: group.organization_slug,
          logo: group.grp_profile_picture,
          theme: group.theme,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  registerViaOrgSlug: async (request, next) => {
    try {
      const { body, params, query } = request;
      const { org_slug } = params;
      const { tenant } = query;

      // Find the organization
      const group = await GroupModel(tenant).findOne({
        organization_slug: org_slug,
      });

      if (!group) {
        next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "Organization not found",
          }),
        );
        return;
      }

      // Create user with organization pre-populated
      const userBody = {
        ...pickSignupProfileFields(body),
        organization: group.grp_title,
        long_organization: group.grp_title,
        // Server-owned: same policy as other web sign-ups (v3), so the email
        // must be confirmed before the first login. Accounts created here
        // before this change keep v2 and log in as they always have.
        analyticsVersion: 3,
      };

      // Register the user
      const responseFromCreateUser = await UserModel(tenant).register(
        userBody,
        next,
      );

      if (responseFromCreateUser.success === true) {
        const createdUser = responseFromCreateUser.data;
        const user_id = createdUser._doc._id;

        // Generate verification token
        const token = accessCodeGenerator
          .generate(
            constants.RANDOM_PASSWORD_CONFIGURATION(constants.TOKEN_LENGTH),
          )
          .toUpperCase();

        // Create token record
        const tokenCreationBody = {
          token,
          name: createdUser._doc.firstName,
          user_id,
        };

        const responseFromCreateToken = await VerifyTokenModel(
          tenant.toLowerCase(),
        ).register(tokenCreationBody, next);

        if (responseFromCreateToken.success === false) {
          return responseFromCreateToken;
        }

        // Assign user to the group
        const assignRequest = {
          params: {
            grp_id: group._id,
            user_id: user_id,
          },
          query: { tenant },
        };

        await createGroupUtil.assignOneUser(assignRequest, next);

        // Send verification email with organization context
        const responseFromSendEmail = await mailer.verifyEmail(
          {
            user_id,
            token,
            email: createdUser._doc.email,
            firstName: createdUser._doc.firstName,
            organization: group.grp_title, // Add organization context
            org_slug: org_slug, // Add organization slug for branded links
          },
          next,
        );

        // Track analytics event
        logObject("New user registration via branded URL", {
          user_id: user_id,
          org_slug,
          group_id: group._id,
        });

        if (responseFromSendEmail && responseFromSendEmail.success === true) {
          return {
            success: true,
            message:
              "User registered successfully. An email has been sent for verification.",
            data: {
              firstName: createdUser._doc.firstName,
              lastName: createdUser._doc.lastName,
              email: createdUser._doc.email,
              organization: group.grp_title,
              verified: createdUser._doc.verified,
            },
            status: httpStatus.CREATED,
          };
        } else if (
          responseFromSendEmail &&
          responseFromSendEmail.success === false
        ) {
          return responseFromSendEmail;
        } else {
          logger.error("mailer.verifyEmail did not return a response");
          return next(
            new HttpError(
              "Internal Server Error",
              httpStatus.INTERNAL_SERVER_ERROR,
              { message: "Failed to send verification email" },
            ),
          );
        }
      }

      return responseFromCreateUser;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  /**
   * Ensures a user has the default AirQo role.
   * This is a non-blocking operation, intended to be called in a fire-and-forget manner.
   */

  ensureDefaultAirqoRole: async (user, tenant) => {
    try {
      let needsUpdate = false;
      const updateQuery = {};

      // --- Create mutable copies of the role arrays, preserving ObjectIDs ---
      const isObjectId = (v) =>
        v &&
        (v instanceof mongoose.Types.ObjectId || v._bsontype === "ObjectID");
      const toObjectId = (v) =>
        isObjectId(v)
          ? v
          : mongoose.Types.ObjectId.isValid(v)
            ? new mongoose.Types.ObjectId(v)
            : v;

      // --- 1. Consolidate duplicate roles for all GROUPS (Safer Implementation) ---
      const groupRoleMap = new Map();
      (user.group_roles || []).forEach((assignment) => {
        if (assignment && assignment.group) {
          const groupId = assignment.group.toString();
          if (!groupRoleMap.has(groupId)) groupRoleMap.set(groupId, []);
          groupRoleMap.get(groupId).push(assignment);
        }
      });

      const consolidatedGroupRoles = [];
      for (const [groupId, assignments] of groupRoleMap.entries()) {
        if (assignments.length > 1) {
          logger.info(
            `[Role Consolidation] User ${user.email} has ${assignments.length} roles for group ${groupId}. Consolidating.`,
          );
          const group = await GroupModel(tenant).findById(groupId).lean();
          if (!group) {
            // If group doesn't exist, keep the assignments to be filtered later
            consolidatedGroupRoles.push(...assignments);
            continue;
          }

          let desiredRole;
          if (group.grp_title.toLowerCase() === "airqo") {
            const possibleRoles = await RoleModel(tenant)
              .find({ group_id: groupId })
              .lean();
            const superAdminRole = possibleRoles.find(
              (r) =>
                r.role_code &&
                r.role_code.toUpperCase() === "AIRQO_SUPER_ADMIN",
            );
            const adminRole = possibleRoles.find(
              (r) => r.role_code && r.role_code.toUpperCase() === "AIRQO_ADMIN",
            );
            const defaultUserRole = possibleRoles.find(
              (r) =>
                r.role_code &&
                r.role_code.toUpperCase() === "AIRQO_DEFAULT_USER",
            );
            const userRoleIds = new Set(
              assignments.map((a) => a.role && a.role.toString()),
            );

            if (
              superAdminRole &&
              userRoleIds.has(superAdminRole._id.toString())
            ) {
              desiredRole = superAdminRole;
            } else if (adminRole && userRoleIds.has(adminRole._id.toString())) {
              desiredRole = adminRole;
            } else {
              desiredRole = defaultUserRole;
            }
          } else {
            const possibleRoles = await RoleModel(tenant)
              .find({ group_id: mongoose.Types.ObjectId(groupId) })
              .lean();
            const present = new Set(
              assignments.map((a) => a.role && a.role.toString()),
            );
            const prefer = (suffix) =>
              possibleRoles.find(
                (r) =>
                  r.role_code &&
                  r.role_code.endsWith(suffix) &&
                  present.has(r._id.toString()),
              );
            desiredRole =
              prefer("_SUPER_ADMIN") ||
              prefer("_ADMIN") ||
              prefer("_MANAGER") ||
              prefer("_DEFAULT_MEMBER");

            if (!desiredRole) {
              const orgName = normalizeName(group.grp_title);
              const defaultMember = possibleRoles.find(
                (r) => r.role_code === `${orgName}_DEFAULT_MEMBER`,
              );
              desiredRole =
                defaultMember ||
                possibleRoles.find((r) => present.has(r._id.toString()));
            }
          }

          if (desiredRole) {
            const earliestCreatedAt = new Date(
              Math.min(
                ...assignments.map((a) =>
                  new Date(a.createdAt || Date.now()).getTime(),
                ),
              ),
            );
            consolidatedGroupRoles.push({
              group: mongoose.Types.ObjectId(groupId),
              role: desiredRole._id,
              userType: "user",
              createdAt: earliestCreatedAt,
            });
          } else {
            // Fallback: if no desired role is found, keep the first one to prevent data loss
            consolidatedGroupRoles.push(assignments[0]);
          }
        } else {
          // Only one role for this group, keep it.
          consolidatedGroupRoles.push(assignments[0]);
        }
      }
      let finalGroupRoles = consolidatedGroupRoles;

      // --- 3. Remove Deprecated Roles ---
      const deprecatedRoleNames = constants.DEPRECATED_ROLE_NAMES;
      const deprecatedRoles = await RoleModel(tenant)
        .find({ role_name: { $in: deprecatedRoleNames } })
        .select("_id")
        .lean();
      const deprecatedRoleIds = new Set(
        deprecatedRoles.map((r) => r._id.toString()),
      );

      if (deprecatedRoleIds.size > 0) {
        finalGroupRoles = finalGroupRoles.filter(
          (a) => a.role && !deprecatedRoleIds.has(a.role.toString()),
        );
      }

      // --- 4. Add default AirQo role if missing ---
      const airqoGroup = await GroupModel(tenant)
        .findOne({ grp_title: { $regex: /^airqo$/i } })
        .lean();
      if (airqoGroup) {
        const hasAirqoRole = finalGroupRoles.some(
          (a) => a.group && a.group.toString() === airqoGroup._id.toString(),
        );
        if (
          !hasAirqoRole &&
          (user.organization || "").toLowerCase() === "airqo"
        ) {
          const defaultAirqoRole = await RoleModel(tenant)
            .findOne({
              role_code: "AIRQO_DEFAULT_USER",
              group_id: airqoGroup._id,
            })
            .lean();
          if (defaultAirqoRole) {
            finalGroupRoles.push({
              group: airqoGroup._id,
              role: defaultAirqoRole._id,
              userType: "user",
              createdAt: new Date(),
            });
          }
        }
      }

      // --- 5. Compare final arrays with originals to see if an update is needed ---
      const canonicalize = (arr, type) => {
        if (!Array.isArray(arr)) {
          return [];
        }
        return arr
          .map((a) => {
            if (!a) return null;
            const ctxId = type === "group" ? a.group : a.network;
            return {
              ctx: ctxId ? ctxId.toString() : null,
              role: a.role ? a.role.toString() : null,
              userType: a.userType || "user",
            };
          })
          .filter((x) => x && x.ctx && x.role)
          .sort(
            (x, y) =>
              x.ctx.localeCompare(y.ctx) || x.role.localeCompare(y.role),
          );
      };

      const originalGroupCanon = canonicalize(user.group_roles, "group");
      const finalGroupCanon = canonicalize(finalGroupRoles, "group");

      if (
        JSON.stringify(originalGroupCanon) !== JSON.stringify(finalGroupCanon)
      ) {
        finalGroupRoles = finalGroupRoles
          .filter((r) => r && r.group && r.role)
          .sort(
            (a, b) =>
              a.group.toString().localeCompare(b.group.toString()) ||
              a.role.toString().localeCompare(b.role.toString()),
          );
        updateQuery.$set = {
          group_roles: finalGroupRoles,
        };
        needsUpdate = true;
      }

      // --- 6. Handle other cleanups ---
      if (user.privilege) {
        updateQuery.$unset = { privilege: "" };
        needsUpdate = true;
      }

      // --- 7. Execute the update if anything changed ---
      if (needsUpdate) {
        await UserModel(tenant).findByIdAndUpdate(user._id, updateQuery);
        logger.info(
          `[Role Cleanup] Successfully consolidated and cleaned roles for user ${user.email}.`,
        );
      }
    } catch (error) {
      logger.error(
        `[Role Cleanup] Error during role cleanup for ${
          user ? user.email : "unknown user"
        }: ${error.message}`,
      );
    }
  },

  /**
   * Determines the effective token strategy for a user.
   * Priority: Request override > User preference > System default.
   */
  /**
   * POST /users/sessions/revoke — sign the caller out everywhere.
   * Every login token issued to them so far stops working, including the one
   * used for this request. With keepCurrentSession, a replacement token is
   * returned so the caller stays signed in on this device.
   */
  revokeOwnSessions: async (request, next) => {
    try {
      const { tenant } = request.query || {};
      const dbTenant = String(
        tenant || constants.DEFAULT_TENANT || "airqo",
      ).toLowerCase();
      const userId = request.user && request.user._id;
      if (!userId) {
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message: "Missing authenticated user",
          }),
        );
      }

      const keepCurrentSession = readFlag(
        request.body && request.body.keepCurrentSession,
      );
      const sessionsRevokedAt = keepCurrentSession
        ? revokedAtKeepingNewTokens()
        : new Date();
      const user = await UserModel(dbTenant)
        .findByIdAndUpdate(
          userId,
          { $set: { sessionsRevokedAt } },
          { new: true, context: "query" },
        )
        .lean();
      if (!user) {
        return next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "User not found",
          }),
        );
      }

      logger.info(
        `🔐 Sessions revoked by user ${userId} at ${sessionsRevokedAt.toISOString()}`,
      );

      const data = { sessionsRevokedAt };
      if (keepCurrentSession) {
        const tokenFactory = new AbstractTokenFactory(dbTenant);
        const strategy = createUserModule._getEffectiveTokenStrategy(user);
        const newToken = await tokenFactory.createToken(user, strategy, {
          expiresIn: `${constants.JWT_EXPIRES_IN_SECONDS || 86400}s`,
        });
        data.token = `JWT ${newToken}`;
      }

      return {
        success: true,
        message: data.token
          ? "All other sessions have been signed out"
          : "All sessions have been signed out. Please log in again.",
        data,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 revokeOwnSessions error: ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  /**
   * POST /users/admin/users/:user_id/sessions/revoke — sign another user out
   * everywhere (e.g. a leaked token or a compromised account).
   */
  revokeUserSessions: async (request, next) => {
    try {
      const { tenant } = request.query || {};
      const dbTenant = String(
        tenant || constants.DEFAULT_TENANT || "airqo",
      ).toLowerCase();
      const { user_id } = request.params || {};
      const actorId = request.user && request.user._id;

      const sessionsRevokedAt = new Date();
      const user = await UserModel(dbTenant)
        .findByIdAndUpdate(
          user_id,
          { $set: { sessionsRevokedAt } },
          { new: true, context: "query" },
        )
        .select("_id")
        .lean();
      if (!user) {
        return next(
          new HttpError("Not Found", httpStatus.NOT_FOUND, {
            message: "User not found",
          }),
        );
      }

      logger.info(
        `🔐 Sessions of user ${user_id} revoked by admin ${actorId} at ${sessionsRevokedAt.toISOString()}`,
      );

      return {
        success: true,
        message: "All sessions for this user have been signed out",
        data: { userId: String(user._id), sessionsRevokedAt },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 revokeUserSessions error: ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  _getEffectiveTokenStrategy: (user, preferredStrategyFromRequest) => {
    // This function determines the safest and most effective token strategy for a user login.
    // It prioritizes security and stability by preventing the generation of oversized tokens
    // that can cause gateway errors (502 Bad Gateway).

    const { tokenConfig } = require("@config/tokenStrategyConfig");

    // Define strategies that are known to be large and should be avoided for login tokens.
    const DISALLOWED_STRATEGIES = new Set([
      constants.TOKEN_STRATEGIES.LEGACY,
      constants.TOKEN_STRATEGIES.STANDARD,
    ]);

    const SAFE_FALLBACK_STRATEGY =
      constants.TOKEN_STRATEGIES.NO_ROLES_AND_PERMISSIONS;

    // Determine the initial desired strategy based on priority:
    // 1. Strategy passed in the current request body.
    // 2. User's saved preference in their profile.
    // 3. System-wide default strategy.
    let desiredStrategy =
      preferredStrategyFromRequest ||
      user.preferredTokenStrategy ||
      tokenConfig.defaultStrategy;

    // If a global override is active (e.g., for emergency mitigation), it takes highest priority.
    if (constants.FORCE_SAFE_TOKEN_STRATEGY === true) {
      if (desiredStrategy !== SAFE_FALLBACK_STRATEGY) {
        logger.warn(
          `FORCE_SAFE_TOKEN_STRATEGY is active. Overriding requested strategy '${desiredStrategy}' with '${SAFE_FALLBACK_STRATEGY}' for user ${user.email}.`,
        );
      }
      logger.info(
        `Using forced safe token strategy: ${SAFE_FALLBACK_STRATEGY}`,
      );
      return SAFE_FALLBACK_STRATEGY;
    }

    // Validate if the desired strategy is a known, valid strategy.
    if (!Object.values(constants.TOKEN_STRATEGIES).includes(desiredStrategy)) {
      logger.warn(
        `Invalid token strategy '${desiredStrategy}' requested for user ${user.email}. Falling back to '${SAFE_FALLBACK_STRATEGY}'.`,
      );
      return SAFE_FALLBACK_STRATEGY;
    }

    // Prevent the use of disallowed large strategies for login.
    if (DISALLOWED_STRATEGIES.has(desiredStrategy)) {
      logger.warn(
        `Disallowed large token strategy '${desiredStrategy}' was requested for user ${user.email}. Overriding with '${SAFE_FALLBACK_STRATEGY}' to prevent potential login issues.`,
      );
      return SAFE_FALLBACK_STRATEGY;
    }

    // If the strategy is valid and allowed, use it.
    logger.info(
      `Using effective token strategy '${desiredStrategy}' for user ${user.email}.`,
    );
    return desiredStrategy;
  },
  /**
   * Centralized handler for user verification status.
   * @param {object} user - The user object to check.
   * @returns {object} A status object indicating the verification state.
   */
  _handleVerification: (user) => {
    if (!user) {
      return { shouldProceed: false, message: "User not found" };
    }
    if (user.verified) {
      return { shouldProceed: true };
    }

    if (user.analyticsVersion === 3) {
      return {
        shouldProceed: false,
        requiresV3Reminder: true,
        errorCode: EMAIL_NOT_VERIFIED,
        message:
          "Account not verified, verification email has been sent to your email.",
      };
    }

    if (user.analyticsVersion === 4) {
      return {
        shouldProceed: false,
        requiresV4Reminder: true,
        errorCode: EMAIL_NOT_VERIFIED,
        message:
          "Account not verified, verification email has been sent to your email.",
      };
    }

    // For other versions (e.g., 2 or undefined), allow login to proceed,
    // but do NOT auto-verify here. Call-sites must decide explicitly.
    return { shouldProceed: true };
  },

  /**
   * Constructs the standard update payload for a user upon successful login.
   * @param {object} user - The user object.
   * @param {object} verificationResult - The result from _handleVerification.
   * @param {string} [strategy=null] - The token strategy for migration purposes.
   * @returns {object} The MongoDB update object.
   */
  _constructLoginUpdate: (
    user,
    strategy = null,
    { autoVerify = false, stampHasSetPassword = false } = {},
  ) => {
    const currentDate = new Date();
    const updatePayload = {
      $set: {
        lastLogin: currentDate,
        lastActiveAt: currentDate,
        isActive: true,
      },
      $inc: { loginCount: 1 },
    };

    if (autoVerify && user.verified !== true) {
      updatePayload.$set.verified = true;
    }

    // Self-healing migration: only stamp hasSetPassword when called from a
    // verified password-login flow. OAuth and JWT callers pass the default
    // false so they never incorrectly mark OAuth-only accounts.
    if (stampHasSetPassword && user.hasSetPassword !== true) {
      updatePayload.$set.hasSetPassword = true;
    }

    // Handle one-time token strategy migration (only for enhanced login)
    if (
      strategy &&
      (!user.preferredTokenStrategy ||
        user.preferredTokenStrategy === constants.TOKEN_STRATEGIES.LEGACY ||
        user.preferredTokenStrategy === constants.TOKEN_STRATEGIES.STANDARD)
    ) {
      updatePayload.$set.preferredTokenStrategy = strategy;
      updatePayload.$set.tokenStrategyMigratedAt = new Date();
    }

    return updatePayload;
  },
  /**
   * Enhanced login with comprehensive role/permission data and optimized tokens
   */
  loginWithEnhancedTokens: async (request, next, options = {}) => {
    try {
      const { skipPasswordCheck = false } = options;
      const body = request.body || {};
      const query = request.query || {};
      const { email, password, preferredStrategy, includeDebugInfo } = body;
      const { tenant } = query;

      logObject("🔐 ENHANCED LOGIN:", {
        email,
        tenant,
        preferredStrategy,
        includeDebugInfo,
      });

      // Input validation
      if (!email || (!skipPasswordCheck && !password)) {
        return {
          success: false,
          message: "Email and password are required",
          status: httpStatus.BAD_REQUEST,
          errors: {
            email: !email ? "Email is required" : undefined,
            password:
              !skipPasswordCheck && !password
                ? "Password is required"
                : undefined,
          },
        };
      }

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";

      // Find user by email
      const user = await UserModel(dbTenant).findOne({ email }).exec();

      if (!user) {
        return {
          success: false,
          message: "Invalid login credentials provided",
          status: httpStatus.UNAUTHORIZED,
          errors: {
            credentials: "The email or password you entered is incorrect.",
          },
        };
      }

      // Verify password (skipped when the caller already established identity
      // through another verified channel, e.g. a one-time sign-in link token)
      if (!skipPasswordCheck) {
        const isPasswordValid = await user.authenticateUser(password);
        if (!isPasswordValid) {
          return {
            success: false,
            message: "Invalid login credentials provided",
            status: httpStatus.UNAUTHORIZED,
            errors: {
              credentials: "The email or password you entered is incorrect.",
            },
          };
        }
      }

      // Centralized verification check
      const verificationResult = createUserModule._handleVerification(user);
      if (!verificationResult.shouldProceed) {
        try {
          if (verificationResult.requiresV3Reminder) {
            await createUserModule.verificationReminder(
              { tenant: dbTenant, email: user.email },
              next,
            );
          } else if (verificationResult.requiresV4Reminder) {
            await createUserModule.mobileVerificationReminder(
              { tenant: dbTenant, email: user.email },
              next,
            );
          }
        } catch (reminderErr) {
          logger.warn(`Verification reminder failed: ${reminderErr.message}`);
        }
        return {
          success: false,
          message: verificationResult.message,
          errorCode: verificationResult.errorCode,
          status: httpStatus.FORBIDDEN,
          errors: {
            verification: "Email not verified",
          },
        };
      }

      try {
        const dnt =
          request?.headers?.["dnt"] === "1" ||
          request?.headers?.["sec-gpc"] === "1";
        const userConsented = user?.consent?.analytics === true;
        if (!dnt && userConsented) {
          analyticsService.track(user._id.toString(), "user_logged_in", {
            method: skipPasswordCheck ? "email_link" : "email_password",
          });
        }
      } catch (analyticsError) {
        logger.error(`PostHog login track error: ${analyticsError.message}`);
      }

      // Initialize RBAC service
      const rbacService = new RBACService(dbTenant);

      // Get comprehensive permission data
      logObject("🔍 Getting comprehensive permissions for user:", user._id);
      const loginPermissions = await rbacService.getUserPermissionsForLogin(
        user._id,
      );

      logObject("✅ Permissions calculated:", {
        allCount: loginPermissions.allPermissions?.length || 0,
        systemCount: loginPermissions.systemPermissions?.length || 0,
        groupCount: Object.keys(loginPermissions.groupPermissions).length,
        isSuperAdmin: loginPermissions.isSuperAdmin,
      });

      // Determine token strategy
      const strategy = createUserModule._getEffectiveTokenStrategy(
        user,
        preferredStrategy,
      );

      logObject("🎯 Using token strategy:", strategy);

      // Initialize token factory
      const tokenFactory = new AbstractTokenFactory(dbTenant);

      const populatedUser = await createUserModule._populateUserDataManually(
        user,
        dbTenant,
      );

      // --- START of new logic ---

      // Define a transition period cutoff date from constants, with fallbacks.
      let transitionCutoffDate = new Date(
        (constants.AUTH && constants.AUTH.TOKEN_TRANSITION_CUTOFF_DATE) ||
          process.env.TOKEN_TRANSITION_CUTOFF_DATE ||
          "2025-10-15T00:00:00Z",
      );

      // Validate the date to prevent errors from invalid configuration.
      if (Number.isNaN(transitionCutoffDate.getTime())) {
        logger.error(
          "Invalid TOKEN_TRANSITION_CUTOFF_DATE. Falling back to standard 24h expiration.",
        );
        transitionCutoffDate = new Date(0); // A date in the past.
      }

      const now = new Date();
      const isWithinTransitionPeriod = now < transitionCutoffDate;
      // Set the default token expiration. This will be used after the transition period ends.
      let effectiveExpiresIn =
        (constants.AUTH && constants.AUTH.DEFAULT_TOKEN_EXPIRATION) || "24h";

      /**
       * Token Expiration Logic:
       * 1. If we are WITHIN the transition period (before the cutoff date),
       *    calculate a dynamic expiry to last until the cutoff date. This gives
       *    all clients, especially mobile apps, a grace period to update.
       * 2. If we are AFTER the transition period, use the standard default expiration (e.g., "24h").
       */
      if (isWithinTransitionPeriod) {
        const remainingMilliseconds =
          transitionCutoffDate.getTime() - now.getTime();
        const remainingDays = Math.ceil(
          remainingMilliseconds / (1000 * 60 * 60 * 24),
        );
        // The token should last for the remaining transition period, but not less than 24 hours.
        effectiveExpiresIn = `${Math.max(1, remainingDays)}d`;
      }

      logger.info(`Token generation policy for ${user.email}:`, {
        isWithinTransitionPeriod,
        expiresIn: effectiveExpiresIn,
        transitionCutoff: transitionCutoffDate.toISOString(),
      });

      // Generate enhanced token
      const token = await tokenFactory.createToken(populatedUser, strategy, {
        expiresIn: effectiveExpiresIn,
        includePermissions:
          strategy !== constants.TOKEN_STRATEGIES.NO_ROLES_AND_PERMISSIONS,
      });

      // --- END of new logic ---

      if (!token) {
        return {
          success: false,
          message: "Failed to generate authentication token",
          status: httpStatus.INTERNAL_SERVER_ERROR,
        };
      }

      // Update login statistics and check for new device
      (async () => {
        try {
          // Decide if auto-verification should happen.
          // This preserves the original business logic for legacy users.
          const shouldAutoVerify =
            verificationResult.shouldProceed &&
            user.verified !== true &&
            user.analyticsVersion !== 3 &&
            user.analyticsVersion !== 4;

          const updatePayload = createUserModule._constructLoginUpdate(
            user,
            strategy,
            {
              autoVerify: shouldAutoVerify,
              stampHasSetPassword: !skipPasswordCheck,
            },
          );
          const updatedUser = await UserModel(dbTenant).findOneAndUpdate(
            { _id: user._id },
            updatePayload,
            { new: true, upsert: false, runValidators: true },
          );
          if (updatedUser) {
            // await createUserModule.ensureDefaultAirqoRole(
            //   updatedUser,
            //   dbTenant
            // );
          }
        } catch (updateError) {
          logger.error(
            `Login stats/roles update error: ${updateError.message}`,
          );
        }

        // New device detection and email notification
        try {
          const ip = extractIp(request);
          const uaString = request.headers["user-agent"] || "";
          const fingerprint = computeDeviceFingerprint(ip, uaString);

          // Atomic insert: only pushes the fingerprint if it is not already
          // present, preventing duplicate entries and concurrent-login races.
          const insertResult = await UserModel(dbTenant).updateOne(
            { _id: user._id, "knownDevices.fingerprint": { $ne: fingerprint } },
            {
              $push: {
                knownDevices: {
                  $each: [{ fingerprint, lastSeenAt: new Date() }],
                  $slice: -20,
                },
              },
            },
          );

          if (insertResult.modifiedCount > 0) {
            // Genuinely new device — resolve UA details and notify the user.
            // If the back-fill or email fails, roll back the inserted fingerprint
            // so the next login still triggers a notification attempt.
            try {
              const { os, browser, deviceType } = parseUserAgent(uaString);
              const location = await getIpLocation(ip);

              // Back-fill the UA fields now that we know it is a new device.
              await UserModel(dbTenant).updateOne(
                { _id: user._id, "knownDevices.fingerprint": fingerprint },
                { $set: { "knownDevices.$.os": os, "knownDevices.$.browser": browser, "knownDevices.$.deviceType": deviceType } },
              );

              const mailResult = await mailer.newDeviceLogin({
                email: user.email,
                tenant: dbTenant,
                firstName: user.firstName || "",
                lastName: user.lastName || "",
                os,
                browser,
                deviceType,
                location,
                loginTime: new Date(),
                // "Queued" is not "delivered" — if the queued job later fails
                // permanently, this tells the queue processor to undo the
                // knownDevices insert so the next login from this device
                // retries the notification instead of staying silently known.
                rollbackKnownDevice: {
                  userId: user._id.toString(),
                  fingerprint,
                },
              });

              if (!mailResult || mailResult.success === false) {
                throw new Error(mailResult?.message || "newDeviceLogin email failed");
              }
            } catch (notifyError) {
              logger.error(`New device notify failed, rolling back fingerprint: ${notifyError.message}`);
              await UserModel(dbTenant).updateOne(
                { _id: user._id },
                { $pull: { knownDevices: { fingerprint } } },
              );
            }
          } else {
            // Known device — just refresh the lastSeenAt timestamp.
            await UserModel(dbTenant).updateOne(
              { _id: user._id, "knownDevices.fingerprint": fingerprint },
              { $set: { "knownDevices.$.lastSeenAt": new Date() } },
            );
          }
        } catch (deviceError) {
          logger.error(`New device check error: ${deviceError.message}`);
        }
      })();

      // Build comprehensive auth response
      const authResponse = {
        // Basic user info
        _id: user._id,
        userName: user.userName ?? null,
        email: user.email ?? null,
        firstName: user.firstName ?? null,
        lastName: user.lastName ?? null,
        userType: user.userType ?? null,
        verified: user.verified ?? false,
        isActive: user.isActive ?? false,

        // Legacy fields for backward compatibility
        organization: user.organization ?? null,
        long_organization: user.long_organization ?? null,
        privilege: user.privilege ?? null,
        country: user.country ?? null,
        profilePicture: user.profilePicture ?? null,
        phoneNumber: user.phoneNumber ?? null,
        interests: user.interests ?? [],
        interestsDescription: user.interestsDescription ?? null,

        // Enhanced authentication
        token: `JWT ${token}`,

        authMethods: {
          ...buildAuthMethods(user),
          // Only override to true when we actually just verified the password
          // above; a skipped check (e.g. sign-in link) tells us nothing new
          // about whether this account has a working password.
          ...(!skipPasswordCheck ? { password: true } : {}),
        },

        // --- REMOVED FOR SCALABILITY ---
        // The following large data fields are removed to prevent oversized login responses
        // which can cause 502 Bad Gateway errors. Clients should fetch this data
        // via dedicated endpoints (e.g., /api/v2/users/profile/enhanced) after login.
        //
        // permissions: loginPermissions.allPermissions,
        // systemPermissions: loginPermissions.systemPermissions,
        // groupPermissions: loginPermissions.groupPermissions,
        // groupMemberships: loginPermissions.groupMemberships,

        // User flags (small and useful for initial UI setup)
        isSuperAdmin: loginPermissions.isSuperAdmin,
        hasGroupAccess: loginPermissions.groupMemberships.length > 0,

        // Context info
        defaultGroup:
          loginPermissions.groupMemberships.length > 0
            ? loginPermissions.groupMemberships[0].group.id
            : null,

        // Login metadata
        lastLogin: new Date(),
        loginCount: (user.loginCount || 0) + 1,

        // Token metadata
        tokenStrategy: strategy,
        tokenSize: Buffer.byteLength(token, "utf8"),

        // Debug info (development only)
        ...(includeDebugInfo &&
          process.env.NODE_ENV === "development" && {
            debugInfo: {
              permissionSources: {
                system: loginPermissions.systemPermissions.length,
                groups: Object.keys(loginPermissions.groupPermissions).reduce(
                  (sum, groupId) =>
                    sum + loginPermissions.groupPermissions[groupId].length,
                  0,
                ),
              },
              tokenCompressionRatio:
                strategy !== constants.TOKEN_STRATEGIES.LEGACY
                  ? (
                      (1 - Buffer.byteLength(token, "utf8") / 2000) *
                      100
                    ).toFixed(1) + "%"
                  : "0%",
              cacheStatus: "fresh",
            },
          }),
      };

      logObject("🎉 Enhanced login successful:", {
        userId: authResponse._id,
        permissionsCount: (loginPermissions.allPermissions || []).length,
        groupMemberships: (loginPermissions.groupMemberships || []).length,
        tokenStrategy: strategy,
        tokenSize: authResponse.tokenSize,
      });

      return {
        success: true,
        message: "Login successful",
        data: authResponse,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛 Enhanced login error: ${error.message}`);
      logObject("❌ ENHANCED LOGIN ERROR:", error);

      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: "An unexpected error occurred during login",
        },
      };
    }
  },

  _populateUserDataManually: async (user, tenant) => {
    try {
      const userObj = user.toObject ? user.toObject() : user;

      // Initialize models
      const PermissionModel = require("@models/Permission");
      const GroupModel = require("@models/Group");

      // Try to get Role model, fallback if not available
      let RoleModel = null;
      try {
        RoleModel = require("@models/Role");
      } catch (roleError) {
        console.warn("⚠️ Role model not available, skipping role population");
      }

      // ✅ OPTIMIZATION 1: Collect all IDs upfront for batch queries
      const permissionIds = (userObj.permissions || []).filter(Boolean);
      const groupIds =
        (userObj.group_roles || []).map((gr) => gr.group).filter(Boolean) || [];
      const groupRoleIds =
        (userObj.group_roles || []).map((gr) => gr.role).filter(Boolean) || [];
      const allRoleIds = [...new Set([...groupRoleIds])];

      // ✅ OPTIMIZATION 2: Prepare all queries for parallel execution
      const queryPromises = [];
      const queryMap = {};

      // 1. Permissions query
      if (permissionIds.length > 0) {
        queryPromises.push(
          PermissionModel(tenant)
            .find({ _id: { $in: permissionIds } })
            .select("permission description")
            .lean()
            .catch((error) => {
              console.warn("⚠️ Failed to populate permissions:", error.message);
              return [];
            }),
        );
        queryMap.permissions = queryPromises.length - 1;
      }

      // 2. Groups query
      if (groupIds.length > 0) {
        queryPromises.push(
          GroupModel(tenant)
            .find({ _id: { $in: groupIds } })
            .select("grp_title grp_status organization_slug")
            .lean()
            .catch((error) => {
              console.warn("⚠️ Failed to populate groups:", error.message);
              return [];
            }),
        );
        queryMap.groups = queryPromises.length - 1;
      }

      // 3. Roles query
      if (RoleModel && allRoleIds.length > 0) {
        queryPromises.push(
          RoleModel(tenant)
            .find({ _id: { $in: allRoleIds } })
            .select("role_name role_permissions")
            .lean()
            .catch((error) => {
              console.warn("⚠️ Failed to populate roles:", error.message);
              return [];
            }),
        );
        queryMap.roles = queryPromises.length - 1;
      }

      // ✅ OPTIMIZATION 3: Execute all main queries in parallel
      const results = await Promise.all(queryPromises);

      // Extract results
      const permissions =
        queryMap.permissions !== undefined ? results[queryMap.permissions] : [];
      const groups =
        queryMap.groups !== undefined ? results[queryMap.groups] : [];
      const roles = queryMap.roles !== undefined ? results[queryMap.roles] : [];

      // ✅ OPTIMIZATION 4: Batch role permissions query
      let rolePermissions = [];
      if (roles.length > 0) {
        const allRolePermissionIds = [
          ...new Set( // Remove duplicates
            roles
              .flatMap((role) => role.role_permissions || [])
              .filter(Boolean),
          ),
        ];

        if (allRolePermissionIds.length > 0) {
          try {
            rolePermissions = await PermissionModel(tenant)
              .find({ _id: { $in: allRolePermissionIds } })
              .select("permission description")
              .lean();
          } catch (rolePermError) {
            console.warn(
              "⚠️ Failed to populate role permissions:",
              rolePermError.message,
            );
          }
        }
      }

      // ✅ OPTIMIZATION 5: Create lookup maps for O(1) access
      const groupsMap = new Map(groups.map((g) => [g._id.toString(), g]));
      const rolesMap = new Map(roles.map((r) => [r._id.toString(), r]));
      const rolePermissionsMap = new Map(
        rolePermissions.map((rp) => [rp._id.toString(), rp]),
      );

      // Apply populated data to user object
      userObj.permissions = permissions;

      // ✅ OPTIMIZATION 6: Use optional chaining and map lookups
      if (userObj.group_roles && userObj.group_roles.length > 0) {
        userObj.group_roles = userObj.group_roles.map((groupRole) => ({
          ...groupRole,
          group: groupRole.group
            ? groupsMap.get(groupRole.group.toString()) || groupRole.group
            : null,
          role:
            RoleModel && groupRole.role
              ? (() => {
                  const role = rolesMap.get(groupRole.role.toString());
                  if (role) {
                    return {
                      ...role,
                      role_permissions: role.role_permissions
                        ? rolePermissions.filter((rp) =>
                            role.role_permissions.some(
                              (rpId) =>
                                rpId && rpId.toString() === rp._id.toString(),
                            ),
                          )
                        : [],
                    };
                  }
                  return groupRole.role;
                })()
              : groupRole.role,
        }));
      }

      return userObj;
    } catch (error) {
      console.error("❌ Error in manual population:", error);
      return {
        ...(user.toObject ? user.toObject() : user),
        permissions: user.permissions || [],
        group_roles: user.group_roles || [],
      };
    }
  },

  /**
   * Generate optimized token for existing user session
   */
  generateOptimizedToken: async (request, next) => {
    try {
      const body = request.body || {};
      const query = request.query || {};
      const { userId, strategy, options } = body;
      const { tenant } = query;

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";
      const tokenStrategy =
        strategy || constants.TOKEN_STRATEGIES.ULTRA_COMPRESSED;

      const user = await UserModel(dbTenant).findById(userId).lean();

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
        };
      }

      // Use manual population instead of mongoose populate
      const populatedUser = await createUserModule._populateUserDataManually(
        user,
        dbTenant,
      );

      const tokenFactory = new AbstractTokenFactory(dbTenant);
      const token = await tokenFactory.createToken(
        populatedUser,
        tokenStrategy,
        options,
      );

      return {
        success: true,
        message: "Token generated successfully",
        data: {
          token: `JWT ${token}`,
          strategy: tokenStrategy,
          size: Buffer.byteLength(token, "utf8"),
          expiresIn: (options && options.expiresIn) || "24h",
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Token generation error: ${error.message}`);
      return {
        success: false,
        message: "Failed to generate token",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: error.message,
        },
      };
    }
  },

  /**
   * Refresh user permissions and regenerate token
   */
  refreshUserPermissions: async (request, next) => {
    try {
      const body = request.body || {};
      const query = request.query || {};
      const { userId, strategy } = body;
      const { tenant } = query;

      if (!userId) {
        return {
          success: false,
          message: "User ID is required",
          status: httpStatus.BAD_REQUEST,
        };
      }

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";

      // Clear cache for this user
      const rbacService = new RBACService(dbTenant);
      rbacService.clearUserCache(userId);

      // Get fresh permissions
      const loginPermissions =
        await rbacService.getUserPermissionsForLogin(userId);

      // Generate new token if strategy specified
      let newToken = null;
      let tokenInfo = null;

      if (strategy) {
        // Get user without populate
        const user = await UserModel(dbTenant).findById(userId).lean();

        if (user) {
          // Use manual population instead of mongoose populate
          const populatedUser =
            await createUserModule._populateUserDataManually(user, dbTenant);

          const tokenFactory = new AbstractTokenFactory(dbTenant);
          newToken = await tokenFactory.createToken(populatedUser, strategy);
          tokenInfo = {
            token: `JWT ${newToken}`,
            strategy: strategy,
            size: Buffer.byteLength(newToken, "utf8"),
          };
        }
      }

      return {
        success: true,
        message: "Permissions refreshed successfully",
        data: {
          permissions: loginPermissions,
          ...(tokenInfo && { tokenInfo }),
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Permission refresh error: ${error.message}`);
      return {
        success: false,
        message: "Failed to refresh permissions",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: error.message,
        },
      };
    }
  },

  /**
   * Analyze token sizes across different strategies
   */
  analyzeTokenStrategies: async (request, next) => {
    try {
      const body = request.body || {};
      const query = request.query || {};
      const { userId } = body;
      const { tenant } = query;

      if (!userId) {
        return {
          success: false,
          message: "User ID is required",
          status: httpStatus.BAD_REQUEST,
        };
      }

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";

      const user = await UserModel(dbTenant).findById(userId).lean();

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
        };
      }

      // Use manual population instead of mongoose populate
      const populatedUser = await createUserModule._populateUserDataManually(
        user,
        dbTenant,
      );

      const tokenFactory = new AbstractTokenFactory(dbTenant);
      // Fix: Use constants.TOKEN_STRATEGIES instead of TOKEN_STRATEGIES from ATF service
      const strategies = Object.values(constants.TOKEN_STRATEGIES);
      const results = {};
      let baselineSize = 0;

      for (const strategy of strategies) {
        try {
          const token = await tokenFactory.createToken(populatedUser, strategy);
          const size = Buffer.byteLength(token, "utf8");

          // Fix: Use constants.TOKEN_STRATEGIES.LEGACY
          if (strategy === constants.TOKEN_STRATEGIES.LEGACY) {
            baselineSize = size;
          }

          results[strategy] = {
            size: size,
            compression:
              baselineSize > 0
                ? (((baselineSize - size) / baselineSize) * 100).toFixed(1) +
                  "%"
                : "0%",
            tokenPreview: token.substring(0, 50) + "...",
          };

          logObject(
            `📊 ${strategy}: ${size} bytes (${results[strategy].compression} compression)`,
          );
        } catch (error) {
          results[strategy] = {
            error: error.message,
            size: 0,
            compression: "N/A",
          };
        }
      }

      return {
        success: true,
        message: "Token analysis completed",
        data: {
          userId,
          baseline: baselineSize,
          strategies: results,
          recommendation:
            createUserModule._getTokenStrategyRecommendation(results),
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Token analysis error: ${error.message}`);
      return {
        success: false,
        message: "Failed to analyze token strategies",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: error.message,
        },
      };
    }
  },

  /**
   * Get user's current permissions and roles in a specific context
   */
  getUserContextPermissions: async (request, next) => {
    try {
      const body = request.body || {};
      const query = request.query || {};
      const { userId, contextId, contextType } = body;
      const { tenant } = query;

      if (!userId) {
        return {
          success: false,
          message: "User ID is required",
          status: httpStatus.BAD_REQUEST,
        };
      }

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";
      const rbacService = new RBACService(dbTenant);

      let permissions;
      if (contextId && contextType) {
        permissions = await rbacService.getUserPermissionsInContext(
          userId,
          contextId,
          contextType,
        );
      } else {
        const contextData =
          await rbacService.getUserPermissionsByContext(userId);
        permissions = contextData;
      }

      return {
        success: true,
        message: "Context permissions retrieved successfully",
        data: {
          userId,
          contextId,
          contextType,
          permissions,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Context permissions error: ${error.message}`);
      return {
        success: false,
        message: "Failed to get context permissions",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: error.message,
        },
      };
    }
  },

  /**
   * Update user's preferred token strategy
   */
  updateTokenStrategy: async (request, next) => {
    try {
      const body = request.body || {};
      const query = request.query || {};
      const { userId, strategy } = body;
      const { tenant } = query;

      if (!userId || !strategy) {
        return {
          success: false,
          message: "User ID and strategy are required",
          status: httpStatus.BAD_REQUEST,
        };
      }

      // Fix: Use constants.TOKEN_STRATEGIES instead ofconstants.TOKEN_STRATEGIES from ATF service
      if (!Object.values(constants.TOKEN_STRATEGIES).includes(strategy)) {
        return {
          success: false,
          message: "Invalid token strategy",
          status: httpStatus.BAD_REQUEST,
          errors: {
            strategy: `Must be one of: ${Object.values(
              constants.TOKEN_STRATEGIES,
            ).join(", ")}`,
          },
        };
      }

      const dbTenant = tenant || constants.DEFAULT_TENANT || "airqo";

      const user = await UserModel(dbTenant).findByIdAndUpdate(
        userId,
        { preferredTokenStrategy: strategy },
        { new: true },
      );

      if (!user) {
        return {
          success: false,
          message: "User not found",
          status: httpStatus.NOT_FOUND,
        };
      }

      return {
        success: true,
        message: "Token strategy updated successfully",
        data: {
          userId,
          preferredTokenStrategy: strategy,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Token strategy update error: ${error.message}`);
      return {
        success: false,
        message: "Failed to update token strategy",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: {
          server: error.message,
        },
      };
    }
  },

  // Private helper methods
  _getTokenStrategyRecommendation: (results) => {
    const strategies = Object.entries(results)
      .filter(([_, result]) => !result.error && result.size > 0)
      .sort((a, b) => a[1].size - b[1].size);

    if (strategies.length === 0) {
      return "No valid strategies found";
    }

    const smallest = strategies[0];
    const recommended =
      strategies.find(
        ([strategy, _]) =>
          // Fix: Use constants.TOKEN_STRATEGIES
          strategy === constants.TOKEN_STRATEGIES.COMPRESSED ||
          strategy === constants.TOKEN_STRATEGIES.HASH_BASED,
      ) || smallest;

    return {
      recommended: recommended[0],
      reason: `Best balance of compression (${recommended[1].compression}) and reliability`,
      alternatives: strategies.slice(0, 3).map(([strategy, result]) => ({
        strategy,
        size: result.size,
        compression: result.compression,
      })),
    };
  },
  cleanup: async (request, next) => {
    try {
      const { tenant } = request.query;
      const { cleanupType, dryRun = true } = request.body;

      switch (cleanupType) {
        case "fix-missing-group-roles": {
          return await createUserModule._fixMissingGroupRoles(tenant, dryRun);
        }
        case "fix-email-casing": {
          return await createUserModule._fixEmailCasing(tenant, dryRun);
        }
        case "fix-email-casing-all-collections": {
          return await createUserModule._fixEmailCasingAllCollections(
            tenant,
            dryRun,
          );
        }
        default:
          return {
            success: false,
            message: "Invalid cleanupType",
            status: httpStatus.BAD_REQUEST,
          };
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in cleanup util: ${error.message}`,
      );
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  _fixMissingGroupRoles: async (tenant, dryRun) => {
    try {
      logText(
        `--- Running cleanup: fix-missing-group-roles for tenant: ${tenant} ---`,
      );
      logText(
        dryRun
          ? "DRY RUN: No changes will be saved."
          : "LIVE RUN: Changes will be saved to the database.",
      );

      const approvedRequests = await AccessRequestModel(tenant)
        .find({
          status: "approved",
          requestType: "group",
        })
        .lean();

      const summary = {
        totalRequestsChecked: approvedRequests.length,
        usersFixed: 0,
        usersAlreadyMember: 0,
        usersNotFound: 0,
        groupsNotFound: 0,
        rolesNotFound: 0,
        errors: [],
        fixedUserDetails: [],
      };

      for (const req of approvedRequests) {
        const { email, targetId: groupId } = req;

        if (!email || !groupId) {
          summary.errors.push({
            request_id: req._id,
            error: "Missing email or groupId",
          });
          continue;
        }

        const user = await UserModel(tenant).findOne({
          email: email.toLowerCase(),
        });

        if (!user) {
          summary.usersNotFound++;
          continue;
        }

        const isAlreadyMember = user.group_roles.some(
          (role) => role.group && role.group.toString() === groupId.toString(),
        );

        if (isAlreadyMember) {
          summary.usersAlreadyMember++;
          continue;
        }

        try {
          const group = await GroupModel(tenant).findById(groupId).lean();
          if (!group) {
            summary.groupsNotFound++;
            continue;
          }

          const orgName = group.grp_title
            .toUpperCase()
            .replace(/[^A-Z0-9]/g, "_");
          const defaultRoleName = `${orgName}_DEFAULT_MEMBER`;

          const defaultRole = await RoleModel(tenant)
            .findOne({ role_name: defaultRoleName })
            .lean();

          if (!defaultRole) {
            summary.rolesNotFound++;
            summary.errors.push({
              email,
              groupId,
              error: `Default role "${defaultRoleName}" not found.`,
            });
            continue;
          }

          const newRoleAssignment = {
            group: groupId,
            role: defaultRole._id,
            userType: "user",
            createdAt: new Date(),
          };

          if (!dryRun) {
            await UserModel(tenant).findByIdAndUpdate(user._id, {
              $addToSet: { group_roles: newRoleAssignment },
            });
          }

          summary.usersFixed++;
          summary.fixedUserDetails.push({
            email,
            groupId,
            role: defaultRoleName,
          });
        } catch (error) {
          summary.errors.push({ email, groupId, error: error.message });
        }
      }

      return {
        success: true,
        message: "Cleanup process completed.",
        data: summary,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in _fixMissingGroupRoles: ${error.message}`,
      );
      throw error; // Re-throw to be handled by the calling function
    }
  },
  _fixEmailCasing: async (tenant, dryRun) => {
    try {
      const usersWithUppercaseEmails = await UserModel(tenant)
        .find({
          email: { $regex: /[A-Z]/ },
        })
        .lean();

      const summary = {
        totalUsersChecked: usersWithUppercaseEmails.length,
        usersFixed: 0,
        conflictsDetected: 0,
        safeToMigrate: 0,
        errors: [],
        conflictDetails: [],
      };

      // First pass: detect all conflicts
      const conflicts = new Map();
      for (const user of usersWithUppercaseEmails) {
        const lowercaseEmail = user.email.toLowerCase();

        const existingUser = await UserModel(tenant)
          .findOne({
            email: lowercaseEmail,
            _id: { $ne: user._id },
          })
          .lean();

        if (existingUser) {
          conflicts.set(user._id.toString(), {
            originalUser: user,
            conflictingUser: existingUser,
          });
          summary.conflictsDetected++;
        } else {
          summary.safeToMigrate++;
        }
      }

      // Second pass: migrate safe users only
      for (const user of usersWithUppercaseEmails) {
        if (conflicts.has(user._id.toString())) {
          const conflict = conflicts.get(user._id.toString());
          summary.conflictDetails.push({
            userId: user._id,
            email: user.email,
            conflictsWith: conflict.conflictingUser.email,
            action: "skipped - manual review needed",
          });
          continue;
        }

        try {
          if (!dryRun) {
            await UserModel(tenant).findByIdAndUpdate(user._id, {
              email: user.email.toLowerCase(),
            });
          }

          summary.usersFixed++;
        } catch (error) {
          summary.errors.push({
            userId: user._id,
            email: user.email,
            error: error.message,
          });
        }
      }

      return {
        success: true,
        message: "Email casing cleanup completed safely.",
        data: summary,
        status: httpStatus.OK,
      };
    } catch (error) {
      throw error;
    }
  },
  _fixEmailCasingAllCollections: async (tenant, dryRun) => {
    const collections = [
      { model: "User", field: "email" },
      { model: "Network", field: "net_email" },
      { model: "Inquiry", field: "email" },
    ];

    const summary = {
      collectionsProcessed: 0,
      totalFixed: 0,
      details: [],
    };

    for (const collection of collections) {
      try {
        const Model = require(`@models/${collection.model}`);
        const result = await createUserModule._fixEmailCasingForCollection(
          Model(tenant),
          collection.field,
          dryRun,
        );

        summary.collectionsProcessed++;
        summary.totalFixed += result.usersFixed;
        summary.details.push({
          collection: collection.model,
          field: collection.field,
          ...result,
        });
      } catch (error) {
        summary.details.push({
          collection: collection.model,
          error: error.message,
        });
      }
    }

    return summary;
  },

  _fixEmailCasingForCollection: async (Model, fieldName, dryRun) => {
    const filter = {};
    filter[fieldName] = { $regex: /[A-Z]/ };

    const docs = await Model.find(filter).lean();
    let fixed = 0;

    for (const doc of docs) {
      const originalEmail = doc[fieldName];
      const lowercaseEmail = originalEmail.toLowerCase();

      // Check for conflicts
      const conflictFilter = {};
      conflictFilter[fieldName] = lowercaseEmail;
      conflictFilter._id = { $ne: doc._id };

      const existingDoc = await Model.findOne(conflictFilter).lean();

      if (!existingDoc && !dryRun) {
        const updateFilter = {};
        updateFilter[fieldName] = lowercaseEmail;

        await Model.findByIdAndUpdate(doc._id, updateFilter);
        fixed++;
      }
    }

    return {
      totalChecked: docs.length,
      usersFixed: fixed,
      fieldName,
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// FEEDBACK UTILITIES
// Separated from createUserModule to keep concerns clear; exported individually.
// ─────────────────────────────────────────────────────────────────────────────
const FeedbackModel = require("@models/Feedback");
const PageSatisfactionDailyModel = require("@models/PageSatisfactionDaily");
const { FeedbackWebhookModel } = require("@models/FeedbackWebhook");
const { dispatchWebhooks } = require("@utils/feedback-webhook.util");
const { dispatchIntegrations } = require("@utils/feedback-integrations.util");
const cloudinary = require("@config/cloudinary");

// N1: single helper so all four methods share identical tenant resolution logic.
const resolveFeedbackTenant = (query) =>
  query.tenant
    ? String(query.tenant).toLowerCase()
    : constants.DEFAULT_TENANT || "airqo";

// Classifies whether a feedback item needs team action.
// Bugs, feature requests, and performance issues are always actionable.
// Short, highly rated notes in other categories ("love it", 5 stars) are
// appreciation, not requests: they get no confirmation or status emails.
const classifyFeedback = ({ category, message, rating }) => {
  const ALWAYS_ACTIONABLE = ["bug", "feature_request", "performance"];
  if (ALWAYS_ACTIONABLE.includes(category)) return true;
  const len = (message || "").trim().length;
  if (Number(rating) >= 4 && len < 50) return false;
  return true;
};

// Satisfaction widgets send the bare label ("Positive" / "Negative") when the
// user only clicked a button, so that is not treated as written detail.
const hasWrittenDetail = (message) => {
  const trimmed = (message || "").trim();
  return trimmed.length > 0 && !/^(positive|negative)$/i.test(trimmed);
};

// The mobile post-logout sheet sends only a star count, wrapped in this fixed
// subject and generated message. Everything must match what the sheet sends, so
// anything a person wrote (or a future change in wording) still reaches support.
const isBareSessionRating = ({
  subject,
  message,
  rating,
  category,
  platform,
  screenshot_url,
}) => {
  const generated = /^user rated their session experience: (\d)\/5 stars$/i.exec(
    (message || "").trim(),
  );
  return (
    /^session rating$/i.test((subject || "").trim()) &&
    category === "general" &&
    platform === "mobile" &&
    isEmpty(screenshot_url) &&
    generated !== null &&
    Number(rating) === Number(generated[1])
  );
};

// Submitters are only emailed about progress on items that need action, and
// archiving is silent: it is an internal clean-up, not an outcome.
const shouldEmailSubmitterOnStatusChange = (item, newStatus) =>
  item.category !== "page_satisfaction" &&
  item.actionable !== false &&
  item.contact_consent !== false &&
  newStatus !== "archived";

const submitPageSatisfaction = async ({
  tenant,
  email,
  subject,
  message,
  rating,
  platform,
  app,
  screenshot_url,
  next,
}) => {
  const page = PageSatisfactionDailyModel.pageFromSubject(subject);
  const trimmedMessage = (message || "").trim();
  const hasDetail = hasWrittenDetail(trimmedMessage);

  // Counters first: if they cannot be written, fail before emailing support so
  // a client retry does not produce a duplicate support email.
  const recordResult = await PageSatisfactionDailyModel(tenant).record({
    tenant,
    page,
    app,
    platform,
    rating,
    hasMessage: hasDetail,
    hasScreenshot: !isEmpty(screenshot_url),
  });
  if (!recordResult || !recordResult.success) {
    logger.error(
      `Page satisfaction counters not updated: ${recordResult && recordResult.message}`,
    );
    return {
      success: false,
      message: "Unable to record page satisfaction feedback",
      status: httpStatus.INTERNAL_SERVER_ERROR,
      errors: {
        message: (recordResult && recordResult.message) || "Counter update failed",
      },
    };
  }

  // A bare click is fully captured by the counters. Only ratings with written
  // detail reach Slack, and only the ones needing action are also emailed to
  // support; Slack and the email are the only places the message text is kept.
  if (
    hasDetail &&
    classifyFeedback({ category: "page_satisfaction", message: trimmedMessage, rating })
  ) {
    try {
      const details = [
        `Page: ${page}`,
        rating ? `Rating: ${rating}/5` : null,
        app ? `App: ${app}` : null,
        `Platform: ${platform || "web"}`,
      ]
        .filter(Boolean)
        .join("\n");
      await mailer.feedback(
        {
          email,
          subject,
          message: `${trimmedMessage}\n\n${details}`,
          screenshot_url,
        },
        next,
      );
    } catch (emailError) {
      logger.warn(`Page satisfaction support email failed: ${emailError.message}`);
    }
  }

  // Webhooks/integrations still see the rating, but there is no feedbackId
  // because nothing is persisted as an individual item.
  const submittedPayload = {
    feedbackId: null,
    email,
    subject,
    category: "page_satisfaction",
    platform: platform || "web",
    app,
    rating,
    actionable: false,
    createdAt: new Date(),
  };
  dispatchWebhooks(tenant, "feedback.submitted", submittedPayload).catch(() => {});
  if (hasDetail) {
    dispatchIntegrations({ ...submittedPayload, message }).catch(() => {});
  }

  return {
    success: true,
    message: "Feedback submitted successfully",
    status: httpStatus.CREATED,
    data: {
      category: "page_satisfaction",
      page,
      rating,
      stored: false,
    },
  };
};

// U3: allowed status transitions — enforced before every modify call.
const FEEDBACK_TRANSITIONS = {
  pending: ["reviewed", "archived"],
  reviewed: ["resolved", "archived"],
  resolved: [],
  archived: [],
};

// Single source of truth for "user has at least one permission" — used both in
// assignFeedback (runtime check) and listFeedbackStaff (DB query).
const STAFF_PERMISSION_FILTER = { "permissions.0": { $exists: true } };

const feedbackUtil = {
  submitFeedback: async (request, next) => {
    try {
      const { body, query } = request;
      const tenant = resolveFeedbackTenant(query);
      const {
        email,
        subject,
        message,
        rating,
        category,
        platform,
        app: rawApp,
        screenshot_url,
        metadata,
        contact_consent,
      } = body;
      const app =
        typeof rawApp === "string" && rawApp.trim()
          ? rawApp.trim()
          : undefined;

      // U2: safely normalise email — validator guarantees it's present and a
      // string at the HTTP layer, but guard here so a missing value yields a
      // clear 400 instead of a TypeError in production.
      if (typeof email !== "string" || !email.trim()) {
        return {
          success: false,
          message: "email is required and must be a non-empty string",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "email is required" },
        };
      }
      const normalizedEmail = email.toLowerCase().trim();

      // Page-satisfaction ratings are not issues or inquiries, so they are not
      // persisted as Feedback items (no status workflow, no follow-up emails).
      // Only anonymous daily counters are stored.
      if (category === "page_satisfaction") {
        return await submitPageSatisfaction({
          tenant,
          email: normalizedEmail,
          subject,
          message,
          rating,
          platform,
          app,
          screenshot_url,
          next,
        });
      }

      // A bare session rating is kept in the database but gives the team nothing
      // to act on, whatever the score: no emails, Slack posts or JIRA issues.
      const isBareRating = isBareSessionRating({
        subject,
        message,
        rating,
        category,
        platform,
        screenshot_url,
      });
      const actionable =
        !isBareRating && classifyFeedback({ category, message, rating });

      // Persist to database
      const createResult = await FeedbackModel(tenant).register({
        email: normalizedEmail,
        subject,
        message,
        rating,
        category,
        platform,
        app,
        screenshot_url,
        metadata,
        tenant,
        actionable,
        contact_consent: contact_consent !== false,
        userId: request.user ? request.user._id : undefined,
      });

      if (!createResult || !createResult.success) {
        return createResult;
      }

      // Also dispatch a support email (best-effort; DB record already saved).
      // Non-actionable items stay visible in the database and Slack instead.
      if (actionable) {
        try {
          await mailer.feedback(
            { email: normalizedEmail, subject, message, screenshot_url },
            next,
          );
        } catch (emailError) {
          logger.warn(
            `Feedback saved to DB but support email failed: ${emailError.message}`,
          );
        }
      }

      // Confirm receipt to the submitter (best-effort) only when the team will
      // act on it and they agreed to be contacted — appreciation notes do not
      // warrant a system email.
      if (actionable && contact_consent !== false) {
        try {
          const confirmResult = await mailer.feedbackConfirmation({
            email: normalizedEmail,
            subject,
          });
          if (!confirmResult || confirmResult.success === false) {
            logger.warn(
              `Feedback saved to DB but confirmation email failed: ${confirmResult && confirmResult.message}`,
            );
          }
        } catch (confirmationError) {
          logger.warn(
            `Feedback saved to DB but confirmation email failed: ${confirmationError.message}`,
          );
        }
      }

      // Fire webhooks — whitelist public fields only; never forward adminNotes,
      // replies, watchers, or internal tracking fields to external receivers.
      const submittedPayload = createResult.data
        ? {
            feedbackId: createResult.data._id,
            email: createResult.data.email,
            subject: createResult.data.subject,
            category: createResult.data.category,
            platform: createResult.data.platform,
            app: createResult.data.app,
            rating: createResult.data.rating,
            actionable: createResult.data.actionable,
            createdAt: createResult.data.createdAt,
          }
        : {};
      dispatchWebhooks(tenant, "feedback.submitted", submittedPayload).catch(() => {});

      // Fire built-in Slack / JIRA / Trello integrations (best-effort).
      // Each only runs if its env vars are configured — all three are no-ops
      // when unconfigured, so this is safe to call unconditionally.
      if (!isBareRating) {
        dispatchIntegrations(createResult.data || {}).catch(() => {});
      }

      return {
        success: true,
        message: "Feedback submitted successfully",
        status: httpStatus.CREATED,
        data: createResult.data,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  listFeedbackSubmissions: async (request, next) => {
    try {
      const { query } = request;
      const tenant = resolveFeedbackTenant(query);

      // U1: clamp skip/limit to safe bounds even if the validator was bypassed.
      const MAX_LIMIT = 1000;
      const rawSkip = parseInt(query.skip, 10);
      const rawLimit = parseInt(query.limit, 10);
      const skip = Number.isFinite(rawSkip) ? Math.max(0, rawSkip) : 0;
      const limit = Number.isFinite(rawLimit)
        ? Math.min(MAX_LIMIT, Math.max(1, rawLimit))
        : 100;

      const filter = { tenant };
      if (query.status) filter.status = query.status;
      if (query.category) filter.category = query.category;
      if (query.platform) filter.platform = query.platform;
      if (typeof query.app === "string" && query.app.trim())
        filter.app = query.app.trim();
      if (query.email) filter.email = query.email.toLowerCase().trim();

      return await FeedbackModel(tenant).list({ skip, limit, filter });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  // Powers the top cards on the admin feedback page. Feedback items and the
  // page-satisfaction daily counters share the same app/platform/date filters.
  getFeedbackStats: async (request, next) => {
    try {
      const { query } = request;
      const tenant = resolveFeedbackTenant(query);
      const now = new Date();

      const feedbackMatch = { tenant };
      const pageMatch = { tenant };
      if (typeof query.app === "string" && query.app.trim()) {
        feedbackMatch.app = query.app.trim();
        pageMatch.app = query.app.trim();
      }
      if (query.platform) {
        feedbackMatch.platform = query.platform;
        pageMatch.platform = query.platform;
      }
      if (query.startDate || query.endDate) {
        feedbackMatch.createdAt = {};
        pageMatch.day = {};
        if (query.startDate) {
          const start = new Date(query.startDate);
          feedbackMatch.createdAt.$gte = start;
          pageMatch.day.$gte = start.toISOString().slice(0, 10);
        }
        if (query.endDate) {
          const end = new Date(query.endDate);
          // A date-only endDate ("2026-09-30") covers that whole UTC day.
          if (/^\d{4}-\d{2}-\d{2}$/.test(String(query.endDate))) {
            end.setUTCHours(23, 59, 59, 999);
          }
          feedbackMatch.createdAt.$lte = end;
          pageMatch.day.$lte = end.toISOString().slice(0, 10);
        }
      }

      const staleBefore = new Date(now);
      staleBefore.setDate(
        staleBefore.getDate() - constants.FEEDBACK_REMINDER_THRESHOLD_DAYS,
      );
      const recentSince = new Date(now);
      recentSince.setDate(recentSince.getDate() - 7);

      const [feedbackStats, pageSatisfaction] = await Promise.all([
        FeedbackModel(tenant).getStats({
          match: feedbackMatch,
          staleBefore,
          recentSince,
        }),
        PageSatisfactionDailyModel(tenant).summarize({ match: pageMatch }),
      ]);

      const overall = (feedbackStats.overall || [])[0] || {};
      const byStatus = Object.fromEntries(
        constants.FEEDBACK_STATUSES.map((status) => [status, 0]),
      );
      for (const row of feedbackStats.by_status || []) {
        byStatus[row._id] = row.count;
      }
      const ratingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      for (const row of feedbackStats.by_rating || []) {
        ratingDistribution[row._id] = row.count;
      }
      const total = overall.total || 0;
      const closed = (byStatus.resolved || 0) + (byStatus.archived || 0);
      const toList = (rows, key) =>
        (rows || []).map((row) => ({ [key]: row._id, count: row.count }));

      return {
        success: true,
        message: "successfully retrieved feedback stats",
        status: httpStatus.OK,
        data: {
          feedback: {
            total,
            actionable: overall.actionable || 0,
            ...byStatus,
            open: overall.open || 0,
            open_actionable: overall.open_actionable || 0,
            unassigned_open: overall.unassigned_open || 0,
            stale_actionable: overall.stale_actionable || 0,
            stale_threshold_days: constants.FEEDBACK_REMINDER_THRESHOLD_DAYS,
            new_last_7_days: overall.recent || 0,
            replied: overall.replied || 0,
            with_screenshot: overall.with_screenshot || 0,
            resolution_rate: total
              ? Number(((byStatus.resolved / total) * 100).toFixed(1))
              : null,
            closure_rate: total
              ? Number(((closed / total) * 100).toFixed(1))
              : null,
            reply_rate: total
              ? Number((((overall.replied || 0) / total) * 100).toFixed(1))
              : null,
            oldest_pending_at: overall.oldest_pending_at || null,
            latest_at: overall.latest_at || null,
            rating: {
              rated_count: overall.rated_count || 0,
              average_rating:
                typeof overall.average_rating === "number"
                  ? Number(overall.average_rating.toFixed(2))
                  : null,
              distribution: ratingDistribution,
            },
            by_category: toList(feedbackStats.by_category, "category"),
            by_app: toList(feedbackStats.by_app, "app"),
            by_platform: toList(feedbackStats.by_platform, "platform"),
          },
          page_satisfaction: pageSatisfaction,
          filters: {
            app: feedbackMatch.app || null,
            platform: feedbackMatch.platform || null,
            startDate: query.startDate || null,
            endDate: query.endDate || null,
          },
          generated_at: now,
        },
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  getFeedbackSubmission: async (request, next) => {
    try {
      const { query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const filter = { _id: params.feedback_id, tenant };
      // findSingle avoids the countDocuments overhead of list().
      return await FeedbackModel(tenant).findSingle(filter);
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  updateFeedbackStatus: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const requestedStatus = body.status;

      // U3: enforce the status transition workflow before persisting.
      const existing = await FeedbackModel(tenant).findSingle({
        _id: params.feedback_id,
        tenant,
      });

      if (!existing || !existing.success) {
        return existing; // propagates the 404 from findSingle
      }

      const currentStatus = existing.data.status;
      const allowed = FEEDBACK_TRANSITIONS[currentStatus] || [];

      if (!allowed.includes(requestedStatus)) {
        return {
          success: false,
          message: `Invalid status transition: "${currentStatus}" → "${requestedStatus}"`,
          status: httpStatus.CONFLICT,
          errors: {
            message:
              allowed.length > 0
                ? `Allowed transitions from "${currentStatus}": ${allowed.join(", ")}`
                : `"${currentStatus}" is a terminal status and cannot be changed`,
          },
        };
      }

      const filter = { _id: params.feedback_id, tenant };
      const modifyResult = await FeedbackModel(tenant).modify({
        filter,
        update: { status: requestedStatus },
      });

      if (modifyResult && modifyResult.success) {
        const fb = existing.data;
        const statusDetail = `Status changed from "${currentStatus}" to "${requestedStatus}".`;

        // Notify submitter (best-effort).
        if (shouldEmailSubmitterOnStatusChange(fb, requestedStatus)) {
          try {
            await mailer.feedbackStatusUpdate({
              email: fb.email,
              subject: fb.subject,
              oldStatus: currentStatus,
              newStatus: requestedStatus,
            });
          } catch (emailError) {
            logger.warn(`Status updated but submitter email failed: ${emailError.message}`);
          }
        }

        // Notify watchers (best-effort)
        if (fb.watchers && fb.watchers.length > 0) {
          for (const watcher of fb.watchers) {
            mailer.feedbackWatcherNotification({
              email: watcher.email,
              name: watcher.name,
              subject: fb.subject,
              event: "status_changed",
              detail: statusDetail,
            }).catch(() => {});
          }
        }

        // Fire webhook — whitelist public fields only; spreading fb would leak
        // adminNotes and watcher emails to external webhook receivers.
        dispatchWebhooks(tenant, "feedback.status_changed", {
          feedbackId: fb._id,
          email: fb.email,
          subject: fb.subject,
          category: fb.category,
          platform: fb.platform,
          app: fb.app,
          rating: fb.rating,
          previousStatus: currentStatus,
          newStatus: requestedStatus,
          createdAt: fb.createdAt,
        }).catch(() => {});
      }

      return modifyResult;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  bulkUpdateFeedbackStatus: async (request, next) => {
    try {
      const { body, query } = request;
      const tenant = resolveFeedbackTenant(query);
      const { feedback_ids, status: requestedStatus } = body;

      const { succeeded, failed } = await FeedbackModel(tenant).bulkModifyStatus(
        feedback_ids,
        requestedStatus,
        FEEDBACK_TRANSITIONS,
      );

      // Notify submitters and watchers for each succeeded item (best-effort)
      for (const item of succeeded) {
        if (shouldEmailSubmitterOnStatusChange(item, requestedStatus)) {
          mailer.feedbackStatusUpdate({
            email: item.email,
            subject: item.subject,
            oldStatus: item.previousStatus,
            newStatus: requestedStatus,
          }).catch(() => {});
        }

        if (item.watchers && item.watchers.length > 0) {
          const statusDetail = `Status changed from "${item.previousStatus}" to "${requestedStatus}".`;
          for (const watcher of item.watchers) {
            mailer.feedbackWatcherNotification({
              email: watcher.email,
              name: watcher.name,
              subject: item.subject,
              event: "status_changed",
              detail: statusDetail,
            }).catch(() => {});
          }
        }
      }

      dispatchWebhooks(tenant, "feedback.bulk_status_changed", {
        requestedStatus,
        succeeded: succeeded.map((i) => i.id),
        failed: failed.map((i) => i.id),
      }).catch(() => {});

      return {
        success: true,
        message: `Bulk status update complete: ${succeeded.length} succeeded, ${failed.length} failed`,
        status: httpStatus.OK,
        data: { succeeded, failed },
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  assignFeedback: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const { userId } = body;

      const existing = await FeedbackModel(tenant).findSingle({
        _id: params.feedback_id,
        tenant,
      });
      if (!existing || !existing.success) return existing;

      const assigner = request.user || {};

      // Verify the assignee exists and has admin permissions before persisting.
      // Extend the role check here using your RBAC utilities if the permissions
      // array is populated with ObjectIds rather than permission-name strings.
      let assignee = null;
      if (userId) {
        assignee = await UserModel(tenant).findById(userId).lean();
        if (!assignee) {
          return {
            success: false,
            message: "Target user not found",
            status: httpStatus.NOT_FOUND,
            errors: { message: `No user found with ID: ${userId}` },
          };
        }
        const hasAdminPermissions =
          Array.isArray(assignee.permissions) && assignee.permissions.length > 0;
        if (!hasAdminPermissions) {
          return {
            success: false,
            message: "Feedback can only be assigned to admin users",
            status: httpStatus.FORBIDDEN,
            errors: { message: "Target user does not have admin permissions" },
          };
        }
      }

      const update = {
        assignedTo: userId || null,
        assignedAt: userId ? new Date() : null,
        assignedBy: userId ? (assigner._id || null) : null,
      };

      const modifyResult = await FeedbackModel(tenant).modify({
        filter: { _id: params.feedback_id, tenant },
        update,
      });

      if (modifyResult && modifyResult.success && userId && assignee) {
        // Send notification using the already-fetched assignee document
        try {
          if (assignee.email) {
            await mailer.feedbackAssigned({
              email: assignee.email,
              name: assignee.firstName || assignee.username || assignee.email,
              subject: existing.data.subject,
              feedbackId: params.feedback_id,
            });
          }
        } catch (emailError) {
          logger.warn(`Assigned but notification email failed: ${emailError.message}`);
        }

        dispatchWebhooks(tenant, "feedback.assigned", {
          feedbackId: params.feedback_id,
          subject: existing.data.subject,
          assignedTo: userId,
          assignedBy: assigner._id,
        }).catch(() => {});
      }

      return modifyResult;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  addFeedbackWatcher: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const { email, name } = body;

      const existing = await FeedbackModel(tenant).findSingle({
        _id: params.feedback_id,
        tenant,
      });
      if (!existing || !existing.success) return existing;

      const watcher = {
        email: email.toLowerCase().trim(),
        name: name || undefined,
        addedAt: new Date(),
      };

      const result = await FeedbackModel(tenant).addWatcher(
        { _id: params.feedback_id, tenant },
        watcher,
      );

      if (result && result.success) {
        dispatchWebhooks(tenant, "feedback.watcher_added", {
          feedbackId: params.feedback_id,
          watcherEmail: watcher.email,
        }).catch(() => {});
      }

      return result;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  removeFeedbackWatcher: async (request, next) => {
    try {
      const { query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const { watcher_email } = params;

      return await FeedbackModel(tenant).removeWatcher(
        { _id: params.feedback_id, tenant },
        watcher_email,
      );
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  replyToFeedback: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const { message: replyMessage } = body;

      const existing = await FeedbackModel(tenant).findSingle({
        _id: params.feedback_id,
        tenant,
      });
      if (!existing || !existing.success) return existing;

      if (existing.data.contact_consent === false) {
        return {
          success: false,
          message: "The submitter asked not to be contacted about this feedback",
          status: httpStatus.CONFLICT,
          errors: {
            message:
              "Replies cannot be sent for feedback submitted without contact consent",
          },
        };
      }

      const admin = request.user || {};
      const reply = {
        message: replyMessage,
        adminEmail: admin.email || undefined,
        adminId: admin._id || undefined,
        sentAt: new Date(),
      };

      const addResult = await FeedbackModel(tenant).addReply(
        { _id: params.feedback_id, tenant },
        reply,
      );

      if (addResult && addResult.success) {
        const fb = existing.data;

        // Email the submitter (best-effort)
        try {
          await mailer.feedbackAdminReply({
            email: fb.email,
            subject: fb.subject,
            replyMessage,
          });
        } catch (emailError) {
          logger.warn(`Reply saved but submitter email failed: ${emailError.message}`);
        }

        // Notify watchers (best-effort)
        if (fb.watchers && fb.watchers.length > 0) {
          for (const watcher of fb.watchers) {
            mailer.feedbackWatcherNotification({
              email: watcher.email,
              name: watcher.name,
              subject: fb.subject,
              event: "reply_added",
              detail: replyMessage,
            }).catch(() => {});
          }
        }

        // Fire webhook (best-effort)
        dispatchWebhooks(tenant, "feedback.reply_added", {
          feedbackId: params.feedback_id,
          subject: fb.subject,
          replyMessage,
          adminEmail: (request.user || {}).email,
        }).catch(() => {});
      }

      return addResult;
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  updateFeedbackNotes: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const { adminNotes } = body;

      const filter = { _id: params.feedback_id, tenant };
      return await FeedbackModel(tenant).modify({ filter, update: { adminNotes } });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  registerWebhook: async (request, next) => {
    try {
      const { body, query } = request;
      const tenant = resolveFeedbackTenant(query);
      const { name, url, events, secret } = body;
      return await FeedbackWebhookModel(tenant).register({
        name,
        url,
        events,
        secret,
        tenant,
        createdBy: request.user ? request.user._id : undefined,
      });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  listWebhooks: async (request, next) => {
    try {
      const { query } = request;
      const tenant = resolveFeedbackTenant(query);
      const rawSkip = parseInt(query.skip, 10);
      const rawLimit = parseInt(query.limit, 10);
      const skip = Number.isFinite(rawSkip) ? Math.max(0, rawSkip) : 0;
      const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 20;
      const filter = { tenant };
      if (query.active !== undefined) filter.active = query.active === "true";
      return await FeedbackWebhookModel(tenant).list({ skip, limit, filter });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  updateWebhook: async (request, next) => {
    try {
      const { body, query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const filter = { _id: params.webhook_id, tenant };
      return await FeedbackWebhookModel(tenant).modify({ filter, update: body });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  deleteWebhook: async (request, next) => {
    try {
      const { query, params } = request;
      const tenant = resolveFeedbackTenant(query);
      const filter = { _id: params.webhook_id, tenant };
      return await FeedbackWebhookModel(tenant).remove(filter);
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
          message: error.message,
        }),
      );
    }
  },

  getFeedbackUploadUrl: async (request, next) => {
    try {
      const missingCreds = [
        "CLOUDINARY_API_SECRET",
        "CLOUDINARY_API_KEY",
        "CLOUD_NAME",
      ].filter((k) => !constants[k]);

      const invalidConfig =
        !constants.FEEDBACK_SCREENSHOT_FOLDER ||
        !constants.FEEDBACK_SCREENSHOT_TAG ||
        !Array.isArray(constants.FEEDBACK_SCREENSHOT_ALLOWED_FORMATS) ||
        constants.FEEDBACK_SCREENSHOT_ALLOWED_FORMATS.length === 0;

      if (missingCreds.length > 0 || invalidConfig) {
        return {
          success: false,
          message: "Screenshot uploads are not configured",
          status: httpStatus.SERVICE_UNAVAILABLE,
          errors: { message: "Cloudinary credentials are missing" },
        };
      }

      const timestamp = Math.round(Date.now() / 1000);
      const uploadParams = {
        folder: constants.FEEDBACK_SCREENSHOT_FOLDER,
        tags: constants.FEEDBACK_SCREENSHOT_TAG,
        allowed_formats: constants.FEEDBACK_SCREENSHOT_ALLOWED_FORMATS.join(
          ",",
        ),
        max_file_size: constants.FEEDBACK_SCREENSHOT_MAX_BYTES,
        timestamp,
      };

      const signature = cloudinary.utils.api_sign_request(
        uploadParams,
        constants.CLOUDINARY_API_SECRET,
      );

      return {
        success: true,
        message: "Upload credentials generated successfully",
        status: httpStatus.OK,
        data: {
          signature,
          timestamp,
          api_key: constants.CLOUDINARY_API_KEY,
          cloud_name: constants.CLOUD_NAME,
          folder: uploadParams.folder,
          tags: uploadParams.tags,
          allowed_formats: uploadParams.allowed_formats,
          max_file_size: uploadParams.max_file_size,
          upload_url: `https://api.cloudinary.com/v1_1/${constants.CLOUD_NAME}/image/upload`,
        },
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  updateOnboarding: async (request, next) => {
    try {
      const { tenant } = request.query;
      const { _id: user_id } = request.user;
      const { action, step_id } = request.body;

      let updateOp;
      if (action === "mark_step_complete") {
        updateOp = {
          $addToSet: { "onboarding_checklist.completed_steps": step_id },
        };
      } else if (action === "dismiss_checklist") {
        updateOp = { $set: { "onboarding_checklist.is_dismissed": true } };
      } else {
        return {
          success: false,
          message: "Bad Request Error",
          errors: { message: `Unsupported action: ${action}` },
          status: httpStatus.BAD_REQUEST,
        };
      }

      const updatedUser = await UserModel(tenant)
        .findByIdAndUpdate(user_id, updateOp, { new: true })
        .lean();

      if (!updatedUser) {
        return {
          success: false,
          message: "User not found",
          errors: { message: `User ${user_id} not found` },
          status: httpStatus.NOT_FOUND,
        };
      }

      return {
        success: true,
        message: "Onboarding state updated successfully",
        data: computeUserOnboardingChecklist(updatedUser),
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },

  listFeedbackStaff: async (request, next) => {
    try {
      const tenant = resolveFeedbackTenant(request.query);
      // Uses STAFF_PERMISSION_FILTER — shared with the assignFeedback eligibility check.
      const staff = await UserModel(tenant)
        .find(
          STAFF_PERMISSION_FILTER,
          { _id: 1, firstName: 1, lastName: 1, email: 1, userName: 1 },
        )
        .lean();
      return {
        success: true,
        message: "Staff members retrieved successfully",
        data: staff,
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
};

const computeUserOnboardingChecklist = (user) => {
  const stored = user.onboarding_checklist || {
    is_dismissed: false,
    completed_steps: [],
  };
  const steps = new Set(stored.completed_steps || []);
  if ((user.devices || []).length > 0) steps.add("add-device");
  if ((user.cohorts || []).length > 0) steps.add("assign-cohort");
  return {
    is_dismissed: stored.is_dismissed || false,
    completed_steps: Array.from(steps),
  };
};

module.exports = {
  ...createUserModule,
  ...feedbackUtil,
  generateNumericToken,
  ensureDefaultAirqoRole: createUserModule.ensureDefaultAirqoRole,
  buildAuthMethods,
};
