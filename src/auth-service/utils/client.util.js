const ClientModel = require("@models/Client");
const UserModel = require("@models/User");
const { endFormerOwnerExemptions } = require("@utils/client-exemption.util");
const httpStatus = require("http-status");
const mongoose = require("mongoose");
const { logObject, logText, HttpError } = require("@utils/shared");
const { mailer, stringify, generateFilter } = require("@utils/common");
const {
  emailDomainOf,
  emailRiskReasons,
} = require("@middleware/signup-protection");
const isEmpty = require("is-empty");
const constants = require("@config/constants");
const ObjectId = mongoose.Types.ObjectId;
const crypto = require("crypto");
const log4js = require("log4js");
const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- client-util`);

const generateClientSecret = (length) => {
  if (length % 2 !== 0) {
    throw new Error("Length must be an even number");
  }
  const numBytes = length / 2;
  const clientSecret = crypto.randomBytes(numBytes).toString("hex");
  return clientSecret;
};

// Facts about the requester that help an admin judge an activation request.
// They are only shown to the admin and never block the request, so a failure
// here just leaves them out.
const getActivationSignals = async ({ email, tenant }) => {
  try {
    const emailDomain = emailDomainOf(email);
    const [owner, emailRisks] = await Promise.all([
      UserModel(tenant)
        .findOne({ email })
        .select("createdAt verified analyticsVersion")
        .lean(),
      emailDomain ? emailRiskReasons(emailDomain) : [],
    ]);
    return {
      ...(owner && {
        accountCreatedAt: owner.createdAt || owner._id.getTimestamp(),
        verified: owner.verified === true,
        // Only web (3) and mobile (4) sign-ups must confirm their email before
        // logging in; the rest are marked verified at their first login.
        verifiedAtLogin: ![3, 4].includes(owner.analyticsVersion),
      }),
      emailDomain,
      emailRisks,
    };
  } catch (error) {
    logger.warn(`Could not collect activation signals: ${error.message}`);
    return null;
  }
};

const client = {
  updateClient: async (request, next) => {
    try {
      const { query, body } = request;
      const { tenant } = query;
      const filter = generateFilter.clients(request, next);
      let update = Object.assign({}, body);
      const hasAlias = Object.prototype.hasOwnProperty.call(update, "require_secret");
      const hasCanonical = Object.prototype.hasOwnProperty.call(update, "requireClientSecret");
      if (hasAlias && hasCanonical) {
        if (update.require_secret !== update.requireClientSecret) {
          return next(
            new HttpError("Bad Request", httpStatus.BAD_REQUEST, {
              message:
                "Conflicting values for require_secret and requireClientSecret",
            }),
          );
        }
        delete update.require_secret;
      } else if (hasAlias) {
        update.requireClientSecret = update.require_secret;
        delete update.require_secret;
      }
      if (update.client_secret) {
        delete update.client_secret;
      }
      if (update.isActive) {
        delete update.isActive;
      }
      // Review state is set only by the activation request/approve/decline flow.
      delete update.activationRequest;
      for (const key of Object.keys(update)) {
        if (key.startsWith("activationRequest.") || key.startsWith("$")) {
          delete update[key];
        }
      }
      const responseFromUpdateClient = await ClientModel(
        tenant.toLowerCase(),
      ).modify({ filter, update }, next);
      // Exemptions only apply to the owner they were granted for, so a new
      // owner has none from this point. This only tidies the record; if it
      // fails, the daily job does it.
      if (
        update.user_id &&
        responseFromUpdateClient &&
        responseFromUpdateClient.success === true
      ) {
        await endFormerOwnerExemptions(
          responseFromUpdateClient.data,
          tenant.toLowerCase(),
        ).catch((error) =>
          logger.warn(
            `Non-critical: could not tidy a former owner's exemptions: ${error.message}`,
          ),
        );
      }
      // Client IP addresses are an allowlist scoped to this client's own
      // tokens (checked at verify time against the stored client record),
      // so they are deliberately NOT copied into the global WhitelistedIP
      // collection. That collection is admin-managed only.
      return responseFromUpdateClient;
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
  activateClient: async (request, next) => {
    try {
      const { query, body, params } = request;
      const { tenant } = query;
      const { client_id } = params;
      const filter = generateFilter.clients(request, next);

      const isActive = body.isActive === "true";

      const update = {
        isActive: isActive,
      };
      if (isActive) {
        update["activationRequest.status"] = "approved";
        update["activationRequest.reviewedAt"] = new Date();
        if (request.user && request.user._id) {
          update["activationRequest.reviewedBy"] = request.user._id;
        }
        update.$unset = { "activationRequest.declineReason": "" };
      }
      const responseFromUpdateClient = await ClientModel(
        tenant.toLowerCase(),
      ).modify({ filter, update }, next);
      if (
        isEmpty(responseFromUpdateClient.data) ||
        isEmpty(responseFromUpdateClient.data.user_id)
      ) {
        return {
          success: false,
          message: "Unable to find the user associated with the Client ID",
          errors: {
            message: "Unable to find the user associated with the Client ID",
          },
          status: httpStatus.BAD_REQUEST,
        };
      }
      const user_id = ObjectId(responseFromUpdateClient.data.user_id);
      const userDetails = await UserModel(tenant)
        .findById(user_id)
        .lean()
        .select("firstName lastName email");

      if (responseFromUpdateClient.success === true) {
        const name =
          userDetails.firstName === "Unknown"
            ? "User"
            : userDetails.lastName === "Unknown"
              ? "User"
              : userDetails.firstName || userDetails.lastName;

        const email = userDetails.email;
        const clientName = responseFromUpdateClient.data.name || "";
        const responseFromSendEmail = await mailer.afterClientActivation(
          {
            name,
            client_id,
            clientName,
            email,
            action: isActive ? "activate" : "deactivate",
          },
          next,
        );
        const responseMessage = isActive
          ? "AirQo API client activated successfully"
          : "AirQo API client deactivated successfully";

        if (responseFromSendEmail.success === true) {
          return {
            success: true,
            message: responseMessage,
            status: httpStatus.OK,
            data: {
              ...responseFromUpdateClient.data,
              action: isActive ? "activate" : "deactivate",
            },
          };
        } else if (responseFromSendEmail.success === false) {
          return responseFromSendEmail;
        }
      } else {
        return responseFromUpdateClient;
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
  activateClientRequest: async (request, next) => {
    try {
      const { client_id, tenant } = {
        ...request.body,
        ...request.query,
        ...request.params,
      };

      const filter = generateFilter.clients(request, next);
      const clientDetailsResponse = await ClientModel(tenant).list(
        { filter },
        next,
      );
      logObject("clientDetailsResponse", clientDetailsResponse);
      const clientDetails = clientDetailsResponse.data[0];
      const { firstName, lastName, email } = clientDetails.user;
      const name = firstName || lastName || "";
      const clientName = clientDetails.name || "";

      // Record the request as pending. While a pending request is younger
      // than the cooldown, a repeat is counted but emails nobody again, so the
      // endpoint can't be used to flood the owner's or support's inbox.
      let requestNumber;
      let claimedAt = null;
      if (clientDetails.isActive !== true) {
        const now = new Date();
        const cooldownMs =
          constants.CLIENT_ACTIVATION_REQUEST_COOLDOWN_HOURS * 60 * 60 * 1000;
        const claimed = await ClientModel(tenant)
          .findOneAndUpdate(
            {
              _id: clientDetails._id,
              isActive: { $ne: true },
              $nor: [
                {
                  "activationRequest.status": "pending",
                  "activationRequest.requestedAt": {
                    $gt: new Date(now.getTime() - cooldownMs),
                  },
                },
              ],
            },
            {
              $set: {
                "activationRequest.status": "pending",
                "activationRequest.requestedAt": now,
              },
              $inc: { "activationRequest.requestCount": 1 },
              $unset: {
                "activationRequest.reviewedAt": "",
                "activationRequest.reviewedBy": "",
                "activationRequest.declineReason": "",
              },
            },
            { new: true },
          )
          .lean();

        if (claimed) {
          claimedAt = now;
          requestNumber = claimed.activationRequest.requestCount;
        } else {
          const current = await ClientModel(tenant)
            .findById(clientDetails._id)
            .select("isActive")
            .lean();
          if (current && current.isActive === true) {
            // Approved between our read and the claim: nothing is left to
            // request, so record nothing and email nobody.
            logger.info(
              `Activation request for client ${client_id} arrived after it was activated; nothing to do`,
            );
            return {
              success: true,
              message: "activation request successfully received",
              status: httpStatus.OK,
            };
          }
          await ClientModel(tenant).updateOne(
            { _id: clientDetails._id },
            { $inc: { "activationRequest.requestCount": 1 } },
          );
          logger.info(
            `Repeat activation request for client ${client_id} within the cooldown; no emails sent`,
          );
          return {
            success: true,
            message: "activation request successfully received",
            status: httpStatus.OK,
          };
        }
      }

      // Confirmation to the owner and notification to support (BCC to
      // REQUEST_ACCESS_EMAILS). requestNumber gives each newly opened request
      // its own email content, so the mailer's short-window deduplication
      // doesn't drop the emails of a request reopened soon after a decline.
      const hasAdminRecipients =
        constants.REQUEST_ACCESS_EMAILS || constants.SUPPORT_EMAIL;
      if (!hasAdminRecipients) {
        logger.warn(
          `No admin recipients configured for client activation request notification — client_id: ${client_id}`,
        );
      }
      // Only the support email waits for the requester's account details.
      const notifyAdmins = async () =>
        mailer.clientActivationRequestAdmin(
          {
            name,
            userEmail: email,
            email: constants.SUPPORT_EMAIL || null,
            tenant,
            client_id,
            clientName,
            requestNumber,
            signals: await getActivationSignals({ email, tenant }),
          },
          next,
        );
      const [userEmailResult, adminEmailResult] = await Promise.allSettled([
        mailer.clientActivationRequest(
          {
            name,
            email,
            tenant,
            client_id,
            clientName,
            requestNumber,
          },
          next,
        ),
        hasAdminRecipients ? notifyAdmins() : Promise.resolve(null),
      ]);
      const accepted = (result) =>
        result.status === "fulfilled" &&
        !!result.value &&
        result.value.success === true;
      if (hasAdminRecipients && !accepted(adminEmailResult)) {
        logger.error(
          `Failed to send admin client activation notification: ${
            adminEmailResult.status === "rejected"
              ? adminEmailResult.reason && adminEmailResult.reason.message
              : (adminEmailResult.value && adminEmailResult.value.message) ||
                "not accepted"
          }`,
        );
      }

      // If no notification was accepted, release the cooldown so a retry can
      // notify again. The request stays pending; only its claim time goes.
      if (
        claimedAt &&
        !accepted(userEmailResult) &&
        !accepted(adminEmailResult)
      ) {
        await ClientModel(tenant).updateOne(
          {
            _id: clientDetails._id,
            "activationRequest.requestedAt": claimedAt,
          },
          { $unset: { "activationRequest.requestedAt": "" } },
        );
      }

      if (userEmailResult.status === "rejected") {
        throw userEmailResult.reason;
      }
      const responseFromSendEmail = userEmailResult.value;

      if (responseFromSendEmail.success === true) {
        return {
          success: true,
          message: "activation request successfully received",
          status: responseFromSendEmail.status || "",
        };
      } else if (responseFromSendEmail.success === false) {
        logObject("responseFromSendEmail", responseFromSendEmail);
        return responseFromSendEmail;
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
  declineClientActivation: async (request, next) => {
    try {
      const { query, body, params } = request;
      const tenant = String(query.tenant).toLowerCase();
      const { client_id } = params;
      const reason =
        typeof body.reason === "string" && body.reason.trim() !== ""
          ? body.reason.trim()
          : null;

      const existing = await ClientModel(tenant)
        .findById(client_id)
        .select("isActive user_id name")
        .lean();
      if (!existing) {
        return {
          success: false,
          message: "Client not found",
          errors: { message: "Client not found" },
          status: httpStatus.NOT_FOUND,
        };
      }
      if (existing.isActive === true) {
        return {
          success: false,
          message: "Client is already active",
          errors: {
            message:
              "This client is active. Deactivate it instead of declining its activation request.",
          },
          status: httpStatus.CONFLICT,
        };
      }

      const update = {
        $set: {
          isActive: false,
          "activationRequest.status": "declined",
          "activationRequest.reviewedAt": new Date(),
        },
      };
      if (request.user && request.user._id) {
        update.$set["activationRequest.reviewedBy"] = request.user._id;
      }
      if (reason) {
        update.$set["activationRequest.declineReason"] = reason;
      } else {
        update.$unset = { "activationRequest.declineReason": "" };
      }

      const declined = await ClientModel(tenant).findOneAndUpdate(
        { _id: existing._id, isActive: { $ne: true } },
        update,
        { new: true, runValidators: true },
      );
      if (!declined) {
        return {
          success: false,
          message: "Client is already active",
          errors: {
            message:
              "This client was activated while the decline was in progress.",
          },
          status: httpStatus.CONFLICT,
        };
      }

      // Notifying the owner is best effort: the decline is already saved, so a
      // failed owner lookup or email must not turn it into an error.
      try {
        const owner = existing.user_id
          ? await UserModel(tenant)
              .findById(existing.user_id)
              .select("firstName lastName email")
              .lean()
          : null;
        if (owner && owner.email) {
          const name =
            owner.firstName && owner.firstName !== "Unknown"
              ? owner.firstName
              : owner.lastName && owner.lastName !== "Unknown"
                ? owner.lastName
                : "";
          const emailResponse = await mailer.clientActivationDeclined({
            name,
            email: owner.email,
            tenant,
            client_id: String(existing._id),
            clientName: existing.name || "",
            reason,
          });
          if (!emailResponse || emailResponse.success !== true) {
            logger.error(
              `Decline email for client ${client_id} was not sent: ${
                (emailResponse && emailResponse.message) || "unknown error"
              }`,
            );
          }
        } else {
          logger.warn(`No owner email for declined client ${client_id}`);
        }
      } catch (notifyError) {
        logger.error(
          `Decline notification for client ${client_id} failed: ${notifyError.message}`,
        );
      }

      return {
        success: true,
        message: "AirQo API client activation request declined",
        data: declined.toJSON(),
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
  deleteClient: async (request, next) => {
    try {
      const { query } = request;
      const { tenant } = query;
      const filter = generateFilter.clients(request, next);
      const responseFromDeleteClient = await ClientModel(
        tenant.toLowerCase(),
      ).remove({ filter }, next);
      return responseFromDeleteClient;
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
  listClients: async (request, next) => {
    try {
      const { tenant, limit, skip } = { ...request.query };
      const filter = generateFilter.clients(request, next);
      const responseFromListClient = await ClientModel(
        tenant.toLowerCase(),
      ).list({ skip, limit, filter }, next);
      return responseFromListClient;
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
  getClientById: async (request, next) => {
    try {
      const { client_id } = request.params;
      const { tenant } = request.query;

      if (!client_id) {
        return {
          success: false,
          message: "client_id parameter is required",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "client_id parameter is required" },
        };
      }

      let validObjectId;
      try {
        validObjectId = ObjectId(client_id);
      } catch (error) {
        return {
          success: false,
          message: "Invalid client_id format",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "client_id must be a valid ObjectId" },
        };
      }

      const filter = { _id: validObjectId };
      const responseFromListClient = await ClientModel(
        tenant.toLowerCase(),
      ).list({ skip: 0, limit: 1, filter }, next);

      if (responseFromListClient.success === true) {
        // Even if found, the list method might return empty array if no match
        if (
          !responseFromListClient.data ||
          responseFromListClient.data.length === 0
        ) {
          return {
            success: false,
            message: "Client not found",
            status: httpStatus.NOT_FOUND,
            errors: { message: `Client with ID ${client_id} not found` },
          };
        }

        return {
          success: true,
          message: "successfully retrieved the client details",
          status: httpStatus.OK,
          data: responseFromListClient.data, // This will be an array with one item
        };
      } else {
        return responseFromListClient;
      }
    } catch (error) {
      logger.error(
        `🐛🐛 Internal Server Error in getClientById: ${error.message}`,
      );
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
  createClient: async (request, next) => {
    try {
      const { body, query } = request;
      const { tenant, user_id } = { ...body, ...query };
      const client_secret = generateClientSecret(100);
      const userExists = await UserModel(tenant).exists({ _id: user_id });

      if (!userExists) {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: `User ${user_id} does not exist`,
          }),
        );
      }
      let modifiedBody = Object.assign({}, body);
      // New clients start inactive with no review state: only an admin can
      // activate one, through the activation flow.
      delete modifiedBody.isActive;
      delete modifiedBody.activationRequest;
      for (const key of Object.keys(modifiedBody)) {
        if (key.startsWith("activationRequest.") || key.startsWith("$")) {
          delete modifiedBody[key];
        }
      }
      modifiedBody.client_secret = client_secret;

      const responseFromCreateClient = await ClientModel(
        tenant.toLowerCase(),
      ).register(modifiedBody, next);

      // See updateClient: client IP addresses are scoped to this client and
      // are not copied into the global (admin-managed) WhitelistedIP list.
      // A newly created client is also inactive until an admin approves it,
      // and verify rejects tokens of inactive clients before any IP check.
      return responseFromCreateClient;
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
  updateClientSecret: async (request, next) => {
    try {
      const { tenant, client_id } = { ...request.query, ...request.params };
      const clientExists = await ClientModel(tenant).exists({ _id: client_id });
      if (!clientExists) {
        logger.error(`Client with ID ${client_id} not found`);
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: `Client with ID ${client_id} not found`,
          }),
        );
      }

      const client_secret = generateClientSecret(100);
      const updatedClient = await ClientModel(tenant)
        .findByIdAndUpdate(client_id, { client_secret }, { new: true })
        .exec();

      if (isEmpty(updatedClient)) {
        next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            { message: "unable to complete operation" },
          ),
        );
      } else {
        return {
          success: true,
          message: "Successful Operation",
          status: httpStatus.OK,
          data: updatedClient.client_secret,
          status: httpStatus.OK,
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
    }
  },
};

module.exports = client;
