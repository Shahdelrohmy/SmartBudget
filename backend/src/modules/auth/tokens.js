import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';

const ISSUER = 'smartbudget-api';
const AUDIENCE = 'smartbudget-web';

/** Scope claim of the dedicated, least-privilege AI-agent token. */
export const AGENT_SCOPE = 'agent';

/** Scope of the short-lived token the backend gives the agent to prove an admin is calling. */
export const AGENT_ADMIN_SCOPE = 'agent-admin';

/**
 * Tokens without a `scope` claim are ordinary full-access user tokens
 * (every token issued before agent scopes existed). A token with a scope may
 * only do what src/lib/scopes.js allows.
 */
export function signAccessToken(userId, { scope, expiresIn } = {}) {
  return jwt.sign(scope ? { scope } : {}, env.JWT_SECRET, {
    subject: String(userId),
    expiresIn: expiresIn ?? env.ACCESS_TOKEN_TTL,
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithm: 'HS256',
  });
}

/** Short-lived token for the AI agent: read + add-transaction only. */
export const signAgentToken = (userId) =>
  signAccessToken(userId, {
    scope: AGENT_SCOPE,
    expiresIn: env.AGENT_TOKEN_TTL,
  });

/** 5-minute token that only lets the agent ask "who is this, and are they an admin?". */
export const signAgentAdminToken = (userId) =>
  signAccessToken(userId, { scope: AGENT_ADMIN_SCOPE, expiresIn: '5m' });

export function verifyAccessToken(token) {
  return jwt.verify(token, env.JWT_SECRET, {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ['HS256'],
  });
}

/** Opaque, high-entropy refresh token (not a JWT: nothing to decode). */
export const generateRefreshToken = () =>
  crypto.randomBytes(32).toString('base64url');

export const hashToken = (token) =>
  crypto.createHash('sha256').update(token).digest('hex');
