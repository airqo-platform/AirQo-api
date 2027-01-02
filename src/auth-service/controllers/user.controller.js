const httpStatus = require("http-status");
const userUtil = require("@utils/user.util");
const { emailOfCode } = require("@middleware/short-code-attempts");
const {
  HttpError,
  extractErrorsFromRequest,
  logObject,
  logText,
  stringify,
} = require("@utils/shared");
const isEmpty = require("is-empty");
const analyticsService = require("@services/analytics.service");
const tokenUtil = require("@utils/token.util");
const constants = require("@config/constants");
const { AbstractTokenFactory } = require("@services/atf.service");
const {
  pickSentProfileFields,
} = require("@utils/common/protected-user-fields.util");
const log4js = require("log4js");
const UserModel = require("@models/User");
const OAuthCodeModel = require("@models/OAuthCode");
const { attachIdentityHeaders } = require("@utils/identity-headers.util");
const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- user controller`);

const handleRequest = (req, next) => {
  const errors = extractErrorsFromRequest(req);
  if (errors) {
    next(new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors));
    return null;
  }
  const request = req;
  request.body = request.body || {};
  request.query = request.query || {};
  const defaultTenant = constants.DEFAULT_TENANT || "airqo";
  request.query.tenant = isEmpty(req.query.tenant)
    ? defaultTenant
    : req.query.tenant;
  return request;
};

const handleError = (error, next) => {
  logger.error(`🐛🐛 Internal Server Error`, (error && error.stack) || error);
  if (error instanceof HttpError) {
    return next(error);
  }
  const expose = process.env.NODE_ENV !== "production";
  next(
    new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
      message: expose ? error.message : "An unexpected error occurred",
    }),
  );
};

const NEXUS_ORIGIN = (() => {
  try {
    return constants.NEXUS_BASE_URL
      ? new URL(constants.NEXUS_BASE_URL).origin
      : null;
  } catch {
    return null;
  }
})();

function validateRedirectUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      // Custom-scheme deep links (e.g. vertex://, airqo://) are allowed against an
      // explicit prefix list instead of origin comparison.
      const allowedPrefixes = (
        constants.ALLOWED_CUSTOM_SCHEME_PREFIXES || "vertex://,airqo://"
      )
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // Schemes are case-insensitive per RFC 3986, so normalise before comparing.
      const rawLower = raw.toLowerCase();
      return allowedPrefixes.some((prefix) =>
        rawLower.startsWith(prefix.toLowerCase())
      )
        ? raw
        : null;
    }
    const origin = parsed.origin;
    const candidates = [
      constants.NEXUS_BASE_URL,
      constants.VERTEX_BASE_URL,
      constants.ALLOWED_REDIRECT_ORIGINS,
    ].filter(Boolean);
    const allowed = new Set();
    for (const entry of candidates) {
      for (const s of entry.split(",")) {
        try { allowed.add(new URL(s.trim()).origin); } catch {}
      }
    }
    if (process.env.NODE_ENV !== "production") {
      allowed.add("http://localhost:3000");
      allowed.add("http://localhost:5000");
    }
    return allowed.has(origin) ? raw : null;
  } catch {
    return null;
  }
}

function resolveOAuthRedirectContext(req, res) {
  const rawRedirectUrl =
    (req.cookies && req.cookies["_oauth_redirect_after"]) ||
    (req.session && req.session.oauthRedirectAfter) ||
    null;
  const validatedUrl = validateRedirectUrl(rawRedirectUrl);
  if (req.cookies && req.cookies["_oauth_redirect_after"]) {
    const clearOpts = { path: "/" };
    if (constants.OAUTH_COOKIE_DOMAIN) clearOpts.domain = constants.OAUTH_COOKIE_DOMAIN;
    res.clearCookie("_oauth_redirect_after", clearOpts);
  }
  if (req.session) delete req.session.oauthRedirectAfter;
  let redirectOrigin = null;
  if (validatedUrl) {
    try {
      const parsed = new URL(validatedUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        redirectOrigin = parsed.origin;
      }
      // Custom-scheme URLs (e.g. vertex://) have no web origin — leave null so
      // failure redirects fall through to the default Nexus failure URL.
    } catch {}
  }
  let failureRedirectUrl;
  if (redirectOrigin && redirectOrigin !== NEXUS_ORIGIN) {
    failureRedirectUrl = `${redirectOrigin}/login?error=oauth_failed`;
  } else {
    const base =
      constants.GMAIL_VERIFICATION_FAILURE_REDIRECT ||
      (redirectOrigin ? `${redirectOrigin}/user/login` : "/");
    const hasErrorParam = /[?&]error=/.test(base);
    const sep = base.includes("?") ? "&" : "?";
    failureRedirectUrl = hasErrorParam ? base : `${base}${sep}error=oauth_failed`;
  }
  return { validatedUrl, redirectOrigin, failureRedirectUrl };
}

/**
 * Opt-in "code" response mode (see persistOAuthResponseMode in passport.js).
 * Returns the redirect URL carrying a single-use code instead of the token,
 * or null when the client did not ask for code mode.
 */
async function buildCodeModeRedirectUrl(req, base, successParam, token, userId, tenant) {
  const raw = req.oauthResponseModeRaw;
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || parsed.mode !== "code") return null;

  const code = await OAuthCodeModel(tenant).issue({
    token,
    userId,
    provider: successParam,
    codeChallenge: parsed.code_challenge || undefined,
  });
  try {
    const url = new URL(base);
    url.searchParams.set("success", successParam);
    url.searchParams.set("code", code);
    return url.toString();
  } catch {
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}success=${encodeURIComponent(successParam)}&code=${encodeURIComponent(code)}`;
  }
}

