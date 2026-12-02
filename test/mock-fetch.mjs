import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const { feed, telegram, cloud, failures = [], failedStore = false } = JSON.parse(process.env.TEST_SCENARIO);
let stateWrites = 0;
let sends = 0;
const log = (value) => appendFileSync(process.env.TEST_TRACE, JSON.stringify(value) + '\n');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === 'cloud.test') {
    if (url.pathname.startsWith('/rest/')) return json({}, 406);
    if (init.method === 'GET') return json(JSON.parse(readFileSync(process.env.TEST_CLOUD, 'utf8')));
    stateWrites++;
    log({ stage: 'storage', write: stateWrites });
    if (failures.includes(stateWrites)) throw new TypeError('fetch failed');
    writeFileSync(process.env.TEST_CLOUD, init.body);
    return json({});
  }
  if (url.hostname === 'api.telegram.org') {
    const method = url.pathname.split('/').at(-1);
    const payload = JSON.parse(init.body);
    sends++;
    const state = cloud ? process.env.TEST_CLOUD : process.env.DATA_FILE;
    log({ stage: 'telegram', method, text: payload.text ?? payload.caption, queued: JSON.parse(readFileSync(state, 'utf8')).pending.length });
    const event = telegram[sends - 1];
    if (event === 'network') throw new TypeError('fetch failed');
    if (event === 'reject') return json({ ok: false }, 400);
    if (event === 'rate') return json({ ok: false }, 429);
    if (event === 'ambiguous') return json({ ok: true });
    return json({ ok: true, result: { message_id: sends } });
  }
  if (url.hostname === 'www.cypresscraft.com') return failedStore ? json({}, 503) : json({ products: feed });
  if (url.hostname === 'www.hiproof.com') return json({ products: [] });
  throw new Error('Unexpected test network destination');
};
