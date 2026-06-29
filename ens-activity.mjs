#!/usr/bin/env node
// ens-activity.mjs
// ---------------------------------------------------------------------------
// Map the *real* humans behind github.com/ensdomains — not just the 11 people
// the org page shows publicly, but everyone with elevated repo privileges
// (MEMBER / COLLABORATOR / OWNER), then measure each one's last-12-months
// activity and estimate how much of it went to the ENS ecosystem.
//
// How it finds "hidden" members without org-admin access:
//   GitHub stamps every PR / issue / comment with an `author_association`
//   (OWNER > MEMBER > COLLABORATOR > CONTRIBUTOR > NONE). A *private* org
//   member still shows up as MEMBER on public PRs, and people with write
//   access who aren't org members show up as COLLABORATOR. Scanning all repos
//   for the highest association each login has ever shown surfaces them all.
//
// Zero dependencies. Uses your `gh` CLI token for REST + GraphQL.
//   Run:  node ens-activity.mjs            (writes out/index.html + out/data.json)
//   Flags: --refresh        ignore the on-disk cache
//          --limit N        only scan the N most-recently-pushed repos (testing)
//          --org NAME       analyse a different org (default: ensdomains)
//          --include-contributors   widen population to plain CONTRIBUTORs too
// ---------------------------------------------------------------------------

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- config ---------------------------------------------------------------
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const ORG = opt('--org', 'ensdomains');
const WINDOW_DAYS = 365;
const CONCURRENCY = 8;
const REPO_LIMIT = opt('--limit', null) ? parseInt(opt('--limit', null), 10) : null;
const REFRESH = flag('--refresh');
const INCLUDE_CONTRIBUTORS = flag('--include-contributors');

// Composite "how much did they contribute to ENS" weights.
const W = { commits: 1.0, prs: 4.0, reviews: 2.0, issues: 0.5 };

const CACHE_DIR = path.join(ROOT, '.cache');
const OUT_DIR = path.join(ROOT, 'out');
const API = 'https://api.github.com';

const ASSOC_RANK = {
  OWNER: 4, MEMBER: 3, COLLABORATOR: 2,
  CONTRIBUTOR: 1, FIRST_TIME_CONTRIBUTOR: 1, FIRST_TIMER: 1,
  NONE: 0, MANNEQUIN: 0,
};
const PRIVILEGED_MIN = INCLUDE_CONTRIBUTORS ? 1 : 2; // >=COLLABORATOR by default

const now = new Date();
const TO = now.toISOString();
const FROM = new Date(now.getTime() - WINDOW_DAYS * 864e5).toISOString();
const SINCE = FROM; // REST `since` cutoff

// ---- tiny utils -----------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isBot = (login = '', type = '') =>
  type === 'Bot' || /\[bot\]$/i.test(login) || /^(dependabot|github-actions|renovate|mergify|codecov)/i.test(login);
const log = (...a) => process.stderr.write(a.join(' ') + '\n');
let apiCalls = 0;
let cacheHits = 0;

function ensureDirs() {
  for (const d of [CACHE_DIR, OUT_DIR]) fs.mkdirSync(d, { recursive: true });
}

// ---- token ----------------------------------------------------------------
function ghToken() {
  try {
    return execSync('gh auth token', { encoding: 'utf8' }).trim();
  } catch {
    log('ERROR: could not get a token from `gh auth token`. Run `gh auth login` first.');
    process.exit(1);
  }
}
const TOKEN = ghToken();
const HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'ens-activity-script',
};

// ---- cache ----------------------------------------------------------------
const ckey = (s) => createHash('sha1').update(s).digest('hex');
function cacheGet(key) {
  if (REFRESH) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, key + '.json'), 'utf8'));
  } catch {
    return undefined;
  }
}
function cacheSet(key, val) {
  try {
    fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify(val));
  } catch { /* ignore cache write errors */ }
}

