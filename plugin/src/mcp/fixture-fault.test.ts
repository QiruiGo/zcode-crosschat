import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  FixtureFault,
  callToolWithWire,
  connectToolClient,
  createTemporaryFixtureRoot,
  expectFixtureFault,
  withFixtureTimeout,
  type ToolClientConnection,
} from '../test-setup/mcp-client.js';

const roots: string[] = [];
const connections: ToolClientConnection[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'xc-fixture-fault-'));
  roots.push(root);
  return root;
}

it('classifies a throwing registrar as a registration fixture fault', async () => {
  const root = temporaryRoot();
  await expectFixtureFault('registration', () => connectToolClient({
    stateRoot: join(root, '.crosschat'),
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false' },
  }, {
    transportSessionId: 'fault-registration',
    register() { throw new Error('registrar exploded'); },
  }));
});

it('classifies a missing tool as a fixture fault rather than a business red test', async () => {
  const root = temporaryRoot();
  const connection = await connectToolClient({
    stateRoot: join(root, '.crosschat'),
    workspace: root,
    env: { XC_MESSAGING_DIR: join(root, 'peers'), XC_WAKE_ENABLED: 'false' },
  }, { transportSessionId: 'fault-missing-tool' });
  connections.push(connection);
  await expectFixtureFault('missing-tool', () => callToolWithWire(connection, 'xc_not_registered', {}));
});

it('classifies explicit temporary-root validation and creation failures', async () => {
  const root = temporaryRoot();
  const notADirectory = join(root, 'file');
  writeFileSync(notADirectory, 'x');
  await expectFixtureFault('temp-root', () => createTemporaryFixtureRoot('xc-fixture-', notADirectory));
  const valid = createTemporaryFixtureRoot('xc-fixture-valid-');
  roots.push(valid);
  expect(valid).toContain('xc-fixture-valid-');
});

it('classifies timeout and clears its timer on success', async () => {
  await expectFixtureFault('timeout', () => withFixtureTimeout(new Promise<void>(() => undefined), 5, 'hung fixture'));
  expect(await withFixtureTimeout(Promise.resolve('ready'), 1000, 'ready fixture')).toBe('ready');
});

it('does not relabel an ordinary business error as a fixture fault', async () => {
  const error = new Error('business assertion');
  expect(error).not.toBeInstanceOf(FixtureFault);
  await expect(expectFixtureFault('registration', () => { throw error; })).rejects.toThrow('business assertion');
});
