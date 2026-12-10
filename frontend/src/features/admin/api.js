import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';

const KEY = ['admin-tickets'];

/** Every user's tickets + counts per status. `status` is an optional filter. */
export function useAdminTickets(status, enabled = true) {
  return useQuery({
    queryKey: [...KEY, status ?? 'all'],
    queryFn: () =>
      api.get(`/admin/tickets${status ? `?status=${status}` : ''}`),
    enabled,
    refetchInterval: 30_000,
  });
}

export function useResolveTicket() {
  return useMutation({
    mutationFn: ({ ticketId, note }) =>
      api.post(`/admin/tickets/${ticketId}/resolve`, { note }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
}

/** Approve or reject a user's pending transaction. `action`: approve | reject. */
export function useDecideTicket() {
  return useMutation({
    mutationFn: ({ ticketId, action, note }) =>
      api.post(`/admin/tickets/${ticketId}/${action}`, note ? { note } : {}),
    // Also after an error: 409 means someone else has already decided it.
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEY }),
    meta: { silent: true }, // the dialog shows the error
  });
}
