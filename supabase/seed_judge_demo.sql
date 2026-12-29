-- SankatSaathi: Idempotent Judge / Test Demo Account & Sample Cases Seed
-- Run this in Supabase SQL Editor AFTER running supabase/schema.sql.
-- Note: The Node.js backend also auto-provisions this account via Supabase Admin API
-- when SUPABASE_SERVICE_ROLE_KEY is configured in .env.

do $$
declare
  v_demo_id uuid;
  v_case1 uuid := '11111111-1111-4111-8111-111111111001';
  v_case2 uuid := '11111111-1111-4111-8111-111111111002';
  v_case3 uuid := '11111111-1111-4111-8111-111111111003';
begin
  select id into v_demo_id from auth.users where lower(email) = 'judge.demo@example.com' limit 1;

  if v_demo_id is null then
    v_demo_id := gen_random_uuid();
    insert into auth.users (
      instance_id,
      id,
      aud,
      role,
      email,
      encrypted_password,
      email_confirmed_at,
      raw_app_meta_data,
      raw_user_meta_data,
      created_at,
      updated_at,
      confirmation_token,
      recovery_token,
      email_change_token_new,
      email_change
    ) values (
      '00000000-0000-0000-0000-000000000000',
      v_demo_id,
      'authenticated',
      'authenticated',
      'judge.demo@example.com',
      extensions.crypt('JudgeDemo!2026', extensions.gen_salt('bf')),
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      '{"name":"Judge Demo Account"}'::jsonb,
      now(),
      now(),
      '',
      '',
      '',
      ''
    );

    insert into auth.identities (
      id,
      user_id,
      identity_data,
      provider,
      provider_id,
      last_sign_in_at,
      created_at,
      updated_at
    ) values (
      gen_random_uuid(),
      v_demo_id,
      jsonb_build_object('sub', v_demo_id::text, 'email', 'judge.demo@example.com'),
      'email',
      v_demo_id::text,
      now(),
      now(),
      now()
    )
    on conflict do nothing;
  end if;

  insert into public.profiles (id, email, name, role)
  values (v_demo_id, 'judge.demo@example.com', 'Judge Demo Account', 'citizen')
  on conflict (id) do update
    set email = excluded.email,
        name = excluded.name;

  insert into public.cases (
    id, ticket_code, owner_id, title, category, department, department_name,
    urgency, status, is_hazard, is_simulated, location, location_label, area_key,
    sla_hours, due_at, escalation_target, english_letter, regional_summary
  ) values
  (
    v_case1,
    'SS-DEMO-1001',
    v_demo_id,
    'Sparking transformer and low-hanging live wire near Sector 18 Gate 3',
    'Electrical Hazard',
    'electricity',
    'Electricity Board / DISCOM (Simulated)',
    'high',
    'filed',
    true,
    true,
    ST_SetSRID(ST_MakePoint(77.3210, 28.5706), 4326)::geography,
    'Sector 18 Market Lane, Gate 3, Noida',
    'sector 18',
    24,
    now() + interval '24 hours',
    'Chief Electrical Inspector / DISCOM Ombudsman (Simulated)',
    'Demo notice: Urgent sparking transformer and hanging wire reported at Sector 18 Gate 3.',
    'सेक्टर 18 गेट 3 के पास चिंगारी और लटकते तार की शिकायत दर्ज की गई है।'
  ),
  (
    v_case2,
    'SS-DEMO-1002',
    v_demo_id,
    'Deep crater pothole and broken divider on VIP Road approach',
    'Highway Pothole',
    'pwd',
    'PWD / NHAI (Simulated)',
    'high',
    'claimed_fixed',
    false,
    true,
    ST_SetSRID(ST_MakePoint(88.4041, 22.6025), 4326)::geography,
    'VIP Road Approach, Lake Town, Kolkata',
    'vip road',
    120,
    now() + interval '96 hours',
    'Superintending Engineer PWD / NHAI Grievance Cell (Simulated)',
    'Demo notice: Deep pothole near Lake Town footbridge posing skidding hazard.',
    'ভিআইপি রোডে গভীর গর্ত ও ভাঙা ডিভাইডারের অভিযোগ।'
  ),
  (
    v_case3,
    'SS-DEMO-1003',
    v_demo_id,
    'Overflowing roadside storm drain near Indiranagar 12th Main',
    'Drain Overflow',
    'municipal',
    'Municipality / Civic Body (Simulated)',
    'medium',
    'drafted',
    false,
    true,
    ST_SetSRID(ST_MakePoint(77.6412, 12.9718), 4326)::geography,
    '12th Main Road, Indiranagar, Bengaluru',
    'indiranagar',
    72,
    now() + interval '72 hours',
    'Municipal Commissioner / Zonal Grievance Cell (Simulated)',
    'Demo draft: Blocked storm drain overflowing onto pedestrian footpath.',
    'ಇಂದಿರಾನಗರ 12ನೇ ಮುಖ್ಯ ರಸ್ತೆಯಲ್ಲಿ ಚರಂಡಿ ತುಂಬಿ ಹರಿಯುತ್ತಿದೆ.'
  )
  on conflict (id) do nothing;

  insert into public.reports (case_id, user_id, description, language_code)
  select v_case1, v_demo_id, 'Transformer near Gate 3 is sparking and a loose wire is hanging above parked scooters.', 'hi-IN'
  where not exists (select 1 from public.reports where case_id = v_case1);

  insert into public.reports (case_id, user_id, description, language_code)
  select v_case2, v_demo_id, 'Deep highway pothole near Lake Town footbridge causing two-wheelers to skid at night.', 'bn-IN'
  where not exists (select 1 from public.reports where case_id = v_case2);

  insert into public.reports (case_id, user_id, description, language_code)
  select v_case3, v_demo_id, 'Stormwater drain blocked with silt and overflowing onto 12th Main footpath.', 'kn-IN'
  where not exists (select 1 from public.reports where case_id = v_case3);

  insert into public.department_replies (case_id, reply_label, message, is_simulated)
  select v_case2, 'claimed_fixed', 'Simulated field crew patched the pothole. Pending resident photo verification.', true
  where not exists (select 1 from public.department_replies where case_id = v_case2);
end;
$$;
