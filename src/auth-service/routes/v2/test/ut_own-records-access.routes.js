require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controllers, utils, access rules and database (in
// memory). Only sign-in is replaced.
describe("access to records kept per user", function () {
  this.timeout(30000);
  const models = {};
  const created = [];
  let api, caller, owner, member, admin, ids;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const addUser = (role, group = id()) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles: [{ group, role: role || id() }],
    });
  const send = (user, method, path, body) => {
    caller = user;
    const url = path.replace(/:(\w+)/g, (_, name) => ids[name]);
    return api[method](url).send(body);
  };
  const theme = {
    theme: {
      primaryColor: "#222222",
      mode: "dark",
      interfaceStyle: "default",
      contentLayout: "wide",
    },
  };
  const place = (name) => ({
    name,
    location: "Kampala",
    latitude: 1.1,
    longitude: 2.2,
    place_id: "place",
    firebase_user_id: "phone",
  });

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    [
      "User",
      "Role",
      "Group",
      "LocationHistory",
      "SearchHistory",
      "Favorite",
      "GuestUser",
      "Checklist",
      "Campaign",
      "Preference",
    ].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const app = express().use(express.json());
    [
      "location-history",
      "search-history",
      "favorites",
      "guests",
      "checklist",
      "campaign",
      "preferences",
    ].forEach((name) =>
      app.use(
        `/${name}`,
        proxyquire(`@routes/v2/${name}.routes`, {
          "@middleware/passport": {
            enhancedJWTAuth: (req, res, next) => {
              req.user = { _id: caller, email: `${caller}@example.com` };
              next();
            },
          },
        }),
      ),
    );
    app.use((error, req, res, next) =>
      res.status(error.statusCode || 500).json({ errors: error.errors }),
    );
    api = supertest(app);
  });

  beforeEach(async () => {
    const role = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [],
    });
    const group = await insert("Group", {
      grp_title: `${id()}`,
      organization_slug: `${id()}`,
    });
    owner = await addUser(null, group);
    member = await addUser(null, group);
    admin = await addUser(role);
    ids = {
      owner,
      group,
      location: await insert("LocationHistory", place("Location")),
      search: await insert("SearchHistory", place("Search")),
      favorite: await insert("Favorite", place("Favorite")),
      guest: await insert("GuestUser", { guest_id: `${id()}` }),
      campaign: await insert("Campaign", {
        title: "Campaign",
        description: "test",
        category: "environment",
        created_by: owner,
        target_amount: 10,
        current_amount: 0,
        currency: "USD",
        status: "active",
        start_date: new Date(Date.now() - 86400000),
        end_date: new Date(Date.now() + 86400000),
      }),
    };
    await insert("Checklist", {
      user_id: owner,
      items: [{ title: "first", status: "not started" }],
    });
  });

  afterEach(async () => {
    await Promise.all([
      ...created
        .splice(0)
        .map(([name, _id]) => models[name].collection.deleteOne({ _id })),
      models.Preference.deleteMany({ user_id: { $in: [owner, member] } }),
      models.Checklist.deleteMany({ user_id: { $in: [owner, member] } }),
    ]);
  });

  describe("saved places and guests", () => {
    [
      ["get", "/location-history"],
      ["get", "/location-history/:location"],
      ["put", "/location-history/:location", place("Changed")],
      ["delete", "/location-history/:location"],
      ["get", "/search-history"],
      ["get", "/search-history/:search"],
      ["put", "/search-history/:search", place("Changed")],
      ["delete", "/search-history/:search"],
      ["get", "/favorites"],
      ["get", "/favorites/:favorite"],
      ["put", "/favorites/:favorite", place("Changed")],
      ["delete", "/favorites/:favorite"],
      ["get", "/guests"],
      ["get", "/guests/:guest"],
      ["put", "/guests/:guest", { firstName: "Changed" }],
      ["delete", "/guests/:guest"],
    ].forEach(([method, path, body]) => {
      it(`${method.toUpperCase()} ${path} is for system administrators`, async () => {
        await send(member, method, path, body).expect(403);
        await send(admin, method, path, body).expect(200);
      });
    });

    ["location-history", "search-history", "favorites"].forEach((name) => {
      it(`GET /${name}/users/:firebase_user_id works as before`, async () => {
        await send(member, "get", `/${name}/users/phone`).expect(200);
      });
    });
  });

  describe("checklists, preferences and personal themes", () => {
    const items = [{ title: "first", status: "completed" }];
    [
      ["get", "/checklist/:owner"],
      ["get", "/checklist?user_id=:owner"],
      ["put", "/checklist/:owner", { items }],
      ["delete", "/checklist/:owner"],
      ["post", "/checklist/upsert", { items }],
      ["get", "/preferences/theme/user/:owner"],
      ["put", "/preferences/theme/user/:owner", theme],
      ["get", "/preferences/theme/user/:owner/group/:group"],
      ["put", "/preferences/theme/user/:owner/group/:group", theme],
      ["get", "/preferences/theme/effective/:owner"],
      ["get", "/preferences/:owner?group_id=:group"],
      ["get", "/preferences/recent/:owner"],
      ["get", "/preferences/all/:owner"],
    ].forEach(([method, path, body]) => {
      it(`${method.toUpperCase()} ${path} is for the user and system administrators`, async () => {
        const data = path.endsWith("upsert")
          ? { ...body, user_id: `${owner}` }
          : body;
        await send(member, method, path, data).expect(403);
      });

      ["admin", "owner"].forEach((name) => {
        it(`${method.toUpperCase()} ${path} works for the ${name}`, async () => {
          const user = name === "admin" ? admin : owner;
          const data = path.endsWith("upsert")
            ? { ...body, user_id: `${owner}` }
            : body;
          await send(user, method, path, data).expect(200);
        });
      });
    });

    it("lists the checklists of every user for system administrators only", async () => {
      await send(member, "get", "/checklist").expect(403);
      await send(admin, "get", "/checklist").expect(200);
    });

    it("does not accept a second user in the query or body", async () => {
      const body = { user_id: `${member}`, items };
      const path = "/checklist/upsert?user_id=:owner";
      await send(member, "post", path, body).expect(403);
    });

    it("does not accept an empty user_id next to another one", async () => {
      const path = "/checklist/upsert?user_id=";
      const body = { user_id: `${member}`, items };
      await send(member, "post", path, body).expect(403);
      await send(member, "get", "/checklist?user_id=").expect(403);
      expect(await models.Checklist.countDocuments({ user_id: owner })).to.equal(1);
    });

    it("changes only the checklist of the user in the body", async () => {
      const path = "/checklist/upsert?user_id=";
      const body = { user_id: `${member}`, items: [{ title: "second" }] };
      await send(admin, "post", path, body).expect(200);
      const other = await models.Checklist.findOne({ user_id: owner }).lean();
      expect(other.items[0].status).to.equal("not started");
      expect(await models.Checklist.countDocuments({ user_id: member })).to.equal(1);
    });

    it("still asks for a missing or empty user_id", async () => {
      const body = { user_id: "", items };
      await send(member, "post", "/checklist/upsert", body).expect(400);
      await send(member, "post", "/checklist/upsert", { items }).expect(400);
    });

    it("lets any member change the theme of their organization, as before", async () => {
      const path = "/preferences/theme/organization/group/:group";
      await send(member, "put", path, theme).expect(200);
    });
  });

  describe("campaigns", () => {
    [
      ["patch", "/campaign/:campaign/update", { title: "Changed" }],
      ["post", "/campaign/:campaign/updates", { title: "News", content: "Text" }],
      ["patch", "/campaign/:campaign/toggle-status"],
      ["delete", "/campaign/:campaign/delete"],
    ].forEach(([method, path, body]) => {
      it(`${method.toUpperCase()} ${path} is for the creator and system administrators`, async () => {
        await send(member, method, path, body).expect(403);
      });

      ["admin", "owner"].forEach((name) => {
        it(`${method.toUpperCase()} ${path} works for the ${name}`, async () => {
          const user = name === "admin" ? admin : owner;
          const status = path.endsWith("updates") ? 201 : 200;
          await send(user, method, path, body).expect(status);
        });
      });
    });

    it("leaves unknown ids to the route", async () => {
      await send(member, "delete", `/campaign/${id()}/delete`).expect(404);
    });

    it("can be viewed by every signed-in user", async () => {
      await send(member, "get", "/campaign/list").expect(200);
      await send(member, "get", "/campaign/:campaign").expect(200);
    });
  });
});
