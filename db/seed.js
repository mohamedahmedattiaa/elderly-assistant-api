import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { pool, withTransaction } from '../src/infra/db.js';

const __filename = fileURLToPath(import.meta.url);

export const SEED_IDS = Object.freeze({
  elderNadia: '10000000-0000-4000-8000-000000000001',
  caregiverFatima: '20000000-0000-4000-8000-000000000001',
  caregiverTarek: '20000000-0000-4000-8000-000000000002',
  caregiverMona: '20000000-0000-4000-8000-000000000003',
  adminSystem: '30000000-0000-4000-8000-000000000001',
  hospitalAgamiSpecialized: '40000000-0000-4000-8000-000000000001',
  hospitalElBitash: '40000000-0000-4000-8000-000000000002',
  hospitalHanoville: '40000000-0000-4000-8000-000000000003',
  reminderMorningBp: '50000000-0000-4000-8000-000000000001',
  reminderMetformin: '50000000-0000-4000-8000-000000000002',
  reminderVitaminD: '50000000-0000-4000-8000-000000000003',
  reminderEveningWalk: '50000000-0000-4000-8000-000000000004',
  visitCardiology: '60000000-0000-4000-8000-000000000001',
});

export async function seedDatabase(dbPool = pool) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run demo seed in production environment');
  }

  const passwordHash = await bcrypt.hash('Pass@1234', 10);

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO elder_user (
        user_id, phone, pairing_code, email, name, age, password_hash,
        home_address, home_latitude, home_longitude, blood_type,
        accessibility_profile, emergency_notes, medical_updated_at, medical_updated_by,
        water_goal_cups, walking_goal_minutes, voice_persona, speech_speed, is_verified
      ) VALUES (
        $1, '+201000000001', '482910', 'nadia.saeed@rafiq.demo', 'Al-Hagah Nadia Saeed', 69, $2,
        'Al-Agami, Alexandria, Egypt', 31.0956, 29.7604, 'O+',
        'large_text_voice', 'Severe Penicillin allergy. Keep blood pressure log handy.',
        now(), 'Fatima Saeed',
        8, 20, 'warm', '0.85', true
      ) ON CONFLICT (user_id) DO NOTHING`,
      [SEED_IDS.elderNadia, passwordHash]
    );

    const caregivers = [
      {
        id: SEED_IDS.caregiverFatima,
        name: 'Fatima Saeed',
        phone: '+201000000002',
        email: 'fatima.saeed@rafiq.demo',
        relation: 'Daughter',
        priority: 1,
      },
      {
        id: SEED_IDS.caregiverTarek,
        name: 'Tarek Saeed',
        phone: '+201000000003',
        email: 'tarek.saeed@rafiq.demo',
        relation: 'Son',
        priority: 2,
      },
      {
        id: SEED_IDS.caregiverMona,
        name: 'Mona Saeed',
        phone: '+201000000004',
        email: 'mona.saeed@rafiq.demo',
        relation: 'Daughter',
        priority: 3,
      },
    ];

    for (const cg of caregivers) {
      await client.query(
        `INSERT INTO caregiver (caregiver_id, name, phone, email, is_verified)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (caregiver_id) DO NOTHING`,
        [cg.id, cg.name, cg.phone, cg.email]
      );

      await client.query(
        `INSERT INTO caregiver_account (caregiver_id, password_hash)
         VALUES ($1, $2)
         ON CONFLICT (caregiver_id) DO NOTHING`,
        [cg.id, passwordHash]
      );

      await client.query(
        `INSERT INTO elder_caregiver_link (
          user_id, caregiver_id, relation_to_elder, consent_status,
          share_meds, share_sos, share_location,
          caregiver_med_notifs, caregiver_daily_summary, consented_at
        ) VALUES ($1, $2, $3, 'approved', true, true, true, true, true, now())
        ON CONFLICT (user_id, caregiver_id) DO NOTHING`,
        [SEED_IDS.elderNadia, cg.id, cg.relation]
      );

      await client.query(
        `INSERT INTO emergency_contact (
          user_id, caregiver_id, priority_order, name, relation, phone, is_emergency_contact
        )
        SELECT $1::uuid, $2::uuid, $3::int, $4::varchar, $5::varchar, $6::varchar, true
        WHERE NOT EXISTS (
          SELECT 1 FROM emergency_contact WHERE user_id = $1::uuid AND priority_order = $3::int
        )`,
        [SEED_IDS.elderNadia, cg.id, cg.priority, cg.name, cg.relation, cg.phone]
      );
    }

    await client.query(
      `INSERT INTO admin_user (admin_id, name, email, password_hash, role, hospital_access)
       VALUES ($1, 'Rafiq Admin', 'admin@rafiq.demo', $2, 'system_admin', 'NONE')
       ON CONFLICT (admin_id) DO NOTHING`,
      [SEED_IDS.adminSystem, passwordHash]
    );

    await client.query(
      `INSERT INTO elder_allergy (user_id, allergy_name, severity)
       VALUES ($1, 'Penicillin', 'high')
       ON CONFLICT (user_id, allergy_name) DO NOTHING`,
      [SEED_IDS.elderNadia]
    );

    for (const condition of ['Hypertension', 'Type 2 Diabetes']) {
      await client.query(
        `INSERT INTO elder_chronic_condition (user_id, condition_name)
         VALUES ($1, $2)
         ON CONFLICT (user_id, condition_name) DO NOTHING`,
        [SEED_IDS.elderNadia, condition]
      );
    }

    await client.query(
      `INSERT INTO treating_doctor (
        user_id, created_by_caregiver_id, doctor_name, doctor_specialty, doctor_phone, is_primary
      ) VALUES ($1, $2, 'Dr. Karim Mansour', 'Cardiology', '+201009998877', true)
      ON CONFLICT (user_id, doctor_phone) DO NOTHING`,
      [SEED_IDS.elderNadia, SEED_IDS.caregiverFatima]
    );

    const hospitals = [
      {
        id: SEED_IDS.hospitalAgamiSpecialized,
        name: 'Al-Agami Specialized Hospital',
        address: 'El-Bitash Main St, Al-Agami, Alexandria',
        phone: '+2034371001',
        lat: 31.1142,
        lng: 29.7865,
        is24h: true,
        notes: 'Nearest 24/7 emergency room to Nadia.',
        specialties: ['Emergency', 'Cardiology', 'Internal Medicine'],
      },
      {
        id: SEED_IDS.hospitalElBitash,
        name: 'El-Bitash Care Medical Center',
        address: 'El-Bitash Sq, Al-Agami, Alexandria',
        phone: '+2034372002',
        lat: 31.1181,
        lng: 29.7911,
        is24h: true,
        notes: 'Preferred lab and outpatient clinic.',
        specialties: ['Internal Medicine', 'Endocrinology'],
      },
      {
        id: SEED_IDS.hospitalHanoville,
        name: 'Al-Hanoville General Hospital',
        address: 'Al-Hanoville Main Rd, Al-Agami, Alexandria',
        phone: '+2034373003',
        lat: 31.1065,
        lng: 29.7722,
        is24h: false,
        notes: 'Cardiology follow-up clinic with Dr. Karim Mansour.',
        specialties: ['Cardiology', 'Ophthalmology'],
      },
    ];

    for (const h of hospitals) {
      await client.query(
        `INSERT INTO saved_hospital (
          hospital_id, user_id, created_by_caregiver_id, name, address, phone,
          latitude, longitude, is_24h_emergency, notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (hospital_id) DO NOTHING`,
        [
          h.id,
          SEED_IDS.elderNadia,
          SEED_IDS.caregiverFatima,
          h.name,
          h.address,
          h.phone,
          h.lat,
          h.lng,
          h.is24h,
          h.notes,
        ]
      );

      for (const spec of h.specialties) {
        await client.query(
          `INSERT INTO hospital_specialty (hospital_id, specialty_name)
           VALUES ($1, $2)
           ON CONFLICT (hospital_id, specialty_name) DO NOTHING`,
          [h.id, spec]
        );
      }
    }

    const reminders = [
      {
        id: SEED_IDS.reminderMorningBp,
        type: 'med',
        title: 'Concor 5mg (Blood Pressure)',
        dosage: '1 tablet',
        instructions: 'Take after breakfast with water',
        time: '08:00:00',
        pills: 18,
      },
      {
        id: SEED_IDS.reminderMetformin,
        type: 'med',
        title: 'Glucophage 500mg (Diabetes)',
        dosage: '1 tablet',
        instructions: 'Take with lunch',
        time: '14:00:00',
        pills: 4,
      },
      {
        id: SEED_IDS.reminderVitaminD,
        type: 'med',
        title: 'Vitamin D3 1000 IU',
        dosage: '1 capsule',
        instructions: 'Take with dinner',
        time: '20:00:00',
        pills: 25,
      },
      {
        id: SEED_IDS.reminderEveningWalk,
        type: 'routine',
        title: 'Light Evening Walk',
        dosage: '20 minutes',
        instructions: 'Short walk near home before sunset',
        time: '17:30:00',
        pills: null,
      },
    ];

    for (const r of reminders) {
      await client.query(
        `INSERT INTO reminder (
          reminder_id, user_id, created_by_caregiver_id, type, title,
          dosage, instructions, scheduled_time, repeat_pattern, remaining_pills, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'daily', $9, 'pending')
        ON CONFLICT (reminder_id) DO NOTHING`,
        [
          r.id,
          SEED_IDS.elderNadia,
          SEED_IDS.caregiverFatima,
          r.type,
          r.title,
          r.dosage,
          r.instructions,
          r.time,
          r.pills,
        ]
      );
    }

    await client.query(
      `INSERT INTO visit_plan (
        appointment_id, user_id, hospital_id, created_by_caregiver_id,
        doctor_name, department, specialty, scheduled_at,
        companion_name, companion_relation, companion_phone, family_note,
        reminder_enabled, status
      ) VALUES (
        $1, $2, $3, $4,
        'Dr. Karim Mansour', 'Cardiology Clinic', 'Cardiology', now() + interval '3 days',
        'Fatima Saeed', 'Daughter', '+201000000002', 'Bring last week blood pressure chart.',
        true, 'upcoming'
      ) ON CONFLICT (appointment_id) DO NOTHING`,
      [
        SEED_IDS.visitCardiology,
        SEED_IDS.elderNadia,
        SEED_IDS.hospitalHanoville,
        SEED_IDS.caregiverFatima,
      ]
    );
  }, dbPool);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  try {
    await seedDatabase();
    console.log('[seed] Al-Hagah Nadia Saeed demo data is ready');
  } finally {
    await pool.end();
  }
}
