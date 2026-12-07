/** Store message identity references by id and resolve profile fields on each read. */
export const AGENT_PROFILE_SCHEMA = String.raw`
CREATE OR REPLACE FUNCTION beeline_message_profiles(value jsonb, place uuid, reading boolean)
RETURNS jsonb LANGUAGE plpgsql STABLE AS $profile$
DECLARE result jsonb; person identities%ROWTYPE; profile_id text;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'array' THEN
      SELECT COALESCE(jsonb_agg(beeline_message_profiles(item,place,reading) ORDER BY position),'[]')
        INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position);
      RETURN result;
    WHEN 'object' THEN
      SELECT COALESCE(jsonb_object_agg(key,beeline_message_profiles(item,place,reading)),'{}')
        INTO result FROM jsonb_each(value) AS parts(key,item);
    ELSE RETURN value;
  END CASE;

  profile_id := COALESCE(value->>'pubkey',value->>'identityId',value->>'id');
  IF profile_id IS NOT NULL
      AND (value->>'kind'='agent' OR value ?| ARRAY['handle','avatar','_agentProfile']) THEN
    SELECT * INTO person FROM identities WHERE id=profile_id AND kind='agent';
    IF FOUND THEN
      result := result - ARRAY['name','handle','avatar','face','face_id','_agentProfile'];
      IF reading THEN
        result := result || jsonb_strip_nulls(jsonb_build_object('name',person.name,
          'handle',beeline_room_handle(person.id,place),'avatar',person.avatar,'face',person.face_id));
      ELSE
        result := result || '{"_agentProfile":true}'::jsonb;
      END IF;
    END IF;
  END IF;

  IF value->>'agentId' IS NOT NULL AND value ?| ARRAY['agentName','agentHandle','agentAvatar','_agentFields'] THEN
    SELECT * INTO person FROM identities WHERE id=value->>'agentId' AND kind='agent';
    IF FOUND THEN
      result := result - ARRAY['agentName','agentHandle','agentAvatar','_agentFields'];
      IF reading THEN
        result := result || jsonb_strip_nulls(jsonb_build_object('agentName',person.name,
          'agentHandle',beeline_room_handle(person.id,place),'agentAvatar',person.avatar));
      ELSE
        result := result || '{"_agentFields":true}'::jsonb;
      END IF;
    END IF;
  END IF;
  RETURN result;
END;
$profile$;

CREATE OR REPLACE FUNCTION beeline_store_message_profiles()
RETURNS trigger LANGUAGE plpgsql AS $profile$
BEGIN
  NEW.card := beeline_message_profiles(NEW.card,NEW.room_id,false);
  RETURN NEW;
END;
$profile$;
CREATE OR REPLACE TRIGGER beeline_message_profiles BEFORE INSERT OR UPDATE OF card ON messages
FOR EACH ROW WHEN (NEW.card IS NOT NULL) EXECUTE FUNCTION beeline_store_message_profiles();

CREATE OR REPLACE FUNCTION beeline_replace_agent_mention(value text, old_handle text, new_handle text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $mention$
  SELECT CASE WHEN old_handle ~ '^[a-zA-Z0-9_-]+$' AND new_handle ~ '^[a-zA-Z0-9_-]+$'
    THEN regexp_replace(value,'(?<![[:alnum:]_@+.-])@'||old_handle||'(?![[:alnum:]_-])','@'||new_handle,'gi')
    ELSE value END;
$mention$;

CREATE OR REPLACE FUNCTION beeline_replace_agent_mention(value jsonb, old_handle text, new_handle text)
RETURNS jsonb LANGUAGE sql IMMUTABLE STRICT AS $mention$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(beeline_replace_agent_mention(value #>> '{}',old_handle,new_handle))
    WHEN 'array' THEN (SELECT COALESCE(jsonb_agg(beeline_replace_agent_mention(item,old_handle,new_handle)
      ORDER BY position),'[]') FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position))
    WHEN 'object' THEN (SELECT COALESCE(jsonb_object_agg(key,beeline_replace_agent_mention(item,old_handle,new_handle)),'{}')
      FROM jsonb_each(value) AS parts(key,item))
    ELSE value END;
$mention$;

-- Render labels only for identities that are visible at the source address.
CREATE OR REPLACE FUNCTION beeline_render_agent_labels(value text, place uuid)
RETURNS text LANGUAGE plpgsql STABLE STRICT AS $label$
DECLARE label text[]; address text; display_name text;
BEGIN
  IF position('[[beeline-agent:' IN value)=0 THEN RETURN value; END IF;
  FOR label IN SELECT regexp_matches(value,'\[\[beeline-agent:([a-f0-9]{64}):(name|handle|roster)\]\]','g')
  LOOP
    SELECT person.name,beeline_room_handle(person.id,place) INTO display_name,address
    FROM identities person JOIN room_access member ON member.identity_id=person.id
    WHERE person.id=label[1] AND person.kind='agent' AND member.room_id=place AND member.removed_at IS NULL;
    value := replace(value,'[[beeline-agent:'||label[1]||':'||label[2]||']]',
      CASE label[2] WHEN 'name' THEN COALESCE(display_name,'Agent')
        WHEN 'handle' THEN COALESCE('@'||address,display_name,'Agent')
        ELSE COALESCE('@'||address||' — '||display_name,display_name,'Agent') END);
  END LOOP;
  RETURN value;
END;
$label$;

CREATE OR REPLACE FUNCTION beeline_render_agent_labels(value jsonb, place uuid)
RETURNS jsonb LANGUAGE sql STABLE STRICT AS $label$
  SELECT CASE jsonb_typeof(value)
    WHEN 'string' THEN to_jsonb(beeline_render_agent_labels(value #>> '{}',place))
    WHEN 'array' THEN (SELECT COALESCE(jsonb_agg(beeline_render_agent_labels(item,place)
      ORDER BY position),'[]') FROM jsonb_array_elements(value) WITH ORDINALITY AS parts(item,position))
    WHEN 'object' THEN (SELECT COALESCE(jsonb_object_agg(key,beeline_render_agent_labels(item,place)),'{}')
      FROM jsonb_each(value) AS parts(key,item))
    ELSE value END;
$label$;

CREATE OR REPLACE FUNCTION beeline_rewrite_agent_mentions(place uuid, who text, old_handle text, new_handle text)
RETURNS void LANGUAGE plpgsql AS $mention$
DECLARE previous_setting text;
BEGIN
  IF old_handle IS NULL OR old_handle=new_handle OR old_handle !~ '^[a-zA-Z0-9_-]+$' THEN RETURN; END IF;

  previous_setting := current_setting('beeline.profile_rewrite',true);
  PERFORM set_config('beeline.profile_rewrite','on',true);

  -- Include deleted and archived rows. Compare the transformed values so that
  -- a longer tag or an email address produces no write or live event.
  WITH changes AS MATERIALIZED (
    SELECT message.id,beeline_replace_agent_mention(message.text,old_handle,new_handle) text,
      beeline_replace_agent_mention(message.card,old_handle,new_handle) card,
      beeline_replace_agent_mention(message.system_event,old_handle,new_handle) system_event,
      beeline_replace_agent_mention(message.system_transcript,old_handle,new_handle) system_transcript,
      beeline_replace_agent_mention(message.legacy_event,old_handle,new_handle) legacy_event,
      beeline_replace_agent_mention(message.activity,old_handle,new_handle) activity
    FROM rooms room JOIN messages message ON message.room_id=room.id
    WHERE room.workspace_id=place
      AND position('@'||lower(old_handle) IN lower(concat(message.text,message.card,message.system_event,
        message.system_transcript,message.legacy_event,message.activity)))>0
  )
  UPDATE messages message SET text=changes.text,card=changes.card,system_event=changes.system_event,
    system_transcript=changes.system_transcript,legacy_event=changes.legacy_event,activity=changes.activity
  FROM changes WHERE message.id=changes.id
    AND (message.text,message.card,message.system_event,message.system_transcript,message.legacy_event,message.activity)
        IS DISTINCT FROM (changes.text,changes.card,changes.system_event,changes.system_transcript,changes.legacy_event,changes.activity);

  WITH changes AS MATERIALIZED (
    SELECT command.id,beeline_replace_agent_mention(command.message,old_handle,new_handle) message,
      beeline_replace_agent_mention(command.private_payload,old_handle,new_handle) private_payload
    FROM rooms room JOIN agent_commands command ON command.room_id=room.id
    WHERE room.workspace_id=place
      AND position('@'||lower(old_handle) IN lower(concat(command.message,command.private_payload)))>0
  )
  UPDATE agent_commands command SET message=changes.message,private_payload=changes.private_payload
  FROM changes WHERE command.id=changes.id AND
    (command.message,command.private_payload) IS DISTINCT FROM (changes.message,changes.private_payload);

  UPDATE rooms_mcp_event_deliveries delivery
    SET body=beeline_replace_agent_mention(delivery.body,old_handle,new_handle)
  FROM rooms room WHERE room.id=delivery.room_id AND room.workspace_id=place
    AND delivery.body IS DISTINCT FROM beeline_replace_agent_mention(delivery.body,old_handle,new_handle);
  UPDATE work_questions question
    SET question=beeline_replace_agent_mention(question.question,old_handle,new_handle),
      brief=beeline_replace_agent_mention(question.brief,old_handle,new_handle)
  FROM rooms room WHERE room.id=question.room_id AND room.workspace_id=place
    AND (question.question,question.brief) IS DISTINCT FROM
      (beeline_replace_agent_mention(question.question,old_handle,new_handle),
       beeline_replace_agent_mention(question.brief,old_handle,new_handle));
  UPDATE room_choices choice
    SET prompt=beeline_replace_agent_mention(choice.prompt,old_handle,new_handle),
      constraint_text=beeline_replace_agent_mention(choice.constraint_text,old_handle,new_handle),
      options=beeline_replace_agent_mention(choice.options,old_handle,new_handle)
  WHERE choice.workspace_id=place AND (choice.prompt,choice.constraint_text,choice.options) IS DISTINCT FROM
    (beeline_replace_agent_mention(choice.prompt,old_handle,new_handle),
     beeline_replace_agent_mention(choice.constraint_text,old_handle,new_handle),
     beeline_replace_agent_mention(choice.options,old_handle,new_handle));
  UPDATE workspace_join_notifications notification
    SET text=beeline_replace_agent_mention(notification.text,old_handle,new_handle)
  WHERE notification.workspace_id=place AND notification.text IS DISTINCT FROM
    beeline_replace_agent_mention(notification.text,old_handle,new_handle);
  UPDATE agent_turn_traces trace SET trace=beeline_replace_agent_mention(trace.trace,old_handle,new_handle)
  FROM rooms room WHERE room.id=trace.room_id AND room.workspace_id=place
    AND trace.trace IS DISTINCT FROM beeline_replace_agent_mention(trace.trace,old_handle,new_handle);

  UPDATE agent_schedules schedule SET message=beeline_replace_agent_mention(schedule.message,old_handle,new_handle)
  WHERE schedule.workspace_id=place AND schedule.message IS DISTINCT FROM
    beeline_replace_agent_mention(schedule.message,old_handle,new_handle);
  UPDATE agents SET soul=beeline_replace_agent_mention(soul,old_handle,new_handle)
  WHERE agent_id=who AND soul IS DISTINCT FROM beeline_replace_agent_mention(soul,old_handle,new_handle);

  -- Agent reservations share allocation locks with person handles. An unused
  -- counter must not preserve the previous agent address.
  DELETE FROM identity_handle_counters counter WHERE counter.name=old_handle
    AND NOT EXISTS(SELECT 1 FROM workspace_handles address WHERE address.handle=old_handle)
    AND NOT EXISTS(SELECT 1 FROM identities person WHERE person.person_handle=old_handle);
  PERFORM set_config('beeline.profile_rewrite',COALESCE(previous_setting,''),true);
END;
$mention$;
`;
