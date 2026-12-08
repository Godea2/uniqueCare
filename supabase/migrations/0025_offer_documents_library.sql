-- Offer Documents library: uploaded templates (exact files) + per-candidate send snapshots.
-- Additive only. Safe / idempotent.

create table if not exists public.offer_documents (
  id bigint generated always as identity primary key,
  name text not null,
  doc_type text not null check (doc_type in ('offer_letter', 'employment_contract')),
  file_key text not null,
  file_name text not null,
  content_type text not null,
  file_size bigint,
  notes text,
  all_roles boolean not null default false,
  status text not null default 'active' check (status in ('active', 'inactive', 'archived')),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists offer_documents_type_idx on public.offer_documents (doc_type);
create index if not exists offer_documents_status_idx on public.offer_documents (status);

create table if not exists public.offer_document_roles (
  id bigint generated always as identity primary key,
  document_id bigint not null references public.offer_documents (id) on delete cascade,
  job_posting_id bigint not null references public.job_postings (id) on delete cascade,
  unique (document_id, job_posting_id)
);

create index if not exists offer_document_roles_job_idx on public.offer_document_roles (job_posting_id);

create table if not exists public.candidate_offer_sends (
  id bigint generated always as identity primary key,
  candidate_id bigint not null references public.candidates (id) on delete cascade,
  application_id bigint not null references public.applications (id) on delete cascade,
  document_id bigint references public.offer_documents (id) on delete set null,
  doc_type text not null check (doc_type in ('offer_letter', 'employment_contract')),
  document_name text not null,
  snapshot_file_key text not null,
  snapshot_file_name text not null,
  snapshot_content_type text not null,
  message text,
  status text not null default 'sent'
    check (status in ('sent', 'viewed', 'accepted', 'declined', 'withdrawn')),
  sent_by text,
  sent_at timestamptz not null default now(),
  viewed_at timestamptz,
  responded_at timestamptz,
  response text,
  decline_reason text,
  signed_name text,
  signature_ip text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists candidate_offer_sends_app_idx on public.candidate_offer_sends (application_id);
create index if not exists candidate_offer_sends_cand_idx on public.candidate_offer_sends (candidate_id);
create index if not exists candidate_offer_sends_type_status_idx on public.candidate_offer_sends (doc_type, status);

alter table public.offer_documents enable row level security;
alter table public.offer_document_roles enable row level security;
alter table public.candidate_offer_sends enable row level security;

comment on table public.offer_documents is
  'Admin-uploaded offer letter and employment contract templates. Candidates receive snapshot copies, not live templates.';
comment on table public.candidate_offer_sends is
  'Exact file snapshots sent to a candidate for offer letter or employment contract.';
