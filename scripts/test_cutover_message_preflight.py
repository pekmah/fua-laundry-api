import sqlite3
import unittest
from cutover_message_preflight import inspect_messages, TABLES


class MessagePreflightTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        for table in TABLES:
            self.db.execute(f'CREATE TABLE {table} (status TEXT)')

    def tearDown(self):
        self.db.close()

    def test_all_terminal_and_empty_are_resolved_but_not_authorized(self):
        self.db.executemany('INSERT INTO messages VALUES (?)', [('accepted',), ('failed',), ('canceled',)])
        result = inspect_messages(self.db)
        self.assertTrue(result['no_unresolved_database_statuses'])
        self.assertFalse(result['production_authorized'])
        self.assertTrue(result['requires_fenced_transaction'])

    def test_missing_table_fails_closed(self):
        self.db.execute('DROP TABLE branch_image_outbox')
        with self.assertRaises(sqlite3.OperationalError):
            inspect_messages(self.db)

    def test_every_unresolved_class_and_unexpected_fail_closed(self):
        for table in TABLES:
            for status in ('pending', 'sending', 'unknown', 'other', None):
                with self.subTest(table=table, status=status):
                    self.db.execute(f'INSERT INTO {table} VALUES (?)', (status,))
                    result = inspect_messages(self.db)
                    self.assertFalse(result['no_unresolved_database_statuses'])
                    self.assertEqual(result['status_counts'][table][status if status in ('pending', 'sending', 'unknown') else 'unexpected'], 1)
                    self.db.execute(f'DELETE FROM {table}')


if __name__ == '__main__':
    unittest.main()
