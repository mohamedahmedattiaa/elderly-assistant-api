# Rafiq (رفيق) — Backend Master Playbook & Flutter Contract

> **Team:** 3 Backend Engineers (Node.js + Plain JavaScript ESM · No TypeScript · No ORM)  
> **Client:** Flutter Dual-Role App (`elderlyassistant` — Figma v4 Frosted Glass)  
> **Authoritative Contract:** See [`docs/BACKEND_AND_AI_REQUIREMENTS.md`](./BACKEND_AND_AI_REQUIREMENTS.md) for the latest REST, Socket.io, 19-table BCNF, and AI service specifications.  

---

## 1. Architecture: Pragmatic Vertical Slice + Thin Adapters

We use **Vertical Slice Architecture (VSA)** as a **Modular Monolith**, paired with **Thin Infrastructure Adapters** (`src/infra/*`):

- **Why VSA over Clean/Hexagonal in Plain JS?**
  - **Zero TS ceremony:** No empty `interfaces/`, `mappers/`, or DI containers that slow down plain-JS development.
  - **Parallel 3-person ownership:** Each feature slice (`src/features/<slice>/`) is self-contained (routes, Zod validation, raw SQL queries, business logic). Three developers can work simultaneously with almost zero Git merge conflicts.
  - **1-to-1 with Flutter:** Every section of the Flutter contract maps directly to a folder in `src/features/`.
- **Why Thin Adapters (`src/infra/*`)?**
  - External I/O (PostgreSQL, Redis, BullMQ, Socket.io, FastAPI AI, Google Maps, SMS OTP, FCM) is isolated in `src/infra/` so slices never couple directly to vendor APIs.

### Target Repository Layout
```text
src/
├── app.js                          # Express app, helmet, cors, global middlewares, route mounting
├── server.js                       # HTTP server + Socket.io gateway
├── worker.js                       # Separate BullMQ worker process (12s SOS escalation + reminders)
├── config/env.js                   # Zod-validated environment variables
├── infra/
│   ├── db/pool.js                  # pg.Pool + query() + withTransaction()
│   ├── db/migrate.js               # Runs db/migrations/*.sql
│   ├── redis/client.js             # ioredis client (OTP, idempotency, BullMQ)
│   ├── socket/gateway.js           # Socket.io JWT auth + elder:<id> / caregiver:<id> rooms
│   ├── jobs/sosQueue.js            # BullMQ Queue for 12s SOS escalation
│   ├── ai/fastApiClient.js         # HTTP client to Python FastAPI (/ai/process-voice)
│   ├── maps/googleMapsClient.js    # Directions API (walking/driving) + Geocoding
│   └── notifications/              # SMS OTP provider + FCM/APNs push client
├── middleware/
│   ├── auth.js                     # JWT verification (req.user)
│   ├── consent.js                  # Checks elder_caregiver_link (share_meds/share_sos/share_location)
│   ├── idempotency.js              # Deduplicates X-Idempotency-Key in Redis (60s TTL)
│   ├── normalizePhone.js           # Arabic-Indic (٠١٠٠) -> Western -> E.164 (+20100...)
│   └── errorHandler.js             # Bilingual { error: { code, message_ar, message_en } }
└── features/
    ├── auth/                       # 3.1 Register, Verify OTP, Login, Forgot/Reset Password
    ├── family-linking/             # 3.1-3.2 Link Request, Approve/Decline, Elders List, Permissions
    ├── medical-card/               # 3.2 Get/Put Senior Medical Card
    ├── reminders/                  # 3.3 Reminders CRUD, Log-Dose (+stock & low-stock alert), Refill
    ├── hospitals-visits/           # 3.4 Nearby Hospitals, VisitPlan CRUD/Cancel + visit_plan_synced
    ├── emergency-sos/              # 3.5 Trigger SOS, 12s BullMQ Escalation, Patch Status, Contact Order
    ├── way-home-safe-zone/         # 3.6 Saved Home Address, Location Log, Way-Home Route
    ├── checkins-reports/           # 3.7 Daily Check-In, Weekly Report (+PDF), Notifications
    └── voice/                      # 5.2 Voice Interact, TTS, Voice Settings -> FastAPI + voice_interaction log
```

---

## 2. Tools & Stack

