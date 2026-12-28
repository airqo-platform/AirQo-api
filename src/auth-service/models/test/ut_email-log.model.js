require("module-alias/register");
const { expect } = require("chai");

const NINETY_DAYS = 60 * 60 * 24 * 90;

describe("EmailLog clean-up index (in-memory MongoDB)", function () {
  this.timeout(30000);

  it("is created when the older plain index already exists", async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const EmailLogModel = require("@models/EmailLog")("airqo");
    await EmailLogModel.init();
    // A database that was set up before this change.
    await EmailLogModel.collection.dropIndexes();
    await EmailLogModel.collection.createIndex(
      { lastSentAt: 1 },
      { background: true },
    );

    await EmailLogModel.ensureIndexes();

    const indexes = await EmailLogModel.collection.indexes();
    const cleanUp = indexes.find(
      (index) => index.expireAfterSeconds !== undefined,
    );
    expect(cleanUp).to.include({ expireAfterSeconds: NINETY_DAYS });
    expect(Object.keys(cleanUp.key)).to.deep.equal(["lastSentAt"]);
    expect(await EmailLogModel.verifyIndexes()).to.equal(true);
  });

  it("keeps records for at least the longest reminder cooldown", () => {
    const key = "BYPASS_EXPIRY_REMINDER_LEAD_DAYS";
    const previous = process.env[key];
    const read = (value) => {
      process.env[key] = value;
      return require("rewire")("@config/constants")[key];
    };
    try {
      expect(read("120")).to.equal(90);
      expect(read("30")).to.equal(30);
      expect(read("")).to.equal(3);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
});
