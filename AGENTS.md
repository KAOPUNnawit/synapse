# Knowsis: guide for agents and contributors

Knowsis turns lectures, handouts and past papers into checked study material. Before you change anything, read [docs/PLAN.md](docs/PLAN.md), [GLOSSARY.md](GLOSSARY.md) and the ADRs in [docs/adr](docs/adr). Use the glossary's words in code, issues and PRs.

## Rules

- No AI attribution anywhere: no `Co-authored-by:` line for a bot or model, no "Generated with" line, in commits, PRs or comments. Read `git log --format=%B origin/main..HEAD` before every push.
- One issue per PR. Aim for at most 200 changed lines, excluding tests, lockfiles and generated files; split anything over 400.
- Build less. Take the first rung that works and name it in the PR's `## Tradeoffs`: (1) a native or provider feature, (2) a framework built-in, (3) a maintained library, (4) minimal custom code.
- `main` takes changes only through PRs with green CI. Stage files by path; never `git add -A`.
- Never commit keys. `.env` is ignored; `.env.example` lists the names only.
- Medical content: never invent a fact, past-paper item, answer key, hook or citation. The accuracy rules in `prompts/*/PROMPT.md` are requirements, not style.
- The AI writes data; engines render it (ADR 0003). Do not ask a model to write handout, deck or case code.

## Layout

| Path | Module |
| --- | --- |
| `apps/web` | Knowsis Studio (Vue 3, Vite). Styles: `apps/web/src/styles/knowsis.css`, the design system |
| `packages/core` | Domain schemas (Zod): Source, Locator, Claim, Citation, Verdict, Flag, Review, Item, Hook, Lecture Format |
| `packages/ai` | Model gateway: model catalog, Roles, Presets, refusal fallback, connection test, the recorded-reply test seam |
| `packages/pipelines` | Pipelines and their Stages: Handout Pro Max and Lecture |
| `packages/factcheck` | The blind cross-family verifier, Verdict and dose Flags, the fact-check report counts |
| `packages/engines` | Engines that render Material from data: the handout template (synced from `prompts/handout/PROMPT.md`), the peer-tutoring deck (`prompts/peer-tutoring/engine`), the Anki deck and the question-bank sheet |
| `packages/lecture-kit` | Lecture Kit for player developers: web components that show a Lecture Format file beside any video player |
| `packages/cli` | The `pnpm lecture` command: a lecture link or file to a Lecture Format file (`docs/lecture-batch.md`) |
| `companion` | Python Companion (uv): audio extraction, speech-to-text backends, YouTube description rules |
| `prompts` | Source prompts with provenance (`prompts/PROVENANCE.md`) |
| `skills` | Skill Pack sources; `pnpm build:skills` assembles `dist/skills/` |
| `data/dramas` | The drama list (CC BY-SA 4.0) |
| `data/profiles` | Specialty profiles, one JSON file per field (schema: `packages/core/src/profile.ts`); a new field is a new file |
| `evals` | Live evals run by hand: eval sets, scoring and scorecards (`evals/README.md`) |
| `docs` | Plan, ADRs, design, agent docs, handoff notes |

## Commands

```sh
pnpm install
pnpm check              # typecheck + tests, the same as CI
pnpm build              # builds Knowsis Studio into apps/web/dist
pnpm dev                # local dev server
pnpm build:skills       # Skill Pack into dist/skills/
pnpm lecture <link or file> --duration 1:38:05   # a Lecture Format file in ./lectures
cd companion && uv sync --extra dev && uv run pytest && uv run ruff check
uv run knowsis-companion doctor          # GPU and backend report
uv run knowsis-companion transcribe <file> --backend auto
uv run knowsis-companion serve           # Knowsis Local API on 127.0.0.1:8780
SET=cvs-ep1 PRESET=balanced pnpm --filter @knowsis/evals eval   # live and paid; see evals/README.md
```

## Two machines

- Issues carry `mac-ok` (no GPU needed) or `pc-only` (needs the RX 9070 XT PC: local speech-to-text, local models, training, large evaluations).
- The newest file in `docs/handoff/` says where work stopped and what to pick up next. `.audit/` (git-ignored) holds the session todo and trail.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues on KAOPUNnawit/knowsis, used through the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage roles, each label equal to its name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.
