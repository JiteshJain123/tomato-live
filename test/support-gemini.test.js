import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { client, newCity, startServers } from './helpers.js';

// A stand-in for the Gemini API: first it asks for a tool, then it says whatever the test chose.
let servers, api, fake, reply;
let requests = [];
before(async () => {
  fake = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, key: req.headers['x-goog-api-key'], body });
    const answered = body.contents.at(-1).parts.some((p) => p.functionResponse);
    const parts = answered ? [{ text: reply.text }] : [{ functionCall: { id: 'call_1', name: 'get_order_status', args: {} }, thoughtSignature: 'sig' }];
    res.writeHead(reply.http ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.http ? { error: { message: 'quota' } } : { candidates: [{ content: { role: 'model', parts } }] }));
  }).listen(4140);
  servers = await startServers([4132], { GEMINI_API_KEY: 'test-key', GEMINI_BASE_URL: 'http://127.0.0.1:4140' });
  api = client(servers.urls[0]);
});
after(() => { servers.stop(); fake.close(); });

const ask = async (r) => {
  [reply, requests] = [r, []];
  const { customers: [c], restaurants: [rest] } = await api.actors(0, newCity());
  const { body: order } = await api.order(c, rest);
  await api.webhook(api.paid(order));
  return (await api.post('/api/support/ask', c.token, { question: 'What did I order?', order_id: order.id })).body;
};

test('Gemini gets the real tool result, with its signature sent back', async () => {
  const body = await ask({ text: 'You ordered Masala Dosa, and it is being prepared.' });
  assert.equal(body.source, 'gemini');
  assert.match(requests[0].url, /models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(requests[0].key, 'test-key');
  const sent = JSON.stringify(requests[1].body.contents);
  assert.match(sent, /"thoughtSignature":"sig"/);
  assert.match(sent, /"id":"call_1".*Masala Dosa/);
});

test('an invented status from Gemini is replaced', async () => {
  const body = await ask({ text: 'It has been delivered!' });
  assert.deepEqual([body.source, body.status], ['data', 'ACCEPTED']);
});

test('when Gemini is over its limit the customer still gets a true answer', async () => {
  const body = await ask({ text: '', http: 429 });
  assert.deepEqual([body.source, body.status], ['data', 'ACCEPTED']);
});
