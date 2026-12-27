import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { client, newCity, startServers } from './helpers.js';

// A stand-in for the Claude API: first it asks for a tool, then it says whatever the test chose.
let servers, api, fake, reply;
let requests = [];
before(async () => {
  fake = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const last = body.messages.at(-1);
    const toolResult = Array.isArray(last.content) && last.content.find((b) => b.type === 'tool_result');
    const content = toolResult || !reply.useTool
      ? [{ type: 'text', text: reply.text }]
      : [{ type: 'tool_use', id: 'toolu_1', name: 'get_order_status', input: {} }];
    res.writeHead(reply.http ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content,
      stop_reason: content[0].type === 'tool_use' ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }));
  }).listen(4139);
  servers = await startServers([4131], { ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:4139' });
  api = client(servers.urls[0]);
});
after(() => { servers.stop(); fake.close(); });

const ask = async (r) => {
  [reply, requests] = [r, []];
  const { customers: [c], restaurants: [rest] } = await api.actors(0, newCity());
  const { body: order } = await api.order(c, rest);
  await api.webhook(api.paid(order));
  return (await api.post('/api/support/ask', c.token, { question: 'Where is my order?', order_id: order.id })).body;
};

test('a grounded answer from the model is used, and it saw the real tool result', async () => {
  const body = await ask({ useTool: true, text: 'The restaurant is preparing your food.' });
  assert.deepEqual([body.source, body.answer], ['claude', 'The restaurant is preparing your food.']);
  assert.match(JSON.stringify(requests.at(-1).messages), /tool_result.*ACCEPTED/);
});

test('an invented status is replaced by the real one', async () => {
  const body = await ask({ useTool: true, text: 'Good news, it has been delivered!' });
  assert.deepEqual([body.source, body.status], ['data', 'ACCEPTED']);
  assert.match(body.answer, /being prepared/);
});

test('an answer without any tool call is not trusted', async () => {
  assert.equal((await ask({ useTool: false, text: 'It is being cooked.' })).source, 'data');
});

test('if the model API fails, the customer still gets a true answer', async () => {
  const body = await ask({ useTool: true, text: '', http: 400 });
  assert.deepEqual([body.source, body.status], ['data', 'ACCEPTED']);
});
