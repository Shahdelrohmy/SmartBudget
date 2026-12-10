import { MessageSquare, Trash2 } from 'lucide-react';
import { differenceInCalendarDays } from 'date-fns';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const GROUPS = ['Today', 'Yesterday', 'Previous 7 days', 'Older'];

export function groupLabel(date, now = new Date()) {
  const days = differenceInCalendarDays(now, new Date(date));
  if (days <= 0) return GROUPS[0];
  if (days === 1) return GROUPS[1];
  if (days <= 7) return GROUPS[2];
  return GROUPS[3];
}

/** Past chats, newest first, grouped like other AI chat apps. */
export function ConversationList({
  conversations,
  loading,
  error,
  activeId,
  disabled,
  onOpen,
  onDelete,
  onClear,
}) {
  if (loading) {
    return (
      <div className="space-y-2" aria-label="Loading history">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-9 w-full" />
        ))}
      </div>
    );
  }
  if (error) {
    return (
      <p role="alert" className="text-muted-foreground text-sm">
        Could not load your chat history.
      </p>
    );
  }
  if (!conversations?.length) {
    return (
      <p className="text-muted-foreground text-sm">
        No saved chats yet. Your conversations will appear here.
      </p>
    );
  }

  const groups = GROUPS.map((label) => ({
    label,
    items: conversations.filter((c) => groupLabel(c.updatedAt) === label),
  })).filter((g) => g.items.length);

  return (
    <nav className="space-y-4" aria-label="Saved chats">
      {groups.map((group) => (
        <div key={group.label} className="space-y-1">
          <h2 className="text-muted-foreground px-2 text-xs font-medium">
            {group.label}
          </h2>
          <ul className="space-y-0.5">
            {group.items.map((c) => (
              <li
                key={c.id}
                className={cn(
                  'group hover:bg-muted flex items-center rounded-md',
                  c.id === activeId && 'bg-muted'
                )}
              >
                <button
                  type="button"
                  dir="auto"
                  disabled={disabled}
                  aria-current={c.id === activeId ? 'true' : undefined}
                  onClick={() => onOpen(c.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-2 text-start text-sm disabled:opacity-60"
                >
                  <MessageSquare className="text-muted-foreground size-3.5 shrink-0" />
                  <span className="truncate">{c.title}</span>
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0 opacity-60 group-hover:opacity-100 focus-visible:opacity-100"
                  disabled={disabled}
                  aria-label={`Delete chat: ${c.title}`}
                  onClick={() => onDelete(c)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="text-muted-foreground w-full justify-start"
        disabled={disabled}
        onClick={onClear}
      >
        Delete all chats
      </Button>
    </nav>
  );
}
