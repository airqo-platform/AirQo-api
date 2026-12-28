const mongoose = require("mongoose");
const isEmpty = require("is-empty");
const constants = require("@config/constants");
const { getModelByTenant } = require("@config/database");

// One document per action, email and time window. The key is the _id, so it is
// unique across all pods without depending on a separately built index.
const RateLimitCounterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    count: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

// MongoDB removes each counter shortly after its window ends.
RateLimitCounterSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const RateLimitCounterModel = (tenant) => {
  const defaultTenant = constants.DEFAULT_TENANT || "airqo";
  const dbTenant = isEmpty(tenant) ? defaultTenant : tenant;
  return getModelByTenant(
    dbTenant,
    "rate_limit_counter",
    RateLimitCounterSchema,
  );
};

module.exports = RateLimitCounterModel;
