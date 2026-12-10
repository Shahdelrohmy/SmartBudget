import http from 'node:http';
import jwt from 'jsonwebtoken';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { env } from '../../src/config/env.js';
import { User } from '../../src/models/User.js';
import {
  signAgentAdminToken,
  signAgentToken,
} from '../../src/modules/auth/tokens.js';
import { signUp, useTestApp } from '../helpers.js';

const t = useTestApp();

// A stand-in for the agent that records what the backend sends it.
let server;
let received;
let previousUrl;
let reply;

beforeEach(async () => {
  received = [];
  reply = { status: 200, json: { tickets: [], counts: {}, total: 0 } };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: body ? JSON.parse(body) : null,
      });
      res.statusCode = reply.status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(reply.json));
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

describe('admin role', () => {
  it('is false for everyone by default and shown on the user', async () => {
    const a = await signUp(t.app);
    expect(a.user.isAdmin).toBe(false);
    await makeAdmin(a);
    const me = (await a.get('/api/v1/users/me').expect(200)).body;
    expect((me.user ?? me).isAdmin).toBe(true);
  });

  it('cannot be granted through registration or profile updates', async () => {
    const a = await signUp(t.app, { isAdmin: true });
    expect(await User.countDocuments({ isAdmin: true })).toBe(0);
    await a.patch('/api/v1/users/me', { isAdmin: true });
    expect(await User.countDocuments({ isAdmin: true })).toBe(0);
    await a.get('/api/v1/admin/tickets').expect(403);
  });
});

describe('GET /admin/tickets', () => {
  it('refuses anonymous users and non-admins without calling the agent', async () => {
    const a = await signUp(t.app);
    await request(t.app).get('/api/v1/admin/tickets').expect(401);
    await a.get('/api/v1/admin/tickets').expect(403);
    await a
      .post('/api/v1/admin/tickets/ESC-AAAAAAAA/resolve', { note: 'x' })
      .expect(403);
    expect(received).toEqual([]);
  });

  it('asks the agent with a short-lived admin-proof token, never the user token', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    reply.json = { tickets: [{ ticket_id: 'ESC-1' }], counts: {}, total: 1 };
    const res = await a
      .get('/api/v1/admin/tickets?status=open&limit=20')
      .expect(200);
    expect(res.body.tickets[0].ticket_id).toBe('ESC-1');
    expect(received[0].url).toBe('/admin/tickets?status=open&limit=20');
    const token = received[0].auth.replace('Bearer ', '');
    expect(token).not.toBe(a.token);
    expect(jwt.decode(token)).toMatchObject({
      scope: 'agent-admin',
      sub: a.user.id,
    });
  });

  it('validates the filter', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    await a.get('/api/v1/admin/tickets?status=bogus').expect(400);
    await a.get('/api/v1/admin/tickets?limit=99999').expect(400);
  });

  it('loses access as soon as the role is removed', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    await a.get('/api/v1/admin/tickets').expect(200);
    await User.updateOne({ _id: a.user.id }, { isAdmin: false });
    await a.get('/api/v1/admin/tickets').expect(403);
  });

  it('is closed to agent-scoped tokens', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    for (const token of [
      signAgentToken(a.user.id),
      signAgentAdminToken(a.user.id),
    ]) {
      await request(t.app)
        .get('/api/v1/admin/tickets')
        .set('Authorization', `Bearer ${token}`)
        .expect(403);
    }
  });
});

describe('POST /admin/tickets/:id/resolve', () => {
  it('forwards the note and relays the agent answer', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    reply.json = { ticket_id: 'ESC-0123ABCD', status: 'resolved' };
    const res = await a
      .post('/api/v1/admin/tickets/ESC-0123ABCD/resolve', {
        note: '  Done, see Savings.  ',
      })
      .expect(200);
    expect(res.body.status).toBe('resolved');
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: '/admin/tickets/ESC-0123ABCD/resolve',
      body: { note: 'Done, see Savings.' },
    });
  });

  it('relays agent errors (already resolved → 409)', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    reply = {
      status: 409,
      json: { error: { code: 'CONFLICT', message: 'already' } },
    };
    await a
      .post('/api/v1/admin/tickets/ESC-0123ABCD/resolve', { note: 'again' })
      .expect(409);
  });

  it('validates the ticket id and the note', async () => {
    const a = await signUp(t.app);
    await makeAdmin(a);
    await a
      .post('/api/v1/admin/tickets/../../etc/resolve', { note: 'x' })
      .expect(404);
    await a
      .post('/api/v1/admin/tickets/not-a-ticket/resolve', { note: 'x' })
      .expect(400);
    await a
      .post('/api/v1/admin/tickets/ESC-0123ABCD/resolve', { note: '  ' })
      .expect(400);
    await a
      .post('/api/v1/admin/tickets/ESC-0123ABCD/resolve', {
        note: 'x'.repeat(501),
      })
      .expect(400);
    expect(received).toEqual([]);
  });
});

describe('/agent/me with the admin-proof token', () => {
  it('reports isAdmin from the database; ordinary tokens never get the field', async () => {
    const a = await signUp(t.app);
    const ask = (token) =>
      request(t.app)
        .get('/api/v1/agent/me')
        .set('Authorization', `Bearer ${token}`);
    expect(
      (await ask(signAgentAdminToken(a.user.id)).expect(200)).body
    ).toMatchObject({
      scope: 'agent-admin',
      isAdmin: false,
    });
    await makeAdmin(a);
    expect(
      (await ask(signAgentAdminToken(a.user.id)).expect(200)).body.isAdmin
    ).toBe(true);
    expect(
      (await ask(signAgentToken(a.user.id)).expect(200)).body.isAdmin
    ).toBeUndefined();
  });
});
