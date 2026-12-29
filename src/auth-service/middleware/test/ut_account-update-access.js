require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const express = require("express");
const request = require("supertest");
const mongoose = require("mongoose");
const moment = require("moment-timezone");
const slack = require("slack");
const constants = require("@config/constants");
const UserModel = require("@models/User");
const GroupModel = require("@models/Group");
const PreferenceModel = require("@models/Preference");
const SignupTallyModel = require("@models/SignupTally");
const CronLockModel = require("@models/CronLock");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const RBACService = require("@services/rbac.service");
const { AbstractTokenFactory } = require("@services/atf.service");
const { appOf } = require("@middleware/account-update-access");
const { sendWeeklySlackSummary } = require("@bin/jobs/weekly-slack-summary-job");
const {
  summariseAccountUpdates,
} = require("@utils/common/account-update-tally.util");

const app = express();
app.use(express.json());
app.use("/v2/preferences", require("@routes/v2/preferences.routes"));
app.use("/v2", require("@routes/v2/users.routes"));
app.use("/v3", require("@routes/v3/users.routes"));
app.use((error, req, res, next) =>
  res
    .status(error.statusCode || error.status || 500)
    .json({ success: false, message: error.message, errors: error.errors }),
);

describe("profile and preference updates (in-memory MongoDB)", function () {
  this.timeout(30000);
  const newId = () => new mongoose.Types.ObjectId();
  let me, other, token, savedGroup, isAdmin;
  const groupId = newId();

  const tallies = async () =>
    (await SignupTallyModel("airqo").find({ event: /^account_update_/ }).lean()).map(
      (row) => `${row.event}|${row.detail}|${row.count}`,
    );
  // Counting isn't awaited by the request.
  const expectTally = async (expected) => {
    const deadline = Date.now() + 5000;
    while (!(await tallies()).includes(expected) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await tallies()).to.deep.equal([expected]);
  };
  const cityOf = async (user) =>
    (await UserModel("airqo").findById(user._id).lean()).city;
  const addUser = async (name, extra = {}) => {
    const doc = {
      _id: newId(),
      firstName: name,
      lastName: "Doe",
      email: `${name}@example.com`,
      userName: `${name}@example.com`,
      password: "x",
      verified: true,
      isActive: true,
      group_roles: [{ group: groupId, userType: "user", createdAt: new Date() }],
      ...extra,
    };
    await UserModel("airqo").collection.insertOne(doc);
    return doc;
  };
  const send = (method, path, body, auth) => {
    const req = request(app)[method](path).send(body);
    return auth ? req.set("Authorization", auth) : req;
  };
  const clean = () =>
    Promise.all([
      UserModel("airqo").deleteMany({}),
      PreferenceModel("airqo").deleteMany({}),
      SignupTallyModel("airqo").deleteMany({}),
      GroupModel("airqo").collection.deleteMany({ _id: groupId }),
    ]);

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  beforeEach(async () => {
    await clean();
    savedGroup = constants.DEFAULT_GROUP;
    constants.DEFAULT_GROUP = String(groupId);
    await GroupModel("airqo").collection.insertOne({
      _id: groupId,
      grp_title: "update-access-test",
    });
    me = await addUser("me");
    other = await addUser("other");
    token = `JWT ${await new AbstractTokenFactory("airqo").createToken(me)}`;
    isAdmin = sinon
      .stub(RBACService.getInstance("airqo"), "isSystemSuperAdmin")
      .resolves(false);
  });

  afterEach(async () => {
    sinon.restore();
    constants.DEFAULT_GROUP = savedGroup;
    await clean();
  });

  for (const version of ["v2", "v3"]) {
    describe(`${version} profile`, () => {
      it("still accepts an update without a token, and counts it", async () => {
        const res = await send("put", `/${version}/${me._id}`, { city: "Kampala" });
        expect(res.status).to.equal(200);
        expect(await cityOf(me)).to.equal("Kampala");
        await expectTally("account_update_no_token|unknown, profile|1");
      });

      it("returns only the id and the fields sent, without a token", async () => {
        const res = await send("put", `/${version}/${me._id}`, {
          firstName: "Jane",
          interests: "health",
          email: me.email,
          group_roles: [],
        });
        expect(res.body).to.deep.equal({
          success: true,
          message: "successfully modified the user",
          user: { _id: String(me._id), firstName: "Jane", interests: ["health"] },
        });
      });

      it("returns the full profile to a signed-in user, as before", async () => {
        const res = await send("put", `/${version}/${me._id}`, { city: "Kampala" }, token);
        expect(res.body.user).to.include({ email: me.email, firstName: "me", lastName: "Doe" });
        expect(res.body.user).to.have.property("group_roles");
      });

      it("treats an invalid token like no token", async () => {
        const res = await send("put", `/${version}/${me._id}`, { city: "Kampala" }, "JWT x.y.z");
        expect(res.status).to.equal(200);
      });

      it("lets users update themselves, by path or query, uncounted", async () => {
        for (const path of [`/${version}/${me._id}`, `/${version}?id=${me._id}`]) {
          const res = await send("put", path, { city: path.slice(-5) }, token);
          expect(res.status, path).to.equal(200);
          expect(await cityOf(me)).to.equal(path.slice(-5));
        }
        expect(await tallies()).to.deep.equal([]);
      });

      it("recognises the user's own id in capital letters", async () => {
        const res = await send(
          "put",
          `/${version}?id=${me._id}`,
          { user_id: String(me._id).toUpperCase(), city: "Jinja" },
          token,
        );
        expect(res.status).to.equal(200);
        expect(await cityOf(me)).to.equal("Jinja");
      });

      it("refuses another user's profile, however it is named", async () => {
        const id = String(other._id);
        for (const [path, body] of [
          [`/${version}/${id}`, {}],
          [`/${version}?id=${id}`, {}],
          [`/${version}?id=${me._id}`, { user_id: id }],
          [`/${version}?id=${me._id}&user=${id}`, {}],
          [`/${version}/${me._id}`, { user: id }],
        ]) {
          const res = await send("put", path, { ...body, city: "Taken" }, token);
          expect(res.status, path).to.equal(403);
        }
        expect(await cityOf(other)).to.equal(undefined);
        await expectTally("account_update_other_account|unknown, profile|5");
      });

      it("lets a system admin update another user", async () => {
        isAdmin.resolves(true);
        const res = await send("put", `/${version}/${other._id}`, { city: "Gulu" }, token);
        expect(res.status).to.equal(200);
        expect(await cityOf(other)).to.equal("Gulu");
      });
    });
  }

  it("does not count an update that fails validation", async () => {
    const res = await send("put", "/v2/not-an-id", { city: "Kampala" });
    expect(res.status).to.equal(400);
    expect(await tallies()).to.deep.equal([]);
  });

  describe("preferences", () => {
    const routes = [
      ["post", () => "/v2/preferences"],
      ["post", () => "/v2/preferences/upsert"],
      ["patch", () => "/v2/preferences/replace"],
      ["put", (id) => `/v2/preferences/${id}`],
    ];
    const seed = (user) =>
      PreferenceModel("airqo").collection.insertOne({
        user_id: user._id,
        group_id: groupId,
      });
    const body = (user) => ({ user_id: String(user._id), group_id: String(groupId) });

    for (const [method, path] of routes) {
      const name = `${method.toUpperCase()} ${path(":user_id")}`;
      it(`${name}: works without a token and for the user's own record`, async () => {
        for (const auth of [undefined, token]) {
          await PreferenceModel("airqo").deleteMany({});
          if (method === "put") await seed(me);
          const res = await send(method, path(me._id), body(me), auth);
          expect(res.status, JSON.stringify(res.body)).to.equal(200);
        }
        await expectTally("account_update_no_token|unknown, preferences|1");
      });

      it(`${name}: refuses another user's record`, async () => {
        const res = await send(method, path(other._id), body(other), token);
        expect(res.status).to.equal(403);
        expect(await PreferenceModel("airqo").countDocuments({})).to.equal(0);
      });
    }

    it("refuses to hand the user's own record to someone else", async () => {
      await seed(me);
      const mine = String(me._id);
      for (const [method, path] of [
        ["put", `/v2/preferences/${mine}`],
        ["patch", `/v2/preferences/replace?user_id=${mine}`],
      ]) {
        const res = await send(method, path, body(other), token);
        expect(res.status, path).to.equal(403);
      }
      const saved = await PreferenceModel("airqo").find({}).lean();
      expect(saved.map((p) => String(p.user_id))).to.deep.equal([mine]);
    });
  });

  it("accepts the token returned when a new user confirms their email", async () => {
    const VerifyTokenModel = require("@models/VerifyToken");
    sinon
      .stub(require("@utils/common/mailer.util"), "afterEmailVerification")
      .resolves({ success: true });
    const fresh = await addUser("fresh", { verified: false });
    await VerifyTokenModel("airqo").collection.insertOne({
      user_id: fresh._id,
      token: "confirm-me",
      name: "fresh",
      expires: new Date(Date.now() + 3600000),
    });
    const verified = await request(app).get(`/v2/verify/${fresh._id}/confirm-me`);
    expect(verified.status, JSON.stringify(verified.body)).to.equal(200);
    const auth = verified.body.data.token;
    expect(auth).to.match(/^JWT /);

    expect((await send("put", `/v2/${fresh._id}`, { interests: ["health"] }, auth)).status).to.equal(200);
    expect(
      (
        await send(
          "patch",
          "/v2/preferences/replace",
          { user_id: String(fresh._id), group_id: String(groupId) },
          auth,
        )
      ).status,
    ).to.equal(200);
    expect(await tallies()).to.deep.equal([]);
  });

  it("names the calling app from a fixed set", () => {
    const name = (headers) => appOf({ headers });
    expect(name({ "user-agent": "AirQo-Mobile/3.0 (Flutter)" })).to.equal("mobile app");
    expect(name({ origin: "https://platform.airqo.net" })).to.equal("platform.airqo.net");
    expect(name({ origin: "https://staging-nexus.airqo.net" })).to.equal("staging-nexus.airqo.net");
    expect(name({ origin: "https://app-17.airqo.net" })).to.equal("another website");
    expect(name({ origin: "http://localhost:3000" })).to.equal("localhost");
    expect(name({ origin: "https://airqo.net.evil.example" })).to.equal("another website");
    expect(name({ "user-agent": "axios/1.7.2" })).to.equal("server or script (axios)");
    expect(name({ "user-agent": "random-123" })).to.equal("unknown");
    expect(name({})).to.equal("unknown");
  });

  describe("weekly Slack summary", () => {
    const add = (daysAgo, event, detail, count) =>
      SignupTallyModel("airqo").create({
        _id: `${daysAgo}|${event}|${detail}`,
        day: moment.utc().startOf("day").subtract(daysAgo, "days").toDate(),
        event,
        detail,
        count,
      });

    it("reports the last seven full days, and nothing when there were none", async () => {
      expect(await summariseAccountUpdates()).to.equal("");
      await add(0, "account_update_no_token", "mobile app, profile", 50);
      await add(8, "account_update_no_token", "mobile app, profile", 50);
      expect(await summariseAccountUpdates()).to.equal("");
      await add(1, "account_update_no_token", "platform.airqo.net, profile", 3);
      await add(7, "account_update_no_token", "platform.airqo.net, profile", 2);
      const text = await summariseAccountUpdates();
      expect(text)
        .to.include("without a user's token: 5 (platform.airqo.net, profile: 5)")
        .and.include("someone else's account: 0");
    });

    it("is part of the one weekly message", async () => {
      const settings = ["SLACK_TOKEN", "SLACK_CHANNEL", "SLACK_USERNAME"];
      const original = settings.map((key) => constants[key]);
      settings.forEach((key) => (constants[key] = "x"));
      try {
        await CronLockModel("airqo").deleteMany({});
        await SlackAlertTallyModel("airqo").deleteMany({});
        const post = sinon
          .stub(slack.chat, "postMessage")
          .callsFake((_, done) => done(null, {}));
        await add(1, "account_update_other_account", "unknown, profile", 4);
        await sendWeeklySlackSummary();
        expect(post.callCount).to.equal(1);
        expect(post.firstCall.args[0].text).to.include("someone else's account: 4");
      } finally {
        settings.forEach((key, i) => (constants[key] = original[i]));
      }
    });
  });
});
