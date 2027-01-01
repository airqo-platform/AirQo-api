require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");

const id = () => new mongoose.Types.ObjectId();
const inAnHour = () => new Date(Date.now() + 3600000);
const digits = (number, length) => String(number).padStart(length, "0");

// Real routes, validators, controllers and database (in memory). Only emails
// are replaced.
describe("short codes sent by email", function () {
  this.timeout(30000);
  // Built here so that no credential is written in the code.
  const password = `Test${id()}`.slice(0, 20) + "1";
  let User, Counter, AlertLog, user, clock;

  const apps = {};
  const appOf = (version) => {
    apps[version] =
      apps[version] ||
      supertest(
        express()
          .use(express.json())
          .use(require(`@routes/${version}/users.routes`))
          .use((error, req, res, next) =>
            res
              .status(error.statusCode || 500)
              .json({ message: error.message, errors: error.errors }),
          ),
      );
    return apps[version];
  };
  const from = (request, address) => request.set("x-client-ip", address);
  const newUser = async (fields) => {
    const _id = id();
    await User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      userName: `${_id}`,
      firstName: "Jane",
      lastName: "Doe",
      password: "before",
      ...fields,
    });
    return _id;
  };
  const passwordOf = async () => (await User.findById(user).lean()).password;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    User = require("@models/User")("airqo");
    Counter = require("@models/RateLimitCounter")("airqo");
    AlertLog = require("@models/OpsAlertLog")("airqo");
  });

  beforeEach(async () => {
    const mailer = require("@utils/common/mailer.util");
    Object.keys(mailer)
      .filter((name) => typeof mailer[name] === "function")
      .forEach((name) => sinon.stub(mailer, name).resolves({ success: true }));
    // Mid-hour, so that no test runs across two windows.
    const hour = 3600000;
    const now = Math.floor(Date.now() / hour) * hour + hour / 2;
    clock = sinon.useFakeTimers({ now, toFake: ["Date"] });
    await Counter.deleteMany({});
    await AlertLog.deleteMany({});
    user = await newUser({
      resetPasswordToken: "000150",
      resetPasswordExpires: inAnHour(),
      deletionToken: "00150",
      deletionTokenExpires: inAnHour(),
    });
  });

  afterEach(async () => {
    clock.restore();
    sinon.restore();
    await User.collection.deleteOne({ _id: user });
  });

  [
    {
      name: "POST /reset-password/:token (v2)",
      length: 6,
      attempt: (code, email) =>
        appOf("v2")
          .post(`/reset-password/${code}`)
          .send({ password, confirmPassword: password, email }),
      takesEmail: true,
      isUsed: async () => (await passwordOf()) !== "before",
    },
    {
      name: "POST /reset-password/:token (v3)",
      length: 6,
      attempt: (code, email) =>
        appOf("v3")
          .post(`/reset-password/${code}`)
          .send({ password, confirmPassword: password, email }),
      takesEmail: true,
      isUsed: async () => (await passwordOf()) !== "before",
    },
    {
      name: "PUT /updatePasswordViaEmail",
      length: 6,
      attempt: (code, email) =>
        appOf("v2")
          .put("/updatePasswordViaEmail")
          .send({ resetPasswordToken: code, password, email }),
      isUsed: async () => (await passwordOf()) !== "before",
      takesLists: true,
    },
    {
      name: "POST /delete/mobile/confirm",
      length: 5,
      attempt: (code, email) =>
        appOf("v2").post("/delete/mobile/confirm").send({ token: code, email }),
      takesEmail: true,
      isUsed: async () => !(await User.exists({ _id: user })),
      takesLists: true,
    },
  ].forEach(({ name, length, attempt, isUsed, takesLists, takesEmail }) =>
    describe(name, () => {
      const code = digits(150, length);

      it("accepts the right code", async () => {
        await from(attempt(code), "203.0.113.1").expect(200);
        expect(await isUsed()).to.equal(true);
      });

      it("refuses more than 20 attempts in an hour from one address", async () => {
        for (let guess = 1; guess <= 20; guess += 1) {
          await from(attempt(digits(guess, length)), "203.0.113.1").expect(400);
        }
        const { body } = await from(attempt(code), "203.0.113.1").expect(429);
        expect(body.errors[0].message).to.match(/try again in an hour/);
        expect(await isUsed()).to.equal(false);

        // Other people can go on, and so can this address an hour later.
        clock.tick(3600000);
        await User.collection.updateOne(
          { _id: user },
          {
            $set: {
              resetPasswordExpires: inAnHour(),
              deletionTokenExpires: inAnHour(),
            },
          },
        );
        await from(attempt(code), "203.0.113.1").expect(200);
      });

      it("refuses more than 100 attempts in an hour in all", async () => {
        await from(attempt(digits(1, length)), "203.0.113.1").expect(400);
        // As if 98 more had come from other addresses.
        await Counter.updateOne({ _id: /_code:/ }, { $inc: { count: 98 } });
        await from(attempt(digits(2, length)), "203.0.113.2").expect(400);
        await from(attempt(code), "198.51.100.1").expect(429);
        await from(attempt(code), "198.51.100.2").expect(429);
        expect(await isUsed()).to.equal(false);
        // One alert, however many attempts are refused.
        expect(await AlertLog.countDocuments({})).to.equal(1);
      });

      if (takesEmail) {
        const useUp = (count) => Counter.updateOne({ _id: /_code:/ }, { count });

        it("accepts the code with the email of its account", async () => {
          await from(attempt(code, ` ${user}@Example.com`), "203.0.113.1").expect(200);
          expect(await isUsed()).to.equal(true);
        });

        it("refuses the code with the email of another account", async () => {
          const other = await newUser();
          const email = `${other}@example.com`;
          await from(attempt(code, email), "203.0.113.1").expect(400);
          await User.collection.deleteOne({ _id: other });
          expect(await isUsed()).to.equal(false);
        });

        it("still works with an email when the shared attempts are used up", async () => {
          await from(attempt(digits(1, length)), "203.0.113.1").expect(400);
          await useUp(100);
          await from(attempt(code), "203.0.113.2").expect(429);
          await from(attempt(code, `${user}@example.com`), "203.0.113.2").expect(200);
        });

        it("refuses more than 10 attempts in an hour for one email", async () => {
          const email = `${user}@example.com`;
          for (let guess = 1; guess <= 10; guess += 1) {
            const address = `203.0.113.${guess}`;
            await from(attempt(digits(guess, length), email), address).expect(400);
          }
          await from(attempt(code, email), "203.0.113.20").expect(429);
          const sameEmail = ` ${email.toUpperCase()} `;
          await from(attempt(code, sameEmail), "203.0.113.21").expect(429);
          expect(await isUsed()).to.equal(false);
          // Another account has its own attempts: a wrong code, not a limit.
          const another = "another.person@example.com";
          await from(attempt(code, another), "203.0.113.22").expect(400);
          // It is about one account, so there is no alert, and the shared
          // attempts are untouched.
          expect(await AlertLog.countDocuments({})).to.equal(0);
          expect(await Counter.countDocuments({ _id: /_code:/ })).to.equal(0);
        });

        it("treats an empty email as none and refuses other values", async () => {
          for (const email of ["not an email", [`${user}@example.com`], { a: 1 }]) {
            await from(attempt(code, email), "203.0.113.1").expect(400);
          }
          expect(await isUsed()).to.equal(false);
          await from(attempt(code, ""), "203.0.113.1").expect(200);
        });
      } else {
        it("counts attempts as shared ones, whatever email is sent", async () => {
          const email = `${user}@example.com`;
          await from(attempt(digits(1, length), email), "203.0.113.1").expect(400);
          expect(await Counter.countDocuments({ _id: /_code:/ })).to.equal(1);
        });
      }

      if (takesLists) {
        it("refuses a list of codes", async () => {
          const codes = Array.from({ length: 200 }, (_, n) => digits(n, length));
          await from(attempt(codes), "203.0.113.1").expect(400);
          expect(await isUsed()).to.equal(false);
        });
      }
    }),
  );

  it("does not count one internal address as one person", async () => {
    for (let guess = 1; guess <= 21; guess += 1) {
      await from(
        appOf("v2")
          .post("/delete/mobile/confirm")
          .send({ token: digits(guess, 5) }),
        "10.0.0.7",
      ).expect(400);
    }
  });

  it("does not limit the long tokens of links", async () => {
    const attempt = (resetPasswordToken) =>
      from(
        appOf("v2")
          .put("/updatePasswordViaEmail")
          .send({ resetPasswordToken, password }),
        "203.0.113.1",
      );
    for (let guess = 1; guess <= 21; guess += 1) {
      await attempt(`${id()}${id()}`).expect(400);
    }
    const token = `${id()}${id()}`;
    await User.updateOne({ _id: user }, { resetPasswordToken: token });
    await attempt(token).expect(200);
  });

  it("refuses attempts when they cannot be counted", async () => {
    sinon.stub(Counter, "findOneAndUpdate").throws(new Error("database error"));
    await from(
      appOf("v2").post("/delete/mobile/confirm").send({ token: "00150" }),
      "203.0.113.1",
    ).expect(429);
    expect(await User.exists({ _id: user })).to.not.equal(null);
  });
});
