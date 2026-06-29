# ENS activity & contributor map

**Live dashboard → https://quantumlyy.github.io/enslabsactivity/**

Finds the *real* humans behind [github.com/ensdomains](https://github.com/ensdomains) —
not just the 11 people the org page shows publicly, but everyone with elevated repo
privileges — measures each one's last-12-month activity, estimates how much went to the
ENS ecosystem, and renders a self-contained dashboard. An optional second script overlays
an illustrative "cost per commit" using ENS Labs financials.

## How it finds members without org-admin access

You can't read an org's private membership or write-access lists unless you're an admin.
The workaround: GitHub stamps every PR / issue / comment with an **`author_association`**
(`OWNER` > `MEMBER` > `COLLABORATOR` > `CONTRIBUTOR` > `NONE`). A *private* org member
still shows as `MEMBER` on public PRs, and people with write access who aren't org members
show as `COLLABORATOR`. Scanning every repo for the **highest association each login has
ever shown** surfaces them all.

- **Membership/privilege** is detected from **all-time** PRs (it's a durable fact).
- **Activity** is measured over the **trailing 12 months** via the GraphQL
  `contributionsCollection` API (commits / PRs / reviews, per repo, plus a weekly
  contribution calendar for the sparklines).

## Requirements

- Node 18+ (uses global `fetch`; built and tested on Node 22). **Zero npm dependencies.**
- The [`gh` CLI](https://cli.github.com) authenticated (`gh auth login`). The script reads
  your token via `gh auth token` for ~5,000 req/hr REST + GraphQL.

## Usage

```bash
node ens-activity.mjs                 # → out/index.html + out/data.json
```

Flags:

| flag | effect |
|------|--------|
| `--refresh` | ignore the on-disk cache and re-fetch everything |
| `--limit N` | only scan the N most-recently-pushed repos (handy for testing) |
| `--org NAME` | analyse a different org (default: `ensdomains`) |
| `--include-contributors` | widen the population to plain `CONTRIBUTOR`s too |

Responses are cached under `.cache/`, so re-runs are cheap and resumable. Bots, archived
repos, and forks are excluded by default.

### Outputs

- **`out/index.html`** — dark dashboard: sortable/filterable leaderboard with avatars,
  activity sparklines, ENS-share rings, MEMBER/COLLABORATOR badges, and the ENS repos each
  person touched.
- **`out/data.json`** — full results, including a `roster` of *everyone* seen (the
  `CONTRIBUTOR` long tail too) and a summary with the association distribution.

## Illustrative cost per commit (optional)

```bash
node cost-illustration.mjs            # → adds an "economics" panel to out/index.html + out/cost.json
```

Reads the privileged team from `out/data.json`, takes the ENS Labs **Q1 2026** income
statement (transcribed in the `FIN` object at the top of the script — edit there to update),
annualizes the entire quarter's operating expenses ×4, and divides by the team's
trailing-12-month ENS commits. It prints a breakdown and injects a panel into the dashboard.

**This is illustrative, not an accounting figure.** The numerator counts only the 16
privileged accounts' work in public `ensdomains/*` repos; it excludes external contributors'
output (which would lower the per-commit figure) and any work in private repos.

## Publishing (GitHub Pages)

The dashboard is fully self-contained (data is inlined into the HTML — no runtime fetches),
so it deploys as a single static file. The published snapshot lives in [`docs/`](docs/) and
GitHub Pages serves it from the `main` branch `/docs` folder.

To refresh the published site:

```bash
npm run build      # regenerates out/, then copies the snapshot into docs/
git commit -am "refresh dashboard" && git push
```

`.cache/` and `out/` are git-ignored working artifacts; only `docs/` is committed.

## Caveats

- Membership is *inferred* from `author_association`; it's the only signal available without
  org-admin access. A member who only ever reviewed (never authored a PR or commented) and
  has been inactive for years could be missed.
- "ENS-share" and the per-person totals use GitHub's public contribution counts; private-repo
  work shows only as an aggregate `restrictedContributionsCount` and isn't attributed.
