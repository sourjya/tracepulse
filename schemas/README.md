# TracePulse published schemas

## `verification-policy.schema.json`

JSON Schema (draft 2020-12) for `.tracepulse/verification-policy.json`, the policy file that
tells TracePulse which commands are verification checks and what evidence a past result needs.
TracePulse owns the schema; the policy layer owns what profiles say.

Generated from the parser in `src/evidence/policy.ts`. Do not edit by hand: run
`UPDATE_POLICY_SCHEMA=1 npx vitest run tests/unit/evidence/policy.test.ts`.

### Rules JSON Schema cannot express (enforced by the parser, covered by fixtures)

| Rule | Detail |
|---|---|
| Unknown MAJOR | `schema_version` is `MAJOR.MINOR`. Any MAJOR other than `1` is rejected. Any MINOR is accepted. |
| Tier and origin | V0 and V1 accept `origin_required: local`. V2 and V3 need `ci` or `reviewer`. |
| V4 | `reuse` must be `off`. V4 never reuses. |
| Unique ids | Profile ids must be unique. Category names must be unique within a list. |
| Fail closed | Unknown fields, categories, tiers, origins and classes are rejected. |
| Limits | At most 65,536 UTF-8 bytes of the file (bytes, not characters; exactly 65,536 is accepted, 65,537 is rejected) and 100 profiles. `max_age_hours` is 1 to 168 (default 24). |
| `secrets` | May appear in `required_exact`, but a record with secrets involved is never reusable. That is a code rule, not policy. |

## Conformance fixtures: `fixtures/verification-policy/`

`manifest.json` lists every fixture with `valid: true|false` and a note. A conforming
implementation parses each file and must accept exactly the valid ones and reject the rest.
Run order does not matter. Fixtures contain no real project data. The two `size-limit` fixtures are the byte boundary: exactly 65,536 bytes (valid) and 65,537 bytes (invalid), padded with trailing spaces.
