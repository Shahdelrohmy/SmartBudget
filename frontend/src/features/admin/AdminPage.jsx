import { useState } from 'react';
import { toast } from 'sonner';
import { PageHeader } from '@/components/common/PageHeader';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { useCurrentUser } from '@/features/auth/hooks';
import { useAdminTickets, useDecideTicket, useResolveTicket } from './api';

export const STATUS_LABEL = {
  open: 'Open',
  pending_approval: 'Waiting for approval',
  approved: 'Approved',
  rejected: 'Rejected',
  resolved: 'Resolved',
  failed: 'Not saved',
};
const FILTERS = [
  'open',
  'pending_approval',
  'approved',
  'rejected',
  'resolved',
  'failed',
];

const when = (ts) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString();
};

function ResolveDialog({ ticket, onClose }) {
  const resolve = useResolveTicket();
  const [note, setNote] = useState('');
  const submit = (event) => {
    event.preventDefault();
    resolve.mutate(
      { ticketId: ticket.ticket_id, note: note.trim() },
      {
        onSuccess: () => {
          toast.success(`${ticket.ticket_id} resolved`);
          onClose();
        },
        onError: (error) => toast.error(error.message),
      }
    );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Resolve {ticket.ticket_id}</DialogTitle>
            <DialogDescription>
              The note is shown to the user in their Tickets list. Do not
              include other people&apos;s data.
            </DialogDescription>
          </DialogHeader>
          <Textarea
            aria-label="Resolution note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={4}
            required
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!note.trim() || resolve.isPending}>
              Resolve
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const itemText = (line) =>
  [line.kind, line.amount, line.category, line.note, line.date]
    .filter(Boolean)
    .join(' · ');

const VERB = { approve: 'Approve', reject: 'Reject' };

function DecisionDialog({ ticket, action, onClose }) {
  const decide = useDecideTicket();
  const [note, setNote] = useState('');
  const submit = (event) => {
    event.preventDefault();
    decide.mutate(
      { ticketId: ticket.ticket_id, action, note: note.trim() },
      {
        onSuccess: (data) => {
          if (data.status === 'failed') {
            toast.error(`${ticket.ticket_id} approved, but it was not saved`);
          } else {
            toast.success(`${ticket.ticket_id} ${data.status}`);
          }
          onClose();
        },
        onError: (error) => toast.error(error.message),
      }
    );
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>
              {VERB[action]} {ticket.ticket_id}
            </DialogTitle>
            <DialogDescription>
              {action === 'approve'
                ? 'The transaction is saved in the account of the user who asked.'
                : 'Nothing will be saved.'}{' '}
              The user sees the decision and your note.
            </DialogDescription>
          </DialogHeader>
          <ul className="text-sm">
            {ticket.lines?.map((line, i) => (
              <li key={i} dir="auto">
                {itemText(line)}
              </li>
            ))}
          </ul>
          <Textarea
            aria-label="Note to the user (optional)"
            placeholder="Note to the user (optional)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            rows={3}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant={action === 'reject' ? 'destructive' : 'default'}
              disabled={decide.isPending}
            >
              {VERB[action]}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function AdminPage() {
  const user = useCurrentUser();
  const [status, setStatus] = useState(null);
  const [resolving, setResolving] = useState(null);
  const [deciding, setDeciding] = useState(null);
  const tickets = useAdminTickets(status, Boolean(user?.isAdmin));

  if (user && !user.isAdmin) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title="Admin" description="This page is for admins only." />
      </div>
    );
  }

  const counts = tickets.data?.counts ?? {};
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <PageHeader
        title="Admin"
        description="Escalation tickets from every user."
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {FILTERS.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={status === s}
            onClick={() => setStatus(status === s ? null : s)}
            className="text-start"
          >
            <Card className={status === s ? 'ring-primary ring-2' : undefined}>
              <CardContent className="space-y-1 p-4">
                <p className="text-muted-foreground text-xs">
                  {STATUS_LABEL[s]}
                </p>
                <p
                  className="text-2xl font-semibold"
                  data-testid={`count-${s}`}
                >
                  {tickets.isPending ? '–' : (counts[s] ?? 0)}
                </p>
              </CardContent>
            </Card>
          </button>
        ))}
      </div>

      <Card>
        <CardContent className="p-0">
          {tickets.isPending && (
            <div className="space-y-2 p-4" aria-label="Loading tickets">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          )}
          {tickets.isError && (
            <p role="alert" className="text-muted-foreground p-4 text-sm">
              {tickets.error?.status === 403
                ? 'You are not an admin.'
                : 'Could not load tickets.'}
            </p>
          )}
          {tickets.data?.tickets.length === 0 && (
            <p className="text-muted-foreground p-4 text-sm">
              No tickets{status ? ` with status “${STATUS_LABEL[status]}”` : ''}
              .
            </p>
          )}
          {tickets.data?.tickets.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Ticket</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>User</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-end">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {tickets.data.tickets.map((t) => (
                  <TableRow key={t.ticket_id}>
                    <TableCell className="font-mono text-xs">
                      {t.ticket_id}
                    </TableCell>
                    <TableCell className="text-sm">
                      {t.reason?.replaceAll('_', ' ')}
                      {t.amounts?.length ? ` · ${t.amounts.join(', ')}` : ''}
                      {t.lines?.map((line, i) => (
                        <p
                          key={i}
                          dir="auto"
                          className="text-muted-foreground text-xs"
                        >
                          {itemText(line)}
                        </p>
                      ))}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {t.user_id?.slice(-6)}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-xs">
                      {when(t.created_at)}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={t.status === 'open' ? 'default' : 'outline'}
                      >
                        {STATUS_LABEL[t.status] ?? t.status}
                      </Badge>
                      {t.resolution?.note && (
                        <p className="text-muted-foreground mt-1 max-w-48 truncate text-xs">
                          {t.resolution.note}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="text-end">
                      {t.status === 'open' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setResolving(t)}
                        >
                          Resolve
                        </Button>
                      )}
                      {t.status === 'pending_approval' &&
                        (t.user_id === user?.id ? (
                          <span className="text-muted-foreground text-xs">
                            Your request: another admin decides
                          </span>
                        ) : (
                          <div className="flex justify-end gap-2">
                            <Button
                              size="sm"
                              onClick={() =>
                                setDeciding({ ticket: t, action: 'approve' })
                              }
                            >
                              Approve
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                setDeciding({ ticket: t, action: 'reject' })
                              }
                            >
                              Reject
                            </Button>
                          </div>
                        ))}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {resolving && (
        <ResolveDialog ticket={resolving} onClose={() => setResolving(null)} />
      )}
      {deciding && (
        <DecisionDialog {...deciding} onClose={() => setDeciding(null)} />
      )}
    </div>
  );
}
