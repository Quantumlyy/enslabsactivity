#!/usr/bin/env node
// cost-illustration.mjs
// Illustrative "cost per commit" for ENS Labs, matching the Q1 2026 income
// statement window (Jan 1 – Mar 31, 2026) to commits actually made in that
// same window. Reads the privileged team from out/data.json and queries each
// person's ENS contributions for Q1 2026 via GraphQL.
//
// This is ILLUSTRATIVE, not an accounting figure. Caveats printed at the end.

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ORG = 'ensdomains';

// ---- Q1 2026 financials, transcribed from the income statement -------------
const FIN = {
  label: 'ENS Labs — Q1 2026 (Jan 1 – Mar 31, 2026)',
  income: 771258.86,                      // ENSv2 Development Funding Stream
  employeeComp: 1719901.29,               // Employee Compensation & Benefits
  professionalServices: 310907.62,        // contractors
  itHosting: 103739.07,
  travel: 201591.89,
  marketing: 53688.56,
  office: 34318.77,
  insurance: 8924.22,
  bankFees: 755.74,
  get totalExpenses() {
    return this.employeeComp + this.professionalServices + this.itHosting + this.travel +
           this.marketing + this.office + this.insurance + this.bankFees;
  },
};

// Q1 2026 window (UTC). "As of March 31, 2026".
const FROM = '2026-01-01T00:00:00Z';
const TO = '2026-03-31T23:59:59Z';

const TOKEN = execSync('gh auth token', { encoding: 'utf8' }).trim();
const HEADERS = {
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
  'User-Agent': 'ens-cost-illustration',
};