| Tool / Package | Role | Why We Chose It |
| :--- | :--- | :--- |
| **Node.js 26+ (ESM)** | Runtime | Native `fetch`, `--watch`, fast I/O, team already knows JS. |
| **Express (`express`)** | REST Framework | Minimal, fast, zero magic, huge ecosystem. |
| **Raw PostgreSQL (`pg`)** | Database Driver | **No ORM.** Full control over SQL, transactions (`BEGIN`/`COMMIT`), and `JSONB`/`TEXT[]`. |
| **Redis (`ioredis`)** | Cache & State | Stores 5-min SMS OTPs, 60s `X-Idempotency-Key` responses, and backs BullMQ. |
| **BullMQ (`bullmq`)** | Background Jobs | Survives Node restarts; runs exact **12s SOS escalation** steps & scheduled med pushes. |
| **Socket.io (`socket.io`)** | Real-Time Gateway | Matches Flutter `SocketService` (`['websocket', 'polling']`, rooms, `connection_ack`). |
| **Zod (`zod`)** | Validation | Replaces TypeScript compile-time safety at runtime on every route boundary. |
| **JWT + bcryptjs** | Auth | Stateless access/refresh tokens + password hashing. |
| **Multer (`multer`)** | File Upload | Handles `multipart/form-data` audio (`.m4a`/`.wav`) on `/api/voice/interact`. |

---

## 3. Design Patterns Applied (Problems & Solutions)

1. **Idempotency Key Pattern (`idempotency.js` + Redis):**
   - *Problem:* Elderly users with hand tremors or flaky 3G/4G connections may replay `POST /log-dose` or `POST /emergency/trigger`.
   - *Solution:* Cache successful `2xx` responses keyed by `(user_id, route, X-Idempotency-Key)` in Redis for `60s`. Replayed requests return the cached response without double-decrementing `remaining_pills` or firing duplicate SOS alerts.
2. **Delayed Job + Database State-Guard Pattern (BullMQ + `emergency_event.status`):**
   - *Problem:* `setTimeout` dies if Node restarts; `node-cron` drifts and duplicates across instances; elder cancellation (`cancelled_by_elder`) can race with escalation.
   - *Solution:* Separate `worker.js` runs BullMQ `12_000ms` delayed jobs persisted in Redis. Every worker step **re-queries PostgreSQL** (`WHERE event_id = $1 AND status = 'active'`) before notifying the next contact. Includes **overdue catch-up** if the server was down >36s.
3. **Unit of Work / Transaction Script (`withTransaction` in `pg`):**
   - *Problem:* Multi-table writes can leave partial state if a query fails mid-way.
   - *Solution:* Wrap multi-step mutations in `BEGIN ... COMMIT` transactions:
     - Approving `elder_caregiver_link` atomically inserts `emergency_contact` at `MAX(priority_order) + 1`.
     - `POST /log-dose` atomically updates `reminder`, adjusts `remaining_pills`, and inserts `low_stock` `notification` if `<= 5`.
4. **Adapter / Facade Pattern (`src/infra/*`):**
   - *Problem:* Vendor SDKs (Google Directions, FastAPI, SMS gateway, FCM) clutter business logic and break tests.
   - *Solution:* Wrap each external service in a single small module with a clean JS function signature (e.g., `getWalkingRoute(origin, dest)`).
5. **Policy / Consent Guard Middleware (`consent.js`):**
   - *Problem:* Caregivers must never read meds, SOS, or location if the elder didn't approve or revoked permission.
   - *Solution:* Reusable Express middleware checks `elder_caregiver_link` (`consent_status = 'approved'` + specific flag `share_meds` / `share_sos` / `share_location`) before any caregiver endpoint executes.
6. **Bilingual Error Envelope (`errorHandler.js`):**
   - *Problem:* Flutter expects consistent Arabic + English error messages for every `4xx`/`5xx`.
   - *Solution:* Throw `new AppError(status, code, messageAr, messageEn)` anywhere; centralized Express error middleware formats `{ error: { code, message_ar, message_en } }`.

---

## 4. Global HTTP & Security Rules (Flutter Contract)

- **Headers from Mobile:**
  - `Authorization: Bearer <access_token>`
  - `Accept-Language: ar` (or `en`)
  - `X-Idempotency-Key: <uuid-v4>` (on `POST /log-dose`, `/emergency/trigger`, `/reminders`)
- **Phone Normalization:** Convert Arabic-Indic digits (`٠١٢٣٤٥٦٧٨٩`) → Western → canonical E.164 (`+201001234567`). Accept local `01XXXXXXXXX` on lookup.
- **Standard Error Envelope (`4xx` / `5xx`):**
  ```json
  {
    "error": {
      "code": "INVALID_OTP",
      "message_ar": "رمز التحقق غير صحيح أو منتهي الصلاحية",
      "message_en": "Verification code is invalid or expired"
    }
  }
  ```

