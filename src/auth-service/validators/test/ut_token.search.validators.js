require("module-alias/register");
const { expect } = require("chai");
const httpStatus = require("http-status");
const { searchTokens } = require("@validators/token.validators");

// Runs the express-validator chain (all but the final `validate`) and then
// `validate` itself, returning whatever `validate` passed to next().
const run = async (query) => {
  const req = { query: { ...query }, body: {}, params: {}, headers: {} };
  const chain = searchTokens.slice(0, -1);
  const validate = searchTokens[searchTokens.length - 1];
  for (const mw of chain) {
    await mw.run(req);
  }
  let nextArg = "not-called";
  validate(req, {}, (arg) => {
    nextArg = arg;
  });
  return { err: nextArg, req };
};

describe("searchTokens validator", () => {
  it("rejects a request with no search filters", async () => {
    const { err } = await run({});
    expect(err).to.be.an("error");
    expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    expect(JSON.stringify(err.errors)).to.contain("provide at least one of");
  });

  it("rejects filters that are only whitespace", async () => {
    const { err } = await run({ name: "   " });
    expect(err).to.be.an("error");
  });

  it("accepts a name containing spaces and trims it", async () => {
    const { err, req } = await run({ name: "  OpenAQ EPIC  " });
    expect(err).to.equal(undefined);
    expect(req.query.name).to.equal("OpenAQ EPIC");
  });

  it("rejects a one-character search", async () => {
    const { err } = await run({ search: "a" });
    expect(err).to.be.an("error");
  });

  it("rejects a search longer than 100 characters", async () => {
    const { err } = await run({ search: "x".repeat(101) });
    expect(err).to.be.an("error");
  });

  it("accepts a valid search", async () => {
    const { err } = await run({ search: "openaq" });
    expect(err).to.equal(undefined);
  });

  it("rejects a non-alphanumeric token_suffix", async () => {
    const { err } = await run({ token_suffix: "RP.*" });
    expect(err).to.be.an("error");
  });

  it("rejects a token_suffix shorter than 4 characters", async () => {
    const { err } = await run({ token_suffix: "RPF" });
    expect(err).to.be.an("error");
  });

  it("accepts a 4-character token_suffix", async () => {
    const { err } = await run({ token_suffix: "RPFN" });
    expect(err).to.equal(undefined);
  });

  it("rejects an invalid owner_email", async () => {
    const { err } = await run({ owner_email: "not-an-email" });
    expect(err).to.be.an("error");
  });

  it("rejects an invalid client_id", async () => {
    const { err } = await run({ client_id: "123" });
    expect(err).to.be.an("error");
  });

  it("rejects an array value (repeated query param)", async () => {
    const { err } = await run({ search: ["openaq", "epic"] });
    expect(err).to.be.an("error");
  });

  it("accepts a valid owner_email and client_id together", async () => {
    const { err } = await run({
      owner_email: "russ@openaq.org",
      client_id: "507f1f77bcf86cd799439011",
    });
    expect(err).to.equal(undefined);
  });
});