const Q = `
query($login:String!, $from:DateTime!, $to:DateTime!) {
  user(login:$login){
    contributionsCollection(from:$from, to:$to){
      commitContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      pullRequestContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
      pullRequestReviewContributionsByRepository(maxRepositories:100){ repository{ nameWithOwner } contributions{ totalCount } }
    }
  }
}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function gql(login) {
  for (let attempt = 1; attempt <= 6; attempt++) {
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ query: Q, variables: { login, from: FROM, to: TO } }),
    });
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
      await sleep(Math.min(15000, 600 * 2 ** attempt)); continue;
    }
    const j = await res.json();
    return j.data && j.data.user && j.data.user.contributionsCollection;
  }
  return null;
}
const sumEns = (arr) => (arr || []).reduce((s, x) =>
  s + (x.repository.nameWithOwner.startsWith(ORG + '/') ? x.contributions.totalCount : 0), 0);

const money = (n) => '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
const money2 = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function main() {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'out', 'data.json'), 'utf8'));
  const team = data.people.map((p) => ({ login: p.login, name: p.name, privilege: p.privilege }));

  process.stderr.write(`Querying Q1 2026 ENS commits for ${team.length} team members…\n`);
  let commits = 0, prs = 0, reviews = 0;
  const rows = [];
  for (const m of team) {
    const c = await gql(m.login);
    const cm = sumEns(c && c.commitContributionsByRepository);
    const pr = sumEns(c && c.pullRequestContributionsByRepository);
    const rv = sumEns(c && c.pullRequestReviewContributionsByRepository);
    commits += cm; prs += pr; reviews += rv;
    rows.push({ ...m, commits: cm, prs: pr, reviews: rv });
  }
  rows.sort((a, b) => b.commits - a.commits);
  const q1Contribs = commits + prs + reviews;

  // Annualized basis (per request): take the ENTIRE Q1 spend, annualize ×4,
  // and divide by the team's trailing-12-month ENS output (the dashboard headline).
  const annualOpex = FIN.totalExpenses * 4;
  const annualPayroll = FIN.employeeComp * 4;
  const annCommits = data.summary.totalEnsCommits;   // trailing 12 mo, 16-person team
  const annPRs = data.summary.totalEnsPRs;
  const annReviews = data.summary.totalEnsReviews;
  const annContribs = annCommits + annPRs + annReviews;

  const cpcOpex = annualOpex / annCommits;
  const cpcPayroll = annualPayroll / annCommits;
  const cpContribOpex = annualOpex / annContribs;

  const out = [];
  const p = (s = '') => out.push(s);
  p('');
  p('  ' + FIN.label);
  p('  ' + '─'.repeat(66));
  p('  Total Operating Expenses (Q1)        ' + money2(FIN.totalExpenses).padStart(18));
  p('  → annualized run-rate (Q1 × 4)       ' + money2(annualOpex).padStart(18));
  p('  Employee Comp (Q1) → annualized      ' + money2(annualPayroll).padStart(18));
  p('');
  p('  ENS output — commits to ensdomains/* (16-person privileged team)');
  p('  ' + '─'.repeat(66));
  p(`  Q1 2026 actual                       ${String(commits).padStart(6)} commits · ${q1Contribs} contributions`);
  p(`  Trailing 12 months (annual)          ${String(annCommits).padStart(6)} commits · ${annContribs} contributions`);
  p('');
  p('  ILLUSTRATIVE annualized cost per commit  (annualized spend ÷ annual commits)');
  p('  ' + '─'.repeat(66));
  p(`  Total operating expenses             ${money(cpcOpex).padStart(12)} / commit   (${money(annualOpex)} ÷ ${annCommits})`);
  p(`  Employee compensation only           ${money(cpcPayroll).padStart(12)} / commit`);
  p(`  Total opex, per contribution         ${money(cpContribOpex).padStart(12)} / contribution`);
  p('');
  p('  Top contributors, Q1 2026:');
  for (const r of rows.slice(0, 8)) {
    if (!r.commits && !r.prs && !r.reviews) continue;
    p(`   ${r.login.padEnd(18)} ${String(r.commits).padStart(4)} commits · ${String(r.prs).padStart(3)} PRs · ${String(r.reviews).padStart(3)} reviews`);
  }
  p('');
  process.stderr.write(out.join('\n') + '\n');

  const result = {
    window: { from: FROM, to: TO, label: FIN.label },
    basis: 'annualized (Q1 × 4) ÷ trailing-12-month commits',
    financials: {
      income: FIN.income, employeeComp: FIN.employeeComp,
      professionalServices: FIN.professionalServices, totalExpenses: FIN.totalExpenses,
    },
    annualized: { opex: annualOpex, payroll: annualPayroll },
    q1Output: { commits, prs, reviews, contributions: q1Contribs, teamSize: team.length },
    annualOutput: { commits: annCommits, prs: annPRs, reviews: annReviews, contributions: annContribs },
    costPerCommit: { totalOpexAnnualized: cpcOpex, payrollAnnualized: cpcPayroll },
    costPerContribution: { totalOpexAnnualized: cpContribOpex },
    rows,
  };
  fs.writeFileSync(path.join(ROOT, 'out', 'cost.json'), JSON.stringify(result, null, 2));
  process.stderr.write('  → out/cost.json\n');

  injectIntoDashboard(result);
}

// Inject a self-contained "illustrative economics" panel into out/index.html.
// Decoupled from the main render: builds its own DOM using the existing CSS,
// and is idempotent (re-running replaces the prior injection).
function injectIntoDashboard(r) {
  const htmlPath = path.join(ROOT, 'out', 'index.html');
  let html;
  try { html = fs.readFileSync(htmlPath, 'utf8'); }
  catch { process.stderr.write('  (no out/index.html to inject into — skipping)\n'); return; }

  const panel = {
    annualOpex: r.annualized.opex,
    q1Opex: r.financials.totalExpenses,
    annCommits: r.annualOutput.commits,
    annContribs: r.annualOutput.contributions,
    teamSize: r.q1Output.teamSize,
    cpcOpex: r.costPerCommit.totalOpexAnnualized,
    cpcPayroll: r.costPerCommit.payrollAnnualized,
    cpContrib: r.costPerContribution.totalOpexAnnualized,
  };
  const json = JSON.stringify(panel).replace(/</g, '\\u003c');

  const script = `<script id="cost-inject">(function(){
  var C=${json};
  var old=document.getElementById('econ-panel'); if(old) old.remove();
  var m=function(n){return '$'+Math.round(n).toLocaleString('en-US');};
  var k=function(n){return n>=1e6?'$'+(n/1e6).toFixed(2)+'M':m(n);};
  var el=document.createElement('div'); el.id='econ-panel';
  el.style.cssText='margin:26px 0 4px;background:linear-gradient(180deg,#151a26,#11151f);border:1px solid #2a3550;border-left:3px solid #7c4dff;border-radius:16px;padding:18px 20px';
  el.innerHTML=
   '<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">'+
     '<div style="font-weight:650;letter-spacing:-.01em">Illustrative cost per commit <span style="color:#5f6b80;font-weight:400">· annualized (Q1 2026 × 4)</span></div>'+
     '<div style="color:#5f6b80;font-size:12px">'+k(C.q1Opex)+'/qtr → '+k(C.annualOpex)+'/yr opex · '+C.annCommits+' commits/yr · '+C.teamSize+'-person team</div>'+
   '</div>'+
   '<div class="stats" style="margin:14px 0 0">'+
     '<div class="stat"><div class="n">'+m(C.cpcOpex)+'</div><div class="l">per commit · fully loaded</div><div class="hint">'+k(C.annualOpex)+'/yr ÷ '+C.annCommits+' commits</div></div>'+
     '<div class="stat"><div class="n">'+m(C.cpcPayroll)+'</div><div class="l">per commit · payroll only</div><div class="hint">comp & benefits, annualized</div></div>'+
     '<div class="stat"><div class="n">'+m(C.cpContrib)+'</div><div class="l">per contribution · fully loaded</div><div class="hint">counting PRs + reviews too</div></div>'+
   '</div>'+
   '<div style="color:#5f6b80;font-size:11.5px;margin-top:12px">Illustrative only. Denominator = the 16 privileged accounts’ commits to <code>ensdomains/*</code> over the trailing 12 months; numerator = ENS Labs’ entire Q1 2026 operating expenses annualized ×4. Excludes external contributors’ output (which would lower the figure) and any work in private repos.</div>';
  var anchor=document.querySelector('.controls');
  if(anchor&&anchor.parentNode) anchor.parentNode.insertBefore(el,anchor); else document.querySelector('.wrap').appendChild(el);
})();<\/script>`;

  // strip any prior injection, then add fresh before </body>.
  // NOTE: use a function replacer — `script` contains `$'` (in '$'+...), which
  // String.replace would otherwise treat as the "match suffix" special pattern.
  html = html.replace(/<script id="cost-inject">[\s\S]*?<\/script>/, '');
  html = html.replace('</body>', () => script + '\n</body>');
  fs.writeFileSync(htmlPath, html);
  process.stderr.write('  → injected economics panel into out/index.html\n');
}
main().catch((e) => { process.stderr.write('FATAL: ' + e.stack + '\n'); process.exit(1); });
