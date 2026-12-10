import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';
import { conflict, forbidden } from '../../lib/errors.js';
import { User } from '../../models/User.js';
import { signAgentAdminToken, signAgentToken } from '../auth/tokens.js';
import { callAgent } from '../agent/agent.routes.js';
import { deliverToOwner } from '../agent/conversations.service.js';

/**
 * Admin dashboard API: escalation tickets of ALL users, replying to them, and
 * approving or rejecting high-risk transactions (never the admin's own).
 * The tickets live in the agent's audit log, so these routes ask the agent,
 * proving who is calling with a 5-minute `agent-admin` token. The agent
 * re-checks with the backend that the user is (still) an admin.
 */
export const adminRouter = Router();
adminRouter.use(requireAdmin);

const Query = z.object({
  status: z
    .enum([
      'open',
      'pending_approval',
      'approved',
      'rejected',
      'resolved',
      'failed',
    ])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const Params = z.object({ ticketId: z.string().regex(/^ESC-[A-F0-9]{8}$/) });
const Resolve = z.object({ note: z.string().trim().min(1).max(500) });
const Decision = z.object({ note: z.string().trim().max(500).optional() });

const ask = (req, path, options) =>
  callAgent(req.userId, path, {
    ...options,
    token: signAgentAdminToken(req.userId),
  });

adminRouter.get('/tickets', validate({ query: Query }), async (req, res) => {
  const qs = new URLSearchParams(req.valid.query).toString();
  const { status, payload } = await ask(
    req,
    `/admin/tickets${qs ? `?${qs}` : ''}`,
    { method: 'GET' }
  );
  res.status(status).json(payload);
});

/**
 * The admin's action is already saved by the time we get here, so a failure to
 * copy it into the user's chat is logged, not reported as a failed action.
 */
async function notifyOwner(req, ownerId, ticketId, text, options) {
  try {
    await deliverToOwner(ownerId, ticketId, text, options);
  } catch (err) {
    req.log.error({ err, ticketId }, 'could not add the reply to the chat');
  }
}

adminRouter.post(
  '/tickets/:ticketId/resolve',
  validate({ params: Params, body: Resolve }),
  async (req, res) => {
    const { ticketId } = req.valid.params;
    const { note } = req.valid.body;
    const { status, payload } = await ask(
      req,
      `/admin/tickets/${ticketId}/resolve`,
      { body: { note } }
    );
    if (status !== 200) return res.status(status).json(payload);

    await notifyOwner(
      req,
      payload.user_id,
      ticketId,
      `Reply from support (${ticketId}): ${note}`
    );
    res.json({ ticket_id: ticketId, status: payload.status });
  }
);

const decide = (approve) => async (req, res) => {
  const { ticketId } = req.valid.params;
  const { note } = req.valid.body;

  // Who asked? The decision runs with THEIR token, so the money is recorded in
  // their account, and nobody may decide their own request.
  const found = await ask(req, `/admin/tickets/${ticketId}`, { method: 'GET' });
  if (found.status !== 200) {
    return res.status(found.status).json(found.payload);
  }
  const ownerId = found.payload.user_id;
  if (ownerId === req.userId) {
    throw forbidden(
      'You cannot approve or reject your own request. Ask another admin.'
    );
  }
  if (found.payload.status !== 'pending_approval') {
    throw conflict('This request is not waiting for approval.');
  }
  if (!(await User.exists({ _id: ownerId }))) {
    throw conflict('The user who made this request no longer exists.');
  }

  const { status, payload } = await ask(
    req,
    `/admin/tickets/${ticketId}/decision`,
    {
      body: { approve, ...(note ? { note } : {}) },
      headers: { 'X-Owner-Token': signAgentToken(ownerId) },
    }
  );
  if (status !== 200) return res.status(status).json(payload);

  const outcome = {
    approved: `${ticketId} was approved by an admin. ${payload.result?.reply ?? ''}`,
    rejected: `${ticketId} was rejected by an admin. Nothing was saved.`,
    failed: `${ticketId} was approved, but it could not be saved completely. ${payload.result?.reply ?? ''}`,
  }[payload.status];
  await notifyOwner(
    req,
    ownerId,
    ticketId,
    note ? `${outcome}\nNote from the admin: ${note}` : outcome,
    { settlesRequest: true }
  );
  // The agent's reply to the user includes their budget: not for the admin.
  res.json({ ticket_id: ticketId, status: payload.status });
};

for (const [action, approve] of [
  ['approve', true],
  ['reject', false],
]) {
  adminRouter.post(
    `/tickets/:ticketId/${action}`,
    validate({ params: Params, body: Decision }),
    decide(approve)
  );
}
