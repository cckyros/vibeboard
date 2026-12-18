# Vibeboard

**The evidence wall of vibe coding** — a public scoreboard of open-source products built with vibe coding, ranked by real GitHub data. No hype: the repo link is the receipt.

- Static frontend (zero dependencies, ~15KB JS/CSS)
- Node data pipeline pulling live GitHub REST API data
- Deployed free on GitHub Pages, data refreshed by GitHub Actions

## What it ranks

Corpus (two tracks): **vibe-tagged products** — repos tagged `vibe-coding`/`vibecoding`/`vibe-coded`/`vibecoded`/`vibecode` — plus a **GitHub-wide pool** (star-sharded search `stars:>300` + this-year newcomers `stars:>80`), all filtered to **shipped products**: public, non-fork, non-archived, licensed, described, not a list/tutorial/resource repo. The `vibe` tag group is a slice of the corpus, not the corpus.

Boards:

- **Trending 7d** — star events in the last 7 days, estimated from the public repo events feed (capped ~300 events/repo; very hot repos may be undercounted)
- **All-time** — total stars
- **New** — created within 60 days, by stars

Tag chips: every repo's GitHub topics are counted across the corpus (`meta.tagStats`) and folded into ecosystem/product groups — Claude, Codex, Cursor, MCP, agents, skills, CLI, web, apps, games, devtools, automation, AI/LLM, data, security, vibe-tagged (`meta.tagGroups`). Chips are **multi-select** (union); selecting a group re-ranks the current board inside that subset — order stays the board's metric, ranks re-number locally.

## Local dev

```bash
# fetch live data -> public/data/repos.json (token recommended: ~5000 req/hr)
GH_TOKEN=$(gh auth token) node scripts/fetch-data.mjs --limit 120

# serve
python -m http.server 8321   # or: npx serve .
# open http://127.0.0.1:8321/
```

## Tests

```bash
node --test test/pipeline.test.mjs   # unit tests: filters, dedupe, scoring, boards
```

## Data refresh (CI)

`.github/workflows/refresh.yml` runs the fetch daily and commits `public/data/repos.json` when it changed. Pages redeploys automatically.

## Deployment

**GitHub Pages (active):** repo Settings → Pages → Deploy from branch → `main` / root. Site at `https://<owner>.github.io/vibeboard/`.

**Cloudflare Pages (alternative, also free):**

1. dash.cloudflare.com → Workers & Pages → Create → Pages → Connect to Git
2. Pick this repo; framework preset "None"; build command empty; output dir `/`
3. Free `*.pages.dev` subdomain; custom domain free incl. TLS
4. Requires a Cloudflare account login — not automated here

## Honest limitations

- Trending velocity is an *estimate*: GitHub Trending itself is a private blend (stars/forks/commits/follows/pageviews — pageviews are not public). We use the community-standard approximation, `WatchEvent` counts in the public events feed (~300-event cap — very hot repos may be undercounted), and only for the star-head slice of the corpus (`--velocity-limit`).
- "Vibe-coded" is self-declared via topics; repos without the tags aren't tracked.
- Category assignment is heuristic (name/desc/topics keywords), not hand-reviewed. Tag groups are regex clusters over raw topics — a repo can sit in several groups and unmapped topics stay in `tagStats` only.

## License

MIT (site code). Repository data © respective owners, via the GitHub REST API under its terms of use.

### Preview: rank from public star events first

[View the fixed snapshot comparison](https://cckyros.github.io/vibeboard/archive-preview.html).
This opt-in command does not replace the leaderboard or the scheduled refresh.
Run it from the repository root with Node 24 and, for the GitHub metadata
quota, a read-only GitHub token supplied in the environment:

```sh
npm run preview:trending -- --end 2026-12-18T02:00:00Z --top 100
```

The command reads 168 UTC hours of [GH Archive](https://www.gharchive.org/)
data, plus two subsequent archive files to catch late arrivals. It counts
unique public `WatchEvent` add actions within exactly that 168-hour window,
by numeric repository ID. It then checks repository metadata in that order,
applies the existing shipped-product filter, and reports the old estimate
alongside the new counts. Missing or unreadable archive files and REST
errors other than 404 stop the preview. The default end is four hours behind
the current UTC hour to leave time for the late-arrival files to publish.
Star removal is not subtracted. GH Archive is a public activity sample, not
a guarantee that every star was observed.

A cold run reads 170 compressed files. Pass `--cache <dir>` to reuse local
`YYYY-MM-DD-H.json.gz` files and `--output <new file>` to choose the output.
The command never overwrites an existing file or updates `public/data/repos.json`.
