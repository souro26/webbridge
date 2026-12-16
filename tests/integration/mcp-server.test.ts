import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to get free port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

describe('Live MCP Server over stdio', () => {
  const tempDirs: string[] = [];
  const clients: Client[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initializes, discovers all 13 tools, executes memory tools, and returns structured browser errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-mcp-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'mcp-test.sqlite');
    const port = await getFreePort();

    const serverEntry = path.resolve(process.cwd(), 'apps/mcp-server/dist/index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        WEBBRIDGE_DB_PATH: dbPath,
        WEBBRIDGE_BRIDGE_PORT: String(port),
        WEBBRIDGE_BRIDGE_TOKEN: 'mcp-test-token-123456',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'webbridge-test-client', version: '0.1.0' });
    clients.push(client);

    await client.connect(transport);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'browser_click',
      'browser_get_page',
      'browser_get_tabs',
      'browser_navigate',
      'browser_new_tab',
      'browser_new_window',
      'browser_screenshot',
      'browser_type',
      'delete_context_snapshot',
      'delete_memory',
      'delete_style_example',
      'delete_user_profile',
      'get_relevant_context',
      'get_style_examples',
      'get_user_profile',
      'save_context_snapshot',
      'save_preference',
      'save_user_feedback',
      'search_context',
      'update_memory',
      'upsert_user_profile',
    ]);

    // Save feedback -> stages pending memory -> approve -> retrieve via MCP
    const saveRes = await client.callTool({
      name: 'save_user_feedback',
      arguments: {
        taskCategory: 'email',
        originalContent: 'Dear Sir/Madam, I hope this finds you well.',
        revisedContent: 'Hi Sam, here are the API benchmark numbers.',
        extractedPreference: {
          category: 'writing_preference',
          content: 'Skip formal filler; start emails directly with the point.',
        },
      },
    });
    expect(saveRes.isError).toBeFalsy();
    const savedPayload = JSON.parse((saveRes.content[0] as { text: string }).text) as {
      pendingMemory: { id: string; approvalStatus: string };
    };
    expect(savedPayload.pendingMemory.approvalStatus).toBe('pending');

    await client.callTool({
      name: 'update_memory',
      arguments: {
        id: savedPayload.pendingMemory.id,
        approvalStatus: 'approved',
      },
    });

    const ctxRes = await client.callTool({
      name: 'get_relevant_context',
      arguments: { categories: ['writing_preference'] },
    });
    const ctxPayload = JSON.parse((ctxRes.content[0] as { text: string }).text) as {
      memories: Array<{ id: string; content: string }>;
    };
    expect(ctxPayload.memories).toHaveLength(1);
    expect(ctxPayload.memories[0]?.id).toBe(savedPayload.pendingMemory.id);

    // MND: unscoped get_relevant_context, get_style_examples, and default get_user_profile omit identity/broad collections
    await client.callTool({
      name: 'upsert_user_profile',
      arguments: {
        displayName: 'Private Name',
        professionalBackground: 'Private Bio',
        writingStyle: 'Concise',
      },
    });
    const profileDefault = JSON.parse(
      ((await client.callTool({ name: 'get_user_profile', arguments: {} })).content[0] as { text: string }).text,
    ) as { profile: { displayName?: string; professionalBackground?: string; writingStyle?: string } };
    expect(profileDefault.profile.displayName).toBeUndefined();
    expect(profileDefault.profile.professionalBackground).toBeUndefined();
    expect(profileDefault.profile.writingStyle).toBe('Concise');

    const profileWithId = JSON.parse(
      ((await client.callTool({ name: 'get_user_profile', arguments: { includeIdentity: true } })).content[0] as { text: string }).text,
    ) as { profile: { displayName?: string; professionalBackground?: string } };
    expect(profileWithId.profile.displayName).toBe('Private Name');
    expect(profileWithId.profile.professionalBackground).toBe('Private Bio');

    const unscopedCtx = JSON.parse(
      ((await client.callTool({ name: 'get_relevant_context', arguments: {} })).content[0] as { text: string }).text,
    ) as { memories: unknown[] };
    expect(unscopedCtx.memories).toEqual([]);

    const unscopedExamples = JSON.parse(
      ((await client.callTool({ name: 'get_style_examples', arguments: {} })).content[0] as { text: string }).text,
    ) as { examples: unknown[] };
    expect(unscopedExamples.examples).toEqual([]);

    // MND: unapproved style examples from save_user_feedback cannot be retrieved via MCP (even with approvedOnly: false)
    const pendingExamples = JSON.parse(
      ((await client.callTool({
        name: 'get_style_examples',
        arguments: { taskCategory: 'email', approvedOnly: false },
      })).content[0] as { text: string }).text,
    ) as { examples: unknown[] };
    expect(pendingExamples.examples).toEqual([]);

    // Browser tool without extension connected returns structured TRANSPORT_DISCONNECTED
    const browserRes = await client.callTool({
      name: 'browser_get_tabs',
      arguments: {},
    });
    expect(browserRes.isError).toBe(true);
    const errPayload = JSON.parse((browserRes.content[0] as { text: string }).text) as {
      code: string;
    };
    expect(errPayload.code).toBe('TRANSPORT_DISCONNECTED');

    // Second MCP daemon instance attempting to bind the same port exits cleanly with code 1
    const secondExitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [serverEntry, '--daemon'], {
        env: {
          ...process.env,
          WEBBRIDGE_DB_PATH: path.join(dir, 'second.sqlite'),
          WEBBRIDGE_BRIDGE_PORT: String(port),
          WEBBRIDGE_BRIDGE_TOKEN: 'mcp-test-token-123456',
          WEBBRIDGE_IPC_PATH:
            process.platform === 'win32'
              ? `\\\\.\\pipe\\webbridge-conflict-${port}`
              : path.join(dir, 'conflict.sock'),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.once('exit', (code) => resolve(code));
    });
    expect(secondExitCode).toBe(1);
  }, 20_000);

  it('prints setup snippet with custom env vars via --setup without exposing secret token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-setup-test-'));
    tempDirs.push(dir);
    const serverEntry = path.resolve(process.cwd(), 'apps/mcp-server/dist/index.js');
    const secretToken = 'super-secret-do-not-print-token-123456';
    const customDb = path.join(dir, 'custom.sqlite');
    const customTokenPath = path.join(dir, 'custom-token');

    const { stdout } = await execFileAsync(process.execPath, [serverEntry, '--setup'], {
      env: {
        ...process.env,
        WEBBRIDGE_DB_PATH: customDb,
        WEBBRIDGE_TOKEN_PATH: customTokenPath,
        WEBBRIDGE_BRIDGE_TOKEN: secretToken,
        WEBBRIDGE_BRIDGE_PORT: '38111',
        WEBBRIDGE_REQUEST_TIMEOUT_MS: '25000',
      },
    });

    expect(stdout).toContain('WebBridge Local MCP Setup');
    expect(stdout).toContain('"mcpServers"');
    expect(stdout).toContain('"WEBBRIDGE_BRIDGE_PORT": "38111"');
    expect(stdout).toContain('"WEBBRIDGE_TOKEN_PATH"');
    expect(stdout).toContain('"WEBBRIDGE_DB_PATH"');
    expect(stdout).toContain('"WEBBRIDGE_REQUEST_TIMEOUT_MS": "25000"');
    expect(stdout).not.toContain(secretToken);
  });

  it('resolves @webbridge/* workspace packages when launched from an external working directory like Claude Desktop', async () => {
    const sharedPkgPath = path.resolve('packages/shared/package.json');
    const sharedPkg = JSON.parse(fs.readFileSync(sharedPkgPath, 'utf8')) as {
      exports: Record<string, { import: string }>;
    };
    for (const entry of Object.values(sharedPkg.exports)) {
      const resolvedTarget = path.resolve(path.dirname(sharedPkgPath), entry.import);
      expect(fs.existsSync(resolvedTarget)).toBe(true);
    }

    for (const pkgName of ['shared', 'browser-core', 'memory-core']) {
      const linkPath = path.resolve('apps/mcp-server/node_modules/@webbridge', pkgName);
      expect(fs.existsSync(linkPath)).toBe(true);
      expect(fs.existsSync(path.join(linkPath, 'dist/index.js'))).toBe(true);
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbridge-ext-cwd-'));
    tempDirs.push(dir);
    const serverEntry = path.resolve('apps/mcp-server/dist/index.js');

    const { stdout } = await execFileAsync(process.execPath, [serverEntry, '--setup'], {
      cwd: dir,
      env: { ...process.env },
    });

    expect(stdout).toContain('WebBridge Local MCP Setup');
  });
});
