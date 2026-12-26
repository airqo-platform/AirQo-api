/**
 * log4js appender in front of the Slack one. Every Slack-bound log line passes
 * through here, so no alert is posted repeatedly:
 *  - the first occurrence of an alert is posted straight away;
 *  - repeats are only counted, and reported once a week by
 *    bin/jobs/weekly-slack-summary-job.js;
 *  - at most MAX_POSTS_PER_HOUR different alerts are posted per pod and hour,
 *    so an outage that breaks many things at once can't flood the channel.
 *    The rest are counted too. Business alerts have an allowance of their own,
 *    so ordinary errors can't crowd out a payment failure.
 *
 * Log files are unaffected: they still get every line. API tokens and JWTs are
 * masked. Never uses a logger itself, which would feed back into this appender.
 */
const crypto = require("crypto");
const { format } = require("util");
const slackAppender = require("@log4js-node/slack");

const FLUSH_INTERVAL_MS = 60 * 1000;
const MAX_POSTS_PER_HOUR = 10;
const MAX_KNOWN = 2000;
const HOUR_MS = 60 * 60 * 1000;
// Shorter than the tally's ten-day expiry, so a pod asks the database again
// before the alert is forgotten there.
const KNOWN_FOR_MS = 7 * 24 * HOUR_MS;

// Business alerts: each transaction or token is a matter of its own, so only
// identical messages count as repeats.
const EXACT_CATEGORIES = new Set(["ops-alerts", "token-security-audit"]);
const SUMMARY_CATEGORY = "weekly-slack-summary";
const SHUTDOWN_FLUSH_MS = 3000;

const maskSecrets = (text) =>
  text
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[JWT]")
    .replace(/\b(?=[A-Z0-9]*[A-Z])[A-Z0-9]{12}([A-Z0-9]{4})\b/g, "...$1");

// Removes what varies between occurrences of the same problem.
const normalise = (text) =>
  text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>")
    .replace(/\b(?=[\w-]*\d)[\w-]{12,}\b/g, "<id>")
    .replace(/\d+/g, "#")
    .slice(0, 200);

const alertKey = ({ category, level, text }) =>
  crypto
    .createHash("sha256")
    .update(
      `${category}|${level}|${EXACT_CATEGORIES.has(category) ? text : normalise(text)}`,
    )
    .digest("hex");

// Loaded on first use: the database module loads after the log configuration.
const defaultModel = () => require("@models/SlackAlertTally")("airqo");

const createGate = ({ post, getModel = defaultModel, now = Date.now }) => {
  const known = new Map(); // key -> last seen, for alerts already handled here
  let pending = new Map(); // key -> { alert, count } not yet saved
  const recentPosts = { exact: [], ordinary: [] };

  const count = (key, alert, by = 1) => {
    const entry = pending.get(key) || { alert, count: 0 };
    entry.count += by;
    pending.set(key, entry);
  };

  const fields = (alert) => ({
    level: alert.level,
    category: alert.category,
    sample: alert.text.slice(0, 300),
    first_at: new Date(alert.at),
  });

  // True for the first pod to report this alert. If the database can't say,
  // the alert is posted: a repeat per pod is better than losing it.
  const claim = async (key, alert) => {
    try {
      const existing = await getModel().findOneAndUpdate(
        { key },
        { $setOnInsert: fields(alert), $max: { last_at: new Date(alert.at) } },
        { upsert: true },
      );
      return !existing;
    } catch (error) {
      return error.code !== 11000;
    }
  };

  const handle = async (event) => {
    if (event.categoryName === SUMMARY_CATEGORY) return post(event);
    const at = now();
    const alert = {
      at,
      level: String(event.level),
      category: event.categoryName,
      text: maskSecrets(format(...event.data)),
    };
    const key = alertKey(alert);
    const lastSeen = known.get(key);
    known.delete(key);
    known.set(key, at);
    if (known.size > MAX_KNOWN) known.delete(known.keys().next().value);
    if (lastSeen !== undefined && at - lastSeen < KNOWN_FOR_MS) {
      return count(key, alert);
    }

    if (!(await claim(key, alert))) return count(key, alert);
    const group = EXACT_CATEGORIES.has(alert.category) ? "exact" : "ordinary";
    recentPosts[group] = recentPosts[group].filter((t) => at - t < HOUR_MS);
    if (recentPosts[group].length >= MAX_POSTS_PER_HOUR) {
      return count(key, alert);
    }
    recentPosts[group].push(at);
    post(
      Object.assign(Object.create(Object.getPrototypeOf(event)), event, {
        data: [alert.text],
      }),
    );
  };

  const flush = async () => {
    if (pending.size === 0) return;
    const batch = pending;
    pending = new Map();
    try {
      await getModel().bulkWrite(
        [...batch].map(([key, entry]) => ({
          updateOne: {
            filter: { key },
            update: {
              $inc: { suppressed: entry.count },
              $max: { last_at: new Date(entry.alert.at) },
              $setOnInsert: fields(entry.alert),
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    } catch (error) {
      // Kept for the next flush; the number of keys is bounded.
      for (const [key, entry] of batch) {
        if (pending.has(key) || pending.size < MAX_KNOWN) count(key, entry.alert, entry.count);
      }
    }
  };

  return { handle, flush };
};

const configure = (config, layouts) => {
  const gate = createGate({ post: slackAppender.configure(config, layouts) });
  const timer = setInterval(gate.flush, FLUSH_INTERVAL_MS);
  timer.unref();

  const appender = (event) => {
    gate.handle(event).catch((error) =>
      console.error(`Slack alert gate failed: ${error.message}`),
    );
  };
  appender.shutdown = (done) => {
    clearInterval(timer);
    // An unreachable database must not hold up the shutdown.
    Promise.race([
      gate.flush(),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_MS).unref()),
    ]).then(() => done(), () => done());
  };
  return appender;
};

module.exports = { configure, createGate, maskSecrets, alertKey };
