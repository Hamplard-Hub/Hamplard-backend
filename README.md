# Hamplard — Backend

> **NestJS API for Africa's practical skills online learning platform**

This is **Repo 2 of 3** in the Hamplard project:

| Repo | Description |
|------|-------------|
| `hamplard-contract` | Soroban smart contract (Rust) — payments + certificates |
| `hamplard-backend` ← you are here | NestJS REST API — content, progress, users |
| `hamplard-frontend` | Next.js — student and instructor portal |

---

## What This Backend Does

The backend is the content and user management layer of Hamplard:

- **User management** — student and instructor profiles, role management
- **Course content** — course creation, module and lesson organisation, video management
- **Progress tracking** — lesson-level watch progress, enrollment percentage, completion detection
- **Assignment workflow** — practical submission upload and instructor review
- **Certificate issuance** — triggers on-chain certificate after verifying 100% completion
- **Event polling** — listens to the Stellar contract for enrollment and certificate events
- **File uploads** — thumbnails, lesson videos, downloadable resources, assignment submissions
- **Notifications** — in-app and email alerts for all platform activity

---

## Requirements

| Tool | Version |
|------|---------|
| **Node.js** | `>=20 <23` (see `.nvmrc`) |
| **npm** | `>=10` |
| **PostgreSQL** | `>=15` |
| **Redis** | `>=7` |

