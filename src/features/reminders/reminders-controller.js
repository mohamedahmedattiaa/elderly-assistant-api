import {
  getReminders,
  addReminder,
  editReminder,
  removeReminder,
  logDose,
  refillMedication,
} from './reminders-service.js';

import { AppError } from '../../middleware/error-handler.js';
import { EVENTS } from '../../infra/events.js';

function appError(status, code, messageAr, messageEn) {
  return new AppError(status, code, messageAr, messageEn);
}

function getCairoDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

async function emitReminder(req, elderId, event, payload) {
  if (typeof req.emitReminderEvent === 'function') {
    await req.emitReminderEvent(elderId, event, payload);
  }
}

export async function getRemindersController(req, res, next) {
  try {
    const selectedDate = req.query.date || getCairoDate();
    const reminders = await getReminders(req.query.elder_id, selectedDate);

    return res.status(200).json({
      date: selectedDate,
      reminders,
    });
  } catch (error) {
    return next(error);
  }
}

export async function createReminderController(req, res, next) {
  try {
    const reminder = await addReminder({
      elderId: req.body.elder_id,
      caregiverId: req.user.user_id,
      type: req.body.type,
      title: req.body.title.trim(),
      dosage: req.body.dosage,
      instructions: req.body.instructions,
      scheduledTime: req.body.scheduled_time,
      repeatPattern: req.body.repeat_pattern ?? 'daily',
      startDate: req.body.start_date ?? null,
      durationDays: req.body.duration_days ?? null,
      remainingPills: req.body.remaining_pills ?? null,
    });

    await emitReminder(req, reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

    return res.status(201).json({
      message: 'Reminder created successfully',
      reminder,
    });
  } catch (error) {
    return next(error);
  }
}

export async function updateReminderController(req, res, next) {
  try {
    const reminder = await editReminder(req.params.reminderId, req.params.elderId, {
      title: req.body.title?.trim(),
      dosage: req.body.dosage,
      instructions: req.body.instructions,
      scheduledTime: req.body.scheduled_time,
      repeatPattern: req.body.repeat_pattern,
      durationDays: req.body.duration_days,
    });

    if (!reminder) {
      throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
    }

    await emitReminder(req, reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

    return res.json({ reminder });
  } catch (error) {
    return next(error);
  }
}

export async function deleteReminderController(req, res, next) {
  try {
    const deleted = await removeReminder(req.params.reminderId, req.params.elderId);

    if (!deleted) {
      throw appError(404, 'REMINDER_NOT_FOUND', 'التذكير غير موجود', 'Reminder not found');
    }

    await emitReminder(req, deleted.user_id, EVENTS.REMINDER_REMOVED, {
      reminder_id: deleted.reminder_id,
      elder_id: deleted.user_id,
    });

    return res.json({
      message: 'Reminder deleted successfully',
      reminder_id: deleted.reminder_id,
    });
  } catch (error) {
    return next(error);
  }
}

export async function logDoseController(req, res, next) {
  try {
    const requestedStatus = req.body.status || 'completed';

    if (!['pending', 'completed', 'skipped', 'missed'].includes(requestedStatus)) {
      throw appError(
        400,
        'INVALID_DOSE_STATUS',
        'حالة الجرعة غير صالحة',
        'Dose status must be pending, completed, skipped, or missed'
      );
    }

    const result = await logDose(
      req.params.reminderId,
      req.params.elderId,
      requestedStatus,
      req.user.user_id,
      req.user.role
    );

    await emitReminder(req, result.reminder.user_id, EVENTS.REMINDER_SYNCED, {
      reminder: result.reminder,
    });

    if (result.lowStock) {
      await emitReminder(req, result.reminder.user_id, EVENTS.LOW_STOCK_ALERT, {
        reminder_id: result.reminder.reminder_id,
        title: result.reminder.title,
        remaining_pills: result.reminder.remaining_pills,
      });
    }

    return res.json({
      message: 'Dose status updated successfully',
      reminder: result.reminder,
      low_stock: result.lowStock,
    });
  } catch (error) {
    return next(error);
  }
}

export async function refillReminderController(req, res, next) {
  try {
    const { remaining_pills: remainingPills } = req.body;

    if (!Number.isInteger(remainingPills) || remainingPills < 0) {
      throw appError(
        400,
        'INVALID_REMAINING_PILLS',
        'عدد الأقراص يجب أن يكون صفرًا أو أكثر',
        'remaining_pills must be a non-negative integer'
      );
    }

    const reminder = await refillMedication(
      req.params.reminderId,
      req.params.elderId,
      remainingPills
    );

    if (!reminder) {
      throw appError(
        404,
        'MEDICATION_REMINDER_NOT_FOUND',
        'تذكير الدواء غير موجود',
        'Medication reminder not found'
      );
    }

    await emitReminder(req, reminder.user_id, EVENTS.REMINDER_SYNCED, { reminder });

    return res.json({
      message: 'Medication refill updated successfully',
      reminder,
    });
  } catch (error) {
    return next(error);
  }
}
