require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();
const constants = require("@config/constants");
const { TIER_RATE_LIMITS, TIER_SCOPE_MAP } = require("@config/tier-limits");

const id = () => new mongoose.Types.ObjectId();
const DAY = 24 * 60 * 60 * 1000;

// Real routes, validators, controllers and database (in memory). Only sign-in
// and the payment provider are replaced.
describe("transactions", function () {
  this.timeout(30000);
  const models = {};
  const saved = {};
  const provider = {};
  let app, api, caller, paddle, alerts;

  const userDoc = () => models.User.findById(caller._id).lean();
  const tokenDoc = () =>
    models.AccessToken.findOne({ client_id: caller.client }).lean();
  const record = (paddleId) =>
    models.Transaction.findOne({ paddle_transaction_id: paddleId }).lean();

  const insertUser = async (fields = {}) => {
    const _id = id();
    await models.User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      userName: `${_id}`,
      firstName: "Jane",
      lastName: "Doe",
      subscriptionTier: "Free",
      paddle_customer_id: `ctm_${_id}`,
      ...fields,
    });
    const client = id();
    await models.Client.collection.insertOne({
      _id: client,
      user_id: _id,
      name: "c",
      isActive: true,
    });
    await models.AccessToken.collection.insertOne({
      client_id: client,
      name: "t",
      token: `T${_id}`,
      tier: "Free",
      scopes: TIER_SCOPE_MAP.Free,
      expires: new Date(Date.now() + DAY),
    });
    return { ...(await models.User.findById(_id).lean()), client };
  };
  const insertTransaction = async (fields = {}) => {
    const _id = id();
    await models.Transaction.collection.insertOne({
      _id,
      paddle_transaction_id: `txn_${_id}`,
      paddle_event_type: "transaction.completed",
      user_id: caller._id,
      paddle_customer_id: "ctm_1",
      amount: 50,
      currency: "USD",
      status: "completed",
      createdAt: new Date(),
      ...fields,
    });
    return models.Transaction.findById(_id).lean();
  };

  const event = (eventType, data = {}) => ({
    eventType,
    data: {
      id: "txn_1",
      customerId: caller.paddle_customer_id,
      currencyCode: "usd",
      subscriptionId: "sub_1",
      details: { totals: { total: "5000" } },
      items: [{ price: { id: "pri_standard" }, quantity: 1 }],
      ...data,
    },
  });
  // The provider's library checks the signature and reads the event.
  const send = (sentEvent) => {
    paddle.webhooks.unmarshal = sinon.stub().resolves(sentEvent);
    return api
      .post("/webhook")
      .set("paddle-signature", "s")
      .set("Content-Type", "application/json")
      .send("{}");
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ["User", "Client", "AccessToken", "Transaction"].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const config = { paddleClient: provider, isPaddleConfigured: true };
    const dedup = { opsAlertDeduplicator: { shouldAlert: async () => true } };
    const log4js = require("log4js");
    alerts = sinon.stub();
    const util = proxyquire("@utils/transaction.util", {
      "@config/paddle": config,
      "@utils/common/ops-alert-dedup.util": dedup,
      log4js: {
        getLogger: (name) =>
          name === "ops-alerts" ? { error: alerts } : log4js.getLogger(name),
      },
    });
    const controller = proxyquire("@controllers/transaction.controller", {
      "@config/paddle": config,
      "@utils/transaction.util": util,
    });
    const router = proxyquire("@routes/v2/transactions.routes", {
      "@controllers/transaction.controller": controller,
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => {
          if (!caller) return res.status(401).json({});
          req.user = caller;
          next();
        },
      },
      "@middleware/adminAccess": {
        systemAdminOnly: (req, res, next) =>
          caller.admin ? next() : res.status(403).json({}),
      },
    });
    app = express()
      .use("/webhook", express.raw({ type: "*/*" }))
      .use(express.json())
      .use(router)
      .use((err, req, res, next) =>
        res
          .status(err.statusCode || 500)
          .json({ message: err.message, errors: err.errors }),
      );
    api = supertest(app);
  });

  beforeEach(async () => {
    Object.assign(saved, {
      PADDLE_STANDARD_PRICE_ID: constants.PADDLE_STANDARD_PRICE_ID,
      PADDLE_PREMIUM_PRICE_ID: constants.PADDLE_PREMIUM_PRICE_ID,
      PADDLE_DEFAULT_SUBSCRIPTION_PRICE_ID:
        constants.PADDLE_DEFAULT_SUBSCRIPTION_PRICE_ID,
    });
    Object.assign(constants, {
      PADDLE_STANDARD_PRICE_ID: "pri_standard",
      PADDLE_PREMIUM_PRICE_ID: "pri_premium",
      PADDLE_DEFAULT_SUBSCRIPTION_PRICE_ID: "pri_default",
    });
    process.env.PADDLE_SUCCESS_REDIRECT_URL = "https://example.com/ok";
    process.env.PADDLE_CANCEL_REDIRECT_URL = "https://example.com/cancel";
    paddle = Object.assign(provider, {
      webhooks: {},
      customers: { create: sinon.stub().resolves({ id: "ctm_new" }) },
      prices: { create: sinon.stub().resolves({ id: "pri_dynamic" }) },
      transactions: {
        create: sinon.stub().resolves({
          id: "txn_new",
          checkout: { url: "https://pay.example.com/1" },
          details: { totals: { total: "5000" } },
        }),
      },
      subscriptions: {
        get: sinon.stub().resolves({
          status: "active",
          customerId: "ctm_1",
          items: [
            { price: { unitPrice: { amount: "5000", currencyCode: "USD" } } },
          ],
          currentBillingPeriod: { endsAt: "2030-01-31T00:00:00Z" },
        }),
        update: sinon.stub().resolves({}),
        cancel: sinon.stub().resolves({ id: "sub_1", status: "canceled" }),
      },
    });
    alerts.resetHistory();
    caller = await insertUser();
  });

  afterEach(async () => {
    Object.assign(constants, saved);
    delete process.env.PADDLE_SUCCESS_REDIRECT_URL;
    delete process.env.PADDLE_CANCEL_REDIRECT_URL;
    await models.Transaction.deleteMany({});
    await models.User.deleteMany({ _id: caller && caller._id });
    await models.Client.deleteMany({ _id: caller && caller.client });
    await models.AccessToken.deleteMany({ client_id: caller && caller.client });
    sinon.restore();
  });

  describe("payment events", () => {
    it("records a completed payment once and gives the plan that was paid for", async () => {
      await send(event("transaction.completed")).expect(200);
      const again = await send(event("transaction.completed")).expect(200);
      expect(again.body.message).to.equal("Event already processed");
      expect(await models.Transaction.countDocuments({})).to.equal(1);
      expect(await record("txn_1")).to.include({
        amount: 50,
        currency: "USD",
        status: "completed",
      });
      const user = await userDoc();
      expect(user).to.include({
        subscriptionTier: "Standard",
        currentSubscriptionId: "sub_1",
        subscriptionStatus: "active",
      });
      expect(user.apiRateLimits).to.include(TIER_RATE_LIMITS.Standard);
      const token = await tokenDoc();
      expect(token.tier).to.equal("Standard");
      expect(token.scopes).to.deep.equal(TIER_SCOPE_MAP.Standard);
    });

    it("gives the plan when a payment succeeds after a first attempt failed", async () => {
      await send(event("transaction.payment_failed")).expect(200);
      expect((await record("txn_1")).status).to.equal("failed");
      expect((await userDoc()).subscriptionTier).to.equal("Free");
      await send(event("transaction.completed")).expect(200);
      expect(await record("txn_1")).to.include({
        status: "completed",
        paddle_event_type: "transaction.completed",
        amount: 50,
      });
      expect((await userDoc()).subscriptionTier).to.equal("Standard");
      expect((await tokenDoc()).tier).to.equal("Standard");
      expect(await models.Transaction.countDocuments({})).to.equal(1);
      // A late copy of the failed attempt changes nothing.
      await send(event("transaction.payment_failed")).expect(200);
      expect((await record("txn_1")).status).to.equal("completed");
      expect(alerts.args.map(([type]) => type)).to.deep.equal([
        "TRANSACTION_PAYMENT_FAILED",
      ]);
    });

    it("gives the plan that was paid for, whatever plan the checkout names", async () => {
      const tierAfter = async (id, data) => {
        await send(
          event("transaction.completed", {
            id,
            customData: { tier: "Premium" },
            ...data,
          }),
        ).expect(200);
        return (await userDoc()).subscriptionTier;
      };
      const other = [{ price: { id: "pri_other" }, quantity: 1 }];
      const total = (amount) => ({ details: { totals: { total: amount } } });
      expect(await tierAfter("txn_1", {})).to.equal("Standard");
      expect(
        await tierAfter("txn_2", { items: other, ...total("100") }),
      ).to.equal("Free");
      expect(
        await tierAfter("txn_3", { items: other, ...total("15000") }),
      ).to.equal("Premium");
      expect(
        await tierAfter("txn_4", {
          items: other,
          currencyCode: "JPY",
          ...total("15000"),
        }),
      ).to.equal("Free");
    });

    it("follows a plan change made at the provider", async () => {
      const change = (data) =>
        send({
          eventType: "subscription.updated",
          data: {
            customerId: caller.paddle_customer_id,
            status: "active",
            items: [{ price: { id: "pri_premium" } }],
            ...data,
          },
        }).expect(200);
      await change({ status: "past_due" });
      await change({ items: [{ price: { id: "pri_other" } }] });
      await change({ customerId: "ctm_unknown" });
      expect((await userDoc()).subscriptionTier).to.equal("Free");
      await change();
      expect((await userDoc()).subscriptionTier).to.equal("Premium");
      expect((await tokenDoc()).scopes).to.deep.equal(TIER_SCOPE_MAP.Premium);
    });

    it("acknowledges other events, and refuses one with a bad signature", async () => {
      await send(event("customer.created")).expect(200);
      paddle.webhooks.unmarshal = sinon
        .stub()
        .rejects(new Error("Invalid webhook signature"));
      await api
        .post("/webhook")
        .set("Content-Type", "application/json")
        .send("{}")
        .expect(400);
      expect(await models.Transaction.countDocuments({})).to.equal(0);
    });
  });

  describe("administration", () => {
    beforeEach(() => (caller.admin = true));

    it("is refused to everyone else", async () => {
      caller.admin = false;
      const { _id } = await insertTransaction();
      await api.get("/list").expect(403);
      await api.get("/stats").expect(403);
      await api.get("/reports/financial-report").expect(403);
      await api.patch(`/${_id}/update`).send({ status: "failed" }).expect(403);
      await api.delete(`/${_id}/delete`).expect(403);
      expect((await models.Transaction.findById(_id).lean()).status).to.equal(
        "completed",
      );
    });

    it("lists transactions, narrowed by any field", async () => {
      await insertTransaction({ amount: 50 });
      await insertTransaction({ amount: 150, status: "failed", user_id: id() });
      const count = async (query) =>
        (await api.get("/list").query(query).expect(200)).body.data.length;
      expect(await count({})).to.equal(2);
      expect(await count({ limit: 1 })).to.equal(1);
      expect(await count({ status: "failed" })).to.equal(1);
      expect(await count({ user_id: String(caller._id) })).to.equal(1);
      expect(await count({ amount: 150 })).to.equal(1);
      await api.get("/list").query({ currency: "EUR" }).expect(404);
    });

    it("sums transactions, also for one user", async () => {
      await insertTransaction({ amount: 50 });
      await insertTransaction({ amount: 100 });
      await insertTransaction({ amount: 7, user_id: id(), status: "failed" });
      const stats = async (query) =>
        (await api.get("/stats").query(query).expect(200)).body.data;
      expect(await stats({})).to.include({
        totalAmount: 157,
        totalTransactions: 3,
        uniqueUserCount: 2,
      });
      expect(await stats({ status: "completed" })).to.include({
        totalAmount: 150,
        averageTransactionAmount: 75,
      });
      expect(await stats({ user_id: String(caller._id) })).to.include({
        totalAmount: 150,
        totalTransactions: 2,
      });
      expect(await stats({ amount: 100 })).to.include({ totalTransactions: 1 });
      expect(await stats({ user_id: "nobody" })).to.include({
        totalTransactions: 0,
      });
    });

    it("updates and cancels only the transaction in the path", async () => {
      const first = await insertTransaction();
      const second = await insertTransaction();
      const updated = await api
        .patch(`/${first._id}/update`)
        .send({ description: "checked" })
        .expect(200);
      expect(updated.body.data.description).to.equal("checked");
      await api.delete(`/${first._id}/delete`).expect(200);
      const cancelled = await models.Transaction.findById(first._id);
      expect(cancelled.status).to.equal("cancelled");
      expect(cancelled.cancelledAt).to.be.an.instanceOf(Date);
      // It can still be saved afterwards.
      await cancelled.save();
      expect(
        await models.Transaction.findById(second._id).lean(),
      ).to.deep.equal(second);
      await api.patch(`/${id()}/update`).send({ description: "x" }).expect(400);
      await api.delete(`/${id()}/delete`).expect(400);
    });

    it("reports the income of a period, including its last day", async () => {
      await insertTransaction({
        amount: 50,
        createdAt: new Date("2026-05-01T10:00:00Z"),
      });
      await insertTransaction({
        amount: 150,
        createdAt: new Date("2026-05-31T12:00:00Z"),
      });
      await insertTransaction({
        amount: 9,
        createdAt: new Date("2026-05-15"),
        status: "failed",
      });
      await insertTransaction({ amount: 9, createdAt: new Date("2026-06-15") });
      const { data } = (
        await api
          .get("/reports/financial-report")
          .query({ start_date: "2026-05-01", end_date: "2026-05-31" })
          .expect(200)
      ).body;
      expect(data).to.include({
        total_revenue: 200,
        transaction_count: 2,
        average_transaction_value: 100,
      });
      expect(
        (await api.get("/reports/financial-report").expect(200)).body.data
          .total_revenue,
      ).to.equal(209);
      await api
        .get("/reports/financial-report")
        .query({ start_date: "soon" })
        .expect(400);
      await api
        .get("/reports/financial-report")
        .query({ end_date: "soon" })
        .expect(400);
    });
  });

  describe("paying", () => {
    it("starts a checkout for a plan, or for an amount", async () => {
      const { body } = await api
        .post("/checkout")
        .send({ tier: "Premium" })
        .expect(201);
      expect(body).to.include({
        checkoutUrl: "https://pay.example.com/1",
        session_url: "https://pay.example.com/1",
        session_id: "txn_new",
      });
      const sent = paddle.transactions.create.lastCall.args[0];
      expect(sent.items).to.deep.equal([
        { priceId: "pri_premium", quantity: 1 },
      ]);
      expect(sent.customer_id).to.equal(caller.paddle_customer_id);
      expect(sent).to.not.have.property("settings");
      await api
        .post("/checkout")
        .send({ amount: 20, currency: "USD" })
        .expect(201);
      expect(
        paddle.transactions.create.lastCall.args[0].items[0].priceId,
      ).to.equal("pri_dynamic");
    });

    it("refuses an unknown plan, a missing amount and someone who isn't signed in", async () => {
      await api.post("/checkout").send({ tier: "Gold" }).expect(400);
      await api.post("/checkout").send({ currency: "USD" }).expect(400);
      await api
        .post("/checkout")
        .send({ amount: 0, currency: "USD" })
        .expect(400);
      expect(paddle.transactions.create.called).to.equal(false);
      const user = caller;
      caller = null;
      await api.post("/checkout").send({ tier: "Premium" }).expect(401);
      caller = user;
    });

    it("reports a provider error", async () => {
      paddle.transactions.create.rejects(new Error("down"));
      const { body } = await api
        .post("/checkout")
        .send({ tier: "Standard" })
        .expect(500);
      expect(body).to.include({
        success: false,
        message: "Failed to create payment session",
      });
      paddle.prices.create.rejects(new Error("down"));
      await api
        .post("/checkout")
        .send({ amount: 20, currency: "USD" })
        .expect(500);
      await api
        .post("/pricing/generate")
        .send({ amount: 20, currency: "USD" })
        .expect(500);
    });
  });

  describe("a subscription", () => {
    const subscribe = (fields = {}) =>
      models.User.updateOne(
        { _id: caller._id },
        {
          $set: {
            currentSubscriptionId: "sub_1",
            subscriptionStatus: "active",
            subscriptionTier: "Standard",
            ...fields,
          },
        },
      ).then(() =>
        Object.assign(caller, { currentSubscriptionId: "sub_1", ...fields }),
      );

    it("is needed to manage one", async () => {
      await api.post("/cancel-subscription").expect(400);
      await api.post("/enable-auto-renew").expect(400);
      await api.post("/disable-auto-renew").expect(400);
      await api.post("/renew-subscription").expect(400);
      await api.patch("/change-tier").send({ tier: "Premium" }).expect(400);
      expect(
        (await api.get("/subscription-status").expect(200)).body.data,
      ).to.deep.equal({ subscribed: false, subscriptionStatus: "none" });
    });

    it("is upgraded at once, and downgraded later", async () => {
      await subscribe();
      const up = await api
        .patch("/change-tier")
        .send({ tier: "Premium" })
        .expect(200);
      expect(up.body.data).to.include({
        previousTier: "Standard",
        newTier: "Premium",
        effectiveFrom: "immediately",
      });
      expect(paddle.subscriptions.update.lastCall.args[1]).to.deep.equal({
        items: [{ priceId: "pri_premium", quantity: 1 }],
        prorationBillingMode: "prorated_immediately",
      });
      expect((await userDoc()).subscriptionTier).to.equal("Premium");
      expect((await tokenDoc()).tier).to.equal("Premium");
      await api.patch("/change-tier").send({ tier: "Premium" }).expect(400);
      await api.patch("/change-tier").send({ tier: "Gold" }).expect(400);
      const down = await api
        .patch("/change-tier")
        .send({ tier: "Standard" })
        .expect(200);
      expect(down.body.data.effectiveFrom).to.equal("next_billing_period");
      expect((await userDoc()).subscriptionTier).to.equal("Premium");
    });

    const endsAt = "2030-01-31T00:00:00.000Z";
    const ending = {
      status: "active",
      scheduledChange: { action: "cancel", effectiveAt: endsAt },
    };

    it("keeps the plan for the paid period when it is cancelled", async () => {
      await subscribe();
      await models.AccessToken.updateOne(
        { client_id: caller.client },
        { $set: { tier: "Standard", scopes: TIER_SCOPE_MAP.Standard } },
      );
      // The sign-in token can be older than the subscription.
      delete caller.currentSubscriptionId;
      paddle.subscriptions.cancel.resolves(ending);
      const { body } = await api.post("/cancel-subscription").expect(200);
      expect(body.message).to.include("until 31 January 2030");
      expect(paddle.subscriptions.cancel.lastCall.args).to.deep.equal([
        "sub_1",
        { effectiveFrom: "next_billing_period" },
      ]);
      const user = await userDoc();
      expect(user).to.include({
        subscriptionTier: "Standard",
        subscriptionStatus: "active",
        currentSubscriptionId: "sub_1",
        automaticRenewal: false,
      });
      expect(user.nextBillingDate.toISOString()).to.equal(endsAt);
      expect((await tokenDoc()).tier).to.equal("Standard");

      // Asking again changes nothing.
      paddle.subscriptions.get.resolves(ending);
      await api.post("/cancel-subscription").expect(200);
      expect(paddle.subscriptions.cancel.callCount).to.equal(1);
      const renew = await api.post("/renew-subscription").expect(200);
      expect(renew.body.message).to.include("will not renew");

      // The provider reports the end.
      const end = (id) =>
        send({
          eventType: "subscription.canceled",
          data: {
            id,
            status: "canceled",
            customerId: caller.paddle_customer_id,
          },
        }).expect(200);
      await end("sub_older");
      expect((await userDoc()).subscriptionTier).to.equal("Standard");
      await end("sub_1");
      expect(await userDoc()).to.include({
        subscriptionTier: "Free",
        subscriptionStatus: "cancelled",
        currentSubscriptionId: null,
      });
      const token = await tokenDoc();
      expect(token.tier).to.equal("Free");
      expect(token.scopes).to.deep.equal(TIER_SCOPE_MAP.Free);
    });

    it("ends at once when nothing is paid, and stays when cancelling fails", async () => {
      await subscribe({ subscriptionStatus: "past_due" });
      paddle.subscriptions.get.resolves({ status: "past_due" });
      paddle.subscriptions.cancel.onCall(0).rejects(new Error("down"));
      await api.post("/cancel-subscription").expect(500);
      expect((await userDoc()).subscriptionTier).to.equal("Standard");
      await api.post("/cancel-subscription").expect(200);
      expect(paddle.subscriptions.cancel.lastCall.args[1]).to.deep.equal({
        effectiveFrom: "immediately",
      });
      expect((await userDoc()).subscriptionTier).to.equal("Free");
    });

    it("has its automatic renewal turned off and on at the provider", async () => {
      await subscribe();
      paddle.subscriptions.cancel.resolves(ending);
      const off = await api.post("/disable-auto-renew").expect(200);
      expect(off.body.data).to.deep.equal({ automaticRenewal: false });
      expect(paddle.subscriptions.cancel.lastCall.args[1]).to.deep.equal({
        effectiveFrom: "next_billing_period",
      });
      expect(await userDoc()).to.include({
        automaticRenewal: false,
        subscriptionTier: "Standard",
      });

      paddle.subscriptions.get.resolves(ending);
      const on = await api.post("/enable-auto-renew").expect(200);
      expect(on.body.data).to.deep.equal({
        automaticRenewal: true,
        billingCycle: "monthly",
        nextBillingDate: endsAt,
      });
      expect(paddle.subscriptions.update.lastCall.args).to.deep.equal([
        "sub_1",
        { scheduledChange: null },
      ]);

      // Nothing to withdraw when the subscription renews already.
      paddle.subscriptions.get.resolves({ status: "active" });
      await api.post("/enable-auto-renew").expect(200);
      expect(paddle.subscriptions.update.callCount).to.equal(1);
    });

    it("doesn't claim a change of renewal that the provider refused", async () => {
      await subscribe({ automaticRenewal: true });
      paddle.subscriptions.cancel.rejects(new Error("down"));
      await api.post("/disable-auto-renew").expect(500);
      expect((await userDoc()).automaticRenewal).to.equal(true);
      paddle.subscriptions.get.resolves({ status: "canceled" });
      await api.post("/enable-auto-renew").expect(400);
      expect((await userDoc()).subscriptionTier).to.equal("Free");
    });

    it("starts a downgrade with the next payment, or not when withdrawn", async () => {
      await subscribe({ subscriptionTier: "Premium" });
      const items = [{ price: { id: "pri_standard" } }];
      await send({
        eventType: "subscription.updated",
        data: {
          id: "sub_1",
          status: "active",
          customerId: caller.paddle_customer_id,
          nextBilledAt: endsAt,
          items,
        },
      }).expect(200);
      const user = await userDoc();
      expect(user).to.include({
        subscriptionTier: "Premium",
        automaticRenewal: true,
      });
      expect(user.nextBillingDate.toISOString()).to.equal(endsAt);

      paddle.subscriptions.get.resolves({ status: "active", items });
      const { body } = await api
        .patch("/change-tier")
        .send({ tier: "Premium" })
        .expect(200);
      expect(body.message).to.include("stay on the Premium plan");
      expect(paddle.subscriptions.update.lastCall.args[1]).to.deep.equal({
        items: [{ priceId: "pri_premium", quantity: 1 }],
        prorationBillingMode: "do_not_bill",
      });

      await send(event("transaction.completed")).expect(200);
      expect((await userDoc()).subscriptionTier).to.equal("Standard");

      paddle.subscriptions.update.rejects(
        Object.assign(new Error("locked"), {
          code: "subscription_locked_pending_changes",
        }),
      );
      const locked = await api
        .patch("/change-tier")
        .send({ tier: "Premium" })
        .expect(400);
      expect(locked.body.message).to.include("automatic renewal back on");
    });

    it("renews at the provider, and no payment is recorded here", async () => {
      await subscribe({ subscriptionStatus: "past_due" });
      const renew = async (subscription) => {
        paddle.subscriptions.get.resolves(subscription);
        return (await api.post("/renew-subscription").expect(200)).body;
      };
      const due = await renew({
        status: "past_due",
        managementUrls: { updatePaymentMethod: "https://pay.example.com/card" },
      });
      expect(due.message).to.include("payment is due");
      expect(due.data).to.deep.equal({
        newExpiryDate: null,
        transactionId: null,
        subscriptionStatus: "past_due",
        paymentRequired: true,
        updatePaymentUrl: "https://pay.example.com/card",
      });
      expect((await userDoc()).subscriptionStatus).to.equal("past_due");

      const active = await renew({
        status: "active",
        currentBillingPeriod: { endsAt },
      });
      expect(active.data).to.include({
        newExpiryDate: endsAt,
        paymentRequired: false,
        updatePaymentUrl: null,
      });
      const user = await userDoc();
      expect(user.subscriptionStatus).to.equal("active");
      expect(user.nextBillingDate.toISOString()).to.equal(endsAt);

      paddle.subscriptions.get.rejects(new Error("down"));
      await api.post("/renew-subscription").expect(500);
      const ended = await renew({ status: "canceled" });
      expect(ended.message).to.include("new checkout");
      expect(ended.data.paymentRequired).to.equal(false);
      expect(await models.Transaction.countDocuments({})).to.equal(0);
    });

    it("starts only once the provider confirms the payment", async () => {
      await models.User.updateOne(
        { _id: caller._id },
        { $unset: { paddle_customer_id: "" } },
      );
      const create = () =>
        api
          .post("/create-subscription")
          .send({ items: [{ priceId: "pri_standard", quantity: 1 }] })
          .expect(201);
      const { body } = await create();
      expect(body.data).to.include({
        transactionId: "txn_new",
        status: "pending",
        checkoutUrl: "https://pay.example.com/1",
      });
      expect(await record("txn_new")).to.include({
        status: "pending",
        amount: 50,
      });
      let user = await userDoc();
      expect(user.subscriptionTier).to.equal("Free");
      expect(user.subscriptionStatus).to.not.equal("active");
      expect(user).to.not.have.property("currentSubscriptionId");

      const paid = { id: "txn_new", customerId: "ctm_new" };
      await send(event("transaction.payment_failed", paid)).expect(200);
      expect((await record("txn_new")).status).to.equal("failed");
      await send(event("transaction.completed", paid)).expect(200);
      expect((await record("txn_new")).status).to.equal("completed");
      user = await userDoc();
      expect(user).to.include({
        subscriptionTier: "Standard",
        subscriptionStatus: "active",
        currentSubscriptionId: "sub_1",
      });
      expect(await models.Transaction.countDocuments({})).to.equal(1);

      // The next one uses the same customer.
      paddle.transactions.create.resolves({ id: "txn_next" });
      const next = await create();
      expect(next.body.data.checkoutUrl).to.equal(null);
      expect(paddle.customers.create.callCount).to.equal(1);
      expect(paddle.transactions.create.lastCall.args[0].customerId).to.equal(
        "ctm_new",
      );
    });

    it("has its status read from the provider", async () => {
      await subscribe();
      const status = async (subscription) => {
        paddle.subscriptions.get.resolves(subscription);
        return (await api.get("/subscription-status").expect(200)).body.data;
      };
      expect(await status({ status: "past_due" })).to.include({
        subscriptionStatus: "past_due",
        subscribed: true,
        subscriptionId: "sub_1",
      });
      expect((await userDoc()).subscriptionStatus).to.equal("past_due");
      expect(
        await status({ status: "active", nextBilledAt: endsAt }),
      ).to.include({ automaticRenewal: true, nextBillingDate: endsAt });
      expect(await status(ending)).to.include({
        automaticRenewal: false,
        nextBillingDate: endsAt,
      });
      expect(await status({ status: "canceled" })).to.include({
        subscribed: false,
        subscriptionStatus: "canceled",
        nextBillingDate: null,
      });
      expect((await userDoc()).subscriptionTier).to.equal("Free");
    });
  });

  describe("a user's own history", () => {
    it("shows only their transactions, by date and status", async () => {
      await insertTransaction({
        amount: 50,
        createdAt: new Date("2026-05-01T10:00:00Z"),
      });
      await insertTransaction({
        amount: 20,
        createdAt: new Date("2026-05-31T12:00:00Z"),
        status: "failed",
      });
      await insertTransaction({ amount: 99, user_id: id() });
      const history = async (query) =>
        (await api.get("/transaction-history").query(query).expect(200)).body
          .data.summary;
      expect(await history({})).to.deep.equal({
        total_amount: 70,
        transaction_count: 2,
      });
      expect(await history({ user_id: String(id()) })).to.deep.equal({
        total_amount: 70,
        transaction_count: 2,
      });
      expect(
        await history({ start_date: "2026-05-02", end_date: "2026-05-31" }),
      ).to.include({ total_amount: 20 });
      expect(await history({ status: "completed" })).to.include({
        total_amount: 50,
      });
      await api
        .get("/transaction-history")
        .query({ start_date: "soon" })
        .expect(400);
      await api
        .get("/transaction-history")
        .query({ end_date: "soon" })
        .expect(400);
    });
  });
});
