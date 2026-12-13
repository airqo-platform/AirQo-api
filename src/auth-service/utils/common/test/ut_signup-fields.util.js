require("module-alias/register");
const { expect } = require("chai");
const {
  SIGNUP_PROFILE_FIELDS,
  pickSignupProfileFields,
} = require("@utils/common/signup-fields.util");

describe("signup-fields.util", () => {
  it("keeps only allowlisted profile fields", () => {
    const picked = pickSignupProfileFields({
      firstName: "A",
      email: "a@example.com",
      category: "individual",
      verified: true,
      privilege: "super",
      group_roles: [{ userType: "admin" }],
      permissions: ["x"],
      analyticsVersion: 2,
      subscriptionTier: "Premium",
      $set: { verified: true },
    });

    expect(picked).to.deep.equal({
      firstName: "A",
      email: "a@example.com",
      category: "individual",
    });
  });

  it("keeps falsy but present values", () => {
    expect(pickSignupProfileFields({ description: "", interests: [] })).to.deep.equal({
      description: "",
      interests: [],
    });
  });

  it("ignores inherited properties", () => {
    const body = Object.create({ firstName: "inherited" });
    body.lastName = "own";
    expect(pickSignupProfileFields(body)).to.deep.equal({ lastName: "own" });
  });

  it("returns an empty object for missing or non-object bodies", () => {
    expect(pickSignupProfileFields(undefined)).to.deep.equal({});
    expect(pickSignupProfileFields(null)).to.deep.equal({});
    expect(pickSignupProfileFields("x")).to.deep.equal({});
  });

  it("never allowlists server-set fields", () => {
    [
      "verified",
      "privilege",
      "isActive",
      "group_roles",
      "permissions",
      "analyticsVersion",
      "role",
      "subscriptionTier",
      "hasSetPassword",
    ].forEach((field) => expect(SIGNUP_PROFILE_FIELDS).to.not.include(field));
    expect(Object.isFrozen(SIGNUP_PROFILE_FIELDS)).to.be.true;
  });
});
