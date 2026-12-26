const mongoose = require("mongoose");
const { Schema } = mongoose;
const { getModelByTenant } = require("@config/database");

/**
 * Running totals of security events waiting to be reported to admins: one
 * document per (event type, API client), counted up in place, so it grows with
 * affected clients and never with events. The weekly security-bypass report
 * includes them as statistics and then clears the ones it reported.
 */
const SecurityEventTallySchema = new Schema({
  type: { type: String, required: true },
  client_id: { type: Schema.Types.ObjectId, required: true },
  count: { type: Number, default: 0 },
  first_at: { type: Date },
  last_at: { type: Date },
  last_detail: { type: String },
});

SecurityEventTallySchema.index({ type: 1, client_id: 1 }, { unique: true });

module.exports = (tenant) =>
  getModelByTenant(tenant, "security_event_tally", SecurityEventTallySchema);
