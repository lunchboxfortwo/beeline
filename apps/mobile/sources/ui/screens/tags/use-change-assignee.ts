import { useCallback, useRef, useState } from 'react';
import type { WorkItemView } from '@beeline/api-contract/phone';
import { loadWorkBoard } from '@/buzz/work-board-store';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';

/**
 * The one way to change a work item's assignee, shared by the task sheet and
 * the thread header: ignores repeat taps while a change is in flight, then
 * refreshes the board.
 */
export function useChangeAssignee({
  item,
  workspaceId,
  onAssign,
}: {
  item: WorkItemView | undefined;
  workspaceId?: string;
  onAssign?: (item: WorkItemView, identityId: string | null) => Promise<void | boolean>;
}) {
  const busy = useRef(false);
  const [changing, setChanging] = useState(false);
  const change = useCallback(
    async (assigneeId: string | null) => {
      if (!item || item.roomArchived || busy.current) return;
      if (assigneeId === (item.assignee?.pubkey ?? null)) return;
      busy.current = true;
      setChanging(true);
      try {
        if (onAssign) {
          await onAssign(item, assigneeId);
        } else {
          await monolithPhoneOperation('updateWorkItem', {
            roomId: item.roomId,
            id: item.id,
            assigneeId,
          });
          if (workspaceId) await loadWorkBoard(workspaceId, true);
        }
      } catch {
        /* The shared connection owner handles transport failures. */
      } finally {
        busy.current = false;
        setChanging(false);
      }
    },
    [item, workspaceId, onAssign],
  );
  return { change, changing };
}