---

## 5. Complete REST & Socket.io Contract Reference

### 5.1 Auth & Family Linking
- `POST /api/auth/register` — `{ name, phone, password, role: "elder"|"family" }` → creates unverified user, sends 6-digit SMS OTP (`TTL=300s`, resend cooldown `45s`), returns `{ user_id, phone_masked, otp_expires_in_seconds: 300 }`.
- `POST /api/auth/verify-otp` — `{ phone, code, purpose: "register"|"password_reset" }` → returns `{ access_token, refresh_token, user_id, role, name, phone, home_address, pairing_code }`.
- `POST /api/auth/login` — `{ phone, password, role }` → returns JWTs + user profile.
- `POST /api/auth/forgot-password` & `POST /api/auth/reset-password` — OTP-based reset.
- `POST /api/family/link-request` — `{ elder_code_or_phone, caregiver_name, relation, phone }` → looks up elder by 6-digit `pairing_code` (`482910`) or `phone`, inserts `pending` row in `elder_caregiver_link`.
- `PATCH /api/family/link-request/:requestId` — `{ status: "approved"|"declined" }`. **Rule:** If `approved`, atomically activate link **and** insert caregiver into `emergency_contact` at next `priority_order`.

### 5.2 Linked Elders, Medical Card & Permissions
- `GET /api/family/elders` — returns linked elders for caregiver switcher.
- `GET /api/elders/:elderId/medical-card` & `PUT /api/elders/:elderId/medical-card` — `blood_type`, `allergies[]`, `chronic_conditions[]`, `doctor_name`, `doctor_specialty`, `doctor_phone`, `emergency_notes`, `updated_at`, `updated_by_name`.
- `GET /api/family/permissions` & `PUT /api/family/permissions` — `share_missed_meds`, `share_sos_alerts`, `share_location`, `caregiver_med_notifs`, `caregiver_daily_summary`.

### 5.3 Medications, Dose Logging & Stock
- `GET /api/reminders?elder_id=&date=` — returns `reminders[]`.
- `POST /api/reminders`, `PATCH /api/reminders/:reminderId`, `DELETE /api/reminders/:reminderId` — emits Socket.io `reminder_synced`.
- `POST /api/reminders/:reminderId/log-dose` — `{ reminder_id, elder_id, title, status, logged_by, logged_by_name, logged_at, notify_family }`.
  - **Side Effects:** `pending → completed` decrements `remaining_pills` by 1 (`completed → pending` increments by 1). If `remaining_pills <= 5`, insert `low_stock` `notification` + emit `low_stock_alert` & `reminder_synced`.
- `PATCH /api/reminders/:reminderId/refill` — `{ remaining_pills }` + emit `reminder_synced`.

### 5.4 Private Saved Hospitals & Visit Plans
- `GET /api/hospitals/saved?user_id=&lat=&lng=&specialty=&q=` — returns private caregiver-saved `saved_hospital` rows for `user_id` with `latitude`, `longitude`, `distance_km`, `estimated_minutes`, `distance_label_ar`, `specialties[]`, `phone`.
- `POST /api/hospitals`, `PUT /api/hospitals/:hospitalId`, `DELETE /api/hospitals/:hospitalId` — Caregiver Mobile JWT only (`403` for Web Portal/Admin); emits `saved_hospitals_synced`.
- `GET /api/appointments?elder_id=` — returns `upcoming` and `past` `visit_plan` rows.
- `POST /api/appointments`, `PATCH /api/appointments/:id`, `PATCH /api/appointments/:id/cancel` — emits Socket.io `visit_plan_synced`.

### 5.5 Emergency SOS & Priority Escalation
- `POST /api/emergency/trigger` — `{ user_id, lat, lng, address, triggered_at }` → returns `201 { event_id, status: "active", active_priority_order: 1 }`.
  - **Engine:** Immediately notify Priority #1 via Socket.io (`alert_triggered`) + critical FCM/APNs push, log `emergency_action` (`priority_step: 1`), and enqueue BullMQ `12_000ms` delayed job for Priority #2 → #3 → `all_contacts_exhausted` (UI highlights `123`).
