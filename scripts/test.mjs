import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Default run: offline protocol, write-guard and backup checks. --live adds read-only requests to Meta.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const live = process.argv.includes('--live');
const env = live ? process.env : { ...process.env, META_ADS_ENV_FILE: '/nonexistent/meta-ads.env', META_ADS_ACCOUNT_ID: '', META_ADS_ACCESS_TOKEN: '' };
const child = spawn(process.execPath, ['scripts/server.mjs'], { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let nextId = 1;
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const response = JSON.parse(line);
  pending.get(response.id)?.(response);
  pending.delete(response.id);
});
const request = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 60_000);
  pending.set(id, (response) => { clearTimeout(timer); resolve(response); });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name, args) => (await request('tools/call', { name, arguments: args })).result;
const refused = async (name, args, pattern) => {
  const result = await call(name, args);
  assert.equal(result.isError, true, `${name} must be refused`);
  assert.match(result.content[0].text, pattern);
};
const ok = { change_summary: 'guard test only', user_confirmed: true };

try {
  const init = await request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.serverInfo.name, 'meta-ads');
  const { tools } = (await request('tools/list')).result;
  assert.equal(tools.length, 10);

  for (const name of ['create', 'update', 'set_status', 'copy', 'delete']) {
    await refused(name, { id: '1', object_type: 'campaign', status: 'ACTIVE', params: { name: 'x' } }, /explicit action-time user confirmation/);
  }
  await refused('create', { object_type: 'campaign', params: { name: 'x', status: 'ACTIVE' }, ...ok }, /created PAUSED/);
  await refused('update', { id: '1', params: { status: 'ACTIVE' }, ...ok }, /Use set_status/);
  await refused('delete', { id: 'act_1/campaigns', ...ok }, /numeric Meta object ID/);
  await refused('get', { id: '../me' }, /numeric Meta object ID/);
  await refused('list', { edge: 'assigned_users' }, /Unsupported edge/);
  if (!live) await refused('list', { edge: 'campaigns' }, /credentials are missing/);
  console.log('guard checks passed');

  if (live) {
    const status = (await call('auth_status', {})).structuredContent;
    console.log(JSON.stringify({ ...status, user: status.user.error ? status.user : 'ok' }, null, 2));
    assert.equal(status.connected, true, 'token or ad account is not usable');
    const campaigns = await call('list', { edge: 'campaigns', fields: 'id,name,effective_status', limit: 3 });
    assert.notEqual(campaigns.isError, true, campaigns.content?.[0]?.text);
    console.log(`live read passed: ${campaigns.structuredContent.data.length} campaigns returned`);
  }
} finally {
  child.kill();
}

if (!live) {
  const out = mkdtempSync(path.join(tmpdir(), 'meta-ads-backup-'));
  try {
    const edges = ['campaigns', 'adsets', 'ads'];
    const previous = '[{"id":"123"}]\n';
    for (const edge of edges) writeFileSync(path.join(out, `${edge}.json`), previous);
    const read = (file) => readFileSync(path.join(out, file), 'utf8');
    const runBackup = (...options) => {
      const result = spawnSync(process.execPath, [...options, 'scripts/backup.mjs', out], {
        cwd: root, env: { ...env, META_ADS_ENV_FILE: path.join(out, 'missing.env') }, encoding: 'utf8', timeout: 10_000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 1, result.stderr);
      return JSON.parse(read('summary.json'));
    };
    const summary = runBackup();
    for (const edge of edges) {
      assert.equal(read(`${edge}.json`), previous);
      assert.equal(summary.counts[edge], undefined);
      assert.ok(summary.errors.some(({ label, error }) => label === edge && /credentials are missing/.test(error)));
    }

    const partial = runBackup('--import', './scripts/fixtures/partial-backup.mjs');
    assert.equal(partial.errors.length, 1);
    assert.equal(partial.errors[0].label, 'campaigns');
    assert.match(partial.errors[0].error, /ARCHIVED/);
    assert.equal(partial.counts.campaigns, undefined);
    assert.equal(read('campaigns.json'), previous);
    assert.deepEqual(JSON.parse(read('adsets.json')), [{ id: '456' }]);
    assert.equal(partial.counts.adsets, 1);
    assert.deepEqual(JSON.parse(read('ads.json')), []);
    assert.equal(partial.counts.ads, 0);
    console.log('backup checks passed');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
