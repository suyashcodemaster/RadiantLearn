-- Idempotent, non-breaking multi-course & multi-instructor migration.
-- Safe to run multiple times; existing single-course clients continue working unchanged.

begin;

create table if not exists public.courses (
  id text primary key,
  slug text unique not null,
  title text not null,
  description text not null,
  instructor_name text not null,
  thumbnail_url text,
  price_cents int not null default 0 check (price_cents >= 0),
  is_published boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.enrollments (
  user_id uuid not null references auth.users(id) on delete cascade,
  course_id text not null references public.courses(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'expired', 'revoked')),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, course_id)
);

alter table public.lectures
  add column if not exists course_id text references public.courses(id) on delete set null;

alter table public.lectures
  add column if not exists chapter text;

create index if not exists idx_lectures_course_sort
  on public.lectures (course_id, sort_order);

create index if not exists idx_enrollments_user
  on public.enrollments (user_id);

create index if not exists idx_courses_published
  on public.courses (is_published);

alter table public.courses enable row level security;
alter table public.enrollments enable row level security;

-- Service role only (no public RLS policies).
grant select, insert, update, delete
  on table public.courses, public.enrollments
  to service_role;

insert into public.courses (
  id,
  slug,
  title,
  description,
  instructor_name,
  thumbnail_url,
  price_cents,
  is_published
)
values (
  'cs50x',
  'cs50x',
  'CS50x: Introduction to Computer Science',
  'Harvard University''s introduction to the intellectual enterprises of computer science and the art of programming.',
  'Harvard University (CC BY-NC-SA 4.0)',
  '/lecture0-thumb.jpg',
  0,
  true
)
on conflict (id) do nothing;

update public.lectures
set
  course_id = coalesce(course_id, 'cs50x'),
  chapter = coalesce(
    chapter,
    case
      when title ~* '\m(intro|introduction|scratch)\M' then 'Getting Started'
      when title ~* '\m(sql|html|css|javascript|flask)\M' then 'Web Development'
      when title ~* '\m(cybersecurity|ai|artificial intelligence|the end|emoji|lecture 10)\M' then 'Special Topics'
      when sort_order <= 1 then 'Getting Started'
      when sort_order <= 7 then 'Core CS'
      when sort_order <= 10 then 'Web Development'
      else 'Special Topics'
    end
  )
where course_id is null
   or chapter is null;

commit;
