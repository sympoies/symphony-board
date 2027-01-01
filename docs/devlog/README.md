# Development log

A time-ordered narrative of notable work on symphony-board: what shipped, *why*,
the evidence, and external links worth keeping. It **complements — never
duplicates** the other records:

- **Commit messages** say *what changed*. The devlog says *why*, and keeps the
  external context (URLs, API observations, run numbers) that a diff can't.
- **`docs/DESIGN.md`** is the normative decision record (revised over time). The
  devlog is append-only session narrative; when a decision is settled, record it
  in `DESIGN.md` and link to it from here.

## When to add an entry

Add one when a session produces a **durable outcome worth future lookup**: a
shipped feature, a validated milestone, a decision, or an external link/ref
you'll want again. Skip trivial, transient, or same-turn fixes — the log is
signal, not a changelog. Not every session earns an entry.

## Conventions

- **One file per month**: `docs/devlog/YYYY-MM.md`. **Newest entry on top.**
- **English**, like all repo content.
- **Public repo — no personal records.** Never write personal identifiers (real
  names, personal handles, emails), internal hostnames (e.g. a company GitLab
  host), or personal deploy topology (specific machines, Tailscale/tailnet
  names, private IPs). Use neutral placeholders (`dev-a`, `gitlab.internal`, "a
  dedicated host") and keep the engineering signal, not the personal specifics.
- Commit each entry on its own: `docs(devlog): <month> — <subject>`.
- Search past entries with `devlog search <term> [--month YYYY-MM]`. The
  `devlog` binary ships with `nils-cli`; without it, `grep -ri <term>` over
  the month files does the same job.

### Entry template

```md
## YYYY-MM-DD - <short title>

### Result

- What shipped (1-3 bullets).

### Why / context

- The non-obvious reasoning.

### Evidence

- Commands run and key numbers.

### Links

- Commits, issues, pull requests, and external references.

### Follow-ups

- Anything left open.
```

`Result`, `Why / context`, and `Evidence` are required. `Links` and `Follow-ups`
are optional: omit the whole section rather than leaving a placeholder in it.
`Links` carries commits, issues, pull requests, external references, and
`DESIGN.md` sections when there are any.

## Months

- [2027-01](2027-01.md)
- [2026-12](2026-12.md)
- [2026-11](2026-11.md)
- [2026-10](2026-10.md)
- [2026-09](2026-09.md)
- [2026-08](2026-08.md)
- [2026-07](2026-07.md)
- [2026-06](2026-06.md)