Use [nvm](https://github.com/nvm-sh/nvm) to match the pinned version:

```bash
nvm install   # reads .nvmrc automatically
nvm use
```

---

## Setup

### Option 1: Docker Compose (recommended for local development)

```bash
# 1. Copy and fill in environment variables
cp .env.example .env

# 2. Build and start all services (PostgreSQL, Redis, Meilisearch, ClamAV, NestJS API)
docker compose up --build
```

Migrations run automatically on startup. To populate demo seed data:

```bash
docker compose exec api npx prisma db seed
```

| Service | URL |
|---------|-----|
| API | `http://localhost:3000/api/v1` |
| Swagger docs | `http://localhost:3000/docs` |
| Meilisearch | `http://localhost:7700` |

### Option 2: Manual local setup

```bash
cp .env.example .env        # fill in your values
npm install
npx prisma migrate dev
npx prisma generate
npx prisma db seed          # optional demo data
npm run start:dev
```

---

## Environment Variables

Copy `.env.example` and set the following variables. The app reads `['.env.local', '.env']` in order; `.env.local` values take precedence for local overrides.

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | ✓ | PostgreSQL connection string |
| `REDIS_URL` | ✓ | Redis connection string |
| `JWT_SECRET` | ✓ | Secret for JWT signing |
| `STELLAR_RPC_URL` | ✓ | Stellar RPC endpoint |
| `CONTRACT_ID` | ✓ | Soroban contract address |
| `SMTP_HOST` | | SMTP server host |
| `SMTP_PORT` | | SMTP server port (default `587`) |
| `SMTP_USER` | | SMTP username |
| `SMTP_PASS` | | SMTP password |
| `EMAIL_FROM` | | Sender address (default `noreply@hamplard.com`) |
| `AWS_ACCESS_KEY_ID` | | S3 file storage credentials |
| `AWS_SECRET_ACCESS_KEY` | | S3 file storage credentials |
| `AWS_REGION` | | S3 region |
| `S3_BUCKET` | | S3 bucket name |
| `MEILISEARCH_URL` | | Meilisearch URL |
| `MEILISEARCH_API_KEY` | | Meilisearch API key |
| `CORS_ORIGIN` | | Allowed CORS origins |
| `FRONTEND_URL` | | Frontend base URL |
| `PUBLIC_API_URL` | | Public-facing API base URL |
| `PLATFORM_NAME` | | Platform display name (default `Hamplard`) |
| `UNSUBSCRIBE_SECRET` | | 32-byte hex secret for signed unsubscribe tokens |
| `TRUST_PROXY` | | Express trust proxy setting (leave unset unless behind a known reverse proxy) |

> **Security note:** `TRUST_PROXY=true` is not applied by default because it trusts any client-supplied `X-Forwarded-For` header. Use hop count `1` (or an explicit proxy IP) when the API sits behind a single load balancer.

---

## Database Migrations

```bash
# Apply all pending migrations
npx prisma migrate dev

# Reset the database (destructive — development only)
npx prisma migrate reset

# Generate the Prisma client after schema changes
npx prisma generate

# Seed demo data
npx prisma db seed
```

---

## Running Tests

```bash
# Run all unit tests
npm test

# Run with coverage (thresholds enforced)
npm run test:cov

# Run end-to-end tests
npm run test:e2e
```

Coverage thresholds are configured in `package.json` under `jest.coverageThreshold`. CI enforces them on every push.

---

## API Documentation

Interactive Swagger documentation is served at `/docs` when the app is running. It is generated from NestJS decorators and always reflects the actual API — refer to it rather than a hand-maintained endpoint list.

```
http://localhost:3000/docs
```

---

## Module Overview

| Module | Responsibility |
|--------|---------------|
| `AuthModule` | Sign-In With Stellar (nonce + JWT). Supports `STUDENT` and `INSTRUCTOR` roles at registration. |
| `UsersModule` | Profile management, instructor analytics dashboard. |
| `CoursesModule` | Full CRUD, `DRAFT → PENDING → ACTIVE` approval workflow, category browsing. |
| `LessonsModule` | Lesson and module creation, video progress tracking, completion detection. |
| `EnrollmentsModule` | Register on-chain enrollments in DB, query per-student progress. |
| `AssignmentsModule` | Practical assignment creation, student submission, instructor review. |
| `CertificatesModule` | Certificate issuance, PDF generation, on-chain verification, revocation, and shareable public links. |
| `EventsModule` | Stellar RPC event poller (5 s cron) — syncs on-chain events to DB. |
| `NotificationsModule` | In-app feed, email (Nodemailer + queued delivery), push (FCM), daily digest, and unsubscribe flow. |
| `UploadsModule` | Multer file uploads — video (500 MB), thumbnail (5 MB), resource (50 MB), assignment (100 MB). |
| `HealthModule` | `/health` DB ping endpoint. |

For detailed documentation on individual modules see [`docs/`](./docs/).

---

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                    NestJS Application                         │
│                                                              │
│  ┌────────┐ ┌─────────┐ ┌─────────┐ ┌──────────────────┐   │
│  │ Courses│ │ Lessons │ │Enrollm. │ │  Certificates    │   │
│  │ Module │ │ Module  │ │ Module  │ │  Module          │   │
│  └────────┘ └─────────┘ └─────────┘ └──────────────────┘   │
│                                                              │
│  ┌─────────────┐ ┌──────────────┐ ┌──────────────────────┐  │
│  │ Assignments │ │   Uploads    │ │     Events (poller)  │  │
│  │   Module    │ │   Module     │ │     5s Stellar cron  │  │
│  └─────────────┘ └──────────────┘ └──────────────────────┘  │
│                                                              │
│  ┌──────────────────┐  ┌──────────────────────────────────┐  │
│  │  PrismaService   │  │        StellarService            │  │
│  │  (PostgreSQL)    │  │  (RPC + contract simulation)     │  │
│  └──────────────────┘  └──────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

---

## Project Structure

```
hamplard-backend/
├── .env.example
├── .nvmrc                             ← pinned Node version
├── .gitignore
├── nest-cli.json
├── package.json
├── tsconfig.json
├── README.md
│
├── prisma/
│   └── schema.prisma
│
├── docs/                              ← per-feature documentation
│
└── src/
    ├── main.ts
    ├── app.module.ts
    │
    ├── common/
    │   ├── prisma/                    ← Global PrismaService
    │   ├── stellar/                   ← Global StellarService
    │   ├── filters/                   ← HttpExceptionFilter
    │   ├── interceptors/              ← TransformInterceptor
    │   ├── guards/                    ← JwtAuthGuard, RolesGuard
    │   └── decorators/                ← @CurrentUser(), @Roles()
    │
    └── modules/
        ├── auth/
        ├── users/
        ├── courses/
        ├── lessons/
        ├── enrollments/
        ├── assignments/
        ├── certificates/
        ├── events/
        ├── notifications/
        ├── uploads/
        └── health/
```

---

## Prisma Schema Overview

```
User
  ├── Course[]              (as instructor)
  ├── Enrollment[]          (as student)
  ├── AssignmentSubmission[]
  ├── Certificate[]
  └── Notification[]

Course
  ├── CourseModule[]
  │     └── Lesson[]
  │           ├── Assignment?
  │           │     └── AssignmentSubmission[]
  │           └── LessonProgress[]
  ├── Enrollment[]
  ├── Certificate[]
  └── ChainEvent[]
```

---

## Course Lifecycle

```
Instructor creates course      → status: DRAFT
Instructor uploads content     → (lessons, modules added via API)
Instructor registers on-chain  → register_course() via Freighter
Instructor submits for review  → POST /courses/:id/submit → PENDING
Admin reviews course           → GET /courses/admin/pending
Admin approves                 → POST /courses/:id/approve → ACTIVE
                                   + approve_course() called on-chain
Students can now enroll        → enroll() via Freighter
```

---

## Certificate Lifecycle

```
Student completes all lessons  → progressPercent = 100
Backend marks enrollment COMPLETED
Admin issues certificate       → POST /certificates → DB record created
Admin calls on-chain issuance  → issue_certificate() via Stellar
Admin records tx hash          → PATCH /certificates/:id/tx-hash
Student shares certificate     → POST /certificates/:id/share → public link
Student revokes share link     → DELETE /certificates/:id/share
Public verification            → GET /certificates/verify/:id
```

---

## CI

GitHub Actions runs on every push to `main` and on every pull request:

1. Set up Node.js (reads version from `.nvmrc`)
2. Install dependencies (`npm ci`)
3. Generate Prisma client
4. Validate Prisma schema
5. Build (`npm run build`)
6. Lint
7. Run tests with coverage thresholds (`npm run test:cov`)
8. Upload coverage report as a build artifact

See [`.github/workflows/ci.yml`](.github/workflows/ci.yml).
