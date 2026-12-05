BEGIN;

ALTER TABLE public.comm_accounts
  ADD COLUMN inherits_company_email_access boolean NOT NULL DEFAULT false,
  ADD COLUMN is_default_email_sender boolean NOT NULL DEFAULT false,
  ADD COLUMN last_mailbox_attempt_at timestamptz,
  ADD CONSTRAINT comm_default_sender_company_check CHECK (NOT is_default_email_sender OR
    (channel = 'email' AND NOT employee_managed AND owner_id IS NULL
      AND company_email_archive_of IS NULL AND status = 'connected'));

-- Only existing company mailboxes retain the previous organization-wide email grants.
UPDATE public.comm_accounts SET inherits_company_email_access = true,
  is_default_email_sender = (status = 'connected')
WHERE channel = 'email' AND owner_id IS NULL AND NOT employee_managed AND company_email_archive_of IS NULL;

DROP INDEX public.comm_accounts_company_email_uq;
CREATE UNIQUE INDEX comm_accounts_default_email_uq ON public.comm_accounts (organization_id)
  WHERE is_default_email_sender;

CREATE INDEX comm_accounts_email_sync_order_idx ON public.comm_accounts (last_mailbox_attempt_at NULLS FIRST, id)
  WHERE channel = 'email' AND status = 'connected' AND NOT employee_managed AND owner_id IS NULL;
CREATE FUNCTION private.comm_stamp_mailbox_attempt() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.channel = 'email' AND NEW.sync_status = 'syncing' THEN NEW.last_mailbox_attempt_at := now(); END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.comm_stamp_mailbox_attempt() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER comm_stamp_mailbox_attempt BEFORE UPDATE OF sync_status ON public.comm_accounts
  FOR EACH ROW EXECUTE FUNCTION private.comm_stamp_mailbox_attempt();

CREATE TABLE private.comm_mailbox_grants (
  account_id uuid REFERENCES public.comm_accounts(id) ON DELETE CASCADE,
  employee_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  access_level text NOT NULL CHECK (access_level IN ('none','view','full')),
  PRIMARY KEY (account_id, employee_id)
);
ALTER TABLE private.comm_mailbox_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.comm_mailbox_grants FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.comm_mailbox_level(_a public.comm_accounts, _user uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN _a.channel IS DISTINCT FROM 'email' OR _a.owner_id IS NOT NULL OR _a.employee_managed OR
      _a.company_email_archive_of IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM public.profiles p WHERE p.id = _user
        AND p.organization_id = _a.organization_id AND p.status = 'active')
      THEN 'none'
    WHEN private.comm_developer(_a.organization_id, _user) THEN 'full'
    WHEN _a.status <> 'connected' THEN 'none'
    ELSE COALESCE((SELECT g.access_level FROM private.comm_mailbox_grants g
      WHERE g.account_id = _a.id AND g.employee_id = _user),
      CASE WHEN _a.inherits_company_email_access THEN private.comm_level(_a.organization_id,_user,'email') ELSE 'none' END)
  END
