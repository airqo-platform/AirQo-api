require("module-alias/register");
const { expect } = require("chai");
const rewire = require("rewire");
const {
  PROTECTED_USER_FIELDS,
  PROFILE_UPDATE_FIELDS,
  removeProtectedUserFields,
} = require("@utils/common/protected-user-fields.util");

describe("protected-user-fields.util", () => {
  it("classifies every field on the user model exactly once", () => {
    const schema = rewire("@models/User").__get__("UserSchema");
    const roots = [
      ...new Set(Object.keys(schema.paths).map((p) => p.split(".")[0])),
    ];
    const unclassified = roots.filter(
      (f) =>
        !PROTECTED_USER_FIELDS.includes(f) &&
        !PROFILE_UPDATE_FIELDS.includes(f),
    );
    expect(roots).to.include.members(["group_roles", "firstName", "createdAt"]);
    expect(
      unclassified,
      "add new user fields to PROTECTED_USER_FIELDS or PROFILE_UPDATE_FIELDS",
    ).to.deep.equal([]);
    expect(
      PROFILE_UPDATE_FIELDS.filter((f) => PROTECTED_USER_FIELDS.includes(f)),
    ).to.deep.equal([]);
  });

  it("keeps every profile field, including empty values", () => {
    const body = Object.fromEntries(PROFILE_UPDATE_FIELDS.map((f) => [f, ""]));
    expect(removeProtectedUserFields(body)).to.deep.equal({
      update: body,
      dropped: [],
    });
  });

  it("drops every protected field and reports it", () => {
    const body = Object.fromEntries(PROTECTED_USER_FIELDS.map((f) => [f, "x"]));
    const { update, dropped } = removeProtectedUserFields(body);
    expect(update).to.deep.equal({});
    expect(dropped).to.have.members([...PROTECTED_USER_FIELDS]);
  });

  it("drops dotted paths into protected fields and Mongo operators", () => {
    const { update, dropped } = removeProtectedUserFields({
      "group_roles.0.userType": "admin",
      "permissions.0": "p",
      $set: { verified: true },
      "consent.analytics": true,
      unknown: 1,
    });
    expect(update).to.deep.equal({ "consent.analytics": true, unknown: 1 });
    expect(dropped).to.have.members(["group_roles", "permissions"]);
  });

  it("ignores __proto__, so nothing is inherited by the copy", () => {
    const body = JSON.parse(
      '{"city":"Kampala","__proto__":{"verified":true,"group_roles":[]}}',
    );
    const { update } = removeProtectedUserFields(body);
    expect(Object.getPrototypeOf(update)).to.equal(Object.prototype);
    expect(update.verified).to.equal(undefined);
    expect(update).to.deep.equal({ city: "Kampala" });
  });

  it("does not change the body and accepts a missing one", () => {
    const body = { verified: true, city: "Kampala" };
    removeProtectedUserFields(body);
    expect(body).to.deep.equal({ verified: true, city: "Kampala" });
    expect(removeProtectedUserFields(undefined)).to.deep.equal({
      update: {},
      dropped: [],
    });
  });
});
