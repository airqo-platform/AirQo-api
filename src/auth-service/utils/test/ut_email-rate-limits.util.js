require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");

const TENANT = "airqo";
const randomLogin = () =>
  ["Aa1!", require("crypto").randomBytes(9).toString("base64url")].join("");

describe("per-email limits (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, VerifyTokenModel, CounterModel, mailer, userUtil;
  let dbRateLimiter, EMAIL_RATE_LIMITS, clock, email, password;
  let runId = 0;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    VerifyTokenModel = require("@models/VerifyToken");
    CounterModel = require("@models/RateLimitCounter");
    mailer = require("@utils/common/mailer.util");
    userUtil = require("@utils/user.util");
    ({
      dbRateLimiter,
      EMAIL_RATE_LIMITS,
    } = require("@utils/common/email-rate-limit.util"));
  });

  beforeEach(() => {
    runId += 1;
    email = `limits.${runId}.${Date.now()}@example.com`;
    password = randomLogin();
    // Fix the time to the start of an hour, so no window ends mid-test.
    const hour = 60 * 60 * 1000;
    clock = sinon.useFakeTimers({
      now: Math.ceil(Date.now() / hour) * hour,
      toFake: ["Date"],
    });
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") {
        sinon.stub(mailer, name).resolves({ success: true, status: 200 });
      }
    }
  });

  afterEach(() => sinon.restore());

  const attempt = (rule, who = email, action = "test_action") =>
    dbRateLimiter(TENANT, who, action, rule);

  const signUpMobile = (who = email) =>
    userUtil.registerMobileUser(
      {
        body: { firstName: "Moses", lastName: "M", email: who, password },
        query: { tenant: TENANT },
        headers: {},
      },
      sinon.spy()
    );
  const enterCode = (token, who = email) =>
    userUtil.verifyMobileEmail(
      { body: { email: who }, params: { token }, query: { tenant: TENANT } },
      sinon.spy()
    );
  const resend = () =>
    userUtil.mobileVerificationReminder({ tenant: TENANT, email }, sinon.spy());
  const sentCodes = () =>
    mailer.sendVerificationEmail.args.map(([params]) => params.token);
  const wrongCode = (code) => (code === "00000" ? "11111" : "00000");

  describe("dbRateLimiter", () => {
    const rule = { limit: 2, windowMs: 60000 };

    it("allows up to the limit, then refuses until the next window", async () => {
      expect((await attempt(rule)).allowed).to.equal(true);
      expect((await attempt(rule, ` ${email.toUpperCase()} `)).allowed).to.equal(true);
      clock.tick(20000);
      expect(await attempt(rule)).to.deep.equal({
        allowed: false,
        remainingMs: 40000,
      });
      clock.tick(40000);
      expect((await attempt(rule)).allowed).to.equal(true);
    });

    it("counts each email and action separately", async () => {
      const one = { limit: 1, windowMs: 60000 };
      await attempt(one);
      expect((await attempt(one)).allowed).to.equal(false);
      expect((await attempt(one, `other.${email}`)).allowed).to.equal(true);
      expect((await attempt(one, email, "other_action")).allowed).to.equal(true);
    });

    it("allows exactly the limit when requests arrive together", async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, () => attempt({ limit: 3, windowMs: 60000 }))
      );
      expect(results.filter((r) => r.allowed)).to.have.length(3);
    });

    it("stores no email address and sets an expiry", async () => {
      await attempt(rule, email, "stored_action");
      const stored = await CounterModel(TENANT)
        .find({ _id: /^stored_action:/ })
        .lean();
      expect(stored).to.have.length(1);
      expect(JSON.stringify(stored)).to.not.include(email);
      expect(stored[0].expiresAt.getTime()).to.equal(Date.now() + 60000);
      await CounterModel(TENANT).init();
      const indexes = await CounterModel(TENANT).collection.indexes();
      const ttl = indexes.find((index) => index.key.expiresAt === 1);
      expect(ttl && ttl.expireAfterSeconds).to.equal(0);
    });

    it("follows failClosed when the counter can't be read", async () => {
      sinon
        .stub(CounterModel(TENANT), "findOneAndUpdate")
        .throws(new Error("db down"));
      expect((await attempt(rule)).allowed).to.equal(true);
      expect((await attempt({ ...rule, failClosed: true })).allowed).to.equal(false);
    });
  });

  it("stops sending web confirmation emails after the limit", async () => {
    const { limit, windowMs } = EMAIL_RATE_LIMITS.WEB_VERIFICATION_REMINDER;
    await UserModel(TENANT).create({
      firstName: "Wen",
      lastName: "W",
      email,
      userName: email,
      password,
      analyticsVersion: 3,
    });
    const login = () =>
      userUtil.loginWithEnhancedTokens(
        { body: { email, password }, query: { tenant: TENANT }, headers: {} },
        sinon.spy()
      );

    for (let i = 0; i < limit + 2; i++) {
      const result = await login();
      // The login answer is the same whether or not an email was sent.
      expect(result.status).to.equal(403);
      expect(result.message).to.include("Account not verified");
    }
    expect(mailer.verifyEmail.callCount).to.equal(limit);

    clock.tick(windowMs);
    await login();
    expect(mailer.verifyEmail.callCount).to.equal(limit + 1);
  });

  it("caps mobile code attempts, then accepts the right code later", async () => {
    const { limit, windowMs } = EMAIL_RATE_LIMITS.MOBILE_EMAIL_VERIFY_ATTEMPT;
    await signUpMobile();
    const [code] = sentCodes();

    for (let i = 0; i < limit; i++) {
      const wrong = await enterCode(wrongCode(code));
      expect(wrong.message).to.equal("Invalid or expired verification code");
    }
    const refused = await enterCode(code);
    expect(refused.success).to.equal(false);
    expect(refused.message).to.equal("Too many verification attempts");

    clock.tick(windowMs);
    expect((await enterCode(code)).success).to.equal(true);
  });

  it("only accepts a mobile code for the account it was issued to", async () => {
    const other = `other.${email}`;
    await signUpMobile();
    await signUpMobile(other);
    const [mine, theirs] = sentCodes();

    expect((await enterCode(mine, other)).success).to.equal(false);
    const user = await UserModel(TENANT).findOne({ email: other }).lean();
    expect(user.verified).to.equal(false);
    expect((await enterCode(theirs, other)).success).to.equal(true);
    expect((await enterCode(mine)).success).to.equal(true);
  });

  it("still accepts codes issued before accounts were stored with them", async () => {
    await signUpMobile();
    const [code] = sentCodes();
    await VerifyTokenModel(TENANT).updateOne(
      { token: code },
      { $unset: { user_id: 1 } }
    );
    expect((await enterCode(code)).success).to.equal(true);
  });

  it("keeps only the three newest mobile codes", async () => {
    await signUpMobile();
    for (let i = 0; i < 3; i++) {
      clock.tick(1000);
      expect((await resend()).success).to.equal(true);
    }
    const codes = sentCodes();
    expect(codes).to.have.length(4);
    const refused = await resend();
    expect(refused.message).to.equal(
      "Please wait before requesting another verification code"
    );

    expect((await enterCode(codes[0])).success).to.equal(false);
    expect((await enterCode(codes[1])).success).to.equal(true);
  });

  it("keeps a delivered code when later emails fail to send", async () => {
    await signUpMobile();
    const [delivered] = sentCodes();
    const user = await UserModel(TENANT).findOne({ email }).lean();
    mailer.sendVerificationEmail.onCall(1).resolves({ success: false, message: "down" });
    mailer.sendVerificationEmail.onCall(2).rejects(new Error("down"));
    mailer.sendVerificationEmail.onCall(3).resolves({ success: false, message: "down" });
    for (let i = 0; i < 3; i++) {
      clock.tick(1000);
      expect((await resend()).success).to.equal(false);
    }
    expect(sentCodes()).to.have.length(4);

    const live = await VerifyTokenModel(TENANT).find({ user_id: user._id }).lean();
    expect(live.map((code) => code.token)).to.deep.equal([delivered]);
    expect((await enterCode(delivered)).success).to.equal(true);
  });

  for (const [label, fail] of [
    ["is refused", (stub) => stub.resolves({ success: false, message: "down" })],
    ["throws", (stub) => stub.rejects(new Error("down"))],
  ]) {
    it(`leaves no code behind when the sign-up email ${label}`, async () => {
      fail(mailer.sendVerificationEmail);
      expect((await signUpMobile()).success).to.equal(false);
      const [token] = sentCodes();
      expect(token).to.match(/^\d{5}$/);
      expect(await VerifyTokenModel(TENANT).countDocuments({ token })).to.equal(0);
    });
  }

  it("finds an account's codes through an index", async () => {
    await VerifyTokenModel(TENANT).init();
    const indexes = await VerifyTokenModel(TENANT).collection.indexes();
    expect(indexes.map((index) => index.key)).to.deep.include({ user_id: 1, createdAt: -1 });
  });

  it("keeps three codes when resends arrive together", async () => {
    await signUpMobile();
    const user = await UserModel(TENANT).findOne({ email }).lean();
    clock.tick(1000);
    await VerifyTokenModel(TENANT).create({
      token: `9${String(runId).padStart(4, "0")}`,
      user_id: user._id,
      expires: new Date(Date.now() + 60000),
    });
    clock.tick(1000);
    await Promise.all([resend(), resend(), resend()]);

    const live = await VerifyTokenModel(TENANT).find({ user_id: user._id }).lean();
    expect(live.map((code) => code.token)).to.have.members(sentCodes().slice(1));
  });

  it("completes when a resend drops the code while it is being checked", async () => {
    await signUpMobile();
    const [code] = sentCodes();
    // The same digits now belong to somebody else.
    const someoneElse = new (require("mongoose").Types.ObjectId)();
    const modify = UserModel(TENANT).modify;
    sinon.stub(UserModel(TENANT), "modify").callsFake(async function (...args) {
      await VerifyTokenModel(TENANT).updateOne({ token: code }, { user_id: someoneElse });
      return modify.apply(this, args);
    });

    const result = await enterCode(code);
    expect(result.success, result.message).to.equal(true);
    expect(mailer.afterEmailVerification.calledOnce).to.equal(true);
    expect(await VerifyTokenModel(TENANT).countDocuments({ token: code })).to.equal(1);
  });

  it("does not accept a mobile code as a web confirmation link", async () => {
    await signUpMobile();
    const [code] = sentCodes();
    const user = await UserModel(TENANT).findOne({ email }).lean();
    const next = sinon.spy();
    const result = await require("@utils/token.util").verifyEmail(
      { params: { user_id: String(user._id), token: code }, query: { tenant: TENANT } },
      next
    );

    expect(result).to.equal(undefined);
    expect(next.callCount).to.equal(1);
    expect(next.firstCall.args[0].statusCode).to.equal(400);
    expect((await UserModel(TENANT).findOne({ email }).lean()).verified).to.equal(false);
    expect((await enterCode(code)).success).to.equal(true);
  });

  it("lets someone submit a sign-up again straight away", async () => {
    expect((await signUpMobile()).success).to.equal(true);
    const second = await signUpMobile();
    expect(second.message).to.include("Account exists but not verified");
  });
});
