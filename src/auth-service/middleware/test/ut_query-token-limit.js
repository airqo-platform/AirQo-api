require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const request = require("supertest");
const sinon = require("sinon");
const { queryTokenLimit } = require("@middleware/query-token-limit");
const {
  tokenVerifyIpRateLimiter,
  tokenVerifyRateLimiter,
} = require("@middleware/rate-limit.middleware");

const READINGS = "/api/v2/devices/readings/recent";
const VERIFY = "/api/v2/users/tokens/SAMPLETOKEN/verify";

describe("Middleware: query-token-limit", () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(queryTokenLimit);
    app.get(
      "/api/v2/users/tokens/:token/verify",
      tokenVerifyIpRateLimiter,
      tokenVerifyRateLimiter,
      (req, res) => res.sendStatus(200),
    );
    app.use((req, res) => res.sendStatus(200));
  });

  // Each test uses its own IP: limiter counters live for the whole process.
  const send = async (count, { method = "get", path, uri, ip }) => {
    const responses = [];
    for (let i = 0; i < count; i++) {
      const call = request(app)[method](path).set("x-client-ip", ip);
      if (uri) call.set("x-original-uri", uri);
      responses.push(await call);
    }
    return responses;
  };
  const blocked = (responses) =>
    responses.filter((r) => r.status === 429).length;

  it("does not apply the 10/min limit to the gateway's token check", async () => {
    const responses = await send(30, {
      path: `${VERIFY}?tenant=airqo`,
      uri: `${READINGS}?token=SAMPLETOKEN`,
      ip: "203.0.113.1",
    });
    expect(blocked(responses)).to.equal(0);
  });

  it("leaves token checks under the per-token limit", async () => {
    const [response] = await send(1, {
      path: VERIFY,
      uri: `${READINGS}?token=SAMPLETOKEN`,
      ip: "203.0.113.2",
    });
    expect(response.headers["ratelimit-limit"]).to.equal("2000");
  });

  it("still limits requests without a token to 10/min per IP", async () => {
    const responses = await send(12, {
      method: "post",
      path: "/api/v2/users/verify?tenant=airqo",
      uri: READINGS,
      ip: "203.0.113.3",
    });
    expect(blocked(responses)).to.equal(2);
    expect(responses[10].status).to.equal(429);
  });

  it("is not bypassed by a token in the forwarded or local URI", async () => {
    const forwarded = await send(12, {
      method: "post",
      path: "/api/v2/users/verify",
      uri: `${READINGS}?token=anything`,
      ip: "203.0.113.4",
    });
    const local = await send(12, {
      path: `${READINGS}?next=${VERIFY}`,
      ip: "203.0.113.5",
    });
    expect(blocked(forwarded)).to.equal(2);
    expect(blocked(local)).to.equal(2);
  });

  it("does not limit routes outside the query-token set", async () => {
    const responses = await send(12, {
      method: "post",
      path: "/api/v2/users/verify",
      uri: "/api/v2/devices/sites",
      ip: "203.0.113.6",
    });
    expect(blocked(responses)).to.equal(0);
  });

  describe("shared IP bucket on the verify route", () => {
    // Calls the limiter directly: filling a 5,000 bucket over HTTP is slow.
    const verify = async (token, ip, status) => {
      const res = new (require("events").EventEmitter)();
      Object.assign(res, {
        statusCode: 200,
        headersSent: false,
        setHeader: () => {},
        status(code) {
          this.statusCode = code;
          return this;
        },
        json() {
          this.emit("finish");
          return this;
        },
      });
      const req = { params: { token }, headers: { "x-client-ip": ip }, path: "/" };
      await new Promise((resolve) => {
        res.once("finish", resolve);
        tokenVerifyIpRateLimiter(req, res, () => res.status(status).json());
      });
      return res.statusCode;
    };
    const exhaust = async (ip) => {
      for (let i = 0; i < 5000; i++) await verify(`BAD${ip}${i}`, ip, 401);
    };

    afterEach(() => sinon.restore());

    it("keeps serving a verified token after invalid tokens fill the bucket", async () => {
      const ip = "203.0.113.20";
      expect(await verify("GOODTOKEN1", ip, 200)).to.equal(200);
      await exhaust(ip);
      expect(await verify("BADTOKEN", ip, 401)).to.equal(429);
      expect(await verify("GOODTOKEN1", ip, 200)).to.equal(200);
    });

    it("does not count verified tokens towards the bucket", async () => {
      const ip = "203.0.113.21";
      for (let i = 0; i < 5100; i++) await verify("GOODTOKEN2", ip, 200);
      expect(await verify("BADTOKEN", ip, 401)).to.equal(401);
    });

    it("stops exempting a token 24 hours after its last success", async () => {
      const ip = "203.0.113.22";
      await verify("GOODTOKEN3", ip, 200);
      await exhaust(ip);
      const now = Date.now();
      sinon.stub(Date, "now").returns(now + 24 * 60 * 60 * 1000 + 1000);
      // The bucket's own window uses Date too, so refill it at the new time.
      await exhaust(ip);
      expect(await verify("GOODTOKEN3", ip, 200)).to.equal(429);
    });
  });
});
