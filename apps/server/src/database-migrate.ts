import { AGENT_TURN_END_SCHEMA, RETIRED_STOP_CONTROLS } from './agent-turn-end.js';
import { HELPER_READ_SCHEMA } from './schema/helper-read-windows.js';
import { DELETED_ROOM_STORAGE_SCHEMA } from './deleted-room-storage.js';
import { SCHEDULE_SCHEDULER_ID, SCHEDULE_SCHEDULER_NAME, SCHEDULE_SCHEDULER_HANDLE } from '@beeline/api-contract/scheduled-prompts';
import { implementerBlocksSchema } from './implementer-blocks.js';
import { needsYouMarksSchema } from './needs-you-marks.js';
import { backfillThreadImplementers } from './corner-lifecycle.js';
import { WORK_BOARD_SCHEMA } from './work-board-schema.js';
import { DIAGNOSTIC_COMMAND_SCHEMA } from './diagnostics-schema.js';
import { SQUIRE_MACHINE_SCHEMA } from './squire-machine.js';
import { backfillSquireMachines } from './squire-machine.js';
import { AGENT_PROFILE_SCHEMA, migrateAgentProfiles } from './migrations/agent-profiles.js';
import { IDENTITY_HANDLE_SCHEMA, WORKSPACE_HANDLE_SCHEMA } from './workspace-handles.js';
import { CHAT_SEQ_INDEX, CHAT_SEQ_SCHEMA } from './chat-seq.js';
import { OWNED_MODEL_ATTEMPT_SCHEMA } from './owned-model-attempt.js';
import { RETIRED_OWNED_MODEL_CREDENTIAL_SCHEMA } from './owned-model-credential.js';
import { SENTRY_WAKE_SOURCE_SCHEMA } from './sentry-wake-source.js';
import { CONNECTOR_OFFER_EXPIRY_SCHEMA } from './connector-offer-expiry.js';
import { PENDING_ATTACHMENT_SOURCE_SCHEMA } from './pending-attachment-source.js';
import { AGENT_SCHEDULE_SOURCE_SCHEMA } from './agent-schedule-source.js';
import { HELPER_USAGE_SCHEMA } from './helper-usage.js';
import { HELPER_OVERLAY_SCHEMA } from './helper-overlay.js';
import { BACKGROUND_DUE_SOURCE_SCHEMA } from './background-due-source.js';
import { MCP_MEMBER_STREAM_SCHEMA } from './rooms-mcp-stream.js';
import { X_SIGNUP_DELIVERY_SCHEMA } from './x-ads.js';
import { SERVER_LEASE_DEADLINE_SCHEMA } from './server-lease-deadlines.js';
import { commandCompletionSchema } from './command-completion.js';
import { ROUTER_COMMAND_SCHEMA } from './router-command-ledger.js';
import { migratePendingAgentPlaceResets } from './agent-place-reset.js';
import { AGENT_CORNER_HOLDS_SCHEMA } from './schema/agent-corner-holds.js';
import { MOBILE_MINIMUM_SCHEMA } from './mobile-minimum.js';
import { STARTER_ONBOARDING_SCHEMA } from './starter-onboarding-run.js';
import { NEXT_DAY_CHECKIN_SCHEMA } from './next-day-checkin.js';
import { ROOMS_MCP_SCHEMA } from './rooms-mcp-schema.js';
import { backfillMcpMembers } from './rooms-mcp-members.js';
import { seedPreregisteredMcpClients } from './rooms-mcp-preregistered.js';
import { backfillCornerHoldMessages, releaseArchivedCornerHolds } from './corner-holds.js';
import { OPERATOR_SYSTEM_DM_SCHEMA } from './operator-system-dm.js';
import { OPERATOR_FINANCES_SCHEMA } from './operator-finances.js';
import { PUSH_OUTBOX_SCHEMA } from './push-outbox.js';
import { LEGACY_STORAGE_SCHEMA } from './schema/legacy-storage.js';
import { CORNER_PERSON_STATE_SCHEMA } from './corner-person-state.js';
import { CORNER_MEMBERSHIPS_SCHEMA } from './schema/corner-memberships.js';
import { FREE_AGENTS_SCHEMA } from './free-agents.js';
import { backfillSystemEventKinds } from './system-lines.js';
import { SUBSCRIPTION_WEBHOOKS_SCHEMA } from './subscription-webhooks.js';
import { AGENT_SUBSCRIPTIONS_SCHEMA } from './agent-subscriptions.js';
import { PROVIDER_WEBHOOKS_SCHEMA } from './provider-webhooks.js';
import { SENTRY_WAKE_SCHEMA } from './sentry-wake.js';
import { seedSentryDigestAuthority } from './sentry-digest-authority.js';
import { backfillFeedbackMessageGuidance } from './feedback-triage-workflow.js';
import { CORNER_MERGE_HOLDS_SCHEMA } from './schema/corner-merge-holds.js';
import { saveUnsavedWorkflowRunStatus, workflowBackfillOnce } from './workflow-cleanup.js';
import { workflowRunIsLiveSql, workflowRunStatusUnsavedSql } from './workflow-run-saved-status.js';
import { AGENT_COMMAND_SCHEMA } from './agent-command.js';
import { GITHUB_STAR_PROMPT_SCHEMA } from './github-star-prompt.js';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { backfillCornerLifecycleRuns, deleteStoredCornerWorkflows } from './corner-lifecycle.js';
import { withdrawSupersededGrantAsks } from './grant-policy-upgrade.js';
import { backfillRegistryApps } from './app-connections.js';
import { postgresLiveSchema } from './postgres-live.js';
import { COMPUTER_EXPIRY_SCHEMA } from './computer-expiry-schema.js';
import { CHOICE_EXPIRY_SCHEMA } from './choice-expiry-schema.js';
import { askingMessageSql, cardExpiresAtSql, EXPIRING_CARD_TYPES } from './needs-you.js';
import { cornerOwedSchemaSql } from './corner-owed.js';
import { cornerWaitingFunctionSql } from './corner-waiting.js';
import { CORNER_ATTENTION_SCHEMA } from './corner-attention.js';
import { MESSAGE_ASKS_INDEX_SCHEMA } from './message-asks.js';
import { cornerFollowsSchemaSql } from './corner-follow.js';
import { migrationScript } from './migration-ddl.js';
import { runMigrationStep } from './migration-steps.js';
import { SqlDatabase, SCHEMA, MESSAGE_CURSOR_MS_SQL } from './database.js';
import { MEMBERSHIP_ROLE_SCHEMA, retireOrphanRoomMemberships } from './membership-join.js';
import { createIndexConcurrently, backfillMessageSearchDocuments, backfillSquireApprovalExpiry, compactPushClaims, backfillCornerOwed, backfillPerItemEventSubscriptions, backfillInstitutionalMemoryRollout, backfillConnectorMachineId } from './database-backfill-squire-approval-expiry.js';



