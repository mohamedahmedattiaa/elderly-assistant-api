# Rafiq (رفيق) — Elderly Assistant Backend API

Backend REST + Socket.io gateway for **Rafiq**, a voice-first dual-role (Elder + Family Caregiver) care platform.

---

## Tech Stack

- **Runtime:** Node.js `v26+` (ESM, plain JavaScript — no TypeScript)
- **Framework:** Express 5 + Socket.io
- **Validation & Security:** Zod 4, Helmet, CORS, JWT (`jsonwebtoken`), `bcryptjs`, Multer
- **Database & Jobs (Planned):** Raw PostgreSQL (`pg`, no ORM) + Redis (`ioredis`) + BullMQ (12s SOS escalation)
- **Code Quality & CI:** ESLint 9, Prettier (1s auto-format), GitHub Actions (`.github/workflows/ci.yml`)

---

## Project Structure

```text
elderly-assistant-api/
├── .github/
│   ├── CODEOWNERS
│   └── workflows/ci.yml        # Runs on every push/PR across all branches
├── .vscode/settings.json       # 1s auto-save + Prettier/ESLint auto-fix
├── docs/
│   └── BACKEND_PLAYBOOK.md     # Architecture, Flutter contract & full task list
└── src/
    ├── features/               # Vertical slices (1-to-1 with Flutter contract)
    ├── infra/                  # Thin adapters (DB, Redis, Socket.io, Maps, AI, SMS/FCM)
    └── middleware/             # Auth, consent, idempotency, phone normalization, errors
```

---

## Getting Started

### Prerequisites

- **Node.js `>= 26.0.0`** (LTS) and **npm**

### Install Dependencies

```bash
npm install
```

### Available Scripts

| Command                | Description                                                   |
| :--------------------- | :------------------------------------------------------------ |
| `npm run dev`          | Start API server in watch mode (`node --watch src/server.js`) |
| `npm start`            | Start API server (`node src/server.js`)                       |
| `npm run lint`         | Run ESLint across the repository                              |
| `npm run format`       | Format code with Prettier                                     |
| `npm run format:check` | Check formatting without modifying files                      |
| `npm run format:watch` | Auto-format `src/` on changes (1s delay)                      |
| `npm test`             | Run tests using Node's built-in test runner (`node --test`)   |

---

## Documentation

- **[Backend Master Playbook & Flutter Contract](./docs/BACKEND_PLAYBOOK.md)** — Architecture, design patterns, full REST/Socket.io/AI contracts, and the complete backend task backlog.
