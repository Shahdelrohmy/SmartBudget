import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '@/components/common/ConfirmDialog';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { AgentPage } from './AgentPage';
import { groupLabel } from './ConversationList';

vi.mock('@/lib/api', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  };
});

const renderPage = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <AgentPage />
      </ConfirmProvider>
    </QueryClientProvider>
  );

const send = async (text) => {
  await userEvent.type(screen.getByLabelText('Message to the agent'), text);
  await userEvent.click(screen.getByRole('button', { name: /send/i }));
};

const today = new Date().toISOString();
const saved = [
  { id: 'c1', title: 'Lunch 120', updatedAt: today },
  { id: 'c2', title: 'Taxi budget', updatedAt: today },
];

// GET /agent/conversations → the list; GET /agent/conversations/:id → one chat.
const mockHistory = (list = [], chats = {}) =>
  api.get.mockImplementation(async (path) =>
    path === '/agent/conversations' ? list : chats[path.split('/').pop()]
  );

beforeEach(() => {
  queryClient.clear();
  for (const fn of [api.get, api.post, api.delete]) fn.mockReset();
  mockHistory();
});

describe('AgentPage', () => {
  it('shows the reply, the tools used and which tier handled it', async () => {
    api.post.mockResolvedValueOnce({
      status: 'ok',
      reply: 'Saved expense: Dining 120 EGP',
      tier: 'rules',
      tool_calls: [{ tool: 'add_transaction', status: 'ok' }],
    });
    renderPage();
    await send('Lunch 120');

    expect(api.post).toHaveBeenCalledWith('/agent/chat', {
      message: 'Lunch 120',
    });
    expect(await screen.findByText(/Saved expense/)).toBeInTheDocument();
    expect(screen.getByText('add_transaction')).toBeInTheDocument();
    expect(screen.getByText(/Handled by: Rules/)).toBeInTheDocument();
  });

  it('marks an escalation with its reason and ticket', async () => {
    api.post.mockResolvedValueOnce({
      status: 'escalated',
      reason: 'delete_request',
      ticket_id: 'ESC-1234ABCD',
      reply: 'I can not delete data.',
      tool_calls: [],
    });
    renderPage();
    await send('delete everything');

    expect(await screen.findByText(/Escalated to a human/)).toHaveTextContent(
      'delete request'
    );
    expect(screen.getByText(/ESC-1234ABCD/)).toBeInTheDocument();
  });

  it('lets the user approve a pending high-risk transaction', async () => {
    api.post
      .mockResolvedValueOnce({
        status: 'escalated',
        reason: 'high_risk_amount',
        awaiting_approval: true,
        thread_id: 'thread-12345678',
        ticket_id: 'ESC-AAAA1111',
        pending: { kind: 'expense', amount: 6000, category: 'Dining' },
        reply: 'A human must approve it first.',
        tool_calls: [],
      })
      .mockResolvedValueOnce({
        status: 'ok',
        reply: 'Saved expense: Dining 6,000 EGP',
        tool_calls: [{ tool: 'add_transaction', status: 'ok' }],
      });
    renderPage();
    await send('Lunch 6000');
    await userEvent.click(
      await screen.findByRole('button', { name: /approve/i })
    );

    expect(api.post).toHaveBeenLastCalledWith('/agent/approve', {
      thread_id: 'thread-12345678',
      approve: true,
    });
    expect(await screen.findByText(/Saved expense/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('shows service errors in the conversation instead of crashing', async () => {
    api.post.mockRejectedValueOnce(
      new Error('The AI agent is not reachable. Start it with: uvicorn ...')
    );
    renderPage();
    await send('hello');
    expect(await screen.findByText(/not reachable/)).toBeInTheDocument();
  });

  describe('history', () => {
    it('shows an empty state when there are no saved chats', async () => {
      renderPage();
      expect(await screen.findByText(/No saved chats yet/)).toBeInTheDocument();
    });

    it('lists saved chats and opens one, restoring its messages and approval prompt', async () => {
      mockHistory(saved, {
        c1: {
          id: 'c1',
          title: 'Lunch 120',
          messages: [
            { id: 'm1', role: 'user', text: 'Lunch 6000' },
            {
              id: 'm2',
              role: 'agent',
              text: 'A human must approve it first.',
              status: 'escalated',
              reason: 'high_risk_amount',
              ticketId: 'ESC-OLD1',
              pending: {
                kind: 'expense',
                amount: 6000,
                category: 'Dining',
                threadId: 'thread-12345678',
              },
            },
          ],
        },
      });
      renderPage();
      const list = await screen.findByRole('navigation', {
        name: 'Saved chats',
      });
      expect(within(list).getByText('Today')).toBeInTheDocument();
      await userEvent.click(within(list).getByText('Lunch 120'));

      expect(await screen.findByText('Lunch 6000')).toBeInTheDocument();
      expect(screen.getByText(/ESC-OLD1/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /approve/i })).toBeVisible();
      expect(screen.queryByText(/^Hi! Tell me/)).toBeNull();
    });

    it('keeps adding to the same chat, then starts a fresh one on New chat', async () => {
      api.post
        .mockResolvedValueOnce({
          status: 'ok',
          reply: 'first',
          conversationId: 'c9',
        })
        .mockResolvedValueOnce({
          status: 'ok',
          reply: 'second',
          conversationId: 'c9',
        })
        .mockResolvedValueOnce({
          status: 'ok',
          reply: 'third',
          conversationId: 'c10',
        });
      renderPage();
      await send('one');
      await screen.findByText('first');
      await send('two');
      await screen.findByText('second');
      expect(api.post).toHaveBeenNthCalledWith(1, '/agent/chat', {
        message: 'one',
      });
      expect(api.post).toHaveBeenNthCalledWith(2, '/agent/chat', {
        message: 'two',
        conversationId: 'c9',
      });

      await userEvent.click(screen.getByRole('button', { name: /new chat/i }));
      expect(screen.queryByText('first')).toBeNull();
      await send('three');
      await screen.findByText('third');
      expect(api.post).toHaveBeenNthCalledWith(3, '/agent/chat', {
        message: 'three',
      });
    });

    it('sends the conversation id with an approval', async () => {
      api.post
        .mockResolvedValueOnce({
          status: 'escalated',
          awaiting_approval: true,
          thread_id: 'thread-12345678',
          pending: { kind: 'expense', amount: 6000, category: 'Dining' },
          reply: 'Needs approval.',
          conversationId: 'c9',
        })
        .mockResolvedValueOnce({ status: 'ok', reply: 'Saved.' });
      renderPage();
      await send('Lunch 6000');
      await userEvent.click(
        await screen.findByRole('button', { name: /approve/i })
      );
      expect(api.post).toHaveBeenLastCalledWith('/agent/approve', {
        thread_id: 'thread-12345678',
        approve: true,
        conversationId: 'c9',
      });
    });

    it('deletes a chat after confirmation, and resets if it was open', async () => {
      mockHistory(saved, {
        c1: {
          id: 'c1',
          title: 'Lunch 120',
          messages: [{ id: 'm1', role: 'user', text: 'opened chat' }],
        },
      });
      api.delete.mockResolvedValue(null);
      renderPage();
      const list = await screen.findByRole('navigation', {
        name: 'Saved chats',
      });
      await userEvent.click(within(list).getByText('Lunch 120'));
      await screen.findByText('opened chat');

      await userEvent.click(
        screen.getByRole('button', { name: 'Delete chat: Lunch 120' })
      );
      // nothing is deleted until the dialog is confirmed
      expect(api.delete).not.toHaveBeenCalled();
      await userEvent.click(
        await screen.findByRole('button', { name: 'Delete' })
      );

      expect(api.delete).toHaveBeenCalledWith('/agent/conversations/c1');
      expect(screen.queryByText('opened chat')).toBeNull();
      expect(screen.getByText(/^Hi! Tell me/)).toBeInTheDocument();
    });

    it('does not delete when the dialog is cancelled', async () => {
      mockHistory(saved);
      renderPage();
      await userEvent.click(
        await screen.findByRole('button', { name: 'Delete chat: Taxi budget' })
      );
      await userEvent.click(
        await screen.findByRole('button', { name: 'Cancel' })
      );
      expect(api.delete).not.toHaveBeenCalled();
    });

    it('deletes all chats from the list', async () => {
      mockHistory(saved);
      api.delete.mockResolvedValue(null);
      renderPage();
      await userEvent.click(
        await screen.findByRole('button', { name: 'Delete all chats' })
      );
      await userEvent.click(
        await screen.findByRole('button', { name: 'Delete all' })
      );
      expect(api.delete).toHaveBeenCalledWith('/agent/conversations');
    });

    it('says so when the history cannot be loaded, but chat still works', async () => {
      api.get.mockRejectedValue(new Error('boom'));
      api.post.mockResolvedValueOnce({ status: 'ok', reply: 'still works' });
      renderPage();
      expect(
        await screen.findByText(
          /Could not load your chat history/,
          {},
          { timeout: 4000 }
        )
      ).toBeInTheDocument();
      await send('hi');
      expect(await screen.findByText('still works')).toBeInTheDocument();
    });
  });
});

describe('tickets', () => {
  it('lists the escalation tickets with their status', async () => {
    api.get.mockImplementation(async (path) =>
      path === '/agent/tickets'
        ? {
            tickets: [
              {
                ticket_id: 'ESC-AAAA1111',
                reason: 'high_risk_amount',
                status: 'approved',
                amounts: [6000],
                created_at: '2026-12-10T03:00:00',
              },
              {
                ticket_id: 'ESC-BBBB2222',
                reason: 'out_of_scope',
                status: 'open',
                created_at: '2026-12-10T02:00:00',
              },
            ],
          }
        : []
    );
    renderPage();
    await userEvent.click(screen.getByRole('button', { name: /tickets/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('ESC-AAAA1111')).toBeInTheDocument();
    expect(
      within(dialog).getByText(/high risk amount · 6000/)
    ).toBeInTheDocument();
    expect(within(dialog).getByText('Approved')).toBeInTheDocument();
    expect(within(dialog).getByText('Sent to a human')).toBeInTheDocument();
  });

  it('says so when there are none, and does not load them until opened', async () => {
    api.get.mockImplementation(async (path) =>
      path === '/agent/tickets' ? { tickets: [] } : []
    );
    renderPage();
    expect(api.get).not.toHaveBeenCalledWith('/agent/tickets');
    await userEvent.click(screen.getByRole('button', { name: /tickets/i }));
    expect(
      await screen.findByText(/Nothing has been escalated/)
    ).toBeInTheDocument();
  });
});

describe('groupLabel', () => {
  const now = new Date('2026-12-10T12:00:00');
  it.each([
    ['2026-12-10T01:00:00', 'Today'],
    ['2026-12-09T23:00:00', 'Yesterday'],
    ['2026-12-05T10:00:00', 'Previous 7 days'],
    ['2026-11-01T10:00:00', 'Older'],
  ])('%s → %s', (date, label) => {
    expect(groupLabel(date, now)).toBe(label);
  });
});
