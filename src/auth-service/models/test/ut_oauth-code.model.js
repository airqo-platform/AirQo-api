require("module-alias/register");
const { expect } = require("chai");
const crypto = require("crypto");
const OAuthCodeModel = require("@models/OAuthCode");

describe("OAuthCode model", () => {
  const tenant = "airqo";
  const userId = "5f8d0d55b54764421b7156c1";

  afterEach(async () => {
    await OAuthCodeModel(tenant).deleteMany({});
  });

  it("issues a base64url code and stores only its hash", async () => {
    const code = await OAuthCodeModel(tenant).issue({ token: "jwt-abc", userId, provider: "google" });
    expect(code).to.match(/^[A-Za-z0-9_-]{43}$/);
    const docs = await OAuthCodeModel(tenant).find({}).lean();
    expect(docs).to.have.length(1);
    expect(docs[0].code_hash).to.equal(OAuthCodeModel.hashCode(code));
    expect(JSON.stringify(docs[0])).to.not.include(code);
    expect(docs[0].expires_at.getTime()).to.be.greaterThan(Date.now());
  });

  it("exchanges a code exactly once", async () => {
    const code = await OAuthCodeModel(tenant).issue({ token: "jwt-abc", userId });
    const first = await OAuthCodeModel(tenant).consume({ code });
    expect(first).to.include({ success: true, token: "jwt-abc" });
    const second = await OAuthCodeModel(tenant).consume({ code });
    expect(second).to.deep.equal({ success: false, reason: "invalid_code" });
  });

  it("rejects unknown, empty and expired codes", async () => {
    expect(await OAuthCodeModel(tenant).consume({ code: "nope-nope-nope-nope-nope" })).to.include({ success: false });
    expect(await OAuthCodeModel(tenant).consume({})).to.include({ success: false });

    const code = await OAuthCodeModel(tenant).issue({ token: "jwt-abc", userId });
    await OAuthCodeModel(tenant).updateOne(
      { code_hash: OAuthCodeModel.hashCode(code) },
      { $set: { expires_at: new Date(Date.now() - 1000) } },
    );
    expect(await OAuthCodeModel(tenant).consume({ code })).to.include({ success: false, reason: "invalid_code" });
  });

  describe("PKCE (S256)", () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");

    it("accepts the matching code_verifier", async () => {
      const code = await OAuthCodeModel(tenant).issue({ token: "jwt-pkce", userId, codeChallenge: challenge });
      const result = await OAuthCodeModel(tenant).consume({ code, codeVerifier: verifier });
      expect(result).to.include({ success: true, token: "jwt-pkce" });
    });

    it("rejects a missing or wrong verifier and burns the code", async () => {
      const code = await OAuthCodeModel(tenant).issue({ token: "jwt-pkce", userId, codeChallenge: challenge });
      expect(await OAuthCodeModel(tenant).consume({ code })).to.deep.equal({ success: false, reason: "invalid_verifier" });
      // The code is consumed even on a failed verifier, so the right one no longer works.
      expect(await OAuthCodeModel(tenant).consume({ code, codeVerifier: verifier })).to.include({ success: false, reason: "invalid_code" });

      const code2 = await OAuthCodeModel(tenant).issue({ token: "jwt-pkce", userId, codeChallenge: challenge });
      expect(await OAuthCodeModel(tenant).consume({ code: code2, codeVerifier: "x".repeat(43) })).to.deep.equal({ success: false, reason: "invalid_verifier" });
    });
  });
});
