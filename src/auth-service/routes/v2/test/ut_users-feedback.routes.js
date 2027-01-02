require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controllers, permission checks and database (in
// memory). Only sign-in and emails are replaced.
describe("feedback and user reports", function () {
  this.timeout(30000);
  const models = {};
  const created = [];
  let api, caller, admin, member, mailer, email;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const insertUser = async (fields) => {
    const key = `${id()}`;
    const _id = await insert("User", {
      email: `${key}@example.com`,
      userName: key,
      firstName: "Jane",
      lastName: "Doe",
      ...fields,
    });
    return { _id, email: `${key}@example.com` };
  };
  const insertFeedback = (fields) =>
    insert("Feedback", {
      email,
      subject: "Map",
      message: "The map is empty",
      category: "bug",
      platform: "web",
      status: "pending",
      actionable: true,
      contact_consent: true,
      tenant: "airqo",
      watchers: [],
      replies: [],
      createdAt: new Date(),
      ...fields,
    });
  const stored = (_id) => models.Feedback.findById(_id).lean();

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    [
      "User",
      "Role",
      "Permission",
      "Group",
      "Feedback",
      "EmailQueue",
      "Subscription",
      "AccessRequest",
    ].forEach((name) => {
      const model = require(`@models/${name}`);
      models[name] = (model.EmailQueueModel || model)("airqo");
    });
    models.Webhook = require("@models/FeedbackWebhook").FeedbackWebhookModel(
      "airqo",
    );
    const signedIn = {
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => {
          req.user = caller;
          next();
        },
      },
    };
    const router = express.Router();
    ["feedback", "user-reports"].forEach((name) =>
      proxyquire(`@routes/v2/users/${name}.routes`, signedIn)(router),
    );
    api = supertest(
      express()
        .use(express.json())
        .use(router)
        .use((error, req, res, next) =>
          res
            .status(error.statusCode || 500)
            .json({ message: error.message, errors: error.errors }),
        ),
    );
  });

  beforeEach(async () => {
    email = `${id()}@example.com`;
    mailer = require("@utils/common/mailer.util");
    Object.keys(mailer)
      .filter((name) => typeof mailer[name] === "function")
      .forEach((name) => sinon.stub(mailer, name).resolves({ success: true }));
    const name = { permission: "SYSTEM_ADMIN" };
    const existing = await models.Permission.collection.findOne(name);
    const permission = existing
      ? existing._id
      : await insert("Permission", name);
    const role = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [permission],
    });
    admin = await insertUser({
      group_roles: [{ group: id(), role }],
      permissions: [id()],
    });
    member = await insertUser({ group_roles: [] });
    caller = admin;
  });

  afterEach(async () => {
    sinon.restore();
    for (const [name, _id] of created.splice(0)) {
      await models[name].collection.deleteOne({ _id });
    }
    await models.Subscription.collection.deleteMany({});
  });

  it("keeps the staff pages for system admins", async () => {
    caller = member;
    const feedback = await insertFeedback();
    const path = `/feedback/submissions/${feedback}`;
    await api.get("/feedback/submissions").expect(403);
    await api.get(path).expect(403);
    await api.patch(`${path}/status`).send({ status: "reviewed" }).expect(403);
    await api.post(`${path}/reply`).send({ message: "Hello" }).expect(403);
    await api.get("/feedback/webhooks").expect(403);
    await api.get("/stats").expect(403);
    await api.get("/email-queue").expect(403);
    await api.get("/dashboard/analytics/live").expect(403);
    await api
      .post("/admin/cleanup")
      .send({ cleanupType: "fix-email-casing" })
      .expect(403);
    expect((await stored(feedback)).status).to.equal("pending");
  });

  describe("handling feedback", () => {
    it("lists only what matches the filters", async () => {
      const wanted = await insertFeedback({ app: "nexus" });
      await insertFeedback({ app: "nexus", status: "archived" });
      await insertFeedback({ email: "somebody.else@example.com" });
      const { body } = await api
        .get("/feedback/submissions")
        .query({ status: "pending", app: "nexus", category: "bug", email })
        .expect(200);
      expect(body.feedbacks.map(({ _id }) => _id)).to.deep.equal([`${wanted}`]);
      expect(body.meta.total).to.equal(1);
    });

    it("moves feedback through its steps and tells the sender", async () => {
      const feedback = await insertFeedback({
        watchers: [{ email: "watcher@example.com" }],
      });
      const move = (status) =>
        api.patch(`/feedback/submissions/${feedback}/status`).send({ status });
      await move("resolved").expect(409);
      await move("reviewed").expect(200);
      await move("resolved").expect(200);
      await move("pending").expect(409);
      expect((await stored(feedback)).status).to.equal("resolved");
      expect(mailer.feedbackStatusUpdate.callCount).to.equal(2);
      expect(mailer.feedbackStatusUpdate.firstCall.args[0].email).to.equal(
        email,
      );
      expect(mailer.feedbackWatcherNotification.callCount).to.equal(2);
    });

    it("changes several at once and reports those it could not", async () => {
      const pending = await insertFeedback();
      const silent = await insertFeedback({ contact_consent: false });
      const closed = await insertFeedback({ status: "resolved" });
      const { body } = await api
        .patch("/feedback/submissions/bulk-status")
        .send({
          feedback_ids: [pending, silent, closed].map(String),
          status: "reviewed",
        })
        .expect(200);
      expect(JSON.stringify(body)).to.include(`${closed}`);
      expect((await stored(pending)).status).to.equal("reviewed");
      expect((await stored(silent)).status).to.equal("reviewed");
      expect((await stored(closed)).status).to.equal("resolved");
      // Nobody is emailed who asked not to be.
      expect(mailer.feedbackStatusUpdate.callCount).to.equal(1);
    });

    it("saves a reply and emails it to the sender", async () => {
      const feedback = await insertFeedback({
        watchers: [{ email: "watcher@example.com" }],
      });
      await api
        .post(`/feedback/submissions/${feedback}/reply`)
        .send({ message: "Fixed, thank you" })
        .expect(200);
      const [reply] = (await stored(feedback)).replies;
      expect(reply.message).to.equal("Fixed, thank you");
      expect(reply.adminEmail).to.equal(admin.email);
      expect(mailer.feedbackAdminReply.firstCall.args[0].email).to.equal(email);
      expect(mailer.feedbackWatcherNotification.calledOnce).to.equal(true);
    });

    it("does not reply to somebody who asked not to be contacted", async () => {
      const feedback = await insertFeedback({ contact_consent: false });
      await api
        .post(`/feedback/submissions/${feedback}/reply`)
        .send({ message: "Hello" })
        .expect(409);
      expect(mailer.feedbackAdminReply.called).to.equal(false);
    });

    it("assigns feedback to staff only, and can take it back", async () => {
      const feedback = await insertFeedback();
      const assign = (userId) =>
        api.patch(`/feedback/submissions/${feedback}/assign`).send({ userId });
      await assign(`${id()}`).expect(404);
      await assign(`${member._id}`).expect(403);
      expect(mailer.feedbackAssigned.called).to.equal(false);
      await assign(`${admin._id}`).expect(200);
      const assigned = await stored(feedback);
      expect(`${assigned.assignedTo}`).to.equal(`${admin._id}`);
      expect(mailer.feedbackAssigned.firstCall.args[0].email).to.equal(
        admin.email,
      );
      await assign(null).expect(200);
      expect((await stored(feedback)).assignedTo).to.equal(null);
    });

    it("lists staff who can be assigned", async () => {
      const { body } = await api.get("/feedback/staff").expect(200);
      const ids = body.staff.map(({ _id }) => _id);
      expect(ids).to.include(`${admin._id}`);
      expect(ids).to.not.include(`${member._id}`);
    });

    it("adds and removes a watcher", async () => {
      const feedback = await insertFeedback();
      const path = `/feedback/submissions/${feedback}/watchers`;
      await api.post(path).send({ email: "Watcher@Example.com" }).expect(200);
      expect((await stored(feedback)).watchers[0].email).to.equal(
        "watcher@example.com",
      );
      await api.delete(`${path}/watcher@example.com`).expect(200);
      expect((await stored(feedback)).watchers).to.have.length(0);
    });

    it("keeps internal notes, and answers 404 for unknown feedback", async () => {
      const feedback = await insertFeedback();
      const notes = (target) =>
        api
          .patch(`/feedback/submissions/${target}/notes`)
          .send({ adminNotes: "Ask the web team" });
      await notes(feedback).expect(200);
      expect((await stored(feedback)).adminNotes).to.equal("Ask the web team");
      await notes(id()).expect(400);
      await api.get(`/feedback/submissions/${id()}`).expect(404);
    });

    it("registers, lists, changes and deletes a webhook", async () => {
      const { body } = await api
        .post("/feedback/webhooks")
        .send({
          name: "test",
          url: "https://example.com/hook",
          events: ["feedback.submitted"],
          secret: "s".repeat(16),
        })
        .expect(200);
      const list = () => api.get("/feedback/webhooks").expect(200);
      const [webhook] = (await list()).body.webhooks;
      created.push(["Webhook", mongoose.Types.ObjectId(webhook._id)]);
      expect(JSON.stringify([body, webhook])).to.not.include("s".repeat(16));
      const path = `/feedback/webhooks/${webhook._id}`;
      await api.patch(path).send({ active: false }).expect(200);
      const off = await api.get("/feedback/webhooks?active=false").expect(200);
      expect(off.body.webhooks).to.have.length(1);
      await api.delete(path).expect(200);
      expect((await list()).body.webhooks).to.have.length(0);
    });
  });

  describe("reports", () => {
    let clock;
    afterEach(() => clock && clock.restore());

    it("compares with the whole month two months ago", async () => {
      // On the 30th, "two months ago" used to land in the wrong month.
      const now = new Date(2030, 3, 30, 12);
      clock = sinon.useFakeTimers({ now, toFake: ["Date"] });
      const february = [
        new Date(2030, 1, 1, 0, 30),
        new Date(2030, 1, 28, 18),
      ];
      const others = [new Date(2030, 0, 31, 23), new Date(2030, 2, 1, 1)];
      for (const lastLogin of [...february, ...others]) {
        await insertUser({ lastLogin });
      }
      await insertUser({ lastLogin: new Date(2030, 3, 30, 11) });
      const { body } = await api.get("/dashboard/analytics/live").expect(200);
      const figures = body.data || body;
      expect(figures.dailyActiveUsers).to.equal(1);
      expect(figures.dailyActiveUsersChange).to.equal(-50);
    });

    it("counts somebody with two memberships of a group once", async () => {
      const group = id();
      const grp_title = `Group ${group}`;
      // Next to the users, where the report reads it: another test file may
      // have registered the group model on a different database.
      const groups = models.User.db.collection("groups");
      await groups.insertOne({ _id: group, grp_title });
      const twice = [1, 2].map(() => ({ group, role: id() }));
      await insertUser({ group_roles: twice });
      await insertUser({ group_roles: twice.slice(1) });
      const { body } = await api.get("/stats/breakdown?limit=50").expect(200);
      await groups.deleteOne({ _id: group });
      const text = JSON.stringify(body);
      expect(text).to.include(JSON.stringify({ group: grp_title, count: 2 }));
    });

    it("searches the email queue without showing the contents", async () => {
      const job = await insert("EmailQueue", {
        status: "failed",
        mailOptions: {
          to: email,
          subject: "Reset (your) password",
          html: "private text",
        },
        attempts: 2,
        createdAt: new Date(),
      });
      const { body } = await api
        .get("/email-queue")
        .query({ status: "failed", email, subject: "(your)" })
        .expect(200);
      expect(body.emailQueue.map(({ _id }) => _id)).to.deep.equal([`${job}`]);
      expect(JSON.stringify(body)).to.not.include("private text");
    });

    it("lower-cases emails, unless that would clash with an account", async () => {
      const capital = await insertUser({ email: `A${email}` });
      const clash = await insertUser({ email: `B${email}` });
      await insertUser({ email: `b${email}` });
      const clean = (dryRun) =>
        api
          .post("/admin/cleanup")
          .send({ cleanupType: "fix-email-casing", dryRun })
          .expect(200);
      const emailOf = async ({ _id }) =>
        (await models.User.collection.findOne({ _id })).email;

      const { body } = await clean(true);
      expect(body.data.conflictsDetected).to.equal(1);
      expect(await emailOf(capital)).to.equal(`A${email}`);
      await clean(false);
      expect(await emailOf(capital)).to.equal(`a${email}`);
      expect(await emailOf(clash)).to.equal(`B${email}`);
    });

    it("lower-cases emails in every collection that needs it", async () => {
      const { _id } = await insertUser({ email: `A${email}` });
      const { body } = await api
        .post("/admin/cleanup")
        .send({
          cleanupType: "fix-email-casing-all-collections",
          dryRun: false,
        })
        .expect(200);
      expect(body.success).to.equal(true);
      expect(body.totalFixed).to.equal(1);
      const user = await models.User.collection.findOne({ _id });
      expect(user.email).to.equal(`a${email}`);
    });

    ["fix-email-casing", "fix-email-casing-all-collections"].forEach(
      (cleanupType) =>
        it(`keeps what people turned off (${cleanupType})`, async () => {
          const off = { email: false, sms: true };
          const address = (letter) => `${letter}${email}`;
          for (const letter of ["A", "B"]) {
            await insertUser({ email: address(letter) });
            await insert("Subscription", {
              email: address(letter),
              subscribed: letter === "A",
              notifications: off,
            });
          }
          // B also has newer choices, under the lower-case email.
          await insert("Subscription", {
            email: address("b"),
            subscribed: true,
            notifications: { email: true, sms: false },
          });
          const clean = (dryRun) =>
            api
              .post("/admin/cleanup")
              .send({ cleanupType, dryRun })
              .expect(200);
          const choices = (letter) =>
            models.Subscription.collection
              .find({ email: address(letter) })
              .toArray();

          await clean(true);
          expect(await choices("A")).to.have.length(1);
          await clean(false);
          expect([...(await choices("A")), ...(await choices("B"))]).to.eql([]);
          const [a] = await choices("a");
          expect(a.notifications).to.deep.equal(off);
          const [b] = await choices("b");
          expect(b.notifications).to.deep.equal({ email: false, sms: false });
          expect(b.subscribed).to.equal(false);
        }),
    );

    [
      "fix-email-casing",
      "fix-email-casing-all-collections",
    ].forEach((cleanupType) =>
      it(`changes one of two accounts with the same email (${cleanupType})`, async () => {
        // In different capitals, so that only one can become lower case.
        const twice = [`Ab${email}`, `AB${email}`];
        for (const address of twice) {
          await insertUser({ email: address });
          await insert("Subscription", {
            email: address,
            notifications: { email: false },
          });
        }
        await insertUser({ email: `C${email}` });
        const count = (name, address) =>
          models[name].collection.countDocuments({ email: address });

        const { body } = await api
          .post("/admin/cleanup")
          .send({ cleanupType, dryRun: false })
          .expect(200);
        const { usersFixed } = body.data || body.details[0];
        expect(usersFixed).to.equal(2);
        expect(await count("User", `c${email}`)).to.equal(1);
        expect(await count("User", `ab${email}`)).to.equal(1);
        // The account that kept its email kept its choices too.
        for (const address of twice) {
          expect(await count("Subscription", address)).to.equal(
            await count("User", address),
          );
        }
      }),
    );

    it("reports an account it could not change, and goes on", async () => {
      const failing = await insertUser({ email: `A${email}` });
      await insertUser({ email: `B${email}` });
      await insert("Subscription", {
        email: `A${email}`,
        notifications: { email: false },
      });
      const { collection } = models.User;
      const update = collection.updateOne.bind(collection);
      sinon
        .stub(collection, "updateOne")
        .callsFake((filter, ...rest) =>
          `${filter._id}` === `${failing._id}`
            ? Promise.reject(new Error("not saved"))
            : update(filter, ...rest),
        );
      const { body } = await api
        .post("/admin/cleanup")
        .send({
          cleanupType: "fix-email-casing-all-collections",
          dryRun: false,
        })
        .expect(500);
      expect(body.success).to.equal(false);
      expect(body.totalFixed).to.equal(1);
      expect(body.details[0].errors).to.deep.equal([
        { id: `${failing._id}`, error: "not saved" },
      ]);
      const kept = await models.Subscription.collection.findOne({
        email: `A${email}`,
      });
      expect(kept.notifications.email).to.equal(false);
    });

    it("adds people with an approved request to their group", async () => {
      const key = `${id()}`;
      const group = await insert("Group", { grp_title: key });
      const role = await insert("Role", {
        role_name: `${key.toUpperCase()}_DEFAULT_MEMBER`,
        role_code: `${key.toUpperCase()}_DEFAULT_MEMBER`,
        group_id: group,
      });
      const person = await insertUser({ group_roles: [] });
      const request = { status: "approved", requestType: "group" };
      await insert("AccessRequest", {
        ...request,
        email: person.email,
        targetId: group,
      });
      await insert("AccessRequest", {
        ...request,
        email: "gone@example.com",
        targetId: group,
      });
      const clean = (dryRun) =>
        api
          .post("/admin/cleanup")
          .send({ cleanupType: "fix-missing-group-roles", dryRun })
          .expect(200);
      const memberships = async () =>
        (await models.User.findById(person._id).lean()).group_roles;

      const { body } = await clean(true);
      expect(body.data.usersFixed).to.equal(1);
      expect(body.data.usersNotFound).to.equal(1);
      expect(await memberships()).to.have.length(0);
      await clean(false);
      expect(`${(await memberships())[0].role}`).to.equal(`${role}`);
      expect((await clean(false)).body.data.usersAlreadyMember).to.equal(1);
    });
  });
});
