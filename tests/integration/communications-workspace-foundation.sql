-- Minimal platform fixtures for a fresh, disposable PostgreSQL instance only.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA private;
CREATE SCHEMA auth;
CREATE SCHEMA storage;
CREATE SCHEMA realtime;
GRANT USAGE ON SCHEMA private, auth, storage, realtime TO authenticated, service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
CREATE TABLE public.organizations (id uuid PRIMARY KEY);
CREATE TABLE public.profiles (id uuid PRIMARY KEY, organization_id uuid REFERENCES public.organizations(id),
  full_name text, status text);
CREATE TABLE public.user_roles (organization_id uuid, user_id uuid, role text);
CREATE TABLE public.leads (id uuid PRIMARY KEY, organization_id uuid, owner_id uuid, team_id uuid, deleted_at timestamptz,
  created_at timestamptz DEFAULT now(), phone_normalized text, email text, company_name text, status text DEFAULT 'open',
  next_follow_up_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.lead_assets (id uuid PRIMARY KEY, organization_id uuid, lead_id uuid, ready boolean,
  name text, mime_type text, size_bytes bigint, storage_path text, uploaded_by uuid);
CREATE TABLE public.audit_logs (organization_id uuid, actor_id uuid, action text, entity_type text, entity_id uuid,
  new_values jsonb);
CREATE TABLE public.notifications (user_id uuid, organization_id uuid, type text, title text,
  body text, link text, entity_type text, entity_id uuid);
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Users read own notifications" ON public.notifications FOR SELECT TO authenticated USING (user_id = auth.uid());
GRANT SELECT ON public.notifications TO authenticated;
CREATE TABLE storage.objects (bucket_id text, name text);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT ON storage.objects TO authenticated;
CREATE FUNCTION storage.foldername(_name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT string_to_array(_name, '/') $$;
CREATE TABLE realtime.messages (payload jsonb);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql AS $$ SELECT ''::text $$;
CREATE FUNCTION realtime.send(jsonb, text, text, boolean) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
CREATE FUNCTION private.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
CREATE FUNCTION private.current_org() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT organization_id FROM public.profiles WHERE id = auth.uid() AND status = 'active'
$$;
CREATE FUNCTION private.my_role() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT role FROM public.user_roles WHERE user_id = auth.uid() AND organization_id = private.current_org()
$$;
CREATE FUNCTION private.is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE(private.my_role() IN ('admin', 'developer'), false)
$$;
CREATE FUNCTION private.manages_user(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE FUNCTION private.can_view_lead(_lead uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT EXISTS (SELECT 1 FROM public.leads WHERE id = _lead AND organization_id = private.current_org() AND deleted_at IS NULL AND (owner_id IS NULL OR owner_id = auth.uid() OR private.my_role() IN ('admin','developer')))
$$;
CREATE FUNCTION private.can_edit_lead(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT private.can_view_lead($1) $$;
CREATE FUNCTION private.can_contribute_lead(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT private.can_view_lead($1) $$;
CREATE FUNCTION private.write_audit(uuid, text, text, uuid, jsonb, jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.audit_logs VALUES ($1, auth.uid(), $2, $3, $4, $6)
$$;
CREATE FUNCTION private.notify(uuid, uuid, text, text, text, text, text, uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.notifications VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
$$;
CREATE FUNCTION private.run_reminders() RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
