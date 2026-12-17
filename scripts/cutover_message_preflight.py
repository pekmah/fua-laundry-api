"""Fail-closed message inventory for cutover; never authorizes cutover or sends.

Call inside the same fenced database transaction as a future cutover. A result
from a snapshot alone cannot prove worker quiescence, provider outcomes,
absence of side effects, or overall cutover readiness. Terminal database statuses
do not establish delivery or reconcile prior provider activity.
"""

TABLES = ('messages', 'branch_image_outbox', 'branch_customer_notifications')
TERMINAL = frozenset(('accepted', 'failed', 'canceled'))
UNRESOLVED = frozenset(('pending', 'sending', 'unknown'))


def inspect_messages(db):
    result = {}
    ready = True
    for table in TABLES:
        counts = dict(db.execute(f'SELECT status, count(*) FROM {table} GROUP BY status').fetchall())
        unexpected = sum(count for status, count in counts.items() if status not in TERMINAL | UNRESOLVED)
        classes = {status: counts.get(status, 0) for status in sorted(TERMINAL | UNRESOLVED)}
        classes['unexpected'] = unexpected
        result[table] = classes
        if unexpected or any(classes[status] for status in UNRESOLVED):
            ready = False
    return {'no_unresolved_database_statuses': ready, 'status_counts': result,
            'production_authorized': False, 'requires_fenced_transaction': True}
