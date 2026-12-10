import { User } from '../models/User.js';
import { forbidden } from '../lib/errors.js';

/**
 * Admin-only routes. Checked against the database on every request (a demoted
 * admin loses access at once), and only a full user token counts: a scoped
 * token never reaches these routes anyway.
 */
export async function requireAdmin(req, _res, next) {
  if (req.tokenScope !== 'full') return next(forbidden('Admins only.'));
  const user = await User.findById(req.userId).select('isAdmin').lean();
  if (!user?.isAdmin) return next(forbidden('Admins only.'));
  next();
}
