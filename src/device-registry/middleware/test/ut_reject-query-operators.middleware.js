require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const request = require("supertest");
const {
  rejectQueryOperators,
  findOperatorField,
} = require("@middleware/reject-query-operators.middleware");

describe("Middleware: reject-query-operators", () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use("/raw", express.raw({ type: "*/*" }));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(rejectQueryOperators);
    app.use((req, res) => res.sendStatus(200));
    app.use((err, req, res, next) =>
      res
        .status(err.statusCode)
        .json({ success: false, message: err.message, errors: err.errors }),
    );
  });

  it("rejects an operator in the query string", async () => {
    const res = await request(app).get("/any?token[$ne]=x");
    expect(res.status).to.equal(400);
    expect(res.body).to.deep.equal({
      success: false,
      message: "bad request errors",
      errors: [
        {
          param: "token",
          message: "the token must not contain query operators",
          location: "query",
        },
      ],
    });
  });

  it("rejects an operator in a JSON body", async () => {
    const res = await request(app)
      .post("/any")
      .send({ email: { $regex: ".*" } });
    expect(res.status).to.equal(400);
    expect(res.body.errors[0]).to.include({ param: "email", location: "body" });
  });

  it("rejects an operator in a form body", async () => {
    const res = await request(app).post("/any").type("form").send("id[$gt]=");
    expect(res.status).to.equal(400);
  });

  it("rejects operators that are nested, in arrays or at the top level", () => {
    expect(findOperatorField({ user: { email: { $ne: "" } } })).to.equal(
      "user",
    );
    expect(findOperatorField({ ids: ["a", { $gt: "" }] })).to.equal("ids");
    expect(findOperatorField({ $or: [{ a: 1 }] })).to.equal("$or");
    expect(findOperatorField({ $set: { verified: true } })).to.equal("$set");
  });

  it("accepts ordinary values, including text that contains $", async () => {
    const res = await request(app)
      .post("/any?search=$ne&ids=a,b&filter[name]=x")
      .send({
        note: "$ne costs 5$",
        theme: { $schema: "https://example.com", colours: ["#fff", null] },
        "price$": 5,
        nothing: null,
      });
    expect(res.status).to.equal(200);
  });

  it("leaves raw webhook bodies alone", async () => {
    const res = await request(app)
      .post("/raw")
      .type("application/json")
      .send('{"a":{"$ne":1}}');
    expect(res.status).to.equal(200);
  });

  it("handles missing and very deeply nested input", () => {
    expect(findOperatorField(undefined)).to.equal(null);
    let deep = { value: "x" };
    for (let i = 0; i < 100000; i++) deep = { deep };
    expect(findOperatorField({ deep })).to.equal(null);
  });
});