- `PATCH /api/emergency/:eventId` — `{ status: "cancelled_by_elder"|"acknowledged"|"resolved", responder_name, responder_lat, responder_lng, resolved_at }`. Immediately halts escalation; emits `emergency_acknowledged` when acknowledged.
- `PUT /api/elders/:elderId/emergency-contacts/order` — `{ ordered_contact_ids: [...] }`.
- `DELETE /api/elders/:elderId/emergency-contacts/:contactId` — **Rule:** Return `409 Conflict` if deleting would leave `0` active emergency contacts.

### 5.6 Saved Home Address, Foreground Location & Way Home
- `GET /api/elders/:elderId/home-address` & `PUT /api/elders/:elderId/home-address` — `home_address`, `home_latitude`, `home_longitude` (foreground-only; zero background geofencing).
- Home-address writes: an elder can update only their own address; an approved Family Mobile caregiver can update a linked elder only with `share_location` consent. Family Web receives `403 WEB_PORTAL_READ_ONLY`; unlinked or unapproved caregivers cannot update it.
- `POST /api/locations/log` — `{ user_id, lat, lng, context }` (foreground-only: `hospital_search`, `way_home`, `sos`).
- `GET /api/way-home/route?origin_lat=&origin_lng=&dest_lat=&dest_lng=&mode=walking` — server-side Google Directions API (`language=ar`) returning `{ distance_meters, duration_minutes, polyline[], steps[] }`.

> **Implementation status (DEMO-3, Revision 6).** Features live under `src/features/<feature>/`. Caregiver writes of DEMO-3 routes require a mobile client: login accepts `client_type` (`mobile`/`web`, default `mobile`; legacy tokens count as mobile; self-declared, not device proof) and a `web` family token gets 403 `WEB_PORTAL_READ_ONLY`. Not yet gated (DEMO-2/DEMO-4): `POST /api/family/link-request`, `PUT /api/family/permissions`, `PATCH /api/emergency/:eventId`, emergency-contact POST / PUT order / DELETE. `Idempotency-Key` is optional and applies to POST creation routes only. Home address: `GET` returns `{ home }`; `PUT` is elder-own or approved Family Mobile with `share_location` consent, and is partial. Caregiver notifications: elder-wide rows plus their own; `read-all` marks only their own. Hospital phones use stricter Egyptian validation. Medical-card PUT is implemented (explicit `null` rejected). The weekly PDF embeds Noto Naskh Arabic (SIL OFL) for Arabic names; mixed Arabic/Latin names are not bidi-reordered.

### 5.7 Check-Ins, Weekly Report & Notifications
- `POST /api/checkins` — `{ user_id, mood, took_medicines, drank_water, moved_today, created_at }` → emits `elder_status_update`.
- `GET /api/elders/:elderId/weekly-report` & `GET /api/elders/:elderId/weekly-report/pdf` — 7-day adherence %, delta vs last week, daily breakdown, hydration avg, active days.
- `GET /api/notifications?elder_id=&category=all|meds|sos|daily` & `PATCH /api/notifications/read-all`.
- **Caregiver check-ins and read-all:** `POST /api/checkins` still returns `403 CAREGIVER_CHECKIN_NOT_PERMITTED` for caregiver (`family`) tokens; an elder submits their own check-in. `PATCH /api/notifications/read-all` works for both roles: an approved caregiver with `read_only` consent on a mobile client marks only the notifications addressed to them, and an elder marks only elder-wide notifications (`caregiver_id IS NULL`). A `web` caregiver token receives `403 WEB_PORTAL_READ_ONLY`. `GET /api/notifications` returns elder-wide rows plus, for a caregiver, the rows addressed to that caregiver.

### 5.8 AI Voice Bridge & Medicine Box Scanner
- `POST /api/voice/interact`: Accepts `application/json` or `multipart/form-data` (`audio_file`). Forwards `elder_context` to FastAPI `POST /ai/process-voice`, logs `voice_interaction` in PostgreSQL, enforces deterministic backend side effects, and returns `AiVoiceApiResponse` (`transcript`, `intent`, `entities`, `client_action`, `response_text`, `dose_logged`, `next_dose_time`, `audio_url: null`).
- `POST /api/voice/tts` & `GET / PUT /api/me/voice-settings`: Proxies `POST /ai/tts` (`audio/wav`) and manages `voice_persona` (`warm | clear | family`) + `speech_rate`.
- `POST /api/reminders/scan-box`: Accepts `multipart/form-data` (`image` <= 4 MB in RAM only), forwards to FastAPI `POST /ai/scan-medication`, discards image immediately. Configure `AI_SERVICE_URL` as the AI service URL and use the existing `SERVICE_KEY` in the `X-Service-Key` header; both are required to forward scans (otherwise `503 AI_SERVICE_NOT_CONFIGURED`). There is no separate `AI_SERVICE_KEY`.
- **All 10 Intents Required:** `EMERGENCY` (`<800ms` fast-path), `LOG_DOSE`, `CREATE_REMINDER`, `CHECK_REMINDERS`, `CHECK_APPOINTMENTS`, `SYMPTOM_GUIDANCE`, `FIND_HOSPITAL`, `WAY_HOME`, `CALL_FAMILY`, `GENERAL_QUESTION`.