function clearOAuthResponseModeCookie(res) {
  const clearOpts = { path: "/" };
  if (constants.OAUTH_COOKIE_DOMAIN) clearOpts.domain = constants.OAUTH_COOKIE_DOMAIN;
  res.clearCookie("_oauth_response_mode", clearOpts);
}

function buildSuccessRedirectUrl(base, successParam, token) {
  try {
    const url = new URL(base);
    url.searchParams.set("success", successParam);
    url.hash = `token=${encodeURIComponent(token)}`;
    return url.toString();
  } catch {
    // Fallback for relative paths (e.g. when GMAIL_VERIFICATION_SUCCESS_REDIRECT is unset)
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}success=${encodeURIComponent(successParam)}#token=${encodeURIComponent(token)}`;
  }
}

const sendResponse = (res, result, dataKey = "data") => {
  if (isEmpty(result) || res.headersSent) {
    return;
  }

  const isSuccess = result.success;
  const defaultStatus = isSuccess
    ? httpStatus.OK
    : httpStatus.INTERNAL_SERVER_ERROR;
  const status = result.status || defaultStatus;

  if (isSuccess) {
    return res.status(status).json({
      success: true,
      message: result.message,
      [dataKey]: result.data,
    });
  }

  return res.status(status).json({
    success: false,
    message: result.message,
    errors: result.errors || { message: "Internal Server Error" },
    // Stable identifier for clients; only present when the util sets one.
    ...(result.errorCode && { code: result.errorCode }),
  });
};

