/**
 * Registers the endpoints of several feature files on one router, in the order
 * given, exactly as if they were written in a single file.
 *
 * @param {express.Router} router
 * @param {Object<string, function(express.Router): void>} features by name; the
 *   name becomes the feature's folder in the API docs (scripts/generate-openapi.js).
 */
module.exports = (router, features) => {
  for (const [name, register] of Object.entries(features)) {
    const first = router.stack.length;
    register(router);
    for (const layer of router.stack.slice(first)) layer.docsFolder = name;
  }
};
