import mongoose from 'mongoose';

const { ObjectId, Mixed } = mongoose.Schema.Types;

/** Cached AI insight reports, keyed by the facts they were generated from. */
const AiInsightSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    factsHash: { type: String, required: true },
    report: { type: Mixed, required: true },
    model: { type: String, default: '' },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
AiInsightSchema.index({ user: 1, factsHash: 1 });
AiInsightSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/** Per-user daily AI request counter (protects the shared free-tier quota). */
const AiUsageSchema = new mongoose.Schema({
  user: { type: ObjectId, ref: 'User', required: true },
  day: { type: String, required: true }, // UTC YYYY-MM-DD
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
});
AiUsageSchema.index({ user: 1, day: 1 }, { unique: true });
AiUsageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * A saved agent chat ("history"). Messages are embedded: a conversation is
 * always read and written as a whole, and the caps below keep it small.
 * Every query filters on `user`, so one user can never see another's chats.
 */
export const CONVERSATION_LIMITS = {
  maxMessages: 200,
  maxPerUser: 100,
  titleLength: 60,
};

const AgentMessageSchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'agent'], required: true },
    text: { type: String, required: true, maxlength: 4000 },
    status: { type: String, default: null },
    reason: { type: String, default: null },
    ticketId: { type: String, default: null },
    tier: { type: String, default: null },
    toolCalls: { type: [Mixed], default: undefined },
    // Set while a high-risk transaction waits for the user's approval.
    pending: { type: Mixed, default: null },
    createdAt: { type: Date, default: Date.now },
  },
  { id: false }
);

const AgentConversationSchema = new mongoose.Schema(
  {
    user: { type: ObjectId, ref: 'User', required: true },
    title: { type: String, required: true, maxlength: 120 },
    messages: { type: [AgentMessageSchema], default: [] },
  },
  { timestamps: true }
);
AgentConversationSchema.index({ user: 1, updatedAt: -1 });

export const AgentConversation =
  mongoose.models.AgentConversation ||
  mongoose.model('AgentConversation', AgentConversationSchema);

export const AiInsight =
  mongoose.models.AiInsight || mongoose.model('AiInsight', AiInsightSchema);
export const AiUsage =
  mongoose.models.AiUsage || mongoose.model('AiUsage', AiUsageSchema);
