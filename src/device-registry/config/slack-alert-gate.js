/**
 * log4js appender in front of the Slack one. Every Slack-bound log line passes
 * through here, so no alert is posted repeatedly:
 *  - the first occurrence of an alert is posted straight away;
 *  - repeats are only counted, and reported once a week by
 *    bin/jobs/weekly-slack-summary-job.js;
 *  - at most MAX_POSTS_PER_HOUR different alerts are posted per pod and hour,
 *    so an outage that breaks many things at once can't flood the channel.
 *    The rest are counted too, and can be posted later if they happen again;
 *  - an alert only counts as posted once Slack has accepted it. Until then, the
 *    next occurrence tries again.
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
const slack = require("slack");

const FLUSH_INTERVAL_MS = 60 * 1000;
const MAX_POSTS_PER_HOUR = 10;
const MAX_KNOWN = 2000;
const HOUR_MS = 60 * 60 * 1000;
// Shorter than the tally's ten-day expiry, so a pod asks the database again
// before the alert is forgotten there.
const KNOWN_FOR_MS = 7 * 24 * HOUR_MS;
// An alert quiet for this long is posted again if it returns.
const FORGET_AFTER_MS = 10 * 24 * HOUR_MS;
const SHUTDOWN_FLUSH_MS = 3000;
// When to save counts again while Slack still hasn't answered. Leaves time to do
// so within SHUTDOWN_FLUSH_MS.
const SHUTDOWN_SAVE_MS = 2000;
// The weekly summary removes batch IDs after seven days, so a batch must not be
// retried for that long.
const BATCH_RETRY_MS = 6 * 24 * HOUR_MS;
const SLACK_TIMEOUT_MS = 10 * 1000;
// How long a pod may take to post an alert before another pod may try, in case
// it stopped halfway. Longer than SLACK_TIMEOUT_MS.
const CLAIM_MS = 2 * 60 * 1000;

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

// `post` returns a promise that rejects if Slack didn't accept the alert.
const createGate = ({ post, getModel = defaultModel, now = Date.now }) => {
  const gateId = `g${crypto.randomBytes(6).toString("hex")}`;
  const known = new Map(); // key -> last seen, for alerts already handled here
  let pending = new Map(); // key -> { alert, count } not yet saved
  let batch = null; // { id, at, entries } being saved, kept until that succeeds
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

  const latest = (alert) => ({
    sample: alert.text.trim().slice(0, 300),
    last_at: new Date(alert.at),
  });

  const newDocument = (alert) => ({
    level: alert.level,
    category: alert.category,
    first_at: new Date(alert.at),
    suppressed: 0,
    ...latest(alert),
  });

  // The latest wording and its time move together, and only forwards: another
  // pod may already have saved a later occurrence.
  const advance = (key, alert) => ({
    filter: { key, last_at: { $lt: new Date(alert.at) } },
    update: { $set: latest(alert) },
  });

  // "mine" for the one pod that may post this alert now, "posted" if that has
  // been done, "busy" if another pod is at it. If the database can't say, the
  // alert is posted: a repeat per pod is better than losing it.
  const claim = async (key, alert) => {
    const { at } = alert;
    try {
      const model = getModel();
      // Kept this long only because its count hasn't been reported yet.
      await model.updateOne(
        { key, last_at: { $lt: new Date(at - FORGET_AFTER_MS) } },
        { $set: latest(alert), $unset: { posted_at: 1, claimed_at: 1 } },
      );
      // Once claimed, the filter doesn't match and the insert is refused.
      await model.updateOne(
        {
          key,
          posted_at: { $exists: false },
          claimed_at: { $not: { $gte: new Date(at - CLAIM_MS) } },
        },
        {
          $set: { claimed_at: new Date(at) },
          $setOnInsert: newDocument(alert),
        },
        { upsert: true },
      );
      const { filter, update } = advance(key, alert);
      await model.updateOne(filter, update);
      return "mine";
    } catch (error) {
      if (error.code !== 11000) return "mine";
    }
    try {
      const doc = await getModel().findOne({ key }).lean();
      return doc && doc.posted_at ? "posted" : "busy";
    } catch (error) {
      return "busy";
    }
  };

  // Best effort: if this fails, the claim simply runs out.
  const settle = async (key, at, posted) => {
    try {
      await getModel().updateOne(
        { key, claimed_at: new Date(at) },
        posted
          ? { $set: { posted_at: new Date(at) } }
          : { $unset: { claimed_at: 1 } },
      );
    } catch (error) {
      // See above.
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
    const claimed = await claim(key, alert);
    if (claimed !== "mine") {
      const index = recentPosts.indexOf(at);
      if (index !== -1) recentPosts.splice(index, 1);
      // The other pod may yet fail to post it.
      if (claimed === "busy") known.delete(key);
      return count(key, alert);
    }
    try {
      await post(
        Object.assign(Object.create(Object.getPrototypeOf(event)), event, {
          data: [alert.text],
        }),
      );
    } catch (error) {
      // Still uses up the hourly allowance, which limits the retries.
      console.error(`Slack did not accept an alert: ${error.message || error}`);
      count(key, alert);
      await settle(key, at, false);
      known.delete(key);
      return;
    }
    await settle(key, at, true);
  };

  const handle = (event) => {
    const handling = decide(event).finally(() => active.delete(handling));
    active.add(handling);
    return handling;
  };

  // A batch that fails is retried whole. Its ID is stored with the counts, so
  // the parts that did get through are not added again. A gate saves one batch
  // at a time, so its latest ID is enough however long the retries take.
  const save = async () => {
    if (batch && now() - batch.at > BATCH_RETRY_MS) batch = null;
    if (!batch) {
      if (pending.size === 0) return;
      batch = {
        id: crypto.randomBytes(8).toString("hex"),
        at: now(),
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
              update: { $setOnInsert: newDocument(alert) },
              upsert: true,
            },
          })),
          { ordered: false },
        )
        .catch((error) => {
          if (!onlyDuplicates(error)) throw error;
        });
      await model.bulkWrite(
        entries.flatMap(([key, entry]) => [
          { updateOne: advance(key, entry.alert) },
          {
            updateOne: {
              filter: { key, [`batches.${gateId}.id`]: { $ne: id } },
              update: {
                $inc: { suppressed: entry.count },
                $set: { [`batches.${gateId}`]: { id, at: new Date(now()) } },
              },
            },
          },
        ]),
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

  // Three rounds cover a save already running, a retry, and what is left.
  const saveAll = async () => {
    for (let i = 0; i < 3 && (saving || batch || pending.size > 0); i++) {
      await flush();
    }
  };

  // Before shutdown: let the alerts being handled finish, so that it is recorded
  // whether Slack accepted them. The counts are saved before, during and after,
  // as the caller stops waiting after SHUTDOWN_FLUSH_MS.
  const drain = async () => {
    const handled = Promise.all(
      [...active].map((handling) => handling.catch(() => {})),
    );
    await saveAll();
    await Promise.race([
      handled,
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_SAVE_MS).unref()),
    ]);
    await saveAll();
    await handled;
    await saveAll();
  };

  return { handle, flush, drain };
};

// Like @log4js-node/slack, but says whether Slack accepted the message.
const createSender = (config, layouts) => {
  const layout = config.layout
    ? layouts.layout(config.layout.type, config.layout)
    : layouts.basicLayout;
  return (event) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("no answer from Slack")),
        SLACK_TIMEOUT_MS,
      );
      timer.unref();
      slack.chat.postMessage(
        {
          token: config.token,
          channel: config.channel_id,
          text: layout(event, config.timezoneOffset),
          icon_url: config.icon_url,
          username: config.username,
        },
        (error) => {
          clearTimeout(timer);
          if (error) reject(error);
          else resolve();
        },
      );
    });
};

const configure = (config, layouts) => {
  const gate = createGate({ post: createSender(config, layouts) });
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
