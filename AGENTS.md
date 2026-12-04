## Agent skills

### Issue tracker

Tasks are tracked in GitHub Issues for shhhans/Readeva. Before tracker operations, read `docs/agents/issue-tracker.md`.

### Triage labels

Use the five default triage labels. Before triaging issues, read `docs/agents/triage-labels.md`.

### Domain docs

Use a single-context layout: `GLOSSARY.md` defines domain terms (no ADRs yet; create `docs/adr/` on demand when an architecture decision is recorded). Before exploring the codebase, read `docs/agents/domain.md`.

## Repository map

- `CODING_STANDARDS.md` — engineering judgment rules for code review (Standards axis) and pre-commit self-check commands.
- `docs/product/v1-spec.md` — v1 product scope and acceptance boundaries.
- `docs/architecture.md` — system boundaries, data layout, scheduling, translation, bundle, and deletion invariants.
- `docs/testing.md` — test strategy, fixture/mock conventions, and acceptance mapping.
- `docling_service/` — standalone Python/FastAPI Docling PDF parsing service (`runtime.py` config/bounded task store + `main.py` HTTP surface).
- `scripts/` — offline dictionary build, test fixture generator, real-service verification scripts, and shared process helpers (`scripts/lib/proc.mjs`).
