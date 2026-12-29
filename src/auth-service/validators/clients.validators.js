// clients.validators.js
const { query, body, param, oneOf } = require("express-validator");
const mongoose = require("mongoose");
const ObjectId = mongoose.Types.ObjectId;
const constants = require("@config/constants");
const ClientModel = require("@models/Client");
const {
  CLIENT_EXEMPTION_FIELDS,
} = require("@utils/client-exemption.util");

const validateTenant = oneOf([
  query("tenant")
    .optional()
    .notEmpty()
    .withMessage("tenant should not be empty if provided")
    .trim()
    .toLowerCase()
    .bail()
    .isIn(constants.TENANTS)
    .withMessage("the tenant value is not among the expected ones"),
]);

const pagination = (req, res, next) => {
  const limit = parseInt(req.query.limit, 10);
  const skip = parseInt(req.query.skip, 10);
  req.query.limit = Number.isNaN(limit) || limit < 1 ? 100 : limit;
  req.query.skip = Number.isNaN(skip) || skip < 0 ? 0 : skip;
  next();
};

const list = [validateTenant];

const create = [
  validateTenant,
  [
    body("user_id")
      .exists()
      .withMessage("the user_id is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
    body("name")
      .exists()
      .withMessage("the name is missing in your request")
      .trim(),
    body("ip_address")
      .optional()
      .trim()
      .notEmpty()
      .withMessage("the ip_address must not be empty IF provided")
      .bail()
      .isIP()
      .withMessage("Invalid IP address"),
    body("ip_addresses")
      .optional()
      .custom((value) => Array.isArray(value))
      .withMessage("the ip_addresses should be an array")
      .bail()
      .notEmpty()
      .withMessage("the ip_addresses should not be empty IF provided"),
    body("ip_addresses.*").isIP().withMessage("Invalid IP address provided"),
    body("redirect_url")
      .optional()
      .notEmpty()
      .withMessage("the redirect_url cannot be empty if provided")
      .bail()
      .trim()
      .matches(constants.WHITE_SPACES_REGEX, "i")
      .withMessage("the redirect_url cannot have spaces in it")
      .bail()
      .isURL()
      .withMessage("the redirect_url is not a valid URL")
      .trim(),
  ],
];

const validateClientIdParam = oneOf([
  param("client_id")
    .exists()
    .withMessage("the client_id param is missing in the request")
    .bail()
    .notEmpty()
    .withMessage("this client_id cannot be empty")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("client_id must be an object ID")
    .bail()
    .customSanitizer((value) => {
      return ObjectId(value);
    }),
]);

const updateClientSecret = [validateTenant, validateClientIdParam];

const makeRequireSecretValidator = (fieldName) =>
  body(fieldName)
    .optional()
    .isBoolean()
    .withMessage(`${fieldName} must be a boolean value`)
    .toBoolean()
    .custom(async (value, { req }) => {
      if (value !== true) return true;
      const tenant =
        (req.query && req.query.tenant) || constants.DEFAULT_TENANT;
      const client_id = req.params && req.params.client_id;
      if (!client_id) throw new Error("client_id param is required");
      const client = await ClientModel(tenant).findOne(
        { _id: client_id },
        { client_secret: 1 },
      );
      if (!client || !client.client_secret) {
        throw new Error(
          `A client_secret must exist before enabling ${fieldName} — call PATCH /:client_id/secret first`,
        );
      }
      return true;
    });

const update = [
  validateTenant,
  validateClientIdParam,
  [
    body("client_id")
      .not()
      .exists()
      .withMessage("the client_id should not exist in the request body"),
    body("client_secret")
      .not()
      .exists()
      .withMessage("the client_secret should not exist in the request body"),
    body("name")
      .optional()
      .notEmpty()
      .withMessage("name should not be empty if provided")
      .trim(),
    body("ip_address")
      .optional()
      .trim()
      .notEmpty()
      .withMessage("the ip_address must not be empty IF provided")
      .bail()
      .isIP()
      .withMessage("Invalid IP address"),
    // An empty array is allowed on update so a client's IP allowlist can be
    // cleared; the stored list fully replaces the previous one.
    body("ip_addresses")
      .optional()
      .custom((value) => Array.isArray(value))
      .withMessage("the ip_addresses should be an array"),
    body("ip_addresses.*").isIP().withMessage("Invalid IP address provided"),
    body("redirect_url")
      .optional()
      .notEmpty()
      .withMessage("redirect_url should not be empty if provided")
      .trim()
      .matches(constants.WHITE_SPACES_REGEX, "i")
      .withMessage("the redirect_url cannot have spaces in it")
      .bail()
      .isURL()
      .withMessage("the redirect_url is not a valid URL")
      .trim(),
    makeRequireSecretValidator("requireClientSecret"),
    makeRequireSecretValidator("require_secret"),
  ],
];

const activateClient = [
  validateTenant,
  validateClientIdParam,
  [
    body("isActive")
      .exists()
      .withMessage("isActive field is missing")
      .bail()
      .notEmpty()
      .withMessage("isActive should not be empty if provided")
      .bail()
      .isBoolean()
      .withMessage("isActive should be a Boolean value")
      .trim(),
  ],
];

const activateClientRequest = [validateTenant, validateClientIdParam];

const declineClientActivation = [
  validateTenant,
  validateClientIdParam,
  [
    body("reason")
      .optional({ nullable: true })
      .isString()
      .withMessage("reason must be a string")
      .bail()
      .trim()
      .isLength({ max: 500 })
      .withMessage("reason must be at most 500 characters")
      .bail()
      // isLength() counts code points; the schema's maxlength counts String
      // length (emoji count as 2). Check that too, so nothing that passes
      // here fails on save with a 500.
      .custom((value) => value.length <= 500)
      .withMessage("reason must be at most 500 characters"),
  ],
];

const updateExemptions = [
  validateClientIdParam,
  [
    body("reason")
      .optional()
      .isString()
      .withMessage("reason must be a string")
      .bail()
      .custom((value) => value.trim() !== "" && value.trim().length <= 500)
      .withMessage("reason must be between 1 and 500 characters"),
    // One chain per field, so the generated API spec lists each of them.
    ...CLIENT_EXEMPTION_FIELDS.map((field) =>
      body(field)
        .optional()
        .isBoolean()
        .withMessage(`${field} must be a boolean`)
        .bail()
        .custom((value) => typeof value === "boolean")
        .withMessage(`${field} must be a boolean`),
    ),
    ...CLIENT_EXEMPTION_FIELDS.map((field) =>
      body(`${field}_expires_at`)
        .optional({ nullable: true })
        .isISO8601({ strict: true })
        .withMessage("must be a valid datetime, or null for no end date")
        .bail()
        .custom((value) => new Date(value) > new Date())
        .withMessage(`${field}_expires_at must be in the future`),
    ),
    body().custom((value) => {
      const sent = value || {};
      if (
        !CLIENT_EXEMPTION_FIELDS.some(
          (f) => f in sent || `${f}_expires_at` in sent,
        )
      ) {
        throw new Error(
          `provide at least one of: ${CLIENT_EXEMPTION_FIELDS.join(", ")}`,
        );
      }
      if (CLIENT_EXEMPTION_FIELDS.some((f) => value[f] === true) && !value.reason) {
        throw new Error("a reason is required when granting an exemption");
      }
      return true;
    }),
  ],
];

const deleteClient = [validateTenant, validateClientIdParam];

const getClientById = [validateTenant, validateClientIdParam];

module.exports = {
  tenant: validateTenant,
  pagination,
  list,
  create,
  updateClientSecret,
  update,
  activateClient,
  activateClientRequest,
  declineClientActivation,
  updateExemptions,
  deleteClient,
  getClientById,
};
