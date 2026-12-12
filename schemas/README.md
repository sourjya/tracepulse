# TracePulse published schemas

## `verification-policy.schema.json`

JSON Schema (draft 2020-12) for `.tracepulse/verification-policy.json`, the policy file that
tells TracePulse which commands are verification checks and what evidence a past result needs.
TracePulse owns the schema; the policy layer owns what profiles say.

Generated from the parser in `src/evidence/policy.ts`. Do not edit by hand: run
`UPDATE_POLICY_SCHEMA=1 npx vitest run tests/unit/evidence/policy.test.ts`.

Current schema version: **1.1**. Readers accept any `1.x`; a file declaring `1.0` is parsed by
the 1.1 rules (there is no per-MINOR behavior).

### Changes in 1.1 (2026-12-12, from the policy layer's conformance review)

| Change | Effect on existing files |
|---|---|
| `allow_absent` must be a subset of `required_exact` | **Tightening.** A file listing a category in `allow_absent` that is not required is now rejected (fixture `valid-allow-absent.json` flips to invalid). |
| `uniqueItems: true` on `required_exact` and `allow_absent` in the JSON Schema | None. The parser already rejected duplicates; plain JSON Schema validators now do too. |
| `schema_version` pattern pins MAJOR 1 (`^1\.\d+$`) in the JSON Schema | None. The parser already rejected other MAJORs; plain validators now do too. |
| Fixtures for a stronger origin than the tier needs (V0 with `ci`, V1 with `reviewer`) | None. Already valid; now covered. |

### Rules JSON Schema cannot express (enforced by the parser, covered by fixtures)

| Rule | Detail |
|---|---|
| Tier and origin | V0 and V1 accept any origin. V2 and V3 need `ci` or `reviewer`. |
| V4 | `reuse` must be `off`. V4 never reuses. |
| `allow_absent` subset | Every `allow_absent` entry must also be in `required_exact`. |
| Unique ids | Profile ids must be unique across the file. |
| Fail closed | Unknown fields, categories, tiers, origins and classes are rejected. |
| Limits | At most 65,536 UTF-8 bytes of the file (bytes, not characters; exactly 65,536 is accepted, 65,537 is rejected) and 100 profiles. `max_age_hours` is 1 to 168 (default 24). |
| `secrets` | May appear in `required_exact`, but a record with secrets involved is never reusable. That is a code rule, not policy. |

Rules the JSON Schema now carries itself (1.1): unknown MAJOR, unique category names within a
list, unknown fields, enums, limits on `max_age_hours` and profile count.

## Conformance fixtures: `fixtures/verification-policy/`

`manifest.json` lists every fixture with `valid: true|false` and a note. A conforming
implementation parses each file and must accept exactly the valid ones and reject the rest.
Run order does not matter. Fixtures contain no real project data. The two `size-limit` fixtures are the byte boundary: exactly 65,536 bytes (valid) and 65,537 bytes (invalid), padded with trailing spaces.
