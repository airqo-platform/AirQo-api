require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const gateModule = require("@config/slack-alert-gate");

const HOUR = 60 * 60 * 1000;

// Applies the few update operators the gate uses, with a unique `key`.
const fakeModel = () => {
  const docs = new Map();
  const updateOne = async ({ key, posted_at, recent_batches }, update, { upsert } = {}) => {
    const doc = docs.get(key);
    const matches =
      doc &&
      !(posted_at && doc.posted_at) &&
      !(recent_batches && (doc.recent_batches || []).includes(recent_batches.$ne));
    if (!matches) {
      if (!upsert) return;
      if (doc) throw Object.assign(new Error("duplicate"), { code: 11000 });
      docs.set(key, { key, ...update.$setOnInsert });
    }
    const target = docs.get(key);
    Object.assign(target, update.$set, update.$max);
    for (const [k, n] of Object.entries(update.$inc || {})) target[k] = (target[k] || 0) + n;
    for (const [k, p] of Object.entries(update.$push || {})) target[k] = [...(target[k] || []), ...p.$each];
  };
  return {
    docs,
    updateOne,
    bulkWrite: async (ops) => {
      for (const op of ops) await updateOne(op.updateOne.filter, op.updateOne.update, op.updateOne);
    },
  };
};

describe("slack-alert-gate", () => {
  let posts, now, model;
  const pod = (overrides = {}) =>
    gateModule.createGate({
      post: (e) => posts.push(e.data[0]),
      getModel: () => model,
      now: () => now,
      ...overrides,
    });
  const event = (text, categoryName = "PROD -- job", level = "ERROR") => ({ data: [text], categoryName, level });
  const tallies = () => [...model.docs.values()];

  beforeEach(() => {
    posts = [];
    now = Date.now();
    model = fakeModel();
  });
  afterEach(() => sinon.restore());

  it("posts a repeated alert once across pods, keeping the count and latest figures", async () => {
    const [a, b] = [pod(), pod()];
    for (let i = 0; i < 10; i++) {
      await (i % 2 ? a : b).handle(event(`CRITICAL: ${50 + i}.10% not transmitting (${i}/99)`));
    }
    await b.flush();
    await a.flush();
    expect(posts).to.have.length(1);
    expect(tallies()).to.have.length(1);
    expect(tallies()[0].suppressed).to.equal(9);
    expect(tallies()[0].sample).to.include("59.10%");
  });

  it("posts different problems separately, up to the hourly limit, and held ones later", async () => {
    const gate = pod();
    const word = (i) => String.fromCharCode(97 + i).repeat(4);
    for (let i = 0; i < 12; i++) await gate.handle(event(`broken ${word(i)}`));
    expect(posts).to.have.length(10);
    await gate.flush();
    now += HOUR + 1;
    await gate.handle(event(`broken ${word(11)}`));
    expect(posts).to.have.length(11);
  });

  it("treats one crash reported by several handlers as one alert, without stack-trace messages", async () => {
    const gate = pod();
    await gate.handle(event("💥 Uncaught Exception: boom", "PROD -- bin/server"));
    await gate.handle(event("💥 Uncaught Exception in some-job: boom", "PROD -- some-job"));
    await gate.handle({ ...event("", "PROD -- db"), data: ["There was an uncaught error", new Error("boom")] });
    await gate.handle(event("Stack: Error: boom at x.js:1"));
    await gate.handle(event("🐛🐛 Stack trace: Error: boom"));
    expect(posts).to.have.length(1);
    const reason = new Error("rejected");
    await gate.handle({ ...event(""), data: ["🚫 Unhandled Rejection at:", {}, "reason:", reason] });
    await gate.handle({ ...event("", "other"), data: ["🚫 Unhandled Rejection in job at:", {}, "reason:", reason] });
    expect(posts).to.have.length(2);
  });

  it("without a database posts once per pod, then saves the counts exactly once", async () => {
    let failures = 2;
    const gate = pod({
      getModel: () => ({
        updateOne: async () => { throw new Error("not connected"); },
        bulkWrite: async (ops) => {
          await model.bulkWrite(ops);
          if (failures-- > 0) throw new Error("connection lost after the write");
        },
      }),
    });
    for (let i = 0; i < 4; i++) await gate.handle(event("db down"));
    await gate.drain();
    expect(posts).to.have.length(1);
    expect(tallies()[0].suppressed).to.equal(3);
  });

  it("goes by the logger's alertKey when there is one", async () => {
    const gate = pod();
    const keyed = (text, alertKey) => ({ ...event(text), context: { alertKey } });
    await gate.handle(keyed("CRITICAL 51%", "outage:1"));
    await gate.handle(keyed("CRITICAL 60%", "outage:1"));
    await gate.handle(keyed("CRITICAL 51%", "outage:2"));
    expect(posts).to.deep.equal(["CRITICAL 51%", "CRITICAL 51%"]);
  });

  it("masks API tokens and JWTs", async () => {
    await pod().handle(event("token ABCD1234EFGH5FNR jwt eyJhbGci.eyJzdWIi.c2ln-x"));
    expect(posts[0]).to.equal("token ...5FNR jwt [JWT]");
  });
});

