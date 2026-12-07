// users.validators.js
const { query, body, param, oneOf } = require("express-validator");
const mongoose = require("mongoose");
const constants = require("@config/constants");
const ObjectId = mongoose.Types.ObjectId;

const createInterestValidation = () => [
  body("interests")
    .optional()
    .customSanitizer((value) => {
      let interests = value;
      if (interests === null || interests === undefined || interests === "") {
        return [];
      }
      if (typeof interests === "string") {
        interests = interests.trim() ? [interests.trim()] : [];
      }

      if (!Array.isArray(interests)) {
        // Let the .isArray() validator catch it if it's not a convertible type
        return interests;
      }

      const interestMap = {
        "Health Professional": "health",
        "Software Developer": "software developer",
        "Community Champion": "community champion",
        "Environmental Scientist": "environmental",
        Student: "student",
        "Policy Maker": "policy maker",
        Researcher: "researcher",
        "Air Quality Partner": "air quality partner",
      };

      return interests
        .map((interest) => {
          if (typeof interest !== "string") return "";
          const trimmedInterest = interest.trim();
          return interestMap[trimmedInterest] || trimmedInterest.toLowerCase();
        })
        .filter(Boolean);
    })
    .isArray()
    .withMessage("interests should be an array")
    .custom((value) => {
      const validInterests = [
        "health",
        "software developer",
        "community champion",
        "environmental",
        "student",
        "policy maker",
        "researcher",
        "air quality partner",
      ];
      if (value && Array.isArray(value)) {
        for (let interest of value) {
          if (!validInterests.includes(interest)) {
            throw new Error(`${interest} is not a valid interest option`);
          }
        }
      }
      return true;
    }),
  body("interestsDescription")
    .optional()
    .isLength({ max: 1000 })
    .withMessage("Interests description cannot exceed 1000 characters")
    .trim(),
  body("country")
    .optional()
    .notEmpty()
    .withMessage("country should not be empty if provided")
    .trim(),
];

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

const statsBreakdown = [
  query("tenant")
    .optional()
    .notEmpty()
    .withMessage("tenant should not be empty if provided")
    .trim()
    .toLowerCase()
    .bail()
    .isIn(constants.TENANTS)
    .withMessage("the tenant value is not among the expected ones"),
  query("months")
    .optional()
    .isInt({ min: 1, max: 36 })
    .withMessage("months must be an integer between 1 and 36")
    .toInt(),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 50 })
    .withMessage("limit must be an integer between 1 and 50")
    .toInt(),
];

const statsExport = [
  query("tenant")
    .optional()
    .notEmpty()
    .withMessage("tenant should not be empty if provided")
    .trim()
    .toLowerCase()
    .bail()
    .isIn(constants.TENANTS)
    .withMessage("the tenant value is not among the expected ones"),
  query("segment")
    .exists()
    .withMessage("segment is required")
    .bail()
    .trim()
    .toLowerCase()
    .isIn(["total", "active", "verified", "api"])
    .withMessage("segment must be one of: total, active, verified, api"),
  query("exclude_unsubscribed")
    .optional()
    .isBoolean()
    .withMessage("exclude_unsubscribed must be true or false")
    .toBoolean(),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 1000 })
    .withMessage("limit must be an integer between 1 and 1000")
    .toInt(),
  query("skip")
    .optional()
    .isInt({ min: 0 })
    .withMessage("skip must be a non-negative integer")
    .toInt(),
];

const validateAirqoTenantOnly = oneOf([
  query("tenant")
    .optional()
    .notEmpty()
    .withMessage("tenant should not be empty if provided")
    .trim()
    .toLowerCase()
    .bail()
    .isIn(["airqo"])
    .withMessage("the tenant value is not among the expected ones"),
]);

const pagination = (req, res, next) => {
  const limit = parseInt(req.query.limit, 10);
  const skip = parseInt(req.query.skip, 10);
  if (Number.isNaN(limit) || limit < 1) {
    req.query.limit = 100;
  } else if (limit > 500) {
    req.query.limit = 500;
  }
  if (Number.isNaN(skip) || skip < 0) {
    req.query.skip = 0;
  }
  next();
};

const deleteMobileUserData = [
  param("userId")
    .exists()
    .withMessage("the userId is missing in the request")
    .bail(),
  param("token")
    .exists()
    .withMessage("The deletion token is missing in the request")
    .bail(),
];

const login = [
  validateTenant,
  [
    body("userName")
      .exists()
      .withMessage("the userName must be provided")
      .bail()
      .notEmpty()
      .withMessage("userName should not be empty")
      .trim(),
    body("password")
      .exists()
      .withMessage("the password must be provided")
      .bail()
      .notEmpty()
      .withMessage("password should not be empty"),
  ],
];

const loginLegacyCompatible = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("email is required")
      .bail()
      .notEmpty()
      .withMessage("email should not be empty")
      .bail()
      .isEmail()
      .withMessage("Invalid email format")
      .trim(),
    body("password")
      .exists()
      .withMessage("password is required")
      .bail()
      .notEmpty()
      .withMessage("password should not be empty"),
  ],
];

const validStrategies = Object.values(constants.TOKEN_STRATEGIES);

const loginEnhanced = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("email is required")
      .bail()
      .notEmpty()
      .withMessage("email should not be empty")
      .bail()
      .isEmail()
      .withMessage("Invalid email format")
      .trim(),
    body("password")
      .exists()
      .withMessage("password is required")
      .bail()
      .notEmpty()
      .withMessage("password should not be empty"),
    body("preferredStrategy")
      .optional()
      .notEmpty()
      .withMessage("preferredStrategy should not be empty if provided")
      .bail()
      .isIn(validStrategies)
      .withMessage(
        `Invalid token strategy provided. Valid strategies are: ${validStrategies.join(
          ", ",
        )}`,
      ),
    body("includeDebugInfo")
      .optional()
      .isBoolean()
      .withMessage("includeDebugInfo must be a boolean"),
  ],
];

