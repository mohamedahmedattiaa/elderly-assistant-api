export const EVENTS = Object.freeze({
  CONNECTION_ACK: 'connection_ack',
  ALERT_TRIGGERED: 'alert_triggered',
  EMERGENCY_ACKNOWLEDGED: 'emergency_acknowledged',
  EMERGENCY_ESCALATED: 'emergency_escalated',
  EMERGENCY_CANCELLED: 'emergency_cancelled',
  EMERGENCY_RESOLVED: 'emergency_resolved',
  ALL_CONTACTS_EXHAUSTED: 'all_contacts_exhausted',
  REMINDER_SYNCED: 'reminder_synced',
  REMINDER_REMOVED: 'reminder_removed',
  LOW_STOCK_ALERT: 'low_stock_alert',
  VISIT_PLAN_SYNCED: 'visit_plan_synced',
  SAVED_HOSPITALS_SYNCED: 'saved_hospitals_synced',
  ELDER_STATUS_UPDATE: 'elder_status_update',
  LINK_REQUEST_CREATED: 'link_request_created',
  LINK_REQUEST_UPDATED: 'link_request_updated',
});

export const ALLOWED_EVENT_SET = new Set(Object.values(EVENTS));