// ---- core fetch with backoff ---------------------------------------------
async function ghFetch(url, { method = 'GET', body = null } = {}) {
  const key = ckey(method + ' ' + url + (body ? ' ' + body : ''));
  const cached = cacheGet(key);
  if (cached !== undefined) {
    cacheHits++;
    return cached;
  }

  let attempt = 0;
  while (true) {
    attempt++;
    let res;
    try {
      apiCalls++;
      res = await fetch(url, { method, headers: HEADERS, body });
    } catch (e) {
      if (attempt > 6) throw e;
      await sleep(Math.min(30000, 1000 * 2 ** attempt));
      continue;
    }

    // primary or secondary rate limit
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const reset = res.headers.get('x-ratelimit-reset');
      const retryAfter = res.headers.get('retry-after');
      let waitMs;
      if (retryAfter) waitMs = (parseInt(retryAfter, 10) || 60) * 1000;
      else if (remaining === '0' && reset) waitMs = Math.max(0, parseInt(reset, 10) * 1000 - Date.now()) + 1000;
      else waitMs = Math.min(60000, 1000 * 2 ** attempt);
      log(`  rate-limited, sleeping ${Math.round(waitMs / 1000)}s…`);
      await sleep(waitMs);
      if (attempt > 8) throw new Error('giving up after repeated rate limits');
      continue;
    }
    if (res.status === 202) { // stats still computing (unused but handled)
      await sleep(2000);
      continue;
    }
    if (res.status >= 500) {
      if (attempt > 6) throw new Error(`server error ${res.status} for ${url}`);
      await sleep(Math.min(30000, 1000 * 2 ** attempt));
      continue;
    }
    if (res.status === 404 || res.status === 451 || res.status === 410) {
      const result = { __status: res.status, data: null, link: null };
      cacheSet(key, result);
      return result;
    }
    if (res.status === 401) {
      // GitHub intermittently returns spurious 401s under concurrent load.
      // Direct retries succeed, so back off and retry rather than aborting.
      if (attempt > 5) throw new Error(`401 Unauthorized (persistent after ${attempt} tries) for ${url}`);
      await sleep(Math.min(20000, 500 * 2 ** attempt) + Math.floor(Math.random() * 300));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);

    const data = await res.json();
    const result = { __status: res.status, data, link: res.headers.get('link') };
    cacheSet(key, result);
    return result;
  }
}

// Follow Link: rel="next". `stopWhen(item)` lets callers bail early on time order.
async function restPaginate(pathname, { params = {}, max = 50, stopWhen = null } = {}) {
  const out = [];
  const qs = new URLSearchParams({ per_page: '100', ...params }).toString();
  let url = `${API}${pathname}?${qs}`;
  let pages = 0;
  while (url && pages < max) {
    pages++;
    const { data, link } = await ghFetch(url);
    if (!Array.isArray(data)) break;
    out.push(...data);
    if (stopWhen && data.length && stopWhen(data[data.length - 1])) break;
    const next = link && link.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : null;
  }
  return out;
}

async function graphql(query, variables) {
  const body = JSON.stringify({ query, variables });
  const { data } = await ghFetch(`${API}/graphql`, { method: 'POST', body });
  if (data && data.errors) {
    const msg = data.errors.map((e) => e.message).join('; ');
    // NOT_FOUND / suspended accounts: return null payload, let caller default to zeros
    if (/Could not resolve|NOT_FOUND|suspend/i.test(msg)) return null;
    throw new Error('GraphQL: ' + msg);
  }
  return data && data.data;
}

