require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controllers and database (in memory). Only sign-in,
// emails and Mailchimp are replaced.
describe("accounts and subscriptions", function () {
  this.timeout(30000);
  // Built here so that no credential is written in the code.
  const password = `Test${id()}`.slice(0, 20) + "1";
  const models = {};
  let api, caller, mailer, mailchimp, email, answers, clock;

  const insertUser = async (fields) => {
    const _id = id();
    await models.User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      userName: `${_id}`,
      firstName: "Jane",
      lastName: "Doe",
      password: "before",
      ...fields,
    });
    return models.User.findById(_id).lean();
  };
  const find = (address) => models.User.findOne({ email: address }).lean();
  const signUp = (fields) => ({
    firstName: "Jane",
    lastName: "Doe",
    email,
    password,
    category: "individual",
    ...fields,
  });

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ["User", "VerifyToken", "Subscription", "Group"].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const signedIn = {
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => {
          req.user = caller;
          next();
        },
      },
    };
    const allow = (req, res, next) => next();
    const limiter = new Proxy({}, { get: () => allow });
    const router = express.Router();
    proxyquire("@routes/v2/users/subscriptions.routes", {})(router);
    proxyquire("@routes/v2/users/sign-up.routes", {
      "@middleware/rate-limiter": limiter,
      "@middleware/captcha": { verify: allow },
      "@middleware/signup-protection": { signupProtection: [allow] },
    })(router);
    proxyquire("@routes/v2/users/sign-in.routes", {
      ...signedIn,
      "@middleware/rate-limiter": limiter,
    })(router);
    proxyquire("@routes/v2/users/account-deletion.routes", signedIn)(router);
    proxyquire("@routes/v2/users/passwords.routes", {
      ...signedIn,
      "@middleware/rate-limiter": limiter,
    })(router);
    proxyquire("@routes/v2/users/users.routes", signedIn)(router);
    api = supertest(
      express()
        .use(express.json())
        .use((req, res, next) => {
          const json = res.json.bind(res);
          res.json = (body) => answers.push(JSON.stringify(body)) && json(body);
          next();
        })
        .use(router)
        .use((error, req, res, next) =>
          res
            .status(error.statusCode || 500)
            .json({ message: error.message, errors: error.errors }),
        ),
    );
  });

  beforeEach(() => {
    answers = [];
    email = `${id()}@example.com`;
    mailer = require("@utils/common/mailer.util");
    Object.keys(mailer)
      .filter((name) => typeof mailer[name] === "function")
      .forEach((name) =>
        sinon.stub(mailer, name).resolves({ success: true, status: 200 }),
      );
    const { lists } = require("@config/mailchimp");
    mailchimp = {
      setListMember: sinon.stub(lists, "setListMember"),
      updateListMemberTags: sinon.stub(lists, "updateListMemberTags"),
    };
    mailchimp.setListMember.resolves({ status: "unsubscribed", tags: [] });
    mailchimp.updateListMemberTags.resolves(null);
  });

  afterEach(async () => {
    if (clock) clock.restore();
    clock = null;
    sinon.restore();
    await models.User.collection.deleteMany({ email: /@example\.com$/ });
    await models.Subscription.collection.deleteMany({});
    // No answer may contain a password hash.
    expect(answers.filter((body) => /\$2[aby]\$/.test(body))).to.deep.equal([]);
  });

  describe("signing up", () => {
    it("creates a web account and emails a link for that account", async () => {
      const capitals = email.toUpperCase();
      const { body } = await api.post("/").send(signUp({ email: capitals }));
      expect(body.success).to.equal(true);
      expect(JSON.stringify(body)).to.not.include(password);
      const user = await find(email);
      expect(user.verified).to.not.equal(true);
      expect(user.password).to.not.equal(password);
      const sent = mailer.verifyEmail.firstCall.args[0];
      expect(sent.email).to.equal(email);
      const stored = await models.VerifyToken.findOne({ user_id: user._id });
      expect(stored.token).to.equal(sent.token);
    });

    it("says when a verified account exists, without changing it", async () => {
      const user = await insertUser({ verified: true });
      const { body } = await api
        .post("/")
        .send(signUp({ email: user.email }))
        .expect(409);
      expect(body.success).to.equal(false);
      expect((await find(user.email)).password).to.equal("before");
    });

    it("sends a new link if the account was never confirmed", async () => {
      const user = await insertUser({ verified: false });
      await api.post("/").send(signUp({ email: user.email })).expect(409);
      expect((await find(user.email)).password).to.equal("before");
      const tokens = await models.VerifyToken.find({ user_id: user._id });
      expect(tokens).to.have.length(1);
    });

    it("refuses more than 3 requests in a minute for the same email", async () => {
      // Within one minute, because requests are counted per clock minute.
      const now = Math.floor(Date.now() / 60000) * 60000 + 30000;
      clock = sinon.useFakeTimers({ now, toFake: ["Date"] });
      for (let request = 1; request <= 3; request += 1) {
        await api.post("/").send(signUp()).expect(200);
        await models.User.deleteOne({ email });
      }
      await api.post("/").send(signUp()).expect(409);
      expect(await find(email)).to.equal(null);
    });

    it("creates a mobile account with a 5-digit code", async () => {
      await api.post("/register").send(signUp()).expect(201);
      const sent = mailer.sendVerificationEmail.firstCall.args[0];
      expect(sent.token).to.match(/^\d{5}$/);
      const user = await find(email);
      expect(user.analyticsVersion).to.equal(4);

      await api
        .post(`/verify-email/${sent.token}`)
        .send({ email })
        .expect(200);
      expect((await find(email)).verified).to.equal(true);
      await api
        .post(`/verify-email/${sent.token}`)
        .send({ email })
        .expect(200);
    });

    it("does not confirm a mobile account with another code", async () => {
      await api.post("/register").send(signUp()).expect(201);
      const { token } = mailer.sendVerificationEmail.firstCall.args[0];
      const other = token === "00000" ? "00001" : "00000";
      await api.post(`/verify-email/${other}`).send({ email }).expect(400);
      expect((await find(email)).verified).to.not.equal(true);
    });

    it("refuses a mobile sign-up for an existing account", async () => {
      const verified = await insertUser({ verified: true });
      const pending = await insertUser({ verified: false });
      await api
        .post("/register")
        .send(signUp({ email: verified.email }))
        .expect(400);
      expect(mailer.sendVerificationEmail.called).to.equal(false);
      await api
        .post("/register")
        .send(signUp({ email: pending.email }))
        .expect(400);
      expect((await find(pending.email)).password).to.equal("before");
    });

    it("says so when the mobile code cannot be emailed", async () => {
      mailer.sendVerificationEmail.resolves({ success: false });
      await api.post("/register").send(signUp()).expect(400);
      const user = await find(email);
      expect(
        await models.VerifyToken.countDocuments({ user_id: user._id }),
      ).to.equal(0);
    });

    const invited = () => ({
      firstName: "Jane",
      lastName: "Doe",
      email,
      organization: "airqo",
      long_organization: "airqo",
    });

    it("creates an account for somebody else and emails the password", async () => {
      const { body } = await api.post("/registerUser").send(invited());
      expect(body.success).to.equal(true);
      const sent = mailer.user.firstCall.args[0];
      expect(sent.email).to.equal(email);
      expect(JSON.stringify(body)).to.not.include(sent.password);
    });

    it("explains why an account cannot be created for an existing user", async () => {
      for (const fields of [
        { verified: true, isActive: true },
        { verified: true, isActive: false },
        { verified: false },
      ]) {
        const user = await insertUser(fields);
        await api
          .post("/registerUser")
          .send({ ...invited(), email: user.email })
          .expect(409);
      }
      expect(mailer.user.called).to.equal(false);
    });
  });

  describe("organisation pages", () => {
    let slug;
    beforeEach(async () => {
      slug = `org-${id()}`;
      await models.Group.collection.insertOne({
        _id: id(),
        grp_title: `Title ${slug}`,
        organization_slug: slug,
        grp_profile_picture: "https://example.com/logo.png",
      });
    });
    afterEach(() =>
      models.Group.collection.deleteOne({ organization_slug: slug }),
    );

    it("returns the public details of an organisation", async () => {
      const { body } = await api.get(`/organizations/${slug}`).expect(200);
      expect(body.data.name).to.equal(`Title ${slug}`);
      expect(body.data.slug).to.equal(slug);
    });

    it("answers once when the organisation does not exist", async () => {
      const { body } = await api.get("/organizations/unknown").expect(404);
      expect(body.errors[0].message).to.equal("Organization not found");
    });

    it("refuses a sign-up for an unknown organisation", async () => {
      await api.post("/register/unknown").send(signUp()).expect(404);
      expect(await find(email)).to.equal(null);
    });
  });

  describe("deleting your account", () => {
    beforeEach(async () => {
      caller = await insertUser({ verified: true });
    });

    [
      {
        name: "web",
        start: "/delete/initiate",
        mail: "sendAccountDeletionConfirmation",
        format: /^[0-9a-f]{40}$/,
        confirm: (token) => api.post(`/delete/confirm/${token}`),
      },
      {
        name: "mobile",
        start: "/delete/mobile/initiate",
        mail: "sendMobileAccountDeletionCode",
        format: /^\d{5}$/,
        confirm: (token) =>
          api
            .post("/delete/mobile/confirm")
            .send({ token, email: caller.email }),
      },
    ].forEach(({ name, start, mail, format, confirm }) => {
      it(`deletes only that account (${name})`, async () => {
        const other = await insertUser();
        await api.post(start).send({ email: caller.email }).expect(200);
        const { token, email: to } = mailer[mail].firstCall.args[0];
        expect(to).to.equal(caller.email);
        expect(token).to.match(format);
        expect(await find(caller.email)).to.not.equal(null);

        await confirm(token).expect(200);
        expect(await find(caller.email)).to.equal(null);
        expect(await find(other.email)).to.not.equal(null);
        expect(mailer.sendAccountDeletionSuccess.calledOnce).to.equal(true);
        await confirm(token).expect(400);
      });

      it(`refuses to start for another account (${name})`, async () => {
        const other = await insertUser();
        await api.post(start).send({ email: other.email }).expect(403);
        expect(mailer[mail].called).to.equal(false);
        expect((await find(other.email)).deletionToken).to.equal(undefined);
      });

      it(`refuses an expired code (${name})`, async () => {
        await api.post(start).send({ email: caller.email }).expect(200);
        const { token } = mailer[mail].firstCall.args[0];
        await models.User.collection.updateOne(
          { _id: caller._id },
          { $set: { deletionTokenExpires: new Date(Date.now() - 1000) } },
        );
        await confirm(token).expect(400);
        expect(await find(caller.email)).to.not.equal(null);
      });
    });
  });

  describe("resetting a password", () => {
    it("emails a code only for a known account, with the same answer", async () => {
      const user = await insertUser({ verified: true });
      const ask = (address) =>
        api.post("/reset-password-request").send({ email: address });
      const known = await ask(user.email).expect(200);
      const { token } = mailer.sendPasswordResetEmail.firstCall.args[0];
      expect((await find(user.email)).resetPasswordToken).to.equal(token);
      const unknown = await ask(email).expect(200);
      expect(unknown.body).to.deep.equal(known.body);
      expect(mailer.sendPasswordResetEmail.calledOnce).to.equal(true);
    });
  });

  describe("notifications", () => {
    const ask = (path, body) => api.post(path).send(body);

    ["email", "phone", "push", "text"].forEach((type) =>
      it(`remembers the choice for ${type}`, async () => {
        await ask(`/unsubscribe/${type}`, { email }).expect(200);
        await ask(`/notification-status/${type}`, { email }).expect(403);
        await ask(`/subscribe/${type}`, { email }).expect(200);
        const { body } = await ask(`/notification-status/${type}`, { email });
        expect(body.success).to.equal(true);
      }),
    );

    it("allows a type nobody has chosen yet", async () => {
      await ask("/subscribe/email", { email }).expect(200);
      await ask("/notification-status/push", { email }).expect(200);
      const stored = await models.Subscription.findOne({ email }).lean();
      expect(stored.notifications).to.not.have.property("push");
    });

    it("finds the email from the user id", async () => {
      const user = await insertUser();
      const body = { user_id: `${user._id}` };
      await ask("/unsubscribe/email", body).expect(200);
      await ask("/notification-status/email", body).expect(403);
      await ask("/notification-status/email", { email: user.email }).expect(403);
      await ask("/subscribe/email", body).expect(200);
      await ask("/notification-status/email", body).expect(200);
    });

    it("refuses an unknown user id", async () => {
      const body = { user_id: `${id()}` };
      await ask("/subscribe/email", body).expect(400);
      await ask("/unsubscribe/email", body).expect(400);
      await ask("/notification-status/email", body).expect(400);
      expect(await models.Subscription.countDocuments({})).to.equal(0);
    });
  });

  describe("newsletter", () => {
    it("subscribes without tags, which are optional", async () => {
      await api.post("/newsletter/subscribe").send({ email }).expect(200);
      expect(mailchimp.setListMember.calledOnce).to.equal(true);
    });

    it("adds new tags to those the person already has", async () => {
      mailchimp.setListMember.resolves({ tags: [{ name: "old" }] });
      await api
        .post("/newsletter/subscribe")
        .send({ email, tags: ["new", "old"] })
        .expect(200);
      const { body } = mailchimp.updateListMemberTags.firstCall.args[2];
      expect(body.tags.map(({ name }) => name)).to.deep.equal(["old", "new"]);
    });

    it("finds the same subscriber whatever the capitals", async () => {
      await api
        .post("/newsletter/subscribe")
        .send({ email: email.toUpperCase(), tags: ["a"] })
        .expect(200);
      await api.post("/newsletter/unsubscribe").send({ email }).expect(200);
      const [subscribed, unsubscribed] = mailchimp.setListMember.args;
      expect(subscribed[1]).to.equal(unsubscribed[1]);
    });

    it("says so when Mailchimp does not unsubscribe the person", async () => {
      mailchimp.setListMember.resolves({ status: "subscribed" });
      await api.post("/newsletter/unsubscribe").send({ email }).expect(500);
    });

    it("answers that subscribing again is not available", async () => {
      await api.post("/newsletter/resubscribe").send({ email }).expect(501);
      expect(mailchimp.setListMember.called).to.equal(false);
    });
  });

  describe("cohorts of a user", () => {
    const cohort = `${id()}`;
    const cohortsOf = async (user) =>
      ((await find(user.email)).cohorts || []).map(String);
    const assign = (user) =>
      api
        .post(`/${user._id}/cohorts/assign`)
        .send({ cohort_ids: [cohort], user_id: `${user._id}` });
    const list = (user) => api.get(`/${user._id}/cohorts`);

    beforeEach(async () => {
      caller = await insertUser();
    });

    it("lets somebody add to and list their own", async () => {
      await assign(caller).expect(200);
      await assign(caller).expect(200);
      const { body } = await list(caller).expect(200);
      expect(body.cohorts).to.deep.equal([cohort]);
    });

    it("refuses the cohorts of somebody else", async () => {
      const other = await insertUser({ cohorts: [id()] });
      await assign(other).expect(403);
      const { body } = await list(other).expect(403);
      expect(JSON.stringify(body)).to.not.include(`${other.cohorts[0]}`);
      expect(await cohortsOf(other)).to.have.length(1);
    });

    it("lets a system admin add to and list those of anybody", async () => {
      const rbac = require("@services/rbac.service");
      sinon.stub(rbac.prototype, "isSystemSuperAdmin").resolves(true);
      const other = await insertUser();
      await assign(other).expect(200);
      await list(other).expect(200);
      expect(await cohortsOf(other)).to.deep.equal([cohort]);
    });

    it("still answers 400 for an id that is not valid", async () => {
      await api.get("/not-an-id/cohorts").expect(400);
    });
  });

  describe("consent and onboarding", () => {
    beforeEach(async () => {
      caller = await insertUser();
    });

    it("saves the analytics choice of the caller", async () => {
      await api.patch("/consent").send({ analytics: false }).expect(200);
      expect((await find(caller.email)).consent.analytics).to.equal(false);
      await api.patch("/consent").send({ analytics: "maybe" }).expect(400);
    });

    it("keeps each completed step once and the dismissal", async () => {
      const step = { action: "mark_step_complete", step_id: "add-device" };
      await api.patch("/onboarding").send(step).expect(200);
      const { body } = await api.patch("/onboarding").send(step).expect(200);
      expect(body.onboarding_checklist.completed_steps).to.deep.equal(["add-device"]);
      const last = await api
        .patch("/onboarding")
        .send({ action: "dismiss_checklist" })
        .expect(200);
      expect(last.body.onboarding_checklist.is_dismissed).to.equal(true);
    });
  });
});
