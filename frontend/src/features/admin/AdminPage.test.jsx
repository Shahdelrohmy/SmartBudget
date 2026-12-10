import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { AdminPage } from './AdminPage';

vi.mock('@/lib/api', async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, api: { get: vi.fn(), post: vi.fn() } };
});
let currentUser = { isAdmin: true };
vi.mock('@/features/auth/hooks', () => ({
  useCurrentUser: () => currentUser,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const data = {
  total: 2,
  counts: {
    open: 1,
    pending_approval: 0,
    approved: 1,
    rejected: 0,
    resolved: 0,
  },
  tickets: [
    {
      ticket_id: 'ESC-AAAA1111',
      user_id: '6b1a45ae6afd5411f60fd1d8',
      reason: 'out_of_scope',
      status: 'open',
      created_at: '2026-12-10T03:00:00',
    },
    {
      ticket_id: 'ESC-BBBB2222',
      user_id: '6b1a45ae6afd5411f60fd1d9',
      reason: 'high_risk_amount',
      amounts: [6000],
      status: 'approved',
      created_at: '2026-12-10T02:00:00',
    },
  ],
};

const renderPage = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <AdminPage />
    </QueryClientProvider>
  );

beforeEach(() => {
  queryClient.clear();
  currentUser = { isAdmin: true };
  api.get.mockReset().mockResolvedValue(data);
  api.post.mockReset();
});

describe('AdminPage', () => {
  it('shows counts and every ticket', async () => {
    renderPage();
    expect(await screen.findByText('ESC-AAAA1111')).toBeInTheDocument();
    expect(screen.getByText('ESC-BBBB2222')).toBeInTheDocument();
    expect(screen.getByTestId('count-open')).toHaveTextContent('1');
    expect(screen.getByTestId('count-approved')).toHaveTextContent('1');
    expect(screen.getByText(/high risk amount · 6000/)).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('/admin/tickets');
  });

  it('filters by status when a count card is clicked', async () => {
    renderPage();
    await screen.findByText('ESC-AAAA1111');
    await userEvent.click(screen.getByRole('button', { name: /open/i }));
    expect(api.get).toHaveBeenLastCalledWith('/admin/tickets?status=open');
  });

  it('resolves an open ticket with a note; only open tickets have the button', async () => {
    api.post.mockResolvedValue({ status: 'resolved' });
    renderPage();
    await screen.findByText('ESC-AAAA1111');
    expect(screen.getAllByRole('button', { name: 'Resolve' })).toHaveLength(1);

    await userEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Resolve' });
    expect(submit).toBeDisabled(); // a note is required
    await userEvent.type(
      within(dialog).getByLabelText('Resolution note'),
      'Try Savings.'
    );
    await userEvent.click(submit);

    expect(api.post).toHaveBeenCalledWith(
      '/admin/tickets/ESC-AAAA1111/resolve',
      { note: 'Try Savings.' }
    );
  });

  it('tells non-admins this page is not for them, without loading tickets', () => {
    currentUser = { isAdmin: false };
    renderPage();
    expect(screen.getByText(/admins only/i)).toBeInTheDocument();
    expect(api.get).not.toHaveBeenCalled();
  });

  it('explains a 403 from the API', async () => {
    api.get.mockRejectedValue(
      Object.assign(new Error('Admins only.'), { status: 403 })
    );
    renderPage();
    expect(
      await screen.findByText('You are not an admin.', {}, { timeout: 4000 })
    ).toBeInTheDocument();
  });
});

describe('AdminPage approvals', () => {
  const pending = (userId) => ({
    total: 1,
    counts: { pending_approval: 1 },
    tickets: [
      {
        ticket_id: 'ESC-CCCC3333',
        user_id: userId,
        reason: 'high_risk_amount',
        status: 'pending_approval',
        lines: [{ kind: 'expense', amount: 6000, category: 'Dining' }],
        created_at: '2026-12-10T03:00:00',
      },
    ],
  });

  it.each([
    ['Approve', 'approve', 'approved'],
    ['Reject', 'reject', 'rejected'],
  ])('%s sends the decision', async (label, action, status) => {
    currentUser = { id: 'admin-1', isAdmin: true };
    api.get.mockResolvedValue(pending('user-1'));
    api.post.mockResolvedValue({ status });
    renderPage();

    await userEvent.click(await screen.findByRole('button', { name: label }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: label }));

    expect(api.post).toHaveBeenCalledWith(
      `/admin/tickets/ESC-CCCC3333/${action}`,
      {}
    );
  });

  it("offers no buttons for the admin's own request", async () => {
    currentUser = { id: 'admin-1', isAdmin: true };
    api.get.mockResolvedValue(pending('admin-1'));
    renderPage();
    expect(
      await screen.findByText(/another admin decides/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });
});
