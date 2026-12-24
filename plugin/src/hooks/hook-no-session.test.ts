import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readStdinPayload: vi.fn(() => undefined),
  resolveHookContext: vi.fn(),
  resolveStateRootAnchored: vi.fn(),
  emitAdditionalContext: vi.fn(),
}));

vi.mock('./shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared.js')>();
  return {
    ...actual,
    ...mocks,
  };
});

vi.mock('../core/peerdir.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/peerdir.js')>();
  return {
    ...actual,
    resolveStateRootAnchored: mocks.resolveStateRootAnchored.mockImplementation(actual.resolveStateRootAnchored),
  };
});

const originalCwd = process.cwd();
const originalWorkspace = process.env['ZCODE_PROJECT_DIR'];
const originalProjectDir = process.env['CLAUDE_PROJECT_DIR'];
const originalSessionId = process.env['CLAUDE_SESSION_ID'];
const dirs: string[] = [];
let stateRoot = '';
let workspace = '';

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const shared = await vi.importActual<typeof import('./shared.js')>('./shared.js');
  mocks.resolveHookContext.mockImplementation(shared.resolveHookContext);
  const peerdir = await vi.importActual<typeof import('../core/peerdir.js')>('../core/peerdir.js');
  mocks.resolveStateRootAnchored.mockImplementation(peerdir.resolveStateRootAnchored);
  const base = mkdtempSync(join(tmpdir(), 'xc-hook-no-session-'));
  dirs.push(base);
  stateRoot = join(base, '.crosschat');
  workspace = join(base, 'workspace', 'nested');
  for (const dir of ['registry/sessions', 'teams/default', 'logs']) {
    mkdirSync(join(stateRoot, dir), { recursive: true });
  }
  mkdirSync(workspace, { recursive: true });
  process.chdir(workspace);
  process.env['ZCODE_PROJECT_DIR'] = workspace;
  delete process.env['CLAUDE_PROJECT_DIR'];
  delete process.env['CLAUDE_SESSION_ID'];
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalWorkspace === undefined) delete process.env['ZCODE_PROJECT_DIR'];
  else process.env['ZCODE_PROJECT_DIR'] = originalWorkspace;
  if (originalProjectDir === undefined) delete process.env['CLAUDE_PROJECT_DIR'];
  else process.env['CLAUDE_PROJECT_DIR'] = originalProjectDir;
  if (originalSessionId === undefined) delete process.env['CLAUDE_SESSION_ID'];
  else process.env['CLAUDE_SESSION_ID'] = originalSessionId;
  vi.restoreAllMocks();
  mocks.resolveHookContext.mockReset();
  mocks.resolveStateRootAnchored.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function expectSilentNoSessionImport(importHook: () => Promise<unknown>, drive?: (mod: unknown) => Promise<void>): Promise<void> {
  const stdout = vi.spyOn(process.stdout, 'write');
  const mod = await importHook();
  if (drive !== undefined) await drive(mod);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(mocks.resolveHookContext).not.toHaveBeenCalled();
  expect(mocks.resolveStateRootAnchored).not.toHaveBeenCalled();
  expect(stdout).not.toHaveBeenCalled();
  expect(mocks.emitAdditionalContext).not.toHaveBeenCalled();
  expect(readdirSync(stateRoot).sort()).toEqual(['logs', 'registry', 'teams']);
  expect(readdirSync(join(stateRoot, 'logs'))).toEqual([]);
}

it('SessionStart without a session id skips context and state-root resolution on entry and self-start', async () => {
  await expectSilentNoSessionImport(
    () => import('./session-start.js'),
    async (mod) => {
      const hook = mod as typeof import('./session-start.js');
      await expect(hook.runSessionStartHook()).resolves.toBeUndefined();
      await expect(hook.runSessionStartHookGuarded()).resolves.toBeUndefined();
    },
  );
});

it('UserPromptSubmit without a session id skips context and state-root resolution', async () => {
  await expectSilentNoSessionImport(() => import('./prompt-submit.js'));
});

it('Stop without a session id skips context, state-root resolution, and probe output', async () => {
  await expectSilentNoSessionImport(
    () => import('./stop.js'),
    async (mod) => {
      const hook = mod as typeof import('./stop.js');
      await expect(hook.runStopHook()).resolves.toBeUndefined();
      await expect(hook.runStopHookGuarded()).resolves.toBeUndefined();
    },
  );
});
