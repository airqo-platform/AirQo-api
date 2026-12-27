require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const gateModule = require("@config/slack-alert-gate");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const CompromisedTokenLogModel = require("@models/CompromisedTokenLog");
const EmailLogModel = require("@models/EmailLog");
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

  it("caps an outage per hour, with separate allowances for business alerts", async () => {
    const gate = pod();
    const word = (i) => String.fromCharCode(97 + i).repeat(4);
    for (let i = 0; i < 15; i++) await gate.handle(event(`broken ${word(i)}`));
    for (let i = 0; i < 12; i++) await gate.handle(event(`PAYMENT ${i}`, "ops-alerts"));
    await gate.handle(event("token changed", "token-security-audit", "INFO"));
    expect(posts).to.have.length(21);
    expect(posts[20]).to.equal("token changed");
    await gate.flush();
    expect((await tallies()).reduce((n, t) => n + (t.suppressed || 0), 0)).to.equal(7);
  });

  it("posts an alert held back by the cap the next time it happens, on any pod", async () => {
    const [a, b] = [pod(), pod()];
    for (let i = 0; i < 10; i++) await a.handle(event(`PAYMENT ${i}`, "ops-alerts"));
    await a.handle(event("held", "ops-alerts"));
    await a.flush();
    expect(posts).to.not.include("held");
    await b.handle(event("held", "ops-alerts"));
    now += HOUR + 1;
    await a.handle(event("held", "ops-alerts"));
    expect(posts.filter((p) => p === "held")).to.have.length(1);
  });

  it("never adds a count twice when a save is retried after partly succeeding", async () => {
    const real = SlackAlertTallyModel("airqo");
    let calls = 0;
    const gate = pod({
      getModel: () => ({
        updateOne: (...args) => real.updateOne(...args),
        bulkWrite: async (ops, options) => {
          const result = await real.bulkWrite(ops, options);
          calls += 1;
          if (calls === 2) throw new Error("connection lost after the write");
          return result;
        },
      }),
    });
    for (let i = 0; i < 4; i++) await gate.handle(event("Mongo timeout"));
    await gate.flush();
    await gate.handle(event("Mongo timeout"));
    await gate.drain();
    expect((await tallies())[0].suppressed).to.equal(4);
  });

  it("waits for unfinished alerts and saves before the last save", async () => {
    const gate = pod();
    await gate.handle(event("slow"));
    gate.handle(event("slow"));
    gate.flush();
    gate.handle(event("slow"));
    gate.handle(event("new"));
    gate.handle(event("new"));
    await gate.drain();
    expect(posts).to.deep.equal(["slow", "new"]);
    expect((await tallies()).map((t) => t.suppressed).sort()).to.deep.equal([1, 2]);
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

  it("adds a retried batch once, however many other pods save meanwhile", async () => {
    const real = SlackAlertTallyModel("airqo");
    let failing = true;
    const slow = pod({
      getModel: () => ({
        updateOne: (...args) => real.updateOne(...args),
        bulkWrite: async (ops, options) => {
          await real.bulkWrite(ops, options);
          if (failing && ops[0].updateOne.update.$inc) throw new Error("connection lost after the write");
        },
      }),
    });
    for (let i = 0; i < 3; i++) await slow.handle(event("busy"));
    await slow.flush();
    const other = pod();
    for (let i = 0; i < 25; i++) {
      await other.handle(event("busy"));
      await other.flush();
    }
    failing = false;
    await slow.flush();
    expect((await tallies())[0].suppressed).to.equal(27);
  });

  it("tries again, from any pod, when Slack doesn't accept the alert", async () => {
    sinon.stub(console, "error");
    let reject;
    const a = pod({ post: () => new Promise((_, no) => (reject = no)) });
    const b = pod();
    const first = a.handle(event("down"));
    while (!reject) await new Promise((r) => setTimeout(r, 5));
    await b.handle(event("down")); // counted: the other pod is still posting
    expect(posts).to.have.length(0);
    reject(new Error("ratelimited"));
    await first;
    await b.handle(event("down"));
    await a.handle(event("down"));
    expect(posts).to.have.length(1);
    await a.drain();
    await b.drain();
    expect((await tallies())[0].suppressed).to.equal(3);
  });

  it("saves counts on shutdown while Slack is slow, and still records its answer", async () => {
    let answer;
    const gate = pod({ post: () => new Promise((resolve) => (answer = resolve)) });
    gate.handle(event("slow"));
    while (!answer) await new Promise((r) => setTimeout(r, 5));
    gate.handle(event("slow"));
    const drained = gate.drain();
    await new Promise((r) => setTimeout(r, 300));
    expect((await tallies())[0].suppressed).to.equal(1);
    gate.handle(event("slow"));
    await new Promise((r) => setTimeout(r, 2000));
    expect((await tallies())[0].suppressed).to.equal(2);
    expect((await tallies())[0].posted_at).to.equal(undefined);
    answer();
    await drained;
    expect((await tallies())[0].posted_at).to.be.a("date");
  }).timeout(5000);

  it("gives up on a batch before its ID may be removed", async () => {
    let failing = true;
    const real = SlackAlertTallyModel("airqo");
    const gate = pod({
      getModel: () => ({
        updateOne: (...args) => real.updateOne(...args),
        bulkWrite: async (ops, options) => {
          await real.bulkWrite(ops, options);
          if (failing && ops[0].updateOne.update.$inc) throw new Error("connection lost after the write");
        },
      }),
    });
    for (let i = 0; i < 3; i++) await gate.handle(event("busy"));
    await gate.flush();
    failing = false;
    now += 7 * 24 * HOUR;
    await real.updateMany({}, { $unset: { batches: 1 } });
    await gate.flush();
    expect((await tallies())[0].suppressed).to.equal(2);
  });

  it("lets another pod post when the first stopped halfway", async () => {
    let posting;
    const started = new Promise((resolve) => (posting = resolve));
    pod({ post: () => { posting(); return new Promise(() => {}); } }).handle(event("down"));
    await started;
    now += 3 * 60 * 1000;
    await pod().handle(event("down"));
    expect(posts).to.have.length(1);
  });

  it("posts an alert again after ten quiet days, even with unreported counts", async () => {
    const gate = pod();
    await gate.handle(event("down"));
    await gate.handle(event("down"));
    await gate.flush();
    now += 11 * 24 * HOUR;
    await Promise.all([pod().handle(event("down")), pod().handle(event("down"))]);
    expect(posts).to.have.length(2);
    expect((await tallies())[0].suppressed).to.equal(1);
  });

  it("masks API tokens and JWTs", async () => {
    await pod().handle(event(`token ${TOKEN} jwt eyJhbGci.eyJzdWIi.c2ln-x PADDLE_REQUEST_FORBIDDEN`));
    expect(posts[0]).to.equal("token ...5FNR jwt [JWT] PADDLE_REQUEST_FORBIDDEN");
  });

  it("works as the log4js Slack appender and saves counts on shutdown", async () => {
    const send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    // Start-up jobs in this process may log errors of their own meanwhile.
    const ownPosts = () =>
      send.args.map(([p]) => p.text).filter((text) => text.includes("PROD -- pipeline"));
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
    for (let i = 0; i < 100 && ownPosts().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((resolve) => log4js.shutdown(resolve));
    log4js.configure({
      appenders: { out: { type: "console" } },
      categories: { default: { appenders: ["out"], level: "off" } },
    });
    expect(ownPosts()).to.have.length(1);
    expect(ownPosts()[0]).to.include("boom ...5FNR");
    const own = (await tallies()).find((t) => t.category === "PROD -- pipeline");
    expect(own.suppressed).to.equal(4);
  });

  describe("weekly Slack summary", () => {
    const keys = ["SLACK_TOKEN", "SLACK_CHANNEL", "SLACK_USERNAME"];
    let send;
    let original;
    beforeEach(() => {
      original = keys.map((k) => constants[k]);
      keys.forEach((k) => (constants[k] = "x"));
      send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    });
    afterEach(() => keys.forEach((k, i) => (constants[k] = original[i])));
    const run = async () => {
      await CronLockModel("airqo").deleteMany({});
      await sendWeeklySlackSummary();
    };

    it("sends nothing when nothing was repeated", async () => {
      await pod().handle(event("only once"));
      await run();
      expect(send.called).to.equal(false);
    });

    it("sends one message with statistics, then starts counting again", async () => {
      const gate = pod();
      for (let i = 0; i < 6; i++) await gate.handle(event("Mongo timeout"));
      for (let i = 0; i < 3; i++) await gate.handle(event("Kafka timeout"));
      await gate.flush();
      await run();
      expect(send.firstCall.args[0].text).to.include(`[${constants.ENVIRONMENT}]`)
        .and.include("2 alert(s) occurred 7 more time(s)")
        .and.include("5x [ERROR] Mongo timeout");
      await run();
      expect(send.callCount).to.equal(1);
    });

    it("moves records from the first version to the current expiry rule", async () => {
      const { collection } = SlackAlertTallyModel("airqo");
      await collection.createIndex({ last_at: 1 }, { expireAfterSeconds: 10 * 24 * 60 * 60 });
      await collection.insertOne({ key: "old", posted_at: new Date(), last_at: new Date() });
      await run();
      const ttl = (await collection.indexes()).filter((i) => i.expireAfterSeconds);
      expect(ttl.map((i) => [i.key, i.partialFilterExpression])).to.deep.equal([[{ last_at: -1 }, { suppressed: 0 }]]);
      expect((await tallies())[0].suppressed).to.equal(0);
      await run(); // nothing left to move
      expect(send.called).to.equal(false);
    });

    it("drops batch IDs of pods long gone", async () => {
      const at = (days) => new Date(Date.now() - days * 24 * HOUR);
      await SlackAlertTallyModel("airqo").create({
        key: "k", level: "ERROR", sample: "x", suppressed: 2, last_at: at(0),
        batches: { gone: { id: "1", at: at(8) }, live: { id: "2", at: at(0) } },
      });
      await run();
      const [saved] = await tallies();
      expect(saved.suppressed).to.equal(0);
      expect(Object.keys(saved.batches)).to.deep.equal(["live"]);
    });

    it("keeps a batch ID that was replaced while Slack was answering", async () => {
      const model = SlackAlertTallyModel("airqo");
      await model.create({
        key: "k", level: "ERROR", sample: "x", suppressed: 2, last_at: new Date(),
        batches: { g: { id: "1", at: new Date(Date.now() - 8 * 24 * HOUR) } },
      });
      send.callsFake(async (_, done) => {
        await model.updateOne({ key: "k" }, { $inc: { suppressed: 3 }, $set: { "batches.g": { id: "2", at: new Date() } } });
        done(null, {});
      });
      await run();
      const [saved] = await tallies();
      expect(saved.suppressed).to.equal(3);
      expect(saved.batches.g.id).to.equal("2");
    });

    it("keeps the counts when Slack doesn't accept the message", async () => {
      const gate = pod();
      for (let i = 0; i < 3; i++) await gate.handle(event("Mongo timeout"));
      await gate.flush();
      send.onCall(0).callsFake((_, done) => done(new Error("ratelimited")));
      await run();
      await run();
      expect(send.callCount).to.equal(2);
      expect(send.secondCall.args[0].text).to.include("2x [ERROR] Mongo timeout");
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

    it("doesn't resend events when marking them processed had failed", async () => {
      const EmailLog = EmailLogModel("airqo");
      const send = sinon.stub(mailer, "sendCompromiseSummary").callsFake(async ({ email, compromiseDetails }) => {
        await EmailLog.logEmailSent({ email, emailType: "sendCompromiseSummary", metadata: { compromiseDetails } });
        return { success: true, data: {} };
      });
      const mark = sinon.stub(CompromisedTokenLogModel("airqo"), "updateMany").rejects(new Error("db"));
      await generateAndSendSummaries("airqo");
      mark.restore();
      expect(await unprocessed()).to.equal(2);
      await CompromisedTokenLogModel("airqo").create(log(0));
      await CronLockModel("airqo").deleteMany({});
      await generateAndSendSummaries("airqo");
      await EmailLog.deleteMany({ email: "o@x.org" });
      expect(send.callCount).to.equal(2);
      expect(send.secondCall.args[0].count).to.equal(1);
      expect(await unprocessed()).to.equal(0);
    });
  });
});
