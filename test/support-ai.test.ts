import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { startStack, type Actors, type Stack } from './helpers.js';

// A stand-in for the Claude API, so the tool loop and the grounding check run without a key.
let model: Server;
let s: Stack;
let a: Actors;
let requests: any[] = [];
let finalReply: (toolResult: any) => object;

beforeAll(async () => {
  model = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const last = body.messages.at(-1).content;
      const result = Array.isArray(last) && last.find((b: any) => b.type === 'tool_result');
      const id = /Order id: (\S+)/.exec(typeof body.messages[0].content === 'string' ? body.messages[0].content : '')?.[1];
      const content = result
        ? [{ type: 'text', text: JSON.stringify(finalReply(JSON.parse(result.content))) }]
        : [{ type: 'tool_use', id: 'toolu_1', name: 'get_order_status', input: { order_id: id } }];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content,
        stop_reason: result ? 'end_turn' : 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      }));
    });
  });
  await new Promise<void>((ok) => model.listen(0, '127.0.0.1', ok));
  s = await startStack('ai', {
    AI_SUPPORT: 'auto', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
  });
  a = await s.actors({ lat: 13.08, lng: 80.27 }, 0, 1, 2);
});
afterAll(async () => { await s.stop(); model.close(); });

const ask = async (order_id: string, customer = a.customers[0]!) => {
  requests = [];
  return (await s.call('POST', '/api/support/ask', customer.token, { question: 'Where is my order?', order_id })).body;
};

it('uses the model when its answer matches the tool result', async () => {
  const order = (await s.place(a.customers[0]!, a.restaurants[0]!)).body;
  finalReply = (t) => ({ answer: `It is waiting for payment.`, order_id: t.order_id, claimed_status: t.status });
  const r = await ask(order.id);
  expect(r).toMatchObject({ engine: 'claude', answer: 'It is waiting for payment.', status: 'PLACED', order_id: order.id });
  expect(requests).toHaveLength(2);
});
it('discards an invented status and answers from the database instead', async () => {
  const order = (await s.place(a.customers[0]!, a.restaurants[0]!)).body;
  finalReply = (t) => ({ answer: 'Your rider is outside!', order_id: t.order_id, claimed_status: 'PICKED_UP' });
  const r = await ask(order.id);
  expect(r).toMatchObject({ engine: 'rules', status: 'PLACED' });
  expect(r.answer).not.toMatch(/outside/);
});
it("never shows the model someone else's order", async () => {
  const order = (await s.place(a.customers[0]!, a.restaurants[0]!)).body;
  finalReply = (t) => ({ answer: t.error, order_id: null, claimed_status: null });
  const r = await ask(order.id, a.customers[1]!);
  expect(r.status).toBeNull();
  expect(JSON.stringify(requests)).not.toContain('payment_status');
});
