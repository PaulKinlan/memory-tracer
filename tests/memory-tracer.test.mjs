import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AGENTS,
  collectUrls,
  linePrinter,
  parseArgs,
  runBatch,
  slugify,
} from '../runner/run-batch.mjs';
import {
  aggregateReports,
  formatSummary,
  pct,
  table,
  tally,
} from '../aggregate/aggregate.mjs';
import { createSkillsServer, DEFAULT_SKILL_PATH } from '../mcp/skills-server.mjs';
import { scenarios } from '../playground/scenarios/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = new URL('..', import.meta.url);

describe('runner/run-batch.mjs', () => {
  test('parseArgs handles positional URLs, space-separated flags, --flag=value, and rejects missing values', () => {
    const parsed = parseArgs([
      'https://example.com',
      '--agent',
      'gemini',
      '--concurrency=4',
      '--max-turns',
      '20',
      '--dry-run',
      '--verbose',
    ]);
    assert.deepEqual(parsed._, ['https://example.com']);
    assert.equal(parsed.agent, 'gemini');
    assert.equal(parsed.concurrency, '4');
    assert.equal(parsed['max-turns'], '20');
    assert.equal(parsed['dry-run'], true);
    assert.equal(parsed.verbose, true);

    assert.throws(() => parseArgs(['--agent', '--dry-run']), /Missing value for --agent/);
    assert.throws(() => parseArgs(['--out']), /Missing value for --out/);
  });

  test('slugify sanitizes host and port cleanly', () => {
    assert.equal(slugify('https://example.com/path'), 'example.com');
    assert.equal(slugify('http://localhost:8080/#timers'), 'localhost_8080');
  });

  test('linePrinter buffers partial chunks and flushes trailing content', () => {
    const written = [];
    const printer = linePrinter('[site] ', { write: (s) => written.push(s) });
    printer('hello ');
    printer('world\nsecond');
    assert.deepEqual(written, ['[site] hello world\n']);
    printer.flush();
    assert.deepEqual(written, ['[site] hello world\n', '[site] second\n']);
  });

  test('collectUrls merges positional args and --urls file, skipping comments and invalid URLs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-tracer-urls-'));
    try {
      const urlsFile = join(dir, 'urls.txt');
      await writeFile(urlsFile, '# comment\n\nhttps://a.example\nnot-a-url\nhttps://b.example/test\n');
      const warnings = [];
      const urls = await collectUrls(
        { _: ['https://c.example'], urls: urlsFile },
        { warn: (m) => warnings.push(m) }
      );
      assert.deepEqual(urls, ['https://c.example', 'https://a.example', 'https://b.example/test']);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /not-a-url/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('runBatch --dry-run plans commands, skips existing reports, and validates flags', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-tracer-batch-'));
    try {
      const existingDir = join(dir, 'claude', 'already.example');
      await mkdir(existingDir, { recursive: true });
      await writeFile(join(existingDir, 'report.json'), '{}');

      const logs = [];
      const result = await runBatch(
        ['https://already.example', 'https://fresh.example', '--out', dir, '--dry-run', '--max-turns', '12'],
        { log: (m) => logs.push(m), error: () => {}, warn: () => {} }
      );
      assert.equal(result.exitCode, 0);
      assert.equal(result.planned.length, 1);
      assert.equal(result.planned[0].url, 'https://fresh.example');
      assert.match(result.planned[0].cmd, /^claude -p \/memory-audit https:\/\/fresh\.example/);
      assert.match(result.planned[0].cmd, /--max-turns 12/);
      assert.ok(logs.some((l) => l.includes('skip (exists)')));

      const badAgent = await runBatch(['https://fresh.example', '--agent', 'unknown'], {
        log: () => {},
        error: () => {},
      });
      assert.equal(badAgent.exitCode, 1);

      const badConcurrency = await runBatch(['https://fresh.example', '--concurrency', '0', '--dry-run'], {
        log: () => {},
        error: () => {},
      });
      assert.equal(badConcurrency.exitCode, 1);
      assert.deepEqual(Object.keys(AGENTS).sort(), ['antigravity', 'claude', 'codex', 'gemini']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('CLI subprocess runs --dry-run cleanly via node runner/run-batch.mjs', async () => {
    const runnerPath = new URL('runner/run-batch.mjs', REPO_ROOT).pathname;
    const { stdout } = await execFileAsync(process.execPath, [
      runnerPath,
      'https://example.org',
      '--agent',
      'gemini',
      '--dry-run',
    ]);
    assert.match(stdout, /1 URLs via gemini/);
    assert.match(stdout, /would run\s+gemini -p/);
    assert.match(stdout, /Done\. 0 failure\(s\)\./);
  });
});

describe('aggregate/aggregate.mjs', () => {
  test('tally, pct, table, and formatSummary produce expected markdown', () => {
    assert.equal(pct(1, 4), '25%');
    assert.equal(pct(0, 0), '–');
    assert.deepEqual(tally([{ k: 'a' }, { k: 'b' }, { k: 'a' }], (x) => x.k), [
      ['a', 2],
      ['b', 1],
    ]);
    assert.match(table([['detached-dom', 2]], 2), /\| detached-dom \| 2 \| 100% \|/);

    const summary = formatSummary([
      {
        url: 'https://a.example',
        status: 'completed',
        agent: 'claude',
        findings: [{ category: 'detached-dom', severity: 'high', suspectedLibrary: 'widget-lib' }],
      },
      {
        url: 'https://b.example',
        status: 'blocked',
        agent: 'gemini',
        findings: [],
      },
    ]);
    assert.equal(summary.completed.length, 1);
    assert.equal(summary.findings.length, 1);
    assert.match(summary.md, /Audit runs: 2 \(1 completed, 1 blocked\/errored\)/);
    assert.match(summary.md, /## Findings by agent/);
    assert.match(summary.md, /widget-lib/);
  });

  test('aggregateReports extracts agent names accurately even when reportsDir has a trailing slash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-tracer-agg-'));
    try {
      await mkdir(join(dir, 'claude', 'site-a'), { recursive: true });
      await mkdir(join(dir, 'gemini', 'site-b'), { recursive: true });
      await mkdir(join(dir, 'corrupt', 'site-c'), { recursive: true });
      await writeFile(
        join(dir, 'claude', 'site-a', 'report.json'),
        JSON.stringify({
          url: 'https://site-a.example',
          status: 'completed',
          findings: [{ category: 'timer-interval', severity: 'medium' }],
        })
      );
      await writeFile(
        join(dir, 'gemini', 'site-b', 'report.json'),
        JSON.stringify({
          url: 'https://site-b.example',
          status: 'partial',
          findings: [{ category: 'event-listener', severity: 'high' }],
        })
      );
      await writeFile(join(dir, 'corrupt', 'site-c', 'report.json'), '{not-json');

      const outFile = join(dir, 'nested', 'summary.md');
      const res = await aggregateReports({ reportsDir: `${dir}/`, outFile });
      assert.equal(res.sites.length, 2);
      assert.deepEqual([...res.agentsSeen].sort(), ['claude', 'gemini']);
      const written = await readFile(outFile, 'utf8');
      assert.match(written, /\| claude \| 1 \| 50% \|/);
      assert.match(written, /\| gemini \| 1 \| 50% \|/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('CLI subprocess exits non-zero when no reports exist', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'memory-tracer-empty-'));
    try {
      const aggPath = new URL('aggregate/aggregate.mjs', REPO_ROOT).pathname;
      await assert.rejects(
        execFileAsync(process.execPath, [aggPath, '--reports', emptyDir]),
        (err) => err.code === 1 && /No report\.json files found/.test(err.stderr)
      );
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('mcp/skills-server.mjs', () => {
  test('initializes over InMemoryTransport and serves memory-audit prompt and SKILL.md resource', async () => {
    const expectedSkill = await readFile(DEFAULT_SKILL_PATH, 'utf8');
    const server = createSkillsServer();
    const client = new Client({ name: 'memory-tracer-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const prompts = await client.listPrompts();
      assert.ok(prompts.prompts.some((p) => p.name === 'memory-audit'));

      const promptRes = await client.getPrompt({
        name: 'memory-audit',
        arguments: { url: 'https://example.com', flags: '--plan-only' },
      });
      assert.equal(promptRes.messages.length, 1);
      assert.equal(promptRes.messages[0].role, 'user');
      assert.ok(promptRes.messages[0].content.text.includes('https://example.com --plan-only'));
      assert.ok(promptRes.messages[0].content.text.startsWith(expectedSkill.slice(0, 80)));

      const resources = await client.listResources();
      assert.ok(resources.resources.some((r) => r.uri === 'skill://memory-audit/SKILL.md'));

      const resourceRes = await client.readResource({ uri: 'skill://memory-audit/SKILL.md' });
      assert.equal(resourceRes.contents.length, 1);
      assert.equal(resourceRes.contents[0].mimeType, 'text/markdown');
      assert.equal(resourceRes.contents[0].text, expectedSkill);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test('starts cleanly as a stdio MCP server subprocess and responds to JSON-RPC initialize/list', async () => {
    const serverPath = new URL('mcp/skills-server.mjs', REPO_ROOT).pathname;
    const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let buffer = '';
    child.stdout.setEncoding('utf8');
    const waitForResponses = (count) =>
      new Promise((resolve, reject) => {
        const onData = (chunk) => {
          buffer += chunk;
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            if (line.trim()) responses.push(JSON.parse(line));
          }
          if (responses.length >= count) {
            child.stdout.off('data', onData);
            resolve();
          }
        };
        child.stdout.on('data', onData);
        child.once('error', reject);
      });

    try {
      const ready = waitForResponses(3);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'memory-tracer-stdio-test', version: '1.0.0' },
          },
        })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} })}\n`
      );
      await ready;

      const byId = new Map(responses.map((r) => [r.id, r]));
      assert.equal(byId.get(1).result.serverInfo.name, 'memory-tracer');
      assert.equal(byId.get(2).result.prompts[0].name, 'memory-audit');
      assert.equal(byId.get(3).result.resources[0].uri, 'skill://memory-audit/SKILL.md');
    } finally {
      child.stdin.end();
      await new Promise((resolve) => child.once('close', resolve));
    }
  });
});

describe('playground & schema consistency', () => {
  test('expected-findings.json scenarios align with playground/scenarios/index.js and report.schema.json', async () => {
    const expected = JSON.parse(
      await readFile(new URL('playground/expected-findings.json', REPO_ROOT), 'utf8')
    );
    const schema = JSON.parse(
      await readFile(new URL('schema/report.schema.json', REPO_ROOT), 'utf8')
    );
    const scenarioIds = scenarios.map((s) => s.id).sort();
    const expectedIds = expected.scenarios.map((s) => s.id).sort();
    assert.deepEqual(scenarioIds, expectedIds);

    const allowedCategories = new Set(
      schema.$defs?.finding?.properties?.category?.enum ??
      schema.definitions?.finding?.properties?.category?.enum ??
      schema.properties?.findings?.items?.properties?.category?.enum ??
      []
    );
    assert.ok(allowedCategories.size > 0, 'report.schema.json should define finding category enum');
    for (const entry of expected.scenarios) {
      assert.ok(allowedCategories.has(entry.category), `category ${entry.category} missing in schema`);
    }
  });
});
