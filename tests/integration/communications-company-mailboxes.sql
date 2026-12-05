BEGIN;
RESET ROLE;
-- The preceding fixture supplies two organizations, a converted account and archived history.
SET ROLE service_role;
SELECT public.comm_connect_company_mailbox(
  'a0000000-0000-4000-8000-000000000001', 'Finance', 'finance@example.invalid',
  '{}', 'v3:finance-fixture'
);
SELECT public.comm_connect_company_mailbox(
  'a0000000-0000-4000-8000-000000000001', 'Support', 'support@example.invalid',
  '{}', 'v3:support-fixture'
);
RESET ROLE;

DO $$
DECLARE finance uuid; support uuid; created uuid; generation uuid; support_thread uuid;
  agent uuid := 'a0000000-0000-4000-8000-000000000006';
  developer uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  SELECT id INTO STRICT finance FROM public.comm_accounts WHERE address='finance@example.invalid';
  SELECT id INTO STRICT support FROM public.comm_accounts WHERE address='support@example.invalid';
  IF (SELECT count(*) FROM public.comm_accounts WHERE id IN (finance,support) AND status='connected') <> 2
    THEN RAISE EXCEPTION 'Connecting a second mailbox disconnected the first'; END IF;
  UPDATE public.comm_accounts SET sync_status='syncing' WHERE id=support RETURNING email_sync_generation INTO generation;
  support_thread := (public.comm_ingest(support,jsonb_build_object(
    'contact_address','incoming@example.invalid','provider_message_id','<support-import@example.invalid>',
    'body','Private fixture message','sync_generation',generation,'attachments',
    jsonb_build_array(jsonb_build_object('file_name','invoice.pdf','storage_path','mail/fixture/invoice.pdf','status','stored'))
  ))->>'conversation_id')::uuid;
  IF (SELECT last_mailbox_attempt_at FROM public.comm_accounts WHERE id=support) IS NULL
    OR (SELECT last_mailbox_attempt_at FROM public.comm_accounts WHERE id=finance) IS NOT NULL
    THEN RAISE EXCEPTION 'Mailbox attempt state was not independent'; END IF;
  IF (public.comm_ingest(support,jsonb_build_object('contact_address','incoming@example.invalid',
    'provider_message_id','<support-import@example.invalid>','sync_generation',generation))->>'created')::boolean
    THEN RAISE EXCEPTION 'Mail import was not idempotent'; END IF;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub',developer::text,true);
  PERFORM public.comm_set_default_email_sender(finance);
  PERFORM public.comm_set_mailbox_employee_access(finance,agent,'full');
  PERFORM public.comm_set_mailbox_employee_access(support,agent,'view');
  PERFORM set_config('request.jwt.claim.sub',agent::text,true);
  IF public.comm_workspace_access()->>'defaultMailboxId' <> finance::text
    THEN RAISE EXCEPTION 'Authorized default sender missing'; END IF;
  created := public.comm_start_conversation(finance,'fixture@example.invalid','',NULL,NULL,'<finance-thread@example.invalid>');
  IF NOT private.can_reply_conversation(created) THEN RAISE EXCEPTION 'Full communication could not reply'; END IF;
  IF NOT private.can_view_conversation(support_thread) OR private.can_reply_conversation(support_thread)
    OR NOT EXISTS (SELECT 1 FROM public.comm_inbox_unread_counts() WHERE account_id=support AND unread_count=1)
    OR NOT (public.comm_inbox_page_sorted('inbox','unread','email',support,'','oldest')->'rows' @>
      jsonb_build_array(jsonb_build_object('conversation',jsonb_build_object('id',support_thread))))
    THEN RAISE EXCEPTION 'Authorized support rows or unread state missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.comm_attachments WHERE file_name='invoice.pdf')
    THEN RAISE EXCEPTION 'View Only lost authorized attachment visibility'; END IF;
  BEGIN
    PERFORM public.comm_start_conversation(support,'fixture@example.invalid','',NULL,NULL,'<support-thread@example.invalid>');
    RAISE EXCEPTION 'View Only composed an email';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('request.jwt.claim.sub',developer::text,true);
  PERFORM public.comm_set_mailbox_employee_access(finance,agent,'none');
  PERFORM public.comm_set_mailbox_employee_access(support,agent,'none');
  PERFORM set_config('request.jwt.claim.sub',agent::text,true);
  IF EXISTS (SELECT 1 FROM public.comm_accounts WHERE id=finance) OR private.can_view_conversation(created)
    OR public.comm_inbox_metadata(ARRAY[created]) <> '{}'::jsonb
    THEN RAISE EXCEPTION 'Revocation left direct mailbox access'; END IF;
  IF EXISTS (SELECT 1 FROM public.comm_inbox_unread_counts() WHERE account_id = support)
    OR EXISTS (SELECT 1 FROM public.comm_attachments WHERE file_name='invoice.pdf')
    OR jsonb_array_length(public.comm_inbox_page('inbox','all','email',support,'incoming')->'rows') <> 0
    THEN RAISE EXCEPTION 'Revocation leaked attachments, unread state or search results'; END IF;
  PERFORM set_config('request.jwt.claim.sub',developer::text,true);
  PERFORM public.comm_set_mailbox_employee_access(finance,agent,'full');
  PERFORM public.comm_disconnect_account(finance);
  PERFORM set_config('request.jwt.claim.sub',agent::text,true);
  IF private.can_view_conversation(created) THEN RAISE EXCEPTION 'Disconnected mailbox history visible to employee'; END IF;
  RESET ROLE;
  IF EXISTS (SELECT 1 FROM public.comm_account_secrets WHERE account_id=finance)
    OR NOT EXISTS (SELECT 1 FROM public.comm_conversations WHERE id=created AND account_id=finance)
    OR NOT EXISTS (SELECT 1 FROM public.comm_accounts WHERE id=support AND status='connected')
    THEN RAISE EXCEPTION 'Disconnect did not respect mailbox boundaries'; END IF;
  IF public.comm_connect_company_mailbox(developer,'Finance','finance@example.invalid','{}','v3:reconnected-fixture') <> finance
    THEN RAISE EXCEPTION 'Reconnect did not preserve the mailbox ID'; END IF;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub',agent::text,true);
  IF NOT private.can_view_conversation(created) THEN RAISE EXCEPTION 'Reconnect did not restore authorized history'; END IF;
  RESET ROLE;
END $$;
ROLLBACK;
