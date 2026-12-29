// User fields that only the server, or a dedicated endpoint with its own
// checks, may change. The general profile update must never copy them from a
// request body: several of them decide what an account can access.
//
// Every field on the user model must be listed here or in
// PROFILE_UPDATE_FIELDS; a unit test fails when a new one is in neither.
const PROTECTED_USER_FIELDS = Object.freeze([
  // Identity
  "_id",
  "id",
  "user_id",
  "email",
  "userName",
  "firebase_uid",
  "google_id",
  "github_id",
  "linkedin_id",
  "microsoft_id",
  "twitter_id",
  "facebook_id",
  "apple_id",
  // Access
  "role",
  "privilege",
  "group_roles",
  "permissions",
  "cohorts",
  // Account state (analyticsVersion decides whether login needs a verified email)
  "verified",
  "isActive",
  "status",
  "analyticsVersion",
  // Credentials, one-time tokens and sessions
  "password",
  "hasSetPassword",
  "resetPasswordToken",
  "resetPasswordExpires",
  "signInToken",
  "signInTokenExpires",
  "deletionToken",
  "deletionTokenExpires",
  "sessionsRevokedAt",
  "knownDevices",
  "preferredTokenStrategy",
  "tokenStrategyMigratedAt",
  // Subscription, billing and rate limits
  "subscriptionStatus",
  "subscriptionTier",
  "currentSubscriptionId",
  "lastSubscriptionCheck",
  "subscriptionCancelledAt",
  "automaticRenewal",
  "nextBillingDate",
  "lastRenewalDate",
  "currentPlanDetails",
  "paddle_customer_id",
  "rateLimit",
  "apiRateLimits",
  "lastRateLimitCheck",
  // Activity and clean-up jobs
  "loginCount",
  "lastLogin",
  "lastActiveAt",
  "last_inactive_reminder_sent_at",
  "scheduled_for_deletion_at",
  "stale_account_alert_sent_at",
  "deletion_final_reminder_sent_at",
  "createdAt",
  "updatedAt",
  "__v",
]);

// Fields the general profile update may change.
const PROFILE_UPDATE_FIELDS = Object.freeze([
  "firstName",
  "lastName",
  "phoneNumber",
  "profilePicture",
  "jobTitle",
  "website",
  "description",
  "category",
  "organization",
  "long_organization",
  "address",
  "city",
  "country",
  "timezone",
  "birthday",
  "interests",
  "interestsDescription",
  "consent",
  "notifications",
  "theme",
  "onboarding_checklist",
  "devices",
  "grids",
  "sites",
  // Legacy fields that grant nothing
  "due_date",
  "duration",
  "department_id",
  "reports_to",
  "replaced_by",
]);

const PROTECTED = new Set(PROTECTED_USER_FIELDS);

// "group_roles.0.userType" writes into group_roles, so compare the first part.
const rootOf = (key) => String(key).split(".")[0];

// Returns a copy without protected fields, Mongo operators ("$set") or
// "__proto__" (assigning it would set the copy's prototype, not a field), and
// the names of the protected fields that were dropped.
const removeProtectedUserFields = (body) => {
  const update = {};
  const dropped = new Set();
  for (const [key, value] of Object.entries(body || {})) {
    const root = rootOf(key);
    if (PROTECTED.has(root)) {
      dropped.add(root);
    } else if (!root.startsWith("$") && root !== "__proto__") {
      update[key] = value;
    }
  }
  return { update, dropped: [...dropped] };
};

// The saved values of the profile fields that a request sent, plus the user's
// id: the reply to an update that came without a user's token.
const pickSentProfileFields = (body, savedUser) => {
  const saved = savedUser || {};
  const sent = PROFILE_UPDATE_FIELDS.filter(
    (field) =>
      Object.prototype.hasOwnProperty.call(body || {}, field) &&
      saved[field] !== undefined,
  );
  return Object.fromEntries(
    ["_id", ...sent].map((field) => [field, saved[field]]),
  );
};

module.exports = {
  PROTECTED_USER_FIELDS,
  PROFILE_UPDATE_FIELDS,
  removeProtectedUserFields,
  pickSentProfileFields,
};