const emailLogin = [
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address"),
  ],
];

const emailAuth = [
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address"),
  ],
  [
    param("purpose")
      .optional()
      .notEmpty()
      .withMessage("The purpose should not be empty if provided"),
  ],
];

const completeEmailLogin = [
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address"),
    body("token")
      .exists()
      .withMessage("the token must be provided")
      .bail()
      .notEmpty()
      .withMessage("the token should not be empty"),
  ],
];

const firebaseLookup = oneOf([
  body("email")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the email",
    )
    .bail()
    .notEmpty()
    .withMessage("the email must not be empty if provided")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address"),
  body("phoneNumber")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the phoneNumber",
    )
    .bail()
    .notEmpty()
    .withMessage("the phoneNumber must not be empty if provided")
    .bail()
    .isMobilePhone()
    .withMessage("the phoneNumber must be valid"),
]);

const firebaseCreate = oneOf([
  body("email")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the email",
    )
    .bail()
    .notEmpty()
    .withMessage("the email must not be empty if provided")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address"),
  body("phoneNumber")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the phoneNumber",
    )
    .bail()
    .notEmpty()
    .withMessage("the phoneNumber must not be empty if provided")
    .bail()
    .isMobilePhone()
    .withMessage("the phoneNumber must be valid"),
]);

const firebaseLogin = oneOf([
  body("email")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the email",
    )
    .bail()
    .notEmpty()
    .withMessage("the email must not be empty if provided")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address"),
  body("phoneNumber")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the phoneNumber",
    )
    .bail()
    .notEmpty()
    .withMessage("the phoneNumber must not be empty if provided")
    .bail()
    .isMobilePhone()
    .withMessage("the phoneNumber must be valid"),
]);

const firebaseSignup = oneOf([
  body("email")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the email",
    )
    .bail()
    .notEmpty()
    .withMessage("the email must not be empty if provided")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address"),
  body("phoneNumber")
    .exists()
    .withMessage(
      "the user identifier is missing in request, consider using the phoneNumber",
    )
    .bail()
    .notEmpty()
    .withMessage("the phoneNumber must not be empty if provided")
    .bail()
    .isMobilePhone()
    .withMessage("the phoneNumber must be valid"),
]);

const syncAnalyticsAndMobile = [
  oneOf([
    body("firebase_uid")
      .exists()
      .withMessage(
        "the firebase_uid is missing in body, consider using firebase_uid",
      )
      .bail()
      .notEmpty()
      .withMessage("the firebase_uid must not be empty")
      .bail()
      .trim(),
    body("email")
      .exists()
      .withMessage("the email is missing in body, consider using email")
      .bail()
      .notEmpty()
      .withMessage("the email is missing in body, consider using email")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address"),
  ]),
  body("phoneNumber")
    .optional()
    .notEmpty()
    .withMessage("the phoneNumber must not be empty if provided")
    .bail()
    .isMobilePhone()
    .withMessage("the phoneNumber must be valid"),
  body("firstName")
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage("firstName cannot exceed 100 characters"),
  body("lastName")
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage("lastName cannot exceed 100 characters"),
];

const emailReport = oneOf([
  body("senderEmail")
    .exists()
    .withMessage("senderEmail is missing in your request")
    .bail()
    .notEmpty()
    .withMessage("senderEmail should not be empty")
    .bail()
    .isEmail()
    .withMessage("senderEmail is not valid"),

  body("recepientEmails").isArray().withMessage("emails should be an array"),

  body("recepientEmails.*")
    .exists()
    .withMessage("An email is missing in the array")
    .bail()
    .notEmpty()
    .withMessage("An email in the array is empty")
    .bail()
    .isEmail()
    .withMessage("One or more emails in the array are not valid"),
]);

const firebaseVerify = [
  validateTenant,
  [
    body("token")
      .exists()
      .withMessage("the token is missing in the request body")
      .bail()
      .notEmpty()
      .withMessage("the token should not be empty")
      .trim(),
  ],
  oneOf([
    body("email")
      .exists()
      .withMessage(
        "a user identifier is missing in request, consider using email",
      )
      .bail()
      .notEmpty()
      .withMessage("the email should not be empty")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address"),
    body("phoneNumber")
      .exists()
      .withMessage(
        "a user identifier is missing in request, consider using phoneNumber",
      )
      .bail()
      .notEmpty()
      .withMessage("the phoneNumber should not be empty")
      .bail()
      .isMobilePhone()
      .withMessage("the phoneNumber must be valid"),
  ]),
];

