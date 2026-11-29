#!/usr/bin/env node
/**
 * Merge report.json files (any depth under the reports dir — the batch
 * runner writes reports/<agent>/<site>/report.json) into a cross-site
 * summary: leak-category frequency, severity distribution, suspected
 * libraries, and a per-agent breakdown for cross-agent comparison.
 *
 *   node aggregate/aggregate.mjs [--reports reports] [--out reports/summary.md]
 */
import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export function tally(items, keyFn) {
  const counts = new Map();
  for (const item of items) {
    const k = keyFn(item) ?? 'unknown';
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

export function pct(n, total) {
  return total ? `${Math.round((n / total) * 100)}%` : '–';
}

export function table(rows, total) {
  return ['| | count | share |', '|---|---|---|']
    .concat(rows.map(([k, n]) => `| ${k} | ${n} | ${pct(n, total)} |`))
    .join('\n');
}

export function argValue(flag, argv = process.argv) {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

export function formatSummary(sites) {
  const completed = sites.filter((s) => s.status === 'completed' || s.status === 'partial');
  const findings = completed.flatMap((s) =>
    (s.findings ?? []).map((f) => ({ ...f, url: s.url, agent: s.agent, framework: s.page?.framework }))
  );

  const byCategory = tally(findings, (f) => f.category);
  const bySeverity = tally(findings, (f) => f.severity);
  const byLibrary = tally(findings.filter((f) => f.suspectedLibrary), (f) => f.suspectedLibrary);
  const byAgent = tally(findings, (f) => f.agent);
  const agentsSeen = new Set(sites.map((s) => s.agent));
  const sitesWithLeaks = new Set(findings.map((f) => f.url)).size;

  const md = `# Memory leak survey summary

- Audit runs: ${sites.length} (${completed.length} completed, ${sites.length - completed.length} blocked/errored)
- Sites with at least one finding: ${sitesWithLeaks} (${pct(sitesWithLeaks, completed.length)})
- Total findings: ${findings.length}

## Findings by category
${table(byCategory, findings.length)}

## Findings by severity
${table(bySeverity, findings.length)}

## Suspected libraries
${byLibrary.length ? table(byLibrary, findings.length) : '_none identified yet_'}
${agentsSeen.size > 1 ? `\n## Findings by agent\n${table(byAgent, findings.length)}\n` : ''}`;

  return { md, completed, findings, byCategory, bySeverity, byLibrary, byAgent, agentsSeen, sitesWithLeaks };
}

export async function aggregateReports({ reportsDir = 'reports', outFile = join(reportsDir, 'summary.md') } = {}) {
  const sites = [];
  const entries = await readdir(reportsDir, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || entry.name !== 'report.json') continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    try {
      const report = JSON.parse(await readFile(path, 'utf8'));
      // reports/<agent>/<site>/report.json — first path segment under the
      // reports dir is the agent name (older flat layouts fall back to "claude").
      const rel = relative(reportsDir, path).split(sep);
      report.agent = rel.length > 2 ? rel[0] : 'claude';
      sites.push(report);
    } catch {
      /* unreadable report — skip */
    }
  }

  if (!sites.length) {
    throw new Error(`No report.json files found under ${reportsDir}/ — run an audit first.`);
  }

  const summary = formatSummary(sites);
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, summary.md);
  return { sites, outFile, ...summary };
}

const isMain = Boolean(
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
);

if (isMain) {
  const reportsDir = argValue('--reports') ?? 'reports';
  const outFile = argValue('--out') ?? join(reportsDir, 'summary.md');
  try {
    const result = await aggregateReports({ reportsDir, outFile });
    console.log(result.md);
    console.log(`→ written to ${result.outFile}`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
