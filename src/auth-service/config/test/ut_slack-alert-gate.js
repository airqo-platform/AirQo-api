require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const gateModule = require("@config/slack-alert-gate");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const CompromisedTokenLogModel = require("@models/CompromisedTokenLog");
const CronLockModel = require("@models/CronLock");
const { mailer } = require("@utils/common");
const { sendWeeklySlackSummary } = require("@bin/jobs/weekly-slack-summary-job");
const { generateAndSendSummaries } = require("@bin/jobs/daily-compromise-summary-job");

const HOUR = 60 * 60 * 1000;
const TOKEN = "ABCD1234EFGH5FNR";

describe("Alerts are sent once, then summarised weekly", function () {
  this.timeout(20000);
  let posts;
  let now;
  const pod = (overrides = {}) =>
    gateModule.createGate({
      post: (e) => posts.push(e.data[0]),
      now: () => now,
      ...overrides,
    });
  const event = (text, categoryName = "PROD -- x", level = "ERROR") => ({
    data: [text], categoryName, level,
  });
  const tallies = () => SlackAlertTallyModel("airqo").find({}).lean();

  before(async () => {
    for (let i = 0; i < 200; i++) {
      try {
        await SlackAlertTallyModel("airqo").init();
        return;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  });
  beforeEach(async () => {
    posts = [];
    now = Date.now();
    await Promise.all([
      SlackAlertTallyModel("airqo").deleteMany({}),
      CronLockModel("airqo").deleteMany({}),
    ]);
  });
  afterEach(() => sinon.restore());

  it("posts one alert for the same problem across pods, whoever it affects", async () => {
    const [a, b] = [pod(), pod()];
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        (i % 2 ? a : b).handle(event(`Failed for user${i}@x.org from 10.0.0.${i}: timeout after ${i}ms`)),
      ),
    );
    await a.flush();
    await b.flush();
    expect(posts).to.have.length(1);
    const saved = await tallies();
    expect(saved).to.have.length(1);
    expect(saved[0].suppressed).to.equal(19);
  });

  it("posts different problems, and each business alert, separately", async () => {
    const gate = pod();
    await gate.handle(event("Mongo timeout"));
    await gate.handle(event("Kafka timeout"));
    await gate.handle(event("PAYMENT txn_1", "ops-alerts"));
    await gate.handle(event("PAYMENT txn_2", "ops-alerts"));
    await gate.handle(event("PAYMENT txn_2", "ops-alerts"));
    expect(posts).to.deep.equal(["Mongo timeout", "Kafka timeout", "PAYMENT txn_1", "PAYMENT txn_2"]);
  });

  it("caps an outage per hour without holding back business alerts or the summary", async () => {
    const gate = pod();
    const word = (i) => String.fromCharCode(97 + i).repeat(4);
    for (let i = 0; i < 15; i++) await gate.handle(event(`broken ${word(i)}`));
    expect(posts).to.have.length(10);
    await gate.handle(event("PAYMENT", "ops-alerts"));
    await gate.handle(event("summary", "weekly-slack-summary", "INFO"));
    await gate.handle(event("summary", "weekly-slack-summary", "INFO"));
    expect(posts).to.have.length(13);
    now += HOUR + 1;
    await gate.handle(event("another problem"));
    expect(posts).to.have.length(14);
    await gate.flush();
    expect((await tallies()).reduce((n, t) => n + (t.suppressed || 0), 0)).to.equal(5);
  });

  it("without a database still posts once per pod, and saves the counts later", async () => {
    let down = true;
    const gate = pod({
      getModel: () => {
        if (down) throw new Error("not connected");
        return SlackAlertTallyModel("airqo");
      },
    });
    for (let i = 0; i < 4; i++) await gate.handle(event("db down"));
    await gate.flush();
    expect(posts).to.have.length(1);
    down = false;
    await gate.flush();
    expect((await tallies())[0].suppressed).to.equal(3);
  });

  it("masks API tokens and JWTs", async () => {
    await pod().handle(event(`token ${TOKEN} jwt eyJhbGci.eyJzdWIi.c2ln-x PADDLE_REQUEST_FORBIDDEN`));
    expect(posts[0]).to.equal("token ...5FNR jwt [JWT] PADDLE_REQUEST_FORBIDDEN");
  });

  it("works as the log4js Slack appender and saves counts on shutdown", async () => {
    const send = sinon.stub(slack.chat, "postMessage");
    const instance = log4js.configure({
      appenders: {
        slack: { type: gateModule, token: "t", channel_id: "c", username: "u" },
        slackErrors: { type: "logLevelFilter", level: "ERROR", appender: "slack" },
      },
      categories: { default: { appenders: ["slackErrors"], level: "info" } },
    });
    const logger = instance.getLogger("PROD -- pipeline");
    logger.warn("not for Slack");
    for (let i = 0; i < 5; i++) logger.error(`boom ${TOKEN}`, new Error("x"));
    for (let i = 0; i < 100 && !send.called; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((resolve) => log4js.shutdown(resolve));
    log4js.configure({
      appenders: { out: { type: "console" } },
      categories: { default: { appenders: ["out"], level: "off" } },
    });
    expect(send.callCount).to.equal(1);
    expect(send.firstCall.args[0].text).to.include("PROD -- pipeline").and.include("boom ...5FNR");
    expect((await tallies())[0].suppressed).to.equal(4);
  });

  describe("weekly Slack summary", () => {
    let info;
    const sent = () =>
      info.args.map(([text]) => String(text)).filter((text) => text.includes("alert summary"));
    beforeEach(() => {
      info = sinon.stub(Object.getPrototypeOf(log4js.getLogger("weekly-slack-summary")), "info");
    });

    it("sends nothing when nothing was repeated", async () => {
      await pod().handle(event("only once"));
      await sendWeeklySlackSummary();
      expect(sent()).to.have.length(0);
    });

    it("sends one message with statistics, then starts counting again", async () => {
      const gate = pod();
      for (let i = 0; i < 6; i++) await gate.handle(event("Mongo timeout"));
      for (let i = 0; i < 3; i++) await gate.handle(event("Kafka timeout"));
      await gate.flush();
      await sendWeeklySlackSummary();
      expect(sent()).to.have.length(1);
      expect(sent()[0]).to.include(`[${constants.ENVIRONMENT}]`)
        .and.include("2 alert(s) occurred 7 more time(s)")
        .and.include("5x [ERROR] Mongo timeout");
      await CronLockModel("airqo").deleteMany({});
      await sendWeeklySlackSummary();
      expect(sent()).to.have.length(1);
    });
  });

  describe("compromised-token summary to owners", () => {
    let environment;
    const log = (daysAgo) => ({
      email: "o@x.org", tokenHash: "h", tokenSuffix: "5FNR", ip: "1.2.3.4",
      timestamp: new Date(Date.now() - daysAgo * 24 * HOUR),
    });
    const unprocessed = () => CompromisedTokenLogModel("airqo").countDocuments({ processed: false });
    beforeEach(async () => {
      environment = constants.ENVIRONMENT;
      constants.ENVIRONMENT = "PRODUCTION ENVIRONMENT";
      await CompromisedTokenLogModel("airqo").deleteMany({});
      await CompromisedTokenLogModel("airqo").create([log(0), log(6)]);
    });
    afterEach(() => {
      constants.ENVIRONMENT = environment;
    });

    [
      ["held back by the weekly limit", { success: true, data: { blockedByCooldown: true } }, 2],
      ["not sent", { success: false, message: "x" }, 2],
      ["sent", { success: true, data: {} }, 0],
    ].forEach(([name, result, left]) => {
      it(`${left ? "keeps" : "clears"} the events when the email was ${name}`, async () => {
        const send = sinon.stub(mailer, "sendCompromiseSummary").resolves(result);
        await generateAndSendSummaries("airqo");
        expect(send.callCount).to.equal(1);
        expect(send.firstCall.args[0].count).to.equal(2);
        expect(await unprocessed()).to.equal(left);
      });
    });
  });
});
