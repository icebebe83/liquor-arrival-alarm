import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mock = fileURLToPath(new URL('./mock-fetch.mjs', import.meta.url));
const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const product = (id, photo = false) => ({ id, title: `Bottle ${id}`, handle: `bottle-${id}`, images: photo ? [{src:'https://images.test/bottle.jpg'}] : [] });

function fixture(t, seed = { products: [] }) {
  const dir = mkdtempSync(join(tmpdir(), 'alert-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json');
  const cloudState = join(dir, 'cloud.json');
  const trace = join(dir, 'trace');
  for (const path of [state, cloudState]) writeFileSync(path, JSON.stringify(seed));
  return {
    read: (cloud = false) => JSON.parse(readFileSync(cloud ? cloudState : state, 'utf8')),
    run: ({ feed = [], telegram = [], cloud = false, failures = [], failedStore = false, flags = [] } = {}) => {
      writeFileSync(trace, '');
      let result;
      try {
        result = { status: 0, stdout: execFileSync(process.execPath, ['--experimental-strip-types','--import',mock,entry,...flags], {
          cwd: dir, encoding: 'utf8',
          env: { ...process.env, DATA_FILE: state, SUPABASE_URL: cloud ? 'https://cloud.test' : '', SUPABASE_SERVICE_ROLE_KEY: cloud ? 'fixture' : '', TELEGRAM_BOT_TOKEN: 'fixture', TELEGRAM_CHAT_ID: '1', DRY_RUN: '', TEST_TRACE: trace, TEST_CLOUD: cloudState, TEST_SCENARIO: JSON.stringify({ feed, telegram, cloud, failures, failedStore }) },
          stdio: ['ignore','pipe','pipe']
        }) };
      } catch (e) { result = { status: e.status, stdout: e.stdout, stderr: e.stderr }; }
      const events = readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
      return { ...result, events, sends: events.filter(x => x.stage === 'telegram') };
    }
  };
}

test('a network failure is durably queued; successful products are not sent again', t => {
  const f = fixture(t);
  const first = f.run({ feed: [product(1,true),product(2)], telegram: ['network','ok'] });
  assert.equal(first.status,1);
  assert.match(first.stderr,/Telegram sendPhoto failed: network error/);
  assert.deepEqual(first.sends.map(x => [x.method,x.queued]),[['sendPhoto',2],['sendMessage',2]]);
  assert.deepEqual(f.read().products.map(p => p.id),['2']);
  assert.deepEqual(f.read().pending.map(p => p.id),['1']);
  const retry = f.run({ feed: [product(2)] }); // #1 left the source feed.
  assert.equal(retry.status,0);
  assert.equal(retry.sends.length,1);
  assert.match(retry.sends[0].text,/Bottle 1/);
  assert.deepEqual(f.read().pending,[]);
  assert.equal(f.run({ feed: [product(1),product(2)] }).sends.length,0);
});

test('definite photo rejection falls back; no acknowledgement leaves the alert pending', t => {
  const f = fixture(t);
  const out = f.run({ feed: [product(1,true),product(2)], telegram: ['reject','ok','ambiguous'] });
  assert.equal(out.status,1);
  assert.deepEqual(out.sends.map(x => x.method),['sendPhoto','sendMessage','sendMessage']);
  assert.deepEqual(f.read().products.map(p => p.id),['1']);
  assert.deepEqual(f.read().pending.map(p => p.id),['2']);
});

test('legacy seen entries are not replayed; dry run does not save or send', t => {
  const old = { category:'Cypress Craft', id:'1', name:'Bottle 1', url:'https://www.cypresscraft.com/products/bottle-1' };
  const f = fixture(t,[old]);
  assert.equal(f.run({feed:[product(1)],flags:['--dry-run','--baseline']}).sends.length,0);
  assert.deepEqual(f.read(),[old]);
  const out = f.run({feed:[product(1),product(2)]});
  assert.equal(out.sends.length,1);
  assert.match(out.sends[0].text,/Bottle 2/);
});

test('Supabase queue write retries transient failure before Telegram', t => {
  const f = fixture(t);
  const out = f.run({feed:[product(1)],cloud:true,failures:[1]});
  assert.equal(out.status,0);
  assert.deepEqual(out.events.map(x => x.stage),['storage','storage','telegram','storage']);
  assert.deepEqual(f.read(true).pending,[]);
});

test('checkpoint failure stops additional sends and leaves pending durable', t => {
  const f = fixture(t);
  const out = f.run({feed:[product(1),product(2)],cloud:true,failures:[2,3,4]});
  assert.equal(out.status,1);
  assert.match(out.stderr,/Telegram accepted .* delivery checkpoint failed: Supabase state write failed/);
  assert.equal(out.sends.length,1);
  assert.equal(f.read(true).pending.length,2);
});

test('partial collection failure is reported even with no new products', t => {
  const f = fixture(t);
  const out = f.run({failedStore:true});
  assert.equal(out.status,1);
  assert.equal(out.sends.length,0);
});

test('rate limiting holds remaining alerts for a later run', t => {
  const f = fixture(t);
  const out = f.run({feed:[product(1),product(2)],telegram:['rate']});
  assert.equal(out.status,1);
  assert.equal(out.sends.length,1);
  assert.equal(f.read().pending.length,2);
});
