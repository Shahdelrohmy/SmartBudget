import http from 'node:http';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { User } from '../../src/models/User.js';
import { signUp, useTestApp } from '../helpers.js';

const t = useTestApp();
const TICKET = 'ESC-0123ABCD';

// A stand-in for the agent holding one ticket, with a chat that created it.
let server;
let received;
let previousUrl;
let ticket;
let decisionStatus;

beforeEach(async () => {
  received = [];
  ticket = null;
  decisionStatus = null;
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = body ? JSON.parse(body) : null;
      received.push({ url: req.url, body: json, headers: req.headers });
      let out;
      if (req.url === '/agent/chat') {
        out = {
          status: 'escalated',
          ticket_id: TICKET,
          reply: 'Passed to a human.',
          awaiting_approval: ticket.status === 'pending_approval',
          thread_id: 'thread-12345678',
          pending: { kind: 'expense', amount: 6000, category: 'Dining' },
        };
      } else if (req.url === `/admin/tickets/${TICKET}`) {
        out = ticket;
      } else if (req.url === `/admin/tickets/${TICKET}/resolve`) {
        out = {
          ticket_id: TICKET,
          status: 'resolved',
          user_id: ticket.user_id,
        };
      } else {
        out = {
          ticket_id: TICKET,
          status: decisionStatus ?? (json.approve ? 'approved' : 'rejected'),
          user_id: ticket.user_id,
          result: { reply: 'Saved expense: Dining 6000' },
        };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out));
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

const makeAdmin = (a) => User.updateOne({ _id: a.user.id }, { isAdmin: true });
const url = (action) => `/api/v1/admin/tickets/${TICKET}/${action}`;

/** Two accounts: `user` has sent a request in the chat, `admin` reviews it. */
async function scenario(status) {
  const user = await signUp(t.app);
  const admin = await signUp(t.app);
  await makeAdmin(admin);
  ticket = { ticket_id: TICKET, user_id: user.user.id, status };
  const { conversationId } = (
    await user.post('/api/v1/agent/chat', { message: 'help' }).expect(200)
  ).body;
  received.length = 0;
  const chatOf = async (who) =>
    (await who.get(`/api/v1/agent/conversations/${conversationId}`)).body;
  return { user, admin, chatOf, conversationId };
}

describe('admin replies reach the user who asked', () => {
  it("adds the reply to that user's saved chat and nobody else's", async () => {
    const { user, admin, chatOf, conversationId } = await scenario('open');
    const other = await signUp(t.app);

    const res = await admin
      .post(url('resolve'), { note: 'Try the Savings page.' })
      .expect(200);
    expect(res.body).toEqual({ ticket_id: TICKET, status: 'resolved' });

    const { messages } = await chatOf(user);
    expect(messages).toHaveLength(3);
    expect(messages[2]).toMatchObject({
      role: 'agent',
      status: 'admin_reply',
      ticketId: TICKET,
      text: `Reply from support (${TICKET}): Try the Savings page.`,
    });
    await other
      .get(`/api/v1/agent/conversations/${conversationId}`)
      .expect(404);
    expect((await admin.get('/api/v1/agent/conversations')).body).toEqual([]);
  });

  it('still succeeds when the user has deleted the chat', async () => {
    const { user, admin, conversationId } = await scenario('open');
    await user.del(`/api/v1/agent/conversations/${conversationId}`).expect(204);
    await admin.post(url('resolve'), { note: 'ok' }).expect(200);
  });
});

describe('POST /admin/tickets/:id/approve|reject', () => {
  it('refuses anonymous users and normal users without calling the agent', async () => {
    const { user } = await scenario('pending_approval');
    for (const action of ['approve', 'reject']) {
      await request(t.app).post(url(action)).expect(401);
      await user.post(url(action), {}).expect(403);
    }
    expect(received).toEqual([]);
  });

  it('does not let an admin decide their own request', async () => {
    const { admin } = await scenario('pending_approval');
    ticket.user_id = admin.user.id;
    for (const action of ['approve', 'reject']) {
      await admin.post(url(action), {}).expect(403);
    }
    expect(received.filter((r) => r.url.endsWith('/decision'))).toEqual([]);
  });

  it("approves with the requester's own agent token and tells them in the chat", async () => {
    const { user, admin, chatOf } = await scenario('pending_approval');
    const res = await admin
      .post(url('approve'), { note: 'Receipt checked.' })
      .expect(200);
    // The agent's reply includes the user's budget: not echoed to the admin.
    expect(res.body).toEqual({ ticket_id: TICKET, status: 'approved' });

    const decision = received.find((r) => r.url.endsWith('/decision'));
    expect(decision.body).toEqual({ approve: true, note: 'Receipt checked.' });
    expect(jwt.decode(decision.headers['x-owner-token'])).toMatchObject({
      scope: 'agent',
      sub: user.user.id,
    });
    expect(
      jwt.decode(decision.headers.authorization.replace('Bearer ', ''))
    ).toMatchObject({ scope: 'agent-admin', sub: admin.user.id });

    const { messages } = await chatOf(user);
    expect(messages[1].pending).toBeNull();
    expect(messages[2].text).toContain('approved by an admin');
    expect(messages[2].text).toContain('Receipt checked.');
  });

  it('rejects, and says nothing was saved', async () => {
    const { user, admin, chatOf } = await scenario('pending_approval');
    await admin.post(url('reject'), {}).expect(200);
    const { messages } = await chatOf(user);
    expect(messages[1].pending).toBeNull();
    expect(messages[2].text).toContain('Nothing was saved');
  });

  it('reports a failed save as failed', async () => {
    const { admin } = await scenario('pending_approval');
    decisionStatus = 'failed';
    const res = await admin.post(url('approve'), {}).expect(200);
    expect(res.body.status).toBe('failed');
  });

  it('answers 409 when the request is no longer pending', async () => {
    const { admin } = await scenario('pending_approval');
    ticket.status = 'approved';
    await admin.post(url('approve'), {}).expect(409);
    expect(received.filter((r) => r.url.endsWith('/decision'))).toEqual([]);
  });
});