export async function migrate(
  database: SqlDatabase,
  options: { deferData?: boolean } = {},
): Promise<void> {
  const ddlScript = migrationScript(database);
  // A transaction pooler does not apply the pools' startup `-c jit=off`, so
  // production sessions still JIT-compiled every large read (seconds per read).
  // A database default reaches every new session, pooled or direct; a role
  // that does not own the database can still set its own default.
  await runMigrationStep('database JIT default', async () => {
    await database.query(`DO $$ BEGIN
      EXECUTE format('ALTER DATABASE %I SET jit = off', current_database());
    EXCEPTION WHEN insufficient_privilege THEN
      ALTER ROLE CURRENT_USER SET jit = off;
    END $$`);
  });
  await ddlScript('server schema', SCHEMA);
  await ddlScript('membership roles', MEMBERSHIP_ROLE_SCHEMA, true);
  await ddlScript('Work board', WORK_BOARD_SCHEMA);
  await ddlScript('Rooms MCP OAuth', ROOMS_MCP_SCHEMA);
  await ddlScript('historical storage schema', LEGACY_STORAGE_SCHEMA);
  await ddlScript('webhook retention index',
    `CREATE INDEX CONCURRENTLY github_webhook_deliveries_received_idx
     ON github_webhook_deliveries(received_at)`);
  await ddlScript('terminal push claim expiry index',
    `CREATE INDEX CONCURRENTLY push_delivery_claims_terminal_idx
     ON push_delivery_claims(completed_at)
     WHERE status IN ('delivered','suppressed','failed','uncertain')`);
  await ddlScript('pending read-clear claim index',
    `CREATE INDEX CONCURRENTLY push_delivery_claims_read_clear_idx
     ON push_delivery_claims(device_token,message_id)
     WHERE status='delivered' AND read_cleared_at IS NULL`);
  await ddlScript('wallet delegation',
    `ALTER TABLE wallet_bindings ADD COLUMN IF NOT EXISTS delegation_standing boolean NOT NULL DEFAULT false`,
  );
  await ddlScript('agent command schema', AGENT_COMMAND_SCHEMA);
  await runMigrationStep('record thread implementers', () => backfillThreadImplementers(database));
  await ddlScript('diagnostic command observations', DIAGNOSTIC_COMMAND_SCHEMA);
  await ddlScript('remove pending restart uniqueness', 'DROP INDEX CONCURRENTLY IF EXISTS agent_commands_one_restart');
  await ddlScript('agent turn ending', AGENT_TURN_END_SCHEMA);
  await ddlScript('completed helper restart markers',
    `CREATE INDEX CONCURRENTLY agent_commands_place_resets ON agent_commands(agent_id,room_id,inbox_sequence DESC)
      WHERE action='restart' AND state='complete'`);
  await runMigrationStep('complete legacy helper restart requests', () => migratePendingAgentPlaceResets(database));
  await ddlScript('retired stop controls', RETIRED_STOP_CONTROLS);
  // The previous serving/rollback image still owns its notification capture
  // triggers. Retire them together with their storage in a later contract release.
  await ddlScript('helper conversation read windows', HELPER_READ_SCHEMA);
  await ddlScript('deleted room storage facts', DELETED_ROOM_STORAGE_SCHEMA);
  await ddlScript('router command identity', ROUTER_COMMAND_SCHEMA);
  await ddlScript('retired turn recovery schema', `
    ALTER TABLE agent_turns ADD COLUMN IF NOT EXISTS startup_outcome text;
    DROP TRIGGER IF EXISTS defer_startup_wake ON agent_commands;
  `);
  await ddlScript('free agents schema', FREE_AGENTS_SCHEMA);
  await runMigrationStep('Workspace member cleanup', async () => {
    await workflowBackfillOnce(database, 'workspace-members-cleanup-v1', db => db.transaction(async tx => {
      await retireOrphanRoomMemberships(tx);
    }));
  });
  await ddlScript('retired membership alias', 'DROP VIEW IF EXISTS effective_memberships;');
  await ddlScript('machine Squire source', SQUIRE_MACHINE_SCHEMA);
  await ddlScript('workspace handles', WORKSPACE_HANDLE_SCHEMA);
  await ddlScript('chat message numbers', CHAT_SEQ_SCHEMA);
  await ddlScript('chat message number lookup',
    CHAT_SEQ_INDEX);
  await ddlScript('stable identity handles', IDENTITY_HANDLE_SCHEMA);
  await runMigrationStep('scheduled message author', async () => {
    await database.query(
      `INSERT INTO identities(id,kind,name,person_handle,hidden_from_roster) VALUES($1,'human',$2,$3,true)
       ON CONFLICT(id) DO UPDATE SET person_handle=EXCLUDED.person_handle
       WHERE identities.person_handle IS DISTINCT FROM EXCLUDED.person_handle`,
      [SCHEDULE_SCHEDULER_ID, SCHEDULE_SCHEDULER_NAME, SCHEDULE_SCHEDULER_HANDLE],
    );
  });
  await ddlScript('one pending app sign-in card',
    `CREATE UNIQUE INDEX CONCURRENTLY messages_pending_app_sign_in_unique
      ON messages(room_id,(card->>'appId'),(card->>'ownerId')) NULLS NOT DISTINCT
      WHERE card_type='app-sign-in' AND card->>'status'='pending'`);
  await runMigrationStep('one presence per agent', async()=>{
    await database.query(`DELETE FROM live_outputs presence USING (
      SELECT room_id,agent_id,turn_id,row_number() OVER(PARTITION BY agent_id ORDER BY updated_at DESC,room_id,turn_id) position
      FROM live_outputs WHERE kind='presence') duplicate
      WHERE presence.kind='presence' AND presence.room_id=duplicate.room_id
        AND presence.agent_id=duplicate.agent_id AND presence.turn_id=duplicate.turn_id AND duplicate.position>1`);
    await createIndexConcurrently(database,'live_outputs_one_presence',
      `CREATE UNIQUE INDEX CONCURRENTLY live_outputs_one_presence ON live_outputs(agent_id) WHERE kind='presence'`);
  });
  await ddlScript('identity handle lookup',
    `CREATE INDEX CONCURRENTLY identities_person_handle_lookup ON identities(lower(person_handle))`);
  await ddlScript('one GitHub account per identity',
    `CREATE UNIQUE INDEX CONCURRENTLY identity_github_owner_unique
      ON identity_external_links(identity_id) WHERE provider='github'`);
  await ddlScript('one Google account per identity',
    `CREATE UNIQUE INDEX CONCURRENTLY identity_google_owner_unique
      ON identity_external_links(identity_id) WHERE provider='google'`);
  await ddlScript('unique service review reservation',
    `CREATE UNIQUE INDEX CONCURRENTLY service_review_visits_workspace_run_unique
      ON service_review_visits(workspace_id,run_id)`);
  await ddlScript('unique open feedback match',
    `CREATE UNIQUE INDEX CONCURRENTLY feedback_items_open_match_unique
      ON feedback_items(category,summary_key,tool_name) NULLS NOT DISTINCT
      WHERE source_kind='agent' AND status IN ('new','filed','attached')`);
  await ddlScript('retire nonunique feedback match',
    `DROP INDEX CONCURRENTLY IF EXISTS feedback_items_open_match_idx;`);
  await ddlScript('unique warning guide start',
    `CREATE UNIQUE INDEX CONCURRENTLY free_agent_guide_warning
     ON free_agent_events(agent_id,(detail->>'warningId')) WHERE kind='guide_started'`);
  await ddlScript('retired model credential schema', RETIRED_OWNED_MODEL_CREDENTIAL_SCHEMA);
  await ddlScript('owned model attempts', OWNED_MODEL_ATTEMPT_SCHEMA);
  await ddlScript('starter onboarding schema', STARTER_ONBOARDING_SCHEMA);
  await ddlScript('checkin human history index',
    `CREATE INDEX CONCURRENTLY messages_checkin_author_history ON messages(author_id,created_at,id)
     WHERE presentation='message' AND system_event IS NULL`);
  await ddlScript('next day checkin schema', NEXT_DAY_CHECKIN_SCHEMA);
  await ddlScript('room pending command index',
    `CREATE INDEX CONCURRENTLY agent_commands_room_pending_status
     ON agent_commands(room_id,agent_id,created_at,id)
     WHERE state='pending' AND action='input'
       AND reason IN ('human_tag','direct_message')`);
  await ddlScript('agent subscriptions', AGENT_SUBSCRIPTIONS_SCHEMA);
  await ddlScript('subscription webhook calls', SUBSCRIPTION_WEBHOOKS_SCHEMA);
  await ddlScript('provider webhooks', PROVIDER_WEBHOOKS_SCHEMA);
  await ddlScript('sentry wakes', SENTRY_WAKE_SCHEMA);
  await ddlScript('operator System DMs', OPERATOR_SYSTEM_DM_SCHEMA);
  await ddlScript('operator finances snapshots', OPERATOR_FINANCES_SCHEMA);
  await ddlScript('operator model cost history index',
    `CREATE INDEX CONCURRENTLY free_agent_events_model_cost_at ON free_agent_events(at)
     WHERE kind='model_usage'`);
  await ddlScript('github star prompt schema', GITHUB_STAR_PROMPT_SCHEMA);
  await ddlScript('mobile store minimum schema', MOBILE_MINIMUM_SCHEMA);
  // Bounded operator history reads use date-leading indexes rather than
  // scanning the message/turn ledgers once for every plotted day.
  await ddlScript('operator message history index',
    `CREATE INDEX CONCURRENTLY messages_operator_history_idx
     ON messages(created_at,author_id) WHERE presentation='message' AND deleted_at IS NULL`);
  // Membership attention refreshes ask for this person's last answer in each
  // candidate Room. A date-leading index re-scans history for every item when
  // a newcomer has no answers.
  await ddlScript('corner answer lookup index',
    `CREATE INDEX CONCURRENTLY messages_room_author_answer_idx
     ON messages(room_id,author_id,created_at DESC)
     WHERE presentation='message' AND deleted_at IS NULL`);
  // Chat-list, Room and live turn reads keep each agent's newest turn in a
  // Room. Ranking from index entries reads one heap row per agent, not one
  // per turn the agent ever had there.
  await ddlScript('room agent latest turn index',
    `CREATE INDEX CONCURRENTLY agent_turns_room_agent_latest_idx
     ON agent_turns(room_id,agent_id,created_at DESC,request_id DESC) INCLUDE(status)`);
  await ddlScript('operator turn history index',
    `CREATE INDEX CONCURRENTLY agent_turns_operator_history_idx ON agent_turns(created_at) INCLUDE(status)`);
  await ddlScript('operator invited join history index',
    `CREATE INDEX CONCURRENTLY memberships_operator_invited_history_idx
     ON memberships(joined_at,invited_by) WHERE room_id IS NULL AND invited_by IS NOT NULL`);
  await ddlScript('operator invite creation index',
    `CREATE INDEX CONCURRENTLY invites_operator_created_idx
     ON invites(created_at,created_by) WHERE created_at IS NOT NULL`);
  await ddlScript('operator pairing code creation index',
    `CREATE INDEX CONCURRENTLY agent_pairing_codes_operator_created_idx
     ON agent_pairing_codes(created_at,created_by) WHERE created_at IS NOT NULL`);
  await ddlScript('operator turn token index',
    `CREATE INDEX CONCURRENTLY agent_turns_operator_tokens_idx
     ON agent_turns(created_at,agent_id) INCLUDE (input_tokens,output_tokens)`);
  await ddlScript('operator repository link index',
    `CREATE INDEX CONCURRENTLY repository_link_successes_operator_linked_idx
     ON repository_link_successes(first_linked_at,identity_id)`);
  await ddlScript('operator repository card index',
    `CREATE INDEX CONCURRENTLY messages_repository_onboarding_idx
     ON messages(created_at) WHERE card_type='repository-onboarding' AND deleted_at IS NULL`);
  await ddlScript('operator unrevoked daemon token index',
    `CREATE INDEX CONCURRENTLY daemon_tokens_unrevoked_created_idx
     ON daemon_tokens(agent_id,created_at) WHERE revoked_at IS NULL`);
  await ddlScript('message cursor index',
    `CREATE INDEX CONCURRENTLY messages_room_cursor_idx ON messages (room_id,
     (${MESSAGE_CURSOR_MS_SQL}), id)`);
  await ddlScript('live activity index',
    `CREATE INDEX CONCURRENTLY messages_live_activity_idx
     ON messages(room_id,author_id,created_at DESC,id DESC)
     WHERE presentation='activity' AND durable_fact IS NULL`);
  await ddlScript('unread cursor index',
    `CREATE INDEX CONCURRENTLY messages_unread_cursor_idx
     ON messages(room_id,created_at,id) INCLUDE(author_id)
     WHERE presentation<>'activity' AND card_type IS DISTINCT FROM 'grant-decision'
       AND card_type IS DISTINCT FROM 'connector-offer-decision'`);
  // Without this the drained backfill's first probe is a full heap read of the
  // busiest table on EVERY release, including every release that has nothing
  // left to fill. It is not empty once the backfill converges and is not meant
  // to be: it keeps one entry per conversational row the trigger never saw,
  // which is every pre-window row the backfill deliberately skips below. The
  // drain reads newest-first and stops at the window edge, so those entries are
  // never visited — they are exactly what makes a converged probe free.
  await ddlScript('search backfill index',
    `CREATE INDEX CONCURRENTLY messages_search_document_backfill_idx
     ON messages(created_at DESC)
     WHERE search_document IS NULL AND presentation='message'`);
  await ddlScript('search document index',
    `CREATE INDEX CONCURRENTLY messages_search_document_idx
     ON messages USING GIN(search_document)
     WHERE deleted_at IS NULL AND presentation='message'`);
  await ddlScript('search stem backfill index',
    `CREATE INDEX CONCURRENTLY messages_search_stem_document_backfill_idx
     ON messages(created_at DESC)
     WHERE search_stem_document IS NULL AND presentation='message'`);
  await ddlScript('search stem document index',
    `CREATE INDEX CONCURRENTLY messages_search_stem_document_idx
     ON messages USING GIN(search_stem_document)
     WHERE deleted_at IS NULL AND presentation='message'`);
  // Embedding-cycle scan: cheap once the backfill converges, for the same
  // reason as the search backfill index above (a filled row never re-enters
  // this partial index).
  await ddlScript('institutional memory embedding backfill index',
    `CREATE INDEX CONCURRENTLY institutional_memory_items_embedding_backfill_idx
       ON institutional_memory_items(updated_at ASC)
       WHERE state='active' AND deleted_at IS NULL AND embedding IS NULL`);
  // Exact distance scans stay inside one Workspace's small active set.
  await ddlScript('workspace skill embedding backfill index',
    `CREATE INDEX CONCURRENTLY workspace_skills_embedding_backfill_idx
       ON workspace_skills(updated_at ASC)
       WHERE state='active' AND embedding IS NULL`);
  // A corner's run state is its newest handoff card (corner-run.ts).
  await ddlScript('corner run card index',
    `CREATE INDEX CONCURRENTLY messages_corner_run_card_idx
     ON messages (room_id, ((card->>'seq')::int) DESC) WHERE card_type='corner-workflow-handoff'`);
  // A corner's worker and owner are its assignment commands (corner-worker.ts).
  await ddlScript('corner assignment index',
    `CREATE INDEX CONCURRENTLY agent_commands_corner_assignment_idx
     ON agent_commands (room_id, inbox_sequence) WHERE reason IN ('corner_objective','human_tag')`);
  await createIndexConcurrently(
    database, 'messages_corner_fact_idx',
    `CREATE INDEX CONCURRENTLY messages_corner_fact_idx
     ON messages ((card->>'cornerId')) WHERE card_type='daemon-fact'`,
  );
  // A finished preview finds the messages that attach its object by id instead
  // of scanning every message's attachment URLs (message-attachment-media.ts).
  // Attachments store URLs only (<origin>/v1/media/<objectId> or a relative
  // /v1/media/<objectId>); the function matches the same URLs as
  // url LIKE '%/v1/media/' || objectId for uuid object ids.
  // message_bump_pending_at is set with an object's preview metadata, moved
  // later after a pass that could not finish, and cleared once every attaching
  // message is bumped. A nullable column is added without a rewrite.
  await ddlScript('message attachment media index', `
CREATE OR REPLACE FUNCTION message_attachment_media_ids(attachments jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $media_ids$
  SELECT COALESCE(array_agg(media.id), '{}'::text[])
  FROM (
    SELECT substring(item->>'url' FROM '/v1/media/([0-9A-Fa-f-]{36})$') AS id
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(attachments)='array' THEN attachments ELSE '[]'::jsonb END
    ) item
  ) media
  WHERE media.id IS NOT NULL
$media_ids$;
CREATE INDEX CONCURRENTLY messages_attachment_media_idx
  ON messages USING GIN (message_attachment_media_ids(attachments))
  WHERE deleted_at IS NULL;
ALTER TABLE objects ADD COLUMN IF NOT EXISTS message_bump_pending_at timestamptz;
CREATE INDEX CONCURRENTLY objects_message_bump_pending_idx
  ON objects(message_bump_pending_at, id) WHERE message_bump_pending_at IS NOT NULL;`);
  // Machine connection changes find their one open notice without scanning
  // transcript history. messages is busy, so this index builds concurrently.
  await ddlScript('machine offline notice index',
    `CREATE INDEX CONCURRENTLY messages_machine_offline_open_idx
     ON messages((card->>'machineId'),(card->>'ownerId'))
     WHERE card_type='machine-offline' AND card->>'status'='open'`);
  // Reviewer recovery reads one successful sign-in without scanning transcript
  // history on each reconciliation. Build outside the busy messages transaction.
  await ddlScript('agent sign-in recovery index',
    `CREATE INDEX CONCURRENTLY messages_agent_sign_in_success_idx
     ON messages((card->>'agentId'),created_at DESC,id DESC)
     WHERE card_type='agent-sign-in' AND card->>'status'='signed-in'`);
  // The Needs-you tray finds undecided grant cards without reading transcripts.
  await ddlScript('grant request index',
    `CREATE INDEX CONCURRENTLY messages_grant_request_idx
     ON messages(room_id,created_at DESC) WHERE card_type='grant-request'`);
  // Without this, deleting a message with replies makes Postgres sequentially
  // scan the whole messages table for the FK check on reply_to_message_id,
  // which is what stalled DELETE FROM workspaces past the app pool's
  // statement_timeout (reported as the delete dialog hanging forever).
  await ddlScript('reply-to index',
    `CREATE INDEX CONCURRENTLY messages_reply_to_idx
     ON messages(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL`);
  // Every live-run check reads the start card's saved status through this index.
  await ddlScript('unique live workflow run',
    `CREATE UNIQUE INDEX CONCURRENTLY messages_workflow_run_live_unique
     ON messages(room_id,(card->>'workflowSlug'))
     WHERE card_type='workflow-handoff' AND id=card->>'runId' AND ${workflowRunIsLiveSql('card')}`);
  await ddlScript('workflow run live index',
    `CREATE INDEX CONCURRENTLY messages_workflow_run_live_idx
     ON messages(room_id) WHERE card_type='workflow-handoff' AND ${workflowRunIsLiveSql('card')}`);
  // The phone finds each persisted start card, then the latest handoff for
  // that run. Both indexes are built outside the schema transaction because
  // messages is a busy table.
  await ddlScript('workflow run start index',
    `CREATE INDEX CONCURRENTLY messages_workflow_run_start_idx
     ON messages(room_id,created_at DESC,id DESC)
     WHERE card_type='workflow-handoff' AND id=card->>'runId'`);
  await ddlScript('workflow run handoff index',
    `CREATE INDEX CONCURRENTLY messages_workflow_handoff_run_seq_idx
     ON messages(room_id,(card->>'runId'),((card->>'seq')::int) DESC NULLS LAST)
     WHERE card_type='workflow-handoff' AND card->>'runId' IS NOT NULL`);
  // Empty once every start card has its saved status, so each release's check is free.
  await ddlScript('workflow run status backfill index',
    `CREATE INDEX CONCURRENTLY messages_workflow_run_status_backfill_idx
     ON messages(id) WHERE card_type='workflow-handoff' AND ${workflowRunStatusUnsavedSql('card', 'id')}`);
  // The Task Tray reads sign-in and Trusty Squire approval cards at any age
  // (they leave only when decided or expired), so it reads them through these.
  await ddlScript('needs-you approval index',
    `CREATE INDEX CONCURRENTLY messages_needs_you_approval_idx
     ON messages(room_id)
     WHERE card_type IN ('agent-sign-in','app-sign-in','squire-approval') AND deleted_at IS NULL`);
  // Index the three deadlines read by DeadlineExpiry.
  await ddlScript('needs-you mark expiry index',
    `CREATE INDEX CONCURRENTLY needs_you_marks_open_first_seen_idx
     ON needs_you_marks(first_seen_at) WHERE cleared_at IS NULL`);
  await ddlScript('needs-you card expiry index',
    `CREATE INDEX CONCURRENTLY messages_needs_you_expiry_idx
     ON messages(${cardExpiresAtSql()})
     WHERE ${EXPIRING_CARD_TYPES} AND deleted_at IS NULL`);
  // Needs you reads only blocked and needs-decision reports. The broader
  // actionable index stays for rollout and rollback overlap.
  await ddlScript('needs-you report lookback index',
    `CREATE INDEX CONCURRENTLY messages_needs_you_report_status_idx
     ON messages(created_at) WHERE ${askingMessageSql()}`);
  await ddlScript('retire needs-you question-only index',
    `DROP INDEX CONCURRENTLY IF EXISTS messages_needs_you_question_idx;
     DROP INDEX CONCURRENTLY IF EXISTS messages_needs_you_report_idx;`);
  await ddlScript('squire decision index',
    `CREATE INDEX CONCURRENTLY messages_squire_decision_idx
     ON messages(room_id,(card->>'approvalId')) WHERE card_type='squire-approval-decision'`);
  await ddlScript('corner merge holds', CORNER_MERGE_HOLDS_SCHEMA);
  await ddlScript('agent corner holds', AGENT_CORNER_HOLDS_SCHEMA);
  await ddlScript('corner forwarded item index',
    `CREATE INDEX CONCURRENTLY messages_source_room_idx
     ON messages ((card->>'sourceRoomId')) WHERE card->>'sourceRoomId' IS NOT NULL`);
  await ddlScript('corner report message index',
    `CREATE INDEX CONCURRENTLY messages_report_request_idx
     ON messages (request_id) WHERE request_id IS NOT NULL`);
  await ddlScript('corner report origin index',
    `CREATE INDEX CONCURRENTLY agent_commands_report_origin_idx ON agent_commands
     ((CASE WHEN private_payload->>'originCornerId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       THEN (private_payload->>'originCornerId')::uuid ELSE room_id END))`);
  // The idle read counts Beeline's own idle notices for one thread. Without
  // this index it scans every command row on each read.
  await ddlScript('idle notice budget index',
    `CREATE INDEX CONCURRENTLY agent_commands_idle_notice_idx ON agent_commands
     ((private_payload->>'fromRoomId'),created_at)
     WHERE private_payload->>'authorId'='${SYSTEM_IDENTITY_ID}'
       AND private_payload->>'kind' IN ('report','message')`);
  await ddlScript('corner person state', CORNER_PERSON_STATE_SCHEMA);
  await ddlScript('corner membership guard', CORNER_MEMBERSHIPS_SCHEMA);
  await ddlScript('corner human report return index',
    `CREATE INDEX CONCURRENTLY corner_human_reports_return ON messages(room_id,created_at DESC,id DESC)
     WHERE card->>'reportToId' IS NOT NULL`);
  await ddlScript('corner human report worker index',
    `CREATE INDEX CONCURRENTLY corner_human_reports_worker ON messages(author_id,created_at DESC,id DESC)
     WHERE card->>'reportToId' IS NOT NULL`);
  await ddlScript('corner owed schema', cornerOwedSchemaSql());
  await ddlScript('message question lookups', MESSAGE_ASKS_INDEX_SCHEMA);
  await ddlScript('review repair parent index',
    `CREATE INDEX CONCURRENTLY agent_commands_review_repair_parent_v2_idx ON agent_commands(parent_command_id)
     WHERE reason IN ('order','message','reply') AND parent_command_id IS NOT NULL`);
  await ddlScript('implementer block columns', 'ALTER TABLE messages ADD COLUMN IF NOT EXISTS ask_closed_reason text;'+implementerBlocksSchema());
  await ddlScript('corner explicit wait function', cornerWaitingFunctionSql());
  // The idle function is built from the corner idle query. Import it after this
  // module has finished loading the command schema.
  const { currentIdleReportFunctionSql } = await import('./corner-idle.js');
  await ddlScript('current idle report function', currentIdleReportFunctionSql());
  await ddlScript('corner attention schema', CORNER_ATTENTION_SCHEMA);
  // Idle reads use bounded ordered probes, including a corner with a long
  // execution/transcript history. Build outside busy writer transactions.
  await ddlScript('corner idle turn history index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_turns_idle_latest_v2_idx
     ON agent_turns(room_id,ended_at DESC NULLS LAST,created_at DESC) INCLUDE(agent_id,status)`);
  await ddlScript('corner working turn index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_turns_working_room_v2_idx
     ON agent_turns(room_id,agent_id,request_id) WHERE status='working'`);
  await ddlScript('corner human input history index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_idle_human_history_idx
     ON messages(room_id,author_id,created_at DESC)
     WHERE presentation='message' AND system_event IS NULL`);
  await ddlScript('corner private report card index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_private_report_card_idx
     ON messages(id) WHERE card_type='agent-command' AND card->>'kind'='report'`);
  await ddlScript('corner human report origin history index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_human_report_origin_idx
     ON messages((card->>'sourceRoomId'),author_id,created_at DESC,id DESC)
     WHERE card->>'reportToId' IS NOT NULL`);
  await ddlScript('corner legacy human report history index',
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_human_report_legacy_idx
     ON messages(room_id,author_id,created_at DESC,id DESC)
     WHERE card->>'reportToId' IS NOT NULL AND card->>'sourceRoomId' IS NULL`);
  await ddlScript('corner follows schema', cornerFollowsSchemaSql());
  await ddlScript('live notification schema', (await postgresLiveSchema()));
  await ddlScript('sentry eligibility source', SENTRY_WAKE_SOURCE_SCHEMA);
  await ddlScript('agent schedule due source', AGENT_SCHEDULE_SOURCE_SCHEMA);
  await ddlScript('pending attachment due source', PENDING_ATTACHMENT_SOURCE_SCHEMA);
  await ddlScript('computer expiry source', COMPUTER_EXPIRY_SCHEMA);
  await ddlScript('choice expiry source', CHOICE_EXPIRY_SCHEMA);
  await ddlScript('connector offer expiry source', CONNECTOR_OFFER_EXPIRY_SCHEMA);
  await ddlScript('server lease deadlines', SERVER_LEASE_DEADLINE_SCHEMA);
  await ddlScript('X signup delivery deadlines', X_SIGNUP_DELIVERY_SCHEMA);
  await ddlScript('command completion notifications', commandCompletionSchema());
  await runMigrationStep('normalize machine Squire state', () => backfillSquireMachines(database));
  await ddlScript('MCP member stream', MCP_MEMBER_STREAM_SCHEMA, true);
  await ddlScript('Helper overlay demand', HELPER_OVERLAY_SCHEMA);
  await ddlScript('Helper usage ownership', HELPER_USAGE_SCHEMA);
  await ddlScript('push outbox', PUSH_OUTBOX_SCHEMA);
  await ddlScript('Needs you open items', needsYouMarksSchema(), true);
  await ddlScript('Background obligation sources', BACKGROUND_DUE_SOURCE_SCHEMA);
  await ddlScript('agent profile references', AGENT_PROFILE_SCHEMA, true);
  // Retired Tray clock and background storage remains through the serving and
  // rollback overlap. A later release owns its contract, after its readers drain.
  if (!options.deferData) await migrateData(database);
}