const userController = {
  listStatistics: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const { tenant } = request.query;
      const result = await userUtil.listStatistics(tenant, next);
      sendResponse(res, result, "users_stats");
    } catch (error) {
      handleError(error, next);
    }
  },
  getStatsBreakdown: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getStatsBreakdown(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  exportStatsSegment: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.exportStatsSegment(request, next);
      if (isEmpty(result) || res.headersSent) {
        return;
      }
      return res.status(result.status || httpStatus.OK).json({
        success: true,
        message: result.message,
        ...result.data,
      });
    } catch (error) {
      handleError(error, next);
    }
  },
  listLogs: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listLogs(request, next);
      sendResponse(res, result, "users_stats");
    } catch (error) {
      handleError(error, next);
    }
  },

  listCache: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listCache(request, next);
      sendResponse(res, result, "users");
    } catch (error) {
      handleError(error, next);
    }
  },
  list: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.list(request, next);
      sendResponse(res, result, "users");
    } catch (error) {
      handleError(error, next);
    }
  },
  listUsersAndAccessRequests: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listUsersAndAccessRequests(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          success: true,
          message: result.message,
          meta: result.meta,
          combined_results: result.data,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors ? result.errors : { message: "" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },

  googleCallback: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors)
        return next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
      const request = handleRequest(req, next);
      if (!request) return;

      const { validatedUrl, failureRedirectUrl } = resolveOAuthRedirectContext(req, res);

      // Guard: req.user must be set by Passport before this controller runs.
      // If it is missing, Passport failed silently or the middleware chain
      // was misconfigured. Redirect to failure rather than throwing.
      if (!req.user) {
        logger.error(
          "googleCallback: req.user is not set after passport auth — " +
            "redirecting to failure URL",
        );
        if (!res.headersSent) return res.redirect(failureRedirectUrl);
        return;
      }

      await userUtil.ensureDefaultAirqoRole(req.user, request.query.tenant);

      const freshUser = await UserModel(request.query.tenant).findById(
        req.user._id,
      );

      // Guard: if the user document cannot be found after OAuth (e.g. deleted
      // between callback and here, or DB hiccup), redirect to failure rather
      // than throwing on freshUser.toAuthJSON() which would cause a secondary
      // ERR_HTTP_HEADERS_SENT. Also check res.headersSent before redirecting
      // in case Passport already sent a response before reaching this point.
      if (!freshUser) {
        logger.error(
          `googleCallback: user ${req.user._id} not found after OAuth — ` +
            `redirecting to failure URL`,
        );
        if (!res.headersSent) return res.redirect(failureRedirectUrl);
        return;
      }

      const userDetails = await freshUser.toAuthJSON();
      const token = userDetails.token;
      logger.info("Google login succeeded for user", { userId: req.user._id });

      // Fire-and-forget stats update.
      // Single $set object prevents lastLogin/isActive being silently
      // dropped by a second $set key overwriting the first.
      (async () => {
        try {
          const currentDate = new Date();
          const setFields = {
            lastLogin: currentDate,
            isActive: true,
            ...(req.user.analyticsVersion !== 3 && req.user.verified === false
              ? { verified: true }
              : {}),
          };
          await UserModel(request.query.tenant).findByIdAndUpdate(
            req.user._id,
            {
              $set: setFields,
              $inc: { loginCount: 1 },
            },
            { new: true, upsert: false, runValidators: true },
          );
        } catch (error) {
          logger.error(
            `🐛🐛 Google login stats update error -- ${stringify(error)}`,
          );
        }
      })();

      const baseRedirect = validatedUrl
        ? validatedUrl.replace(/\/$/, "")
        : (constants.GMAIL_VERIFICATION_SUCCESS_REDIRECT || "").replace(/\/$/, "") + "/user/home";
      clearOAuthResponseModeCookie(res);
      let codeRedirect = null;
      try {
        codeRedirect = await buildCodeModeRedirectUrl(
          req, baseRedirect, "google", token, req.user._id, request.query.tenant,
        );
      } catch (codeError) {
        // Never fall back to #token= when the client asked for code mode.
        logger.error(`OAuth code issuance failed: ${codeError.message}`);
        return res.redirect(failureRedirectUrl);
      }
      res.redirect(codeRedirect || buildSuccessRedirectUrl(baseRedirect, "google", token));
    } catch (error) {
      handleError(error, next);
    }
  },
  /**
   * Generic OAuth callback controller.
   * Works for any provider (google, linkedin, twitter, …).
   * Generates a JWT, sets the access_token cookie, and redirects.
   */
  oauthCallback: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors)
        return next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
      const request = handleRequest(req, next);
      if (!request) return;

      const { validatedUrl, failureRedirectUrl } = resolveOAuthRedirectContext(req, res);

      if (!req.user) {
        logger.error("oauthCallback: req.user is not set after passport auth");
        return res.redirect(failureRedirectUrl);
      }

      const { tenant } = request.query;

      // Sanitize provider name before logging — only allow known values to
      // prevent tainted req.oauthProvider content appearing in log files.
      const sanitizeProviderForLogging = (raw) => {
        const allowed = [
          "google",
          "github",
          "linkedin",
          "microsoft",
          "twitter",
        ];
        if (typeof raw !== "string") return "unknown";
        const normalized = raw.toLowerCase();
        return allowed.includes(normalized) ? normalized : "unknown";
      };

      const providerForLog = sanitizeProviderForLogging(
        req.params.provider || req.oauthProvider || "google",
      );

      await userUtil.ensureDefaultAirqoRole(req.user, tenant);
      const freshUser = await UserModel(tenant).findById(req.user._id);

      if (!freshUser) {
        logger.error(
          `oauthCallback: user ${req.user._id} not found after refresh`,
        );
        return res.redirect(failureRedirectUrl);
      }

      const userDetails = await freshUser.toAuthJSON();
      const token = userDetails.token;

      logger.info("OAuth login succeeded", {
        userId: req.user._id,
        provider: providerForLog,
      });

      // Fire-and-forget stats update.
      // Build a single $set object so lastLogin/isActive are never silently
      // dropped by a second $set key overwriting the first in the update doc.
      (async () => {
        try {
          const currentDate = new Date();
          const setFields = {
            lastLogin: currentDate,
            isActive: true,
            ...(req.user.analyticsVersion !== 3 && req.user.verified === false
              ? { verified: true }
              : {}),
          };

          await UserModel(tenant).findByIdAndUpdate(
            req.user._id,
            {
              $set: setFields,
              $inc: { loginCount: 1 },
            },
            { new: true, upsert: false, runValidators: true },
          );
        } catch (error) {
          logger.error(`oauthCallback stats update error: ${stringify(error)}`);
        }
      })();

      const baseRedirect = validatedUrl
        ? validatedUrl.replace(/\/$/, "")
        : (constants.GMAIL_VERIFICATION_SUCCESS_REDIRECT || "").replace(/\/$/, "") + "/user/home";
      clearOAuthResponseModeCookie(res);
      let codeRedirect = null;
      try {
        codeRedirect = await buildCodeModeRedirectUrl(
          req, baseRedirect, providerForLog, token, req.user._id, tenant,
        );
      } catch (codeError) {
        // Never fall back to #token= when the client asked for code mode.
        logger.error(`OAuth code issuance failed: ${codeError.message}`);
        return res.redirect(failureRedirectUrl);
      }
      return res.redirect(
        codeRedirect || buildSuccessRedirectUrl(baseRedirect, providerForLog, token),
      );
    } catch (error) {
      handleError(error, next);
    }
  },

  verify: async (req, res, next) => {
    try {
      if (!res.headersSent) {
        const tenant = String(
          req.query.tenant || req.body.tenant || constants.DEFAULT_TENANT || "airqo",
        ).toLowerCase();
        await attachIdentityHeaders(res, req.user, tenant);
        res.status(httpStatus.OK).send("this token is valid");
        return;
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  verifyEmail: async (req, res, next) => {
    try {
      logger.info("we are verifying the email.....");
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await tokenUtil.verifyEmail(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  deleteMobileUserData: async (req, res, next) => {
    try {
      logger.info("We are deleting the app data.....");
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.deleteMobileUserData(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  emailReport: async (req, res, next) => {
    try {
      // Check if at least one file is uploaded
      if (!req.files || Object.keys(req.files).length === 0) {
        return next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Please attach a PDF or CSV file.",
          }),
        );
      }

      let pdfFile, csvFile;

      if (req.files.pdf) {
        pdfFile = req.files.pdf;
        if (!pdfFile.mimetype.includes("pdf")) {
          return next(
            new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
              message: "Invalid PDF file",
            }),
          );
        }
      }

      if (req.files.csv) {
        csvFile = req.files.csv;
        if (!csvFile.mimetype.includes("csv")) {
          return next(
            new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
              message: "Invalid CSV file",
            }),
          );
        }
      }

      const errors = extractErrorsFromRequest(req);
      if (errors) {
        return next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
      }

      const request = handleRequest(req, next);
      if (!request) return;
      request.pdfFile = pdfFile; // Attach files to the request object
      request.csvFile = csvFile;
      const result = await userUtil.emailReport(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  lookUpFirebaseUser: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors)
        return next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.lookUpFirebaseUser(request, next);
      sendResponse(res, result[0], "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  syncAnalyticsAndMobile: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.syncAnalyticsAndMobile(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  signUpWithFirebase: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.signUpWithFirebase(request, next);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  loginWithFirebase: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.loginWithFirebase(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  verifyFirebaseCustomToken: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.verifyFirebaseCustomToken(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  createFirebaseUser: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.createFirebaseUser(request, next);
      if (!result) return;
      sendResponse(res, result[0], "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  // Decommissioned: it emailed a confirmation for every submission with no
  // category or contact-consent checks. Clients use POST /feedback/submit.
  sendFeedback: (req, res) => {
    res.status(httpStatus.GONE).json({
      success: false,
      message:
        "This endpoint has been decommissioned. Use POST /api/v2/users/feedback/submit instead.",
      errors: {
        message: "POST /feedback is no longer available",
        replacement: "/api/v2/users/feedback/submit",
      },
    });
  },
  forgot: async (req, res, next) => {
    logger.info("...........................................");
    logger.info("forgot password...");
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.forgotPassword(request, next);
      sendResponse(res, result, "response");
    } catch (error) {
      handleError(error, next);
    }
  },
  register: async (req, res, next) => {
    logger.info("..................................................");
    logger.info("register user.............");
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.register(request, next);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  create: async (req, res, next) => {
    logger.info("..................................................");
    logger.info("create user.............");
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.create(request, next);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  login: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;

      if (req.auth.success === true) {
        // Centralize login logic by using the enhanced utility
        const enhancedLoginResult = await userUtil.loginWithEnhancedTokens(
          request,
          next,
        );

        if (enhancedLoginResult.success) {
          const { data } = enhancedLoginResult;
          // --- FIX: Reconstruct the response to be fully backward-compatible ---
          // This includes all the user profile fields the mobile app and other clients likely expect.
          const userResponse = {
            _id: data._id,
            token: data.token,
            email: data.email,
            firstName: data.firstName,
            lastName: data.lastName,
            userName: data.userName,
            privilege: data.privilege,
            organization: data.organization,
            long_organization: data.long_organization,
            profilePicture: data.profilePicture,
            country: data.country,
            phoneNumber: data.phoneNumber,
            interests: data.interests,
            interestsDescription: data.interestsDescription,
            verified: data.verified,
            isActive: data.isActive,
            authMethods: data.authMethods,
          };
          return res.status(httpStatus.OK).json(userResponse);
        } else {
          // Pass along the error from the utility
          return sendResponse(res, enhancedLoginResult);
        }
      } else {
        throw new HttpError(req.auth.message, req.auth.status);
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  loginWithDetails: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;

      if (req.auth.success === true) {
        // Centralize login logic by using the enhanced utility
        const enhancedLoginResult = await userUtil.loginWithEnhancedTokens(
          request,
          next,
        );

        if (enhancedLoginResult.success) {
          const { data } = enhancedLoginResult;
          // The enhanced response is already very detailed.
          // We can format it to match the old structure or return the new, richer object.
          // Returning the new object is an enhancement.
          const response = {
            _id: data._id,
            userName: data.userName,
            token: data.token,
            email: data.email,
            details: data, // The entire enhanced object becomes the 'details'
          };
          return res.status(httpStatus.OK).json(response);
        } else {
          // Pass along the error from the utility
          return sendResponse(res, enhancedLoginResult);
        }
      } else {
        throw new HttpError(req.auth.message, req.auth.status);
      }
    } catch (error) {
      handleError(error, next);
    }
  },

  logout: async (req, res, next) => {
    try {
      logger.info("..................................");
      logger.info("user logout......");
      const request = handleRequest(req, next);
      if (!request) return;

      // Logout is not yet implemented. The dead code block that previously
      // appeared below the NOT_IMPLEMENTED response has been removed to
      // prevent confusion when this endpoint is eventually built out.
      return res
        .status(httpStatus.NOT_IMPLEMENTED)
        .json({ success: false, message: "not yet implemented" });
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error ${error.message}`);
      handleError(error, next);
    }
  },
  guest: (req, res, next) => {
    try {
      logger.info("..................................");
      logger.info("user guest login......");
      const request = handleRequest(req, next);
      if (!request) return;
      req.session.guest = true;
      req.session.save((err) => {
        if (err) {
          return res
            .status(httpStatus.INTERNAL_SERVER_ERROR)
            .json({ success: false, message: "Error creating guest session" });
        }
        // Return the guest id to the client
        return res
          .status(httpStatus.OK)
          .json({ success: true, guestId: req.user.guestId });
      });
    } catch (error) {
      handleError(error, next);
    }
  },
  delete: async (req, res, next) => {
    try {
      logger.info(".................................................");
      logger.info("inside delete user............");
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.delete(request);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  update: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.update(request, next);
      if (result && result.success && result.data && !req.user) {
        result.data = pickSentProfileFields(req.body, result.data);
      }
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  loginInViaEmail: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      request.query.purpose = "login";
      const result = await userUtil.generateSignInWithEmailLink(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  emailAuth: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const { params } = request;
      request.query.purpose = "auth";
      if (params.purpose) {
        request.query.purpose = params.purpose;
      }
      const result = await userUtil.generateSignInWithEmailLink(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  completeEmailLogin: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.completeSignInWithEmailLink(
        request,
        next,
      );

      if (result && result.success === true) {
        const { data } = result;
        const userResponse = {
          _id: data._id,
          token: data.token,
          email: data.email,
          firstName: data.firstName,
          lastName: data.lastName,
          userName: data.userName,
          privilege: data.privilege,
          organization: data.organization,
          long_organization: data.long_organization,
          profilePicture: data.profilePicture,
          country: data.country,
          phoneNumber: data.phoneNumber,
          interests: data.interests,
          interestsDescription: data.interestsDescription,
          verified: data.verified,
          isActive: data.isActive,
          authMethods: data.authMethods,
        };
        return res.status(httpStatus.OK).json(userResponse);
      }
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  updateForgottenPassword: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateForgottenPassword(request, next);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  updateKnownPassword: async (req, res, next) => {
    try {
      logger.info("update known password............");
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateKnownPassword(request, next);
      sendResponse(res, result, "user");
    } catch (error) {
      handleError(error, next);
    }
  },
  revokeOwnSessions: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.revokeOwnSessions(request, next);
      sendResponse(res, result, "data");
    } catch (error) {
      handleError(error, next);
    }
  },
  revokeUserSessions: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.revokeUserSessions(request, next);
      sendResponse(res, result, "data");
    } catch (error) {
      handleError(error, next);
    }
  },
  resetPasswordRequest: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const { email } = request.body;
      const { tenant } = request.query;
      const token = userUtil.generateNumericToken(6);
      const result = await userUtil.initiatePasswordReset({
        email,
        token,
        tenant,
      });

      res
        .status(httpStatus.OK)
        .json({ success: true, message: result.message });
    } catch (error) {
      handleError(error, next);
    }
  },
  checkEmail: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const { email } = request.body;
      const { tenant } = request.query;
      const result = await userUtil.checkEmailExists({ email, tenant });

      res.status(httpStatus.OK).json({
        success: true,
        exists: result.exists,
        ...(result.exists ? { authMethods: result.authMethods } : {}),
      });
    } catch (error) {
      handleError(error, next);
    }
  },
  resetPassword: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const { token } = req.params;
      const { password, revokeSessions } = req.body;

      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      const tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.resetPassword(
        { token, password, tenant, revokeSessions, email: emailOfCode(req) },
        next,
      );
      if (result) {
        res
          .status(httpStatus.OK)
          .json({ success: true, message: result.message });
      }
    } catch (error) {
      logObject("error in controller", error);
      handleError(error, next);
    }
  },

  exchangeOAuthCode: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.exchangeOAuthCode(request, next);
      if (isEmpty(result) || res.headersSent) return;
      return res.status(result.status || httpStatus.OK).json({
        success: true,
        message: result.message,
        token: result.token,
      });
    } catch (error) {
      handleError(error, next);
    }
  },
  setPassword: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.setPassword(request, next);
      if (result) {
        res.status(result.status).json({
          success: result.success,
          message: result.message,
        });
      }
    } catch (error) {
      logObject("error in controller", error);
      handleError(error, next);
    }
  },

  registerMobileUser: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }

      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      request.body.analyticsVersion = 4;

      const result = await userUtil.registerMobileUser(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        res
          .status(httpStatus.CREATED)
          .json({ success: true, message: result.message, data: result.user });
      } else {
        next(new HttpError(result.message, httpStatus.BAD_REQUEST));
      }
    } catch (error) {
      handleError(error, next);
    }
  },

  verifyMobileEmail: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.verifyMobileEmail(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }
      if (result.success) {
        res
          .status(httpStatus.OK)
          .json({ success: true, message: result.message, data: result.user });
      } else {
        next(new HttpError(result.message, httpStatus.BAD_REQUEST));
      }
    } catch (error) {
      handleError(error, next);
    }
  },

  subscribeToNewsLetter: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      if (isEmpty(req.body.tags)) {
        request.body.tags = [];
      }
      const result = await userUtil.subscribeToNewsLetter(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  reSubscribeToNewsLetter: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      if (isEmpty(req.body.tags)) {
        request.body.tags = [];
      }
      const result = await userUtil.reSubscribeToNewsLetter(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  unSubscribeFromNewsLetter: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      if (isEmpty(req.body.tags)) {
        request.body.tags = [];
      }
      const result = await userUtil.unSubscribeFromNewsLetter(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  /***************************** notifications  ***********************/
  subscribeToNotifications: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.subscribeToNotifications(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  unSubscribeFromNotifications: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.unSubscribeFromNotifications(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  checkNotificationStatus: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }
      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.checkNotificationStatus(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          message: result.message,
          success: true,
        });
      } else if (result.success === false) {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors
            ? result.errors
            : { message: "Internal Server Errors" },
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  getOrganizationBySlug: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }

      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.getOrganizationBySlug(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          success: true,
          message: result.message,
          data: result.data,
        });
      } else {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors,
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },

  registerViaOrgSlug: async (req, res, next) => {
    try {
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }

      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.registerViaOrgSlug(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json({
          success: true,
          message: result.message,
          data: result.data,
        });
      } else {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json({
          success: false,
          message: result.message,
          errors: result.errors,
        });
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  cleanup: async (req, res, next) => {
    try {
      logText("Performing user data cleanup...");
      const errors = extractErrorsFromRequest(req);
      if (errors) {
        next(
          new HttpError("bad request errors", httpStatus.BAD_REQUEST, errors),
        );
        return;
      }

      const request = req;
      const defaultTenant = constants.DEFAULT_TENANT || "airqo";
      request.query.tenant = isEmpty(req.query.tenant)
        ? defaultTenant
        : req.query.tenant;

      const result = await userUtil.cleanup(request, next);

      if (isEmpty(result) || res.headersSent) {
        return;
      }

      if (result.success === true) {
        const status = result.status ? result.status : httpStatus.OK;
        return res.status(status).json(result);
      } else {
        const status = result.status
          ? result.status
          : httpStatus.INTERNAL_SERVER_ERROR;
        return res.status(status).json(result);
      }
    } catch (error) {
      handleError(error, next);
    }
  },
  /**
   * Enhanced login endpoint with comprehensive role/permission data and optimized tokens
   * @route POST /api/v2/users/loginEnhanced
   */
  loginEnhanced: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;

      // Add debug info flag if in development
      if (
        process.env.NODE_ENV === "development" &&
        !request.body.includeDebugInfo
      ) {
        request.body.includeDebugInfo = req.query.debug === "true";
      }

      console.log("🔐 Enhanced login controller processing:", {
        email: request.body.email,
        tenant: request.query.tenant,
        strategy: constants.TOKEN_STRATEGIES.NO_ROLES_AND_PERMISSIONS,
        debug: request.body.includeDebugInfo,
      });

      const result = await userUtil.loginWithEnhancedTokens(request, next);

      if (result.success) {
        // logger.info("Enhanced login successful");
        // console.log("✅ Enhanced login successful in controller");
      } else {
        logger.info("Enhanced login failed");
        console.log("❌ Enhanced login failed in controller:", result.message);
      }

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Enhanced login controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Generate optimized token for existing session
   * @route POST /api/v2/users/generateToken
   */
  generateOptimizedToken: async (req, res, next) => {
    try {
      logger.info("Generate optimized token endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      console.log("🔧 Token generation requested:", {
        userId: request.body.userId,
        strategy: request.body.strategy,
        tenant: request.query.tenant,
      });

      const result = await userUtil.generateOptimizedToken(request, next);

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Token generation controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Silent token refresh — accepts tokens expired within the last 7 days.
   * Called by mobile clients to renew a session without requiring re-login.
   * @route POST /api/v2/users/token/refresh
   */
  refreshToken: async (req, res, next) => {
    try {
      const user = req.user;
      if (!user) {
        return next(
          new HttpError("Unauthorized", httpStatus.UNAUTHORIZED, {
            message: "No authenticated user found",
          }),
        );
      }

      const tenant = String(
        req.query.tenant || req.body.tenant || constants.DEFAULT_TENANT || "airqo",
      ).toLowerCase();

      const tokenFactory = new AbstractTokenFactory(tenant);
      const strategy = userUtil._getEffectiveTokenStrategy(user);
      const TOKEN_LIFE_SECONDS = constants.JWT_EXPIRES_IN_SECONDS || 86400;

      const newToken = await tokenFactory.createToken(user, strategy, {
        expiresIn: `${TOKEN_LIFE_SECONDS}s`,
      });

      return res.status(httpStatus.OK).json({
        success: true,
        message: "Token refreshed successfully",
        token: `JWT ${newToken}`,
        expiresIn: TOKEN_LIFE_SECONDS,
      });
    } catch (error) {
      logger.error(`🐛 Token refresh controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Refresh user permissions and optionally regenerate token
   * @route POST /api/v2/users/refreshPermissions
   */
  refreshPermissions: async (req, res, next) => {
    try {
      logger.info("Refresh permissions endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      console.log("🔄 Permission refresh requested:", {
        userId: request.body.userId || (req.user && req.user._id),
        strategy: request.body.strategy,
        tenant: request.query.tenant,
      });

      // Use userId from body or from authenticated user
      if (!request.body.userId && req.user && req.user._id) {
        request.body.userId = req.user._id;
      }

      const result = await userUtil.refreshUserPermissions(request, next);

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Permission refresh controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Analyze token sizes across different strategies for a user
   * @route GET /api/v2/users/analyzeTokens/:userId
   */
  analyzeTokenStrategies: async (req, res, next) => {
    try {
      logger.info("Token analysis endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      // Get userId from params
      request.body.userId = req.params.userId || (req.user && req.user._id);

      if (!request.body.userId) {
        return next(
          new HttpError("User ID is required", httpStatus.BAD_REQUEST, {
            userId: "User ID must be provided in URL params",
          }),
        );
      }

      console.log("📊 Token analysis requested:", {
        userId: request.body.userId,
        tenant: request.query.tenant,
      });

      const result = await userUtil.analyzeTokenStrategies(request, next);

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Token analysis controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Get user permissions in a specific context (group)
   * @route GET /api/v2/users/contextPermissions
   */
  getContextPermissions: async (req, res, next) => {
    try {
      logger.info("Context permissions endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      // Get parameters from various sources
      request.body.userId =
        req.query.userId || req.body.userId || (req.user && req.user._id);
      request.body.contextId = req.query.contextId || req.body.contextId;
      request.body.contextType = req.query.contextType || req.body.contextType;

      if (!request.body.userId) {
        return next(
          new HttpError("User ID is required", httpStatus.BAD_REQUEST, {
            userId: "User ID must be provided",
          }),
        );
      }

      console.log("🏢 Context permissions requested:", {
        userId: request.body.userId,
        contextId: request.body.contextId,
        contextType: request.body.contextType,
        tenant: request.query.tenant,
      });

      const result = await userUtil.getUserContextPermissions(request, next);

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Context permissions controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Update user's preferred token strategy
   * @route PUT /api/v2/users/tokenStrategy
   */
  updateTokenStrategy: async (req, res, next) => {
    try {
      logger.info("Update token strategy endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      // Use userId from body or from authenticated user
      if (!request.body.userId && req.user && req.user._id) {
        request.body.userId = req.user._id;
      }

      if (!request.body.userId) {
        return next(
          new HttpError("User ID is required", httpStatus.BAD_REQUEST, {
            userId: "User ID must be provided",
          }),
        );
      }

      if (!request.body.strategy) {
        return next(
          new HttpError("Strategy is required", httpStatus.BAD_REQUEST, {
            strategy: "Token strategy must be provided",
          }),
        );
      }

      console.log("🎯 Token strategy update requested:", {
        userId: request.body.userId,
        strategy: request.body.strategy,
        tenant: request.query.tenant,
      });

      const result = await userUtil.updateTokenStrategy(request, next);

      return sendResponse(res, result);
    } catch (error) {
      logger.error(
        `🐛 Token strategy update controller error: ${error.message}`,
      );
      handleError(error, next);
    }
  },

  /**
   * Get comprehensive user profile with all permissions and roles
   * @route GET /api/v2/users/profile/enhanced
   */
  getEnhancedProfile: async (req, res, next) => {
    try {
      logger.info("Enhanced profile endpoint called");
      // Check authentication first before handleRequest
      const userId = req.user && req.user._id;
      if (!userId) {
        logger.warn("Enhanced profile accessed without authentication", {
          headers:
            req.headers && req.headers.authorization
              ? "token present"
              : "no token",
          user: req.user ? "user object exists" : "no user object",
        });

        return next(
          new HttpError("Authentication required", httpStatus.UNAUTHORIZED, {
            auth: "User must be authenticated to access profile",
          }),
        );
      }

      const request = handleRequest(req, next);
      if (!request) return;
      const { tenant } = request.query;

      const result = await userUtil._getEnhancedProfile(
        { userId, tenant },
        next,
      );

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Enhanced profile controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Get the authenticated user's known sign-in devices
   * @route GET /api/v2/users/known-devices
   * @route GET /api/v3/users/known-devices
   */
  listKnownDevices: async (req, res, next) => {
    try {
      const userId = req.user && req.user._id;
      if (!userId) {
        return next(
          new HttpError("Authentication required", httpStatus.UNAUTHORIZED, {
            auth: "User must be authenticated to access known devices",
          }),
        );
      }

      const request = handleRequest(req, next);
      if (!request) return;
      const { tenant } = request.query;

      const result = await userUtil.listKnownDevices({ userId, tenant }, next);

      return sendResponse(res, result, "knownDevices");
    } catch (error) {
      logger.error(`🐛 List known devices controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  /**
   * Admin diagnostic view of the email queue (pending/processing/failed jobs)
   * @route GET /api/v2/users/email-queue
   * @route GET /api/v3/users/email-queue
   */
  listEmailQueue: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listEmailQueue(request, next);
      if (isEmpty(result) || res.headersSent) return;
      if (result.success) {
        return res.status(result.status || httpStatus.OK).json({
          success: true,
          message: result.message,
          emailQueue: result.data,
          meta: result.meta,
        });
      }
      return res
        .status(result.status || httpStatus.INTERNAL_SERVER_ERROR)
        .json({
          success: false,
          message: result.message,
          errors: result.errors || { message: "Internal Server Error" },
        });
    } catch (error) {
      logger.error(`🐛 List email queue controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  getEnhancedProfileForUser: async (req, res, next) => {
    try {
      logger.info("Enhanced profile for specific user endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      const { user_id } = request.params;

      if (!user_id) {
        return next(
          new HttpError("User ID is required", httpStatus.BAD_REQUEST, {
            message: "Please provide a user_id in the URL path.",
          }),
        );
      }

      const { tenant } = request.query;

      const result = await userUtil._getEnhancedProfile(
        { userId: user_id, tenant },
        next,
      );

      return sendResponse(res, result);
    } catch (error) {
      logger.error(
        `🐛 Enhanced profile for user controller error: ${error.message}`,
      );
      handleError(error, next);
    }
  },

  getDashboardAnalyticsFromCache: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getDashboardAnalyticsFromCache(
        request,
        next,
      );
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  getDashboardAnalyticsDirect: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getDashboardAnalyticsDirect(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  initiateAccountDeletion: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.initiateAccountDeletion(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  confirmAccountDeletion: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.confirmAccountDeletion(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  initiateMobileAccountDeletion: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.initiateMobileAccountDeletion(
        request,
        next,
      );
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  confirmMobileAccountDeletion: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.confirmMobileAccountDeletion(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },

  updateConsent: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;

      // The user object is attached by the authentication middleware
      request.user = req.user;

      const result = await userUtil.updateConsent(request, next);
      sendResponse(res, result, "consent");
    } catch (error) {
      handleError(error, next);
    }
  },
  assignCohorts: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.assignCohorts(request, next);
      sendResponse(res, result);
    } catch (error) {
      handleError(error, next);
    }
  },
  listCohorts: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listCohorts(request, next);
      sendResponse(res, result, "cohorts");
    } catch (error) {
      handleError(error, next);
    }
  },

  /**
   * Legacy login compatibility endpoint
   * @route POST /api/v2/users/login
   */
  loginLegacyCompatible: async (req, res, next) => {
    try {
      logger.info("Legacy compatible login endpoint called");
      const request = handleRequest(req, next);
      if (!request) return;

      // Force default strategy for backward compatibility
      request.body.preferredStrategy =
        constants.TOKEN_STRATEGIES.NO_ROLES_AND_PERMISSIONS;

      console.log("🔄 Legacy compatible login requested:", {
        email: request.body.email,
        tenant: request.query.tenant,
      });

      const result = await userUtil.loginWithEnhancedTokens(request, next);

      if (result.success) {
        // Transform response to match legacy format while including enhanced data
        const legacyResponse = {
          _id: result.data._id,
          userName: result.data.userName,
          token: result.data.token,
          email: result.data.email,
          firstName: result.data.firstName,
          lastName: result.data.lastName,
          userType: result.data.userType,
          organization: result.data.organization,
          long_organization: result.data.long_organization,
          privilege: result.data.privilege,

          // Enhanced fields (optional for clients that can handle them)
          permissions: result.data.permissions,
          groupMemberships: result.data.groupMemberships,
          isSuperAdmin: result.data.isSuperAdmin,
        };

        const legacyResult = {
          ...result,
          data: legacyResponse,
        };

        return sendResponse(res, legacyResult);
      }

      return sendResponse(res, result);
    } catch (error) {
      logger.error(`🐛 Legacy login controller error: ${error.message}`);
      handleError(error, next);
    }
  },

  // ── FEEDBACK (persistent) ───────────────────────────────────────────────────

  getFeedbackUploadUrl: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getFeedbackUploadUrl(request, next);
      sendResponse(res, result, "upload credentials");
    } catch (error) {
      handleError(error, next);
    }
  },

  submitFeedback: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.submitFeedback(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  listFeedbackSubmissions: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listFeedbackSubmissions(request, next);
      if (isEmpty(result) || res.headersSent) return;
      if (result.success) {
        return res.status(result.status || httpStatus.OK).json({
          success: true,
          message: result.message,
          feedbacks: result.data,
          meta: result.meta,
        });
      }
      return res
        .status(result.status || httpStatus.INTERNAL_SERVER_ERROR)
        .json({
          success: false,
          message: result.message,
          errors: result.errors || { message: "Internal Server Error" },
        });
    } catch (error) {
      handleError(error, next);
    }
  },

  getFeedbackStats: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getFeedbackStats(request, next);
      sendResponse(res, result, "feedback_stats");
    } catch (error) {
      handleError(error, next);
    }
  },

  getFeedbackSubmission: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.getFeedbackSubmission(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  updateFeedbackStatus: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateFeedbackStatus(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  replyToFeedback: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.replyToFeedback(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  updateFeedbackNotes: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateFeedbackNotes(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  bulkUpdateFeedbackStatus: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.bulkUpdateFeedbackStatus(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  assignFeedback: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.assignFeedback(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  listFeedbackStaff: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listFeedbackStaff(request, next);
      sendResponse(res, result, "staff");
    } catch (error) {
      handleError(error, next);
    }
  },

  addFeedbackWatcher: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.addFeedbackWatcher(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  removeFeedbackWatcher: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.removeFeedbackWatcher(request, next);
      sendResponse(res, result, "feedback");
    } catch (error) {
      handleError(error, next);
    }
  },

  registerWebhook: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.registerWebhook(request, next);
      sendResponse(res, result, "webhook");
    } catch (error) {
      handleError(error, next);
    }
  },

  listWebhooks: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.listWebhooks(request, next);
      if (isEmpty(result) || res.headersSent) return;
      if (result.success) {
        return res.status(result.status || httpStatus.OK).json({
          success: true,
          message: result.message,
          webhooks: result.data,
          meta: result.meta,
        });
      }
      return res.status(result.status || httpStatus.INTERNAL_SERVER_ERROR).json({
        success: false,
        message: result.message,
        errors: result.errors || { message: "Internal Server Error" },
      });
    } catch (error) {
      handleError(error, next);
    }
  },

  updateWebhook: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateWebhook(request, next);
      sendResponse(res, result, "webhook");
    } catch (error) {
      handleError(error, next);
    }
  },

  deleteWebhook: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.deleteWebhook(request, next);
      sendResponse(res, result, "webhook");
    } catch (error) {
      handleError(error, next);
    }
  },

  updateOnboarding: async (req, res, next) => {
    try {
      const request = handleRequest(req, next);
      if (!request) return;
      const result = await userUtil.updateOnboarding(request, next);
      sendResponse(res, result, "onboarding_checklist");
    } catch (error) {
      handleError(error, next);
    }
  },
};

module.exports = userController;
