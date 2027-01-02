const mongoose = require("mongoose");
const TransactionModel = require("@models/Transaction");
const UserModel = require("@models/User");
const ClientModel = require("@models/Client");
const AccessTokenModel = require("@models/AccessToken");
const { stringify, generateFilter } = require("@utils/common");
const httpStatus = require("http-status");
const moment = require("moment-timezone");
const constants = require("@config/constants");
const { TIER_SCOPE_MAP, TIER_RATE_LIMITS } = require("@config/tier-limits");
const log4js = require("log4js");
const isEmpty = require("is-empty");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- transactions-util`,
);
const opsLogger = log4js.getLogger("ops-alerts");
const { logObject, logText, HttpError } = require("@utils/shared");
const { paddleClient, isPaddleConfigured } = require("@config/paddle");
const {
  opsAlertDeduplicator,
} = require("@utils/common/ops-alert-dedup.util");

// Standard response returned by any function that calls Paddle when credentials
// are not configured. Lets the service start and all non-Paddle endpoints work.
const PADDLE_NOT_CONFIGURED = {
  success: false,
  message: "Payment provider not configured",
  errors: {
    message:
      "Paddle credentials have not been set up on this environment. " +
      "Contact the system administrator.",
  },
  status: httpStatus.SERVICE_UNAVAILABLE,
};

// Paddle answers "forbidden" when the API key in use has expired, lacks the
// permission for the requested operation, or belongs to another Paddle account.
// That is an environment configuration problem, not a server fault, so surface
// it as 503 with a clear message instead of a generic 500. Clients poll the
// status endpoint, so the ops alert is cooled down per operation.
const paddleForbiddenResponse = async (error, operation, tenant) => {
  if (!error || error.code !== "forbidden") return null;
  const hint =
    "check that PADDLE_API_KEY has not expired, has the required permissions " +
    "and belongs to the same Paddle account and environment " +
    `(${constants.PADDLE_ENVIRONMENT || "sandbox"}) as the subscription`;
  logger.warn(`Paddle rejected ${operation.detail} with "forbidden" — ${hint}`);
  const shouldAlert = await opsAlertDeduplicator.shouldAlert(
    `paddle-forbidden:${operation.name}`,
    { tenant },
  );
  if (shouldAlert) {
    opsLogger.error("PADDLE_REQUEST_FORBIDDEN", {
      environment: constants.ENVIRONMENT,
      operation: operation.detail,
      message: error.message,
      hint,
    });
  }
  return {
    success: false,
    message: "The payment provider rejected this request",
    errors: {
      message:
        "Subscription management is temporarily unavailable. " +
        "Please try again later or contact support.",
    },
    status: httpStatus.SERVICE_UNAVAILABLE,
  };
};

// Events that a later event about the same transaction replaces. Any other
// event about a recorded transaction is a repeat.
const REPLACEABLE_EVENTS = {
  "transaction.completed": [
    "transaction.created",
    "transaction.payment_failed",
  ],
  "transaction.payment_failed": ["transaction.created"],
};

/**
 * Determine subscription tier from a completed Paddle transaction.
 * Priority: known Paddle price ID > amount paid. The tier named at checkout
 * counts only for an event without a price.
 */
const resolveTierFromEvent = (eventData) => {
  // 1. The price that was paid, when it is one of the known Paddle price IDs
  const priceId = eventData?.items?.[0]?.price?.id;
  if (priceId) {
    if (
      constants.PADDLE_STANDARD_PRICE_ID &&
      priceId === constants.PADDLE_STANDARD_PRICE_ID
    )
      return "Standard";
    if (
      constants.PADDLE_PREMIUM_PRICE_ID &&
      priceId === constants.PADDLE_PREMIUM_PRICE_ID
    )
      return "Premium";
  }

  // 2. The tier named at checkout, when the event has no price
  const customTier = eventData?.customData?.tier;
  if (!priceId && customTier && TIER_SCOPE_MAP[customTier]) return customTier;

  // 3. The limits below are in USD
  if (eventData?.currency && eventData.currency !== "USD") return "Free";

  // Amount-based fallback — prefer eventData.total (already in major units
  //    after webhook normalization). Fall back to details.totals.total (raw
  //    smallest-unit string from the SDK) with an explicit ÷100 conversion.
  const normalizedTotal = parseFloat(eventData?.total);
  const rawDetailsTotal = parseFloat(eventData?.details?.totals?.total);
  const numericAmount = Number.isFinite(normalizedTotal)
    ? normalizedTotal
    : Number.isFinite(rawDetailsTotal)
      ? rawDetailsTotal / 100
      : 0;
  if (numericAmount >= 150) return "Premium"; // $150.00
  if (numericAmount >= 50) return "Standard"; // $50.00
  return "Free";
};

// Changes apply to the transaction named in the path. Other query values can
// only narrow the match.
const transactionFilter = (request, next) => {
  const filter = generateFilter.transactions(request, next);
  const id = request.params && request.params.id;
  // No filter means that the query was invalid and already answered.
  return filter && id ? { ...filter, _id: id } : filter;
};

const ACTIVE_STATUSES = ["active", "trialing"];
const hasEnded = ({ status }) => ["canceled", "cancelled"].includes(status);
const endsAfterThisPeriod = ({ scheduledChange }) =>
  Boolean(scheduledChange && scheduledChange.action === "cancel");

// What the user record stores about a subscription at Paddle.
const subscriptionFields = (subscription) => {
  const date =
    subscription.scheduledChange?.effectiveAt ||
    subscription.nextBilledAt ||
    subscription.currentBillingPeriod?.endsAt;
  return {
    subscriptionStatus: subscription.status,
    automaticRenewal:
      ACTIVE_STATUSES.includes(subscription.status) &&
      !endsAfterThisPeriod(subscription),
    ...(date && { nextBillingDate: new Date(date) }),
  };
};

// The sign-in token can be older than the payment that set the subscription,
// so read it from the database.
const findSubscriptionId = async (userId, tenant) => {
  const user = await UserModel(tenant)
    .findById(userId)
    .select("currentSubscriptionId")
    .lean();
  return (user && user.currentSubscriptionId) || null;
};

// No more charges after the period that is already paid. Paddle ends a
// subscription without a paid period at once.
const stopRenewal = async (subscriptionId) => {
  const subscription = await paddleClient.subscriptions.get(subscriptionId);
  if (hasEnded(subscription) || endsAfterThisPeriod(subscription)) {
    return subscription;
  }
  const result = await paddleClient.subscriptions.cancel(subscriptionId, {
    effectiveFrom: ACTIVE_STATUSES.includes(subscription.status)
      ? "next_billing_period"
      : "immediately",
  });
  return { ...subscription, ...result };
};

const transactions = {
  findSubscriptionId,

  /**
   * List transactions with flexible filtering
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  list: async (request, next) => {
    try {
      logText("We are in the transactions listing now");
      const {
        query: { tenant },
      } = request;

      // Generate filter based on request parameters
      const filter = generateFilter.transactions(request, next);
      const { limit, skip } = request.query;

      // Retrieve transactions
      const listResponse = await TransactionModel(tenant).list(
        {
          filter,
          limit: limit ? parseInt(limit) : 100,
          skip: skip ? parseInt(skip) : 0,
        },
        next,
      );
      logObject("listResponse", listResponse);

      return listResponse;
    } catch (error) {
      logger.error(`Transaction Listing Error: ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { details: error.message },
        ),
      );
    }
  },

  /**
   * Create a new transaction (typically from a webhook)
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  create: async (request, next) => {
    try {
      const { body, query } = request;
      const { tenant } = query;

      // Validate and process Paddle webhook data
      const paddleEventData = body;

      // Attempt to find or create associated user
      const userIdentification =
        await transactions.identifyUserFromTransaction(paddleEventData, tenant);

      // Payload has already been normalised in processWebhook (snake_case,
      // numeric total, uppercased currency). Read fields directly.
      const creationBody = {
        paddle_transaction_id: paddleEventData.id,
        paddle_event_type: paddleEventData.type,
        user_id: userIdentification.userId,
        paddle_customer_id: paddleEventData.customer_id,
        amount: paddleEventData.total,
        currency: paddleEventData.currency,
        status: transactions.mapTransactionStatus(paddleEventData.type),
        items: paddleEventData.items || [],
        metadata: paddleEventData,
      };

      // A payment can succeed after a failed attempt at the same transaction.
      // The record of the earlier event then becomes the completed payment.
      const replaceable = REPLACEABLE_EVENTS[paddleEventData.type];
      if (replaceable) {
        const updated = await TransactionModel(tenant).findOneAndUpdate(
          {
            paddle_transaction_id: paddleEventData.id,
            paddle_event_type: { $in: replaceable },
          },
          { $set: creationBody },
          { new: true },
        );
        if (updated) {
          return {
            success: true,
            data: updated,
            message: "Transaction recorded successfully",
            status: httpStatus.OK,
          };
        }
      }

      // Register transaction
      const responseFromRegisterTransaction = await TransactionModel(
        tenant,
      ).register(creationBody, next);

      // Fallback for the race where two deliveries of the same webhook reach
      // here concurrently, both passing the earlier existence check in
      // processWebhook. Match only the exact duplicate-key message that
      // TransactionModel.register() produces from a Mongo E11000 error (see
      // models/Transaction.js) — not any validation error that happens to
      // land on the paddle_transaction_id field (e.g. a missing/invalid id),
      // which must still surface as a real failure.
      if (
        responseFromRegisterTransaction.success === false &&
        responseFromRegisterTransaction.status === httpStatus.CONFLICT &&
        responseFromRegisterTransaction.errors?.paddle_transaction_id ===
          "paddle_transaction_id must be unique"
      ) {
        logger.info(
          `Duplicate webhook delivery for transaction ${paddleEventData.id} — already recorded, acknowledging`,
        );
        return {
          success: true,
          message: "Event already processed",
          status: httpStatus.OK,
        };
      }

      // Log the registration for debugging
      logObject(
        "Transaction Registration Response",
        responseFromRegisterTransaction,
      );

      // Trigger any post-transaction processing
      await transactions.processTransactionPostRegistration(
        responseFromRegisterTransaction.data,
      );

      return responseFromRegisterTransaction;
    } catch (error) {
      logger.error(`Transaction Creation Error: ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { details: error.message },
        ),
      );
    }
  },

  /**
   * Update an existing transaction
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  update: async (request, next) => {
    try {
      const {
        query: { tenant },
        body,
      } = request;

      const filter = transactionFilter(request, next);

      if (isEmpty(filter)) {
        return {
          success: false,
          message: "Unable to identify which transaction to update",
          errors: {
            message: "No unique identifier provided",
          },
          status: httpStatus.BAD_REQUEST,
        };
      }

      // Perform transaction modification
      const modifyResponse = await TransactionModel(tenant).modify(
        {
          filter,
          update: body,
        },
        next,
      );

      return modifyResponse;
    } catch (error) {
      logger.error(`Transaction Update Error: ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { details: error.message },
        ),
      );
    }
  },

  /**
   * Retrieve transaction statistics
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  getStats: async (request, next) => {
    try {
      const {
        query: { tenant, ...statsFilter },
      } = request;

      // Convert query parameters to filter
      const filter = { ...statsFilter };
      // An aggregation compares values as they are, so text from the query has
      // to be converted to the type that is stored.
      ["user_id", "donation_campaign_id"].forEach((key) => {
        if (/^[0-9a-f]{24}$/i.test(filter[key])) {
          filter[key] = mongoose.Types.ObjectId(filter[key]);
        }
      });
      if (filter.amount && !isNaN(filter.amount)) {
        filter.amount = Number(filter.amount);
      }

      // Retrieve transaction statistics
      const statsResponse = await TransactionModel(tenant).getStats(filter);

      if (!statsResponse.success) {
        return statsResponse;
      }

      return {
        success: true,
        data: statsResponse.data || {
          totalAmount: 0,
          totalTransactions: 0,
          uniqueUsers: [],
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Transaction Statistics Error: ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { details: error.message },
        ),
      );
    }
  },

  /**
   * Delete/Cancel a transaction (with caution)
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  delete: async (request, next) => {
    try {
      const {
        query: { tenant },
        body,
      } = request;

      const filter = transactionFilter(request, next);

      if (isEmpty(filter)) {
        return {
          success: false,
          message: "Unable to identify which transaction to delete",
          errors: {
            message: "No unique identifier provided",
          },
          status: httpStatus.BAD_REQUEST,
        };
      }

      // Soft delete or mark as cancelled based on business logic
      const modifyResponse = await TransactionModel(tenant).modify(
        {
          filter,
          update: {
            status: "cancelled",
            cancelledAt: new Date(),
          },
        },
        next,
      );

      return modifyResponse;
    } catch (error) {
      logger.error(`Transaction Deletion Error: ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { details: error.message },
        ),
      );
    }
  },

  /**
   * Map Paddle event types to transaction status
   */
  mapTransactionStatus: (eventType) => {
    const statusMap = {
      "transaction.completed": "completed",
      "transaction.payment_failed": "failed",
    };
    return statusMap[eventType] || "pending";
  },

  /**
   * Additional processing after transaction registration
   */
  processTransactionPostRegistration: async (transaction) => {
    // Optional post-registration logic
  },

  /**
   * Create a checkout session for a payment
   * @param {Object} sessionData - Checkout session configuration
   * @returns {Promise<Object>} Checkout session result
   */
  createCheckoutSession: async (request, sessionData) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    try {
      const user = request.user;
      const customerIdentification = sessionData.customer_id;
      logObject("user.email", user.email);
      logObject("user.firstName", user.firstName);
      logObject("user.lastName", user.lastName);

      // Shared helper — create or recover a Paddle customer by email.
      // Handles customer_already_exists by listing and returning the existing ID.
      const resolveOrCreateCustomer = async () => {
        try {
          const customer = await paddleClient.customers.create({
            email: user.email,
            name: user.firstName || user.lastName,
          });
          return customer.id;
        } catch (error) {
          if (error.code === "customer_already_exists") {
            // customers.list returns an async-iterable Collection; call
            // next() to fetch the first page before reading .data
            const collection = paddleClient.customers.list({
              email: [user.email],
            });
            await collection.next();
            const existingCustomer = collection.data[0];
            if (existingCustomer) {
              return existingCustomer.id;
            }
            logger.error(
              `Unable to retrieve existing Paddle customer for email: ${user.email}`,
            );
            throw error;
          }
          logger.error(
            `Unable to generate the transaction client on Paddle -- ${stringify(
              error,
            )}`,
          );
          throw error;
        }
      };

      const tenant = (request.query && request.query.tenant) || "airqo";

      if (!customerIdentification) {
        if (user.paddle_customer_id) {
          // Reuse the cached Paddle customer ID — no API call needed
          sessionData.customer_id = user.paddle_customer_id;
        } else {
          const resolvedCustomerId = await resolveOrCreateCustomer();
          sessionData.customer_id = resolvedCustomerId;
          // Persist the customer ID so future checkouts skip this lookup
          UserModel(tenant)
            .findByIdAndUpdate(
              user._id,
              { $set: { paddle_customer_id: resolvedCustomerId } },
              { new: false },
            )
            .catch((err) =>
              logger.error(
                `Non-critical: failed to persist paddle_customer_id for user ${user._id}: ${err.message}`,
              ),
            );
        }
      }

      // Ensure required fields are present
      if (
        !sessionData.settings?.success_url ||
        !sessionData.settings?.cancel_url
      ) {
        throw new Error("success_url and cancel_url are required in settings");
      }

      if (!sessionData.items || !sessionData.items.length) {
        throw new Error("items array with at least one item is required");
      }

      // Strip internal-only `settings` key — Paddle's transactions.create API
      // does not accept it (it is a Paddle.js client-side concept only).
      // Redirect URLs are configured in the Paddle dashboard.
      const { settings: _settings, ...paddlePayload } = sessionData;
      let checkoutSession;
      try {
        checkoutSession = await paddleClient.transactions.create(paddlePayload);
      } catch (txnError) {
        // Stale cached paddle_customer_id — customer was deleted or belongs to
        // a different sandbox. Use detail (structured) to confirm this specific
        // customer ID is the one Paddle cannot find, then resolve a fresh one.
        const isStaleCustomer =
          paddlePayload.customer_id &&
          txnError.detail &&
          txnError.detail.includes(paddlePayload.customer_id);
        if (isStaleCustomer) {
          UserModel(tenant)
            .findByIdAndUpdate(user._id, { $unset: { paddle_customer_id: "" } })
            .catch((err) =>
              logger.error(
                `Non-critical: failed to clear stale paddle_customer_id for user ${user._id}: ${err.message}`,
              ),
            );
          const freshCustomerId = await resolveOrCreateCustomer();
          paddlePayload.customer_id = freshCustomerId;
          UserModel(tenant)
            .findByIdAndUpdate(
              user._id,
              { $set: { paddle_customer_id: freshCustomerId } },
              { new: false },
            )
            .catch((err) =>
              logger.error(
                `Non-critical: failed to persist fresh paddle_customer_id for user ${user._id}: ${err.message}`,
              ),
            );
          checkoutSession =
            await paddleClient.transactions.create(paddlePayload);
        } else {
          throw txnError;
        }
      }
      return {
        success: true,
        data: {
          id: checkoutSession.id,
          url: checkoutSession.checkout?.url,
        },
        status: httpStatus.CREATED,
      };
    } catch (error) {
      logger.error(
        "Checkout session creation failed",
        stringify({
          message: error.message,
          type: error.type,
          code: error.code,
          detail: error.detail,
        }),
      );
      return {
        success: false,
        message: "Failed to create payment session",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Create a dynamic price for flexible amount donations
   * @param {number} amount - Payment amount
   * @param {string} currency - Currency code
   * @returns {Promise<string>} Price ID
   */
  getDynamicPriceId: async (amount, currency) => {
    if (!isPaddleConfigured) throw new Error("Payment provider not configured");
    try {
      const price = await paddleClient.prices.create({
        product_id: constants.PADDLE_PRODUCT_ID,
        currency,
        unit_price: amount,
      });
      return price.id;
    } catch (error) {
      logger.error("Failed to create dynamic price", error);
      throw new Error("Could not generate price");
    }
  },

  performAdditionalBusinessLogic: async (transactionMetadata) => {
    try {
      const { user_id, full_event_data, is_new_user } = transactionMetadata;
      if (!user_id) return;

      const defaultTenant = constants.DEFAULT_TENANT || "airqo";

      // Determine which tier this payment corresponds to
      const tier = resolveTierFromEvent(full_event_data);
      const grantedScopes = TIER_SCOPE_MAP[tier] || TIER_SCOPE_MAP.Free;
      const rateLimits = TIER_RATE_LIMITS[tier] || TIER_RATE_LIMITS.Free;

      // 1. Update User subscription tier, rate limits, and subscription linkage.
      //    currentSubscriptionId is required by getSubscriptionStatus to query
      //    Paddle for live status; set it here from the webhook event so the
      //    field is populated after the first successful transaction.
      await UserModel(defaultTenant).findByIdAndUpdate(
        user_id,
        {
          $set: {
            subscriptionTier: tier,
            apiRateLimits: rateLimits,
            ...(full_event_data.subscriptionId && {
              currentSubscriptionId: full_event_data.subscriptionId,
              subscriptionStatus: "active",
            }),
            ...(is_new_user && { first_transaction_completed_at: new Date() }),
          },
        },
        { new: false },
      );

      // 2. Update all active AccessTokens for this user.
      //    AccessToken.client_id references Client._id (not User._id), so we
      //    must first resolve the user's client IDs before updating tokens.
      const userClients = await ClientModel(defaultTenant)
        .find({ user_id }, { _id: 1 })
        .lean();
      if (userClients.length > 0) {
        const clientIds = userClients.map((c) => c._id);
        await AccessTokenModel(defaultTenant).updateMany(
          { client_id: { $in: clientIds } },
          { $set: { tier, scopes: grantedScopes } },
        );
      }

      logger.info(
        `Subscription upgraded: user=${user_id} tier=${tier} scopes=${grantedScopes.length}`,
      );
    } catch (error) {
      logger.error(`performAdditionalBusinessLogic failed: ${error.message}`);
      // Non-fatal — transaction is already recorded; log and continue
    }
  },

  sendTransactionCompletionNotification: async (_transactionMetadata) => {
    // Email notification not yet implemented.
  },
  notifyAdminOfTransactionError: async (
    error,
    eventData,
    tenant,
    alertType = "TRANSACTION_COMPLETION_FAILED",
  ) => {
    const transactionId = eventData?.id;

    // A transaction that keeps failing to register (for a reason other than
    // "already exists") has no persisted row for processWebhook's existence
    // check to short-circuit on, so Paddle's ~20-25min webhook redelivery
    // would otherwise re-fire this alert unchanged for hours. Cool down
    // repeat alerts for the same transaction instead of paging on every retry.
    // Key on alertType too, so a declined payment's cooldown can't silence a
    // later completion failure for the same transaction.
    const shouldAlert = transactionId
      ? await opsAlertDeduplicator.shouldAlert(
          `transaction-error:${alertType}:${transactionId}`,
          { tenant },
        )
      : true;
    if (!shouldAlert) return;

    // Staging (Paddle sandbox) and production alert into the same Slack
    // channel, so tag the environment to tell them apart.
    opsLogger.error(alertType, {
      environment: constants.ENVIRONMENT,
      message: error.message,
      transactionId,
    });
  },
  handleFailedTransaction: async (eventData, tenant) => {
    try {
      logObject("Failed Transaction Event", eventData);

      if (!eventData || !eventData.id || !eventData.customer_id) {
        logger.warn(
          "Invalid transaction data received for payment_failed event",
        );
        return;
      }

      logger.warn(`Payment failed for transaction: ${eventData.id}`, {
        customerId: eventData.customer_id,
        amount: eventData.total,
        currency: eventData.currency,
      });

      await transactions.notifyAdminOfTransactionError(
        new Error(`Payment failed for transaction ${eventData.id}`),
        eventData,
        tenant,
        "TRANSACTION_PAYMENT_FAILED",
      );
    } catch (error) {
      logger.error("Failed transaction processing error", {
        errorMessage: error.message,
        transactionId: eventData?.id,
        stack: error.stack,
      });
    }
  },

  handleCompletedTransaction: async (eventData, tenant) => {
    try {
      // Log the incoming event data for debugging
      logObject("Completed Transaction Event", eventData);

      // Validate essential transaction data
      if (!eventData || !eventData.id || !eventData.customer_id) {
        logger.warn("Invalid transaction data received");
        return;
      }

      // Attempt to identify or create user associated with the transaction
      const userIdentification =
        await transactions.identifyUserFromTransaction(eventData, tenant);

      // Prepare detailed transaction metadata
      const transactionMetadata = {
        paddle_transaction_id: eventData.id,
        paddle_event_type: "transaction.completed",
        user_id: userIdentification.userId,
        paddle_customer_id: eventData.customer_id,
        amount: eventData.total,
        currency: eventData.currency,
        status: "completed",
        items: eventData.items || [],
        full_event_data: eventData,
        processed_at: new Date(),
        is_new_user: userIdentification.isNewUser,
      };

      // Optional: Additional business logic
      await transactions.performAdditionalBusinessLogic(transactionMetadata);

      // Log the transaction
      logger.info(`Transaction completed: ${eventData.id}`);

      // Optional: Send notification or trigger follow-up actions
      await transactions.sendTransactionCompletionNotification(
        transactionMetadata,
      );
    } catch (error) {
      // Comprehensive error handling
      logger.error("Transaction completion processing failed", {
        errorMessage: error.message,
        transactionId: eventData?.id,
        stack: error.stack,
      });

      // You might want to implement retry logic or send an alert
      await transactions.notifyAdminOfTransactionError(error, eventData, tenant);
    }
  },

  handleSubscriptionUpdated: async (subscriptionData, tenant) => {
    const resolvedTenant = tenant || constants.DEFAULT_TENANT || "airqo";
    try {
      const customerId = subscriptionData.customerId || subscriptionData.customer_id;
      if (!customerId) return;

      const user = await UserModel(resolvedTenant)
        .findOne({ paddle_customer_id: customerId })
        .select("_id subscriptionTier currentSubscriptionId")
        .lean();
      if (!user) return;

      if (hasEnded(subscriptionData)) {
        await transactions.endSubscription(
          user._id,
          subscriptionData.id,
          resolvedTenant,
        );
        return;
      }
      // Also covers changes made at Paddle, such as a cancellation there.
      if (
        subscriptionData.id &&
        subscriptionData.id === user.currentSubscriptionId
      ) {
        await UserModel(resolvedTenant).findByIdAndUpdate(user._id, {
          $set: subscriptionFields(subscriptionData),
        });
      }
      if (subscriptionData.status !== "active") return;

      const newPriceId = subscriptionData.items?.[0]?.price?.id;
      if (!newPriceId) return;

      // Reverse map: price ID → tier
      const PRICE_TIER_MAP = {
        [constants.PADDLE_STANDARD_PRICE_ID]: "Standard",
        [constants.PADDLE_PREMIUM_PRICE_ID]: "Premium",
      };
      const newTier = PRICE_TIER_MAP[newPriceId];
      if (!newTier || newTier === user.subscriptionTier) return;
      // A downgrade starts with the payment for the next period. The user has
      // paid for the current one.
      if (newTier === "Standard" && user.subscriptionTier === "Premium") return;

      const rateLimits = TIER_RATE_LIMITS[newTier] || TIER_RATE_LIMITS.Free;
      const grantedScopes = TIER_SCOPE_MAP[newTier] || TIER_SCOPE_MAP.Free;

      await UserModel(resolvedTenant).findByIdAndUpdate(user._id, {
        $set: { subscriptionTier: newTier, apiRateLimits: rateLimits },
      });

      const userClients = await ClientModel(resolvedTenant)
        .find({ user_id: user._id }, { _id: 1 })
        .lean();
      if (userClients.length > 0) {
        const clientIds = userClients.map((c) => c._id);
        await AccessTokenModel(resolvedTenant).updateMany(
          { client_id: { $in: clientIds } },
          { $set: { tier: newTier, scopes: grantedScopes } },
        );
      }

      logger.info(
        `Subscription tier reconciled for user ${user._id}: ${user.subscriptionTier} → ${newTier}`,
      );
    } catch (error) {
      logger.error(`handleSubscriptionUpdated error --- ${stringify(error)}`);
    }
  },

  /**
   * Process Paddle webhook
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   * @returns {Promise<Object>} Webhook processing result
   */
  processWebhook: async (request, next) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    try {
      const signature = request.headers["paddle-signature"];
      const { body, query } = request;
      const { tenant } = query;
      const bodyString = Buffer.isBuffer(body) ? body.toString("utf8") : body;

      // Verify webhook authenticity — SDK signature: unmarshal(body, secretKey, signature)
      const event = await paddleClient.webhooks.unmarshal(
        bodyString,
        constants.PADDLE_WEBHOOK_SECRET,
        signature,
      );

      // Normalise SDK camelCase fields to snake_case once so all downstream
      // callers (handlers, identifyUserFromTransaction, create) use consistent
      // field names without each needing its own camelCase fallback.
      // SDK exposes eventType (camelCase), not type.
      const normalizedTransaction = {
        ...event.data,
        type: event.eventType,
        customer_id: event.data.customerId || event.data.customer_id,
        currency: (
          event.data.currencyCode ||
          event.data.currency ||
          "USD"
        ).toUpperCase(),
        // Divide by 100: payment provider returns amounts in the smallest
        // currency unit (cents for USD). Store and return in major units ($).
        total: parseFloat(
          event.data.details?.totals?.total || event.data.total,
        ) / 100,
      };

      // Paddle redelivers a webhook until it receives a 2xx response. If this
      // transaction was already recorded by an earlier delivery, acknowledge
      // it immediately — before running any handler — so retries don't
      // re-trigger business logic (tier/scope updates) or duplicate
      // ops-alerts (e.g. repeated "payment failed" notifications).
      // A completed payment isn't a repeat of an earlier failed attempt.
      if (
        (event.eventType === "transaction.completed" ||
          event.eventType === "transaction.payment_failed") &&
        normalizedTransaction.id
      ) {
        const alreadyRecorded = await TransactionModel(tenant).exists({
          paddle_transaction_id: normalizedTransaction.id,
          paddle_event_type: { $nin: REPLACEABLE_EVENTS[event.eventType] },
        });
        if (alreadyRecorded) {
          logger.info(
            `Duplicate webhook delivery for transaction ${normalizedTransaction.id} — already recorded, acknowledging`,
          );
          return {
            success: true,
            message: "Event already processed",
            status: httpStatus.OK,
          };
        }
      }

      // Non-transaction events are acknowledged and returned early so
      // transactions.create is never reached for them.
      switch (event.eventType) {
        case "transaction.completed":
          await transactions.handleCompletedTransaction(
            normalizedTransaction,
            tenant,
          );
          break;
        case "transaction.payment_failed":
          await transactions.handleFailedTransaction(
            normalizedTransaction,
            tenant,
          );
          break;
        case "subscription.canceled":
        case "subscription.updated":
          await transactions.handleSubscriptionUpdated(event.data, tenant);
          return { success: true, message: "Event received", status: httpStatus.OK };
        default:
          logger.info(`Paddle webhook event ${event.eventType} received but not handled`);
          return { success: true, message: "Event received", status: httpStatus.OK };
      }

      return await transactions.create(
        { body: normalizedTransaction, query: { tenant } },
        next,
      );
    } catch (error) {
      logger.warn("webhook-debug", {
        environment: constants.ENVIRONMENT,
        bodyType: Buffer.isBuffer(request.body) ? "Buffer" : typeof request.body,
        bodyLength: Buffer.isBuffer(request.body)
          ? request.body.length
          : String(request.body).length,
        signaturePresent: !!request.headers["paddle-signature"],
        signatureLength: request.headers["paddle-signature"]
          ? request.headers["paddle-signature"].length
          : 0,
        secretConfigured: Boolean(constants.PADDLE_WEBHOOK_SECRET),
        errorMessage: error.message,
      });
      logger.warn("Webhook processing failed", error);
      // The one Slack alert for this failure. It holds nothing that varies per
      // request, so repeats are counted instead of posted.
      opsLogger.error("PADDLE_WEBHOOK_FAILED", {
        environment: constants.ENVIRONMENT,
        message: error.message,
      });
      return {
        success: false,
        message: "Invalid webhook",
        errors: { message: error.message },
        status: httpStatus.BAD_REQUEST,
      };
    }
  },

  /**
   * Attempt to identify user from transaction data
   * @param {Object} transactionData - Paddle transaction data
   * @param {string} [tenant] - Tenant identifier; defaults to constants.DEFAULT_TENANT or "airqo"
   * @returns {Promise<Object>} User identification result
   */
  identifyUserFromTransaction: async (transactionData, tenant) => {
    const resolvedTenant = tenant || constants.DEFAULT_TENANT || "airqo";
    try {
      const existingUser = await UserModel(resolvedTenant).findOne({
        paddle_customer_id: transactionData.customer_id,
      });

      if (existingUser) {
        return {
          userId: existingUser._id,
          isNewUser: false,
        };
      }

      const newUser = await UserModel(resolvedTenant).create({
        paddle_customer_id: transactionData.customer_id,
        email: transactionData.email || null,
        name: transactionData.customer_name || null,
      });

      return {
        userId: newUser._id,
        isNewUser: true,
      };
    } catch (error) {
      logger.error("User identification failed", error);
      throw new Error("Could not identify or create user");
    }
  },

  /**
   * Create or manage a subscription transaction
   * @param {Object} request - Express request object
   * @param {Object} subscriptionData - Subscription details
   */
  createSubscriptionTransaction: async (request, subscriptionData) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    try {
      const user = request.user;

      // Ensure customer exists in Paddle
      let customerId = subscriptionData.customerId;
      if (!customerId) {
        const savedUser = await UserModel("airqo")
          .findById(user._id)
          .select("paddle_customer_id")
          .lean();
        customerId = savedUser && savedUser.paddle_customer_id;
      }
      if (!customerId) {
        try {
          const customer = await paddleClient.customers.create({
            email: user.email,
            name: user.firstName || user.lastName,
          });
          customerId = customer.id;
          // The payment event finds the user by this id.
          await UserModel("airqo").findByIdAndUpdate(user._id, {
            $set: { paddle_customer_id: customerId },
          });
        } catch (error) {
          logger.error(
            `Unable to generate Paddle customer -- ${stringify(error)}`,
          );
          return {
            success: false,
            message: "Failed to create Paddle customer",
            errors: { message: error.message },
            status: httpStatus.BAD_REQUEST,
          };
        }
      }

      // Prepare subscription transaction data
      const transactionData = {
        customerId: customerId,
        items: subscriptionData.items || [],
        currency: subscriptionData.currency || "USD",
        description: subscriptionData.description || "Subscription Transaction",
      };

      // Create transaction
      const subscriptionTransaction =
        await paddleClient.transactions.create(transactionData);

      // Nothing is paid yet. The payment event from Paddle completes this
      // record and gives the user the plan.
      const transactionRecord = await TransactionModel("airqo").register({
        paddle_transaction_id: subscriptionTransaction.id,
        paddle_event_type: "transaction.created",
        user_id: user._id,
        paddle_customer_id: customerId,
        amount: (parseFloat(subscriptionTransaction.details?.totals?.total) || 0) / 100,
        currency: transactionData.currency,
        status: "pending",
        payment_method: subscriptionTransaction.paymentMethod,
        items: transactionData.items,
        metadata: {
          originalTransactionData: subscriptionTransaction,
          subscriptionDetails: subscriptionData,
        },
      });

      return {
        success: true,
        data: {
          transactionId: subscriptionTransaction.id,
          localTransactionId: transactionRecord.data._id,
          status: "pending",
          checkoutUrl: subscriptionTransaction.checkout?.url || null,
        },
        status: httpStatus.CREATED,
      };
    } catch (error) {
      logger.error("Subscription transaction creation failed", error);
      return {
        success: false,
        message: "Failed to create subscription transaction",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Move a user to the Free tier after their subscription has ended.
   * Does nothing when the user has a newer subscription.
   * @returns {Promise<Boolean>} Whether the user was moved
   */
  endSubscription: async (userId, subscriptionId, tenant) => {
    const user = await UserModel(tenant).findOneAndUpdate(
      { _id: userId, currentSubscriptionId: subscriptionId },
      {
        $set: {
          subscriptionStatus: "cancelled",
          subscriptionCancelledAt: new Date(),
          subscriptionTier: "Free",
          apiRateLimits: TIER_RATE_LIMITS.Free,
          currentSubscriptionId: null,
          nextBillingDate: null,
          automaticRenewal: false,
        },
      },
    );
    if (!user) return false;

    try {
      const userClients = await ClientModel(tenant)
        .find({ user_id: userId }, { _id: 1 })
        .lean();
      if (userClients.length > 0) {
        await AccessTokenModel(tenant).updateMany(
          { client_id: { $in: userClients.map((c) => c._id) } },
          { $set: { tier: "Free", scopes: TIER_SCOPE_MAP.Free } },
        );
      }
    } catch (error) {
      // Non-fatal: the end of the subscription is already recorded
      logger.error(
        `Non-critical: token downgrade after the subscription ended failed for user ${userId}: ${error.message}`,
      );
    }
    logger.info(`Subscription ended and tier reset to Free: user=${userId}`);
    return true;
  },

  /**
   * Cancel a user's subscription
   * @param {String} subscriptionId - Paddle subscription ID
   * @param {Object} user - User object
   */
  cancelSubscription: async (subscriptionId, user) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    try {
      const subscription = await stopRenewal(subscriptionId);

      if (hasEnded(subscription)) {
        await transactions.endSubscription(user._id, subscriptionId, "airqo");
        return {
          success: true,
          message: "Subscription cancelled successfully",
          data: subscription,
          status: httpStatus.OK,
        };
      }

      // The user keeps the plan for the period that is already paid. It ends
      // when Paddle reports the end of the subscription.
      const fields = {
        ...subscriptionFields(subscription),
        automaticRenewal: false,
      };
      await UserModel("airqo").findByIdAndUpdate(user._id, {
        $set: { ...fields, subscriptionCancelledAt: new Date() },
      });

      return {
        success: true,
        message: fields.nextBillingDate
          ? `Subscription cancelled. Your plan stays available until ${moment(
              fields.nextBillingDate,
            )
              .utc()
              .format("D MMMM YYYY")}`
          : "Subscription cancelled. Your plan stays available until the end of the period you have paid for",
        data: subscription,
        status: httpStatus.OK,
      };
    } catch (error) {
      if (error.code === "subscription_locked_pending_changes") {
        logger.warn(
          `Cancellation blocked by pending scheduled change: user=${user._id} subscription=${subscriptionId}`,
        );
        return {
          success: false,
          message:
            "You have a scheduled plan change pending. It will take effect on your next billing date, after which you can cancel.",
          errors: { message: error.message },
          status: httpStatus.BAD_REQUEST,
        };
      }

      logger.error("Subscription cancellation failed", error);
      return {
        success: false,
        message: "Failed to cancel subscription",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Manually renew a user's subscription
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  manualSubscriptionRenewal: async (request, next) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    try {
      const { tenant } = request.query;
      const userId = request.user._id;
      const subscriptionId = await findSubscriptionId(userId, tenant);

      if (!subscriptionId) {
        return {
          success: false,
          message: "No active subscription found to renew",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "User has no subscription ID" },
        };
      }

      // Paddle charges for the renewal and reports the payment through the
      // webhook. Only the real status is stored here, never a payment.
      const subscription = await paddleClient.subscriptions.get(subscriptionId);
      const { status } = subscription;
      const isActive = ACTIVE_STATUSES.includes(status);
      const endsAt = subscription.currentBillingPeriod?.endsAt;
      const newExpiryDate = endsAt ? new Date(endsAt) : null;

      if (hasEnded(subscription)) {
        await transactions.endSubscription(userId, subscriptionId, tenant);
      } else {
        await UserModel(tenant).findByIdAndUpdate(userId, {
          $set: {
            ...subscriptionFields(subscription),
            lastSubscriptionCheck: new Date(),
          },
        });
      }

      const messages = {
        past_due:
          "A payment is due. Update the payment details to renew the subscription",
        paused: "The subscription is paused and will not renew",
        canceled: "The subscription has ended. Start a new checkout to subscribe",
      };

      return {
        success: true,
        message: isActive
          ? endsAfterThisPeriod(subscription)
            ? "The subscription is active but will not renew. Turn automatic renewal back on to keep it"
            : "The subscription is active and renews automatically"
          : messages[status] || "The subscription has not been renewed",
        data: {
          newExpiryDate,
          transactionId: null,
          subscriptionStatus: status,
          paymentRequired: status === "past_due",
          updatePaymentUrl:
            (status === "past_due" &&
              subscription.managementUrls?.updatePaymentMethod) ||
            null,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Manual renewal error: ${error.message}`);
      return {
        success: false,
        message: "Failed to renew subscription",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Get detailed transaction history with date/status filtering
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  getTransactionHistory: async (request, next) => {
    try {
      const {
        query: { tenant, start_date, end_date, status, limit, skip },
      } = request;

      if (!request.user || !request.user._id) {
        return {
          success: false,
          message: "Unauthorized",
          status: httpStatus.UNAUTHORIZED,
          errors: { message: "Valid user session is required" },
        };
      }

      const filter = { user_id: request.user._id };

      if (start_date || end_date) {
        filter.createdAt = {};
        if (start_date) {
          const sd = new Date(start_date);
          if (isNaN(sd.getTime())) {
            return {
              success: false,
              message: "Invalid start_date value",
              status: httpStatus.BAD_REQUEST,
              errors: {
                message: `start_date '${start_date}' is not a valid date`,
              },
            };
          }
          filter.createdAt.$gte = sd;
        }
        if (end_date) {
          const ed = new Date(end_date);
          if (isNaN(ed.getTime())) {
            return {
              success: false,
              message: "Invalid end_date value",
              status: httpStatus.BAD_REQUEST,
              errors: { message: `end_date '${end_date}' is not a valid date` },
            };
          }
          ed.setHours(23, 59, 59, 999); // include the full end date
          filter.createdAt.$lte = ed;
        }
      }

      if (status) {
        filter.status = status;
      }

      const listResponse = await TransactionModel(tenant).list(
        {
          filter,
          limit: limit ? parseInt(limit) : 100,
          skip: skip ? parseInt(skip) : 0,
        },
        next,
      );

      if (!listResponse.success) {
        return listResponse;
      }

      const transactions = listResponse.data || [];

      const summary = transactions.reduce(
        (acc, txn) => {
          acc.total_amount += txn.amount || 0;
          acc.transaction_count += 1;
          return acc;
        },
        { total_amount: 0, transaction_count: 0 },
      );

      return {
        success: true,
        data: {
          transactions,
          summary,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Transaction history error: ${error.message}`);
      return {
        success: false,
        message: "Failed to retrieve transaction history",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Generate a financial report for a date range
   * @param {Object} request - Express request object
   * @param {Function} next - Error handling middleware
   */
  generateFinancialReport: async (request, next) => {
    try {
      const {
        query: { tenant, start_date, end_date },
      } = request;

      const filter = { status: "completed" };
      const period = { start: null, end: null };

      if (start_date) {
        const sd = new Date(start_date);
        if (isNaN(sd.getTime())) {
          return {
            success: false,
            message: "Invalid start_date value",
            status: httpStatus.BAD_REQUEST,
            errors: {
              message: `start_date '${start_date}' is not a valid date`,
            },
          };
        }
        filter.createdAt = filter.createdAt || {};
        filter.createdAt.$gte = sd;
        period.start = sd.toISOString();
      }
      if (end_date) {
        const ed = new Date(end_date);
        if (isNaN(ed.getTime())) {
          return {
            success: false,
            message: "Invalid end_date value",
            status: httpStatus.BAD_REQUEST,
            errors: { message: `end_date '${end_date}' is not a valid date` },
          };
        }
        ed.setHours(23, 59, 59, 999); // include the full end date
        filter.createdAt = filter.createdAt || {};
        filter.createdAt.$lte = ed;
        period.end = ed.toISOString();
      }

      if (!period.start) period.start = new Date(0).toISOString();
      if (!period.end) period.end = new Date().toISOString();

      const statsResponse = await TransactionModel(tenant).getStats(filter);

      if (!statsResponse.success) {
        return statsResponse;
      }

      const stats = statsResponse.data || {
        totalAmount: 0,
        totalTransactions: 0,
      };

      return {
        success: true,
        data: {
          total_revenue: stats.totalAmount,
          transaction_count: stats.totalTransactions,
          average_transaction_value: stats.averageTransactionAmount || 0,
          period,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      logger.error(`Financial report generation error: ${error.message}`);
      return {
        success: false,
        message: "Failed to generate financial report",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Enable automatic subscription renewal for a user
   * @param {Object} request - Express request object
   * @param {Object} renewalOptions - Options for automatic renewal
   * @returns {Promise<Object>} Result of automatic renewal setup
   */
  optInForAutomaticRenewal: async (request, renewalOptions = {}) => {
    const user = request.user;
    try {
      const subscriptionId = await findSubscriptionId(user._id, "airqo");

      if (!subscriptionId) {
        return {
          success: false,
          message: "No active subscription found",
          status: httpStatus.BAD_REQUEST,
        };
      }
      if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;

      // Paddle renews a subscription unless it is set to end, so turning
      // renewal on only has to withdraw that.
      let subscription = await paddleClient.subscriptions.get(subscriptionId);
      if (hasEnded(subscription)) {
        await transactions.endSubscription(user._id, subscriptionId, "airqo");
        return {
          success: false,
          message:
            "The subscription has ended. Start a new checkout to subscribe",
          status: httpStatus.BAD_REQUEST,
        };
      }
      if (endsAfterThisPeriod(subscription)) {
        await paddleClient.subscriptions.update(subscriptionId, {
          scheduledChange: null,
        });
        subscription = { ...subscription, scheduledChange: null };
      }

      // Default renewal options if not provided
      const defaultRenewalOptions = {
        billingCycle: "monthly",
        currency: "USD",
        priceId: constants.PADDLE_DEFAULT_SUBSCRIPTION_PRICE_ID,
      };

      const finalRenewalOptions = {
        ...defaultRenewalOptions,
        ...renewalOptions,
      };

      // Update user record with automatic renewal details
      const updatedUser = await UserModel("airqo").findByIdAndUpdate(
        user._id,
        {
          $set: {
            ...subscriptionFields(subscription),
            automaticRenewal: true,
            currentPlanDetails: {
              priceId: finalRenewalOptions.priceId,
              currency: finalRenewalOptions.currency,
              billingCycle: finalRenewalOptions.billingCycle,
            },
          },
        },
        { new: true }, // Return the updated document
      );

      return {
        success: true,
        message: "Automatic renewal enabled successfully",
        data: {
          automaticRenewal: updatedUser.automaticRenewal,
          nextBillingDate: updatedUser.nextBillingDate,
          billingCycle: updatedUser.currentPlanDetails.billingCycle,
        },
        status: httpStatus.OK,
      };
    } catch (error) {
      const forbidden = await paddleForbiddenResponse(
        error,
        { name: "subscriptions.update", detail: `enabling automatic renewal for user ${user._id}` },
        "airqo",
      );
      if (forbidden) return forbidden;
      logger.error("Automatic renewal setup failed", error);
      return {
        success: false,
        message: "Failed to set up automatic renewal",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  /**
   * Disable automatic renewal for a user's subscription.
   * Updates the user record only — no Paddle subscription update is required
   * because we simply stop scheduling renewals rather than cancelling the plan.
   * @param {Object} request - Express request object (user populated by auth middleware)
   * @returns {Promise<Object>}
   */
  getSubscriptionStatus: async (request) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    let freshUser;
    const tenant =
      (request.query && request.query.tenant) ||
      constants.DEFAULT_TENANT ||
      "airqo";
    try {
      // Re-fetch from DB: request.user is decoded from the JWT and may predate
      // the webhook that wrote currentSubscriptionId onto the user document.
      freshUser = await UserModel(tenant)
        .findById(request.user._id)
        .select("currentSubscriptionId subscriptionStatus")
        .lean();

      if (!freshUser || !freshUser.currentSubscriptionId) {
        return {
          success: false,
          message: "No active subscription found",
          status: httpStatus.OK,
          data: { subscribed: false, subscriptionStatus: "none" },
        };
      }

      const subscriptionStatus = await paddleClient.subscriptions.get(
        freshUser.currentSubscriptionId,
      );

      const ended = hasEnded(subscriptionStatus);
      const fields = subscriptionFields(subscriptionStatus);
      if (ended) {
        await transactions.endSubscription(
          request.user._id,
          freshUser.currentSubscriptionId,
          tenant,
        );
      } else {
        await UserModel(tenant).findByIdAndUpdate(request.user._id, {
          $set: { ...fields, lastSubscriptionCheck: new Date() },
        });
      }

      return {
        success: true,
        message: "Subscription status retrieved successfully",
        status: httpStatus.OK,
        data: {
          subscriptionStatus: subscriptionStatus.status,
          subscribed: !ended,
          lastChecked: new Date(),
          automaticRenewal: fields.automaticRenewal,
          nextBillingDate: (!ended && fields.nextBillingDate) || null,
          subscriptionId: freshUser.currentSubscriptionId,
        },
      };
    } catch (error) {
      const forbidden = await paddleForbiddenResponse(
        error,
        {
          name: "subscriptions.get",
          detail: `subscriptions.get for user ${request.user._id}, subscriptionId ${freshUser && freshUser.currentSubscriptionId}`,
        },
        tenant,
      );
      if (forbidden) return forbidden;
      logger.error(
        `getSubscriptionStatus error for user ${request.user._id}, subscriptionId ${freshUser && freshUser.currentSubscriptionId} --- ${stringify(error)}`,
      );
      return {
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: error.message },
      };
    }
  },

  changeSubscriptionTier: async (request, next) => {
    if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;
    const tenant =
      (request.query && request.query.tenant) ||
      constants.DEFAULT_TENANT ||
      "airqo";
    try {
      const { tier: requestedTier } = request.body;

      const TIER_PRICE_MAP = {
        Standard: constants.PADDLE_STANDARD_PRICE_ID,
        Premium: constants.PADDLE_PREMIUM_PRICE_ID,
      };

      const targetPriceId = TIER_PRICE_MAP[requestedTier];
      if (!targetPriceId) {
        return {
          success: false,
          message: `The ${requestedTier} plan is not available at this time`,
          status: httpStatus.INTERNAL_SERVER_ERROR,
          errors: { message: `Payment provider price ID for ${requestedTier} is not configured` },
        };
      }

      const freshUser = await UserModel(tenant)
        .findById(request.user._id)
        .select("currentSubscriptionId subscriptionTier")
        .lean();

      if (!freshUser || !freshUser.currentSubscriptionId) {
        return {
          success: false,
          message: "No active subscription found",
          status: httpStatus.BAD_REQUEST,
          errors: { message: "You must have an active subscription to change your tier" },
        };
      }

      // Choosing the current plan again withdraws a downgrade that has not
      // started yet.
      let withdrawsDowngrade = false;
      if (freshUser.subscriptionTier === requestedTier) {
        const subscription = await paddleClient.subscriptions.get(
          freshUser.currentSubscriptionId,
        );
        const nextPriceId = subscription?.items?.[0]?.price?.id;
        withdrawsDowngrade =
          Object.values(TIER_PRICE_MAP).includes(nextPriceId) &&
          nextPriceId !== targetPriceId;
      }

      if (freshUser.subscriptionTier === requestedTier && !withdrawsDowngrade) {
        return {
          success: false,
          message: `You are already on the ${requestedTier} plan`,
          status: httpStatus.BAD_REQUEST,
          errors: { message: "Requested tier matches current tier" },
        };
      }

      const currentTierOrder = { Free: 0, Standard: 1, Premium: 2 };
      const isUpgrade =
        (currentTierOrder[requestedTier] || 0) >
        (currentTierOrder[freshUser.subscriptionTier] || 0);

      // Upgrades apply immediately with proration.
      // Downgrades use "do_not_bill" so no proration charge is raised now;
      // the new (lower) price takes effect at the next renewal. DB tier is
      // updated by the webhook when the billing period rolls over.
      const prorationBillingMode = isUpgrade
        ? "prorated_immediately"
        : "do_not_bill";

      await paddleClient.subscriptions.update(freshUser.currentSubscriptionId, {
        items: [{ priceId: targetPriceId, quantity: 1 }],
        prorationBillingMode,
      });

      const grantedScopes = TIER_SCOPE_MAP[requestedTier] || TIER_SCOPE_MAP.Free;
      const rateLimits = TIER_RATE_LIMITS[requestedTier] || TIER_RATE_LIMITS.Free;

      // For upgrades update immediately; for downgrades the webhook will
      // update the tier when the billing period rolls over.
      if (isUpgrade) {
        await UserModel(tenant).findByIdAndUpdate(request.user._id, {
          $set: { subscriptionTier: requestedTier, apiRateLimits: rateLimits },
        });

        const userClients = await ClientModel(tenant)
          .find({ user_id: request.user._id }, { _id: 1 })
          .lean();
        if (userClients.length > 0) {
          const clientIds = userClients.map((c) => c._id);
          await AccessTokenModel(tenant).updateMany(
            { client_id: { $in: clientIds } },
            { $set: { tier: requestedTier, scopes: grantedScopes } },
          );
        }
      }

      const tierLabels = { Standard: "Standard", Premium: "Premium" };
      const message = withdrawsDowngrade
        ? `You will stay on the ${tierLabels[requestedTier]} plan.`
        : isUpgrade
        ? `Successfully upgraded to ${tierLabels[requestedTier]} plan. Your new API limits are active immediately.`
        : `Downgrade to ${tierLabels[requestedTier]} plan scheduled. You will retain your current plan until the end of your billing period.`;

      return {
        success: true,
        message,
        status: httpStatus.OK,
        data: {
          previousTier: freshUser.subscriptionTier,
          newTier: requestedTier,
          effectiveFrom:
            isUpgrade || withdrawsDowngrade
              ? "immediately"
              : "next_billing_period",
          apiLimits: isUpgrade ? rateLimits : undefined,
        },
      };
    } catch (error) {
      const forbidden = await paddleForbiddenResponse(
        error,
        {
          name: "subscriptions.update",
          detail: `subscriptions.update (change tier) for user ${request.user._id}`,
        },
        tenant,
      );
      if (forbidden) return forbidden;
      if (error.code === "subscription_locked_pending_changes") {
        return {
          success: false,
          message:
            "This subscription ends after the current period. Turn automatic renewal back on before changing the plan.",
          errors: { message: error.message },
          status: httpStatus.BAD_REQUEST,
        };
      }
      logger.error(`changeSubscriptionTier error --- ${stringify(error)}`);
      return {
        success: false,
        message: "Failed to change subscription tier",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },

  disableAutoRenewal: async (request) => {
    const user = request.user;
    try {
      const subscriptionId = await findSubscriptionId(user._id, "airqo");

      if (!subscriptionId) {
        return {
          success: false,
          message: "No active subscription found",
          status: httpStatus.BAD_REQUEST,
        };
      }
      if (!isPaddleConfigured) return PADDLE_NOT_CONFIGURED;

      const subscription = await stopRenewal(subscriptionId);
      if (hasEnded(subscription)) {
        await transactions.endSubscription(user._id, subscriptionId, "airqo");
      } else {
        await UserModel("airqo").findByIdAndUpdate(user._id, {
          $set: {
            ...subscriptionFields(subscription),
            automaticRenewal: false,
          },
        });
      }

      return {
        success: true,
        message: "Automatic renewal disabled successfully",
        data: { automaticRenewal: false },
        status: httpStatus.OK,
      };
    } catch (error) {
      const forbidden = await paddleForbiddenResponse(
        error,
        { name: "subscriptions.cancel", detail: `disabling automatic renewal for user ${user._id}` },
        "airqo",
      );
      if (forbidden) return forbidden;
      logger.error("Disable automatic renewal failed", error);
      return {
        success: false,
        message: "Failed to disable automatic renewal",
        errors: { message: error.message },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      };
    }
  },
};

module.exports = transactions;
