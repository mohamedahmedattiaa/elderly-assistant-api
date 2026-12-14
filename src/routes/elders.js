import express from 'express';
import PDFDocument from 'pdfkit';
import { PassThrough } from 'node:stream';
import { query, withTransaction } from '../infra/db.js';

const router = express.Router();

router.get('/:elderId/medical-card', async (req, res, next) => {
  try {
    const { elderId } = req.params;

    const elderResult = await query(
      `SELECT
         user_id,
         name,
         blood_type,
         emergency_notes,
         medical_updated_at,
         medical_updated_by
       FROM elder_user
       WHERE user_id = $1`,
      [elderId]
    );

    if (!elderResult.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    const allergies = await query(
      `SELECT allergy_id, allergy_name, severity
       FROM elder_allergy
       WHERE user_id = $1`,
      [elderId]
    );

    const conditions = await query(
      `SELECT condition_id, condition_name
       FROM elder_chronic_condition
       WHERE user_id = $1`,
      [elderId]
    );

    const doctors = await query(
      `SELECT doctor_id, doctor_name, doctor_specialty,
              doctor_phone, is_primary
       FROM treating_doctor
       WHERE user_id = $1`,
      [elderId]
    );

    return res.json({
      medical_card: {
        ...elderResult.rows[0],
        allergies: allergies.rows,
        chronic_conditions: conditions.rows,
        doctors: doctors.rows,
      },
    });
  } catch (error) {
    next(error);
  }
});
router.put('/:elderId/medical-card', async (req, res, next) => {
  try {
    const { elderId } = req.params;
    const {
      blood_type,
      emergency_notes,
      allergies = [],
      chronic_conditions = [],
    } = req.body;

    if (!Array.isArray(allergies) || !Array.isArray(chronic_conditions)) {
      return res.status(400).json({
        error: { code: 'INVALID_MEDICAL_CARD_DATA' },
      });
    }

    const medicalCard = await withTransaction(async (client) => {
      const elderResult = await client.query(
        `UPDATE elder_user
         SET blood_type = $1,
             emergency_notes = $2,
             medical_updated_at = NOW()
         WHERE user_id = $3
         RETURNING user_id, blood_type, emergency_notes,
                   medical_updated_at`,
        [blood_type ?? null, emergency_notes ?? null, elderId]
      );

      if (!elderResult.rowCount) {
        const error = new Error('Elder not found');
        error.status = 404;
        throw error;
      }

      await client.query(
        'DELETE FROM elder_allergy WHERE user_id = $1',
        [elderId]
      );

      for (const allergy of allergies) {
        await client.query(
          `INSERT INTO elder_allergy (user_id, allergy_name, severity)
           VALUES ($1, $2, $3)`,
          [elderId, allergy.allergy_name, allergy.severity]
        );
      }

      await client.query(
        'DELETE FROM elder_chronic_condition WHERE user_id = $1',
        [elderId]
      );

      for (const condition of chronic_conditions) {
        await client.query(
          `INSERT INTO elder_chronic_condition (user_id, condition_name)
           VALUES ($1, $2)`,
          [elderId, condition.condition_name]
        );
      }

      return elderResult.rows[0];
    });

    return res.json({
      message: 'Medical card updated successfully',
      medical_card: medicalCard,
    });
  } catch (error) {
    if (error.status === 404) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }
    next(error);
  }
});