describe("weekly Slack summary", () => {
  const network = { totalAlerts: 84, warningCount: 3, criticalCount: 1, avg_not_transmitting_percentage: 20, max_not_transmitting_percentage: 52 };
  const keys = ["SLACK_TOKEN", "SLACK_CHANNEL", "SLACK_USERNAME"];
  let original, job, send, statistics, rateLimits, alerts, bulkWrite;

  beforeEach(() => {
    original = keys.map((k) => constants[k]);
    keys.forEach((k) => (constants[k] = "x"));
    send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    statistics = sinon.stub().resolves({ success: true, data: [network] });
    rateLimits = sinon.stub().resolves([{ _id: "c1", triggeredCount: 2, blockedCount: 40, maxQpm: 90 }]);
    alerts = [{ _id: "1", suppressed: 5, level: "ERROR", sample: "Mongo timeout", last_at: new Date() }];
    bulkWrite = sinon.stub().resolves();
    const chain = { select: () => chain, sort: () => chain, lean: async () => alerts };
    job = proxyquire("@bin/jobs/weekly-slack-summary-job", {
      "@models/NetworkStatusAlert": () => ({
        getStatistics: statistics,
        getStatisticsByNetwork: async () => ({ success: true, data: [{ _id: "airqo", avg_total_monitors: 200 }] }),
      }),
      "@models/RateLimitEvent": () => ({ getSummary: rateLimits }),
      "@models/SlackAlertTally": () => ({ find: () => chain, bulkWrite }),
      "node-cron": { schedule: () => ({ stop() {} }) },
    });
  });
  afterEach(() => {
    keys.forEach((k, i) => (constants[k] = original[i]));
    delete global.cronJobs[job.JOB_NAME];
    sinon.restore();
  });

  it("sends one message covering seven days, then subtracts the reported counts", async () => {
    await job.sendWeeklySlackSummary();
    expect(send.callCount).to.equal(1);
    expect(send.firstCall.args[0].text).to.include(constants.ENVIRONMENT)
      .and.include("Critical: 1").and.include("AIRQO")
      .and.include("Requests blocked: 40").and.include("5x [ERROR] Mongo timeout");
    const { $gte, $lt } = statistics.firstCall.args[0].filter.checked_at;
    expect(($lt - $gte) / (24 * HOUR)).to.equal(7);
    expect(bulkWrite.firstCall.args[0][0].updateOne.update.$inc.suppressed).to.equal(-5);
  });

  it("sends nothing when there is nothing to report", async () => {
    statistics.resolves({ success: true, data: [] });
    rateLimits.resolves([]);
    alerts = [];
    await job.sendWeeklySlackSummary();
    expect(send.called).to.equal(false);
  });

  it("still sends the rest when one section fails", async () => {
    statistics.rejects(new Error("db"));
    await job.sendWeeklySlackSummary();
    expect(send.firstCall.args[0].text).to.include("Network status could not be loaded").and.include("Mongo timeout");
  });

  it("keeps the counts when Slack doesn't accept the message", async () => {
    send.callsFake((_, done) => done(new Error("ratelimited")));
    let error;
    await job.sendWeeklySlackSummary().catch((e) => (error = e));
    expect(error.message).to.equal("ratelimited");
    expect(bulkWrite.called).to.equal(false);
  });
});
