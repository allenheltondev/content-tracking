// Serialized per-post metric writes, with self-thread authority decided inside
// the same serialized step. Free of chrome.* so overlapping captures can be
// tested directly; background.js injects storage and the API write.

// The set of post ids whose stats come from a self-thread rollup. One
// in-memory set is the source of truth for the worker's lifetime: `add`
// mutates it synchronously and queues a save of the whole current set, and
// saves run in order, so the last save always holds every head.
export function createThreadHeadStore({ load, save }) {
  let heads = null;
  let loading = null;
  let saving = Promise.resolve();

  const ready = () => {
    if (heads) return Promise.resolve(heads);
    if (!loading) {
      loading = Promise.resolve()
        .then(load)
        .then((stored) => {
          heads = new Set(Object.keys(stored || {}));
          return heads;
        });
    }
    return loading;
  };

  return {
    async has(postId) {
      return (await ready()).has(postId);
    },
    async add(postId) {
      const set = await ready();
      if (set.has(postId)) return;
      set.add(postId);
      saving = saving
        .catch(() => {})
        .then(() => save(Object.fromEntries([...set].map((id) => [id, true]))));
      await saving;
    },
  };
}

// Returns apply(post, metrics, { aggregate }) which runs at most one write per
// post at a time, in call order. Inside that serialized step:
//   - a per-post row for a known thread head is skipped ("skipped"), so it
//     cannot overwrite the thread totals;
//   - an aggregate row is written, and its post becomes a thread head only
//     once the write succeeded.
// Resolves to write()'s result (true/false) or "skipped".
export function createPostWriter({ write, heads }) {
  const chains = new Map();
  return function apply(post, metrics, { aggregate = false } = {}) {
    const id = post.post_id;
    const prior = chains.get(id) || Promise.resolve();
    const run = prior
      .catch(() => {})
      .then(async () => {
        if (!aggregate && (await heads.has(id))) return "skipped";
        const ok = await write(post, metrics);
        if (ok === true && aggregate) await heads.add(id);
        return ok;
      });
    chains.set(id, run);
    run
      .finally(() => {
        if (chains.get(id) === run) chains.delete(id);
      })
      .catch(() => {});
    return run;
  };
}