### 5.9 Socket.io Server → Client Events
- `connection_ack` → `{ user_id, room, connected_at }`
- `alert_triggered` → `{ alert_id, elder_id, alert_type, severity: "critical", timestamp }`
- `emergency_acknowledged` → `{ event_id, responder_name, acknowledged_at }`
- `reminder_synced` → full `ReminderEntity` JSON
- `visit_plan_synced` → full `VisitPlanEntity` JSON
- `elder_status_update` → `{ elder_id, status, mood, updated_at }`

---

## 6. Complete Backend Task List (By Phase & Feature Slice)

### Phase 0: Database & Core Infrastructure
- [ ] **Project Setup:** Initialize `package.json` (`"type": "module"`), `.env.example`, `.gitignore`, Express `src/app.js`, and `src/server.js`.
- [ ] **Database (Raw PostgreSQL `pg`):**
  - [ ] Write `db/migrations/001_init.sql` (all 19 BCNF normalized tables + Figma v4 columns + indexes).
  - [ ] Build `src/infra/db/pool.js` (`pg.Pool`, `query()`, `withTransaction()`) and `src/infra/db/migrate.js`.
  - [ ] Write a seed script for demo/test data (`Al-Hagah Nadia Saeed` / `elder_nadia`, `فاطمة`, `طارق`, `منى`, `مستشفى الأمل`).
- [ ] **Redis & BullMQ:** Build `src/infra/redis/client.js` (`ioredis` with `maxRetriesPerRequest: null`) and `src/infra/jobs/sosQueue.js`.
- [ ] **Shared Middlewares (`src/middleware/`):**
  - [ ] `auth.js` (JWT verification & role check).
  - [ ] `consent.js` (checks `elder_caregiver_link` permissions: `share_meds`, `share_sos`, `share_location`).
  - [ ] `idempotency.js` (deduplicates `X-Idempotency-Key` in Redis for 60s).
  - [ ] `normalizePhone.js` (Arabic-Indic `٠١٠٠` → Western → canonical E.164 `+20100...`).
  - [ ] `errorHandler.js` (bilingual `{ error: { code, message_ar, message_en } }`).
- [ ] **Real-Time Socket.io Gateway (`src/infra/socket/gateway.js`):**
  - [ ] JWT handshake auth, auto-join `elder:<id>` / `caregiver:<id>` rooms, emit `connection_ack`, and `emitToElderRoom()` helper.

