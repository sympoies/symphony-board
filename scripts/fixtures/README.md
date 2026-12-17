# scripts/fixtures/

Provider fixture seeders and a read-only UI probe for end-to-end testing. The
seeders create or populate throwaway projects—run them only against fresh
fixture targets.

| Script | Purpose |
| --- | --- |
| `seed-github-fixture.sh [owner/repo]` | Seeds a GitHub fixture repo via `gh` (default `sympoies/symphony-board-fixture`). Requires authenticated `gh`. |
| `seed-gitlab-fixture.mjs [project-slug]` | Seeds a gitlab.com fixture project under the token user's namespace via REST (default `symphony-board-fixture`; do not include a `/` namespace prefix). Requires `GITLAB_TOKEN` with `api` scope. |
| `seed-sample-activity.mjs` | Rewrites `activity_daily` and `activities[]` in `packages/ui/public/contract.json` with deterministic ~12-month history. Touches no provider; re-validate afterward. |
| `verify-board.mjs` | Headless-Chrome CDP probe against a served board URL (default `URL=http://localhost:4321/`). Checks columns, graph nodes/links, theme styling, and fixture counts. |

Fixtures cover open/closed/merged/draft/abandoned states, `closes` lifecycles
(`declared`, `fulfilled`, `broken`), scoped labels, GitLab mention/relate notes,
and source/repo highlight colors.

```sh
scripts/fixtures/seed-github-fixture.sh
GITLAB_TOKEN=glpat_xxx node scripts/fixtures/seed-gitlab-fixture.mjs

# After syncing, emitting, and serving the board:
URL=http://localhost:8080/ node scripts/fixtures/verify-board.mjs
```
