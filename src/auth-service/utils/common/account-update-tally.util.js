const moment = require("moment-timezone");
const SignupTallyModel = require("@models/SignupTally");
const { recordSignupEvent } = require("@utils/common/signup-tally.util");

const TENANT = "airqo";
const DAYS = 7;
const PREFIX = "account_update_";

// Adds one to today's count for "no_token" or "other_account". Never throws.
const recordAccountUpdate = (event, detail) =>
  recordSignupEvent(`${PREFIX}${event}`, detail);

// The last seven full days (UTC) as lines for the weekly Slack summary, or ""
// if there is nothing to report.
const summariseAccountUpdates = async (tenant = TENANT) => {
  const today = moment.utc().startOf("day");
  const rows = await SignupTallyModel(tenant).aggregate([
    {
      $match: {
        day: {
          $gte: today.clone().subtract(DAYS, "days").toDate(),
          $lt: today.toDate(),
        },
        event: { $in: [`${PREFIX}no_token`, `${PREFIX}other_account`] },
      },
    },
    {
      $group: {
        _id: { event: "$event", detail: "$detail" },
        count: { $sum: "$count" },
      },
    },
    { $sort: { count: -1, _id: 1 } },
  ]);
  if (rows.length === 0) return "";

  const describe = (event) => {
    const of = rows.filter((row) => row._id.event === `${PREFIX}${event}`);
    const total = of.reduce((sum, row) => sum + row.count, 0);
    const apps = of.map((row) => `${row._id.detail}: ${row.count}`).join("; ");
    return apps ? `${total} (${apps})` : `${total}`;
  };
  return [
    `Profile and preference updates in the last ${DAYS} days`,
    `• Sent without a user's token: ${describe("no_token")}`,
    `• Refused, for someone else's account: ${describe("other_account")}`,
  ].join("\n");
};

module.exports = { recordAccountUpdate, summariseAccountUpdates };