const verifyEmail = [
  validateTenant,

  [
    param("user_id")
      .exists()
      .withMessage("the user ID param is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user ID must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
    param("token")
      .exists()
      .withMessage("the token param is missing in the request")
      .bail()
      .trim(),
  ],
];

const verifyMobileEmail = [
  validateTenant,
  [
    param("token")
      .exists()
      .withMessage("Token is required")
      .bail()
      .notEmpty()
      .withMessage("the token should not be empty")
      .bail()
      .isNumeric()
      .withMessage("Token must be numeric")
      .bail()
      .isLength({ min: 5, max: 5 })
      .withMessage("Token must be 5 digits")
      .trim(),
    body("email")
      .exists()
      .withMessage("email is missing in your request")
      .bail()
      .notEmpty()
      .withMessage("the email should not be empty")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
  ],
];

const registerUser = [
  validateTenant,
  [
    body("firstName")
      .exists()
      .withMessage("firstName is missing in your request")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("firstName should not be empty")
      .bail()
      .isLength({ max: 100 })
      .withMessage("firstName cannot exceed 100 characters"),
    body("lastName")
      .exists()
      .withMessage("lastName is missing in your request")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("lastName should not be empty")
      .bail()
      .isLength({ max: 100 })
      .withMessage("lastName cannot exceed 100 characters"),
    body("email")
      .exists()
      .withMessage("email is missing in your request")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("organization")
      .exists()
      .withMessage("organization is missing in your request")
      .bail()
      .trim(),
    body("long_organization")
      .exists()
      .withMessage("long_organization is missing in your request")
      .bail()
      .trim(),
    body("privilege")
      .optional()
      .notEmpty()
      .withMessage("privilege should not be empty if provided")
      .bail()
      .isIn(["admin", "netmanager", "user", "super"])
      .withMessage("the privilege value is not among the expected ones")
      .trim(),
    ...createInterestValidation(),
  ],
];

const createUser = [
  validateTenant,
  [
    body("firstName")
      .exists()
      .withMessage("firstName is missing in your request")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("firstName should not be empty")
      .bail()
      .isLength({ max: 100 })
      .withMessage("firstName cannot exceed 100 characters"),
    body("lastName")
      .exists()
      .withMessage("lastName is missing in your request")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("lastName should not be empty")
      .bail()
      .isLength({ max: 100 })
      .withMessage("lastName cannot exceed 100 characters"),
    body("category")
      .exists()
      .withMessage("category is missing in your request")
      .bail()
      .isIn(["individual", "organisation"])
      .withMessage(
        "the category value is not among the expected ones: individual, organisation",
      )
      .trim(),
    body("email")
      .exists()
      .withMessage("email is missing in your request")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .bail()
      .customSanitizer((value) => {
        return value.toLowerCase().trim();
      }),
    body("organization")
      .optional()
      .notEmpty()
      .withMessage("organization should not be empty if provided")
      .bail()
      .trim(),
    body("long_organization")
      .optional()
      .notEmpty()
      .withMessage("long_organization should not be empty if provided")
      .bail()
      .trim(),
    body("privilege")
      .optional()
      .notEmpty()
      .withMessage("privilege should not be empty if provided")
      .bail()
      .isIn(["admin", "netmanager", "user", "super"])
      .withMessage("the privilege value is not among the expected ones")
      .trim(),
    body("password")
      .exists()
      .withMessage("password is missing in your request")
      .bail()
      .trim()
      .isLength({ min: 6, max: 30 })
      .withMessage("Password must be between 6 and 30 characters long")
      .bail()
      .matches(constants.PASSWORD_REGEX)
      .withMessage(
        "Password must contain at least one letter and one number. Special characters (@#?!$%^&*,.()+_-) are allowed.",
      ),
    ...createInterestValidation(),
  ],
];

// Optional opt-in flag: sign out every existing session (true/false).
const optionalSessionFlag = (field) =>
  body(field)
    .optional()
    .isBoolean()
    .withMessage(`${field} must be true or false`)
    .toBoolean();

const updatePasswordViaEmail = [
  validateTenant,
  [
    body("resetPasswordToken")
      .exists()
      .withMessage("the resetPasswordToken must be provided")
      .trim(),
    body("password")
      .exists()
      .withMessage("the password must be provided")
      .trim(),
    optionalSessionFlag("revokeSessions"),
  ],
];

const updatePassword = [
  validateTenant,
  [
    body("old_password")
      .exists()
      .withMessage("the old_password must be provided")
      .trim(),
    body("password")
      .exists()
      .withMessage("the password must be provided")
      .trim(),
    optionalSessionFlag("revokeSessions"),
  ],
];

const forgotPassword = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("version")
      .optional()
      .notEmpty()
      .withMessage("version should not be empty IF provided")
      .trim()
      .bail()
      .isNumeric()
      .withMessage("the provided version should be a number"),
    body("slug")
      .optional()
      .trim()
      .notEmpty()
      .withMessage("Invalid slug parameter. Must be a non-empty string."),
  ],
];

