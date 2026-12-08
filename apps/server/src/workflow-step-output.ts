import type { CommandRow } from './agent-command.js';
import { workingTurnFreshSql } from './agent-turn-end.js';
import type { SqlDatabase } from './database.js';
import type { RunScope } from './workflow-runs.js';

/** Pin delivered queue items to visits within their status statement. */
export function workflowOutputBindingCtes(
  commandRelation: string,
  target?: { runIdSql: string; roomIdSql: string },
): string {
  const runRoomId = target?.roomIdSql ?? 'command.room_id';
  return `workflow_output_scope AS (
    SELECT command.id command_id,command.room_id,${runRoomId} run_room_id,command.parent_command_id,
      command.agent_id,command.source_message_id,
      COALESCE(${target?.runIdSql ?? 'NULL::text'},source.card->>'runId',choice_message.card->>'runId') run_id
    FROM ${commandRelation} command
    LEFT JOIN messages source ON source.id=command.source_message_id AND source.room_id=command.room_id
    LEFT JOIN room_choices choice ON choice.id::text=source.card->>'choiceId'
      AND choice.room_id=command.room_id
    LEFT JOIN messages choice_message ON choice_message.id=choice.message_id
    WHERE command.action='input' AND (source.id IS NOT NULL OR command.room_id<>${runRoomId})
  ), workflow_output_pins AS (
    SELECT scope.command_id,scope.run_room_id,COALESCE(parent_visit.id,latest.id) visit_id
    FROM workflow_output_scope scope
    LEFT JOIN LATERAL (
      SELECT message.id FROM messages message
      JOIN agent_commands parent ON parent.id=scope.parent_command_id AND parent.agent_id=scope.agent_id
      WHERE scope.room_id=scope.run_room_id AND message.room_id=scope.run_room_id
        AND message.card_type='workflow-handoff'
        AND message.card->'outputCommandIds' ? scope.parent_command_id
        AND (scope.run_id IS NULL OR message.card->>'runId'=scope.run_id)
      ORDER BY message.created_at DESC,message.id DESC LIMIT 1
    ) parent_visit ON true
    LEFT JOIN LATERAL (
      SELECT message.id
      FROM messages message
      WHERE parent_visit.id IS NULL AND message.room_id=scope.run_room_id
        AND message.card->>'runId'=scope.run_id
        AND message.card_type='workflow-handoff'
        AND message.card->>'toState' IS NOT NULL
        AND NOT COALESCE((message.card->>'reassigned')::boolean,false)
      ORDER BY (scope.room_id=scope.run_room_id AND message.id=scope.source_message_id) DESC,
        (message.card->>'seq')::int DESC NULLS LAST,message.created_at DESC,message.id DESC
      LIMIT 1
    ) latest ON true
    WHERE parent_visit.id IS NOT NULL OR latest.id IS NOT NULL
  ), workflow_output_bound AS (
    UPDATE messages message SET card=jsonb_set(message.card,'{outputCommandIds}',
      COALESCE(message.card->'outputCommandIds','[]'::jsonb)||to_jsonb(pinned.command_id))
    FROM workflow_output_pins pinned WHERE message.id=pinned.visit_id
      AND NOT EXISTS (
        SELECT 1 FROM messages bound WHERE bound.room_id=pinned.run_room_id
          AND bound.card_type=message.card_type AND bound.card->>'runId'=message.card->>'runId'
          AND bound.card->'outputCommandIds' ? pinned.command_id
      )
    RETURNING message.id
  )`;
}

/** Pin the handoff command to the authorized visit before moving the run. */
export async function bindWorkflowStepOutput(
  db: SqlDatabase,
  command: CommandRow,
  scope: Pick<RunScope, 'runId' | 'roomId'>,
): Promise<void> {
  await db.query(
    `WITH worked_command AS (SELECT * FROM agent_commands WHERE id=$1 AND room_id=$2),
     ${workflowOutputBindingCtes('worked_command', { runIdSql: '$3::text', roomIdSql: '$4::uuid' })} SELECT 1`,
    [command.id, command.room_id, scope.runId, scope.roomId],
  );
}

/** Build the pinned output projection when run history is read. */
export function workflowStepOutputJoinSql(): string {
  const turnIsWorking = workingTurnFreshSql('turn');
  return `LEFT JOIN LATERAL (
  SELECT array_agg(command.agent_id||':'||command.turn_request_id)
    FILTER (WHERE command.state='pending' AND turn.status='working'
      AND ${turnIsWorking}) output_turns,
    (array_agg(live.body->>'latestChunk' ORDER BY live.updated_at DESC)
      FILTER (WHERE command.state='pending' AND turn.status='working'
        AND ${turnIsWorking} AND live.body->>'latestChunk' IS NOT NULL))[1] live_output,
    (array_agg(jsonb_build_object('messageId',reply.id,'text',reply.text)
      ORDER BY reply.created_at DESC,reply.id DESC)
      FILTER (WHERE command.state='complete' AND reply.id IS NOT NULL))[1] final_reply
  FROM jsonb_array_elements_text(COALESCE(message.card->'outputCommandIds','[]'::jsonb)) pinned(command_id)
  JOIN agent_commands command ON command.id=pinned.command_id
    AND (command.room_id=message.room_id OR EXISTS (
      SELECT 1 FROM rooms thread JOIN rooms parent ON parent.id=thread.parent_id
        AND parent.workspace_id=thread.workspace_id
      WHERE thread.id=command.room_id AND parent.id=message.room_id
    ))
  LEFT JOIN agent_turns turn ON turn.room_id=command.room_id
    AND turn.agent_id=command.agent_id AND turn.request_id=command.turn_request_id
  LEFT JOIN live_outputs live ON live.room_id=command.room_id
    AND live.agent_id=command.agent_id AND live.turn_id=command.turn_request_id AND live.kind='draft'
  LEFT JOIN messages reply ON reply.id=command.result_message_id
    AND reply.room_id=command.room_id AND reply.author_id=command.agent_id
    AND reply.request_id=command.turn_request_id AND reply.presentation='message'
  WHERE turn.status IS NULL OR turn.status<>'cancelled'
) output ON true`;
}
