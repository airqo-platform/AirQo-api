require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const mongoose = require("mongoose");

const TENANT = "airqo";
const testUserPassword = () =>
  `Aa1!${require("crypto").randomBytes(9).toString("base64url")}`;

describe("sign-up keeps privileged fields server-set (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, GroupModel, GuestUserModel, userUtil, guestUserUtil;
  let runId = 0;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    GroupModel = require("@models/Group");
    GuestUserModel = require("@models/GuestUser");
    userUtil = require("@utils/user.util");
    guestUserUtil = require("@utils/guest-user.util");
  });

  beforeEach(() => {
    runId += 1;
    const mailer = require("@utils/common/mailer.util");
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") {
        sinon.stub(mailer, name).resolves({ success: true, status: 200 });
      }
    }
  });

  afterEach(() => sinon.restore());

  const uniqueEmail = (label) =>
    `${label}.${runId}.${Date.now()}@example.com`;

  // What an attacker would add to an otherwise normal sign-up body.
  const privileged = () => ({
    verified: true,
    analyticsVersion: 99,
    privilege: "super",
    isActive: true,
    group_roles: [
      { group: new mongoose.Types.ObjectId(), userType: "super_admin" },
    ],
    permissions: [new mongoose.Types.ObjectId()],
    subscriptionTier: "Premium",
    google_id: "victim-google-id",
    hasSetPassword: false,
    sessionsRevokedAt: new Date(0),
  });

  const expectNoPrivilegedFields = (user) => {
    expect(user.verified, "verified").to.not.equal(true);
    expect(user.privilege, "privilege").to.not.equal("super");
    expect(user.isActive, "isActive").to.not.equal(true);
    expect(
      (user.group_roles || []).some((gr) => gr.userType === "super_admin"),
      "injected group role"
    ).to.be.false;
    expect(user.subscriptionTier, "subscriptionTier").to.not.equal("Premium");
    expect(user.google_id, "google_id").to.not.equal("victim-google-id");
  };

  const signupRequest = (body, extra = {}) => ({
    body,
    query: { tenant: TENANT },
    params: {},
    headers: {},
    ...extra,
  });

  it("create (Nexus sign-up) saves profile fields and ignores privileged ones", async () => {
    const email = uniqueEmail("create");
    const injectedPermission = new mongoose.Types.ObjectId();

    const result = await userUtil.create(
      signupRequest({
        firstName: "Nora",
        lastName: "Nexus",
        email,
        password: testUserPassword(),
        category: "individual",
        country: "Uganda",
        jobTitle: "Analyst",
        ...privileged(),
        permissions: [injectedPermission],
      }),
      sinon.spy()
    );

    expect(result.success).to.be.true;
    const user = await UserModel(TENANT).findOne({ email }).lean();
    expectNoPrivilegedFields(user);
    expect(user.analyticsVersion).to.equal(3);
    expect(user.firstName).to.equal("Nora");
    expect(user.category).to.equal("individual");
    expect(user.country).to.equal("Uganda");
    expect(user.jobTitle).to.equal("Analyst");
    expect((user.permissions || []).map(String)).to.not.include(String(injectedPermission));
  });

  it("registerMobileUser (mobile sign-up) saves profile fields and ignores privileged ones", async () => {
    const email = uniqueEmail("mobile");

    const result = await userUtil.registerMobileUser(
      signupRequest({
        firstName: "Moses",
        lastName: "Mobile",
        email,
        password: testUserPassword(),
        category: "individual",
        ...privileged(),
      }),
      sinon.spy()
    );

    expect(result.success).to.be.true;
    const user = await UserModel(TENANT).findOne({ email }).lean();
    expectNoPrivilegedFields(user);
    expect(user.analyticsVersion).to.equal(4);
    expect(user.firstName).to.equal("Moses");
  });

  it("registerViaOrgSlug saves profile fields and ignores privileged ones", async () => {
    const slug = `org-${runId}-${Date.now()}`;
    await GroupModel(TENANT).create({
      grp_title: `Org ${runId} ${Date.now()}`,
      grp_description: "Sign-up hardening test organisation",
      organization_slug: slug,
    });
    const email = uniqueEmail("orgslug");

    await userUtil.registerViaOrgSlug(
      signupRequest(
        {
          firstName: "Olive",
          lastName: "Org",
          email,
          password: testUserPassword(),
          ...privileged(),
        },
        { params: { org_slug: slug } }
      ),
      sinon.spy()
    );

    const user = await UserModel(TENANT).findOne({ email }).lean();
    expect(user, "user created").to.exist;
    expectNoPrivilegedFields(user);
    expect(user.firstName).to.equal("Olive");
    expect(user.analyticsVersion).to.equal(2);
  });

  it("register (/registerUser) ignores privilege from the body", async () => {
    const email = uniqueEmail("registeruser");

    await userUtil.register(
      signupRequest({
        firstName: "Reg",
        lastName: "User",
        email,
        privilege: "super",
      }),
      sinon.spy()
    );

    const user = await UserModel(TENANT).findOne({ email }).lean();
    expect(user, "user created").to.exist;
    expect(user.privilege).to.not.equal("super");
  });

  it("convertGuest saves profile fields and ignores privileged ones", async () => {
    const guestId = `guest-${runId}-${Date.now()}`;
    await GuestUserModel(TENANT).create({ guest_id: guestId });
    const email = uniqueEmail("guest");

    await guestUserUtil.convertGuest(
      signupRequest({
        guest_id: guestId,
        firstName: "Gina",
        lastName: "Guest",
        email,
        userName: email,
        password: testUserPassword(),
        ...privileged(),
      }),
      sinon.spy()
    );

    const user = await UserModel(TENANT).findOne({ email }).lean();
    expect(user, "user created").to.exist;
    expectNoPrivilegedFields(user);
    expect(user.firstName).to.equal("Gina");
    expect(user.analyticsVersion).to.equal(2);
  });
});