/** Idempotent data work runs after both schema owners have expanded. Each step
 * commits separately, so retrying a release resumes completed work. */
export async function migrateData(database: SqlDatabase): Promise<void> {
  const ddlScript = migrationScript(database);
  const dataStep = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    let result!: T;
    await runMigrationStep(name, async () => {
      result = await run();
    });
    return result;
  };
  await dataStep('current agent profiles', () => migrateAgentProfiles(database));
  await dataStep('standing Sentry digest authority', () => workflowBackfillOnce(
    database, 'sentry-digest-authority-v1', seedSentryDigestAuthority));
  await dataStep('feedback triage repository guidance', () => workflowBackfillOnce(
    database, 'feedback-triage-repository-guidance-v1', backfillFeedbackMessageGuidance));
  await dataStep('archived corner holds', () => releaseArchivedCornerHolds(database));
  await dataStep('corner hold messages', () => backfillCornerHoldMessages(database));
  const searchDocuments = await backfillMessageSearchDocuments(database, 200, true);
  await dataStep('Squire approval expiry backfill', () => backfillSquireApprovalExpiry(database));
  await dataStep('terminal push claims', () =>
    workflowBackfillOnce(database, 'terminal-push-claims-v1', compactPushClaims));
  if (searchDocuments)
    console.log(`backfillMessageSearchDocuments: filled ${searchDocuments} message row(s)`);
  await dataStep('corner owed backfill', () => backfillCornerOwed(database));
  await dataStep('blocks answered by review requests', () => workflowBackfillOnce(
    database, 'corner-blocks-answered-by-review-v1', db => db.query('SELECT backfill_blocks_answered_by_review()')));
  await dataStep('rooms MCP preregistered clients', () => seedPreregisteredMcpClients(database));
  const mcpMembers = await dataStep('rooms MCP members', () => backfillMcpMembers(database));
  if (mcpMembers) console.log(`backfillMcpMembers: created ${mcpMembers} member(s)`);
  await dataStep('stored corner workflows', () => deleteStoredCornerWorkflows(database));
  await dataStep('corner lifecycle runs', () => backfillCornerLifecycleRuns(database));
  await dataStep('workflow run status', () => saveUnsavedWorkflowRunStatus(database));

  await dataStep('system event kinds', () => backfillSystemEventKinds(database));
  const strippedSubscriptions = await dataStep('per-item event subscriptions', () =>
    backfillPerItemEventSubscriptions(database));
  if (strippedSubscriptions)
    console.log(
      `backfillPerItemEventSubscriptions: stripped per-item kinds from ${strippedSubscriptions} membership row(s)`,
    );
  await dataStep('system identity avatar', () => database.query(
    `UPDATE identities SET avatar='/v1/connectors/logo/system.svg',updated_at=now()
     WHERE id=$1 AND avatar IS DISTINCT FROM '/v1/connectors/logo/system.svg'`,
    [SYSTEM_IDENTITY_ID],
  ));
  // The shared Welcome Workspace is no longer reseeded at boot; a release-
  // owned step retires it (welcome-retirement.ts, run from index.ts).
  await dataStep('institutional rollout', () => backfillInstitutionalMemoryRollout(database));
  await dataStep('institutional memory lifecycle', async () => {
    await database.query(`WITH RECURSIVE explicit_chain AS (
        SELECT id FROM institutional_memory_items WHERE created_by_command_id IS NOT NULL
        UNION
        SELECT newer.id FROM institutional_memory_items newer
        JOIN explicit_chain older ON newer.supersedes_id=older.id
      )
      UPDATE institutional_memory_items SET explicit_save=true
      WHERE id IN (SELECT id FROM explicit_chain) AND explicit_save=false`);
    // The old curator marked items stale after 30 unused days. Those rows only
    // aged out, so they come back under the new rule (agent saves expire after
    // 90 unused days, explicit saves never)
    // instead of being blanked. A row that was superseded, whose key has a
    // current row, or whose source was deleted is really gone.
    await database.query(`WITH aged AS (
        SELECT DISTINCT ON (item.workspace_id,item.kind,COALESCE(item.subject_identity_id,''),
                            item.canonical_key,item.audience_kind) item.id
        FROM institutional_memory_items item
        WHERE item.state IN ('stale','archived') AND item.deleted_at IS NULL AND item.body<>''
          AND NOT EXISTS (SELECT 1 FROM institutional_memory_items newer
            WHERE newer.supersedes_id=item.id)
          AND NOT EXISTS (SELECT 1 FROM institutional_memory_items current
            WHERE current.state='active' AND current.workspace_id=item.workspace_id
              AND current.kind=item.kind
              AND COALESCE(current.subject_identity_id,'')=COALESCE(item.subject_identity_id,'')
              AND current.canonical_key=item.canonical_key
              AND current.audience_kind=item.audience_kind)
          AND NOT EXISTS (SELECT 1 FROM institutional_memory_item_sources source
            JOIN messages message ON message.id=source.message_id
            WHERE source.item_id=item.id AND message.deleted_at IS NOT NULL)
        ORDER BY item.workspace_id,item.kind,COALESCE(item.subject_identity_id,''),
                 item.canonical_key,item.audience_kind,item.updated_at DESC,item.id
      )
      UPDATE institutional_memory_items item SET state='active'
      FROM aged WHERE item.id=aged.id`);
    await database.query(`UPDATE institutional_memory_items
      SET body='',deleted_at=COALESCE(deleted_at,now()),state='stale'
      WHERE state<>'active' AND (body<>'' OR deleted_at IS NULL OR state='archived')`);
    await ddlScript('institutional_memory_items states', `
      ALTER TABLE institutional_memory_items DROP CONSTRAINT IF EXISTS institutional_memory_items_state_check;
      ALTER TABLE institutional_memory_items ADD CONSTRAINT institutional_memory_items_state_check CHECK (state IN ('active','stale','archived'));
    `);
    await database.query(`UPDATE workspace_skills SET state='stale'
      WHERE state='archived' AND deleted_at IS NULL`);
    await ddlScript('workspace_skills states', `
      ALTER TABLE workspace_skills DROP CONSTRAINT IF EXISTS workspace_skills_state_check;
      ALTER TABLE workspace_skills ADD CONSTRAINT workspace_skills_state_check CHECK (state IN ('active','stale','archived'));
    `);
    await database.query(`UPDATE institutional_memory_jobs
      SET status='dead',error='curator model jobs removed',updated_at=now()
      WHERE trigger_kind='curator' AND status IN ('pending','retry','claimed')`);
  });
  await dataStep('connector machine IDs', () => backfillConnectorMachineId(database));
  await dataStep('registry apps', () => backfillRegistryApps(database));
  const withdrawn = await dataStep('superseded grant asks', () =>
    withdrawSupersededGrantAsks(database));
  if (withdrawn) console.log(`withdrawSupersededGrantAsks: withdrew ${withdrawn} pending ask(s)`);
}
