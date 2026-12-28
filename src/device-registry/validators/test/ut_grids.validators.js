require("module-alias/register");
const { expect } = require("chai");
const { validationResult } = require("express-validator");
const gridsValidations = require("@validators/grids.validators");

describe("grids.validators: admin_level filter", () => {
  let rejections;
  const record = (reason) => rejections.push(reason);

  beforeEach(() => {
    rejections = [];
    process.on("unhandledRejection", record);
  });
  afterEach(() => process.removeListener("unhandledRejection", record));

  // Runs every validation chain of a route, then lets pending work finish.
  const run = async (validations, query) => {
    const req = { query, params: {}, body: {}, headers: {} };
    for (const chain of validations.flat(Infinity)) {
      if (typeof chain.run === "function") await chain.run(req);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { req, errors: validationResult(req).array() };
  };

  const cases = [
    ["an unknown level", "distrct", "distrct"],
    ["a list with an empty entry", "District,,Village", ["district", "", "village"]],
    ["a repeated parameter", ["district", ""], ["district", ""]],
    ["an object", { a: "b" }, { a: "b" }],
  ];
  for (const [name, value, expected] of cases) {
    it(`accepts ${name}`, async () => {
      for (const route of ["listGrids", "listGridSummary"]) {
        const { req, errors } = await run(gridsValidations[route], {
          admin_level: value,
        });
        expect(errors).to.deep.equal([]);
        expect(req.query.admin_level).to.deep.equal(expected);
      }
      expect(rejections).to.deep.equal([]);
    });
  }

  it("still refuses an empty value", async () => {
    const { errors } = await run(gridsValidations.listGridSummary, {
      admin_level: "",
    });
    expect(errors.map((e) => e.msg)).to.include(
      "admin_level is empty, should not be if provided in request",
    );
  });
});
