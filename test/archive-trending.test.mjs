import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  archiveWindow, aggregateArchive, readArchiveHour, selectProducts, githubRepo, makePreview,
} from "../scripts/archive-trending.mjs";

const end = Date.parse("2026-12-18T02:00:00Z");
const window = archiveWindow(end);
const start = window.startMs;
const event = (id, repo, at = start, other = {}) => ({
  id: String(id), repo: { id: repo }, created_at: new Date(at).toISOString(),
  type: "WatchEvent", payload: { action: "started" }, ...other,
});
const repo = (id, name, stars, other = {}) => ({
  id, name, full_name: "dev/" + name, html_url: "https://github.com/dev/" + name,
  private: false, license: { spdx_id: "MIT" }, description: "A shipped product",
  stargazers_count: stars, forks_count: 1, created_at: "2026-12-12T03:00:00Z", ...other,
});

test("168-hour half-open UTC window with a two-hour late-arrival scan", () => {
  assert.equal(window.hours.length, 170);
  assert.equal(window.hours[0], "2026-12-11-2");
  assert.equal(window.hours.at(-1), "2026-12-18-3");
  assert.throws(() => archiveWindow(end + 1), /valid UTC hour/);
  assert.throws(() => archiveWindow(NaN), /valid UTC hour/);
});

test("counts only unique in-window add-star events, by stable repository ID", async () => {
  const a = event(1, 7, start, { repo: { id: 7, name: "org/old" } });
  const b = event(2, 7, end - 1000, { repo: { id: 7, name: "org/new" } });
  const result = await aggregateArchive(window, async function*(h) {
    if (h === window.hours[0]) {
      yield* [a, event(3, 8, start - 1000), event(4, 8, end),
        event(5, 8, start, { type: "PushEvent" }),
        event(6, 8, start, { payload: { action: "deleted" } }),
        event(7, 9, start, { public: false }), event(8, 4), event(9, 3)];
    }
    if (h === window.hours.at(-1)) yield* [a, b];
  });
  assert.deepEqual(result, { eventCount: 4, candidates: [
    { id: 7, stars7d: 2 }, { id: 3, stars7d: 1 }, { id: 4, stars7d: 1 },
  ] });
});

test("metadata follows event rank, not lifetime stars; filtered candidates get replaced", async () => {
  const candidates = [{ id: 1, stars7d: 3000 }, { id: 2, stars7d: 2000 }, { id: 3, stars7d: 1500 },
    { id: 4, stars7d: 7 }, { id: 5, stars7d: 5 }];
  const data = [null, repo(1, "tutorial", 9000), repo(2, "wallet", 2010),
    repo(3, "existing", 50_000), repo(4, "hidden", 20_000, { private: true }),
    repo(5, "replacement", 2000)];
  const selection = await selectProducts(candidates, async id => data[id], 3);
  assert.equal(selection.inspected, 5);
  assert.deepEqual(selection.repos.map(r => [r.name, r.stars7d]), [
    ["dev/wallet", 2000], ["dev/existing", 1500], ["dev/replacement", 5],
  ]);
  const preview = makePreview(window, { candidates, eventCount: 6512 }, selection, {
    meta: { generatedAt: "2026-12-18T02:20:31.279Z" },
    repos: [{ name: "DEV/Existing", stars7d: 10 }, { name: "dev/wallet", stars7d: null }],
    boards: { trending: ["DEV/Existing"] },
  });
  assert.deepEqual(preview.ranks.map(r => [r.previouslyTracked, r.oldRank, r.oldEstimatedAdds]), [
    [true, null, null], [true, 1, 10], [false, null, null],
  ]);
});

test("missing, empty, malformed or truncated archive input fails instead of publishing partial ranks", async () => {
  const collect = async (res) => Array.fromAsync(readArchiveHour("2026-12-11-2", { fetchImpl: async () => res }));
  const gz = gzipSync(JSON.stringify({ ...event(1, 2), extra: "line\u2028separator\u2029🚀" }) + "\n");
  assert.equal((await collect(new Response(gz)))[0].extra, "line\u2028separator\u2029🚀");
  await assert.rejects(collect(new Response(null, { status: 404 })), /Missing GH Archive hour/);
  for (const body of [gzipSync(""), gzipSync("{nope}\n"), gz.subarray(0, gz.length - 4)]) {
    await assert.rejects(collect(new Response(body)), /Unreadable GH Archive hour/);
  }
  await assert.rejects(aggregateArchive(window, async function*(h) {
    if (h === window.hours[0]) yield* [event(11, 8), event(11, 9)];
  }), /Conflicting GitHub event identity/);
});

test("GitHub lookup fixes the public API origin and rejects rate limits or changed IDs", async () => {
  await assert.rejects(githubRepo(42, { fetchImpl: async (url, opts) => {
    assert.equal(url, "https://api.github.com/repositories/42");
    assert.equal(opts.redirect, "error");
    return new Response(null, { status: 429 });
  } }), /429/);
  assert.equal(await githubRepo(42, { fetchImpl: async () => new Response(null, { status: 404 }) }), null);
  await assert.rejects(selectProducts([{ id: 42, stars7d: 1 }], async () => repo(41, "unrelated", 3), 1),
    /different repository ID/);
});
