#!/usr/bin/env node
/**
 * Batch memory audits: one headless agent run per URL.
 *
 *   npm run batch -- [urls...] [--urls <file>] [--agent claude]
 *                    [--concurrency 2] [--out reports]
 *                    [--max-turns 80] [--dry-run] [--verbose]
 *
 * URLs come from positional arguments, a --urls file, or both; with neither,
 * urls/sample.txt is used if present. Invalid URLs are warned about and
 * skipped; ending up with zero URLs is an error.
 *
 * --verbose streams agent stdout/stderr live, each line prefixed with the
 * site slug (output is still captured to run.json either way), and echoes
 * the exact command being spawned.
 *
 * Agents: claude (default) | gemini | antigravity | codex
 * See runner/README.md for per-agent MCP setup (each CLI needs the
 * chrome-devtools MCP server configured in its own config file).
 *
 * Reports land in <out>/<agent>/<site-slug>/ so the same URL list can be run
 * through several agents and compared. Resumable: a URL is skipped if its
 * report.json already exists. Each audit uses an isolated browser profile
 * (chrome-devtools-mcp --isolated), so concurrent runs don't share state.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Claude invokes the project skill directly; the other CLIs don't read
// .claude/skills, so they're pointed at the SKILL.md file, which is plain
// markdown instructions any agent can follow.
const skillPrompt = (url, siteDir) =>
  `Read the file .claude/skills/memory-audit/SKILL.md and follow its ` +
  `instructions exactly, with these arguments: ${url} --out ${siteDir}`;

export const AGENTS = {
  claude: {
    bin: 'claude',
    prompt: (url, siteDir) => `/memory-audit ${url} --out ${siteDir}`,
    args: (prompt, { maxTurns }) => [
      '-p', prompt,
      '--output-format', 'json',
      '--max-turns', String(maxTurns),
      // Scoped permissions instead of a blanket bypass.
      '--allowedTools',
      'mcp__chrome-devtools__*,Read,Write,Edit,Glob,Grep,Bash(memlab:*),Bash(node:*),Bash(mkdir:*)',
    ],
  },
  gemini: {
    bin: 'gemini',
    prompt: skillPrompt,
    // --yolo auto-approves every tool call: run untrusted sites in a container.
    args: (prompt) => ['-p', prompt, '--yolo', '--output-format', 'json'],
  },
  antigravity: {
    bin: 'agy',
    prompt: skillPrompt,
    // No reliable JSON output mode yet; we keep raw stdout in run.json.
    args: (prompt) => ['-p', prompt, '--dangerously-skip-permissions'],
  },
  codex: {
    bin: 'codex',
    prompt: skillPrompt,
    // workspace-write keeps file edits sandboxed to the repo. If Chrome can't
    // reach the network from the sandbox, run inside a container with
    // --dangerously-bypass-approvals-and-sandbox instead.
    args: (prompt) => ['exec', '--json', '--sandbox', 'workspace-write', prompt],
  },
};

export function parseArgs(argv) {
  const out = { _: [] };
  const valueFlags = new Set(['urls', 'agent', 'concurrency', 'out', 'max-turns']);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        out[key] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (valueFlags.has(key)) {
          if (next === undefined || next.startsWith('--')) {
            throw new Error(`Missing value for --${key}`);
          }
          out[key] = next;
          i++;
        } else {
          out[key] = true;
        }
      }
    } else {
      out._.push(token);
    }
  }
  return out;
}

export function slugify(url) {
  return new URL(url).host.replace(/[^a-z0-9.-]/gi, '_');
}

export async function exists(path) {
  return access(path).then(() => true, () => false);
}

// Buffers chunks into whole lines so concurrent agents' output doesn't
// interleave mid-line, prefixing each line for attribution.
export function linePrinter(prefix, stream) {
  let buffer = '';
  const print = (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) stream.write(`${prefix}${line}\n`);
  };
  print.flush = () => {
    if (buffer) stream.write(`${prefix}${buffer}\n`);
    buffer = '';
  };
  return print;
}

export async function collectUrls(args, { defaultUrlsFile = 'urls/sample.txt', warn = console.warn } = {}) {
  const candidates = [...(args._ ?? [])];
  const urlsFile = args.urls ?? (candidates.length ? null : defaultUrlsFile);
  if (urlsFile) {
    let content = '';
    try {
      content = await readFile(urlsFile, 'utf8');
    } catch (err) {
      // The implicit sample.txt fallback is allowed to be absent;
      // an explicitly requested file is not.
      if (args.urls) {
        throw new Error(`Could not read --urls file "${urlsFile}": ${err.message}`);
      }
    }
    candidates.push(
      ...content.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    );
  }
  return candidates.filter((candidate) => {
    if (URL.canParse(candidate)) return true;
    warn(`skipping invalid URL: ${candidate}`);
    return false;
  });
}

function runAgentProcess(agent, url, siteDir, { maxTurns, verbose }) {
  const prompt = agent.prompt(url, siteDir);
  const cliArgs = agent.args(prompt, { maxTurns });
  const slug = slugify(url);
  if (verbose) console.log(`[${slug}] $ ${agent.bin} ${cliArgs.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(agent.bin, cliArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const echoOut = verbose ? linePrinter(`[${slug}] `, process.stdout) : null;
    const echoErr = verbose ? linePrinter(`[${slug}!] `, process.stderr) : null;
    child.stdout.on('data', (d) => { out += d; echoOut?.(d); });
    child.stderr.on('data', (d) => { err += d; echoErr?.(d); });
    child.on('error', reject);
    child.on('close', (code) => {
      echoOut?.flush();
      echoErr?.flush();
      code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err.slice(-500)}`));
    });
  });
}

export async function runBatch(argv = process.argv.slice(2), { log = console.log, error = console.error, warn = console.warn } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    error(err.message);
    return { exitCode: 1, failures: [] };
  }

  const agentName = args.agent ?? 'claude';
  const agent = AGENTS[agentName];
  if (!agent) {
    error(`Unknown agent "${agentName}". Choose one of: ${Object.keys(AGENTS).join(', ')}`);
    return { exitCode: 1, failures: [] };
  }

  const outDir = args.out ?? 'reports';
  const concurrency = Number(args.concurrency ?? 2);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    error(`Invalid --concurrency "${args.concurrency}". Must be a positive integer.`);
    return { exitCode: 1, failures: [] };
  }
  const maxTurns = Number(args['max-turns'] ?? 80);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    error(`Invalid --max-turns "${args['max-turns']}". Must be a positive integer.`);
    return { exitCode: 1, failures: [] };
  }
  const verbose = Boolean(args.verbose);

  let urls;
  try {
    urls = await collectUrls(args, { warn });
  } catch (err) {
    error(err.message);
    return { exitCode: 1, failures: [] };
  }

  if (!urls.length) {
    error(
      'No URLs to audit. Pass them as arguments or via a file:\n' +
      '  npm run batch -- https://example.com https://example.org\n' +
      '  npm run batch -- --urls urls/sample.txt\n' +
      '(with neither, urls/sample.txt is used if it exists)'
    );
    return { exitCode: 1, failures: [] };
  }

  log(`${urls.length} URLs via ${agentName}, concurrency ${concurrency}, output → ${outDir}/${agentName}/`);

  const queue = [...urls];
  const failures = [];
  const planned = [];

  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      const siteDir = join(outDir, agentName, slugify(url));

      if (await exists(join(siteDir, 'report.json'))) {
        log(`skip (exists)  ${url}`);
        continue;
      }
      if (args['dry-run']) {
        const prompt = agent.prompt(url, siteDir);
        const cmd = `${agent.bin} ${agent.args(prompt, { maxTurns }).join(' ')}`;
        planned.push({ url, siteDir, cmd });
        log(`would run      ${cmd}`);
        continue;
      }

      await mkdir(siteDir, { recursive: true });
      log(`auditing       ${url}`);
      try {
        const result = await runAgentProcess(agent, url, siteDir, { maxTurns, verbose });
        await writeFile(join(siteDir, 'run.json'), result);
        const ok = await exists(join(siteDir, 'report.json'));
        log(`${ok ? 'done' : 'NO REPORT'}     ${url}`);
        if (!ok) failures.push({ url, reason: 'finished without report.json' });
      } catch (err) {
        failures.push({ url, reason: String(err) });
        error(`failed         ${url}: ${err}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));

  log(`Done. ${failures.length} failure(s).`);
  if (failures.length) {
    log(failures.map((f) => `  ${f.url}: ${f.reason}`).join('\n'));
    return { exitCode: 1, failures, planned };
  }
  return { exitCode: 0, failures, planned };
}

const isMain = Boolean(
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
);

if (isMain) {
  const { exitCode } = await runBatch(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
