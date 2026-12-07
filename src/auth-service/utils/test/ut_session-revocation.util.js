require("module-alias/register");
const { expect } = require("chai");
const {
  isTokenRevoked,
  readFlag,
  revokedAtKeepingNewTokens,
} = require("@utils/session-revocation.util");

describe("session-revocation.util", () => {
  describe("isTokenRevoked", () => {
    const revokedAt = new Date("2026-12-08T10:00:00.500Z");
    const revokedSec = Math.floor(revokedAt.getTime() / 1000);

    it("never revokes tokens of users without sessionsRevokedAt", () => {
      expect(isTokenRevoked({ iat: 1 }, {})).to.be.false;
      expect(isTokenRevoked({ iat: 1 }, { sessionsRevokedAt: null })).to.be
        .false;
      expect(isTokenRevoked({ iat: 1 }, null)).to.be.false;
    });

    it("revokes tokens issued before the revocation", () => {
      expect(
        isTokenRevoked({ iat: revokedSec - 1 }, { sessionsRevokedAt: revokedAt }),
      ).to.be.true;
    });

    it("revokes tokens issued in the revocation's own second", () => {
      expect(
        isTokenRevoked({ iat: revokedSec }, { sessionsRevokedAt: revokedAt }),
      ).to.be.true;
    });

    it("keeps tokens issued in later seconds", () => {
      expect(
        isTokenRevoked({ iat: revokedSec + 1 }, { sessionsRevokedAt: revokedAt }),
      ).to.be.false;
    });

    it("keeps a replacement token issued right after a keep-session revoke", () => {
      const now = revokedAt.getTime();
      const stored = revokedAtKeepingNewTokens(now);
      const replacementIat = Math.floor(now / 1000);

      expect(
        isTokenRevoked({ iat: replacementIat }, { sessionsRevokedAt: stored }),
      ).to.be.false;
      // Anything from an earlier second is still revoked
      expect(
        isTokenRevoked({ iat: replacementIat - 1 }, { sessionsRevokedAt: stored }),
      ).to.be.true;
    });

    it("accepts a revocation time stored as a string", () => {
      expect(
        isTokenRevoked(
          { iat: revokedSec - 1 },
          { sessionsRevokedAt: revokedAt.toISOString() },
        ),
      ).to.be.true;
    });

    it("revokes a token without an issue time once sessions are revoked", () => {
      expect(isTokenRevoked({}, { sessionsRevokedAt: revokedAt })).to.be.true;
      expect(isTokenRevoked(null, { sessionsRevokedAt: revokedAt })).to.be.true;
    });

    it("ignores an unreadable revocation time", () => {
      expect(isTokenRevoked({ iat: 1 }, { sessionsRevokedAt: "not a date" })).to
        .be.false;
    });
  });

  describe("readFlag", () => {
    it("is true only for true or 'true'", () => {
      expect(readFlag(true)).to.be.true;
      expect(readFlag("true")).to.be.true;
      [false, "false", undefined, null, 1, "yes"].forEach((v) =>
        expect(readFlag(v)).to.be.false,
      );
    });
  });
});