// ---- bounded concurrency map ---------------------------------------------
async function pMap(items, fn, limit = CONCURRENCY) {
  const ret = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      ret[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return ret;
}

// ---- step 1: repos --------------------------------------------------------
async function listRepos() {
  log(`• listing repos in ${ORG}…`);
  let repos = await restPaginate(`/orgs/${ORG}/repos`, { params: { type: 'sources', sort: 'pushed', direction: 'desc' } });
  repos = repos.filter((r) => !r.archived && !r.fork);
  if (REPO_LIMIT) repos = repos.slice(0, REPO_LIMIT);
  log(`  ${repos.length} active non-fork repos`);
  return repos;
}

// ---- step 2: scan author_association across PRs / issues / comments -------
function bump(map, login, type, assoc, repo) {
  if (!login || isBot(login, type)) return;
  let e = map.get(login);
  if (!e) {
    e = { login, rank: 0, assoc: 'NONE', assocSeen: new Set(), repos: new Set(), prs: 0, issues: 0, comments: 0 };
    map.set(login, e);
  }
  const rank = ASSOC_RANK[assoc] ?? 0;
  e.assocSeen.add(assoc);
  if (rank > e.rank) { e.rank = rank; e.assoc = assoc; }
  if (repo) e.repos.add(repo);
}

async function scanRepo(repo, map) {
  const o = repo.owner.login, r = repo.name, full = `${o}/${r}`;
  // best-effort: one bad repo/endpoint shouldn't kill the whole scan
  const safe = async (pathname, optsObj) => {
    try { return await restPaginate(pathname, optsObj); }
    catch (e) { log(`  ! skipped ${pathname}: ${e.message.split(' for ')[0]}`); return []; }
  };

  // PR authors — ALL-TIME for privilege/membership detection (cheap; PRs are bounded).
  // Membership is a durable fact, so we don't time-box it. Activity counts (prs++)
  // are still restricted to the last 12 months.
  const pulls = await safe(`/repos/${o}/${r}/pulls`, {
    params: { state: 'all', sort: 'created', direction: 'desc' }, max: 60,
  });
  for (const p of pulls) {
    bump(map, p.user?.login, p.user?.type, p.author_association, full);
    if (p.updated_at >= SINCE) { const e = map.get(p.user?.login); if (e) e.prs++; }
  }

  // issues (also returns PRs) — supports `since`; gives issue authors
  const issues = await safe(`/repos/${o}/${r}/issues`, {
    params: { state: 'all', sort: 'updated', direction: 'desc', since: SINCE }, max: 30,
  });
  for (const it of issues) {
    bump(map, it.user?.login, it.user?.type, it.author_association, full);
    const e = map.get(it.user?.login); if (e && !it.pull_request) e.issues++;
  }

  // issue + PR-review comments — richest source of "who shows a MEMBER badge"
  for (const ep of ['issues/comments', 'pulls/comments']) {
    const comments = await safe(`/repos/${o}/${r}/${ep}`, {
      params: { sort: 'updated', direction: 'desc', since: SINCE }, max: 30,
    });
    for (const c of comments) {
      bump(map, c.user?.login, c.user?.type, c.author_association, full);
      const e = map.get(c.user?.login); if (e) e.comments++;
    }
  }
}

// ---- step 4: per-person enrichment ---------------------------------------
const ENRICH_Q = `
query($login:String!, $from:DateTime!, $to:DateTime!) {
  user(login:$login) {
    login name avatarUrl bio company location url followers { totalCount } createdAt
    contributionsCollection(from:$from, to:$to) {
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      pullRequestContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      pullRequestReviewContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      issueContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      contributionCalendar { totalContributions weeks { contributionDays { contributionCount } } }
    }
  }
}`;

const sumEns = (arr, orgPrefix) =>
  (arr || []).reduce((s, x) => s + (x.repository.nameWithOwner.startsWith(orgPrefix) ? x.contributions.totalCount : 0), 0);
const ensRepoList = (arr, orgPrefix) =>
  (arr || []).filter((x) => x.repository.nameWithOwner.startsWith(orgPrefix))
    .map((x) => ({ repo: x.repository.nameWithOwner.split('/')[1], n: x.contributions.totalCount }))
    .sort((a, b) => b.n - a.n);

async function enrich(member) {
  const orgPrefix = `${ORG}/`;
  const d = await graphql(ENRICH_Q, { login: member.login, from: FROM, to: TO });
  const u = d && d.user;
  if (!u) return null;
  const c = u.contributionsCollection;

  const ensCommits = sumEns(c.commitContributionsByRepository, orgPrefix);
  const ensPRs = sumEns(c.pullRequestContributionsByRepository, orgPrefix);
  const ensReviews = sumEns(c.pullRequestReviewContributionsByRepository, orgPrefix);
  const ensIssues = sumEns(c.issueContributionsByRepository, orgPrefix);

  const totalCommits = c.totalCommitContributions;
  const totalPRs = c.totalPullRequestContributions;
  const totalReviews = c.totalPullRequestReviewContributions;
  const totalIssues = c.totalIssueContributions;

  const ensWeighted = ensCommits * W.commits + ensPRs * W.prs + ensReviews * W.reviews + ensIssues * W.issues;
  const totalWeighted = totalCommits * W.commits + totalPRs * W.prs + totalReviews * W.reviews + totalIssues * W.issues;
  const ensShare = totalWeighted > 0 ? ensWeighted / totalWeighted : 0;

  // weekly activity sparkline (overall public contributions, 0..52)
  const weeks = (c.contributionCalendar.weeks || []).map((w) =>
    w.contributionDays.reduce((s, day) => s + day.contributionCount, 0));

  return {
    login: u.login,
    name: u.name || u.login,
    avatar: u.avatarUrl,
    bio: u.bio || '',
    company: u.company || '',
    location: u.location || '',
    url: u.url,
    followers: u.followers.totalCount,
    createdAt: u.createdAt,
    assoc: member.assoc,
    assocSeen: [...member.assocSeen].filter((a) => a !== 'NONE'),
    isPublicMember: member.isPublicMember,
    privilege: member.assoc === 'OWNER' ? 'Owner'
      : member.assoc === 'MEMBER' ? (member.isPublicMember ? 'Public member' : 'Private member')
      : member.assoc === 'COLLABORATOR' ? 'Collaborator (write)'
      : 'Contributor',
    reposSeen: [...member.repos].length,
    // ENS-specific (last 12 mo)
    ensCommits, ensPRs, ensReviews, ensIssues,
    ensRepos: ensRepoList(c.commitContributionsByRepository, orgPrefix).slice(0, 12),
    ensRepoCount: ensRepoList(c.commitContributionsByRepository, orgPrefix).length,
    // overall (last 12 mo)
    totalCommits, totalPRs, totalReviews, totalIssues,
    privateContribs: c.restrictedContributionsCount,
    calTotal: c.contributionCalendar.totalContributions,
    weeks,
    // derived
    ensShare,
    score: ensWeighted,
  };
}

// ---- step 5: render -------------------------------------------------------
function render(payload) {
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return HTML_TEMPLATE.replace('/*__DATA__*/', json);
}

// ---- main -----------------------------------------------------------------
async function main() {
  ensureDirs();
  log(`\nENS activity scan — org=${ORG}  window=${FROM.slice(0, 10)} → ${TO.slice(0, 10)}\n`);

  const [repos, publicMembersRaw] = await Promise.all([
    listRepos(),
    restPaginate(`/orgs/${ORG}/public_members`),
  ]);
  const publicMembers = new Set(publicMembersRaw.map((m) => m.login));
  log(`  ${publicMembers.size} public org members (the ones the org page shows)`);

  log(`• scanning author_association across ${repos.length} repos…`);
  const assoc = new Map();
  let done = 0;
  await pMap(repos, async (repo) => {
    await scanRepo(repo, assoc);
    done++;
    if (done % 10 === 0 || done === repos.length) log(`  scanned ${done}/${repos.length} repos · ${assoc.size} logins · ${apiCalls} calls (${cacheHits} cached)`);
  });

  // mark public membership; pick privileged population
  for (const e of assoc.values()) e.isPublicMember = publicMembers.has(e.login);
  // anyone tagged a public member should rank at least MEMBER
  for (const login of publicMembers) {
    const e = assoc.get(login);
    if (e && e.rank < 3) { e.rank = 3; e.assoc = 'MEMBER'; e.assocSeen.add('MEMBER'); }
  }

  // full roster (everyone non-bot we saw) + association distribution, for transparency
  const allHumans = [...assoc.values()].filter((e) => !isBot(e.login));
  const dist = {};
  for (const e of allHumans) dist[e.assoc] = (dist[e.assoc] || 0) + 1;
  log('  association distribution: ' +
    Object.entries(dist).sort((a, b) => (ASSOC_RANK[b[0]] || 0) - (ASSOC_RANK[a[0]] || 0))
      .map(([k, v]) => `${k}=${v}`).join('  '));
  const roster = allHumans
    .map((e) => ({
      login: e.login, assoc: e.assoc, assocSeen: [...e.assocSeen].filter((a) => a !== 'NONE'),
      isPublicMember: e.isPublicMember, repos: e.repos.size, prs: e.prs, issues: e.issues, comments: e.comments,
    }))
    .sort((a, b) => (ASSOC_RANK[b.assoc] || 0) - (ASSOC_RANK[a.assoc] || 0) || b.repos - a.repos);

  const population = [...assoc.values()].filter((e) => e.rank >= PRIVILEGED_MIN);
  log(`\n• privileged population: ${population.length} logins (rank ≥ ${PRIVILEGED_MIN})`);
  log(`  of which beyond the public ${publicMembers.size}: ${population.filter((e) => !e.isPublicMember).length}`);

  log(`• enriching ${population.length} people with last-12-month activity…`);
  let en = 0;
  const enriched = (await pMap(population, async (m) => {
    let e = null;
    try { e = await enrich(m); }
    catch (err) { log(`  ! enrich ${m.login} failed: ${err.message.split(' for ')[0]}`); }
    en++;
    if (en % 10 === 0 || en === population.length) log(`  enriched ${en}/${population.length}`);
    return e;
  })).filter(Boolean);

  enriched.sort((a, b) => b.score - a.score);
  enriched.forEach((p, i) => { p.rankNo = i + 1; });

  // summary
  const sum = (k) => enriched.reduce((s, p) => s + p[k], 0);
  const summary = {
    org: ORG,
    generatedAt: now.toISOString(),
    windowFrom: FROM, windowTo: TO,
    repoCount: repos.length,
    publicMemberCount: publicMembers.size,
    publicMembers: [...publicMembers].sort(),
    peopleCount: enriched.length,
    hiddenCount: enriched.filter((p) => !p.isPublicMember).length,
    privateMembers: enriched.filter((p) => p.assoc === 'MEMBER' && !p.isPublicMember).length,
    collaborators: enriched.filter((p) => p.assoc === 'COLLABORATOR').length,
    owners: enriched.filter((p) => p.assoc === 'OWNER').length,
    totalEnsCommits: sum('ensCommits'),
    totalEnsPRs: sum('ensPRs'),
    totalEnsReviews: sum('ensReviews'),
    weights: W,
  };

  summary.rosterSize = roster.length;
  summary.distribution = dist;
  const payload = { summary, people: enriched, roster };
  fs.writeFileSync(path.join(OUT_DIR, 'data.json'), JSON.stringify(payload, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), render(payload));

  log(`\n✓ done.  ${apiCalls} API calls (${cacheHits} from cache)`);
  log(`  people: ${summary.peopleCount}  · hidden-beyond-public: ${summary.hiddenCount}  · collaborators(write): ${summary.collaborators}  · private-members: ${summary.privateMembers}`);
  log(`  ENS last-12mo totals → commits ${summary.totalEnsCommits} · PRs ${summary.totalEnsPRs} · reviews ${summary.totalEnsReviews}`);
  log(`\n  → ${path.relative(process.cwd(), path.join(OUT_DIR, 'index.html'))}`);
  log(`  → ${path.relative(process.cwd(), path.join(OUT_DIR, 'data.json'))}\n`);

  // top 10 to terminal
  log('  Top 10 by ENS composite score:');
  for (const p of enriched.slice(0, 10)) {
    log(`   ${String(p.rankNo).padStart(2)}. ${p.login.padEnd(20)} ${String(Math.round(p.score)).padStart(6)}  ` +
        `commits ${String(p.ensCommits).padStart(4)} · PRs ${String(p.ensPRs).padStart(3)} · reviews ${String(p.ensReviews).padStart(3)} · ` +
        `ENS-share ${(p.ensShare * 100).toFixed(0)}% · ${p.privilege}`);
  }
}

// ---- HTML template (self-contained) --------------------------------------
const HTML_TEMPLATE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ENS contributors — last 12 months</title>
<style>
  :root{
    --bg:#0b0e14; --bg2:#11151f; --card:#151a26; --card2:#1b2130; --line:#232a3a;
    --txt:#e6e9f0; --dim:#8b95a8; --dim2:#5f6b80;
    --ens:#5298ff; --ens2:#7c4dff; --gold:#f5c542; --green:#3fb950; --blue:#4493f8; --purple:#a371f7;
  }
  *{box-sizing:border-box}
  body{margin:0;background:radial-gradient(1200px 600px at 70% -10%,#15233f 0%,var(--bg) 55%);color:var(--txt);
    font:15px/1.5 ui-sans-serif,-apple-system,"Segoe UI",Roboto,Inter,sans-serif;-webkit-font-smoothing:antialiased}
  a{color:var(--ens);text-decoration:none} a:hover{text-decoration:underline}
  .wrap{max-width:1180px;margin:0 auto;padding:40px 24px 80px}
  header h1{margin:0;font-size:30px;letter-spacing:-.02em;
    background:linear-gradient(90deg,var(--ens),var(--ens2));-webkit-background-clip:text;background-clip:text;color:transparent}
  header .sub{color:var(--dim);margin-top:6px}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:28px 0 8px}
  .stat{background:linear-gradient(180deg,var(--card),var(--bg2));border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  .stat .n{font-size:26px;font-weight:700;letter-spacing:-.02em}
  .stat .l{color:var(--dim);font-size:12.5px;margin-top:2px}
  .stat .hint{color:var(--dim2);font-size:11px;margin-top:6px}
  .controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:26px 0 14px}
  .controls .grp{display:flex;gap:6px;flex-wrap:wrap}
  .chip{background:var(--card);border:1px solid var(--line);color:var(--dim);border-radius:999px;
    padding:6px 13px;font-size:12.5px;cursor:pointer;user-select:none}
  .chip:hover{color:var(--txt);border-color:#33405a}
  .chip.on{background:linear-gradient(90deg,var(--ens),var(--ens2));color:#fff;border-color:transparent}
  .controls .lbl{color:var(--dim2);font-size:11px;text-transform:uppercase;letter-spacing:.08em;margin-right:2px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px;margin-top:6px}
  .card{background:linear-gradient(180deg,var(--card),var(--card2));border:1px solid var(--line);border-radius:16px;
    padding:16px;position:relative;overflow:hidden;transition:border-color .15s,transform .15s}
  .card:hover{border-color:#34507e;transform:translateY(-2px)}
  .rankno{position:absolute;top:12px;right:14px;color:var(--dim2);font-weight:700;font-size:13px}
  .top{display:flex;gap:12px;align-items:center}
  .av{width:52px;height:52px;border-radius:50%;border:2px solid var(--line);background:var(--bg2);flex:none}
  .who .nm{font-weight:650;letter-spacing:-.01em}
  .who .ln{color:var(--dim);font-size:12.5px}
  .badges{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px}
  .b{font-size:10.5px;padding:2px 8px;border-radius:999px;border:1px solid transparent;font-weight:600}
  .b.owner{background:rgba(245,197,66,.14);color:var(--gold);border-color:rgba(245,197,66,.3)}
  .b.member{background:rgba(63,185,80,.14);color:var(--green);border-color:rgba(63,185,80,.3)}
  .b.private{background:rgba(163,113,247,.16);color:var(--purple);border-color:rgba(163,113,247,.32)}
  .b.collab{background:rgba(68,147,248,.16);color:var(--blue);border-color:rgba(68,147,248,.32)}
  .b.star{background:rgba(245,197,66,.10);color:var(--gold);border-color:rgba(245,197,66,.22)}
  .bio{color:var(--dim);font-size:12.5px;margin:11px 0 0;min-height:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .spark{margin:12px 0 4px}
  .metrics{display:flex;align-items:center;gap:14px;margin-top:10px}
  .ring{flex:none}
  .nums{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;flex:1}
  .num{background:#0e131e;border:1px solid var(--line);border-radius:10px;padding:7px 8px;text-align:center}
  .num .v{font-weight:700;font-size:16px}
  .num .k{color:var(--dim2);font-size:10px;text-transform:uppercase;letter-spacing:.05em}
  .foot{display:flex;justify-content:space-between;color:var(--dim2);font-size:11.5px;margin-top:11px;gap:8px}
  .repos{margin-top:9px;display:flex;flex-wrap:wrap;gap:5px}
  .repos .r{font-size:10.5px;color:var(--dim);background:#0e131e;border:1px solid var(--line);border-radius:6px;padding:2px 7px}
  .repos .r b{color:var(--ens);font-weight:600}
  footer{color:var(--dim2);font-size:12px;margin-top:40px;border-top:1px solid var(--line);padding-top:18px}
  .legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Who actually builds ENS</h1>
    <div class="sub" id="sub"></div>
  </header>

  <div class="stats" id="stats"></div>

  <div class="controls">
    <span class="lbl">Sort</span>
    <div class="grp" id="sorts"></div>
    <span class="lbl" style="margin-left:10px">Show</span>
    <div class="grp" id="filters"></div>
  </div>

  <div class="grid" id="grid"></div>

  <footer>
    <div id="meta"></div>
    <div class="legend">
      <span><span class="b owner">Owner</span> org owner</span>
      <span><span class="b member">Public member</span> on the org page</span>
      <span><span class="b private">Private member</span> MEMBER badge, hidden from org page</span>
      <span><span class="b collab">Collaborator</span> write access, not an org member</span>
    </div>
    <p style="margin-top:14px">“ENS-share” = the portion of a person’s public commits+PRs+reviews (last 12 months) that landed in <code id="orgname">ensdomains</code> repos.
       Composite score weights ENS commits×1, PRs×4, reviews×2, issues×0.5. Activity sparkline is overall public GitHub activity.
       Membership is inferred from <code>author_association</code> on public PRs/issues/comments — the only signal available without org-admin access.</p>
  </footer>
</div>

<script>
const PAYLOAD = /*__DATA__*/;
const { summary: S, people: P } = PAYLOAD;
const fmt = n => n>=1000 ? (n/1000).toFixed(n>=10000?0:1)+'k' : ''+n;
const esc = s => (s||'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

document.getElementById('sub').textContent =
  S.peopleCount+' people with elevated privileges across '+S.repoCount+' repos · activity '+S.windowFrom.slice(0,10)+' → '+S.windowTo.slice(0,10);

const stats = [
  {n:S.peopleCount, l:'people with commit privileges', hint:'MEMBER · COLLABORATOR · OWNER'},
  {n:S.hiddenCount, l:'beyond the public '+S.publicMemberCount, hint:'hidden members + write-access collaborators'},
  {n:S.collaborators, l:'collaborators (write access)', hint:'not listed as org members'},
  {n:S.privateMembers, l:'private members', hint:'MEMBER badge, not on org page'},
  {n:fmt(S.totalEnsCommits), l:'commits to ENS', hint:'last 12 months'},
  {n:fmt(S.totalEnsPRs)+' / '+fmt(S.totalEnsReviews), l:'PRs / reviews to ENS', hint:'last 12 months'},
];
document.getElementById('stats').innerHTML = stats.map(s=>
  '<div class="stat"><div class="n">'+s.n+'</div><div class="l">'+s.l+'</div><div class="hint">'+s.hint+'</div></div>').join('');

function ring(pct){
  const r=20,c=2*Math.PI*r,off=c*(1-pct);
  return '<svg class="ring" width="50" height="50" viewBox="0 0 50 50">'+
    '<circle cx="25" cy="25" r="'+r+'" fill="none" stroke="#0e131e" stroke-width="6"/>'+
    '<circle cx="25" cy="25" r="'+r+'" fill="none" stroke="url(#g)" stroke-width="6" stroke-linecap="round" '+
      'stroke-dasharray="'+c+'" stroke-dashoffset="'+off+'" transform="rotate(-90 25 25)"/>'+
    '<text x="25" y="29" text-anchor="middle" font-size="12" font-weight="700" fill="#e6e9f0">'+Math.round(pct*100)+'%</text>'+
    '</svg>';
}
function spark(weeks){
  if(!weeks||!weeks.length) return '';
  const w=276,h=34,max=Math.max(1,...weeks),step=w/(weeks.length-1||1);
  const pts=weeks.map((v,i)=>[i*step, h-2-(v/max)*(h-6)]);
  const line=pts.map((p,i)=>(i?'L':'M')+p[0].toFixed(1)+' '+p[1].toFixed(1)).join(' ');
  const area=line+' L '+w+' '+h+' L 0 '+h+' Z';
  return '<svg class="spark" width="100%" height="'+h+'" viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none">'+
    '<path d="'+area+'" fill="url(#sg)"/><path d="'+line+'" fill="none" stroke="url(#g)" stroke-width="1.6"/></svg>';
}
function badges(p){
  const out=[];
  if(p.assoc==='OWNER') out.push('<span class="b owner">Owner</span>');
  else if(p.assoc==='MEMBER') out.push(p.isPublicMember?'<span class="b member">Public member</span>':'<span class="b private">Private member</span>');
  else if(p.assoc==='COLLABORATOR') out.push('<span class="b collab">Collaborator · write</span>');
  if(p.isPublicMember && p.assoc!=='MEMBER') out.push('<span class="b star">On org page</span>');
  return '<div class="badges">'+out.join('')+'</div>';
}
function card(p){
  const reposHtml = (p.ensRepos||[]).slice(0,6).map(r=>'<span class="r">'+esc(r.repo)+' <b>'+r.n+'</b></span>').join('')
    + (p.ensRepoCount>6?'<span class="r">+'+(p.ensRepoCount-6)+' more</span>':'');
  return '<div class="card">'+
    '<span class="rankno">#'+p.rankNo+'</span>'+
    '<div class="top">'+
      '<img class="av" loading="lazy" src="'+esc(p.avatar)+'" alt="">'+
      '<div class="who"><div class="nm"><a href="'+esc(p.url)+'" target="_blank" rel="noopener">'+esc(p.name)+'</a></div>'+
        '<div class="ln">@'+esc(p.login)+(p.company?' · '+esc(p.company):'')+'</div>'+badges(p)+'</div>'+
    '</div>'+
    (p.bio?'<p class="bio">'+esc(p.bio)+'</p>':'')+
    spark(p.weeks)+
    '<div class="metrics">'+ring(p.ensShare)+
      '<div class="nums">'+
        '<div class="num"><div class="v">'+fmt(p.ensCommits)+'</div><div class="k">commits</div></div>'+
        '<div class="num"><div class="v">'+fmt(p.ensPRs)+'</div><div class="k">PRs</div></div>'+
        '<div class="num"><div class="v">'+fmt(p.ensReviews)+'</div><div class="k">reviews</div></div>'+
      '</div>'+
    '</div>'+
    (reposHtml?'<div class="repos">'+reposHtml+'</div>':'')+
    '<div class="foot"><span>ENS score '+Math.round(p.score)+'</span>'+
      '<span>'+fmt(p.calTotal)+' total contribs · '+fmt(p.followers)+' followers</span></div>'+
  '</div>';
}

const SORTS = [
  ['ENS score', p=>p.score],
  ['ENS-share', p=>p.ensShare],
  ['Commits', p=>p.ensCommits],
  ['PRs', p=>p.ensPRs],
  ['Reviews', p=>p.ensReviews],
  ['Followers', p=>p.followers],
];
const FILTERS = [
  ['All', ()=>true],
  ['Hidden only', p=>!p.isPublicMember],
  ['Members', p=>p.assoc==='MEMBER'||p.assoc==='OWNER'],
  ['Collaborators', p=>p.assoc==='COLLABORATOR'],
];
let sortI=0, filterI=0;
function draw(){
  const f=FILTERS[filterI][1], k=SORTS[sortI][1];
  const list=P.filter(f).slice().sort((a,b)=>k(b)-k(a));
  list.forEach((p,i)=>p.rankNo=i+1);
  document.getElementById('grid').innerHTML=list.map(card).join('');
}
document.getElementById('sorts').innerHTML=SORTS.map((s,i)=>'<span class="chip'+(i===0?' on':'')+'" data-s="'+i+'">'+s[0]+'</span>').join('');
document.getElementById('filters').innerHTML=FILTERS.map((s,i)=>'<span class="chip'+(i===0?' on':'')+'" data-f="'+i+'">'+s[0]+'</span>').join('');
document.getElementById('sorts').onclick=e=>{const i=e.target.dataset.s;if(i==null)return;sortI=+i;
  [...e.currentTarget.children].forEach((c,j)=>c.classList.toggle('on',j==i));draw();};
document.getElementById('filters').onclick=e=>{const i=e.target.dataset.f;if(i==null)return;filterI=+i;
  [...e.currentTarget.children].forEach((c,j)=>c.classList.toggle('on',j==i));draw();};
document.getElementById('meta').textContent='Generated '+new Date(S.generatedAt).toLocaleString()+' · org '+S.org+' · '+S.repoCount+' repos scanned';
document.getElementById('orgname').textContent=S.org;

// svg gradients (once)
document.body.insertAdjacentHTML('beforeend',
 '<svg width="0" height="0"><defs>'+
 '<linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#5298ff"/><stop offset="1" stop-color="#7c4dff"/></linearGradient>'+
 '<linearGradient id="sg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5298ff" stop-opacity=".35"/><stop offset="1" stop-color="#5298ff" stop-opacity="0"/></linearGradient>'+
 '</defs></svg>');
draw();
</script>
</body>
</html>`;

main().catch((e) => { log('FATAL: ' + (e.stack || e.message)); process.exit(1); });
