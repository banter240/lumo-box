# plan-upstream — verbatim-synced Proton plan references

These files are downloaded VERBATIM by scripts/upstream/sync.sh
(PLAN_REF_FILE_MAP) from ProtonMail/WebClients `packages/payments/core/`:

- `lumo-limits-raw.ts` — `LUMO_MONTHLY_API_CREDIT`: Ultra 50, Visionary 15,
  Business 15 (monthly Lumo Code credits)
- `entitlement-names.ts` — the `EntitlementName` enum: the Lumo limit
  buckets (`lumo-lite-model-daily-messages`, `lumo-max-model-daily-messages`,
  `lumo-weekly-images`) whose names encode the reset windows (daily/weekly)

The `-raw` lumo-limits file imports `'../constants'` (the payments package)
which does not exist here; treat it as a REFERENCE ONLY (values, not
compilable module). entitlement-names.ts is self-contained and compiled.
Our runtime derivations live in src/auth/accounts/quota-tracker.ts; when
Proton rescales tiers, re-run `npm run sync-upstream` and adjust the
multipliers/base there.
