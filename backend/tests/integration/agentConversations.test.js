import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { env } from '../../src/config/env.js';
import { signAgentToken } from '../../src/modules/auth/tokens.js';
import { AgentConversation, CONVERSATION_LIMITS } from '../../src/models/ai.js';
import { signUp, useTestApp } from '../helpers.js';

const t = useTestApp();

// A stand-in for the Python agent: replies from a queue, records what it got.
let server;
let received;
let replies;
let previousUrl;

beforeEach(async () => {
  received = [];
  replies = [];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ url: req.url, body: body ? JSON.parse(body) : null });
      const next = replies.shift() ?? { status: 200, json: { reply: 'ok' } };
      res.statusCode = next.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(next.json));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  previousUrl = env.AGENT_URL;
  env.AGENT_URL = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => {
  env.AGENT_URL = previousUrl;
  server.close();
});

const ok = (json) => ({ status: 200, json });

describe('saved agent conversations (history)', () => {
  it('creates a conversation on the first message and appends to it after', async () => {
    const a = await signUp(t.app);
    replies.push(
      ok({
        status: 'ok',
        reply: 'Saved expense: Dining 120',
        tier: 'rules',
        tool_calls: [{ tool: 'add_transaction', status: 'ok', args: { a: 1 } }],
      }),
      ok({ status: 'ok', reply: 'You spent 120.', tier: 'rules' })
    );

    const first = await a
      .post('/api/v1/agent/chat', { message: '  Lunch   120 ' })
      .expect(200);
    const id = first.body.conversationId;
    expect(id).toMatch(/^[a-f\d]{24}$/);

    await a
      .post('/api/v1/agent/chat', { message: 'how much?', conversationId: id })
      .expect(200);

    const list = (await a.get('/api/v1/agent/conversations').expect(200)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, title: 'Lunch 120' });

    const full = (await a.get(`/api/v1/agent/conversations/${id}`).expect(200))
      .body;
    expect(full.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Lunch   120'],
      ['agent', 'Saved expense: Dining 120'],
      ['user', 'how much?'],
      ['agent', 'You spent 120.'],
    ]);
    // Tool names are kept, their arguments are not.
    expect(full.messages[1].toolCalls).toEqual([
      { tool: 'add_transaction', status: 'ok' },
    ]);
    expect(full.messages[1].tier).toBe('rules');
    // The agent never receives the stored history, only the new message.
    expect(received.map((r) => r.body)).toEqual([
      { message: 'Lunch   120' },
      { message: 'how much?' },
    ]);
  });

  it('truncates long titles', async () => {
    const a = await signUp(t.app);
    await a
      .post('/api/v1/agent/chat', { message: 'x'.repeat(300) })
      .expect(200);
    const [row] = (await a.get('/api/v1/agent/conversations').expect(200)).body;
    expect(row.title.length).toBeLessThanOrEqual(
      CONVERSATION_LIMITS.titleLength
    );
    expect(row.title.endsWith('…')).toBe(true);
  });

  it('keeps the approval prompt, then clears it when the user decides', async () => {
    const a = await signUp(t.app);
    replies.push(
      ok({
        status: 'escalated',
        reason: 'high_risk_amount',
        awaiting_approval: true,
        thread_id: 'thread-12345678',
        ticket_id: 'ESC-1',
        pending: { kind: 'expense', amount: 6000, category: 'Dining' },
        reply: 'A human must approve it first.',
      }),
      ok({ status: 'ok', reply: 'Saved expense: Dining 6000' })
    );
    const { conversationId } = (
      await a.post('/api/v1/agent/chat', { message: 'Lunch 6000' }).expect(200)
    ).body;

    let full = (
      await a.get(`/api/v1/agent/conversations/${conversationId}`).expect(200)
    ).body;
    expect(full.messages[1]).toMatchObject({
      status: 'escalated',
      ticketId: 'ESC-1',
      pending: { amount: 6000, threadId: 'thread-12345678' },
    });

    const res = await a
      .post('/api/v1/agent/approve', {
        thread_id: 'thread-12345678',
        approve: true,
        conversationId,
      })
      .expect(200);
    expect(res.body.conversationId).toBe(conversationId);
    expect(received[1].body).toEqual({
      thread_id: 'thread-12345678',
      approve: true,
    });

    full = (
      await a.get(`/api/v1/agent/conversations/${conversationId}`).expect(200)
    ).body;
    expect(full.messages).toHaveLength(3);
    expect(full.messages[1].pending).toBeNull();
    expect(full.messages[2].text).toBe('Saved expense: Dining 6000');
  });

  it('does not save anything when the agent fails', async () => {
    const a = await signUp(t.app);
    replies.push({
      status: 503,
      json: { error: { code: 'LLM_UNAVAILABLE', message: 'down' } },
    });
    const res = await a
      .post('/api/v1/agent/chat', { message: 'hi' })
      .expect(503);
    expect(res.body.conversationId).toBeUndefined();
    expect(
      (await a.get('/api/v1/agent/conversations').expect(200)).body
    ).toEqual([]);
  });

  it("never exposes or touches another user's conversation", async () => {
    const a = await signUp(t.app);
    const b = await signUp(t.app);
    const { conversationId } = (
      await a.post('/api/v1/agent/chat', { message: 'secret' }).expect(200)
    ).body;

    expect(
      (await b.get('/api/v1/agent/conversations').expect(200)).body
    ).toEqual([]);
    await b.get(`/api/v1/agent/conversations/${conversationId}`).expect(404);
    await b.del(`/api/v1/agent/conversations/${conversationId}`).expect(404);
    const before = received.length;
    await b
      .post('/api/v1/agent/chat', { message: 'hi', conversationId })
      .expect(404);
    expect(received.length).toBe(before); // rejected before the agent is called
    expect(
      (await a.get(`/api/v1/agent/conversations/${conversationId}`).expect(200))
        .body.messages
    ).toHaveLength(2);
  });

  it('rejects malformed ids with 400/404 and unknown ids with 404', async () => {
    const a = await signUp(t.app);
    await a.get('/api/v1/agent/conversations/not-an-id').expect(400);
    await a
      .get('/api/v1/agent/conversations/aaaaaaaaaaaaaaaaaaaaaaaa')
      .expect(404);
    await a
      .post('/api/v1/agent/chat', { message: 'hi', conversationId: 'nope' })
      .expect(400);
  });

  it('deletes one conversation, or all of them', async () => {
    const a = await signUp(t.app);
    const ids = [];
    for (const message of ['one', 'two', 'three']) {
      ids.push(
        (await a.post('/api/v1/agent/chat', { message }).expect(200)).body
          .conversationId
      );
    }
    await a.del(`/api/v1/agent/conversations/${ids[0]}`).expect(204);
    expect(
      (await a.get('/api/v1/agent/conversations').expect(200)).body
    ).toHaveLength(2);
    await a.del('/api/v1/agent/conversations').expect(204);
    expect(
      (await a.get('/api/v1/agent/conversations').expect(200)).body
    ).toEqual([]);
  });

  it('lists the most recently used chat first', async () => {
    const a = await signUp(t.app);
    const one = (await a.post('/api/v1/agent/chat', { message: 'one' })).body
      .conversationId;
    await a.post('/api/v1/agent/chat', { message: 'two' });
    await a.post('/api/v1/agent/chat', {
      message: 'again',
      conversationId: one,
    });
    const titles = (await a.get('/api/v1/agent/conversations')).body.map(
      (c) => c.title
    );
    expect(titles).toEqual(['one', 'two']);
  });

  it('refuses a full conversation before calling the agent', async () => {
    const a = await signUp(t.app);
    const { conversationId } = (
      await a.post('/api/v1/agent/chat', { message: 'start' }).expect(200)
    ).body;
    await AgentConversation.updateOne(
      { _id: conversationId },
      {
        $set: {
          messages: Array.from(
            { length: CONVERSATION_LIMITS.maxMessages },
            () => ({ role: 'user', text: 'x' })
          ),
        },
      }
    );
    const before = received.length;
    const res = await a
      .post('/api/v1/agent/chat', { message: 'more', conversationId })
      .expect(400);
    expect(res.body.error.message).toMatch(/full/i);
    expect(received.length).toBe(before);
  });

  it('keeps only the newest conversations per user', async () => {
    const a = await signUp(t.app);
    const max = CONVERSATION_LIMITS.maxPerUser;
    await AgentConversation.insertMany(
      Array.from({ length: max }, (_, i) => ({
        user: a.user.id,
        title: `old ${i}`,
        messages: [],
        updatedAt: new Date(2020, 0, 1, 0, i),
      })),
      { timestamps: false }
    );
    await a.post('/api/v1/agent/chat', { message: 'fresh' }).expect(200);
    const list = (await a.get('/api/v1/agent/conversations')).body;
    expect(list).toHaveLength(max);
    expect(list[0].title).toBe('fresh');
    expect(list.map((c) => c.title)).not.toContain('old 0');
  });

  it('is not reachable with an agent-scoped token, and needs sign-in', async () => {
    const a = await signUp(t.app);
    const agentToken = signAgentToken(a.user.id);
    await request(t.app)
      .get('/api/v1/agent/conversations')
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);
    await request(t.app).get('/api/v1/agent/conversations').expect(401);
  });

  it('is removed together with the account', async () => {
    const a = await signUp(t.app);
    await a.post('/api/v1/agent/chat', { message: 'hi' }).expect(200);
    await a
      .del('/api/v1/users/me', { password: a.credentials.password })
      .expect(204);
    expect(await AgentConversation.countDocuments({})).toBe(0);
  });
});

describe('GET /agent/tickets', () => {
  it("asks the agent with the caller's own agent token and relays the list", async () => {
    const a = await signUp(t.app);
    replies.push(
      ok({
        tickets: [
          { ticket_id: 'ESC-1', reason: 'out_of_scope', status: 'open' },
        ],
      })
    );
    const res = await a.get('/api/v1/agent/tickets').expect(200);
    expect(res.body.tickets[0].ticket_id).toBe('ESC-1');
    expect(received[0].url).toBe('/agent/tickets');
  });

  it('needs sign-in and is closed to agent-scoped tokens', async () => {
    const a = await signUp(t.app);
    await request(t.app).get('/api/v1/agent/tickets').expect(401);
    await request(t.app)
      .get('/api/v1/agent/tickets')
      .set('Authorization', `Bearer ${signAgentToken(a.user.id)}`)
      .expect(403);
  });
});
