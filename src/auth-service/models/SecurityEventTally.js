const mongoose = require("mongoose");
const { Schema } = mongoose;
const { getModelByTenant } = require("@config/database");

/**
 * Running totals of security events waiting to be reported to admins: one
 * document per (event type, subject), counted up in place, so it grows with
 * affected subjects and never with events. The subject is an API client's ID,
 * or a network prefix for blocked bots. The weekly security-bypass report
 * includes them as statistics and then clears the ones it reported.
 */
const SecurityEventTallySchema = new Schema({
  type: { type: String, required: true },
  subject: { type: String, required: true },
  count: { type: Number, default: 0 },
  first_at: { type: Date },
  last_at: { type: Date },
  last_detail: { type: String },
});

SecurityEventTallySchema.index({ type: 1, subject: 1 }, { unique: true });

module.exports = (tenant) =>
  getModelByTenant(tenant, "security_event_tally", SecurityEventTallySchema);
