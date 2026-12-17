"""Additional fail-closed historical relationship checks for the rehearsal."""
def check(db):
    checks=[
        "SELECT n.id FROM branch_image_outbox n LEFT JOIN orders o ON o.id=n.order_id LEFT JOIN private_media p ON p.id=n.media_id LEFT JOIN images i ON i.id=p.image_id LEFT JOIN branches b ON b.id=n.branch_id LEFT JOIN users u ON u.id=n.actor_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>n.branch_id OR p.id IS NULL OR i.id IS NULL OR i.order_id<>n.order_id OR b.id IS NULL OR u.id IS NULL OR n.recipient NOT GLOB '254[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'",
        "SELECT s.order_id FROM branch_customer_settings s LEFT JOIN orders o ON o.id=s.order_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id",
        "SELECT s.id FROM branch_customer_consent_events s LEFT JOIN orders o ON o.id=s.order_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id",
        "SELECT s.id FROM branch_customer_notifications s LEFT JOIN orders o ON o.id=s.order_id LEFT JOIN customer_tracking_updates u ON u.id=s.update_id WHERE o.id IS NULL OR o.branch_id IS NULL OR o.branch_id<>s.branch_id OR u.id IS NULL OR u.order_id<>s.order_id",
        "SELECT s.forecast_id FROM branch_forecast_fingerprints s LEFT JOIN schedule_forecasts f ON f.id=s.forecast_id WHERE f.id IS NULL OR f.branch_id IS NULL OR f.branch_id<>s.branch_id",
        "SELECT s.id FROM unit_scans s LEFT JOIN unit_labels l ON l.id=s.scanned_label_id WHERE s.scanned_label_id IS NOT NULL AND (l.id IS NULL OR s.scanned_unit_id IS NULL OR l.tracked_unit_id<>s.scanned_unit_id)",
        "SELECT t.id FROM unit_rework_tasks t LEFT JOIN unit_quality_events e ON e.id=t.failure_event_id WHERE e.id IS NULL OR e.unit_id<>t.unit_id OR e.kind<>'fail'",
        "SELECT t.id FROM unit_rework_tasks t LEFT JOIN unit_quality_events e ON e.id=t.completion_event_id WHERE t.completion_event_id IS NOT NULL AND (e.id IS NULL OR e.unit_id<>t.unit_id OR e.kind<>'work_completed')",
        "SELECT l.id FROM machine_load_units l LEFT JOIN unit_rework_tasks t ON t.id=l.rework_task_id WHERE l.rework_task_id IS NOT NULL AND (t.id IS NULL OR t.unit_id<>l.unit_id)",
        "SELECT u.id FROM customer_tracking_updates u LEFT JOIN logs l ON l.id=u.source_log_id WHERE u.source_log_id IS NOT NULL AND (l.id IS NULL OR l.order_id<>u.order_id)",
        "SELECT u.id FROM customer_tracking_updates u LEFT JOIN messages m ON m.id=u.message_id WHERE u.message_id IS NOT NULL AND (m.id IS NULL OR m.order_id<>u.order_id)",
        "SELECT u.id FROM customer_tracking_updates u LEFT JOIN schedule_forecast_orders f ON f.id=u.forecast_order_id WHERE u.forecast_order_id IS NOT NULL AND (f.id IS NULL OR f.order_id<>u.order_id)",
    ]
    if any(db.execute(sql+' LIMIT 1').fetchone() for sql in checks):
        raise ValueError('Historical or branch relation is inconsistent')
