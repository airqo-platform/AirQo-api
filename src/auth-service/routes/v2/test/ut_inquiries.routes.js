require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const express = require("express");
const request = require("supertest");
const proxyquire = require("proxyquire").noCallThru().noPreserveCache();

describe("Inquiry API Routes", () => {
  let app;
  let createInquiryController;

  beforeEach(() => {
    createInquiryController = {
      create: sinon.stub(),
      list: sinon.stub(),
      update: sinon.stub(),
      delete: sinon.stub(),
    };

    // Require the route AFTER stubs are in place so the router binds our stubs.
    // enhancedJWTAuth normally verifies a real signed JWT, which we don't have
    // in a unit test, so it's stubbed out entirely (GET/DELETE/PUT all require
    // it; only POST /register is public).
    const inquiryRoutes = proxyquire("../inquiries.routes", {
      "@controllers/inquiry.controller": createInquiryController,
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => next(),
      },
      // Covered by ut_admin-records-access.routes.js.
      "@middleware/adminAccess": {
        systemAdminOnly: (req, res, next) => next(),
      },
    });

    app = express();
    app.use(express.json());
    app.use("/", inquiryRoutes);
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("POST /register", () => {
    it("should create an inquiry and return status code 201", async () => {
      createInquiryController.create.callsFake((req, res) =>
        res.status(201).json({})
      );

      const response = await request(app).post("/register").send({}).expect(201);
      expect(response.body).to.be.an("object");
    });
  });

  describe("GET /", () => {
    it("should return a list of inquiries with status code 200", async () => {
      createInquiryController.list.callsFake((req, res) =>
        res.status(200).json([])
      );

      const response = await request(app).get("/").expect(200);
      expect(response.body).to.be.an("array");
    });
  });

  describe("DELETE /", () => {
    it("should delete an inquiry and return status code 200", async () => {
      createInquiryController.delete.callsFake((req, res) =>
        res.status(200).json({})
      );

      const response = await request(app).delete("/").query({ id: "valid_id" }).expect(200);
      expect(response.body).to.be.an("object");
    });
  });

  describe("PUT /", () => {
    it("should update an inquiry and return status code 200", async () => {
      createInquiryController.update.callsFake((req, res) =>
        res.status(200).json({})
      );

      const response = await request(app).put("/").query({ id: "valid_id" }).send({}).expect(200);
      expect(response.body).to.be.an("object");
    });
  });
});
