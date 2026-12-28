require("module-alias/register");
const { expect } = require("chai");

const TENANT = "airqo";

describe("scheduled job lock (in-memory MongoDB)", function () {
  this.timeout(30000);
  let CronLock, locks, acquireCronLock;

  const tenPodsAsk = async (jobName) => {
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => acquireCronLock(TENANT, jobName)),
    );
    return answers.filter(Boolean).length;
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    CronLock = require("@models/CronLock")(TENANT);
    await CronLock.init().catch(() => {});
    locks = CronLock.collection;
    ({ acquireCronLock } = require("@utils/common/cron-lock.util"));
  });

  // Leaves the collection as other test files expect it.
  after(async () => {
    await locks.deleteMany({});
    await CronLock.ensureIndexes();
  });

  it("lets one pod run a job when a database has no unique index", async () => {
    await locks.dropIndexes();
    expect(await tenPodsAsk("no-index")).to.equal(1);
  });

  it("lets one pod run a job when a database still has the older index", async () => {
    await locks.deleteMany({});
    await locks.createIndex({ lockKey: 1 }, { unique: true });
    expect(await tenPodsAsk("old-index-a")).to.equal(1);
    expect(await tenPodsAsk("old-index-b")).to.equal(1);
  });
});