const updateUser = [
  validateTenant,
  [
    query("id")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using id",
      )
      .bail()
      .trim()
      .isMongoId()
      .withMessage("id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
  [
    body("firstName")
      .optional()
      .isString()
      .withMessage("firstName must be a string")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("firstName should not be empty IF provided")
      .bail()
      .isLength({ max: 100 })
      .withMessage("firstName cannot exceed 100 characters"),
    body("lastName")
      .optional()
      .isString()
      .withMessage("lastName must be a string")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("lastName should not be empty IF provided")
      .bail()
      .isLength({ max: 100 })
      .withMessage("lastName cannot exceed 100 characters"),
    body("phoneNumber")
      .optional()
      .notEmpty()
      .withMessage("the phoneNumber should not be empty IF provided")
      .bail()
      .isMobilePhone()
      .withMessage("the phoneNumber must be valid"),
    body("networks")
      .optional()
      .custom((value) => {
        return Array.isArray(value);
      })
      .withMessage("the networks should be an array")
      .bail()
      .notEmpty()
      .withMessage("the networks should not be empty"),
    body("networks.*")
      .optional()
      .isMongoId()
      .withMessage("each network should be an object ID"),
    ...createInterestValidation(),
  ],
];

const updateUserById = [
  validateTenant,
  [
    param("user_id")
      .exists()
      .withMessage("the user ID parameter is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
  [
    body("firstName")
      .optional()
      .isString()
      .withMessage("firstName must be a string")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("firstName should not be empty IF provided")
      .bail()
      .isLength({ max: 100 })
      .withMessage("firstName cannot exceed 100 characters"),
    body("lastName")
      .optional()
      .isString()
      .withMessage("lastName must be a string")
      .bail()
      .trim()
      .notEmpty()
      .withMessage("lastName should not be empty IF provided")
      .bail()
      .isLength({ max: 100 })
      .withMessage("lastName cannot exceed 100 characters"),
    body("phoneNumber")
      .optional()
      .notEmpty()
      .withMessage("the phoneNumber should not be empty IF provided")
      .bail()
      .isMobilePhone()
      .withMessage("the phoneNumber must be valid"),
    body("networks")
      .optional()
      .custom((value) => {
        return Array.isArray(value);
      })
      .withMessage("the networks should be an array")
      .bail()
      .notEmpty()
      .withMessage("the networks should not be empty"),
    body("networks.*")
      .optional()
      .isMongoId()
      .withMessage("each network should be an object ID"),
  ],
  ...createInterestValidation(),
];

const deleteUser = [
  validateTenant,
  [
    query("id")
      .exists()
      .withMessage("the user ID must be provided")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
];

const deleteUserById = [
  validateTenant,
  [
    param("user_id")
      .exists()
      .withMessage("the user ID parameter is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
];

const newsletterSubscribe = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("tags")
      .optional()
      .notEmpty()
      .withMessage("the tags should not be empty if provided")
      .bail()
      .custom((value) => {
        return Array.isArray(value);
      })
      .withMessage("the tags should be an array"),
    body("firstName")
      .optional()
      .notEmpty()
      .withMessage("the provided firstName should not be empty IF provided")
      .bail()
      .trim()
      .isLength({ max: 100 })
      .withMessage("firstName cannot exceed 100 characters"),
    body("lastName")
      .optional()
      .notEmpty()
      .withMessage("the provided lastName should not be empty IF provided")
      .bail()
      .trim()
      .isLength({ max: 100 })
      .withMessage("lastName cannot exceed 100 characters"),
    body("address")
      .optional()
      .notEmpty()
      .withMessage("the provided address should not be empty IF provided")
      .bail()
      .trim(),
    body("city")
      .optional()
      .notEmpty()
      .withMessage("the provided city should not be empty IF provided")
      .bail()
      .trim(),
    body("state")
      .optional()
      .notEmpty()
      .withMessage("the provided state should not be empty IF provided")
      .bail()
      .trim(),
    body("zipCode")
      .optional()
      .notEmpty()
      .withMessage("the provided zipCode should not be empty IF provided")
      .bail()
      .trim(),
  ],
];

const newsletterResubscribe = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
  ],
];

const newsletterUnsubscribe = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("the email must be provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
  ],
];

const cache = [validateAirqoTenantOnly];

const subscribeToNotifications = [
  validateAirqoTenantOnly,
  oneOf([
    body("email")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the email",
      )
      .bail()
      .notEmpty()
      .withMessage("the email must not be empty if provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("user_id")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the user_id",
      )
      .bail()
      .notEmpty()
      .withMessage("the user_id must not be empty if provided")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user_id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ]),
  [
    param("type")
      .exists()
      .withMessage("the type must be provided")
      .bail()
      .notEmpty()
      .withMessage("the type should not be empty if provided")
      .bail()
      .trim()
      .toLowerCase()
      .isIn(["email", "phone", "push", "text"])
      .withMessage(
        "the type value is not among the expected ones: email, phone, push and text",
      ),
  ],
];

const unSubscribeFromNotifications = [
  validateAirqoTenantOnly,
  oneOf([
    body("email")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the email",
      )
      .bail()
      .notEmpty()
      .withMessage("the email must not be empty if provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("user_id")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the user_id",
      )
      .bail()
      .notEmpty()
      .withMessage("the user_id must not be empty if provided")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user_id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ]),
  [
    param("type")
      .exists()
      .withMessage("the type must be provided")
      .bail()
      .notEmpty()
      .withMessage("the type should not be empty if provided")
      .bail()
      .trim()
      .toLowerCase()
      .isIn(["email", "phone", "push", "text"])
      .withMessage(
        "the type value is not among the expected ones: email, phone, push and text",
      ),
  ],
];

const notificationStatus = [
  validateAirqoTenantOnly,
  oneOf([
    body("email")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the email",
      )
      .bail()
      .notEmpty()
      .withMessage("the email must not be empty if provided")
      .bail()
      .isEmail()
      .withMessage("this is not a valid email address")
      .trim(),
    body("user_id")
      .exists()
      .withMessage(
        "the user identifier is missing in request, consider using the user_id",
      )
      .bail()
      .notEmpty()
      .withMessage("the user_id must not be empty if provided")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user_id must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ]),
  [
    param("type")
      .exists()
      .withMessage("the type must be provided")
      .bail()
      .notEmpty()
      .withMessage("the type should not be empty if provided")
      .bail()
      .trim()
      .toLowerCase()
      .isIn(["email", "phone", "push", "text"])
      .withMessage(
        "the type value is not among the expected ones: email, phone, push and text",
      ),
  ],
];

