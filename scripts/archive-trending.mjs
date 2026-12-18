import { createReadStream } from "node:fs";
import { access, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { pathToFileURL } from "node:url";
import { isProductRepo, normalizeRepo } from "./pipeline.mjs";

const HOUR = 3600000;
const HOURS = 168;
const LATE_SCAN_HOURS = 2;
const ARCHIVE = "https://data.gharchive.org";
const GITHUB = "https://api.github.com";

export function archiveWindow(end) {
  const endMs = Number(end);
  if (!Number.isSafeInteger(endMs) || endMs <= HOURS * HOUR || endMs % HOUR !== 0 ||
      endMs > 8640000000000000 - LATE_SCAN_HOURS * HOUR) {
    throw new Error("Window end must be a valid UTC hour");
  }
  const startMs = endMs - HOURS * HOUR;
  const hours = Array.from({ length: HOURS + LATE_SCAN_HOURS }, (_, i) => {
    const d = new Date(startMs + i * HOUR);
    return d.toISOString().slice(0, 10) + "-" + d.getUTCHours();
  });
  return { startMs, endMs, hours };
}

export function starEvent(e, { startMs, endMs }) {
  if (e?.type !== "WatchEvent" || e.payload?.action !== "started" || e.public === false) return null;
  const at = Date.parse(e.created_at);
  if (!Number.isFinite(at) || at < startMs || at >= endMs) return null;
  if (typeof e.id !== "string" || !/^\d+$/.test(e.id) ||
      !Number.isSafeInteger(e.repo?.id) || e.repo.id < 1) {
    throw new Error("Invalid GitHub star event identity");
  }
  return { eventId: e.id, id: e.repo.id };
}

export async function aggregateArchive(window, readHour) {
  const counts = new Map();
  const seen = new Map();
  // Bound memory: stream records and never retain actors, raw events, or payloads.
  for (const h of window.hours) {
    for await (const e of readHour(h)) {
      const star = starEvent(e, window);
      if (!star) continue;
      if (seen.has(star.eventId)) {
        if (seen.get(star.eventId) !== star.id) throw new Error("Conflicting GitHub event identity");
        continue;
      }
      seen.set(star.eventId, star.id);
      counts.set(star.id, (counts.get(star.id) ?? 0) + 1);
    }
  }
  const candidates = [...counts].map(([id, stars7d]) => ({ id, stars7d }));
  candidates.sort((a, b) => b.stars7d - a.stars7d || a.id - b.id);
  return { candidates, eventCount: seen.size };
}

export async function selectProducts(candidates, getRepo, top) {
  if (!Number.isSafeInteger(top) || top < 1) throw new Error("--top must be a positive integer");
  let inspected = 0;
  const repos = [];
  for (const { id, stars7d } of candidates) {
    inspected++;
    const r = await getRepo(id);
    if (r === null) continue; // GitHub returned not found; other API errors abort.
    if (r.id !== id) throw new Error("GitHub returned a different repository ID");
    if (r.private !== false || !isProductRepo(r)) continue;
    repos.push({ id, ...normalizeRepo(r, { stars7d }) });
    if (repos.length === top) break;
  }
  return { repos, inspected };
}

async function source(h, cache, fetchImpl) {
  if (cache) {
    const path = join(cache, h + ".json.gz");
    try {
      await access(path);
      return createReadStream(path);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  const res = await fetchImpl(ARCHIVE + "/" + h + ".json.gz", { signal: AbortSignal.timeout(120_000) });
  if (!res.ok || !res.body) throw new Error("Missing GH Archive hour " + h + " (HTTP " + res.status + ")");
  return Readable.fromWeb(res.body);
}

export async function* readArchiveHour(h, { cache, fetchImpl = fetch } = {}) {
  const input = await source(h, cache, fetchImpl);
  const gunzip = createGunzip();
  const transfer = pipeline(input, gunzip);
  // Observe rejection immediately; the final await below still propagates it.
  transfer.catch(() => {});
  let rows = 0;
  try {
    // NDJSON is LF-delimited; JS readline also splits valid JSON strings on U+2028/U+2029.
    let pending = "";
    for await (const chunk of gunzip.setEncoding("utf8")) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      if (pending.length > 16 * 1024 * 1024) throw new Error("Archive record too large");
      for (const line of lines) {
        if (!line.trim()) continue;
        rows++;
        yield JSON.parse(line);
      }
    }
    if (pending.trim()) {
      rows++;
      yield JSON.parse(pending);
    }
    await transfer;
    if (!rows) throw new Error("Empty GH Archive hour");
  } catch (e) {
    throw new Error("Unreadable GH Archive hour " + h, { cause: e });
  } finally {
    gunzip.destroy();
    input.destroy();
  }
}

export async function githubRepo(id, { token, fetchImpl = fetch } = {}) {
  const r = await fetchImpl(GITHUB + "/repositories/" + id, {
    redirect: "error",
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "vibeboard-preview",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("GitHub repository metadata: HTTP " + r.status + " for ID " + id);
  return r.json();
}

export function makePreview(window, aggregate, selected, baseline) {
  if (!baseline?.meta?.generatedAt || !Array.isArray(baseline.repos) ||
      !Array.isArray(baseline.boards?.trending)) throw new Error("Invalid published baseline");
  if (!selected.repos.length) throw new Error("No eligible repositories, refusing to output a misleading preview");
  const oldRepos = new Map(baseline.repos.map(r => [r.name.toLowerCase(), r]));
  const oldRanks = new Map(baseline.boards.trending.map((name, i) => [name.toLowerCase(), i + 1]));
  const ranks = selected.repos.map((r, i) => {
    const key = r.name.toLowerCase();
    return { rank: i + 1, name: r.name, repoId: r.id, totalStars: r.stars, added: r.stars7d,
      previouslyTracked: oldRepos.has(key), oldRank: oldRanks.get(key) ?? null,
      oldEstimatedAdds: oldRepos.get(key)?.stars7d ?? null };
  });
  return {
    methodology: "168-hour count of distinct public GitHub add-star events observed by GH Archive, not net star growth. Rank by event count, then repository ID; only eligible public products. Archive coverage is not guaranteed to be exhaustive. Old names are matched case-insensitively; a renamed repository can appear new in this comparison.",
    startInclusive: new Date(window.startMs).toISOString(),
    endExclusive: new Date(window.endMs).toISOString(),
    archiveHoursRead: window.hours.length,
    candidateRepos: aggregate.candidates.length,
    distinctEventCount: aggregate.eventCount,
    metadataInspected: selected.inspected,
    previousGeneratedAt: baseline.meta.generatedAt,
    ranks,
  };
}

async function main() {
  const { values } = (await import("node:util")).parseArgs({ options: {
    end: { type: "string" }, cache: { type: "string" }, top: { type: "string", default: "100" },
    baseline: { type: "string", default: "public/data/repos.json" },
    output: { type: "string", default: "archive-trending-preview.json" },
  } });
  const end = values.end ? Date.parse(values.end) : (Math.floor(Date.now() / HOUR) - 4) * HOUR;
  const window = archiveWindow(end);
  const top = Number(values.top);
  if (!Number.isSafeInteger(top) || top < 1 || top > 500) throw new Error("--top must be within 1–500");
  const baseline = JSON.parse(await readFile(values.baseline, "utf8"));
  const aggregate = await aggregateArchive(window, h => readArchiveHour(h, { cache: values.cache }));
  const selected = await selectProducts(aggregate.candidates, id => githubRepo(id, { token: process.env.GH_TOKEN }), top);
  const preview = makePreview(window, aggregate, selected, baseline);
  // Preview only: refuse to overwrite any existing file, including the live data.
  await writeFile(values.output, JSON.stringify(preview, null, 2) + "\n", { flag: "wx" });
  console.log("Wrote %d ranked repositories after reading %d archive hours", preview.ranks.length, preview.archiveHoursRead);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => { console.error(e); process.exitCode = 1; });
}
