import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { invalidateFinancialData, keys, queryClient } from '@/lib/queryClient';

// Chat goes browser → backend (/api/v1/agent/*, behind normal sign-in) → agent
// service. The browser never talks to the agent or holds an agent token.
// The backend also saves every exchange, so history lives on the server.
const refreshHistory = () => {
  queryClient.invalidateQueries({ queryKey: keys.agentConversations });
  queryClient.invalidateQueries({ queryKey: keys.agentTickets }); // a reply may have opened a ticket
};

export function useAgentChat() {
  return useMutation({
    mutationFn: ({ message, conversationId }) =>
      api.post(
        '/agent/chat',
        conversationId ? { message, conversationId } : { message }
      ),
    onSuccess: (data) => {
      if (data.tool_calls?.some((t) => t.tool === 'add_transaction')) {
        invalidateFinancialData();
      }
      refreshHistory();
    },
    meta: { silent: true }, // the page shows the error in the conversation
  });
}

export function useAgentApproval() {
  return useMutation({
    mutationFn: ({ threadId, approve, conversationId }) =>
      api.post('/agent/approve', {
        thread_id: threadId,
        approve,
        ...(conversationId ? { conversationId } : {}),
      }),
    onSuccess: (data) => {
      if (data.status === 'ok') invalidateFinancialData();
      refreshHistory();
    },
    meta: { silent: true },
  });
}

/** The saved chats, newest first: { id, title, updatedAt }[] */
export function useConversations() {
  return useQuery({
    queryKey: keys.agentConversations,
    queryFn: () => api.get('/agent/conversations'),
  });
}

export const fetchConversation = (id) => api.get(`/agent/conversations/${id}`);

/** Delete one chat (id) or every chat (no id). */
export function useDeleteConversations() {
  return useMutation({
    mutationFn: (id) =>
      api.delete(id ? `/agent/conversations/${id}` : '/agent/conversations'),
    onSuccess: refreshHistory,
  });
}

/** The user's own escalation tickets, newest first (loaded when the dialog opens). */
export function useTickets(enabled) {
  return useQuery({
    queryKey: keys.agentTickets,
    queryFn: () => api.get('/agent/tickets'),
    select: (data) => data.tickets,
    enabled,
    staleTime: 0,
  });
}
