require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const mongoose = require("mongoose");

const TENANT = "airqo";
const id = () => new mongoose.Types.ObjectId();

describe("unique indexes (in-memory MongoDB)", function () {
  this.timeout(30000);
  let Role, SurveyResponse;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    Role = require("@models/Role")(TENANT);
    SurveyResponse = require("@models/SurveyResponse")(TENANT);
    await Promise.all([Role.init(), SurveyResponse.init()]);
  });

  afterEach(() => sinon.restore());

  describe("Role", () => {
    const role = (group_id, role_name, role_code) =>
      Role.register({ group_id, role_name, ...(role_code && { role_code }) });

    it("refuses a repeated name or code in the same group", async () => {
      const group = id();
      expect((await role(group, "A_EDITOR", "A_1")).success).to.equal(true);

      const sameName = await role(group, "A_EDITOR", "A_2");
      expect(sameName.status).to.equal(409);
      expect(sameName.errors).to.have.property("role_name");

      const sameCode = await role(group, "A_VIEWER", "A_1");
      expect(sameCode.status).to.equal(409);
      expect(sameCode.errors).to.have.property("role_code");
    });

    it("allows the same name and code in another group", async () => {
      expect((await role(id(), "SHARED", "SHARED")).success).to.equal(true);
      expect((await role(id(), "SHARED", "SHARED")).success).to.equal(true);
    });

    it("still allows several roles without a code in one group", async () => {
      const group = id();
      expect((await role(group, "NO_CODE_1")).success).to.equal(true);
      expect((await role(group, "NO_CODE_2")).success).to.equal(true);
    });

    it("gives every caller the same manager role when they arrive together", async () => {
      const Group = require("@models/Group")(TENANT);
      const groupUtil = require("@utils/group.util");
      const rolePermissions = require("@utils/role-permissions.util");
      sinon.stub(rolePermissions, "syncGroupManagerRolePermissions").resolves();
      const _id = id();
      await Group.collection.insertOne({ _id, grp_title: `Race ${_id}` });

      const roles = await Promise.all(
        [1, 2, 3, 4].map(() => groupUtil.ensureGroupManagerRole(_id, TENANT)),
      );

      expect(new Set(roles.map((found) => String(found._id))).size).to.equal(1);
      expect(await Role.countDocuments({ group_id: _id })).to.equal(1);
    });

    it("still creates the manager role when another role has its code", async () => {
      const Group = require("@models/Group")(TENANT);
      const groupUtil = require("@utils/group.util");
      const rolePermissions = require("@utils/role-permissions.util");
      sinon.stub(rolePermissions, "syncGroupManagerRolePermissions").resolves();
      const _id = id();
      await Group.collection.insertOne({ _id, grp_title: "Taken" });
      await role(_id, "TAKEN_EDITOR", "TAKEN_GROUP_MANAGER");

      // Together, so that they also compete for the spare code.
      const [created, ...others] = await Promise.all(
        [1, 2, 3, 4].map(() => groupUtil.ensureGroupManagerRole(_id, TENANT)),
      );
      others.forEach((other) =>
        expect(String(other._id)).to.equal(String(created._id)),
      );
      expect(await Role.countDocuments({ group_id: _id })).to.equal(2);
      expect(created.role_name).to.equal("TAKEN_GROUP_MANAGER");
      expect(created.role_code).to.match(/^TAKEN_GROUP_MANAGER_\d+$/);

      const again = await groupUtil.ensureGroupManagerRole(_id, TENANT);
      expect(String(again._id)).to.equal(String(created._id));
    });
  });

  describe("SurveyResponse", () => {
    const respond = (surveyId, fields) =>
      SurveyResponse.register({
        surveyId,
        userId: id(),
        answers: [{ questionId: "q1", answer: "yes" }],
        ...fields,
      });

    it("refuses a second guest response from the same device", async () => {
      const survey = id();
      const guest = { isGuest: true, deviceId: "device-0001" };
      expect((await respond(survey, guest)).success).to.equal(true);

      const logged = [];
      ["log", "error", "warn", "info"].forEach((level) =>
        sinon.stub(console, level).callsFake((...args) => logged.push(args)),
      );
      const write = sinon
        .stub(process.stdout, "write")
        .callsFake((text) => logged.push(text));
      const second = await respond(survey, guest);
      write.restore();
      ["log", "error", "warn", "info"].forEach((level) =>
        console[level].restore(),
      );
      expect(require("util").inspect(logged, { depth: 9 })).to.not.include(
        guest.deviceId,
      );
      expect(second.status).to.equal(409);
      expect(second.message).to.equal(
        "You have already submitted a response to this survey",
      );
      expect((await respond(id(), guest)).success).to.equal(true);
    });

    it("still allows guests without a device id, and signed-in users", async () => {
      const survey = id();
      for (const fields of [
        { isGuest: true },
        { isGuest: true },
        { isGuest: true, deviceId: "" },
        { isGuest: true, deviceId: "" },
        { isGuest: false },
        { isGuest: false },
      ]) {
        expect((await respond(survey, fields)).success).to.equal(true);
      }
    });
  });

  it("logs an index that cannot be created, without the values", async () => {
    // Not getModelByTenant: other test files replace it for the whole run.
    const { getTenantDB } = require("@config/database");
    const schema = new mongoose.Schema({ code: String }, { autoIndex: false });
    schema.index({ code: 1 }, { unique: true });
    const warn = sinon.stub(console, "warn");
    const name = `index_check_${id()}`;
    const Model = getTenantDB(TENANT, name, schema).model(name);
    await Model.collection.insertMany([{ code: "private" }, { code: "private" }]);

    await Model.ensureIndexes().catch(() => {});

    const logged = warn.args.map(([text]) => text).join("\n");
    expect(logged).to.include("Index not created for index_check_");
    expect(logged).to.not.include("private");
  });
});