const getUser = [
  validateTenant,
  [
    param("user_id")
      .exists()
      .withMessage("the user ID param is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user ID must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
];

const getEnhancedProfileForUser = [
  validateTenant,
  [
    param("user_id")
      .exists()
      .withMessage("the user ID param is missing in the request")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("the user ID must be an object ID")
      .bail()
      .customSanitizer((value) => {
        return ObjectId(value);
      }),
  ],
];

const resetPasswordRequest = [
  body("email")
    .exists()
    .withMessage("Email is required")
    .isEmail()
    .withMessage("Invalid email format")
    .trim(),
  //Potentially add tenant validation here as well, using the oneOf approach if necessary
];

const checkEmail = [
  body("email")
    .exists()
    .withMessage("Email is required")
    .trim()
    .isEmail()
    .withMessage("Invalid email format"),
];

const setPassword = [
  body("password")
    .exists()
    .withMessage("password is required")
    .bail()
    .trim()
    .isLength({ min: 6, max: 30 })
    .withMessage("Password must be between 6 and 30 characters long")
    .bail()
    .matches(constants.PASSWORD_REGEX)
    .withMessage(
      "Password must contain at least one letter and one number. Special characters (@#?!$%^&*,.()+_-) are allowed.",
    ),
  body("confirmPassword")
    .exists()
    .withMessage("confirmPassword is required")
    .bail()
    .trim()
    .custom((value, { req }) => {
      if (value !== (req.body.password || "").trim()) {
        throw new Error("Passwords do not match");
      }
      return true;
    }),
];

const exchangeOAuthCode = [
  body("code")
    .exists()
    .withMessage("code is required")
    .bail()
    .isString()
    .withMessage("code must be a string")
    .bail()
    .matches(/^[A-Za-z0-9_-]{20,128}$/)
    .withMessage("code is malformed"),
  body("code_verifier")
    .optional()
    .isString()
    .withMessage("code_verifier must be a string")
    .bail()
    .matches(/^[A-Za-z0-9._~-]{43,128}$/)
    .withMessage("code_verifier must be 43-128 characters (RFC 7636)"),
];

const resetPassword = [
  param("token")
    .exists()
    .withMessage("Token is required")
    .bail()
    .isNumeric()
    .withMessage("Token must be numeric")
    .isLength({ min: 6, max: 6 })
    .withMessage("Token must be 6 digits")
    .trim(),
  body("password")
    .exists()
    .withMessage("Password is required")
    .bail()
    .trim()
    .isLength({ min: 6 })
    .withMessage("Password must be at least 6 characters long")
    .bail()
    .matches(constants.PASSWORD_REGEX)
    .withMessage(
      "Password must be at least 6 characters long and contain at least one letter and one number. Special characters (@#?!$%^&*,.()+_-) are allowed.",
    ),
  body("confirmPassword")
    .exists()
    .withMessage("Confirm Password is required")
    .bail()
    .trim()
    .custom((value, { req }) => {
      if (value !== req.body.password) {
        throw new Error("Passwords do not match");
      }
      return true;
    }),
  optionalSessionFlag("revokeSessions"),
];

const revokeOwnSessions = [
  validateTenant,
  [optionalSessionFlag("keepCurrentSession")],
];

const revokeUserSessions = [
  validateTenant,
  [
    param("user_id")
      .exists()
      .withMessage("the user_id must be provided")
      .bail()
      .trim()
      .isMongoId()
      .withMessage("user_id must be an object ID"),
  ],
];

const getOrganizationBySlug = [
  param("org_slug")
    .exists()
    .withMessage("Organization slug is required")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("Organization slug cannot be empty")
    .bail()
    .isAlphanumeric("en-US", { ignore: "-_" })
    .withMessage(
      "Organization slug must be alphanumeric with optional hyphens and underscores",
    ),
];

const registerViaOrgSlug = [
  param("org_slug")
    .exists()
    .withMessage("Organization slug is required")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("Organization slug cannot be empty")
    .bail()
    .isAlphanumeric("en-US", { ignore: "-_" })
    .withMessage(
      "Organization slug must be alphanumeric with optional hyphens and underscores",
    ),
  body("firstName")
    .exists()
    .withMessage("firstName is missing in your request")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("firstName should not be empty")
    .bail()
    .isLength({ max: 100 })
    .withMessage("firstName cannot exceed 100 characters"),
  body("lastName")
    .exists()
    .withMessage("lastName is missing in your request")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("lastName should not be empty")
    .bail()
    .isLength({ max: 100 })
    .withMessage("lastName cannot exceed 100 characters"),
  body("email")
    .exists()
    .withMessage("email is missing in your request")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address")
    .trim(),
  body("password")
    .exists()
    .withMessage("password is missing in your request")
    .bail()
    .trim()
    .isLength({ min: 6, max: 30 })
    .withMessage("Password must be between 6 and 30 characters long")
    .bail()
    .matches(constants.PASSWORD_REGEX)
    .withMessage(
      "Password must contain at least one letter and one number. Special characters (@#?!$%^&*,.()+_-) are allowed.",
    ),
  body("captchaToken")
    .optional()
    .notEmpty()
    .withMessage("captchaToken should not be empty if provided"),
  ...createInterestValidation(),
];

const userCleanup = [
  validateTenant,
  [
    body("cleanupType")
      .exists()
      .withMessage("cleanupType is required")
      .bail()
      .isIn([
        "fix-missing-group-roles",
        "fix-email-casing",
        "fix-email-casing-all-collections",
      ])
      .withMessage("Invalid cleanupType specified"),
    body("dryRun")
      .optional()
      .isBoolean()
      .withMessage("dryRun must be a boolean value")
      .bail()
      .toBoolean(),
  ],
];

const generateToken = [
  validateTenant,
  [
    body("userId")
      .exists()
      .withMessage("userId is required")
      .bail()
      .notEmpty()
      .withMessage("userId should not be empty")
      .bail()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
    body("strategy")
      .optional()
      .notEmpty()
      .withMessage("strategy should not be empty if provided")
      .bail()
      .isIn(validStrategies)
      .withMessage(
        `Invalid token strategy provided. Valid strategies are: ${validStrategies.join(
          ", ",
        )}`,
      ),
    body("options")
      .optional()
      .isObject()
      .withMessage("options must be an object"),
  ],
];

const updateTokenStrategy = [
  validateTenant,
  [
    body("userId")
      .optional()
      .notEmpty()
      .withMessage("userId should not be empty if provided")
      .bail()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
    body("strategy")
      .exists()
      .withMessage("strategy is required")
      .bail()
      .notEmpty()
      .withMessage("strategy should not be empty")
      .bail()
      .isIn(validStrategies)
      .withMessage(
        `Invalid token strategy provided. Valid strategies are: ${validStrategies.join(
          ", ",
        )}`,
      ),
  ],
];

const refreshPermissions = [
  validateTenant,
  [
    body("userId")
      .optional()
      .notEmpty()
      .withMessage("userId should not be empty if provided")
      .bail()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
    body("strategy")
      .optional()
      .notEmpty()
      .withMessage("strategy should not be empty if provided")
      .bail()
      .isIn(validStrategies)
      .withMessage(
        `Invalid token strategy provided. Valid strategies are: ${validStrategies.join(
          ", ",
        )}`,
      ),
  ],
];

const analyzeTokenStrategies = [
  validateTenant,
  [
    param("userId")
      .exists()
      .withMessage("userId is required")
      .bail()
      .notEmpty()
      .withMessage("userId should not be empty")
      .bail()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
  ],
];

const getContextPermissions = [
  validateTenant,
  [
    query("userId")
      .optional()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
    query("contextId")
      .optional()
      .isMongoId()
      .withMessage("contextId must be a valid Mongo ID"),
    query("contextType")
      .optional()
      .isIn(["group"])
      .withMessage("contextType must be 'group'"),
  ],
];

const debugPermissions = [
  validateTenant,
  [
    param("userId")
      .exists()
      .withMessage("userId is required")
      .bail()
      .notEmpty()
      .withMessage("userId should not be empty")
      .bail()
      .isMongoId()
      .withMessage("userId must be a valid Mongo ID"),
  ],
];

const initiateAccountDeletion = [
  validateTenant,
  [
    body("email")
      .exists()
      .withMessage("email is required")
      .bail()
      .notEmpty()
      .withMessage("email should not be empty")
      .bail()
      .isEmail()
      .withMessage("Invalid email format")
      .trim(),
  ],
];

const confirmAccountDeletion = [
  validateTenant,
  [
    param("token")
      .exists()
      .withMessage("The deletion token is missing in the request")
      .bail()
      .notEmpty()
      .withMessage("token should not be empty")
      .trim()
      .isHexadecimal()
      .withMessage("token must be a hexadecimal string")
      .isLength({ min: 40, max: 40 })
      .withMessage("token must be 40 characters long"),
  ],
];

const confirmMobileAccountDeletion = [
  validateTenant,
  [
    body("token")
      .exists()
      .withMessage("The deletion token is missing in the request")
      .bail()
      .notEmpty()
      .withMessage("token should not be empty")
      .trim()
      .isNumeric()
      .withMessage("token must be a numeric string")
      .isLength({ min: 5, max: 5 })
      .withMessage("token must be 5 digits"),
  ],
];

const updateConsent = [
  validateTenant,
  [
    body("analytics")
      .exists()
      .withMessage("the analytics field is required")
      .isBoolean()
      .withMessage("the analytics field must be a boolean"),
  ],
];

const assignCohorts = [
  validateTenant,
  param("user_id")
    .exists()
    .withMessage("the user ID param is missing in the request")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("the user ID must be an object ID"),
  body("cohort_ids")
    .exists()
    .withMessage("cohort_ids are required")
    .isArray({ min: 1 })
    .withMessage("cohort_ids must be a non-empty array of ObjectIDs"),
  body("cohort_ids.*").isMongoId().withMessage("Each ID must be a valid ID"),
];

// ─────────────────────────────────────────────────────────────────────────────
// PERSISTENT FEEDBACK VALIDATORS
// Enum values are sourced from constants (config/global/envs.js) — single
// source of truth shared with the Feedback model to prevent drift.
// ─────────────────────────────────────────────────────────────────────────────

const FEEDBACK_CATEGORIES = constants.FEEDBACK_CATEGORIES;
const FEEDBACK_STATUSES = constants.FEEDBACK_STATUSES;
const FEEDBACK_PLATFORMS = constants.FEEDBACK_PLATFORMS;
const FEEDBACK_METADATA_MAX_BYTES = constants.FEEDBACK_METADATA_MAX_BYTES;
const CLOUD_NAME = constants.CLOUD_NAME;

const submitFeedback = [
  validateTenant,
  body("email")
    .exists()
    .withMessage("email is required")
    .bail()
    .notEmpty()
    .withMessage("email must not be empty")
    .bail()
    .isEmail()
    .withMessage("this is not a valid email address")
    .bail()
    .customSanitizer((value) => value.toLowerCase().trim()),
  body("subject")
    .exists()
    .withMessage("subject is required")
    .bail()
    .notEmpty()
    .withMessage("subject must not be empty")
    .bail()
    .isLength({ max: 200 })
    .withMessage("subject cannot exceed 200 characters")
    .trim(),
  body("message")
    .exists()
    .withMessage("message is required")
    .bail()
    .notEmpty()
    .withMessage("message must not be empty")
    .bail()
    .isLength({ max: 5000 })
    .withMessage("message cannot exceed 5000 characters")
    .trim(),
  body("rating")
    .optional()
    .isInt({ min: 1, max: 5 })
    .withMessage("rating must be an integer between 1 and 5"),
  body("category")
    .optional()
    .notEmpty()
    .withMessage("category must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_CATEGORIES)
    .withMessage(
      `category must be one of: ${FEEDBACK_CATEGORIES.join(", ")}`,
    ),
  body("platform")
    .optional()
    .notEmpty()
    .withMessage("platform must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_PLATFORMS)
    .withMessage(
      `platform must be one of: ${FEEDBACK_PLATFORMS.join(", ")}`,
    ),
  body("app")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("app must not be empty if provided")
    .bail()
    .isLength({ max: 100 })
    .withMessage("app cannot exceed 100 characters"),
  body("contact_consent")
    .optional()
    .isBoolean({ strict: true })
    .withMessage("contact_consent must be a boolean if provided")
    .bail()
    .toBoolean(),
  body("screenshot_url")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("screenshot_url must not be empty if provided")
    .bail()
    .isURL({ protocols: ["https"], require_protocol: true })
    .withMessage("screenshot_url must be a valid HTTPS URL")
    .bail()
    .custom((value) => {
      let url;
      try {
        url = new URL(value);
      } catch {
        throw new Error("screenshot_url must be a valid URL");
      }
      if (url.protocol !== "https:") {
        throw new Error("screenshot_url must use HTTPS");
      }
      if (url.hostname !== "res.cloudinary.com") {
        throw new Error(
          "screenshot_url must be a valid Cloudinary URL for this account",
        );
      }
      if (CLOUD_NAME && !url.pathname.startsWith(`/${CLOUD_NAME}/`)) {
        throw new Error(
          "screenshot_url must be a valid Cloudinary URL for this account",
        );
      }
      return true;
    })
    .bail()
    .isLength({ max: 1000 })
    .withMessage("screenshot_url cannot exceed 1000 characters"),
  body("metadata")
    .optional()
    .isObject()
    .withMessage("metadata must be an object if provided")
    .bail()
    .custom((value) => {
      const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
      if (bytes > FEEDBACK_METADATA_MAX_BYTES) {
        throw new Error(
          `metadata must not exceed ${FEEDBACK_METADATA_MAX_BYTES} bytes (received ${bytes} bytes)`,
        );
      }
      return true;
    }),
];

const getFeedbackUploadUrl = [validateTenant];

const listEmailQueue = [
  validateTenant,
  query("status")
    .optional()
    .notEmpty()
    .withMessage("status must not be empty if provided")
    .bail()
    .isIn(["pending", "processing", "failed"])
    .withMessage("status must be one of: pending, processing, failed"),
  query("email")
    .optional()
    .trim()
    .isEmail()
    .withMessage("email filter must be a valid email address"),
  query("subject")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("subject must not be empty if provided")
    .isLength({ max: 200 })
    .withMessage("subject cannot exceed 200 characters"),
  query("skip")
    .optional()
    .isInt({ min: 0 })
    .withMessage("skip must be a non-negative integer"),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 500 })
    .withMessage("limit must be between 1 and 500"),
];

const getFeedbackStats = [
  validateTenant,
  query("platform")
    .optional()
    .notEmpty()
    .withMessage("platform must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_PLATFORMS)
    .withMessage(
      `platform must be one of: ${FEEDBACK_PLATFORMS.join(", ")}`,
    ),
  query("app")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("app must not be empty if provided")
    .bail()
    .isLength({ max: 100 })
    .withMessage("app cannot exceed 100 characters"),
  query("startDate")
    .optional()
    .isISO8601()
    .withMessage("startDate must be a valid ISO 8601 date"),
  query("endDate")
    .optional()
    .isISO8601()
    .withMessage("endDate must be a valid ISO 8601 date")
    .bail()
    .custom((value, { req }) => {
      if (req.query.startDate && new Date(value) < new Date(req.query.startDate)) {
        throw new Error("endDate must be on or after startDate");
      }
      return true;
    }),
];

const listFeedbackSubmissions = [
  validateTenant,
  query("status")
    .optional()
    .notEmpty()
    .withMessage("status must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_STATUSES)
    .withMessage(`status must be one of: ${FEEDBACK_STATUSES.join(", ")}`),
  query("category")
    .optional()
    .notEmpty()
    .withMessage("category must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_CATEGORIES)
    .withMessage(
      `category must be one of: ${FEEDBACK_CATEGORIES.join(", ")}`,
    ),
  query("platform")
    .optional()
    .notEmpty()
    .withMessage("platform must not be empty if provided")
    .bail()
    .isIn(FEEDBACK_PLATFORMS)
    .withMessage(
      `platform must be one of: ${FEEDBACK_PLATFORMS.join(", ")}`,
    ),
  query("app")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("app must not be empty if provided")
    .bail()
    .isLength({ max: 100 })
    .withMessage("app cannot exceed 100 characters"),
  query("email")
    .optional()
    .trim()
    .isEmail()
    .withMessage("email filter must be a valid email address"),
  query("skip")
    .optional()
    .isInt({ min: 0 })
    .withMessage("skip must be a non-negative integer"),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 1000 })
    .withMessage("limit must be an integer between 1 and 1000"),
];

const getFeedbackById = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
];

const updateFeedbackStatus = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  body("status")
    .exists()
    .withMessage("status is required")
    .bail()
    .notEmpty()
    .withMessage("status must not be empty")
    .bail()
    .isIn(FEEDBACK_STATUSES)
    .withMessage(`status must be one of: ${FEEDBACK_STATUSES.join(", ")}`),
];

const { WEBHOOK_EVENTS } = require("@models/FeedbackWebhook");

const bulkUpdateFeedbackStatus = [
  validateTenant,
  body("feedback_ids")
    .exists()
    .withMessage("feedback_ids is required")
    .bail()
    .isArray({ min: 1, max: 100 })
    .withMessage("feedback_ids must be a non-empty array of up to 100 IDs")
    .bail()
    .custom((ids) => {
      for (const id of ids) {
        if (!mongoose.Types.ObjectId.isValid(id)) {
          throw new Error(`Invalid MongoDB ObjectId: ${id}`);
        }
      }
      return true;
    }),
  body("status")
    .exists()
    .withMessage("status is required")
    .bail()
    .notEmpty()
    .withMessage("status must not be empty")
    .bail()
    .isIn(FEEDBACK_STATUSES)
    .withMessage(`status must be one of: ${FEEDBACK_STATUSES.join(", ")}`),
];

const assignFeedback = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  body("userId")
    .optional({ nullable: true })
    .custom((v) => {
      if (v !== null && v !== undefined && !mongoose.Types.ObjectId.isValid(v)) {
        throw new Error("userId must be a valid MongoDB ObjectId or null");
      }
      return true;
    }),
];

