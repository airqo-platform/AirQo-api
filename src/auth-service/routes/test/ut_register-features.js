require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const registerFeatures = require("@routes/register-features");

const routesOf = (router) => router.stack.filter((layer) => layer.route);

describe("register-features", () => {
  it("registers every feature on the one router, in order, and names its folder", () => {
    const router = express.Router();
    registerFeatures(router, {
      first: (r) => {
        r.get("/a", () => {});
        r.post("/b", () => {});
      },
      second: (r) => r.get("/:id", () => {}),
    });
    expect(routesOf(router).map((l) => [l.route.path, l.docsFolder])).to.deep.equal([
      ["/a", "first"],
      ["/b", "first"],
      ["/:id", "second"],
    ]);
  });

  for (const version of ["v2", "v3"]) {
    describe(`${version} users routes`, () => {
      const routes = routesOf(require(`@routes/${version}/users.routes`));

      it("all belong to a feature", () => {
        expect(routes).to.not.be.empty;
        expect(routes.filter((l) => !l.docsFolder)).to.be.empty;
      });

      it("are all reachable: none is caught by one registered before it", () => {
        const caught = [];
        for (const layer of routes) {
          const [method] = Object.keys(layer.route.methods);
          const address = layer.route.path.replace(/:\w+\??/g, "x");
          const answers = routes.find(
            (l) => l.route.methods[method] && l.regexp.test(address),
          );
          if (answers !== layer) {
            caught.push(`${method} ${layer.route.path} by ${answers.route.path}`);
          }
        }
        expect(caught).to.deep.equal([]);
      });
    });
  }
});
