import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import type { Actor } from '../lib/auth.js';
import { AppError } from '../lib/errors.js';
import { analyseDelay, type DelayReport } from './delays.js';
import { getVisibleOrder, listOrders, present, type OrderRow, type Status } from './orders.js';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

// ------------------------------------------------------------------- tools
// Both responders use exactly these. They are read-only and bound to the caller,
// so no wording of a question can reach another person's order.

interface OrderFacts {
  order_id: string; status: Status; payment_status: string; total: number; items: string[];
  rider_assigned: boolean; eta_minutes: number | null; placed_at: Date; promised_at: Date | null; delivered_at: Date | null; cancel_reason: string | null;
}

async function lookup(actor: Actor, id: string): Promise<OrderRow | null> {
  if (!UUID.test(id) || id.length !== 36) return null;
  try {
    return await getVisibleOrder(actor, id);
  } catch (e) {
    if (e instanceof AppError) return null; // missing and not-yours look the same from outside
    throw e;
  }
}

async function factsOf(o: OrderRow): Promise<OrderFacts> {
  const j = await present(o);
  return {
    order_id: o.id, status: o.status, payment_status: o.payment_status, total: o.total,
    items: o.items.map((i) => `${i.quantity} x ${i.name}`), rider_assigned: o.rider_id !== null,
    eta_minutes: j.eta_seconds === null ? null : Math.max(1, Math.round(j.eta_seconds / 60)),
    placed_at: o.placed_at, promised_at: o.promised_at, delivered_at: o.delivered_at, cancel_reason: o.cancel_reason,
  };
}

class Toolbox {
  readonly calls: { tool: string; order_id?: string; found: boolean }[] = [];
  readonly facts = new Map<string, OrderFacts>();
  readonly delays = new Map<string, DelayReport>();
  constructor(private readonly actor: Actor) {}

  async getOrder(id: string): Promise<OrderFacts | null> {
    const o = await lookup(this.actor, id);
    this.calls.push({ tool: 'get_order_status', order_id: id, found: o !== null });
    if (!o) return null;
    const f = await factsOf(o);
    this.facts.set(o.id, f);
    return f;
  }
  async getDelay(id: string): Promise<(DelayReport & { order_id: string; status: Status }) | null> {
    const o = await lookup(this.actor, id);
    this.calls.push({ tool: 'get_delay_analysis', order_id: id, found: o !== null });
    if (!o) return null;
    this.facts.set(o.id, await factsOf(o));
    const d = await analyseDelay(o);
    this.delays.set(o.id, d);
    return { order_id: o.id, status: o.status, ...d };
  }
  async listRecent() {
    const rows = await listOrders(this.actor, 5);
    this.calls.push({ tool: 'list_recent_orders', found: rows.length > 0 });
    return rows.map((o) => ({ order_id: o.id, status: o.status, placed_at: o.placed_at, total: o.total }));
  }
}

// ------------------------------------------------- deterministic responder

const SAY: Record<Status, (f: OrderFacts) => string> = {
  PLACED: () => 'Your order is placed and waiting for payment to be confirmed. The restaurant starts once payment goes through.',
  ACCEPTED: (f) => `The restaurant has accepted your order and is preparing it. Estimated delivery is in about ${f.eta_minutes} minutes.`,
  READY: (f) => f.rider_assigned
    ? `Your food is ready and a rider is on the way to collect it. Estimated delivery is in about ${f.eta_minutes} minutes.`
    : `Your food is ready and we are assigning a rider. Estimated delivery is in about ${f.eta_minutes} minutes.`,
  PICKED_UP: (f) => `Your rider has picked up your order and is heading to you. Estimated arrival is in about ${f.eta_minutes} minutes.`,
  DELIVERED: (f) => `Your order was delivered at ${f.delivered_at!.toISOString().slice(11, 16)} UTC.`,
  CANCELLED: (f) => `Your order was cancelled.${f.payment_status === 'REFUND_DUE' ? ' A refund is due to you.' : ''}`,
};

