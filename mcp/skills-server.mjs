#!/usr/bin/env node
/**
 * Minimal MCP server that distributes this project's skills to any MCP
 * client, instead of (or alongside) the per-CLI wrapper files.
 *
 * Exposes the canonical memory-audit skill two ways:
 *  - an MCP *prompt* — surfaces as a slash command in hosts that support
 *    prompt discovery (Claude Code: /mcp__memory-tracer__memory-audit,
 *    Gemini CLI similarly; Codex pending openai/codex#8342)
 *  - a skill:// *resource* — the SEP-2640 "Skills Extension" convention,
 *    so hosts that implement skills-over-MCP auto-discover the SKILL.md
 *
 * Run: node mcp/skills-server.mjs (stdio transport; registered in
 * .mcp.json / .gemini/settings.json / .codex/config.toml)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const DEFAULT_SKILL_PATH = new URL('../.claude/skills/memory-audit/SKILL.md', import.meta.url);
export const DESCRIPTION =
  'Audit a URL for memory leaks: per-site interaction test plan, ' +
  'heap-snapshot loop via chrome-devtools-mcp, memlab analysis, structured report.';

export function createSkillsServer({ skillPath = DEFAULT_SKILL_PATH } = {}) {
  const skillText = () => readFile(skillPath, 'utf8');
  const server = new McpServer({ name: 'memory-tracer', version: '0.1.0' });

  server.registerPrompt(
    'memory-audit',
    {
      description: DESCRIPTION,
      argsSchema: {
        url: z.string().describe('The URL to audit'),
        flags: z
          .string()
          .optional()
          .describe('Optional flags: --plan-only | --scenario <id> | --out <dir> | --replan'),
      },
    },
    async ({ url, flags }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text:
              `${await skillText()}\n\n---\n\n` +
              `Follow the skill above with these arguments: ${url}${flags ? ` ${flags}` : ''}`,
          },
        },
      ],
    })
  );

  server.registerResource(
    'memory-audit-skill',
    'skill://memory-audit/SKILL.md',
    {
      title: 'memory-audit skill',
      description: DESCRIPTION,
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: await skillText() }],
    })
  );

  return server;
}

const isMain = Boolean(
  process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
);

if (isMain) {
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const server = createSkillsServer();
  await server.connect(new StdioServerTransport());
}
