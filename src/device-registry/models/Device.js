const mongoose = require("mongoose");
const ObjectId = mongoose.Types.ObjectId;
const { getModelByTenant } = require("@config/database");
const uniqueValidator = require("mongoose-unique-validator");
const { logObject, logText, HttpError } = require("@utils/shared");
const { monthsInfront, stringify } = require("@utils/common");
const { sanitizeApiCode } = require("@utils/api-code.util");
const constants = require("@config/constants");
const cryptoJS = require("crypto-js");
const isEmpty = require("is-empty");
const log4js = require("log4js");
const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- device-model`);
const httpStatus = require("http-status");
const maxLength = [
  40,
  "The value of path `{PATH}` (`{VALUE}`) exceeds the maximum allowed length ({MAXLENGTH}).",
];

const minLength = [
  3,
  "The value of path `{PATH}` (`{VALUE}`) is shorter than the minimum allowed length ({MINLENGTH}).",
];

const noSpaces = /^\S*$/;

const DEVICE_CONFIG = {
  ALLOWED_CATEGORIES: ["bam", "lowcost", "gas"],
};

// Statuses that mean a device is not actively deployed.
// Derived from VALID_DEVICE_STATUSES so the list stays in sync automatically.
const UN_DEPLOYED_STATUSES = constants.VALID_DEVICE_STATUSES
  ? constants.VALID_DEVICE_STATUSES.filter((s) => s !== "deployed")
  : [
      "recalled",
      "ready",
      "undeployed",
      "decommissioned",
      "assembly",
      "testing",
      "not deployed",
    ];

const accessCodeGenerator = require("generate-password");

function sanitizeObject(obj, invalidKeys) {
  invalidKeys.forEach((key) => {
    if (obj.hasOwnProperty(key)) {
      delete obj[key];
    }
  });
  return obj;
}

const sanitizeName = (name) => {
  return name
    .replace(/[^a-zA-Z0-9]/g, "_")
    .slice(0, 41)
    .trim()
    .toLowerCase();
};

const DEVICE_CATEGORIES = Object.freeze({
  GAS: "gas",
  LOWCOST: "lowcost",
  BAM: "bam",
});

/**
 * Get category description - module-level helper
 * @param {string} category
 * @returns {string}
 */
function getCategoryDescription(category) {
  const descriptions = {
    lowcost: "Low-cost sensor device",
    bam: "Beta Attenuation Monitor (reference-grade)",
    gas: "Gas sensor device",
  };
  return descriptions[category] || "Unknown category";
}

/**
 * Get deployment description - module-level helper
 * @param {string} deploymentType
 * @returns {string}
 */
function getDeploymentDescription(deploymentType) {
  const descriptions = {
    mobile: "Mobile deployment (vehicle-mounted, grid-based)",
    static: "Static deployment (fixed location, site-based)",
  };
  // Return null for missing/un-deployed rather than a misleading fallback string.
  return descriptions[deploymentType] ?? null;
}

/**
 * Compute device categories from a device document.
 * This is the single source of truth for category logic.
 * @param {Object} deviceDoc - The device document (can be a Mongoose doc or plain object)
 * @returns {Object} categories
 */
function computeDeviceCategories(deviceDoc) {
  const doc = deviceDoc.toObject ? deviceDoc.toObject() : deviceDoc;

  const primary_category = doc.category || "lowcost";
  // Priority: explicit deployment_type → grid_id (mobile) → site_id (static) → null.
  // Deliberately avoids the `mobility` field as a fallback because many old devices
  // have mobility:true stored incorrectly from an earlier era.
  const deployment_category =
    doc.deployment_type ||
    (doc.grid_id ? "mobile" : doc.site_id ? "static" : null);

  // Derive is_mobile / is_static from deployment_category so they stay
  // consistent even for old devices where `mobility` was stored incorrectly.
  // A device with deployment_category === null gets both flags false.
  const is_mobile = deployment_category === "mobile";
  const is_static = deployment_category === "static";

  // ownership_category — returns raw network value for frontend display
  // null when network is missing or empty string
  let ownership_category = null;
  if (doc.network && doc.network.trim() !== "") {
    ownership_category = doc.network;
  }

  // mobile_category — only meaningful for mobile devices, null for static/undeployed
  // priority: movement_pattern (most descriptive) → route_id → coverage_area → "mobile"
  let mobile_category = null;
  if (is_mobile) {
    const mm = doc.mobility_metadata || {};
    if (mm.movement_pattern) {
      mobile_category = mm.movement_pattern;
    } else if (mm.route_id) {
      mobile_category = "fixed-route";
    } else if (mm.coverage_area) {
      mobile_category = "area-coverage";
    } else {
      mobile_category = "mobile";
    }
  }

  // Use a Set to guarantee no duplicates in all_categories.
  // deployment_category is only added when it is actually set.
  const categorySet = new Set([primary_category]);
  if (deployment_category) categorySet.add(deployment_category);
  if (ownership_category) categorySet.add(ownership_category);
  if (mobile_category) categorySet.add(mobile_category);
  const all_categories = [...categorySet];

  const categories = {
    primary_category,
    deployment_category,
    ownership_category,
    mobile_category,
    is_mobile,
    is_static,
    // Use primary_category (resolved) not doc.category (raw) so flags are
    // consistent when category is missing and defaults to "lowcost"
    is_lowcost: primary_category === "lowcost",
    is_bam: primary_category === "bam",
    is_gas: primary_category === "gas",
    all_categories,
    category_hierarchy: [
      {
        level: "equipment",
        category: primary_category,
        description: getCategoryDescription(primary_category),
      },
      {
        level: "deployment",
        category: deployment_category,
        description: getDeploymentDescription(deployment_category),
      },
    ],
    category_relationships: {
      note:
        "Mobile devices can belong to any equipment category (lowcost, bam, or gas)",
      mobile_is_subcategory_of: is_mobile ? primary_category : null,
    },
  };

  return categories;
}

const deviceSchema = new mongoose.Schema(
  {
    cohorts: {
      type: [
        {
          type: ObjectId,
          ref: "cohort",
        },
      ],
    },
    latitude: {
      type: Number,
    },
    longitude: {
      type: Number,
    },
    approximate_distance_in_km: {
      type: Number,
    },
    bearing_in_radians: {
      type: Number,
    },
    writeKey: {
      type: String,
    },
    readKey: {
      type: String,
    },
    network: {
      type: String,
      trim: true,
      lowercase: true,
      required: [true, "the network is required!"],
    },
    groups: {
      type: [String],
      trim: true,
    },
    serial_number: {
      type: String,
      trim: true,
      unique: true,
    },
    authRequired: {
      type: Boolean,
      trim: true,
      default: true,
    },
    api_code: {
      type: String,
      trim: true,
      unique: true,
      set: sanitizeApiCode,
    },
    access_code: {
      type: String,
    },
    alias: {
      type: String,
      trim: true,
      maxlength: maxLength,
      unique: true,
      minlength: minLength,
      match: noSpaces,
    },
    name: {
      type: String,
      required: [true, "the Device name is required!"],
      trim: true,
      maxlength: maxLength,
      unique: true,
      minlength: minLength,
      match: noSpaces,
      lowercase: true,
    },
    long_name: {
      type: String,
      trim: true,
      unique: true,
    },
    visibility: {
      type: Boolean,
      trim: true,
      default: false,
    },
    createdAt: {
      type: Date,
    },
    lastActive: { type: Date },
    isOnline: {
      type: Boolean,
      trim: true,
      default: false,
    },
    rawOnlineStatus: {
      type: Boolean,
      trim: true,
      default: false,
    },
    lastRawData: {
      type: Date,
      trim: true,
      default: null,
    },
    // Diagnostic-only field: does NOT affect rawOnlineStatus/isOnline. Records
    // why the most recently checked raw feed timestamp was (or wasn't) trusted,
    // so consumers can distinguish "device clock is wrong" from "device isn't
    // transmitting" without rawOnlineStatus itself changing meaning.
    dateValidStatus: {
      type: String,
      enum: ["valid", "future_timestamp", "invalid_format", "unknown"],
      default: "unknown",
    },
    // Who operates the device, as named by the vendor's feed (the adapter's
    // operator_field, e.g. AirGradient's publicContributorName). Written by the
    // raw online-status checks; unset when the vendor doesn't name one.
    feed_operator: { type: String, trim: true },
    // Whether the vendor publishes this device's data on its public map, from
    // the adapter's public_feed_path. Unset for networks without one.
    feed_public_data: { type: Boolean },
    // Pollutants the vendor's latest feed reported values for (the adapter's
    // pollutant_fields labels). Unset until a feed reports any.
    feed_pollutants: { type: [String], default: undefined },
    // Set by update-raw-online-status-job when the upstream feed provider
    // (e.g. ThingSpeak) returns 404 for this device's channel — almost always
    // means the channel was deleted upstream. Cleared automatically the next
    // time a fetch for this device succeeds. Used to suppress repeat alerts
    // and skip pointless re-polling until channelStatusCheckedAt goes stale.
    channelStatus: {
      type: String,
      // null must be listed: mongoose 5 enum validator rejects null otherwise,
      // which breaks every new device create via the default below.
      enum: ["not_found", null],
      default: null,
    },
    channelStatusCheckedAt: {
      type: Date,
      default: null,
    },
    /**
     * The latest PM2.5 readings for this device.
     * May be null or undefined if no readings have been recorded yet.
     */
    latest_pm2_5: {
      required: false,
      raw: {
        value: { type: Number, required: false },
        time: { type: Date, required: false },
      },
      calibrated: {
        value: { type: Number, required: false },
        time: { type: Date, required: false },
        uncertainty: { type: Number, required: false },
        standardDeviation: { type: Number, required: false },
      },
    },
    generation_version: {
      type: Number,
    },
    generation_count: {
      type: Number,
    },
    tags: {
      type: [String],
      default: [],
      index: true,
    },
    description: {
      type: String,
      trim: true,
    },
    mobility: {
      type: Boolean,
      trim: true,
      default: false,
    },
    height: {
      type: Number,
      default: 0,
    },
    mountType: {
      type: String,
      trim: true,
      lowercase: true,
    },
    device_codes: [
      {
        type: String,
        trim: true,
      },
    ],

    previous_sites: [
      {
        type: ObjectId,
        trim: true,
      },
    ],

    status: {
      type: String,
      default: "not deployed",
    },
    ISP: {
      type: String,
    },
    phoneNumber: {
      type: String,
    },
    powerType: {
      type: String,
      trim: true,
      lowercase: true,
    },
    host_id: {
      type: ObjectId,
    },
    site_id: {
      type: ObjectId,
    },

    //support for grid-based deployments
    grid_id: {
      type: ObjectId,
      ref: "grid",
    },
    deployment_type: {
      type: String,
      enum: ["static", "mobile"],
      trim: true,
      lowercase: true,
    },

    isPrimaryInLocation: {
      type: Boolean,
      default: false,
    },
    nextMaintenance: {
      type: Date,
      default: monthsInfront(3),
    },
    deployment_date: {
      type: Date,
    },
    maintenance_date: {
      type: Date,
    },
    recall_date: {
      type: Date,
    },
    device_number: {
      type: Number,
      trim: true,
    },
    category: {
      type: String,
      default: "lowcost",
      enum: Object.values(DEVICE_CATEGORIES),
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: false,
    },
    pictures: [{ type: String }],
    collocation: {
      status: {
        type: String,
        enum: ["active", "inactive"],
        default: "inactive",
      },
      batch_id: {
        type: ObjectId,
        ref: "collocation_batch",
        default: null,
      },
      start_date: { type: Date, default: null },
      end_date: { type: Date, default: null },
      updated_at: { type: Date, default: Date.now },
    },
    owner_id: {
      type: ObjectId,
      ref: "user",
      default: null,
      index: true,
    },

    claim_status: {
      type: String,
      enum: ["unclaimed", "claimed", "deployed"],
      default: "unclaimed",
      index: true,
    },

    claimed_at: {
      type: Date,
    },

    claim_token: {
      type: String,
      unique: true,
      sparse: true,
    },

    claim_token_expires_at: {
      type: Date,
      default: null,
    },

    mobility_metadata: {
      route_id: { type: String, trim: true },
      coverage_area: { type: String, trim: true },
      operational_hours: { type: String, trim: true },
      movement_pattern: { type: String, trim: true },
      max_speed: { type: Number },
      typical_locations: [{ type: String, trim: true }],
    },

    onlineStatusAccuracy: {
      // Old fields for backward compatibility
      totalAttempts: { type: Number, default: 0 },
      successfulUpdates: { type: Number, default: 0 },
      failedUpdates: { type: Number, default: 0 },
      lastUpdate: { type: Date },
      lastSuccessfulUpdate: { type: Date },
      lastFailureReason: { type: String },
      successPercentage: { type: Number, default: 0 },
      failurePercentage: { type: Number, default: 0 },

      // New, more descriptive fields for "truthfulness"
      totalChecks: { type: Number, default: 0 },
      correctChecks: { type: Number, default: 0 },
      incorrectChecks: { type: Number, default: 0 },
      lastCheck: { type: Date },
      lastCorrectCheck: { type: Date },
      lastIncorrectCheck: { type: Date },
      lastIncorrectReason: { type: String },
      accuracyPercentage: { type: Number, default: 0 },
    },
    // Precomputed activity fields for performance
    cached_activities_by_type: {
      type: Object,
      default: {},
    },
    cached_latest_activities_by_type: {
      type: Object,
      default: {},
    },
    cached_total_activities: {
      type: Number,
      default: 0,
    },
    cached_latest_deployment_activity: {
      type: Object,
    },
    cached_latest_maintenance_activity: {
      type: Object,
    },
    cached_latest_recall_activity: {
      type: Object,
    },
    activities_cache_updated_at: { type: Date },
  },
  {
    timestamps: true,
  },
);

deviceSchema.plugin(uniqueValidator, {
  message: `{VALUE} must be unique!`,
});

deviceSchema.index({ site_id: 1 });
deviceSchema.index({ mobility: 1 });
deviceSchema.index({ cohorts: 1 });
deviceSchema.index({ mobility: 1, cohorts: 1 });
// Compound indexes for the device-metadata-cleanup-job — keep cleanup passes
// O(log n) regardless of fleet size.
deviceSchema.index({ deployment_type: 1, status: 1 });
deviceSchema.index({ deployment_type: 1, mobility: 1 });
deviceSchema.index({ status: 1, site_id: 1 });
deviceSchema.index({ status: 1, grid_id: 1 });
// Index for stale entity checks
deviceSchema.index({ "onlineStatusAccuracy.lastCheck": 1 });
// Index for offline entity checks
deviceSchema.index({ lastActive: 1, createdAt: 1, isOnline: 1 });
// Preselect index for fix-corrupted-raw-data-job — lets the hourly cleanup
// pass find devices stuck with a future-dated raw reading in O(log n) instead
// of a full collection scan.
deviceSchema.index({ dateValidStatus: 1, lastRawData: 1 });
// backfill-search-name-job: distinct("site_id", {isActive: true, ...}) needs
// to stay an index scan (not a full collection scan) as the fleet grows.
deviceSchema.index({ isActive: 1, site_id: 1 });

/**
 * mongoose-unique-validator resolves a failed countDocuments as "not unique",
 * so a DB outage surfaces as a "must be unique!" ValidationError. Re-run each
 * unique check, excluding only the documents matched by the full update filter
 * ($nor), to confirm the conflict is real. Throws if a re-check fails; returns
 * false if any reported duplicate does not actually exist.
 */
const confirmUniqueConflicts = async (model, error, filter = {}) => {
  const uniqueErrors = Object.values(error.errors || {}).filter(
    (e) => e && e.kind === "unique",
  );
  const hasFilter = filter && Object.keys(filter).length > 0;
  for (const { path, value } of uniqueErrors) {
    const count = await model.countDocuments({
      $and: [{ [path]: value }, ...(hasFilter ? [{ $nor: [filter] }] : [])],
    });
    if (count === 0) return false;
  }
  return true;
};

const checkDuplicates = (arr, fieldName) => {
  const duplicateValues = arr.filter(
    (value, index, self) => self.indexOf(value) !== index,
  );

  if (duplicateValues.length > 0) {
    return new HttpError(
      `Duplicate values found in ${fieldName} array.`,
      httpStatus.BAD_REQUEST,
    );
  }
  return null;
};

deviceSchema.pre(
  ["save", "findOneAndUpdate", "update", "updateOne", "updateMany"],
  async function(next) {
    try {
      const isQuery = typeof this.getUpdate === "function";
      const isNew = this.isNew === true; // only true for pre('save') on new docs
      const update = isQuery ? this.getUpdate() : null;
      const doc = isQuery ? update.$set || update : this;
      if (isQuery) {
        this.setOptions({ runValidators: true, context: "query" });
      }

      // Automatically update collocation.updated_at on modification
      if (isQuery && update) {
        const isCollocationModified = Object.keys(update.$set || {}).some(
          (key) => key.startsWith("collocation."),
        );
        if (isCollocationModified) {
          update.$set["collocation.updated_at"] = new Date();
        }
      } else if (!isQuery && this.isModified("collocation")) {
        // Handle direct save operations
        this.collocation.updated_at = new Date();
      }

      if (!doc) return next();

      // --- Mobility and Deployment Type Logic ---
      // Rule 1: `mobility` is the source of truth — but only when explicitly
      // provided by the caller, not via a schema default.
      // For query operations `doc` is a plain object so hasOwnProperty is exact.
      // For save operations (new or existing) isDirectModified returns true only
      // for user-set paths; schema defaults are applied with _skipMarkModified
      // so they never appear as directly modified.
      const mobilityExplicitlySet = isQuery
        ? Object.prototype.hasOwnProperty.call(doc, "mobility")
        : this.isDirectModified("mobility");
      if (mobilityExplicitlySet) {
        if (doc.mobility === true) {
          if (isQuery) {
            update.$set = { ...(update.$set || {}), deployment_type: "mobile" };
            update.$unset = { ...(update.$unset || {}), site_id: "" };
            if (update.$set) delete update.$set.site_id;
            if (update.$setOnInsert) delete update.$setOnInsert.site_id;
          } else {
            this.deployment_type = "mobile";
            this.site_id = undefined;
          }
        } else {
          if (isQuery) {
            update.$set = { ...(update.$set || {}), deployment_type: "static" };
            update.$unset = { ...(update.$unset || {}), grid_id: "" };
            if (update.$set) delete update.$set.grid_id;
            if (update.$setOnInsert) delete update.$setOnInsert.grid_id;
          } else {
            this.deployment_type = "static";
            this.grid_id = undefined;
          }
        }
      }
      // Rule 2: If mobility is not set, infer from deployment_type.
      else if (doc.deployment_type) {
        if (doc.deployment_type === "mobile") {
          if (isQuery) {
            update.$set = { ...(update.$set || {}), mobility: true };
            update.$unset = { ...(update.$unset || {}), site_id: "" };
            if (update.$set) delete update.$set.site_id;
            if (update.$setOnInsert) delete update.$setOnInsert.site_id;
          } else {
            this.mobility = true;
            this.site_id = undefined;
          }
        } else if (doc.deployment_type === "static") {
          if (isQuery) {
            update.$set = { ...(update.$set || {}), mobility: false };
            update.$unset = { ...(update.$unset || {}), grid_id: "" };
            if (update.$set) delete update.$set.grid_id;
            if (update.$setOnInsert) delete update.$setOnInsert.grid_id;
          } else {
            this.mobility = false;
            this.grid_id = undefined;
          }
        }
      }
      // Rule 3: If neither is set, infer from location reference for new documents.
      else if (isNew && typeof doc.mobility === "undefined") {
        if (doc.grid_id) {
          doc.deployment_type = "mobile";
          doc.mobility = true;
        } else if (!UN_DEPLOYED_STATUSES.includes(doc.status || "not deployed")) {
          // Only assign a deployment_type when the device is actively being deployed
          doc.deployment_type = "static";
          doc.mobility = false;
        } else {
          // New un-deployed device — leave deployment_type unset
          doc.mobility = false;
        }
      }

      // --- Un-deployed Status Enforcement (query operations) ---
      // When status is explicitly transitioned to an un-deployed state,
      // remove deployment_type regardless of what the mobility sync set above.
      if (isQuery && doc.status && UN_DEPLOYED_STATUSES.includes(doc.status)) {
        update.$unset = { ...(update.$unset || {}), deployment_type: "" };
        if (update.$set) delete update.$set.deployment_type;
      }

      // --- Business Rule Enforcement ---
      if (doc.mobility === true || doc.deployment_type === "mobile") {
        if (!doc.mountType) {
          if (isNew) doc.mountType = "vehicle";
          else
            return next(
              new Error("Mobile devices must include mountType 'vehicle'"),
            );
        } else if (doc.mountType !== "vehicle") {
          return next(
            new Error("Mobile devices must have mountType 'vehicle'"),
          );
        }
        if (!doc.powerType) {
          if (isNew) doc.powerType = "alternator";
          else
            return next(
              new Error("Mobile devices must include powerType 'alternator'"),
            );
        } else if (doc.powerType !== "alternator") {
          return next(
            new Error("Mobile devices must have powerType 'alternator'"),
          );
        }
      }

      // --- Other existing logic from the old hook ---

      // Category validation
      if ("category" in doc) {
        if (doc.category === null) {
          delete doc.category;
        } else if (!DEVICE_CONFIG.ALLOWED_CATEGORIES.includes(doc.category)) {
          return next(
            new HttpError(
              `Invalid category. Must be one of: ${DEVICE_CONFIG.ALLOWED_CATEGORIES.join(
                ", ",
              )}`,
              httpStatus.BAD_REQUEST,
            ),
          );
        }
      }

      if (isNew) {
        if (!this.network) {
          this.network = constants.DEFAULT_NETWORK;
        }

        if (this.network === "airqo" && this.device_number) {
          this.serial_number = String(this.device_number);
        } else if (!this.serial_number && this.network !== "airqo") {
          return next(
            new HttpError(
              "Devices not part of the AirQo network must include a serial_number as a string.",
              httpStatus.BAD_REQUEST,
            ),
          );
        }

        if (this.generation_version && this.generation_count) {
          this.name = `aq_g${this.generation_version}_${this.generation_count}`;
        }

        if (!this.name && !this.long_name) {
          return next(
            new HttpError(
              "Either name or long_name is required.",
              httpStatus.BAD_REQUEST,
            ),
          );
        }

        if (this.name) {
          this.name = sanitizeName(this.name);
        } else this.name = sanitizeName(this.long_name);

        if (this.long_name) {
          this.long_name = sanitizeName(this.long_name);
        } else this.long_name = this.name;

        if (!this.alias) {
          this.alias = (this.long_name || this.name).trim().replace(/ /g, "_");
        }

        const writeChanged =
          typeof this.isModified === "function" && this.isModified("writeKey");
        const readChanged =
          typeof this.isModified === "function" && this.isModified("readKey");
        if (writeChanged && this.writeKey) {
          this.writeKey = this._encryptKey(this.writeKey);
        }
        if (readChanged && this.readKey) {
          this.readKey = this._encryptKey(this.readKey);
        }

        this.device_codes = [this._id, this.name];
        if (this.device_number) {
          this.device_codes.push(this.device_number);
        }
        if (this.alias) {
          this.device_codes.push(this.alias);
        }
        if (this.serial_number) {
          this.device_codes.push(this.serial_number);
        }

        const cohortsDuplicateError = checkDuplicates(this.cohorts, "cohorts");
        if (cohortsDuplicateError) {
          return next(cohortsDuplicateError);
        }

        const groupsDuplicateError = checkDuplicates(this.groups, "groups");
        if (groupsDuplicateError) {
          return next(groupsDuplicateError);
        }
      }

      // Normalize and deduplicate tags only when necessary to avoid unnecessary writes.
      // For document middleware (.save()), check if it's a new document or if 'tags' was modified.
      // For query middleware (.findOneAndUpdate(), etc.), check if 'tags' is in the update payload.
      const shouldProcessTags = !isQuery
        ? isNew || this.isModified("tags")
        : doc.tags && Array.isArray(doc.tags);

      if (shouldProcessTags) {
        if (doc.tags && Array.isArray(doc.tags)) {
          const processedTags = [
            ...new Set(
              doc.tags.map((tag) =>
                String(tag)
                  .trim()
                  .toLowerCase(),
              ),
            ),
          ].filter(Boolean); // filter(Boolean) removes any empty strings
          doc.tags = processedTags;
        }
      }

      if (isQuery && update) {
        if (doc.network === "airqo") {
          if (doc.device_number) doc.serial_number = String(doc.device_number);
          else if (doc.serial_number)
            doc.device_number = Number(doc.serial_number);
        } else if (doc.network && doc.network !== "airqo") {
          const existingDevice = await this.model
            .findOne(this.getQuery())
            .lean();
          const hasExistingSerial =
            existingDevice &&
            typeof existingDevice.serial_number === "string" &&
            existingDevice.serial_number.length > 0;
          if (!doc.serial_number && !hasExistingSerial) {
            return next(
              new HttpError(
                "Devices not part of the AirQo network must include a serial_number as a string.",
                httpStatus.BAD_REQUEST,
              ),
            );
          }
        }

        if (doc.name) doc.name = sanitizeName(doc.name);

        if (doc.access_code) {
          doc.access_code = accessCodeGenerator
            .generate({ length: 16, excludeSimilarCharacters: true })
            .toUpperCase();
        }

        const arrayFieldsToAddToSet = [
          "device_codes",
          "previous_sites",
          "groups",
          "pictures",
        ];
        arrayFieldsToAddToSet.forEach((field) => {
          if (doc[field]) {
            update.$addToSet = update.$addToSet || {};
            update.$addToSet[field] = { $each: doc[field] };
            delete doc[field];
          }
        });
      }

      next();
    } catch (error) {
      return next(error);
    }
  },
);

deviceSchema.methods = {
  _encryptKey(key) {
    let encryptedKey = cryptoJS.AES.encrypt(
      key,
      constants.KEY_ENCRYPTION_KEY,
    ).toString();
    return encryptedKey;
  },
  toJSON() {
    return {
      id: this._id,
      name: this.name,
      alias: this.alias,
      mobility: this.mobility,
      network: this.network,
      groups: this.groups,
      api_code: this.api_code,
      serial_number: this.serial_number,
      authRequired: this.authRequired,
      long_name: this.long_name,
      latitude: this.latitude,
      longitude: this.longitude,
      approximate_distance_in_km: this.approximate_distance_in_km,
      bearing_in_radians: this.bearing_in_radians,
      createdAt: this.createdAt,
      ISP: this.ISP,
      phoneNumber: this.phoneNumber,
      visibility: this.visibility,
      description: this.description,
      name_id: this.name_id,
      isPrimaryInLocation: this.isPrimaryInLocation,
      nextMaintenance: this.nextMaintenance,
      deployment_date: this.deployment_date,
      collocation: this.collocation,
      maintenance_date: this.maintenance_date,
      recall_date: this.recall_date,
      device_number: this.device_number,
      status: this.status,
      powerType: this.powerType,
      mountType: this.mountType,
      isActive: this.isActive,
      writeKey: this.writeKey,
      lastActive: this.lastActive,
      isOnline: this.isOnline,
      rawOnlineStatus: this.rawOnlineStatus,
      lastRawData: this.lastRawData,
      dateValidStatus: this.dateValidStatus || "unknown",
      isRetired: this.isRetired,
      readKey: this.readKey,
      pictures: this.pictures,
      site_id: this.site_id,
      host_id: this.host_id,
      height: this.height,
      device_codes: this.device_codes,
      category: this.category,
      access_code: this.access_code,
      cohorts: this.cohorts,
      owner_id: this.owner_id,
      claim_status: this.claim_status,
      claimed_at: this.claimed_at,
      claim_token_expires_at: this.claim_token_expires_at,
      onlineStatusAccuracy: this.onlineStatusAccuracy,
      grid_id: this.grid_id,
      deployment_type: this.deployment_type,
      mobility_metadata: this.mobility_metadata,
      device_categories: this.getDeviceCategories(),
    };
  },
  /**
   * Instance method that delegates to the static method
   * Ensures single source of truth
   */
  getDeviceCategories() {
    // Delegate to static method
    return this.constructor.computeDeviceCategories(this);
  },
};

deviceSchema.statics = {
  /**
   * Static method to compute device categories from a device document or plain object.
   * This is the single source of truth for category logic used by both instance methods
   * and aggregation pipelines.
   * @param {Object} deviceDoc - The device document (Mongoose doc or plain object)
   * @returns {Object} categories
   */
  computeDeviceCategories(deviceDoc) {
    return computeDeviceCategories(deviceDoc);
  },
  async register(args, next) {
    try {
      logObject("args", args);
      if (!args.name && !args.long_name) {
        // Check if both are missing
        return next(
          new HttpError(
            "Either name or long_name is required.",
            httpStatus.BAD_REQUEST,
          ),
        );
      }

      if (args.name) {
        args.name = sanitizeName(args.name);
        if (!args.long_name) args.long_name = args.name; // Derive long_name if missing
      } else {
        // if args.name is missing
        args.long_name = sanitizeName(args.long_name);
        args.name = args.long_name; // derive name from long_name
      }

      const device = new this(args); // Create instance AFTER processing name/long_name
      const createdDevice = await device.save();
      logObject("createdDevice", createdDevice);

      if (!createdDevice) {
        logger.error("Operation successful but device is not created");
        return next(
          new HttpError(
            "Internal Server Error",
            httpStatus.INTERNAL_SERVER_ERROR,
            { message: "operation successful but device not created" },
          ),
        );
      }

      return {
        success: true,
        message: "Successfully created the device",
        data: createdDevice._doc,
        status: httpStatus.CREATED,
      };
    } catch (error) {
      logObject("The error in the Device Model", error);

      let response = {};
      let message = "Validation errors for some of the provided fields";

      // Confirm "must be unique!" errors are real (see confirmUniqueConflicts).
      // A new document has nothing to exclude, so no filter is passed.
      let isGenuineConflict = false;
      if (error.name === "ValidationError") {
        try {
          isGenuineConflict = await confirmUniqueConflicts(this, error);
        } catch (recheckError) {
          logger.error(
            `🐛🐛 Device create uniqueness re-check failed -- ${recheckError.message}`,
          );
        }
      }

      if (error instanceof HttpError) {
        logger.error(
          `HTTP Error: ${error.message}, Status: ${error.statusCode}`,
        );
        response.message = error.message;
        response.details = error.details || {};
      } else if (isGenuineConflict) {
        // Mongoose unique/validation constraint — an expected business conflict,
        // not an internal failure. Log at WARN so Slack stays clean.
        logger.warn(`🐛 Device validation conflict -- ${stringify(error)}`);
        if (error.errors) {
          Object.entries(error.errors).forEach(([key, value]) => {
            response[key] = value.message;
          });
        }
      } else if (error.errors && error.name !== "ValidationError") {
        logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
        Object.entries(error.errors).forEach(([key, value]) => {
          response[key] = value.message;
        });
      } else {
        // Includes unconfirmed "must be unique!" errors (e.g. DB outage
        // during the uniqueness check): don't report them as duplicates.
        logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
        response.message = "An unexpected error occurred.";
      }

      return next(new HttpError(message, httpStatus.CONFLICT, response));
    }
  },
  async list({ _skip = 0, _limit = 1000, filter = {} } = {}, next) {
    try {
      const inclusionProjection = constants.DEVICES_INCLUSION_PROJECTION;
      const exclusionProjection = constants.DEVICES_EXCLUSION_PROJECTION(
        filter.path ? filter.path : "none",
      );

      if (!isEmpty(filter.path)) delete filter.path;
      if (!isEmpty(filter.dashboard)) delete filter.dashboard;
      if (!isEmpty(filter.summary)) delete filter.summary;

      let maxActivities = 500;
      if (!isEmpty(filter.maxActivities)) {
        const rawMax = Number(filter.maxActivities);
        if (Number.isFinite(rawMax) && rawMax > 0) {
          maxActivities = Math.min(rawMax, 1000);
        }
        delete filter.maxActivities;
      }

      const pipeline = await this.aggregate()
        .match(filter)
        .lookup({
          from: "sites",
          localField: "site_id",
          foreignField: "_id",
          as: "site",
        })
        .lookup({
          from: "hosts",
          localField: "host_id",
          foreignField: "_id",
          as: "host",
        })
        .lookup({
          from: "sites",
          localField: "previous_sites",
          foreignField: "_id",
          as: "previous_sites",
        })
        .lookup({
          from: "cohorts",
          localField: "cohorts",
          foreignField: "_id",
          as: "cohorts",
        })
        .lookup({
          from: "grids",
          localField: "site.grids",
          foreignField: "_id",
          as: "grids",
        })
        .lookup({
          from: "grids",
          localField: "grid_id",
          foreignField: "_id",
          as: "assigned_grid",
        })
        .lookup({
          from: "activities",
          let: { deviceId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device_id", "$$deviceId"] } } },
            { $sort: { createdAt: -1 } },
            {
              $project: {
                _id: 1,
                site_id: 1,
                device_id: 1,
                device: 1,
                activityType: 1,
                maintenanceType: 1,
                recallType: 1,
                date: 1,
                description: 1,
                nextMaintenance: 1,
                createdAt: 1,
                tags: 1,
              },
            },
            { $limit: maxActivities },
          ],
          as: "_act_by_id",
        })
        .lookup({
          from: "activities",
          let: { deviceName: "$name" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device", "$$deviceName"] } } },
            { $sort: { createdAt: -1 } },
            {
              $project: {
                _id: 1,
                site_id: 1,
                device_id: 1,
                device: 1,
                activityType: 1,
                maintenanceType: 1,
                recallType: 1,
                date: 1,
                description: 1,
                nextMaintenance: 1,
                createdAt: 1,
                tags: 1,
              },
            },
            { $limit: maxActivities },
          ],
          as: "_act_by_name",
        })
        .lookup({
          from: "activities",
          let: { deviceId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device_id", "$$deviceId"] }, activityType: "deployment" } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_dep_by_id",
        })
        .lookup({
          from: "activities",
          let: { deviceName: "$name" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device", "$$deviceName"] }, activityType: "deployment" } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_dep_by_name",
        })
        .lookup({
          from: "activities",
          let: { deviceId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device_id", "$$deviceId"] }, activityType: "maintenance" } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_mnt_by_id",
        })
        .lookup({
          from: "activities",
          let: { deviceName: "$name" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device", "$$deviceName"] }, activityType: "maintenance" } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_mnt_by_name",
        })
        .lookup({
          from: "activities",
          let: { deviceId: "$_id" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device_id", "$$deviceId"] }, activityType: { $in: ["recall", "recallment"] } } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_rcl_by_id",
        })
        .lookup({
          from: "activities",
          let: { deviceName: "$name" },
          pipeline: [
            { $match: { $expr: { $eq: ["$device", "$$deviceName"] }, activityType: { $in: ["recall", "recallment"] } } },
            { $sort: { createdAt: -1 } },
            { $limit: 1 },
          ],
          as: "_rcl_by_name",
        })
        .addFields({
          activities: {
            $slice: [
              {
                $sortArray: {
                  input: { $setUnion: ["$_act_by_id", "$_act_by_name"] },
                  sortBy: { createdAt: -1 },
                },
              },
              maxActivities,
            ],
          },
          latest_deployment_activity: {
            $slice: [{ $concatArrays: ["$_dep_by_id", "$_dep_by_name"] }, 1],
          },
          latest_maintenance_activity: {
            $slice: [{ $concatArrays: ["$_mnt_by_id", "$_mnt_by_name"] }, 1],
          },
          latest_recall_activity: {
            $slice: [{ $concatArrays: ["$_rcl_by_id", "$_rcl_by_name"] }, 1],
          },
          _act_by_id: "$$REMOVE",
          _act_by_name: "$$REMOVE",
          _dep_by_id: "$$REMOVE",
          _dep_by_name: "$$REMOVE",
          _mnt_by_id: "$$REMOVE",
          _mnt_by_name: "$$REMOVE",
          _rcl_by_id: "$$REMOVE",
          _rcl_by_name: "$$REMOVE",
        })
        .addFields({
          device_categories: {
            primary_category: { $ifNull: ["$category", "lowcost"] },
            // Priority: explicit deployment_type → grid_id (mobile) →
            // site_id (static) → null (un-deployed or unknown).
            deployment_category: {
              $switch: {
                branches: [
                  {
                    case: { $eq: ["$deployment_type", "mobile"] },
                    then: "mobile",
                  },
                  {
                    case: { $eq: ["$deployment_type", "static"] },
                    then: "static",
                  },
                  {
                    case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] },
                    then: "mobile",
                  },
                  {
                    case: { $ne: [{ $ifNull: ["$site_id", null] }, null] },
                    then: "static",
                  },
                ],
                default: null,
              },
            },

            // Returns the raw network value so the frontend can display it directly.
            // null when network is missing or empty string.
            // biome-ignore lint/suspicious/noThenProperty: MongoDB $cond uses a "then" key by design
            ownership_category: {
              $cond: {
                if: { $ne: [{ $ifNull: ["$network", ""] }, ""] },
                then: "$network",
                else: null,
              },
            },

            // Only meaningful for mobile devices — null for static.
            // Priority: movement_pattern → route_id → coverage_area → "mobile"
            // Uses the same deployment_category $switch so this flag is consistent
            // with deployment_category even on old devices where mobility was wrong.
            // biome-ignore lint/suspicious/noThenProperty: MongoDB $cond uses a "then" key by design
            mobile_category: {
              $cond: {
                if: {
                  $eq: [
                    {
                      $switch: {
                        branches: [
                          { case: { $eq: ["$deployment_type", "mobile"] }, then: "mobile" },
                          { case: { $eq: ["$deployment_type", "static"] }, then: "static" },
                          { case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] }, then: "mobile" },
                          { case: { $ne: [{ $ifNull: ["$site_id", null] }, null] }, then: "static" },
                        ],
                        default: null,
                      },
                    },
                    "mobile",
                  ],
                },
                then: {
                  $switch: {
                    branches: [
                      {
                        case: {
                          $and: [
                            {
                              $gt: [
                                {
                                  $ifNull: [
                                    "$mobility_metadata.movement_pattern",
                                    null,
                                  ],
                                },
                                null,
                              ],
                            },
                            {
                              $ne: [
                                {
                                  $ifNull: [
                                    "$mobility_metadata.movement_pattern",
                                    "",
                                  ],
                                },
                                "",
                              ],
                            },
                          ],
                        },
                        then: "$mobility_metadata.movement_pattern",
                      },
                      {
                        case: {
                          $and: [
                            {
                              $gt: [
                                {
                                  $ifNull: [
                                    "$mobility_metadata.route_id",
                                    null,
                                  ],
                                },
                                null,
                              ],
                            },
                            {
                              $ne: [
                                {
                                  $ifNull: ["$mobility_metadata.route_id", ""],
                                },
                                "",
                              ],
                            },
                          ],
                        },
                        then: "fixed-route",
                      },
                      {
                        case: {
                          $and: [
                            {
                              $gt: [
                                {
                                  $ifNull: [
                                    "$mobility_metadata.coverage_area",
                                    null,
                                  ],
                                },
                                null,
                              ],
                            },
                            {
                              $ne: [
                                {
                                  $ifNull: [
                                    "$mobility_metadata.coverage_area",
                                    "",
                                  ],
                                },
                                "",
                              ],
                            },
                          ],
                        },
                        then: "area-coverage",
                      },
                    ],
                    default: "mobile",
                  },
                },
                else: null,
              },
            },

            // Derived from deployment_category so consistent with old devices
            // where `mobility` was stored incorrectly.
            is_mobile: {
              $eq: [
                {
                  $switch: {
                    branches: [
                      { case: { $eq: ["$deployment_type", "mobile"] }, then: "mobile" },
                      { case: { $eq: ["$deployment_type", "static"] }, then: "static" },
                      { case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] }, then: "mobile" },
                      { case: { $ne: [{ $ifNull: ["$site_id", null] }, null] }, then: "static" },
                    ],
                    default: null,
                  },
                },
                "mobile",
              ],
            },
            // Explicitly checks "static" — a null deployment_category device is
            // neither is_mobile nor is_static (not the negation of is_mobile).
            is_static: {
              $eq: [
                {
                  $switch: {
                    branches: [
                      { case: { $eq: ["$deployment_type", "mobile"] }, then: "mobile" },
                      { case: { $eq: ["$deployment_type", "static"] }, then: "static" },
                      { case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] }, then: "mobile" },
                      { case: { $ne: [{ $ifNull: ["$site_id", null] }, null] }, then: "static" },
                    ],
                    default: null,
                  },
                },
                "static",
              ],
            },
            // Compare against resolved primary_category (via $ifNull) not raw $category,
            // so a device with no category correctly gets is_lowcost: true
            is_lowcost: {
              $eq: [{ $ifNull: ["$category", "lowcost"] }, "lowcost"],
            },
            is_bam: { $eq: [{ $ifNull: ["$category", "lowcost"] }, "bam"] },
            is_gas: { $eq: [{ $ifNull: ["$category", "lowcost"] }, "gas"] },

            // $setUnion guarantees uniqueness — prevents duplicates when
            // deployment_category and mobile_category resolve to the same value (e.g. "mobile")
            all_categories: {
              $setUnion: [
                [],
                {
                  $filter: {
                    input: {
                      $concatArrays: [
                        [{ $ifNull: ["$category", "lowcost"] }],
                        // Mirror deployment_category derivation so devices inferred
                        // as static/mobile via site_id/grid_id appear in all_categories.
                        [
                          {
                            $switch: {
                              branches: [
                                {
                                  case: {
                                    $eq: ["$deployment_type", "mobile"],
                                  },
                                  then: "mobile",
                                },
                                {
                                  case: {
                                    $eq: ["$deployment_type", "static"],
                                  },
                                  then: "static",
                                },
                                {
                                  case: {
                                    $ne: [
                                      { $ifNull: ["$grid_id", null] },
                                      null,
                                    ],
                                  },
                                  then: "mobile",
                                },
                                {
                                  case: {
                                    $ne: [
                                      { $ifNull: ["$site_id", null] },
                                      null,
                                    ],
                                  },
                                  then: "static",
                                },
                              ],
                              default: null,
                            },
                          },
                        ],
                        // Include network value when present
                        {
                          $cond: {
                            if: { $ne: [{ $ifNull: ["$network", ""] }, ""] },
                            then: ["$network"],
                            else: [],
                          },
                        },
                        // Include mobile_category when device is mobile
                        {
                          $cond: {
                            if: {
                              $eq: [
                                {
                                  $switch: {
                                    branches: [
                                      { case: { $eq: ["$deployment_type", "mobile"] }, then: "mobile" },
                                      { case: { $eq: ["$deployment_type", "static"] }, then: "static" },
                                      { case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] }, then: "mobile" },
                                      { case: { $ne: [{ $ifNull: ["$site_id", null] }, null] }, then: "static" },
                                    ],
                                    default: null,
                                  },
                                },
                                "mobile",
                              ],
                            },
                            then: [
                              {
                                $switch: {
                                  branches: [
                                    {
                                      case: {
                                        $and: [
                                          {
                                            $gt: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.movement_pattern",
                                                  null,
                                                ],
                                              },
                                              null,
                                            ],
                                          },
                                          {
                                            $ne: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.movement_pattern",
                                                  "",
                                                ],
                                              },
                                              "",
                                            ],
                                          },
                                        ],
                                      },
                                      then:
                                        "$mobility_metadata.movement_pattern",
                                    },
                                    {
                                      case: {
                                        $and: [
                                          {
                                            $gt: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.route_id",
                                                  null,
                                                ],
                                              },
                                              null,
                                            ],
                                          },
                                          {
                                            $ne: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.route_id",
                                                  "",
                                                ],
                                              },
                                              "",
                                            ],
                                          },
                                        ],
                                      },
                                      then: "fixed-route",
                                    },
                                    {
                                      case: {
                                        $and: [
                                          {
                                            $gt: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.coverage_area",
                                                  null,
                                                ],
                                              },
                                              null,
                                            ],
                                          },
                                          {
                                            $ne: [
                                              {
                                                $ifNull: [
                                                  "$mobility_metadata.coverage_area",
                                                  "",
                                                ],
                                              },
                                              "",
                                            ],
                                          },
                                        ],
                                      },
                                      then: "area-coverage",
                                    },
                                  ],
                                  default: "mobile",
                                },
                              },
                            ],
                            else: [],
                          },
                        },
                      ],
                    },
                    as: "cat",
                    cond: {
                      $and: [{ $gt: ["$$cat", null] }, { $ne: ["$$cat", ""] }],
                    },
                  },
                },
              ],
            },

            category_hierarchy: [
              {
                level: "equipment",
                category: { $ifNull: ["$category", "lowcost"] },
                description: {
                  $switch: {
                    branches: [
                      {
                        case: { $eq: ["$category", "lowcost"] },
                        then: "Low-cost sensor device",
                      },
                      {
                        case: { $eq: ["$category", "bam"] },
                        then: "Beta Attenuation Monitor (reference-grade)",
                      },
                      {
                        case: { $eq: ["$category", "gas"] },
                        then: "Gas sensor device",
                      },
                    ],
                    default: "Low-cost sensor device",
                  },
                },
              },
              {
                level: "deployment",
                // Mirrors deployment_category: explicit deployment_type wins, then
                // infer from location reference, fall back to null.
                category: {
                  $switch: {
                    branches: [
                      {
                        case: { $eq: ["$deployment_type", "mobile"] },
                        then: "mobile",
                      },
                      {
                        case: { $eq: ["$deployment_type", "static"] },
                        then: "static",
                      },
                      {
                        case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] },
                        then: "mobile",
                      },
                      {
                        case: { $ne: [{ $ifNull: ["$site_id", null] }, null] },
                        then: "static",
                      },
                    ],
                    default: null,
                  },
                },
                description: {
                  $switch: {
                    branches: [
                      {
                        case: { $eq: ["$deployment_type", "mobile"] },
                        then: "Mobile deployment (vehicle-mounted, grid-based)",
                      },
                      {
                        case: { $eq: ["$deployment_type", "static"] },
                        then: "Static deployment (fixed location, site-based)",
                      },
                      {
                        case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] },
                        then: "Mobile deployment (vehicle-mounted, grid-based)",
                      },
                      {
                        case: { $ne: [{ $ifNull: ["$site_id", null] }, null] },
                        then: "Static deployment (fixed location, site-based)",
                      },
                    ],
                    default: null,
                  },
                },
              },
            ],

            category_relationships: {
              note:
                "Mobile devices can belong to any equipment category (lowcost, bam, or gas)",
              mobile_is_subcategory_of: {
                $cond: [
                  {
                    $eq: [
                      {
                        $switch: {
                          branches: [
                            { case: { $eq: ["$deployment_type", "mobile"] }, then: "mobile" },
                            { case: { $eq: ["$deployment_type", "static"] }, then: "static" },
                            { case: { $ne: [{ $ifNull: ["$grid_id", null] }, null] }, then: "mobile" },
                            { case: { $ne: [{ $ifNull: ["$site_id", null] }, null] }, then: "static" },
                          ],
                          default: null,
                        },
                      },
                      "mobile",
                    ],
                  },
                  { $ifNull: ["$category", "lowcost"] },
                  null,
                ],
              },
            },
          },

          total_activities: {
            $cond: [{ $isArray: "$activities" }, { $size: "$activities" }, 0],
          },
        })
        .sort({ createdAt: -1 })
        .project(inclusionProjection)
        .project(exclusionProjection)
        .skip(_skip)
        .limit(_limit)
        .allowDiskUse(true)
        .option({ maxTimeMS: 60000 });

      const response = await pipeline;

      if (!isEmpty(response)) {
        response.forEach((device) => {
          device.latest_deployment_activity =
            device.latest_deployment_activity?.length > 0
              ? device.latest_deployment_activity[0]
              : null;
          device.latest_maintenance_activity =
            device.latest_maintenance_activity?.length > 0
              ? device.latest_maintenance_activity[0]
              : null;
          device.latest_recall_activity =
            device.latest_recall_activity?.length > 0
              ? device.latest_recall_activity[0]
              : null;

          if (device.activities && device.activities.length > 0) {
            const activitiesByType = {};
            const latestActivitiesByType = {};
            device.activities.forEach((activity) => {
              const type = activity.activityType || "unknown";
              activitiesByType[type] = (activitiesByType[type] || 0) + 1;
              if (
                !latestActivitiesByType[type] ||
                new Date(activity.createdAt) >
                  new Date(latestActivitiesByType[type].createdAt)
              ) {
                latestActivitiesByType[type] = activity;
              }
            });
            device.activities_by_type = activitiesByType;
            device.latest_activities_by_type = latestActivitiesByType;
          } else {
            device.activities_by_type = {};
            device.latest_activities_by_type = {};
          }

          if (device.assigned_grid && device.assigned_grid.length > 0) {
            const grid = device.assigned_grid[0];
            device.assigned_grid = {
              _id: grid._id,
              name: grid.name,
              admin_level: grid.admin_level,
              long_name: grid.long_name,
            };
          } else {
            device.assigned_grid = null;
          }
        });

        return {
          success: true,
          message: "successfully retrieved the device details",
          data: response,
          status: httpStatus.OK,
        };
      } else {
        return {
          success: true,
          message: "no device details exist for this search, please crosscheck",
          status: httpStatus.OK,
          data: [],
        };
      }
    } catch (error) {
      logObject("error", error);
      logger.error(`🐛🐛 Internal Server Error -- ${stringify(error)}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
    }
  },

  async modify({ filter = {}, update = {}, opts = {} } = {}, next) {
    try {
      logText("we are now inside the modify function for devices....");
      const invalidKeys = ["name", "_id", "writeKey", "readKey", "network"];
      // Lifecycle fields may only be written by activity functions (deploy /
      // recall / maintain).  Block them here unless the caller explicitly opts
      // in via opts.allowLifecycleFields — activity callers set this flag.
      if (!opts.allowLifecycleFields) {
        invalidKeys.push(...constants.LIFECYCLE_FIELDS);
      }
      const sanitizedUpdate = sanitizeObject(update, invalidKeys);

      // Also strip protected fields nested inside Mongo update operators so a
      // payload like { $set: { status: "deployed" } } cannot bypass the guard.
      const ALWAYS_PROTECTED = ["network", ...invalidKeys];
      const UPDATE_OPERATORS = [
        "$set", "$unset", "$setOnInsert", "$rename",
        "$inc", "$mul", "$min", "$max",
        "$push", "$pull", "$addToSet", "$pullAll", "$bit",
      ];
      for (const op of UPDATE_OPERATORS) {
        if (sanitizedUpdate[op] && typeof sanitizedUpdate[op] === "object") {
          ALWAYS_PROTECTED.forEach((f) => delete sanitizedUpdate[op][f]);
          if (!opts.allowLifecycleFields) {
            constants.LIFECYCLE_FIELDS.forEach((f) => delete sanitizedUpdate[op][f]);
          }
        }
      }

      const options = { new: true, ...opts };

      if (sanitizedUpdate.access_code) {
        const access_code = accessCodeGenerator.generate({
          length: 16,
          excludeSimilarCharacters: true,
        });
        sanitizedUpdate.access_code = access_code.toUpperCase();
      }

      const updatedDevice = await this.findOneAndUpdate(
        filter,
        sanitizedUpdate,
        options,
      );

      if (updatedDevice) {
        let data = updatedDevice._doc;
        delete data.__v; // Exclude version key from response
        return {
          success: true,
          message: "Successfully modified the device",
          data,
          status: httpStatus.OK,
        };
      } else {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "Device does not exist, please crosscheck",
          }),
        );
      }
    } catch (error) {
      logObject("the error", error);
      let isGenuineConflict = false;
      if (error.name === "ValidationError") {
        try {
          isGenuineConflict = await confirmUniqueConflicts(this, error, filter);
        } catch (recheckError) {
          logger.error(
            `🐛🐛 Device update uniqueness re-check failed -- ${recheckError.message}`,
          );
        }
      }
      if (error.code === 11000) {
        // Duplicate-key error from the unique index itself (e.g. two updates
        // racing past the validator) — a real conflict, not an outage.
        const fields = error.keyValue || error.keyPattern || {};
        logger.warn(`🐛 Device update duplicate key -- ${error.message}`);
        const details = { message: error.message };
        Object.entries(fields).forEach(([key, value]) => {
          details[key] = `${value} must be unique!`;
        });
        return next(
          new HttpError(
            "Validation errors for some of the provided fields",
            httpStatus.CONFLICT,
            details,
          ),
        );
      }
      if (isGenuineConflict) {
        // Confirmed unique/validation constraint — an expected business
        // conflict, not an internal failure. Log at WARN so Slack stays clean.
        logger.warn(`🐛 Device update validation conflict -- ${error.message}`);
        const details = { message: error.message };
        if (error.errors) {
          Object.entries(error.errors).forEach(([key, value]) => {
            details[key] = value.message;
          });
        }
        return next(
          new HttpError(
            "Validation errors for some of the provided fields",
            httpStatus.CONFLICT,
            details,
          ),
        );
      }
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
    }
  },
  async bulkModify({ filter = {}, update = {}, opts = {} }, next) {
    try {
      // Sanitize update object
      const invalidKeys = ["name", "_id", "writeKey", "readKey"];
      if (!opts.allowLifecycleFields) {
        invalidKeys.push(...constants.LIFECYCLE_FIELDS);
      }
      const sanitizedUpdate = sanitizeObject(update, invalidKeys);

      // Also strip lifecycle fields nested inside Mongo update operators.
      if (!opts.allowLifecycleFields) {
        const UPDATE_OPERATORS = [
          "$set", "$unset", "$setOnInsert", "$rename",
          "$inc", "$mul", "$min", "$max",
          "$push", "$pull", "$addToSet", "$pullAll", "$bit",
        ];
        for (const op of UPDATE_OPERATORS) {
          if (sanitizedUpdate[op] && typeof sanitizedUpdate[op] === "object") {
            constants.LIFECYCLE_FIELDS.forEach((f) => delete sanitizedUpdate[op][f]);
          }
        }
      }

      // Handle special cases like access code generation
      if (sanitizedUpdate.access_code) {
        sanitizedUpdate.access_code = accessCodeGenerator
          .generate({
            length: 16,
            excludeSimilarCharacters: true,
          })
          .toUpperCase();
      }

      let updateOperation = { $set: { ...sanitizedUpdate } };

      if (update.groups) {
        // Check the original update object for groups
        updateOperation.$addToSet = { groups: { $each: update.groups } }; //Merge $addToSet
        delete updateOperation.$set.groups; // Delete .groups from the $set
      }

      // Perform bulk update with additional options
      const bulkUpdateResult = await this.updateMany(filter, updateOperation, {
        new: true,
        runValidators: true,
        ...opts,
      });

      if (bulkUpdateResult.nModified > 0) {
        return {
          success: true,
          message: `Successfully modified ${bulkUpdateResult.nModified} devices`,
          data: {
            modifiedCount: bulkUpdateResult.nModified,
            matchedCount: bulkUpdateResult.n,
          },
          status: httpStatus.OK,
        };
      } else {
        return {
          success: false,
          message: "No devices were updated",
          data: {
            modifiedCount: 0,
            matchedCount: bulkUpdateResult.n,
          },
          status: httpStatus.NOT_FOUND,
        };
      }
    } catch (error) {
      logObject("Bulk update error", error);
      logger.error(`🐛🐛 Bulk Modify Error -- ${error.message}`);

      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  async encryptKeys({ filter = {}, update = {} } = {}, next) {
    try {
      logObject("the filter", filter);
      let options = { new: true };
      let modifiedUpdate = update;
      validKeys = ["writeKey", "readKey"];
      Object.keys(modifiedUpdate).forEach(
        (key) => validKeys.includes(key) || delete modifiedUpdate[key],
      );

      logObject("modifiedUpdate", modifiedUpdate);
      if (update.writeKey) {
        let key = update.writeKey;
        modifiedUpdate.writeKey = cryptoJS.AES.encrypt(
          key,
          constants.KEY_ENCRYPTION_KEY,
        ).toString();
      }
      if (update.readKey) {
        let key = update.readKey;
        modifiedUpdate.readKey = cryptoJS.AES.encrypt(
          key,
          constants.KEY_ENCRYPTION_KEY,
        ).toString();
      }
      const updatedDevice = await this.findOneAndUpdate(
        filter,
        modifiedUpdate,
        options,
      ).exec();

      if (!isEmpty(updatedDevice)) {
        return {
          success: true,
          message: "successfully modified the device",
          data: updatedDevice._doc,
          status: httpStatus.OK,
        };
      } else if (isEmpty(updatedDevice)) {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "device does not exist, please crosscheck",
          }),
        );
      }
    } catch (error) {
      logObject("the error", error);
      logger.error(`🐛🐛 Internal Server Error -- ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message },
        ),
      );
    }
  },
  async remove({ filter = {} } = {}, next) {
    try {
      let options = {
        projection: {
          _id: 1,
          name: 1,
          device_number: 1,
          serial_number: 1,
          device_codes: 1,
          long_name: 1,
          category: 1,
        },
      };
      let removedDevice = await this.findOneAndRemove(filter, options).exec();

      if (!isEmpty(removedDevice)) {
        return {
          success: true,
          message: "successfully deleted device from the platform",
          data: removedDevice._doc,
          status: httpStatus.OK,
        };
      } else if (isEmpty(removedDevice)) {
        next(
          new HttpError("Bad Request Error", httpStatus.BAD_REQUEST, {
            message: "device does not exist, please crosscheck",
          }),
        );
      }
    } catch (error) {
      logger.error(`🐛🐛 Internal Server Error --- ${error.message}`);
      next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          {
            message: error.message,
          },
        ),
      );
    }
  },
};

const DeviceModel = (tenant) => {
  const defaultTenant = constants.DEFAULT_TENANT || "airqo";
  const dbTenant = isEmpty(tenant) ? defaultTenant : tenant;
  try {
    let devices = mongoose.model("devices");
    return devices;
  } catch (error) {
    let devices = getModelByTenant(dbTenant, "device", deviceSchema);
    return devices;
  }
};

module.exports = DeviceModel;