const addFeedbackWatcher = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  body("email")
    .exists()
    .withMessage("email is required")
    .bail()
    .notEmpty()
    .withMessage("email must not be empty")
    .bail()
    .isEmail()
    .withMessage("email must be a valid email address")
    .bail()
    .customSanitizer((v) => v.toLowerCase().trim()),
  body("name")
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage("name cannot exceed 100 characters"),
];

const removeFeedbackWatcher = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  param("watcher_email")
    .exists()
    .withMessage("watcher_email param is missing")
    .bail()
    .trim()
    .isEmail()
    .withMessage("watcher_email must be a valid email address"),
];

const registerWebhook = [
  validateTenant,
  body("name")
    .exists()
    .withMessage("name is required")
    .bail()
    .notEmpty()
    .withMessage("name must not be empty")
    .bail()
    .isLength({ max: 100 })
    .withMessage("name cannot exceed 100 characters")
    .trim(),
  body("url")
    .exists()
    .withMessage("url is required")
    .bail()
    .notEmpty()
    .withMessage("url must not be empty")
    .bail()
    .isURL({ protocols: ["https"], require_protocol: true })
    .withMessage("url must be a valid HTTPS URL")
    .bail()
    .isLength({ max: 2000 })
    .withMessage("url cannot exceed 2000 characters")
    .trim(),
  body("events")
    .exists()
    .withMessage("events is required")
    .bail()
    .isArray({ min: 1 })
    .withMessage("events must be a non-empty array")
    .bail()
    .custom((arr) => {
      const invalid = arr.filter((e) => !WEBHOOK_EVENTS.includes(e));
      if (invalid.length > 0) {
        throw new Error(
          `Invalid events: ${invalid.join(", ")}. Allowed: ${WEBHOOK_EVENTS.join(", ")}`,
        );
      }
      return true;
    }),
  body("secret")
    .exists()
    .withMessage("secret is required")
    .bail()
    .notEmpty()
    .withMessage("secret must not be empty")
    .bail()
    .isLength({ min: 16 })
    .withMessage("secret must be at least 16 characters")
    .trim(),
];

