require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const express = require("express");
const request = require("supertest");

// Drives the real devices router (real validators) over HTTP; only the
// controller is stubbed.
describe("devices.routes.js (mounted at /api/v2/devices)", () => {
  const BASE = "/api/v2/devices";
  let getDeviceDetailsById;

  const buildApp = () => {
    getDeviceDetailsById = sinon
      .stub()
      .callsFake((req, res) => res.status(200).json({ success: true }));
    const deviceController = new Proxy(
      { getDeviceDetailsById },
      {
        get: (target, prop) =>
          prop in target ? target[prop] : (req, res) => res.status(200).end(),
      }
    );
    const router = proxyquire("../devices.routes", {
      "@controllers/device.controller": deviceController,
    });
    const app = express();
    app.use(BASE, router);
    app.use((req, res) => res.status(404).json({ fallback: true }));
    return app;
  };

  afterEach(() => sinon.restore());

  describe("retired route groups", () => {
    ["/collocations", "/photos", "/logs", "/transmit", "/photos/"].forEach(
      (path) => {
        it(`GET ${path} reaches the 404 handler, not the device-id lookup`, async () => {
          const app = buildApp();
          const res = await request(app).get(`${BASE}${path}?tenant=airqo`);
          expect(res.status).to.equal(404);
          expect(res.body).to.deep.equal({ fallback: true });
          expect(getDeviceDetailsById.called).to.be.false;
        });
      }
    );
  });

  describe("GET /:id", () => {
    it("still serves a valid device id", async () => {
      const app = buildApp();
      const res = await request(app).get(
        `${BASE}/507f1f77bcf86cd799439011?tenant=airqo`
      );
      expect(res.status).to.equal(200);
      expect(getDeviceDetailsById.calledOnce).to.be.true;
    });

    it("still rejects a malformed id with 400", async () => {
      const app = buildApp();
      const res = await request(app).get(`${BASE}/not-an-id?tenant=airqo`);
      expect(res.status).to.equal(400);
      expect(getDeviceDetailsById.called).to.be.false;
    });
  });
});
