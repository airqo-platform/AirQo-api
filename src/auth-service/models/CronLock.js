const mongoose = require("mongoose");
const { getModelByTenant } = require("@config/database");
const constants = require("@config/constants");
const isEmpty = require("is-empty");

/**
 * Distributed lock for cron jobs that run independently on every pod replica
 * (this deployment has no leader election). The lock key is the document's
 * `_id`, which MongoDB always keeps unique: the pod whose insert succeeds got
 * the lock, every other pod's insert fails with E11000. A separate unique index
 * can't be relied on, because it isn't built while duplicates exist.
 * See utils/common/cron-lock.util.js for the acquire helper.
 */
const CronLockSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    // Same value as _id. Still needed: databases that have the older unique
    // index on it would treat locks without a value as duplicates.
    lockKey: {
      type: String,
      required: true,
    },
  },
  { timestamps: true },
);

// TTL: locks expire after 24h so a crashed/never-run job can't wedge future
// runs. Legitimate locks are always superseded by the next minute's bucket
// long before this fires.
CronLockSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 });

const CronLockModel = (tenant) => {
  const defaultTenant = constants.DEFAULT_TENANT || "airqo";
  const dbTenant = isEmpty(tenant) ? defaultTenant : tenant;

  return getModelByTenant(dbTenant, "cron_lock", CronLockSchema);
};

module.exports = CronLockModel;