const updateWebhook = [
  validateTenant,
  param("webhook_id")
    .exists()
    .withMessage("webhook_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("webhook_id must be a valid MongoDB ObjectId"),
  body("name")
    .optional()
    .trim()
    .notEmpty()
    .withMessage("name must not be empty if provided")
    .bail()
    .isLength({ max: 100 })
    .withMessage("name cannot exceed 100 characters"),
  body("url")
    .optional()
    .trim()
    .isURL({ protocols: ["https"], require_protocol: true })
    .withMessage("url must be a valid HTTPS URL if provided")
    .bail()
    .isLength({ max: 2000 })
    .withMessage("url cannot exceed 2000 characters"),
  body("events")
    .optional()
    .isArray({ min: 1 })
    .withMessage("events must be a non-empty array if provided")
    .bail()
    .custom((arr) => {
      const invalid = arr.filter((e) => !WEBHOOK_EVENTS.includes(e));
      if (invalid.length > 0) {
        throw new Error(`Invalid events: ${invalid.join(", ")}`);
      }
      return true;
    }),
  body("active")
    .optional()
    .isBoolean()
    .withMessage("active must be a boolean if provided"),
];

const deleteWebhook = [
  validateTenant,
  param("webhook_id")
    .exists()
    .withMessage("webhook_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("webhook_id must be a valid MongoDB ObjectId"),
];

const listWebhooks = [
  validateTenant,
  query("active")
    .optional()
    .isBoolean()
    .withMessage("active filter must be a boolean string (true or false)"),
  query("skip")
    .optional()
    .isInt({ min: 0 })
    .withMessage("skip must be a non-negative integer"),
  query("limit")
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage("limit must be an integer between 1 and 100"),
];

const replyToFeedback = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  body("message")
    .exists()
    .withMessage("message is required")
    .bail()
    .notEmpty()
    .withMessage("message must not be empty")
    .bail()
    .isLength({ max: 5000 })
    .withMessage("message cannot exceed 5000 characters")
    .trim(),
];

const updateFeedbackNotes = [
  validateTenant,
  param("feedback_id")
    .exists()
    .withMessage("feedback_id param is missing")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("feedback_id must be a valid MongoDB ObjectId"),
  body("adminNotes")
    .exists()
    .withMessage("adminNotes is required")
    .bail()
    .isString()
    .withMessage("adminNotes must be a string")
    .bail()
    .isLength({ max: 2000 })
    .withMessage("adminNotes cannot exceed 2000 characters")
    .trim(),
];

const updateOnboarding = [
  validateTenant,
  body("action")
    .exists()
    .withMessage("action is required")
    .bail()
    .isIn(["mark_step_complete", "dismiss_checklist"])
    .withMessage(
      "action must be one of: mark_step_complete, dismiss_checklist",
    ),
  body("step_id")
    .if(body("action").equals("mark_step_complete"))
    .exists()
    .withMessage("step_id is required when action is mark_step_complete")
    .bail()
    .isString()
    .withMessage("step_id must be a string")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("step_id must not be empty")
    .bail()
    .isLength({ max: 100 })
    .withMessage("step_id must not exceed 100 characters"),
];

module.exports = {
  tenant: validateTenant,
  statsBreakdown,
  statsExport,
  AirqoTenantOnly: validateAirqoTenantOnly,
  pagination,
  deleteMobileUserData,
  loginEnhanced,
  loginLegacyCompatible,
  login,
  emailLogin,
  emailAuth,
  completeEmailLogin,
  firebaseLookup,
  firebaseCreate,
  firebaseLogin,
  firebaseSignup,
  syncAnalyticsAndMobile,
  emailReport,
  firebaseVerify,
  verifyEmail,
  registerUser,
  createUser,
  updatePasswordViaEmail,
  updatePassword,
  forgotPassword,
  updateUser,
  updateUserById,
  deleteUser,
  deleteUserById,
  newsletterSubscribe,
  newsletterResubscribe,
  newsletterUnsubscribe,
  cache,
  subscribeToNotifications,
  unSubscribeFromNotifications,
  notificationStatus,
  getUser,
  getEnhancedProfileForUser,
  resetPasswordRequest,
  checkEmail,
  resetPassword,
  revokeOwnSessions,
  revokeUserSessions,
  setPassword,
  exchangeOAuthCode,
  verifyMobileEmail,
  getOrganizationBySlug,
  registerViaOrgSlug,
  userCleanup,
  generateToken,
  updateTokenStrategy,
  refreshPermissions,
  analyzeTokenStrategies,
  getContextPermissions,
  listEmailQueue,
  debugPermissions,
  initiateAccountDeletion,
  confirmAccountDeletion,
  confirmMobileAccountDeletion,
  updateConsent,
  assignCohorts,
  submitFeedback,
  getFeedbackUploadUrl,
  listFeedbackSubmissions,
  getFeedbackStats,
  getFeedbackById,
  updateFeedbackStatus,
  bulkUpdateFeedbackStatus,
  assignFeedback,
  addFeedbackWatcher,
  removeFeedbackWatcher,
  replyToFeedback,
  updateFeedbackNotes,
  registerWebhook,
  updateWebhook,
  deleteWebhook,
  listWebhooks,
  updateOnboarding,
};
