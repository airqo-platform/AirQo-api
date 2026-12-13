// Fields a caller may set on their own account when signing up (or converting
// a guest). Everything else on the user record (verification, roles,
// permissions, privilege, subscription, tokens, linked social ids, ...) is set
// by the server only, so it is never copied from a sign-up request body.
const SIGNUP_PROFILE_FIELDS = Object.freeze([
  "firstName",
  "lastName",
  "email",
  "userName",
  "password",
  "category",
  "organization",
  "long_organization",
  "country",
  "city",
  "phoneNumber",
  "jobTitle",
  "website",
  "description",
  "profilePicture",
  "timezone",
  "interests",
  "interestsDescription",
]);

const pickSignupProfileFields = (body) => {
  const picked = {};
  if (!body || typeof body !== "object") return picked;
  for (const field of SIGNUP_PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      picked[field] = body[field];
    }
  }
  return picked;
};

module.exports = { SIGNUP_PROFILE_FIELDS, pickSignupProfileFields };
