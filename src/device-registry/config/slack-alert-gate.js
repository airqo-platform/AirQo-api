/**
 * log4js appender in front of the Slack one. Every Slack-bound log line passes
 * through here, so no alert is posted repeatedly:
 *  - the first occurrence of an alert is posted straight away;
 *  - repeats are only counted, and reported once a week by
 *    bin/jobs/weekly-slack-summary-job.js;
 *  - at most MAX_POSTS_PER_HOUR different alerts are posted per pod and hour,
 *    so an outage that breaks many things at once can't flood the channel.
 *    The rest are counted too, and can be posted later if they happen again.
 * What counts as the same alert is worked out from its text, unless the logger
 * has an `alertKey` in its context, which then identifies it.
 * A crash reported by several handlers counts as one alert, and separate "stack
 * trace" lines are left to the log files.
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

// The server, the database module and several jobs each report the same crash
// in their own words; only the reason is common to them.
const CRASH =
  /(?:uncaught exception[^:]*:|there was an uncaught error|unhandled rejection[\s\S]*reason:)\s*([^\n]*)/i;
const STACK_ONLY = /^\W*stack(?: ?trace)?:/i;

const alertKey = ({ category, level, text, explicitKey }) => {
  const crash = text.match(CRASH);
  const matter = explicitKey
    ? `key|${explicitKey}`
    : crash
    ? `crash|${normalise(crash[1].replace(/^\w*Error:\s*/, ""))}`
    : `${category}|${level}|${normalise(text)}`;
  return crypto.createHash("sha256").update(matter).digest("hex");
};

// True if every failed write was only a duplicate key: another pod had already
// created the document.
const onlyDuplicates = (error) => {
  const failed = [].concat(error.writeErrors || []);
  return failed.length > 0
    ? failed.every((e) => e.code === 11000)
    : error.code === 11000;
};

// Loaded on first use: the database module loads after the log configuration.
const defaultModel = () => require("@models/SlackAlertTally")("airqo");

const createGate = ({ post, getModel = defaultModel, now = Date.now }) => {
  const known = new Map(); // key -> last seen, for alerts already handled here
  let pending = new Map(); // key -> { alert, count } not yet saved
  let batch = null; // { id, entries } being saved, kept until that succeeds
  let saving = null;
  const active = new Set(); // alerts still being handled
  let recentPosts = []; // times of the posts in the last hour

  const count = (key, alert) => {
    // Bounded while the database is unreachable.
    if (!pending.has(key) && pending.size >= MAX_KNOWN) return;
    const entry = pending.get(key) || { alert, count: 0 };
    entry.alert = alert;
    entry.count += 1;
    pending.set(key, entry);
  };

  const fields = (alert) => ({
    level: alert.level,
    category: alert.category,
    first_at: new Date(alert.at),
  });

  // The latest wording, so that the weekly summary shows current figures.
  const sample = (alert) => alert.text.trim().slice(0, 300);

  // True for the first pod to report this alert. If the database can't say,
  // the alert is posted: a repeat per pod is better than losing it.
  const claim = async (key, alert) => {
    try {
      // Once posted, the filter no longer matches and the insert is refused.
      await getModel().updateOne(
        { key, posted_at: { $exists: false } },
        {
          $set: { posted_at: new Date(alert.at), sample: sample(alert) },
          $setOnInsert: fields(alert),
          $max: { last_at: new Date(alert.at) },
        },
        { upsert: true },
      );
      return true;
    } catch (error) {
      return error.code !== 11000;
    }
  };

  const decide = async (event) => {
    const at = now();
    const alert = {
      at,
      level: String(event.level),
      category: event.categoryName,
      explicitKey: event.context && event.context.alertKey,
      text: maskSecrets(format(...event.data)),
    };
    if (STACK_ONLY.test(alert.text)) return;
    const key = alertKey(alert);
    const lastSeen = known.get(key);
    known.delete(key);
    known.set(key, at);
    if (known.size > MAX_KNOWN) known.delete(known.keys().next().value);
    if (lastSeen !== undefined && at - lastSeen < KNOWN_FOR_MS) {
      return count(key, alert);
    }

    // The allowance is checked before claiming, so an alert that doesn't fit
    // isn't marked as posted and gets another chance when it happens again.
    recentPosts = recentPosts.filter((t) => at - t < HOUR_MS);
    if (recentPosts.length >= MAX_POSTS_PER_HOUR) {
      known.delete(key);
      return count(key, alert);
    }
    recentPosts.push(at);
    if (!(await claim(key, alert))) {
      const index = recentPosts.indexOf(at);
      if (index !== -1) recentPosts.splice(index, 1);
      return count(key, alert);
    }
    post(
      Object.assign(Object.create(Object.getPrototypeOf(event)), event, {
        data: [alert.text],
      }),
    );
  };

  const handle = (event) => {
    const handling = decide(event).finally(() => active.delete(handling));
    active.add(handling);
    return handling;
  };

  // A batch that fails is retried whole. Its ID is stored with the counts, so
  // the parts that did get through are not added again.
  const save = async () => {
    if (!batch) {
      if (pending.size === 0) return;
      batch = {
        id: crypto.randomBytes(8).toString("hex"),
        entries: [...pending],
      };
      pending = new Map();
    }
    const { id, entries } = batch;
    try {
      const model = getModel();
      await model
        .bulkWrite(
          entries.map(([key, { alert }]) => ({
            updateOne: {
              filter: { key },
              update: {
                $set: { sample: sample(alert) },
                $setOnInsert: fields(alert),
                $max: { last_at: new Date(alert.at) },
              },
              upsert: true,
            },
          })),
          { ordered: false },
        )
        .catch((error) => {
          if (!onlyDuplicates(error)) throw error;
        });
      await model.bulkWrite(
        entries.map(([key, entry]) => ({
          updateOne: {
            filter: { key, recent_batches: { $ne: id } },
            update: {
              $inc: { suppressed: entry.count },
              $push: { recent_batches: { $each: [id], $slice: -20 } },
            },
          },
        })),
        { ordered: false },
      );
      batch = null;
    } catch (error) {
      // Kept for the next flush.
    }
  };

  const flush = () => {
    if (!saving) {
      saving = save().finally(() => {
        saving = null;
      });
    }
    return saving;
  };

  // Before shutdown: finish the alerts being handled, then save every count.
  // Three rounds cover a save already running, a retry, and what is left.
  const drain = async () => {
    await Promise.all([...active].map((handling) => handling.catch(() => {})));
    for (let i = 0; i < 3 && (saving || batch || pending.size > 0); i++) {
      await flush();
    }
  };

  return { handle, flush, drain };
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
      gate.drain(),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_FLUSH_MS).unref()),
    ]).then(() => done(), () => done());
  };
  return appender;
};

module.exports = { configure, createGate, maskSecrets, alertKey };
