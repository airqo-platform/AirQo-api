const express = require("express");
const TransactionController = require("@controllers/transaction.controller");
const transactionValidations = require("@validators/transactions.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const { systemAdminOnly } = require("@middleware/adminAccess");
const { headers, pagination } = require("@validators/common");

const router = express.Router();

router.use(headers);
// Checkout Session
router.post(
  "/checkout",
  transactionValidations.checkout,
  enhancedJWTAuth,
  TransactionController.createCheckoutSession
);

// Webhook Handling
router.post(
  "/webhook",
  transactionValidations.tenantOperation,
  TransactionController.handleWebhook
);

// List Transactions
router.get(
  "/list",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  systemAdminOnly,
  pagination(100, 1000), // Apply pagination here
  TransactionController.listTransactions
);

// Update Transaction
router.patch(
  "/:id/update",
  transactionValidations.idOperation,
  enhancedJWTAuth,
  systemAdminOnly,
  TransactionController.updateTransaction
);

// Get Transaction Stats
router.get(
  "/stats",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  systemAdminOnly,
  // No pagination for stats, usually aggregated
  TransactionController.getTransactionStats
);

// Delete Transaction
router.delete(
  "/:id/delete",
  transactionValidations.idOperation,
  enhancedJWTAuth,
  systemAdminOnly,
  TransactionController.deleteTransaction
);

// Enable Auto-Renewal (user-scoped, no transaction ID needed)
router.post(
  "/enable-auto-renew",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.optInForAutomaticRenewal
);

// Disable Auto-Renewal (user-scoped, no transaction ID needed)
router.post(
  "/disable-auto-renew",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.disableAutoRenewal
);

// Create Subscription Transaction
router.post(
  "/create-subscription",
  transactionValidations.subscription,
  enhancedJWTAuth,
  TransactionController.createSubscriptionTransaction
);

// Cancel Subscription (user-scoped, no transaction ID needed)
router.post(
  "/cancel-subscription",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.cancelSubscription
);

// Generate Dynamic Price
router.post(
  "/pricing/generate",
  transactionValidations.dynamicPrice,
  enhancedJWTAuth,
  TransactionController.generateDynamicPrice
);

// Get Subscription Status (user-scoped, no transaction ID needed)
router.get(
  "/subscription-status",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.getSubscriptionStatus
);

// Change Subscription Tier (upgrade or downgrade)
router.patch(
  "/change-tier",
  transactionValidations.changeTier,
  enhancedJWTAuth,
  TransactionController.changeSubscriptionTier
);

// API Usage Statistics (user-scoped)
router.get(
  "/usage",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.getApiUsageStats
);

// Manual Subscription Renewal (user-scoped, no transaction ID needed)
router.post(
  "/renew-subscription",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  TransactionController.manualSubscriptionRenewal
);

// Extended Transaction History
router.get(
  "/transaction-history",
  transactionValidations.history,
  enhancedJWTAuth,
  pagination(), // Apply pagination here
  TransactionController.getExtendedTransactionHistory
);

// Generate Financial Report
router.get(
  "/reports/financial-report",
  transactionValidations.tenantOperation,
  enhancedJWTAuth,
  systemAdminOnly,
  TransactionController.generateFinancialReport
);

module.exports = router;
