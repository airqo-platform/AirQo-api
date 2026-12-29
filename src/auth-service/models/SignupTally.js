const mongoose = require("mongoose");
const { getModelByTenant } = require("@config/database");

const KEPT_DAYS = 90;

/**
 * Daily sign-up protection counts, written by utils/common/signup-tally.util.js,
 * and account update counts, by account-update-tally.util.js. Both are reported by bin/jobs/weekly-slack-summary-job.js. They outlive pods, whose
 * logs are lost on every release. No email or IP address is stored.
 */
const SignupTallySchema = new mongoose.Schema({
  _id: { type: String, required: true }, // <day>|<event>|<detail>
  day: { type: Date, required: true },
  event: { type: String, required: true },
  // The sign-up route, the email domain (risky_email_domain) or the calling app
  // (account_update_*).
  detail: { type: String, default: "" },
  count: { type: Number, default: 0 },
  // Most sign-ups from one address within a rate-limit window.
  peak: { type: Number },
});

SignupTallySchema.index(
  { day: 1 },
  { expireAfterSeconds: KEPT_DAYS * 24 * 60 * 60 },
);

module.exports = (tenant) =>
  getModelByTenant(tenant, "signup_tally", SignupTallySchema);
