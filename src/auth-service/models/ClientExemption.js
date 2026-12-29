const mongoose = require("mongoose");
const { Schema } = mongoose;
const { getModelByTenant } = require("@config/database");

/**
 * Admin-granted security exemptions for an API client, at most one document
 * per client. They apply to every token the client creates, so they survive
 * token replacement (creating a token replaces the client's whole token
 * document, including the token-level bypass_* flags of the same names).
 *
 * Deliberately a separate collection rather than fields on the client: client
 * documents are owner-editable and are embedded in user, client and token
 * responses, none of which should accept or expose an exemption.
 */
const ClientExemptionSchema = new Schema(
  {
    client_id: {
      type: Schema.Types.ObjectId,
      ref: "client",
      required: true,
      unique: true,
    },
    // The client's owner when the exemptions were granted. They only apply
    // while that user still owns the client, so handing it over ends them.
    owner_id: { type: Schema.Types.ObjectId, ref: "user" },
    // Same meaning and expiry rules as the token-level flags in AccessToken.
    bypass_anomaly_detection: { type: Boolean, default: false },
    bypass_anomaly_detection_expires_at: { type: Date },
    bypass_compromise_detection: { type: Boolean, default: false },
    bypass_compromise_detection_expires_at: { type: Date },
    bypass_ip_blacklist: { type: Boolean, default: false },
    bypass_ip_blacklist_expires_at: { type: Date },
    // One of our own services: once its plan's request limit is used up, it
    // continues on INTERNAL_SERVICE_LIMITS. Exists at client level only.
    internal_service: { type: Boolean, default: false },
    internal_service_expires_at: { type: Date },
    reason: { type: String, trim: true, maxlength: 500 },
    updated_by: { type: String, trim: true },
    // Exemptions that ended but whose owner hasn't been emailed yet. Kept until
    // the mailer accepts the notice, so a failed run is retried. The owner is
    // the one it was granted for, even if the client has changed hands since.
    pending_expiry_notices: [
      {
        _id: false,
        field: { type: String },
        expired_at: { type: Date },
        owner_id: { type: Schema.Types.ObjectId },
      },
    ],
  },
  { timestamps: true },
);

module.exports = (tenant) =>
  getModelByTenant(tenant, "client_exemption", ClientExemptionSchema);
