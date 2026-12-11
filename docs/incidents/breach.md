# Security breach / compromise incident

Dec 11, 2026. No secret values in this file or in any report.
Contact order: owner, then Render/Neon/GitHub support as the
affected account requires, then lawyer if personal data is involved.

1. Stop the bleeding: if owner auth is in doubt, rotate OWNER_SECRET
   and SESSION_SECRET in Render and redeploy (rotating the session
   secret signs everyone out). If the database is in doubt, rotate
   the Neon credential, update DATABASE_URL in Render, redeploy.
2. Preserve evidence before cleanup: Render logs, moderation_audit,
   owner_action_log, GitHub commit history. Note times in UTC.
3. Scope it: which tables, which rows, contact details in
   corrections/legal_notices are the only personal data of note;
   reviews are anonymous hashes. Do not guess scope in public.
4. Roll back code to the last known good commit if code was changed.
   Code rollback does not undo data writes; owner undo exists per
   action, restore is the Neon path in docs/RUNBOOK.md.
5. Tell affected people plainly if their contact details were
   exposed, once scope is known. No marketing language.
6. After: rotate anything that shared a password, review access,
   and write the timeline down while it is fresh.
