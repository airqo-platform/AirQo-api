const httpStatus = require("http-status");
const { HttpError } = require("@utils/shared");

// Only real MongoDB operators, so other keys that start with "$" (for example
// "$schema" in a JSON document) are still accepted.
const OPERATORS = new Set(
  (
    // query
    "eq ne gt gte lt lte in nin and or nor not exists type regex options expr " +
    "where function mod text search all elemMatch size jsonSchema " +
    "bitsAllSet bitsAnySet bitsAllClear bitsAnyClear geoWithin geoIntersects " +
    "near nearSphere " +
    // update
    "set unset setOnInsert inc mul min max rename push pull pullAll pop " +
    "addToSet currentDate bit"
  )
    .split(" ")
    .map((name) => `$${name}`),
);

/**
 * Returns the name of the first top-level field that is, or contains, a MongoDB
 * operator, or null. Uses a stack because request bodies can be deeply nested.
 */
const findOperatorField = (input) => {
  if (!input || typeof input !== "object" || Buffer.isBuffer(input)) {
    return null;
  }
  for (const field of Object.keys(input)) {
    if (OPERATORS.has(field)) return field;
    const stack = [input[field]];
    while (stack.length > 0) {
      const value = stack.pop();
      if (!value || typeof value !== "object" || Buffer.isBuffer(value)) {
        continue;
      }
      for (const key of Object.keys(value)) {
        if (OPERATORS.has(key)) return field;
        stack.push(value[key]);
      }
    }
  }
  return null;
};

/**
 * Rejects requests that send a MongoDB operator where a plain value belongs,
 * e.g. ?name[$ne]=x or {"name": {"$ne": "x"}}. Mongoose accepts such objects in
 * filters, so without this check a caller could change what a query matches.
 */
const rejectQueryOperators = (req, res, next) => {
  for (const location of ["query", "body"]) {
    const field = findOperatorField(req[location]);
    if (field !== null) {
      return next(
        new HttpError("bad request errors", httpStatus.BAD_REQUEST, [
          {
            param: field,
            message: `the ${field} must not contain query operators`,
            location,
          },
        ]),
      );
    }
  }
  return next();
};

module.exports = { rejectQueryOperators, findOperatorField };
