-- Require two proofs of address. Broaden accepted document types.
-- Additive / idempotent.

insert into public.compliance_requirements (key, label, applies_to, required, expires_after_months, guidance, input_kind)
values (
  'proof_of_address_2',
  'Proof of address 2 (under 3 months old)',
  'candidate',
  true,
  null,
  'Utility bill, bank statement, HMRC letter/reference, or full UK driving licence. Must be under 3 months old (driving licence excepted).',
  'file'
)
on conflict (key) do update set
  label = excluded.label,
  required = true,
  guidance = excluded.guidance,
  input_kind = excluded.input_kind;

update public.compliance_requirements
set
  label = 'Proof of address 1 (under 3 months old)',
  guidance = 'Utility bill, bank statement, HMRC letter/reference, or full UK driving licence. Must be under 3 months old (driving licence excepted).',
  input_kind = 'file',
  required = true
where key = 'proof_of_address';

-- Non-expiring after verify (same as PoA 1).
update public.compliance_documents
set expires_at = null
where requirement_key = 'proof_of_address_2'
  and status = 'verified'
  and expires_at is not null;

-- Backfill a requested PoA 2 row for candidates already mid-compliance who do not have one.
insert into public.compliance_documents (owner_type, owner_id, requirement_key, status)
select distinct 'candidate', d.owner_id, 'proof_of_address_2', 'requested'
from public.compliance_documents d
join public.applications a
  on a.candidate_id = d.owner_id
 and a.stage in (
   'compliance_docs_requested',
   'compliance_docs_complete',
   'offer_sent',
   'offer_accepted',
   'training_booked',
   'online_training_in_progress',
   'dbs_verified',
   'training_complete'
 )
where d.owner_type = 'candidate'
  and d.requirement_key = 'proof_of_address'
  and d.status <> 'cancelled'
  and not exists (
    select 1 from public.compliance_documents x
    where x.owner_type = 'candidate'
      and x.owner_id = d.owner_id
      and x.requirement_key = 'proof_of_address_2'
      and x.status <> 'cancelled'
  );

-- Anyone marked compliance-complete without PoA 2 verified goes back to docs requested.
update public.applications a
set stage = 'compliance_docs_requested',
    updated_at = now(),
    stage_history = coalesce(a.stage_history, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
      'from', a.stage,
      'to', 'compliance_docs_requested',
      'actor', 'System (PoA 2 requirement)',
      'reason', 'Second proof of address now required',
      'at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
where a.stage = 'compliance_docs_complete'
  and exists (
    select 1 from public.compliance_documents d
    where d.owner_type = 'candidate'
      and d.owner_id = a.candidate_id
      and d.requirement_key = 'proof_of_address_2'
      and d.status in ('requested', 'rejected', 'uploaded')
  );
