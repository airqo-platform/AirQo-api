require("module-alias/register");
const { expect } = require("chai");
const mongoose = require("mongoose");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noPreserveCache();

// Real users in the in-memory database. The payment provider, emails, lock and
// schedule are replaced.
describe("check-subscription-status job", function () {
  this.timeout(30000);
  let User, paddle, mailer, lock, isPaddleConfigured;

  const load = (name) =>
    proxyquire(`@bin/jobs/${name}`, {
      "node-cron": { schedule: () => ({ stop: () => {} }) },
      "@config/paddle": { paddleClient: paddle, isPaddleConfigured },
      "@utils/common/cron-lock.util": { acquireCronLock: lock },
      "@utils/common": { mailer, stringify: JSON.stringify },
    });
  const insertUsers = async (count, fields = {}) => {
    const users = Array.from({ length: count }, () => {
      const _id = new mongoose.Types.ObjectId();
      return {
        _id,
        email: `${_id}@jobs.example.com`,
        userName: `${_id}`,
        firstName: "Jane",
        lastName: "Doe",
        isActive: true,
        subscriptionStatus: "active",
        currentSubscriptionId: `sub_${_id}`,
        paddle_customer_id: `ctm_${_id}`,
        ...fields,
      };
    });
    await User.collection.insertMany(users);
    return users;
  };
  const count = (filter) =>
    User.countDocuments({ email: /@jobs\.example\.com$/, ...filter });

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    User = require("@models/User")("airqo");
  });

  beforeEach(() => {
    isPaddleConfigured = true;
    lock = sinon.stub().resolves(true);
    paddle = {
      subscriptions: {
        get: sinon.stub().resolves({ status: "active", customerId: "ctm_1" }),
      },
    };
    mailer = {
      sendSubscriptionReminderEmail: sinon.stub().resolves(),
    };
  });

  afterEach(async () => {
    await User.deleteMany({ email: /@jobs\.example\.com$/ });
  });

  const run = () =>
    load("check-subscription-status").checkSubscriptionStatuses();

  it("checks every active subscription once, also when their status changes", async () => {
    await insertUsers(150);
    await insertUsers(1, { subscriptionStatus: "inactive" });
    paddle.subscriptions.get.resolves({ status: "past_due" });
    await run();
    expect(paddle.subscriptions.get.callCount).to.equal(150);
    expect(mailer.sendSubscriptionReminderEmail.callCount).to.equal(150);
    expect(await count({ subscriptionStatus: "past_due" })).to.equal(150);
    expect(await count({ subscriptionStatus: "inactive" })).to.equal(1);
  });

  it("follows overdue subscriptions to their end, with one reminder", async () => {
    await insertUsers(1, {
      subscriptionStatus: "past_due",
      subscriptionTier: "Premium",
    });
    paddle.subscriptions.get.resolves({ status: "past_due" });
    await run();
    expect(mailer.sendSubscriptionReminderEmail.called).to.equal(false);
    expect(await count({ subscriptionTier: "Premium" })).to.equal(1);
    paddle.subscriptions.get.resolves({ status: "canceled" });
    await run();
    expect(
      await count({
        subscriptionTier: "Free",
        subscriptionStatus: "cancelled",
        currentSubscriptionId: null,
      }),
    ).to.equal(1);
    await run();
    expect(paddle.subscriptions.get.callCount).to.equal(2);
  });

  it("carries on after one check fails", async () => {
    const [first] = await insertUsers(3);
    paddle.subscriptions.get
      .withArgs(first.currentSubscriptionId)
      .rejects(new Error("down"));
    await run();
    expect(await count({ lastSubscriptionCheck: { $exists: true } })).to.equal(
      2,
    );
    expect(mailer.sendSubscriptionReminderEmail.called).to.equal(false);
  });

  it("does nothing without the lock or the payment provider", async () => {
    await insertUsers(1);
    lock.resolves(false);
    await run();
    isPaddleConfigured = false;
    await run();
    expect(paddle.subscriptions.get.called).to.equal(false);
  });
});
