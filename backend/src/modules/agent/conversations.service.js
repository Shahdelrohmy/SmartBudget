import mongoose from 'mongoose';
import { AgentConversation, CONVERSATION_LIMITS } from '../../models/ai.js';
import { badRequest, notFound } from '../../lib/errors.js';

/**
 * Saved agent chats. Every function takes the caller's userId and filters on
 * it, so a conversation id that belongs to someone else is simply "not found".
 */

const { maxMessages, maxPerUser, titleLength } = CONVERSATION_LIMITS;

export const makeTitle = (text) => {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  return clean.length > titleLength
    ? `${clean.slice(0, titleLength - 1).trimEnd()}…`
    : clean || 'New chat';
};

const serializeMessage = (m) => ({
  id: String(m._id),
  role: m.role,
  text: m.text,
  status: m.status ?? undefined,
  reason: m.reason ?? undefined,
  ticketId: m.ticketId ?? undefined,
  tier: m.tier ?? undefined,
  toolCalls: m.toolCalls ?? undefined,
  pending: m.pending ?? null,
  createdAt: m.createdAt,
});

const serializeSummary = (c) => ({
  id: String(c._id),
  title: c.title,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

const serializeFull = (c) => ({
  ...serializeSummary(c),
  messages: c.messages.map(serializeMessage),
});

/** The agent's JSON reply → the message we store (and the page renders). */
export function agentMessageFrom(payload) {
  return {
    role: 'agent',
    text: String(payload.reply ?? '').slice(0, 4000) || '(no reply)',
    status: payload.status ?? null,
    reason: payload.reason ?? null,
    ticketId: payload.ticket_id ?? null,
    tier: payload.tier ?? null,
    // Names and outcomes only: arguments may hold personal data.
    toolCalls: Array.isArray(payload.tool_calls)
      ? payload.tool_calls.map(({ tool, status }) => ({ tool, status }))
      : undefined,
    pending:
      payload.awaiting_approval && payload.pending
        ? { ...payload.pending, threadId: payload.thread_id }
        : null,
  };
}

export async function listConversations(userId) {
  const rows = await AgentConversation.find({ user: userId })
    .sort({ updatedAt: -1 })
    .limit(maxPerUser)
    .select('title createdAt updatedAt')
    .lean();
  return rows.map(serializeSummary);
}

/** Loads one of the caller's conversations (mongoose document). */
export async function findOwned(userId, id) {
  if (!mongoose.isValidObjectId(id)) throw notFound('Conversation not found');
  const convo = await AgentConversation.findOne({ _id: id, user: userId });
  if (!convo) throw notFound('Conversation not found');
  return convo;
}

export async function getConversation(userId, id) {
  return serializeFull(await findOwned(userId, id));
}

export async function deleteConversation(userId, id) {
  const { deletedCount } = await AgentConversation.deleteOne({
    _id: id,
    user: userId,
  });
  if (!deletedCount) throw notFound('Conversation not found');
}

export async function deleteAllConversations(userId) {
  await AgentConversation.deleteMany({ user: userId });
}

/** Refuse early, before the agent is called, when a chat is full. */
export function assertRoom(convo, extra = 2) {
  if (convo.messages.length + extra > maxMessages) {
    throw badRequest('This chat is full. Please start a new chat.');
  }
}

/**
 * Stores one exchange. Creates the conversation when `convo` is null, keeping
 * only the newest `maxPerUser` chats per user.
 */
export async function recordExchange(userId, convo, userText, payload) {
  const messages = [
    ...(userText === null ? [] : [{ role: 'user', text: userText }]),
    agentMessageFrom(payload),
  ];
  if (convo) {
    convo.messages.push(...messages);
    await convo.save(); // timestamps bump updatedAt
    return convo;
  }
  const stale = await AgentConversation.find({ user: userId })
    .sort({ updatedAt: -1 })
    .skip(maxPerUser - 1)
    .select('_id')
    .lean();
  if (stale.length) {
    await AgentConversation.deleteMany({
      _id: { $in: stale.map((s) => s._id) },
    });
  }
  return AgentConversation.create({
    user: userId,
    title: makeTitle(userText ?? ''),
    messages,
  });
}

/**
 * Puts an admin's reply or decision into the ticket owner's chat, so it reaches
 * them where they asked. `userId` is the OWNER of the ticket, never the admin.
 * A chat that was deleted (or is full) is skipped: the Tickets list still has it.
 */
export async function deliverToOwner(
  userId,
  ticketId,
  text,
  { settlesRequest = false } = {}
) {
  const convo = await AgentConversation.findOne({
    user: userId,
    'messages.ticketId': ticketId,
  })
    .select('_id')
    .lean();
  if (!convo) return false;

  const own = { _id: convo._id, user: userId };
  if (settlesRequest) {
    // The request is no longer waiting.
    await AgentConversation.updateOne(
      own,
      { $set: { 'messages.$[m].pending': null } },
      { arrayFilters: [{ 'm.ticketId': ticketId }] }
    );
  }
  const { modifiedCount } = await AgentConversation.updateOne(
    { ...own, [`messages.${maxMessages - 1}`]: { $exists: false } },
    {
      $push: {
        messages: {
          role: 'agent',
          text: text.slice(0, 4000),
          status: 'admin_reply',
          ticketId,
        },
      },
    }
  );
  return modifiedCount === 1;
}