$$;
REVOKE ALL ON FUNCTION private.comm_mailbox_level(public.comm_accounts,uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.comm_account_visible(_account uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.comm_accounts a WHERE a.id = _account AND
    CASE WHEN a.channel = 'whatsapp' THEN a.owner_id = auth.uid() AND private.comm_level(a.organization_id, auth.uid(), a.channel) <> 'none'
    WHEN a.company_email_archive_of IS NOT NULL THEN false
    WHEN a.owner_id IS NOT NULL OR a.employee_managed THEN a.owner_id = auth.uid() AND a.status = 'connected'
      AND private.comm_level(a.organization_id,auth.uid(),'email') <> 'none'
    ELSE private.comm_mailbox_level(a, auth.uid()) <> 'none' END)
$$;

CREATE OR REPLACE FUNCTION private.comm_view_as(_conversation uuid, _user uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.comm_conversations c JOIN public.comm_accounts a
      ON a.id = c.account_id AND a.organization_id = c.organization_id AND a.channel = c.channel
    LEFT JOIN private.comm_private_email_threads h ON h.conversation_id = c.id
    LEFT JOIN public.comm_accounts canonical ON canonical.id = a.company_email_archive_of
      AND canonical.organization_id = a.organization_id
    WHERE c.id = _conversation
      AND CASE
        WHEN c.channel = 'whatsapp' THEN private.comm_level(c.organization_id, _user, 'whatsapp') <> 'none'
          AND CASE WHEN c.lead_id IS NULL THEN a.owner_id = _user
            ELSE private.comm_lead_visible_as(c.organization_id, c.lead_id, _user) END
        WHEN h.conversation_id IS NOT NULL THEN h.owner_id = _user
          AND CASE WHEN a.company_email_archive_of IS NOT NULL THEN private.comm_mailbox_level(canonical,_user) <> 'none'
              ELSE private.comm_mailbox_level(a,_user) <> 'none' END
        WHEN a.owner_id IS NOT NULL OR a.employee_managed THEN a.owner_id = _user AND a.status = 'connected'
          AND private.comm_level(c.organization_id, _user, 'email') <> 'none'
        ELSE private.comm_mailbox_level(a,_user) <> 'none'
          AND (c.lead_id IS NULL OR private.comm_lead_visible_as(c.organization_id, c.lead_id, _user))
      END
      AND private.comm_target_allowed(c.organization_id, _user, 'conversation', c.id)
      AND private.comm_target_allowed(c.organization_id, _user, 'lead', c.lead_id)
      AND private.comm_contact_allowed(c.organization_id, _user, c.channel, c.contact_address))
$$;

CREATE OR REPLACE FUNCTION private.can_reply_conversation(_c uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT private.can_view_conversation(_c) AND EXISTS (
    SELECT 1 FROM public.comm_conversations c JOIN public.comm_accounts a ON a.id = c.account_id
    WHERE c.id = _c AND a.status = 'connected'
      AND (c.lead_id IS NULL OR private.can_contribute_lead(c.lead_id))
      AND CASE WHEN c.channel = 'whatsapp' THEN a.owner_id = auth.uid()
        ELSE private.comm_email_scope(c.id,a) = 'company' AND private.comm_mailbox_level(a,auth.uid()) = 'full' END)
$$;

-- The existing draft/attachment/notification policies remain in place. Drafts and read
-- state additionally depend on current conversation authorization.
CREATE POLICY comm_drafts_current_conversation ON public.comm_drafts AS RESTRICTIVE
  FOR ALL TO authenticated USING (private.can_view_conversation(conversation_id))
  WITH CHECK (private.can_reply_conversation(conversation_id));
CREATE POLICY comm_reads_current_conversation ON public.comm_reads AS RESTRICTIVE
  FOR SELECT TO authenticated USING (private.can_view_conversation(conversation_id));

CREATE OR REPLACE FUNCTION public.comm_workspace_access() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH candidates AS (
    SELECT a.id, a.is_default_email_sender, private.comm_mailbox_level(a, auth.uid()) AS level
    FROM public.comm_accounts a WHERE a.organization_id = private.current_org()
      AND a.channel = 'email' AND a.status = 'connected' AND NOT a.employee_managed AND a.owner_id IS NULL
      AND a.company_email_archive_of IS NULL
  )
  SELECT jsonb_build_object(
    'email', CASE WHEN private.comm_admin_here() OR EXISTS (SELECT 1 FROM candidates WHERE level = 'full') THEN 'full'
      WHEN EXISTS (SELECT 1 FROM candidates WHERE level = 'view') THEN 'view' ELSE 'none' END,
    'whatsapp', private.comm_level(private.current_org(),auth.uid(),'whatsapp'),
    'mailboxes', COALESCE((SELECT jsonb_object_agg(id,level) FROM candidates WHERE level <> 'none'),'{}'),
    'defaultMailboxId', (SELECT id FROM candidates WHERE is_default_email_sender AND level = 'full'))
$$;

CREATE FUNCTION public.comm_mailbox_employee_access(_account uuid)
RETURNS TABLE(employee_id uuid, name text, access_level text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.comm_accounts;
BEGIN
  SELECT * INTO a FROM public.comm_accounts WHERE id = _account AND organization_id = private.current_org()
    AND channel = 'email' AND owner_id IS NULL AND NOT employee_managed AND company_email_archive_of IS NULL;
  IF NOT private.comm_admin_here() OR a.id IS NULL THEN RAISE EXCEPTION 'Mailbox unavailable' USING ERRCODE = '42501'; END IF;
  RETURN QUERY SELECT p.id, p.full_name,
    COALESCE(g.access_level, CASE WHEN a.inherits_company_email_access
      THEN private.comm_level(a.organization_id,p.id,'email') ELSE 'none' END)
    FROM public.profiles p LEFT JOIN private.comm_mailbox_grants g ON g.employee_id = p.id AND g.account_id = a.id
    WHERE p.organization_id = a.organization_id AND p.status = 'active' AND NOT private.comm_developer(a.organization_id,p.id)
    ORDER BY p.full_name,p.id;
END $$;

CREATE FUNCTION public.comm_set_mailbox_employee_access(_account uuid,_employee uuid,_level text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE org uuid := private.current_org();
BEGIN
  IF NOT private.comm_admin_here() OR _level IS NULL OR _level NOT IN ('none','view','full')
    OR NOT EXISTS (SELECT 1 FROM public.comm_accounts a WHERE a.id = _account AND a.organization_id = org
      AND a.channel = 'email' AND a.owner_id IS NULL AND NOT a.employee_managed AND a.company_email_archive_of IS NULL)
    OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = _employee AND p.organization_id = org AND p.status = 'active')
    OR private.comm_developer(org,_employee)
    THEN RAISE EXCEPTION 'Mailbox or employee unavailable' USING ERRCODE = '42501'; END IF;
  INSERT INTO private.comm_mailbox_grants VALUES (_account,_employee,_level)
    ON CONFLICT (account_id,employee_id) DO UPDATE SET access_level = EXCLUDED.access_level;
  PERFORM private.write_audit(org,'communication.mailbox_access_changed','comm_account',_account,NULL,
    jsonb_build_object('employeeId',_employee,'access',_level));
  PERFORM realtime.send('{}'::jsonb,'mailbox_access_changed','comm:' || org::text,true);
END $$;

CREATE FUNCTION public.comm_inbox_unread_counts()
RETURNS TABLE(account_id uuid, unread_count bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT c.account_id, count(*) FROM public.comm_conversations c
  JOIN public.comm_accounts a ON a.id = c.account_id AND a.organization_id = c.organization_id
  LEFT JOIN public.comm_reads r ON r.conversation_id = c.id AND r.user_id = auth.uid()
  WHERE c.organization_id = private.current_org() AND a.status = 'connected'
    AND (a.channel <> 'whatsapp' OR a.owner_id = auth.uid())
    AND private.can_view_conversation(c.id) AND (r.archived_at IS NULL OR c.last_inbound_at > r.archived_at)
    AND c.last_inbound_at > COALESCE(r.last_read_at,'-infinity'::timestamptz)
  GROUP BY c.account_id
$$;
REVOKE ALL ON FUNCTION public.comm_inbox_unread_counts() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.comm_inbox_unread_counts() TO authenticated;

CREATE FUNCTION public.comm_set_default_email_sender(_account uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE org uuid := private.current_org();
BEGIN
  IF NOT private.comm_admin_here() THEN RAISE EXCEPTION 'Developer access required' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(org::text || ':email:', 0));
  IF NOT EXISTS (SELECT 1 FROM public.comm_accounts WHERE id = _account AND organization_id = org AND channel = 'email'
    AND owner_id IS NULL AND NOT employee_managed AND status = 'connected' AND company_email_archive_of IS NULL)
    THEN RAISE EXCEPTION 'Connected company mailbox required' USING ERRCODE = '42501'; END IF;
  UPDATE public.comm_accounts SET is_default_email_sender = false WHERE organization_id = org AND is_default_email_sender AND id <> _account;
  UPDATE public.comm_accounts SET is_default_email_sender = true WHERE id = _account;
  PERFORM private.write_audit(org,'communication.default_sender_changed','comm_account',_account,NULL,NULL);
END $$;

REVOKE ALL ON FUNCTION public.comm_mailbox_employee_access(uuid),
  public.comm_set_mailbox_employee_access(uuid,uuid,text), public.comm_set_default_email_sender(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.comm_mailbox_employee_access(uuid),
  public.comm_set_mailbox_employee_access(uuid,uuid,text), public.comm_set_default_email_sender(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.comm_connect_company_mailbox(
  _actor uuid, _display_name text, _address text, _settings jsonb, _ciphertext text,
  _confirmed uuid[] DEFAULT NULL, _cursor jsonb DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  org uuid; address_key text := lower(btrim(_address)); matched uuid[]; private_ids uuid[];
  canonical public.comm_accounts; canonical_id uuid; forward_only boolean; reset_cursor boolean;
BEGIN
  SELECT p.organization_id INTO org FROM public.profiles p WHERE p.id = _actor AND p.status = 'active';
  IF org IS NULL OR NOT private.comm_developer(org, _actor) THEN
    RAISE EXCEPTION 'Developer access required' USING ERRCODE = '42501';
  END IF;
  IF address_key IS NULL OR address_key = '' OR COALESCE(_ciphertext, '') !~ '^v3:' THEN
    RAISE EXCEPTION 'Verified provider configuration required' USING ERRCODE = '22023';
  END IF;

  -- Serialize company connection, conversion and disconnection for the organization.
  PERFORM pg_advisory_xact_lock(hashtextextended(org::text || ':email:', 0));
  PERFORM 1 FROM public.comm_accounts a
    WHERE a.organization_id = org AND a.channel = 'email' AND a.company_email_archive_of IS NULL
      AND lower(btrim(a.address)) = address_key
    ORDER BY a.id FOR UPDATE;
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), '{}'),
    COALESCE(array_agg(a.id ORDER BY a.id) FILTER (WHERE a.employee_managed OR a.owner_id IS NOT NULL), '{}')
    INTO matched, private_ids
    FROM public.comm_accounts a
    WHERE a.organization_id = org AND a.channel = 'email' AND a.company_email_archive_of IS NULL
      AND lower(btrim(a.address)) = address_key;
  IF (cardinality(private_ids) > 0 AND _confirmed IS DISTINCT FROM matched)
    OR (cardinality(private_ids) = 0 AND _confirmed IS NOT NULL) THEN
    RAISE EXCEPTION 'Mailbox registrations changed or require confirmation. Review the mailbox again.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO canonical FROM public.comm_accounts a WHERE a.id = ANY(matched)
    ORDER BY (a.owner_id IS NULL AND NOT a.employee_managed) DESC,
      a.employee_managed ASC, (lower(a.address) = address_key) DESC, a.created_at, a.id LIMIT 1;
  canonical_id := canonical.id;
  forward_only := COALESCE(canonical.company_email_forward_only, false) OR cardinality(private_ids) > 0;
  reset_cursor := cardinality(private_ids) > 0 OR (forward_only AND (
    canonical.settings->>'imap_host' IS DISTINCT FROM _settings->>'imap_host'
    OR canonical.settings->>'imap_port' IS DISTINCT FROM _settings->>'imap_port'
    OR canonical.settings->>'username' IS DISTINCT FROM _settings->>'username'));
  IF reset_cursor AND (jsonb_typeof(_cursor) IS DISTINCT FROM 'object'
    OR COALESCE(_cursor->'INBOX'->>'v', '') !~ '^[1-9][0-9]*$'
    OR COALESCE(_cursor->'INBOX'->>'last', '') !~ '^[0-9]+$') THEN
    RAISE EXCEPTION 'A verified inbox cutoff is required to protect private history' USING ERRCODE = '22023';
  END IF;

  -- Record thread privacy before reclassifying the account. A missing owner leaves the thread sealed.
  INSERT INTO private.comm_private_email_threads (conversation_id, owner_id)
    SELECT c.id, a.owner_id FROM public.comm_conversations c
    JOIN public.comm_accounts a ON a.id = c.account_id AND a.organization_id = c.organization_id
    WHERE a.id = ANY(private_ids) AND c.channel = 'email'
    ON CONFLICT (conversation_id) DO NOTHING;

  -- If company and legacy rows both exist, keep their records and history in place.
  UPDATE public.comm_accounts SET status = 'disconnected', sync_status = NULL,
    company_email_archive_of = canonical_id, is_default_email_sender = false, email_sync_generation = gen_random_uuid()
    WHERE id = ANY(matched) AND id <> canonical_id;
  DELETE FROM public.comm_account_secrets WHERE comm_account_secrets.account_id = ANY(matched)
    AND comm_account_secrets.account_id <> canonical.id;

  IF canonical_id IS NULL THEN
    INSERT INTO public.comm_accounts (organization_id, channel, display_name, address, status, settings, created_by)
      VALUES (org, 'email', left(btrim(_display_name), 120), address_key, 'connected', COALESCE(_settings, '{}'), _actor)
      RETURNING id INTO canonical_id;
  ELSE
    UPDATE public.comm_accounts SET display_name = left(btrim(_display_name), 120),
      owner_id = NULL, employee_managed = false, company_email_forward_only = forward_only,
      status = 'connected', settings = COALESCE(_settings, '{}'), last_error = NULL, sync_status = NULL,
      sync_cursor = CASE WHEN reset_cursor THEN _cursor ELSE sync_cursor END,
      email_sync_generation = gen_random_uuid()
      WHERE id = canonical_id;
  END IF;
  INSERT INTO public.comm_account_secrets (account_id, ciphertext, updated_at) VALUES (canonical_id, _ciphertext, now())
    ON CONFLICT ON CONSTRAINT comm_account_secrets_pkey DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = EXCLUDED.updated_at;
  IF NOT EXISTS (SELECT 1 FROM public.comm_accounts WHERE organization_id = org AND is_default_email_sender)
  THEN UPDATE public.comm_accounts SET is_default_email_sender = true WHERE id = canonical_id; END IF;
  INSERT INTO public.audit_logs (organization_id, actor_id, action, entity_type, entity_id, new_values)
    VALUES (org, _actor, CASE WHEN cardinality(private_ids) > 0 THEN 'communication.mailbox_converted'
      ELSE 'communication.account_connected' END, 'comm_account', canonical_id,
      jsonb_build_object('channel', 'email', 'address', address_key, 'private_source_ids', private_ids));
  RETURN canonical_id;
END $$;

CREATE OR REPLACE FUNCTION public.comm_disconnect_account(_account uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE o uuid := private.current_org(); a public.comm_accounts;
BEGIN
  SELECT * INTO a FROM public.comm_accounts WHERE id = _account AND organization_id = o
    AND CASE WHEN channel = 'whatsapp' THEN owner_id = auth.uid()
      ELSE owner_id IS NULL AND NOT employee_managed AND company_email_archive_of IS NULL AND private.comm_admin_here() END;
  IF NOT FOUND THEN RAISE EXCEPTION 'Company account unavailable' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(o::text || ':' || a.channel::text || ':' || COALESCE(a.owner_id::text, ''), 0));
  UPDATE public.comm_accounts SET status = 'disconnected', sync_status = NULL, is_default_email_sender = false,
    email_sync_generation = gen_random_uuid() WHERE id = _account;
  DELETE FROM public.comm_account_secrets WHERE account_id = _account;
  IF a.channel = 'email' THEN
    PERFORM realtime.send('{}'::jsonb, 'mailbox_access_changed', 'comm:' || o::text, true);
  END IF;
  PERFORM private.write_audit(o, 'communication.account_disconnected', 'comm_account', _account, NULL, jsonb_build_object('channel', a.channel));
END $$;

CREATE OR REPLACE FUNCTION public.comm_start_conversation(_account uuid, _contact text, _name text, _lead uuid, _subject text, _thread_key text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE _a public.comm_accounts; _key text; _id uuid; _addr text; _matches uuid[];
BEGIN
  SELECT * INTO _a FROM public.comm_accounts WHERE id = _account;
  IF _a.id IS NULL OR _a.organization_id IS DISTINCT FROM private.current_org() OR _a.status <> 'connected'
     OR (CASE WHEN _a.channel = 'whatsapp' THEN _a.owner_id IS DISTINCT FROM auth.uid()
        OR private.comm_level(_a.organization_id, auth.uid(), _a.channel) <> 'full'
      ELSE private.comm_mailbox_level(_a, auth.uid()) <> 'full' END)
  THEN RAISE EXCEPTION 'Company account not available' USING ERRCODE = '42501'; END IF;
  IF _a.channel = 'whatsapp' THEN
    _addr := private.comm_normalize_contact(_a.channel, COALESCE(_contact, ''));
    IF length(_addr) < 8 OR length(_addr) > 15 THEN RAISE EXCEPTION 'Enter the number with its country code' USING ERRCODE = '22023'; END IF;
    _key := _addr;
  ELSE
    _addr := lower(trim(COALESCE(_contact, '')));
    IF _addr !~ '^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$' THEN RAISE EXCEPTION 'Enter a valid email address' USING ERRCODE = '22023'; END IF;
    _key := COALESCE(NULLIF(trim(_thread_key), ''), gen_random_uuid()::text);
  END IF;
  IF NOT private.comm_contact_allowed(_a.organization_id, auth.uid(), _a.channel, _addr) THEN
    RAISE EXCEPTION 'Client not available' USING ERRCODE = '42501'; END IF;
  IF _lead IS NOT NULL AND NOT private.can_contribute_lead(_lead) THEN RAISE EXCEPTION 'Lead not found' USING ERRCODE = '42501'; END IF;
  _matches := private.comm_match_leads(_a.organization_id, _a.channel, _addr);
  IF _lead IS NULL AND cardinality(_matches) = 1 THEN _lead := _matches[1]; END IF;
  IF _lead IS NOT NULL AND NOT private.can_contribute_lead(_lead) THEN RAISE EXCEPTION 'Lead is not available for sending' USING ERRCODE = '42501'; END IF;
  IF NOT private.comm_target_allowed(_a.organization_id, auth.uid(), 'lead', _lead) THEN
    RAISE EXCEPTION 'Lead not available' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.comm_conversations (organization_id, account_id, channel, contact_address, contact_name, subject, thread_key, lead_id, lead_match, created_by)
  VALUES (_a.organization_id, _a.id, _a.channel, _addr, NULLIF(trim(COALESCE(_name, '')), ''), NULLIF(trim(COALESCE(_subject, '')), ''), _key,
          _lead, CASE WHEN _lead = ANY(_matches) THEN 'auto' WHEN _lead IS NOT NULL THEN 'manual'
            WHEN cardinality(_matches) > 1 THEN 'multiple' ELSE 'none' END, auth.uid())
  ON CONFLICT (account_id, thread_key) DO UPDATE SET
    lead_id = COALESCE(public.comm_conversations.lead_id, EXCLUDED.lead_id),
    lead_match = CASE WHEN public.comm_conversations.lead_id IS NULL AND EXCLUDED.lead_id IS NOT NULL THEN 'manual' ELSE public.comm_conversations.lead_match END,
    contact_name = COALESCE(public.comm_conversations.contact_name, EXCLUDED.contact_name)
  RETURNING id INTO _id;
  IF NOT private.can_view_conversation(_id) THEN RAISE EXCEPTION 'You cannot message this contact' USING ERRCODE = '42501'; END IF;
  RETURN _id;
END $$;

CREATE OR REPLACE FUNCTION public.comm_inbox_metadata(_ids uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_object_agg(c.id, jsonb_build_object(
    'assigned', auth.uid() = ANY(people.ids) OR COALESCE(l.owner_id = auth.uid(), false),
    'hasAssignment', cardinality(people.ids) > 0 OR l.owner_id IS NOT NULL,
    'followUp', CASE WHEN l.status NOT IN ('won','lost') THEN l.next_follow_up_at END,
    'needsReply', c.last_inbound_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.comm_messages m WHERE m.conversation_id = c.id
        AND m.direction = 'outbound' AND m.status IN ('accepted','sent','delivered','read')
        AND COALESCE(m.provider_timestamp, m.created_at) >= c.last_inbound_at),
    'inbox', EXISTS (SELECT 1 FROM public.comm_accounts a WHERE a.id = c.account_id AND
      CASE WHEN c.channel = 'whatsapp' THEN a.owner_id = auth.uid() ELSE private.comm_account_visible(a.id) END),
    'account', jsonb_build_object('name', a.display_name, 'address', a.address, 'status', a.status,
      'employee', CASE WHEN c.channel = 'whatsapp' THEN COALESCE(p.full_name, a.former_employee_name) END),
    'companyName', CASE WHEN private.comm_lead_visible_as(c.organization_id, l.id, auth.uid())
      THEN NULLIF(btrim(l.company_name), '') END,
    'emailScope', private.comm_email_scope(c.id, a),
    'canCreateFollowUp', private.comm_email_scope(c.id, a) IS NOT DISTINCT FROM 'company'
      AND private.comm_mailbox_level(a,auth.uid()) = 'full'
      AND c.lead_id IS NOT NULL AND private.can_contribute_lead(c.lead_id),
    'canReply', private.can_reply_conversation(c.id))), '{}')
  FROM public.comm_conversations c
  JOIN public.comm_accounts a ON a.id = c.account_id AND a.organization_id = c.organization_id AND a.channel = c.channel
  LEFT JOIN public.profiles p ON p.id = a.owner_id AND p.organization_id = a.organization_id
  LEFT JOIN public.leads l ON l.id = c.lead_id AND l.organization_id = c.organization_id AND l.deleted_at IS NULL
  LEFT JOIN public.comm_target_rules own ON own.organization_id = c.organization_id AND own.target_type = 'conversation' AND own.target_id = c.id
  LEFT JOIN public.comm_target_rules lead ON lead.organization_id = c.organization_id AND lead.target_type = 'lead' AND lead.target_id = c.lead_id
  CROSS JOIN LATERAL (SELECT array_remove(COALESCE(own.assignees, ARRAY[c.assigned_to]) || COALESCE(lead.assignees, '{}'), NULL) AS ids) people
  WHERE c.id = ANY(_ids[1:500]) AND c.organization_id = private.current_org() AND private.can_view_conversation(c.id)
$$;

CREATE FUNCTION public.comm_inbox_page_sorted(_folder text, _queue text, _channel text, _account uuid, _search text, _sort text, _cursor jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH visible AS (
    SELECT c, c.id, r.archived_at, d.updated_at AS draft_at, l.next_follow_up_at AS follow_up,
      CASE WHEN private.can_view_lead(l.id) THEN NULLIF(btrim(l.company_name),'') END AS company_name,
      a.display_name AS account_name,
      (c.last_inbound_at IS NOT NULL AND (r.last_read_at IS NULL OR r.last_read_at < c.last_inbound_at)) AS unread,
      (COALESCE(l.owner_id = auth.uid(), false) OR auth.uid() = ANY(assign.ids)) AS assigned,
      (l.owner_id IS NOT NULL OR cardinality(assign.ids) > 0) AS has_assignment,
      (r.archived_at IS NOT NULL AND (c.last_inbound_at IS NULL OR c.last_inbound_at <= r.archived_at)) AS archived,
      (c.last_inbound_at IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.comm_messages m WHERE m.conversation_id = c.id AND m.superseded_by IS NULL
          AND m.direction = 'outbound' AND m.status IN ('accepted','sent','delivered','read')
          AND COALESCE(m.provider_timestamp, m.created_at) >= c.last_inbound_at)) AS needs_reply,
      l.status AS lead_status
    FROM public.comm_conversations c
    JOIN public.comm_accounts a ON a.id = c.account_id AND a.organization_id = c.organization_id AND a.channel = c.channel
    LEFT JOIN public.comm_reads r ON r.conversation_id = c.id AND r.user_id = auth.uid()
    LEFT JOIN public.comm_drafts d ON d.conversation_id = c.id AND d.user_id = auth.uid()
    LEFT JOIN public.leads l ON l.id = c.lead_id AND l.organization_id = c.organization_id AND l.deleted_at IS NULL
    LEFT JOIN public.comm_target_rules cr ON cr.organization_id = c.organization_id AND cr.target_type = 'conversation' AND cr.target_id = c.id
    LEFT JOIN public.comm_target_rules lr ON lr.organization_id = c.organization_id AND lr.target_type = 'lead' AND lr.target_id = c.lead_id
    CROSS JOIN LATERAL (SELECT array_remove(COALESCE(cr.assignees, ARRAY[c.assigned_to]) || COALESCE(lr.assignees, '{}'), NULL) ids) assign
    WHERE auth.uid() IS NOT NULL AND c.organization_id = private.current_org() AND private.can_view_conversation(c.id)
      AND CASE WHEN c.channel = 'whatsapp' THEN a.owner_id = auth.uid()
        ELSE a.owner_id IS NULL AND NOT a.employee_managed END
      AND (_account IS NULL OR c.account_id = _account)
      AND (_channel IS NULL OR c.channel::text = _channel)
      AND (NULLIF(trim(_search), '') IS NULL OR
        strpos(lower(concat_ws(E'\n', c.contact_name, c.contact_address, c.subject, c.last_message_preview,
          CASE WHEN private.can_view_lead(l.id) THEN l.company_name END)), lower(left(trim(_search), 200))) > 0)
  ), eligible AS (
    SELECT *, CASE WHEN _sort = 'priority' AND _folder = 'inbox' AND assigned THEN 1 ELSE 0 END AS priority,
      CASE WHEN _queue = 'follow-ups' THEN -extract(epoch FROM follow_up)
        ELSE COALESCE(extract(epoch FROM CASE _folder WHEN 'sent' THEN (c).last_outbound_at
          WHEN 'drafts' THEN draft_at ELSE (c).last_message_at END), 0)
            * CASE WHEN _sort = 'oldest' THEN -1 ELSE 1 END END AS sort_value
    FROM visible
    WHERE CASE _folder WHEN 'inbox' THEN NOT archived WHEN 'archived' THEN archived
      WHEN 'sent' THEN (c).last_outbound_at IS NOT NULL WHEN 'drafts' THEN draft_at IS NOT NULL ELSE false END
      AND CASE _queue WHEN 'all' THEN true WHEN 'mine' THEN assigned WHEN 'unassigned' THEN NOT has_assignment
        WHEN 'unread' THEN unread WHEN 'needs-reply' THEN needs_reply
        WHEN 'follow-ups' THEN follow_up IS NOT NULL AND lead_status NOT IN ('won','lost') ELSE false END
  ), page AS (
    SELECT * FROM eligible
    WHERE _cursor IS NULL OR (priority,sort_value,id) <
      ((_cursor->>'priority')::integer,(_cursor->>'sort')::numeric,(_cursor->>'id')::uuid)
    ORDER BY priority DESC, sort_value DESC, id DESC LIMIT 51
  ), shown AS (
    SELECT * FROM page ORDER BY priority DESC, sort_value DESC, id DESC LIMIT 50
  )
  SELECT jsonb_build_object('rows', COALESCE((SELECT jsonb_agg(
    jsonb_build_object('conversation', to_jsonb(c), 'assigned', assigned,
      'unread', unread, 'companyName', company_name, 'accountName', account_name, 'archived', archived, 'draft', draft_at IS NOT NULL)
    ORDER BY priority DESC, sort_value DESC, id DESC) FROM shown), '[]'::jsonb),
    'next', CASE WHEN (SELECT count(*) FROM page) > 50 THEN (
      SELECT jsonb_build_object('priority', priority, 'sort', sort_value::text, 'id', id)
      FROM shown ORDER BY priority, sort_value, id LIMIT 1) END)
$$;


REVOKE ALL ON FUNCTION public.comm_inbox_page_sorted(text,text,text,uuid,text,text,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.comm_inbox_page_sorted(text,text,text,uuid,text,text,jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.comm_inbox_page(_folder text,_queue text,_channel text,_account uuid,_search text,_cursor jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.comm_inbox_page_sorted(_folder,_queue,_channel,_account,_search,'priority',_cursor)
$$;

COMMIT;
