# Testing

How to run the Hamplard backend test suites on any machine. All commands run from the repository root.

## Prerequisites

- Node.js and npm (the versions used by CI are in `.github/workflows/ci.yml`)
- Dependencies installed and the Prisma client generated:

```bash
npm ci
npx prisma generate
```

Re-run `npx prisma generate` whenever `prisma/schema.prisma` changes, or TypeScript will not see new models or enum values.

The unit and e2e suites mock Prisma, Redis and other external services, so they need no database or `.env` file.

## Unit tests

Unit tests are the `*.spec.ts` files next to the code they cover under `src/`.

```bash
npm test                      # run every unit test once
npm run test:watch            # re-run affected tests on change
npx jest src/modules/bundles  # run one folder
npx jest bundles.service      # run files whose path matches a pattern
npx jest -t "platform fee"    # run tests whose name matches
```

## Coverage

```bash
npm run test:cov
```

The report is written to `coverage/`. Coverage thresholds are set in the `jest` section of `package.json`, globally and per module (auth, payouts, events, queue). The run fails if coverage drops below them, as it does in CI.

## End-to-end tests

E2E tests live in `test/` and use `test/jest-e2e.json`. They boot the Nest application with mocked infrastructure and send HTTP requests with Supertest.

```bash
npm run test:e2e
```

## Running against real services

To try changes by hand against Postgres, Redis and Meilisearch, start them with Docker Compose and run the app:

```bash
cp .env.example .env          # then adjust values as needed
docker compose up -d postgres redis meilisearch
npx prisma migrate deploy
npm run start:dev
```

Swagger is served by the running app; see `README.md` for the URL and the full environment variable reference.

## Before opening a pull request

CI runs these steps; run them locally first:

```bash
npx prisma validate
npm run build
npm run lint
npm run test:cov
```

## Writing tests

- Put a spec next to the file it tests: `foo.service.ts` → `foo.service.spec.ts`.
- Mock `PrismaService` and other providers with `{ provide: X, useValue: mock }` in `Test.createTestingModule`.
- For controller behaviour that depends on guards or validation (roles, DTO limits), use an HTTP spec with Supertest and the same `ValidationPipe` options as `main.ts`. `src/modules/courses/courses.controller.spec.ts` is an example.
- See `CONTRIBUTING.md` for test structure and naming conventions.
