require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");

const TENANT = "airqo";
const randomLogin = () =>
  ["Aa1!", require("crypto").randomBytes(9).toString("base64url")].join("");

describe("organisation-page sign-up requires email confirmation (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, GroupModel, mailer, userUtil, tokenUtil;
  let runId = 0;
  let slug;
  let password;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    GroupModel = require("@models/Group");
    mailer = require("@utils/common/mailer.util");
    userUtil = require("@utils/user.util");
    tokenUtil = require("@utils/token.util");
  });

  beforeEach(async () => {
    runId += 1;
    password = randomLogin();
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") {
        sinon.stub(mailer, name).resolves({ success: true, status: 200 });
      }
    }
    slug = `confirm-${runId}-${Date.now()}`;
    await GroupModel(TENANT).create({
      grp_title: `Confirm ${runId} ${Date.now()}`,
      grp_description: "Email confirmation test organisation",
      organization_slug: slug,
    });
  });

  afterEach(() => sinon.restore());

  const signUp = (email) =>
    userUtil.registerViaOrgSlug(
      {
        body: { firstName: "Olive", lastName: "Org", email, password },
        params: { org_slug: slug },
        query: { tenant: TENANT },
        headers: {},
      },
      sinon.spy()
    );

  const login = (email) =>
    userUtil.loginWithEnhancedTokens(
      { body: { email, password }, query: { tenant: TENANT }, headers: {} },
      sinon.spy()
    );

  const findUser = (email) => UserModel(TENANT).findOne({ email }).lean();

  it("keeps the sign-up response unchanged", async () => {
    const email = `shape.${runId}.${Date.now()}@example.com`;
    const result = await signUp(email);

    expect(result.success).to.equal(true);
    expect(result.status).to.equal(201);
    expect(result.data).to.have.all.keys(
      "firstName",
      "lastName",
      "email",
      "organization",
      "verified"
    );
    expect(result.data.verified).to.equal(false);
  });

  it("refuses login and sends a new link until the email is confirmed", async () => {
    // Mixed case: the resend looks the account up by lower-case email.
    const typed = `Confirm.${runId}.${Date.now()}@Example.com`;
    const email = typed.toLowerCase();
    await signUp(typed);
    expect(mailer.verifyEmail.callCount).to.equal(1);

    const refused = await login(email);
    expect(refused.success).to.equal(false);
    expect(refused.status).to.equal(403);
    // Web, mobile and Beacon clients show this text, and mobile looks for
    // "not verified" in it; `errorCode` reaches clients as `code`.
    expect(refused.message).to.equal(
      "Account not verified, verification email has been sent to your email."
    );
    expect(refused.errorCode).to.equal("EMAIL_NOT_VERIFIED");
    expect(mailer.verifyEmail.callCount).to.equal(2);
    expect((await findUser(email)).verified).to.equal(false);

    // The link from the original sign-up email still works after the resend.
    const { user_id, token } = mailer.verifyEmail.firstCall.args[0];
    const confirmed = await tokenUtil.verifyEmail(
      {
        params: { user_id: String(user_id), token },
        query: { tenant: TENANT },
      },
      sinon.spy()
    );
    expect(confirmed.success).to.equal(true);
    expect((await findUser(email)).verified).to.equal(true);

    const accepted = await login(email);
    expect(accepted.success, accepted.message).to.equal(true);
  });

  for (const [path, action] of [
    ["/login", "login"],
    ["/login-with-details", "loginWithDetails"],
    ["/login-enhanced", "loginEnhanced"],
  ]) {
    it(`${path} adds a code without changing the 403 response`, async () => {
      const email = `http.${runId}.${Date.now()}@example.com`;
      await signUp(email);

      const express = require("express");
      const { setLocalAuth, authLocal } = require("@middleware/passport");
      const userController = require("@controllers/user.controller");
      const app = express();
      app.use(express.json());
      const local = action === "loginEnhanced" ? [] : [setLocalAuth, authLocal];
      app.post(path, ...local, userController[action]);
      // Same fields as the HttpError branch in bin/server.js.
      app.use((err, req, res, next) =>
        res.status(err.statusCode || 500).json({
          success: false,
          message: err.message,
          errors: err.errors || { message: err.message },
          ...(err.errorCode && { code: err.errorCode }),
        })
      );

      const post = (body) =>
        require("supertest")(app).post(`${path}?tenant=${TENANT}`).send(body);
      const res = await post({ email, userName: email, password });

      const message =
        "Account not verified, verification email has been sent to your email.";
      expect(res.status).to.equal(403);
      expect(res.body).to.deep.equal({
        success: false,
        message,
        errors:
          action === "loginEnhanced"
            ? { verification: "Email not verified" }
            : { message },
        code: "EMAIL_NOT_VERIFIED",
      });

      // A wrong password must not reveal that the account exists.
      const wrong = await post({ email, userName: email, password: randomLogin() });
      expect(wrong.body).to.not.have.property("code");
    });
  }

  it("keeps an email sign-in link usable until the email is confirmed", async () => {
    const email = `link.${runId}.${Date.now()}@example.com`;
    await signUp(email);
    await userUtil.generateSignInWithEmailLink(
      { body: { email }, query: { tenant: TENANT, purpose: "login" } },
      sinon.spy()
    );
    const { signInToken } = await findUser(email);
    const next = sinon.spy();
    const useLink = () =>
      userUtil.completeSignInWithEmailLink(
        { body: { email, token: signInToken }, query: { tenant: TENANT }, headers: {} },
        next
      );

    const refused = await useLink();
    expect(refused.status).to.equal(403);
    expect(refused.errorCode).to.equal("EMAIL_NOT_VERIFIED");
    // Using the link must not confirm the email by itself.
    expect((await findUser(email)).verified).to.equal(false);

    await UserModel(TENANT).updateOne({ email }, { $set: { verified: true } });
    const accepted = await useLink();
    expect(accepted.success, accepted.message).to.equal(true);

    // Once it has logged someone in, the link is spent.
    await useLink();
    expect(next.callCount).to.equal(1);
    expect(next.firstCall.args[0].statusCode).to.equal(400);
  });

  it("answers an unknown organisation once, with a 404", async () => {
    const next = sinon.spy();
    const result = await userUtil.registerViaOrgSlug(
      { body: {}, params: { org_slug: "missing" }, query: { tenant: TENANT } },
      next
    );
    expect(result).to.equal(undefined);
    expect(next.callCount).to.equal(1);
    expect(next.firstCall.args[0].statusCode).to.equal(404);
  });

  it("still lets accounts created before the change log in", async () => {
    const email = `older.${runId}.${Date.now()}@example.com`;
    await signUp(email);
    await UserModel(TENANT).updateOne(
      { email },
      { $set: { analyticsVersion: 2 } }
    );

    const result = await login(email);
    expect(result.success, result.message).to.equal(true);
  });
});
