import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useTickets } from './api';

const STATUS = {
  open: { label: 'Sent to a human', variant: 'secondary' },
  pending_approval: { label: 'Waiting for an admin', variant: 'default' },
  approved: { label: 'Approved', variant: 'outline' },
  rejected: { label: 'Rejected', variant: 'outline' },
  resolved: { label: 'Resolved', variant: 'default' },
  failed: { label: 'Not saved', variant: 'destructive' },
};

const when = (ts) => {
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
};

/** Every time the agent passed something to a human, with its ticket number. */
export function TicketsDialog({ open, onOpenChange }) {
  const tickets = useTickets(open);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Escalation tickets</DialogTitle>
          <DialogDescription>
            Requests the agent passed to a human, and large transactions that
            need an admin&apos;s approval.
          </DialogDescription>
        </DialogHeader>

        {tickets.isPending && (
          <div className="space-y-2" aria-label="Loading tickets">
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        )}
        {tickets.isError && (
          <p role="alert" className="text-muted-foreground text-sm">
            Could not load your tickets.
          </p>
        )}
        {tickets.data?.length === 0 && (
          <p className="text-muted-foreground text-sm">
            No tickets yet. Nothing has been escalated.
          </p>
        )}
        {tickets.data?.length > 0 && (
          <ul className="divide-y">
            {tickets.data.map((t) => {
              const status = STATUS[t.status] ?? {
                label: t.status,
                variant: 'outline',
              };
              return (
                <li
                  key={t.ticket_id}
                  className="flex items-start justify-between gap-3 py-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-mono text-sm">{t.ticket_id}</p>
                    <p className="text-muted-foreground text-xs">
                      {t.reason?.replaceAll('_', ' ')}
                      {t.amounts?.length ? ` · ${t.amounts.join(', ')}` : ''}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {when(t.created_at)}
                    </p>
                    {t.resolution?.note && (
                      <p className="bg-muted mt-1 rounded-md p-2 text-sm">
                        <span className="text-muted-foreground text-xs">
                          Reply:{' '}
                        </span>
                        {t.resolution.note}
                      </p>
                    )}
                  </div>
                  <Badge variant={status.variant} className="shrink-0">
                    {status.label}
                  </Badge>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