### Phase 1: Auth, Family Linking, Medical Card & Permissions
- [ ] **SMS OTP Adapter (`infra/notifications/sms.js`):** Send 6-digit OTP, store in Redis (`TTL=300s`, `45s` resend cooldown).
- [ ] **Auth Slice (`features/auth/`):**
  - [ ] `POST /api/auth/register` (create unverified user + unique 6-digit numeric `pairing_code` (e.g. `482910`) for elders + send OTP).
  - [ ] `POST /api/auth/verify-otp` (verify 6-digit code, mark `is_verified = true`, return access & refresh JWTs).
  - [ ] `POST /api/auth/login`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`.
- [ ] **Family Linking Slice (`features/family-linking/`):**
  - [ ] `POST /api/family/link-request` (lookup elder by `pairing_code` or normalized `phone`).
  - [ ] `PATCH /api/family/link-request/:requestId` (atomic transaction: approve link + insert `emergency_contact` at next `priority_order`).
  - [ ] `GET /api/family/elders` & `GET / PUT /api/family/permissions`.
- [ ] **Medical Card Slice (`features/medical-card/`):**
  - [ ] `GET / PUT /api/elders/:elderId/medical-card` (`blood_type`, `allergies`, `chronic_conditions`, doctor info, audit fields).

### Phase 2: Medications, Check-Ins, Weekly Reports & Notifications
- [ ] **Reminders Slice (`features/reminders/`):**
  - [ ] `GET /api/reminders?elder_id=&date=`, `POST /api/reminders`, `PATCH /api/reminders/:id`, `DELETE /api/reminders/:id` (+ Socket `reminder_synced`).
  - [ ] `POST /api/reminders/:id/log-dose` (atomic transaction: update status, decrement/increment `remaining_pills`, create `low_stock` notification if `<= 5`, emit `reminder_synced` + `low_stock_alert`).
  - [ ] `PATCH /api/reminders/:id/refill` (+ Socket `reminder_synced`).
- [ ] **Check-Ins & Reports Slice (`features/checkins-reports/`):**
  - [ ] `POST /api/checkins` (+ Socket `elder_status_update`).
  - [ ] `GET /api/elders/:elderId/weekly-report` (7-day SQL aggregation) & `GET /api/elders/:elderId/weekly-report/pdf`.
  - [ ] `GET /api/notifications?elder_id=&category=` & `PATCH /api/notifications/read-all`.

### Phase 3: Emergency SOS, Hospitals/Visits, Way Home & AI Voice Bridge
- [ ] **Emergency SOS Slice (`features/emergency-sos/`) + `src/worker.js`:**
  - [ ] `infra/notifications/fcm.js` (critical FCM/APNs push payloads for SOS & med reminders).
  - [ ] `src/worker.js` (BullMQ 12s escalation worker `1 → 2 → 3 → all_contacts_exhausted` with DB `status === 'active'` guard & overdue catch-up).
  - [ ] `POST /api/emergency/trigger` (notify Priority #1 at `0s` via Socket `alert_triggered` + FCM, log `emergency_action`, enqueue step 2 at `12s`).
  - [ ] `PATCH /api/emergency/:eventId` (`cancelled_by_elder` / `acknowledged` / `resolved` + Socket `emergency_acknowledged`).
  - [ ] `PUT /api/elders/:elderId/emergency-contacts/order` & `DELETE` (`409 Conflict` guard if last contact).
- [ ] **Hospitals & Visits Slice (`features/hospitals-visits/`):**
  - [ ] `GET /api/hospitals/saved` & `POST / PUT / DELETE /api/hospitals` (private per elder, caregiver-only writes + `saved_hospitals_synced`).
  - [ ] `GET /api/appointments`, `POST / PATCH / cancel /api/appointments` (+ Socket `visit_plan_synced`).
- [ ] **Way Home & Saved Home Slice (`features/way-home-safe-zone/`):**
  - [ ] `features/way-home/way-home-maps.js` (server-side Google Directions API `language=ar` walking/driving + polyline).
  - [ ] `GET / PUT /api/elders/:elderId/home-address`, `POST /api/locations/log`, `GET /api/way-home/route`.
- [ ] **AI Voice Bridge & Scanner Slice (`features/voice/` + `features/reminders/`):**
  - [ ] `infra/ai/fastApiClient.js` (`POST /ai/process-voice`, `POST /ai/tts`, `POST /ai/scan-medication`).
  - [ ] `POST /api/voice/interact` (log `voice_interaction`, run deterministic side effects for `CREATE_REMINDER` / `LOG_DOSE`, return `AiVoiceApiResponse` for all 10 intents including `SYMPTOM_GUIDANCE`), `POST /api/voice/tts`, `GET / PUT /api/me/voice-settings`, and `POST /api/reminders/scan-box`.

---

## 7. Pre-Launch End-to-End Smoke Test Checklist

- [ ] **Phone Auth & OTP:** Register `01001234567` → OTP arrives → `verify-otp` returns JWT + `pairing_code`.
- [ ] **Family Link:** Caregiver submits `482910` → Elder approves → Caregiver appears in `emergency_contact`.
- [ ] **Dose Sync & Low Stock:** Elder logs dose → Caregiver receives `reminder_synced` in `<500ms` and `remaining_pills` decrements.
- [ ] **Visit Plan Sync:** Caregiver creates visit → Elder sees `visit_plan_synced` live with hospital pin.
- [ ] **SOS Escalation Loop:** Elder triggers SOS → Priority #1 receives `alert_triggered` at `0s` → no answer → Priority #2 receives at `12s` → acknowledges → Elder sees `emergency_acknowledged`.
- [ ] **AI Voice Loop:** Arabic query returns `AiVoiceApiResponse` in `<2.0s` (`<800ms` for `EMERGENCY`).
