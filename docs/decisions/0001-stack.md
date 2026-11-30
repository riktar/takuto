# 0001: Node.js, TypeScript, and Ink for the command-line package

**Status:** Accepted

## Decision

Use Node.js and strict TypeScript with ECMAScript modules. The supported Node.js
range is `^22.13.0 || >=24.0.0`, matching the supported lines of ESLint 10 for
this project. Ink renders the terminal interface using React, which is a runtime
dependency.

Use the built-in `node:test` runner and the development-only `tsx` loader to run
TypeScript tests directly. Use `tsc` (TypeScript 6) for type checking and for the
production build, which emits JavaScript and declarations. Use ESLint 10 and the
recommended `typescript-eslint` rules for a separate lint check. TypeScript 6 is
within the supported range of this lint stack.

## Alternatives considered

- Native Node.js type stripping: it does not support `.tsx`, which is how the
  React components are written. Using TypeScript without JSX would avoid this
  restriction but make terminal components harder to read.
- Compile the tests before running them: viable, but it adds a build step to each
  test run and requires a separate output tree for tests.
- XO or no linter: ESLint gives this repository explicit TypeScript rules and a
  standalone lint command without relying on XO's broader defaults. Omitting
  the linter would leave a gap that the compiler does not cover.

## Consequences

Tests can run from source without building the package. A passing test run does
not establish that the code type-checks or that the emitted package works, so
those checks are separate. The packaged binary runs with just Node.js and the
production dependencies, without a TypeScript loader.
