require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controllers, utils, access rules and database (in
// memory). Only sign-in is replaced.
describe("inquiry and transaction records", function () {
  this.timeout(30000);
  const models = {};
  const created = [];
  let api, caller, member, admin, inquiry, first, second;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const addUser = (role) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles: role ? [{ group: id(), role }] : [],
    });
  const addTransaction = (user_id) =>
    insert("Transaction", {
      paddle_transaction_id: `${id()}`,
      user_id,
      amount: 1,
      currency: "USD",
      status: "completed",
      createdAt: new Date(),
    });
  const send = (user, method, path, body) => {
    caller = user;
    return api[method](path).send(body);
  };
  const statusOf = async (name, _id) =>
    (await models[name].findById(_id).lean()).status;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ["User", "Role", "Inquiry", "Transaction"].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const app = express().use(express.json());
    ["inquiries", "transactions"].forEach((name) =>
      app.use(
        `/${name}`,
        proxyquire(`@routes/v2/${name}.routes`, {
          "@middleware/passport": {
            enhancedJWTAuth: (req, res, next) => {
              req.user = { _id: caller, email: `${caller}@example.com` };
              next();
            },
          },
        }),
      ),
    );
    app.use((error, req, res, next) =>
      res.status(error.statusCode || 500).json({ errors: error.errors }),
    );
    api = supertest(app);
  });

  beforeEach(async () => {
    const role = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [],
    });
    member = await addUser();
    admin = await addUser(role);
    inquiry = await insert("Inquiry", {
      email: "someone@example.com",
      fullName: "Jane Doe",
      message: "test",
      category: "general",
      status: "pending",
    });
    first = await addTransaction(id());
    second = await addTransaction(member);
  });

  afterEach(async () => {
    await Promise.all(
      created.splice(0).map(([name, _id]) => models[name].deleteOne({ _id })),
    );
  });

  [
    ["get", "/inquiries"],
    ["put", "/inquiries?id=:inquiry"],
    ["delete", "/inquiries?id=:inquiry"],
    ["get", "/transactions/list"],
    ["get", "/transactions/stats"],
    ["get", "/transactions/reports/financial-report"],
    ["patch", "/transactions/:transaction/update"],
    ["delete", "/transactions/:transaction/delete"],
  ].forEach(([method, path]) => {
    it(`${method.toUpperCase()} ${path} is for system administrators`, async () => {
      const url = path
        .replace(":inquiry", inquiry)
        .replace(":transaction", first);
      const body = method === "get" ? undefined : { status: "pending" };
      await send(member, method, url, body).expect(403);
      expect(await statusOf("Inquiry", inquiry)).to.equal("pending");
      expect(await statusOf("Transaction", first)).to.equal("completed");

      await send(admin, method, url, body).expect(200);
    });
  });

  it("lets every user read their own transaction history", async () => {
    const { body } = await send(
      member,
      "get",
      "/transactions/transaction-history",
    ).expect(200);
    expect(body.data.transactions.map(({ _id }) => _id)).to.deep.equal([
      `${second}`,
    ]);
  });

  it("changes only the transaction named in the path", async () => {
    await send(admin, "patch", `/transactions/${second}/update`, {
      status: "failed",
    }).expect(200);
    expect(await statusOf("Transaction", first)).to.equal("completed");
    expect(await statusOf("Transaction", second)).to.equal("failed");

    await send(admin, "delete", `/transactions/${second}/delete`).expect(200);
    expect(await statusOf("Transaction", first)).to.equal("completed");
    expect(await statusOf("Transaction", second)).to.equal("cancelled");

    const { body } = await send(
      admin,
      "delete",
      `/transactions/${id()}/delete`,
    );
    expect(body.success).to.equal(false);
    expect(await statusOf("Transaction", first)).to.equal("completed");

    const invalid = `/transactions/${first}/delete?user_id=invalid`;
    const { status } = await send(admin, "delete", invalid);
    expect(status).to.be.at.least(400);
    expect(await statusOf("Transaction", first)).to.equal("completed");
  });
});
