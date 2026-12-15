ALTER TABLE emergency_contact
  DROP CONSTRAINT IF EXISTS emergency_contact_user_id_priority_order_key;

ALTER TABLE emergency_contact
  ADD CONSTRAINT emergency_contact_user_id_priority_order_key
  UNIQUE (user_id, priority_order) DEFERRABLE INITIALLY DEFERRED;


