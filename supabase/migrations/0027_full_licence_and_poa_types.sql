-- Full driver's licence only; clarify PoA approved types for candidate uploads.
-- Additive / idempotent.

update public.compliance_requirements
set
  label = 'Full Driver''s Licence',
  guidance = 'Upload a clear photo or scan of your Full UK driver''s licence (both sides if needed). Provisional driver''s licences are not accepted.',
  input_kind = 'file'
where key = 'driving_docs';

update public.compliance_requirements
set
  label = 'Proof of address 1 (under 3 months old)',
  guidance = 'Select the document type, then upload. Accepted: Utility Bill, Bank Statement, HMRC Reference Document, or Full Driver''s License. Must be under 3 months old (Full Driver''s License excepted).',
  input_kind = 'file',
  required = true
where key = 'proof_of_address';

update public.compliance_requirements
set
  label = 'Proof of address 2 (under 3 months old)',
  guidance = 'Select the document type, then upload a different document from proof of address 1. Accepted: Utility Bill, Bank Statement, HMRC Reference Document, or Full Driver''s License. Must be under 3 months old (Full Driver''s License excepted).',
  input_kind = 'file',
  required = true
where key = 'proof_of_address_2';
