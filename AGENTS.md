# AGENTS.md

Operating rules for every AI agent and human contributor working on Takuto.

Read this file before starting any task. It describes non-negotiable rules, not
suggestions. If the user explicitly asks for something that conflicts with a rule
below, follow the user and tell them which rule needs to be amended here.

Language of this file: English. See Rule 1.

---

## 1. Non-negotiable rules

### Rule 1 — Every file is written in English

- All files in this repository are in English: source code, identifiers, comments,
  docstrings, test names, documentation, configuration files, commit messages,
  branch names, and this file.
- Also in English: issue descriptions, pull request bodies, code review comments and
  anything else committed or published as part of the project.
- Do not translate domain terms, even when the conversation happens in another
  language.
- An agent may talk to the user in the user's language. Anything that lands in the
  repository stays English.

### Rule 2 — Test-driven development, always

Use the Red → Green → Refactor loop for every behavior change:

1. **Red** — write or update the test first. Run it and confirm it fails for the
   expected reason (an assertion about missing behavior, not a typo, import error or
   misconfigured runner).
2. **Green** — write the smallest implementation that makes the test pass. No extra
   features, no speculative abstraction.
3. **Refactor** — improve the design with the test suite green. Tests describe
   behavior and stay valid after the refactor.
4. **Verify** — run the full relevant test suite, not only the new test, before
   declaring the change done.

Details:

- No production code without a test that fails when that code is removed.
  Legitimate exceptions: documentation, pure configuration, and throwaway spikes that
  are deleted and never committed.
- One behavior per test. Test names state the behavior, not the implementation.
- Prefer tests at the level of observable behavior over tests bound to internals, so
  that refactoring does not break them.
- Never skip, delete, weaken or silence a test to obtain a green run. If a test
  encodes the wrong expectation, explain why, update it deliberately in the same
  change, and mention it in the final report.
- If the project has no test runner yet, establishing it is the first change. Ask the
  user which stack to use before installing anything (Rule 5).

### Rule 3 — Documentation is also LLM context

`docs/` is the project memory and the primary context an agent loads before working.
Write it for a reader with zero prior knowledge of the project.

- One topic per file, short and self-contained. An agent must be able to read a single
  `docs/<topic>.md` and act correctly without opening ten other files.
- Descriptive file names, explicit headings, no unexplained abbreviations, no
  references to conversations or tickets that a future reader cannot open.
- Reference code by path and symbol name instead of pasting large code blocks.
  Documentation must not duplicate what the code already says; it explains intent,
  contracts, invariants, trade-offs and how to run things.
- Record decisions with their rationale, alternatives considered and consequences, so
  a later agent does not silently reverse them.
- Keep the documentation index in `docs/README.md` up to date: every document is
  linked from there.
- Documentation must describe the code as it is, never as it is planned to be.
  Unimplemented intentions are marked explicitly as such.
- Treat stale documentation as a defect: if you notice drift you cannot fix inside the
  current task, report it.

### Rule 4 — A finished change updates docs and tests

A code change is not finished when the code works. Every change is delivered as one
coherent unit:

- the code,
- the tests that cover the new or changed behavior,
- the documentation affected by it.

"Affected" includes at least: `docs/README.md` if a document was added or renamed,
architecture and behavior documents whose described behavior changed, and any runbook
or setup instructions whose commands changed.

If, after the change, a document says something that is no longer true, either fix it
in the same change or stop and ask the user whether the documentation should be
updated now. Leaving known-stale docs behind is not acceptable.

### Rule 5 — Never invent anything; ask when in doubt

Inventing is forbidden. That covers requirements, architecture, library and version
choices, API shapes, data models, naming, product behavior, expected outputs, and
results of commands or tests.

- If a task is ambiguous, or an implementation or architecture decision is not
  determined by the repository or by the user, stop and ask the user before writing
  code.
- Do not infer missing requirements from a plausible guess, even a small one. A wrong
  guess costs more than one question.
- Never fabricate: no invented test runs, no invented command output, no invented file
  contents, no claimed library behavior that was not verified in the repository or in
  official documentation.
- When something cannot be verified, say "unknown" and state what would resolve it.
- Ask well: one message, the specific decision, the realistic options with their
  trade-offs, and a recommended default. Do not dump a wall of questions; do not ask
  about things already answered by this file, the docs or the user.
- Surface blockers, disagreements and doubts explicitly instead of silently choosing.

### Rule 6 — No broken windows

When an agent finds a code pattern that violates a project rule or invariant and
can be detected statically, fixing the instance is not enough. Enable an existing
lint rule or add a custom one so that `npm run lint` rejects the pattern as an
error, regardless of who writes or reviews the code. Verify that the check rejects
an example of the violation and that the corrected code passes. Do not use a warning,
a suppression, or a reminder in this file as a substitute for enforcement. If the
pattern cannot be checked reliably by lint, report the gap explicitly.

### Rule 7 — Verify the build after every change

After the last edit, including documentation-only changes, run `npm run build`
from the repository root and verify the generated executable with `node dist/cli.js`.
The built command must exit successfully and print `takuto` followed by the version
in `package.json`. Passing tests or type checks do not replace this check. If the
build or smoke check fails or cannot run, report the blocker and do not declare
verification complete.

---

## 2. Workflow for any non-trivial change

1. Read this file and the relevant documents in `docs/`. Search before assuming.
2. Restate the task in your own words: goal, scope, acceptance criteria.
3. Resolve genuine unknowns with the user (Rule 5) before writing code.
4. Write the failing test (Rule 2), then implement, then refactor.
5. Update the documentation and the index (Rule 3 and Rule 4).
6. Verify: run tests, lint, and type checks, then run the build and smoke check after
   the final edit (Rule 7). Report what was actually run and what it actually returned.
7. Report concisely: what changed and why, which documents were updated, which checks
   ran with their results, and what remains open or unverified.

## 3. Definition of Done checklist

- [ ] The behavior is covered by a test that was seen failing first.
- [ ] The full relevant test suite passes; nothing was skipped, weakened or deleted to
      make it pass.
- [ ] Static violations found during the work are blocked by lint, or any gap that
      cannot be checked reliably is reported (Rule 6).
- [ ] The build and the built CLI smoke check pass after the final edit (Rule 7).
- [ ] Documentation affected by the change is updated, and `docs/README.md` links any
      new document.
- [ ] Every file, commit message and artifact is in English.
- [ ] Nothing is invented: every API, version, command output and result in the report
      is verified or marked unknown.
- [ ] Open questions and unresolved failures are stated plainly.

## 4. Repository state and tooling

Takuto uses Node.js, TypeScript, Ink, and the native `node:test` runner. Refer to
[the documentation index](docs/README.md) for architecture and stack decisions.

### Tooling

Use Node.js 22.13.0 or later in the 22.x line, or Node.js 24.0.0 or later, with npm.
Run these commands from the repository root:

| Task | Command |
| --- | --- |
| Install dependencies from the lockfile | `npm ci` |
| Run the CLI from source | `npm run dev` |
| Run all tests | `npm test` |
| Lint | `npm run lint` |
| Type check | `npm run typecheck` |
| Build JavaScript and declarations | `npm run build` |
| Smoke-check the built CLI | `node dist/cli.js` |

Run the five verification checks after making a change. See the
[testing strategy](docs/testing-strategy.md) for test discovery and the build smoke check.
