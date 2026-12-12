/**
 * In-memory mock of the @forge/kvs `kvs` client (get/set/delete only — the
 * subset ContextHeal uses). Values are deep-copied on the way in and out so
 * tests cannot accidentally share object references with the store, exactly
 * like the real storage boundary.
 *
 * Extras for tests:
 *   - `_dump()` returns a plain snapshot of everything stored.
 *   - `_calls` records every get/set/delete for interaction assertions.
 *   - Setting `mock.failNextSet = true` makes the next `set` reject, to test
 *     error propagation.
 */
export function createMockKvs(initial = {}) {
  const store = new Map(Object.entries(initial));
  const mock = {
    failNextSet: false,
    _calls: { get: [], set: [], delete: [] },

    async get(key) {
      assertValidKey(key);
      mock._calls.get.push(key);
      if (!store.has(key)) {
        return undefined;
      }
      return structuredClone(store.get(key));
    },

    async set(key, value) {
      assertValidKey(key);
      mock._calls.set.push({ key, value });
      if (mock.failNextSet) {
        mock.failNextSet = false;
        throw new Error('KVS write failed');
      }
      store.set(key, structuredClone(value));
    },

    async delete(key) {
      assertValidKey(key);
      mock._calls.delete.push(key);
      store.delete(key);
    },

    _dump() {
      return Object.fromEntries(store);
    },
  };
  return mock;
}

/**
 * Production Forge KVS rejects keys that do not match
 * `/^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/` (length 1–500, no slashes) with
 * `ForgeKvsError: Field 'key' must match pattern`. The mock enforces the
 * SAME rules on every operation, so any key the real storage would reject
 * fails tests here first instead of only surfacing after a real deploy.
 */
const KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/;
const MAX_KEY_LENGTH = 500;

function assertValidKey(key) {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH ||
    !KEY_PATTERN.test(key)
  ) {
    throw new Error(
      `ForgeKvsError: Field 'key' must match pattern ${KEY_PATTERN} with length 1-${MAX_KEY_LENGTH} (received: ${JSON.stringify(key)})`,
    );
  }
}
