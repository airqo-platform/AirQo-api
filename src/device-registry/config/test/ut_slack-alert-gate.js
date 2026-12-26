require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const gateModule = require("@config/slack-alert-gate");

const HOUR = 60 * 60 * 1000;

// Applies the few operators the gate uses, with a unique `key`.
const fakeModel = () => {
  const docs = new Map();
  const get = (doc, path) => path.split(".").reduce((value, k) => value && value[k], doc);
  const set = (doc, path, value) => {
    const parts = path.split(".");
    const last = parts.pop();
    parts.reduce((o, k) => (o[k] = o[k] || {}), doc)[last] = value;
  };
  const test = (value, condition) =>
    Object.entries(condition).every(([op, x]) => {
      if (op === "$exists") return (value !== undefined) === x;
      if (op === "$lt") return value < x;
      if (op === "$gte") return value >= x;
      if (op === "$ne") return value !== x;
      if (op === "$not") return !test(value, x);
      throw new Error(`unsupported ${op}`);
    });
  const updateOne = async ({ key, ...conditions }, update, { upsert } = {}) => {
    const doc = docs.get(key);
    if (!doc || !Object.entries(conditions).every(([path, c]) => test(get(doc, path), c))) {
      if (!upsert) return;
      if (doc) throw Object.assign(new Error("duplicate"), { code: 11000 });
      docs.set(key, { key, ...update.$setOnInsert });
    }
    const target = docs.get(key);
    for (const [k, v] of Object.entries(update.$set || {})) set(target, k, v);
    for (const k of Object.keys(update.$unset || {})) delete target[k];
    for (const [k, n] of Object.entries(update.$inc || {})) target[k] = (target[k] || 0) + n;
  };
  return {
    docs,
    updateOne,
    findOne: ({ key }) => ({ lean: async () => docs.get(key) || null }),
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
      now += 1;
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

  it("adds a retried batch once, however many other pods save meanwhile", async () => {
    let failing = true;
    const slow = pod({
      getModel: () => ({
        ...model,
        bulkWrite: async (ops) => {
          await model.bulkWrite(ops);
          if (failing) throw new Error("connection lost after the write");
        },
      }),
    });
    for (let i = 0; i < 3; i++) await slow.handle(event("busy"));
    await slow.flush();
    const other = pod();
    for (let i = 0; i < 30; i++) {
      await other.handle(event("busy"));
      await other.flush();
    }
    failing = false;
    await slow.flush();
    expect(tallies()[0].suppressed).to.equal(32);
  });

  it("keeps the newer wording when an older occurrence is saved later", async () => {
    const [a, b] = [pod(), pod()];
    await a.handle(event("CRITICAL 51%"));
    now += 1000;
    await a.handle(event("CRITICAL 52%"));
    now += 1000;
    await b.handle(event("CRITICAL 53%"));
    await b.flush();
    await a.flush();
    expect(tallies()[0]).to.include({ suppressed: 2, sample: "CRITICAL 53%" });
    expect(+tallies()[0].last_at).to.equal(now);
  });

  it("tries again, from any pod, when Slack doesn't accept the alert", async () => {
    sinon.stub(console, "error");
    let reject;
    const a = pod({ post: () => new Promise((_, no) => (reject = no)) });
    const b = pod();
    const first = a.handle(event("down"));
    while (!reject) await new Promise(setImmediate);
    await b.handle(event("down")); // counted: the other pod is still posting
    expect(posts).to.have.length(0);
    reject(new Error("ratelimited"));
    await first;
    await b.handle(event("down"));
    await a.handle(event("down"));
    expect(posts).to.have.length(1);
    await a.drain();
    await b.drain();
    expect(tallies()[0].suppressed).to.equal(3);
  });

  it("saves counts on shutdown while Slack is slow, and still records its answer", async () => {
    let answer;
    const gate = pod({ post: () => new Promise((resolve) => (answer = resolve)) });
    gate.handle(event("slow"));
    while (!answer) await new Promise(setImmediate);
    gate.handle(event("slow"));
    const drained = gate.drain();
    await new Promise((r) => setTimeout(r, 100));
    expect(tallies()[0].suppressed).to.equal(1);
    gate.handle(event("slow"));
    await new Promise((r) => setTimeout(r, 2100));
    expect(tallies()[0].suppressed).to.equal(2);
    expect(tallies()[0].posted_at).to.equal(undefined);
    answer();
    await drained;
    expect(tallies()[0].posted_at).to.be.a("date");
  }).timeout(5000);

  it("gives up on a batch before its ID may be removed", async () => {
    let failing = true;
    const gate = pod({
      getModel: () => ({
        ...model,
        bulkWrite: async (ops) => {
          await model.bulkWrite(ops);
          if (failing && ops.some((op) => op.updateOne.update.$inc)) {
            throw new Error("connection lost after the write");
          }
        },
      }),
    });
    for (let i = 0; i < 3; i++) await gate.handle(event("busy"));
    await gate.flush();
    await gate.flush();
    expect(tallies()[0].suppressed).to.equal(2);
    failing = false;
    now += 7 * 24 * HOUR;
    delete tallies()[0].batches;
    await gate.flush();
    expect(tallies()[0].suppressed).to.equal(2);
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

  it("waits for alerts being posted before shutdown", async () => {
    let accepted = false;
    const gate = pod({ post: () => new Promise((done) => setTimeout(() => { accepted = true; done(); }, 20)) });
    gate.handle(event("down"));
    await gate.drain();
    expect(accepted).to.equal(true);
    expect(tallies()[0].posted_at).to.be.a("date");
  });

  it("posts an alert again after ten quiet days, even with unreported counts", async () => {
    const gate = pod();
    await gate.handle(event("down"));
    await gate.handle(event("down"));
    await gate.flush();
    now += 11 * 24 * HOUR;
    await Promise.all([pod().handle(event("down")), pod().handle(event("down"))]);
    expect(posts).to.have.length(2);
    expect(tallies()[0].suppressed).to.equal(1);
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
  let original, environment, job, tick, send, statistics, rateLimits, alerts, bulkWrite, createClaim;

  beforeEach(() => {
    original = keys.map((k) => constants[k]);
    keys.forEach((k) => (constants[k] = "x"));
    environment = constants.ENVIRONMENT;
    constants.ENVIRONMENT = "PRODUCTION ENVIRONMENT";
    createClaim = sinon.stub().resolves();
    send = sinon.stub(slack.chat, "postMessage").callsFake((_, done) => done(null, {}));
    statistics = sinon.stub().resolves({ success: true, data: [network] });
    rateLimits = sinon.stub().resolves([{ _id: "c1", triggeredCount: 2, blockedCount: 40, maxQpm: 90 }]);
    alerts = [{ _id: "1", suppressed: 5, level: "ERROR", sample: "Mongo timeout", last_at: new Date() }];
    bulkWrite = sinon.stub().resolves();
    const chain = { sort: () => chain, lean: async () => alerts };
    job = proxyquire("@bin/jobs/weekly-slack-summary-job", {
      "@models/NetworkStatusAlert": () => ({
        getStatistics: statistics,
        getStatisticsByNetwork: async () => ({ success: true, data: [{ _id: "airqo", avg_total_monitors: 200 }] }),
      }),
      "@models/RateLimitEvent": () => ({ getSummary: rateLimits }),
      "@models/SlackAlertTally": () => ({ find: () => chain, bulkWrite }),
      "@models/LogThrottle": () => ({ create: createClaim }),
      "node-cron": { schedule: (_, run) => { tick = run; return { stop() {} }; } },
    });
  });
  afterEach(() => {
    constants.ENVIRONMENT = environment;
    delete global.isShuttingDown;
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

  it("sends nothing unless this pod has claimed the week", async () => {
    createClaim.rejects(Object.assign(new Error("duplicate"), { code: 11000 }));
    await job.sendWeeklySlackSummary();
    createClaim.rejects(new Error("not connected"));
    await job.sendWeeklySlackSummary().catch(() => {});
    expect(createClaim.callCount).to.equal(2);
    expect(send.called).to.equal(false);
    expect(bulkWrite.called).to.equal(false);
  });

  it("is finished before shutdown once started, and not started after", async () => {
    let claimed;
    createClaim.returns(new Promise((resolve) => (claimed = resolve)));
    tick();
    const stopped = global.cronJobs[job.JOB_NAME].stop();
    global.isShuttingDown = true;
    claimed();
    await stopped;
    expect(send.callCount).to.equal(1);
    await tick();
    expect(createClaim.callCount).to.equal(1);
  });

  it("reports only repeated alerts outside production", async () => {
    constants.ENVIRONMENT = "STAGING ENVIRONMENT";
    await job.sendWeeklySlackSummary();
    expect(send.firstCall.args[0].text).to.include("Mongo timeout")
      .and.not.include("Network status").and.not.include("Rate limits");
    expect(statistics.called).to.equal(false);
    expect(rateLimits.called).to.equal(false);
  });

  it("drops batch IDs of pods long gone, unless replaced meanwhile", async () => {
    alerts[0].batches = { gone: { id: "1", at: new Date(Date.now() - 8 * 24 * HOUR) }, live: { id: "2", at: new Date() } };
    await job.sendWeeklySlackSummary();
    const [subtract, ...rest] = bulkWrite.firstCall.args[0].map((op) => op.updateOne);
    expect(subtract.update).to.deep.equal({ $inc: { suppressed: -5 } });
    expect(rest).to.deep.equal([
      { filter: { _id: "1", "batches.gone.id": "1" }, update: { $unset: { "batches.gone": 1 } } },
    ]);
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
