-- v2-17: an HR correction of the package (performance goals) appends its own revision instead of
-- silently differing from the SENT / APPROVED one; readers lay it over the base they compare with
-- (src/server/document-revisions.ts). Append-only grants of document_revision are unchanged.
ALTER TYPE "RevisionKind" ADD VALUE 'HR_CORRECTION';
