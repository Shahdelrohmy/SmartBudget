import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAdmin } from '../../middleware/requireAdmin.js';
import { signAgentAdminToken } from '../auth/tokens.js';
import { callAgent } from '../agent/agent.routes.js';

/**
 * Admin dashboard API: escalation tickets of ALL users, and resolving them.
 * The tickets live in the agent's audit log, so these routes ask the agent,
 * proving who is calling with a 5-minute `agent-admin` token. The agent
 * re-checks with the backend that the user is (still) an admin.
 */
export const adminRouter = Router();
adminRouter.use(requireAdmin);

const Query = z.object({
  status: z
    .enum(['open', 'pending_approval', 'approved', 'rejected', 'resolved'])
    .optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const Params = z.object({ ticketId: z.string().regex(/^ESC-[A-F0-9]{8}$/) });
const Resolve = z.object({ note: z.string().trim().min(1).max(500) });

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

adminRouter.post(
  '/tickets/:ticketId/resolve',
  validate({ params: Params, body: Resolve }),
  async (req, res) => {
    const { status, payload } = await ask(
      req,
      `/admin/tickets/${req.valid.params.ticketId}/resolve`,
      { body: req.valid.body }
    );
    res.status(status).json(payload);
  }
);
