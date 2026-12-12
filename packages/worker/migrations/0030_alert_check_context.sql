-- Pin each evaluation to the rule and UTC windows that actually ran, even after edits.
ALTER TABLE worker_alert_checks ADD COLUMN context TEXT;
