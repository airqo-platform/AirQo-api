require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const express = require("express");
const request = require("supertest");
const moment = require("moment-timezone");
const slack = require("slack");
const constants = require("@config/constants");
const SignupTallyModel = require("@models/SignupTally");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const CronLockModel = require("@models/CronLock");
const { signupProtection } = require("@middleware/signup-protection");
const { sendWeeklySlackSummary } = require("@bin/jobs/weekly-slack-summary-job");
const {
  recordSignupEvent,
  summariseSignups,
} = require("@utils/common/signup-tally.util");

describe("sign-up counts and weekly summary (in-memory MongoDB)", function () {
  this.timeout(30000);
  const settings = [
    "SIGNUP_PROTECTION_MODE",
    "SIGNUP_CAPTCHA_REQUIRED",
    "BYPASS_RATE_LIMIT",
    "SLACK_TOKEN",
    "SLACK_CHANNEL",
    "SLACK_USERNAME",
  ];
  let original;

  const model = () => SignupTallyModel("airqo");
  const saved = async (event) =>
    (await model().find({ event }).lean()).reduce((sum, r) => sum + r.count, 0);
  // Counting isn't awaited by the request, so wait for the total to be reached.
  const expectSaved = async (event, expected) => {
    const deadline = Date.now() + 10000;
    while ((await saved(event)) < expected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await saved(event)).to.equal(expected);
  };
  const add = (daysAgo, event, detail, count, peak) => {
    const day = moment.utc().startOf("day").subtract(daysAgo, "days").toDate();
    return model().create({
      _id: `${daysAgo}|${event}|${detail}`, day, event, detail, count, peak,
    });
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  beforeEach(async () => {
    original = settings.map((key) => constants[key]);
    Object.assign(constants, {
      SIGNUP_PROTECTION_MODE: "monitor",
      SIGNUP_CAPTCHA_REQUIRED: false,
      BYPASS_RATE_LIMIT: false,
      SLACK_TOKEN: "x",
      SLACK_CHANNEL: "x",
      SLACK_USERNAME: "x",
    });
    await Promise.all([
      model().deleteMany({}),
      SlackAlertTallyModel("airqo").deleteMany({}),
      CronLockModel("airqo").deleteMany({}),
    ]);
  });

  afterEach(async () => {
    settings.forEach((key, i) => (constants[key] = original[i]));
    sinon.restore();
    await model().deleteMany({});
  });

  const signUp = async (ip, times) => {
    const app = express();
    app.use(express.json());
    app.post("/registerUser", ...signupProtection, (req, res) => res.sendStatus(201));
    const statuses = [];
    for (let i = 0; i < times; i++) {
      const res = await request(app).post("/registerUser").set("x-client-ip", ip).send({});
      statuses.push(res.status);
    }
    return statuses;
  };

  it("counts sign-ups from many pods at once in one record", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        recordSignupEvent("signup_attempt", "/register", { peak: i }),
      ),
    );
    const rows = await model().find().lean();
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ count: 20, peak: 19, detail: "/register" });
  });

  it("keeps long domains that start the same apart", async () => {
    const start = `${"a".repeat(60)}.${"b".repeat(60)}`;
    await recordSignupEvent("risky_email_domain", `${start}.one.example`);
    await recordSignupEvent("risky_email_domain", `${start}.two.example`);
    expect(await model().countDocuments({})).to.equal(2);
  });

  it("never fails a sign-up when counting fails", async () => {
    sinon.stub(model(), "updateOne").rejects(new Error("down"));
    await recordSignupEvent("signup_attempt", "/register");
    expect(await signUp("203.0.113.60", 1)).to.deep.equal([201]);
  });

  it("counts attempts, blocked sign-ups and the busiest address", async () => {
    constants.SIGNUP_PROTECTION_MODE = "enforce";
    const max = constants.SIGNUP_RATE_LIMIT_MAX;
    const statuses = await signUp("203.0.113.61", max + 2);
    expect(statuses.filter((s) => s === 429)).to.have.length(2);
    await expectSaved("signup_attempt", max + 2);
    await expectSaved("rate_limit_exceeded", 2);
    await expectSaved("captcha_missing", max);
    const { peak } = await model().findOne({ event: "signup_attempt" }).lean();
    expect(peak).to.equal(max + 2);
  });

  it("never blocks a shared internal address, and counts it", async () => {
    constants.SIGNUP_PROTECTION_MODE = "enforce";
    const times = constants.SIGNUP_RATE_LIMIT_MAX + 3;
    for (const ip of ["10.1.2.3", "::ffff:10.1.2.4"]) {
      const statuses = await signUp(ip, times);
      expect(statuses.every((s) => s === 201)).to.equal(true);
    }
    await expectSaved("internal_address", times * 2);
    await expectSaved("signup_attempt", times * 2);
  });

  it("summarises the last seven full days only", async () => {
    await add(0, "signup_attempt", "/register", 100, 50);
    await add(1, "signup_attempt", "/register", 3, 2);
    await add(7, "signup_attempt", "/registerUser", 5, 4);
    await add(8, "signup_attempt", "/register", 100, 50);
    await add(2, "risky_email_domain", "mailinator.com", 2);
    const text = await summariseSignups();
    expect(text)
      .to.include("8 attempt(s) (/registerUser 5, /register 3)")
      .and.include("most from one address: 4")
      .and.include("not blocked, monitoring only")
      .and.include("mailinator.com 2x");
  });

  it("adds sign-ups to the weekly Slack message, and sends none without any", async () => {
    const send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    await sendWeeklySlackSummary();
    expect(send.called).to.equal(false);

    await CronLockModel("airqo").deleteMany({});
    await add(1, "signup_attempt", "/register", 3, 2);
    await SlackAlertTallyModel("airqo").create({
      key: "k", level: "ERROR", sample: "Mongo timeout", suppressed: 2, last_at: new Date(),
    });
    await sendWeeklySlackSummary();
    expect(send.callCount).to.equal(1);
    expect(send.firstCall.args[0].text)
      .to.include(`[${constants.ENVIRONMENT}] Weekly auth-service alert summary`)
      .and.include("2x [ERROR] Mongo timeout")
      .and.include("Sign-ups in the last 7 days: 3 attempt(s)");
  });

  it("still sends the alerts when the sign-up summary fails", async () => {
    const send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    sinon.stub(model(), "aggregate").rejects(new Error("down"));
    await SlackAlertTallyModel("airqo").create({
      key: "k", level: "ERROR", sample: "Mongo timeout", suppressed: 2, last_at: new Date(),
    });
    await sendWeeklySlackSummary();
    expect(send.callCount).to.equal(1);
    expect(send.firstCall.args[0].text).to.not.include("Sign-ups");
  });
});
