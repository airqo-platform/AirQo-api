const mongoose = require("mongoose");
const { getModelByTenant } = require("@config/database");

/**
 * One document per distinct Slack alert ("matter"), written by
 * config/slack-alert-gate.js. A pod sets `claimed_at` before posting the alert
 * and `posted_at` once Slack has accepted it, so it is posted once across all
 * pods; repeats only add to `suppressed`, which the weekly summary reports and
 * resets. An alert that stays quiet for ten days is forgotten, so it is posted
 * again if it returns. Its document is kept while it has unreported counts.
 */
const SlackAlertTallySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  level: { type: String },
  category: { type: String },
  sample: { type: String },
  suppressed: { type: Number, default: 0 },
  claimed_at: { type: Date },
  posted_at: { type: Date },
  // Latest count update applied per pod ({ id, at }), so that retrying one never
  // adds it twice. The weekly summary removes those of pods long gone.
  batches: { type: Object },
  first_at: { type: Date },
  last_at: { type: Date },
});

// Descending because MongoDB refuses a second index on the same key with other
// options, and { last_at: 1 } exists where the first version ran. That one also
// expires unreported counts; weekly-slack-summary-job drops it.
SlackAlertTallySchema.index(
  { last_at: -1 },
  {
    expireAfterSeconds: 10 * 24 * 60 * 60,
    partialFilterExpression: { suppressed: 0 },
  },
);

module.exports = (tenant) =>
  getModelByTenant(tenant, "slack_alert_tally", SlackAlertTallySchema);
