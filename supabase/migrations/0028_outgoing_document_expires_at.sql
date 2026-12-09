-- Additive: expiry date on issued/outgoing documents (editable by Registered Manager).
-- Safe / idempotent.

alter table public.outgoing_documents
  add column if not exists expires_at date;

comment on column public.outgoing_documents.expires_at is
  'Optional expiry for the issued document (offer / certificate). Editable by Registered Manager.';
