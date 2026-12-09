-- v2-12: N+1 sends their changes to the package back to the owner ("Zmieniony przez N+1").
-- On its own: a value added to an enum cannot be used in the transaction that adds it.
ALTER TYPE "DocumentStatus" ADD VALUE IF NOT EXISTS 'ZMIENIONY_PRZEZ_N1' AFTER 'ZWROCONY';
