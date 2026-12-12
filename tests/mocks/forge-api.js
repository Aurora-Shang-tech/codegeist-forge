/**
 * In-memory mock of the @forge/api surface ContextHeal uses:
 * `api.asUser().requestJira(url)` / `api.asUser().requestConfluence(url)`.
 *
 * Routes look like:
 *   { product: 'jira' | 'confluence',
 *     url: string | RegExp,           // matched against the requested URL
 *     response: { status?, json? }    // canned response, or
 *             | async (method, url) => ({ status, json }) }
 *
 * Unmatched URLs return a 404. Route option `malformedJson: true` makes the
 * response body unreadable, to test error paths. Every request is recorded
 * in `_calls` so tests can assert on interactions.
 */
export function createMockApi(routes = []) {
  const calls = [];

  const findRoute = (product, url) =>
    routes.find(
      (route) =>
        route.product === product &&
        (typeof route.url === 'string'
          ? url === route.url
          : route.url instanceof RegExp
            ? route.url.test(url)
            : false),
    );

  const makeRequest = (product) => async (urlOrRoute, options = {}) => {
    const method = options.method || 'GET';
    // The real requestJira/requestConfluence accept either a plain URL string
    // or the descriptor object produced by the `route` tag. In @forge/api 8.x
    // that descriptor carries the URL in `.value_` (older versions used
    // `.url`). Unwrap both so tests can match on plain URL strings.
    const url =
      typeof urlOrRoute === 'string'
        ? urlOrRoute
        : String(urlOrRoute?.value_ ?? urlOrRoute?.url ?? urlOrRoute);
    calls.push({ product, method, url });
    const matched = findRoute(product, url);
    if (!matched) {
      return jsonResponse(404, { errorMessages: [`no mock route for ${url}`] });
    }
    const response =
      typeof matched.response === 'function'
        ? await matched.response(method, url)
        : matched.response;
    return jsonResponse(response.status ?? 200, response.json ?? {}, matched.malformedJson);
  };

  return {
    asUser: () => ({
      requestJira: makeRequest('jira'),
      requestConfluence: makeRequest('confluence'),
    }),
    _calls: calls,
  };
}

function jsonResponse(status, json, malformedJson = false) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (malformedJson) {
        throw new Error('Malformed JSON body');
      }
      return structuredClone(json);
    },
  };
}
