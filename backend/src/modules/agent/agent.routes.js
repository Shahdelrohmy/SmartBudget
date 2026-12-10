import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { aiLimiter } from '../../middleware/rateLimit.js';
import { serviceUnavailable } from '../../lib/errors.js';
import { SCOPE_CAPABILITIES } from '../../lib/scopes.js';
import { User } from '../../models/User.js';
import { AGENT_ADMIN_SCOPE, signAgentToken } from '../auth/tokens.js';
import {
  assertRoom,
  deleteAllConversations,
  deleteConversation,
  findOwned,
  getConversation,
  listConversations,
  recordApproval,
  recordExchange,
} from './conversations.service.js';

/**
 * The AI agent (Python / LangGraph, see /agent) runs as a separate service.
 *
 * - GET  /agent/me      identity for the agent: who owns this token. The agent
 *                       takes its user id from here, never from model output.
 *                       The only /agent route an agent-scoped token may use.
 * - POST /agent/chat    (alias /agent/ask) browser → backend → agent proxy.
 * - POST /agent/approve resume a request that is waiting for human approval.
 * - GET  /agent/guard   budget-guard report.
 * - GET  /agent/tickets the signed-in user's own escalation tickets.
 * - GET/DELETE /agent/conversations[/:id]  saved chat history (per user).
 * - POST /agent/token   mint the caller's own agent token (demos, scripts).
 *
 * The proxy routes need a full user token (an agent token is rejected by
 * requireAuth's scope check) and hand the agent a fresh agent-scoped token,
 * never the user's own credential.
 */
export const agentRouter = Router();

agentRouter.get('/me', async (req, res) => {
  // Only for the admin-proof token: is this user an admin right now?
  const isAdmin =
    req.tokenScope === AGENT_ADMIN_SCOPE
      ? Boolean(
          (await User.findById(req.userId).select('isAdmin').lean())?.isAdmin
        )
      : undefined;
  res.json({
    ...(isAdmin === undefined ? {} : { isAdmin }),
    userId: req.ctx.userId,
    timezone: req.ctx.timezone,
    currency: req.ctx.currency,
    scope: req.tokenScope,
    scopes: SCOPE_CAPABILITIES[req.tokenScope] ?? [],
  });
});

agentRouter.post('/token', (req, res) => {
  res.json({
    token: signAgentToken(req.userId),
    scope: 'agent',
    expiresIn: env.AGENT_TOKEN_TTL,
  });
});

/** Calls the agent service and returns { status, payload } (throws if down). */
export async function callAgent(
  userId,
  path,
  { method = 'POST', body, token } = {}
) {
  let upstream;
  try {
    upstream = await fetch(`${env.AGENT_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token ?? signAgentToken(userId)}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(env.AGENT_PROXY_TIMEOUT_MS),
    });
  } catch {
    throw serviceUnavailable(
      `The AI agent is not reachable at ${env.AGENT_URL}. Start it with: cd agent && uvicorn app.main:app --port 8001`
    );
  }
  const payload = await upstream.json().catch(() => ({
    error: { code: 'BAD_GATEWAY', message: 'The agent sent an invalid reply.' },
  }));
  return { status: upstream.status, payload };
}

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid conversation id');
const ChatBody = z.object({
  message: z.string().trim().min(1).max(2000),
  conversationId: objectId.optional(),
});
const ApproveBody = z.object({
  thread_id: z.string().min(8).max(64),
  approve: z.boolean(),
  conversationId: objectId.optional(),
});
const IdParams = z.object({ id: objectId });

/**
 * Chat is saved server-side so history survives reloads and devices. Only
 * successful exchanges are stored; an agent error is shown but not kept.
 * The agent itself only ever receives `message` (never the history).
 */
const chat = async (req, res) => {
  const { message, conversationId } = req.valid.body;
  const convo = conversationId
    ? await findOwned(req.userId, conversationId)
    : null;
  if (convo) assertRoom(convo);

  const { status, payload } = await callAgent(req.userId, '/agent/chat', {
    body: { message },
  });
  if (status !== 200) return res.status(status).json(payload);

  const saved = await recordExchange(req.userId, convo, message, payload);
  res.json({ ...payload, conversationId: String(saved._id) });
};

agentRouter.post('/chat', validate({ body: ChatBody }), aiLimiter, chat);
agentRouter.post('/ask', validate({ body: ChatBody }), aiLimiter, chat);

agentRouter.post(
  '/approve',
  validate({ body: ApproveBody }),
  async (req, res) => {
    const { thread_id, approve, conversationId } = req.valid.body;
    const convo = conversationId
      ? await findOwned(req.userId, conversationId)
      : null;
    if (convo) assertRoom(convo, 1);

    const { status, payload } = await callAgent(req.userId, '/agent/approve', {
      body: { thread_id, approve },
    });
    if (status !== 200 || !convo) return res.status(status).json(payload);

    await recordApproval(convo, thread_id, payload);
    res.json({ ...payload, conversationId: String(convo._id) });
  }
);

agentRouter.get('/guard', async (req, res) => {
  const { status, payload } = await callAgent(req.userId, '/agent/guard', {
    method: 'GET',
  });
  res.status(status).json(payload);
});

// The caller's own escalation tickets (the agent filters by the token's user).
agentRouter.get('/tickets', async (req, res) => {
  const { status, payload } = await callAgent(req.userId, '/agent/tickets', {
    method: 'GET',
  });
  res.status(status).json(payload);
});

// --- saved conversations (the history list) ---
agentRouter.get('/conversations', async (req, res) => {
  res.json(await listConversations(req.userId));
});
agentRouter.get(
  '/conversations/:id',
  validate({ params: IdParams }),
  async (req, res) => {
    res.json(await getConversation(req.userId, req.valid.params.id));
  }
);
agentRouter.delete(
  '/conversations/:id',
  validate({ params: IdParams }),
  async (req, res) => {
    await deleteConversation(req.userId, req.valid.params.id);
    res.status(204).end();
  }
);
agentRouter.delete('/conversations', async (req, res) => {
  await deleteAllConversations(req.userId);
  res.status(204).end();
});
