require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");

const TENANT = "airqo";
const randomLogin = () =>
  ["Aa1!", require("crypto").randomBytes(9).toString("base64url")].join("");

describe("email sign-in links over HTTP (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, mailer, userUtil, app;
  let runId = 0;
  let email;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    mailer = require("@utils/common/mailer.util");
    userUtil = require("@utils/user.util");

    const express = require("express");
    const validations = require("@validators/users.validators");
    const controller = require("@controllers/user.controller");
    app = express();
    app.use(express.json());
    app.post("/emailLogin", validations.emailLogin, controller.loginInViaEmail);
    app.post("/emailAuth/:purpose?", validations.emailAuth, controller.emailAuth);
    app.post(
      "/completeEmailLogin",
      validations.completeEmailLogin,
      controller.completeEmailLogin,
    );
    app.use((err, req, res, next) =>
      res.status(err.statusCode || 500).json({ message: err.message }),
    );
  });

  beforeEach(async () => {
    runId += 1;
    email = `link.${runId}.${Date.now()}@example.com`;
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") {
        sinon.stub(mailer, name).resolves({ success: true, status: 200 });
      }
    }
    await UserModel(TENANT).create({
      email,
      userName: email,
      firstName: "Lin",
      lastName: "Kay",
      password: randomLogin(),
      verified: true,
      analyticsVersion: 3,
    });
  });

  afterEach(() => sinon.restore());

  const post = (path, body) => require("supertest")(app).post(path).send(body);
  const findUser = () => UserModel(TENANT).findOne({ email }).lean();

  for (const path of ["/emailLogin", "/emailAuth", "/emailAuth/login"]) {
    it(`${path} keeps its response fields but never returns the code`, async () => {
      const res = await post(path, { email });

      expect(res.status).to.equal(200);
      expect(res.body.data).to.have.all.keys("link", "token", "email", "emailLinkCode");
      expect(res.body.data.link).to.be.a("string");
      expect(res.body.data.emailLinkCode).to.equal("");
      const { signInToken } = await findUser();
      expect(signInToken).to.be.a("string").with.length.above(20);
      expect(res.text).to.not.include(signInToken);
    });
  }

  it("signs in once with the code from the email", async () => {
    await post("/emailLogin", { email });
    const { link } = mailer.signInWithEmailLink.firstCall.args[0];
    const token = link.match(/token=([^&]+)/)[1];

    const first = await post("/completeEmailLogin", { email, token });
    expect(first.status).to.equal(200);
    expect(first.body.token).to.be.a("string");

    const again = await post("/completeEmailLogin", { email, token });
    expect(again.status).to.equal(400);
  });

  for (const token of [{ $ne: "x" }, { $exists: true }, ["x"], "", 1, null]) {
    it(`refuses ${JSON.stringify(token)} as a code`, async () => {
      await post("/emailLogin", { email });
      const res = await post("/completeEmailLogin", { email, token });
      expect(res.status).to.equal(400);
      expect(res.body).to.not.have.property("token");
      expect((await findUser()).signInToken).to.be.a("string");
    });
  }

  it("leaves pending codes out of the enhanced profile", async () => {
    await post("/emailLogin", { email });
    const { _id } = await findUser();
    await UserModel(TENANT).updateOne(
      { _id },
      { $set: { deletionToken: "d", deletionTokenExpires: new Date() } },
    );
    sinon.stub(userUtil, "getUserContextPermissions").resolves({
      success: true,
      data: { permissions: {} },
    });

    const result = await userUtil._getEnhancedProfile(
      { userId: String(_id), tenant: TENANT },
      sinon.spy(),
    );

    expect(result.success, result.message).to.equal(true);
    expect(result.data.email).to.equal(email);
    expect(result.data).to.not.have.any.keys(
      "signInToken",
      "signInTokenExpires",
      "deletionToken",
      "deletionTokenExpires",
    );
  });
});
