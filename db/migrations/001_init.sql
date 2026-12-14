CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS elder_user (
  user_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone                 VARCHAR(20) UNIQUE NOT NULL,
  pairing_code          CHAR(6) UNIQUE NOT NULL,
  email                 VARCHAR(120) UNIQUE,
  name                  VARCHAR(100) NOT NULL,
  age                   INT CHECK (age IS NULL OR (age >= 0 AND age <= 150)),
  password_hash         VARCHAR(255) NOT NULL,
  home_address          VARCHAR(255),
  home_latitude         DOUBLE PRECISION,
  home_longitude        DOUBLE PRECISION,
  blood_type            VARCHAR(5),
  accessibility_profile VARCHAR(40),
  emergency_notes       TEXT,
  medical_updated_at    TIMESTAMPTZ,
  medical_updated_by    VARCHAR(100),
  water_goal_cups       INT NOT NULL DEFAULT 8 CHECK (water_goal_cups BETWEEN 1 AND 20),
  walking_goal_minutes  INT NOT NULL DEFAULT 20 CHECK (walking_goal_minutes BETWEEN 0 AND 180),
  voice_persona         VARCHAR(40) NOT NULL DEFAULT 'warm'
                        CHECK (voice_persona IN ('warm', 'clear', 'family')),
  speech_speed          VARCHAR(40) NOT NULL DEFAULT '1.0'
                        CHECK (speech_speed IN ('0.85', '1.0', '1.15')),
  fcm_token             VARCHAR(255),
  is_verified           BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS caregiver (
  caregiver_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name         VARCHAR(100) NOT NULL,
  phone        VARCHAR(20) UNIQUE NOT NULL,
  email        VARCHAR(120) UNIQUE,
  fcm_token    VARCHAR(255),
  is_verified  BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS caregiver_account (
  account_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caregiver_id   UUID UNIQUE NOT NULL REFERENCES caregiver(caregiver_id) ON DELETE CASCADE,
  password_hash  VARCHAR(255) NOT NULL,
  oauth_provider VARCHAR(30),
  last_login_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS admin_user (
  admin_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            VARCHAR(100) NOT NULL,
  email           VARCHAR(120) UNIQUE NOT NULL,
  password_hash   VARCHAR(255) NOT NULL,
  role            VARCHAR(30) NOT NULL DEFAULT 'system_admin' CHECK (role = 'system_admin'),
  hospital_access VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (hospital_access = 'NONE'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS elder_allergy (
  allergy_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  allergy_name VARCHAR(100) NOT NULL,
  severity     VARCHAR(10) NOT NULL CHECK (severity IN ('high', 'mod', 'low')),
  UNIQUE (user_id, allergy_name)
);

CREATE TABLE IF NOT EXISTS elder_chronic_condition (
  condition_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  condition_name VARCHAR(120) NOT NULL,
  UNIQUE (user_id, condition_name)
);

CREATE TABLE IF NOT EXISTS treating_doctor (
  doctor_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  created_by_caregiver_id UUID NOT NULL REFERENCES caregiver(caregiver_id) ON DELETE RESTRICT,
  doctor_name             VARCHAR(100) NOT NULL,
  doctor_specialty        VARCHAR(150) NOT NULL,
  doctor_phone            VARCHAR(30) NOT NULL,
  is_primary              BOOLEAN NOT NULL DEFAULT false,
  UNIQUE (user_id, doctor_phone)
);

CREATE TABLE IF NOT EXISTS elder_caregiver_link (
  link_id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  caregiver_id            UUID NOT NULL REFERENCES caregiver(caregiver_id) ON DELETE CASCADE,
  relation_to_elder       VARCHAR(40) NOT NULL,
  consent_status          VARCHAR(20) NOT NULL DEFAULT 'pending'
                          CHECK (consent_status IN ('pending', 'approved', 'declined', 'revoked')),
  share_meds              BOOLEAN NOT NULL DEFAULT true,
  share_sos               BOOLEAN NOT NULL DEFAULT true,
  share_location          BOOLEAN NOT NULL DEFAULT false,
  caregiver_med_notifs    BOOLEAN NOT NULL DEFAULT true,
  caregiver_daily_summary BOOLEAN NOT NULL DEFAULT true,
  requested_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  consented_at            TIMESTAMPTZ,
  UNIQUE (user_id, caregiver_id)
);

CREATE TABLE IF NOT EXISTS emergency_contact (
  contact_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  caregiver_id         UUID REFERENCES caregiver(caregiver_id) ON DELETE SET NULL,
  priority_order       INT NOT NULL CHECK (priority_order BETWEEN 1 AND 3),
  name                 VARCHAR(100) NOT NULL,
  relation             VARCHAR(40) NOT NULL,
  phone                VARCHAR(20) NOT NULL,
  is_emergency_contact BOOLEAN NOT NULL DEFAULT true,
  UNIQUE (user_id, priority_order)
);

CREATE TABLE IF NOT EXISTS emergency_event (
  event_id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                       UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  acknowledged_by_caregiver_id  UUID REFERENCES caregiver(caregiver_id) ON DELETE SET NULL,
  trigger_source                VARCHAR(16) NOT NULL CHECK (trigger_source IN ('button', 'voice', 'text')),
  latitude                      DOUBLE PRECISION,
  longitude                     DOUBLE PRECISION,
  address                       VARCHAR(255),
  status                        VARCHAR(24) NOT NULL DEFAULT 'active'
                                CHECK (status IN ('active', 'acknowledged', 'resolved', 'cancelled_by_elder')),
  responded_by_name             VARCHAR(100),
  triggered_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_at               TIMESTAMPTZ,
  resolved_at                   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS emergency_action (
  action_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id      UUID NOT NULL REFERENCES emergency_event(event_id) ON DELETE CASCADE,
  contact_id    UUID NOT NULL REFERENCES emergency_contact(contact_id) ON DELETE RESTRICT,
  priority_step INT NOT NULL CHECK (priority_step BETWEEN 1 AND 3),
  action_type   VARCHAR(16) NOT NULL CHECK (action_type IN ('push', 'socket', 'dial')),
  status        VARCHAR(16) NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'no_answer', 'ack')),
  attempted_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS saved_hospital (
  hospital_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  created_by_caregiver_id UUID NOT NULL REFERENCES caregiver(caregiver_id) ON DELETE RESTRICT,
  name                    VARCHAR(150) NOT NULL,
  address                 VARCHAR(255) NOT NULL,
  phone                   VARCHAR(30) NOT NULL,
  latitude                DOUBLE PRECISION NOT NULL,
  longitude               DOUBLE PRECISION NOT NULL,
  is_24h_emergency        BOOLEAN NOT NULL DEFAULT false,
  notes                   TEXT,
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS hospital_specialty (
  hospital_id    UUID NOT NULL REFERENCES saved_hospital(hospital_id) ON DELETE CASCADE,
  specialty_name VARCHAR(80) NOT NULL,
  PRIMARY KEY (hospital_id, specialty_name)
);

CREATE TABLE IF NOT EXISTS visit_plan (
  appointment_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  hospital_id             UUID REFERENCES saved_hospital(hospital_id) ON DELETE SET NULL,
  created_by_caregiver_id UUID NOT NULL REFERENCES caregiver(caregiver_id) ON DELETE RESTRICT,
  doctor_name             VARCHAR(100) NOT NULL,
  department              VARCHAR(100),
  specialty               VARCHAR(80),
  scheduled_at            TIMESTAMPTZ NOT NULL,
  companion_name          VARCHAR(100),
  companion_relation      VARCHAR(40),
  companion_phone         VARCHAR(20),
  family_note             TEXT,
  reminder_enabled        BOOLEAN NOT NULL DEFAULT true,
  status                  VARCHAR(20) NOT NULL DEFAULT 'upcoming'
                          CHECK (status IN ('upcoming', 'completed', 'cancelled'))
);

CREATE TABLE IF NOT EXISTS reminder (
  reminder_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                 UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  created_by_caregiver_id UUID REFERENCES caregiver(caregiver_id) ON DELETE SET NULL,
  type                    VARCHAR(16) NOT NULL CHECK (type IN ('med', 'routine')),
  title                   VARCHAR(120) NOT NULL,
  dosage                  VARCHAR(80),
  instructions            VARCHAR(255),
  scheduled_time          TIME NOT NULL,
  repeat_pattern          VARCHAR(16) NOT NULL DEFAULT 'daily'
                          CHECK (repeat_pattern IN ('daily', 'alt', 'days', 'wk')),
  start_date              DATE NOT NULL DEFAULT CURRENT_DATE,
  duration_days           INT CHECK (duration_days IS NULL OR duration_days > 0),
  remaining_pills         INT CHECK (remaining_pills IS NULL OR remaining_pills >= 0),
  status                  VARCHAR(16) NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'completed', 'missed', 'skipped')),
  completed_at            TIMESTAMPTZ,
  logged_by               VARCHAR(16) CHECK (logged_by IS NULL OR logged_by IN ('elder', 'family')),
  logged_by_name          VARCHAR(100)
);

CREATE TABLE IF NOT EXISTS daily_checkin (
  checkin_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  mood            VARCHAR(16) NOT NULL CHECK (mood IN ('happy', 'fine', 'tired')),
  took_medicines  BOOLEAN NOT NULL DEFAULT false,
  water_cups      INT NOT NULL DEFAULT 0 CHECK (water_cups BETWEEN 0 AND 20),
  walking_minutes INT NOT NULL DEFAULT 0 CHECK (walking_minutes BETWEEN 0 AND 180),
  drank_water     BOOLEAN NOT NULL DEFAULT false,
  moved_today     BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification (
  notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  caregiver_id    UUID REFERENCES caregiver(caregiver_id) ON DELETE CASCADE,
  type            VARCHAR(16) NOT NULL CHECK (type IN ('med', 'stock', 'sos', 'day', 'reassure')),
  content         TEXT NOT NULL,
  target_screen   VARCHAR(60),
  reference_id    UUID,
  scheduled_time  TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  status          VARCHAR(16) NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read'))
);

CREATE TABLE IF NOT EXISTS voice_interaction (
  interaction_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  transcript      TEXT NOT NULL,
  detected_intent VARCHAR(32) NOT NULL CHECK (
                    detected_intent IN (
                      'EMERGENCY',
                      'LOG_DOSE',
                      'CREATE_REMINDER',
                      'CHECK_REMINDERS',
                      'CHECK_APPOINTMENTS',
                      'SYMPTOM_GUIDANCE',
                      'FIND_HOSPITAL',
                      'WAY_HOME',
                      'CALL_FAMILY',
                      'GENERAL_QUESTION'
                    )
                  ),
  entities_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_text   TEXT NOT NULL,
  voice_persona   VARCHAR(30) NOT NULL DEFAULT 'warm'
                  CHECK (voice_persona IN ('warm', 'clear', 'family')),
  timestamp       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS location_log (
  location_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES elder_user(user_id) ON DELETE CASCADE,
  latitude    DOUBLE PRECISION NOT NULL,
  longitude   DOUBLE PRECISION NOT NULL,
  context     VARCHAR(16) NOT NULL
              CHECK (context IN ('hosp', 'home', 'sos', 'way_home', 'nearby', 'safe_zone')),
  timestamp   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_elder_allergy_user ON elder_allergy (user_id);
CREATE INDEX IF NOT EXISTS idx_elder_condition_user ON elder_chronic_condition (user_id);
CREATE INDEX IF NOT EXISTS idx_treating_doctor_user ON treating_doctor (user_id);
CREATE INDEX IF NOT EXISTS idx_link_user ON elder_caregiver_link (user_id);
CREATE INDEX IF NOT EXISTS idx_link_caregiver ON elder_caregiver_link (caregiver_id);
CREATE INDEX IF NOT EXISTS idx_emergency_contact_user ON emergency_contact (user_id);
CREATE INDEX IF NOT EXISTS idx_emergency_event_user_status ON emergency_event (user_id, status);
CREATE INDEX IF NOT EXISTS idx_emergency_action_event ON emergency_action (event_id);
CREATE INDEX IF NOT EXISTS idx_saved_hospital_user ON saved_hospital (user_id);
CREATE INDEX IF NOT EXISTS idx_visit_plan_user_sched ON visit_plan (user_id, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_reminder_user_time ON reminder (user_id, scheduled_time);
CREATE INDEX IF NOT EXISTS idx_daily_checkin_user_created ON daily_checkin (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_user_status ON notification (user_id, status);
CREATE INDEX IF NOT EXISTS idx_notification_caregiver ON notification (caregiver_id);
CREATE INDEX IF NOT EXISTS idx_voice_interaction_user_ts ON voice_interaction (user_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_location_log_user_ts ON location_log (user_id, timestamp DESC);