async function ruleAnswer(box: Toolbox, question: string, orderId: string | null): Promise<{ answer: string; orderId: string | null }> {
  if (!orderId) {
    const recent = await box.listRecent();
    orderId = (recent.find((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED') ?? recent[0])?.order_id ?? null;
    if (!orderId) return { answer: 'I could not find any orders on your account.', orderId: null };
  }
  const f = await box.getOrder(orderId);
  if (!f) return { answer: 'I could not find that order on your account. Please check the order id.', orderId: null };
  const where = SAY[f.status](f);
  if (!/\b(late|delay\w*|slow|long|why|waiting|overdue)\b/i.test(question)) return { answer: where, orderId };
  const d = (await box.getDelay(orderId))!;
  if (f.status === 'PLACED' || f.status === 'CANCELLED') return { answer: where, orderId };
  if (!d.late) return { answer: `Your order is not running late: it is within the time we promised. ${where}`, orderId };
  return { answer: `Your order is about ${d.late_by_minutes} minutes late because ${d.explanation}. ${where}`, orderId };
}

// -------------------------------------------------------- Claude responder

const SYSTEM = `You answer support questions for Tomato, a food delivery service. You speak to the person who is signed in.

Everything you say about an order must come from a tool result in this conversation. If the tools do not have the answer, say you do not have that information. Never guess a status, a time, a reason or a refund outcome, and never promise compensation.

- Where is my order: call get_order_status.
- Why is it late: call get_delay_analysis. If late is false, say it is not late and give the ETA.
- If no order id was given, call list_recent_orders and use the most recent order that is still active, or the most recent one if none is.
- If a tool says the order was not found, say you cannot find that order on their account.
- You cannot change, cancel or refund orders.

Reply in one to three plain sentences, in the language of the question, with minutes rather than timestamps where possible. Set order_id and claimed_status to the order you described and the status you gave for it, or null if you described none.`;

const idInput = {
  type: 'object' as const,
  properties: { order_id: { type: 'string', description: 'Order UUID' } },
  required: ['order_id'],
  additionalProperties: false,
};
const TOOLS = [
  { name: 'get_order_status', description: 'Current status, rider assignment and ETA of one order.', input_schema: idInput, strict: true },
  { name: 'get_delay_analysis', description: 'Whether one order is late, by how much, and the classified reason.', input_schema: idInput, strict: true },
  { name: 'list_recent_orders', description: "The signed-in person's five most recent orders, newest first.", input_schema: { type: 'object' as const, properties: {}, required: [], additionalProperties: false }, strict: true },
];
const REPLY_SCHEMA = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    order_id: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    claimed_status: { anyOf: [{ type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, { type: 'null' }] },
  },
  required: ['answer', 'order_id', 'claimed_status'],
  additionalProperties: false,
};

/** Rejects a reply that is not backed by what the tools returned. */
export function isGrounded(
  reply: { answer: string; order_id: string | null; claimed_status: string | null },
  facts: Map<string, { status: Status }>,
): boolean {
  const claims: [RegExp, Status[]][] = [
    [/\b(has|have|was) (already |just )?(been )?delivered\b/i, ['DELIVERED']],
    [/\b(has|have|was) (already |just )?(been )?cancell?ed\b/i, ['CANCELLED']],
    [/\b(has|have|was) (already |just )?(been )?picked up\b/i, ['PICKED_UP', 'DELIVERED']],
  ];
  if (typeof reply.answer !== 'string' || !reply.answer.trim()) return false;
  if (!reply.order_id) return reply.claimed_status === null && !claims.some(([re]) => re.test(reply.answer));
  const real = facts.get(reply.order_id)?.status;
  if (!real || reply.claimed_status !== real) return false;
  return claims.every(([re, ok]) => !re.test(reply.answer) || ok.includes(real));
}

const client = config.aiEnabled ? new Anthropic({ timeout: 15_000, maxRetries: 1 }) : null;

async function claudeAnswer(ai: Anthropic, box: Toolbox, question: string, orderId: string | null): Promise<{ answer: string; orderId: string | null } | null> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: orderId ? `Order id: ${orderId}\n\nQuestion: ${question}` : `Question: ${question}` },
  ];
  for (let turn = 0; turn < 5; turn++) {
    const res = await ai.beta.messages.create({
      model: 'claude-opus-5-6',
      max_tokens: 4000,
      system: SYSTEM,
      tools: TOOLS,
      messages,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: REPLY_SCHEMA } },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    if (res.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] });
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of res.content) {
        if (block.type !== 'tool_use') continue;
        const id = String((block.input as { order_id?: unknown }).order_id ?? '');
        const out =
          block.name === 'get_order_status' ? await box.getOrder(id)
          : block.name === 'get_delay_analysis' ? await box.getDelay(id)
          : await box.listRecent();
        results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out ?? { error: 'order not found on this account' }) });
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    if (res.stop_reason !== 'end_turn') return null;
    const reply = JSON.parse(res.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
    return isGrounded(reply, box.facts) ? { answer: reply.answer, orderId: reply.order_id } : null;
  }
  return null;
}

// ---------------------------------------------------------------- endpoint

export async function askSupport(actor: Actor, question: string, givenId?: string) {
  const orderId = givenId ?? question.match(UUID)?.[0]?.toLowerCase() ?? null;
  let box = new Toolbox(actor);
  let engine: 'claude' | 'rules' = 'claude';
  let result = null;
  if (client) {
    result = await claudeAnswer(client, box, question, orderId).catch((e: Error) => {
      console.error('support model unavailable, using rules:', e.message);
      return null;
    });
  }
  if (!result) {
    engine = 'rules';
    box = new Toolbox(actor);
    result = await ruleAnswer(box, question, orderId);
  }
  const facts = result.orderId ? box.facts.get(result.orderId) ?? null : null;
  const delay = result.orderId ? box.delays.get(result.orderId) : undefined;
  return {
    answer: result.answer,
    order_id: facts?.order_id ?? null,
    status: facts?.status ?? null, // copied from the database, never from the model
    eta_minutes: facts?.eta_minutes ?? null,
    delay: delay ? { late: delay.late, late_by_minutes: delay.late_by_minutes, reason: delay.reason } : null,
    tool_calls: box.calls,
    engine,
  };
}