router.get('/:elderId/home-address', async (req, res, next) => {
  try {
    const { elderId } = req.params;

    const result = await query(
      `SELECT user_id, home_address, home_latitude, home_longitude
       FROM elder_user
       WHERE user_id = $1`,
      [elderId]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    return res.json({
      home: result.rows[0],
    });
  } catch (error) {
    next(error);
  }
});

router.put('/:elderId/home-address', async (req, res, next) => {
  try {
    const { elderId } = req.params;
    const { home_address, home_latitude, home_longitude } = req.body;

    const result = await query(
      `UPDATE elder_user
       SET home_address = $1,
           home_latitude = $2,
           home_longitude = $3
       WHERE user_id = $4
       RETURNING user_id, home_address, home_latitude, home_longitude`,
      [
        home_address ?? null,
        home_latitude ?? null,
        home_longitude ?? null,
        elderId,
      ]
    );

    if (!result.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    return res.json({
      message: 'Home address updated successfully',
      home: result.rows[0],
    });
  } catch (error) {
    next(error);
  }
});

router.get('/:elderId/weekly-report', async (req, res, next) => {
  try {
    const { elderId } = req.params;

    const elder = await query(
      'SELECT user_id, name FROM elder_user WHERE user_id = $1',
      [elderId]
    );

    if (!elder.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    const [checkins, visits, reminders] = await Promise.all([
      query(
        `SELECT
           COUNT(*)::int AS total_checkins,
           COUNT(*) FILTER (WHERE mood = 'happy')::int AS happy_days,
           COUNT(*) FILTER (WHERE mood = 'fine')::int AS fine_days,
           COUNT(*) FILTER (WHERE mood = 'tired')::int AS tired_days,
           ROUND(AVG(water_cups), 1) AS average_water_cups,
           ROUND(AVG(walking_minutes), 1) AS average_walking_minutes,
           COUNT(*) FILTER (WHERE took_medicines = true)::int AS medicine_checkins
         FROM daily_checkin
         WHERE user_id = $1
           AND created_at >= NOW() - INTERVAL '7 days'`,
        [elderId]
      ),

      query(
        `SELECT appointment_id, doctor_name, department,
                specialty, scheduled_at, status
         FROM visit_plan
         WHERE user_id = $1
           AND scheduled_at >= NOW() - INTERVAL '7 days'
           AND scheduled_at <= NOW() + INTERVAL '7 days'
         ORDER BY scheduled_at`,
        [elderId]
      ),

      query(
        `SELECT reminder_id, title, dosage, scheduled_time,
                repeat_pattern, remaining_pills, status
         FROM reminder
         WHERE user_id = $1
           AND type = 'med'
         ORDER BY scheduled_time`,
        [elderId]
      ),
    ]);

    return res.json({
      weekly_report: {
        elder: elder.rows[0],
        period: 'last_7_days',
        generated_at: new Date().toISOString(),
        checkins: checkins.rows[0],
        visits: visits.rows,
        current_medications: reminders.rows,
      },
    });
  } catch (error) {
    next(error);
  }
});




router.get('/:elderId/weekly-report/pdf', async (req, res, next) => {
  try {
    const { elderId } = req.params;

    const elder = await query(
      'SELECT user_id, name FROM elder_user WHERE user_id = $1',
      [elderId]
    );

    if (!elder.rowCount) {
      return res.status(404).json({
        error: { code: 'ELDER_NOT_FOUND' },
      });
    }

    const [checkins, visits, reminders] = await Promise.all([
      query(
        `SELECT
           COUNT(*)::int AS total_checkins,
           COUNT(*) FILTER (WHERE mood = 'happy')::int AS happy_days,
           COUNT(*) FILTER (WHERE mood = 'fine')::int AS fine_days,
           COUNT(*) FILTER (WHERE mood = 'tired')::int AS tired_days,
           ROUND(AVG(water_cups), 1) AS average_water_cups,
           ROUND(AVG(walking_minutes), 1) AS average_walking_minutes,
           COUNT(*) FILTER (WHERE took_medicines = true)::int AS medicine_checkins
         FROM daily_checkin
         WHERE user_id = $1
           AND created_at >= NOW() - INTERVAL '7 days'`,
        [elderId]
      ),

      query(
        `SELECT doctor_name, department, specialty, scheduled_at, status
         FROM visit_plan
         WHERE user_id = $1
           AND scheduled_at >= NOW() - INTERVAL '7 days'
           AND scheduled_at <= NOW() + INTERVAL '7 days'
         ORDER BY scheduled_at`,
        [elderId]
      ),

      query(
        `SELECT title, dosage, scheduled_time, remaining_pills, status
         FROM reminder
         WHERE user_id = $1 AND type = 'med'
         ORDER BY scheduled_time`,
        [elderId]
      ),
    ]);

    const report = checkins.rows[0];

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="weekly-report-${elderId}.pdf"`
    );

    const doc = new PDFDocument({ margin: 50 });
    doc.pipe(res);

    doc.fontSize(20).text('Weekly Health Report', { align: 'center' });
    doc.moveDown();

    doc.fontSize(12).text(`Elder: ${elder.rows[0].name}`);
    doc.text(`Period: Last 7 days`);
    doc.text(`Generated: ${new Date().toLocaleString('en-GB', { timeZone: 'Africa/Cairo' })}`);
    doc.moveDown();

    doc.fontSize(16).text('Daily Check-ins');
    doc.fontSize(11);
    doc.text(`Total check-ins: ${report.total_checkins}`);
    doc.text(`Happy days: ${report.happy_days}`);
    doc.text(`Fine days: ${report.fine_days}`);
    doc.text(`Tired days: ${report.tired_days}`);
    doc.text(`Average water cups: ${report.average_water_cups ?? 'N/A'}`);
    doc.text(`Average walking minutes: ${report.average_walking_minutes ?? 'N/A'}`);
    doc.text(`Check-ins reporting medicine taken: ${report.medicine_checkins}`);
    doc.moveDown();

    doc.fontSize(16).text('Medical Visits (7 days before/after today)');
    doc.fontSize(11);

    if (visits.rows.length === 0) {
      doc.text('No visits found.');
    } else {
      for (const visit of visits.rows) {
        doc.text(
          `${visit.doctor_name} | ${visit.department ?? 'N/A'} | ${new Date(visit.scheduled_at).toLocaleString('en-GB', { timeZone: 'Africa/Cairo' })} | ${visit.status}`
        );
      }
    }

    doc.moveDown();
    doc.fontSize(16).text('Current Medications');
    doc.fontSize(11);

    if (reminders.rows.length === 0) {
      doc.text('No medications found.');
    } else {
      for (const medication of reminders.rows) {
        doc.text(
          `${medication.title} | ${medication.dosage ?? 'N/A'} | ${medication.scheduled_time} | Pills left: ${medication.remaining_pills ?? 'N/A'} | ${medication.status}`
        );
      }
    }

    doc.end();
  } catch (error) {
    next(error);
  }
});

export default router;
