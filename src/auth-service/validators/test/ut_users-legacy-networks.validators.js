require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const request = require("supertest");
const { validationResult } = require("express-validator");
const userValidations = require("@validators/users.validators");
const UserModel = require("@models/User");

const ID = "60d21b4667d0d8992e610c90";

// Networks moved to device-registry. Older clients may still send the field,
// so it must be accepted, and never saved.
describe("legacy networks field on user updates", () => {
  const app = (validators) =>
    express()
      .use(express.json())
      .put("/users/:user_id?", ...validators.flat(), (req, res) => {
        const errors = validationResult(req);
        return res
          .status(errors.isEmpty() ? 200 : 400)
          .json({ errors: errors.array(), body: req.body });
      });

  [
    ["updateUser", `/users?id=${ID}`],
    ["updateUserById", `/users/${ID}`],
  ].forEach(([name, url]) => {
    [[ID], [], "not-an-array", ["not-an-id"]].forEach((networks) => {
      it(`${name} ignores networks: ${JSON.stringify(networks)}`, async () => {
        const res = await request(app(userValidations[name]))
          .put(url)
          .send({ firstName: "Jane", networks });

        expect(res.status, JSON.stringify(res.body.errors)).to.equal(200);
        expect(res.body.body.firstName).to.equal("Jane");
      });
    });
  });

  it("is not a field of the user model", () => {
    const { schema } = UserModel("airqo");

    expect(schema.path("networks")).to.equal(undefined);
    expect(schema.options.strict).to.equal(true);
  });
});
