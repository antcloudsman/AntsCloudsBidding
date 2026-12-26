"""Regression tests for API changes made during the first development round."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench.api import create_app


class AuditFixAPITests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.app = create_app(Path(self.temp.name) / 'test.db', security=False)
        self.client = TestClient(self.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)

    def test_export_declares_count_and_truncation_and_limits_query(self):
        payload = {'title': '设备采购公告', 'url': 'https://example.org/export/1',
                   'published_at': '2026-12-01'}
        self.assertEqual(self.client.post('/api/projects', json=payload).status_code, 201)
        response = self.client.get('/api/export')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get('X-Export-Count'), '1')
        self.assertEqual(response.headers.get('X-Export-Truncated'), 'false')
        self.assertEqual(self.client.get('/api/export?q=' + 'a' * 301).status_code, 422)
        with patch.object(self.app.state.store, 'search',
                          return_value={'total': 10001, 'items': [{'title': 'A', 'url': '', 'published_at': ''}]}):
            truncated = self.client.get('/api/export')
        self.assertEqual(truncated.headers.get('X-Export-Count'), '1')
        self.assertEqual(truncated.headers.get('X-Export-Truncated'), 'true')

    def test_schedule_budget_roundtrip(self):
        body = {'enabled': False, 'continuous': False, 'interval_minutes': 60, 'pages_per_source': 3,
                'max_sources_per_round': 123, 'max_pages_per_round': 456}
        saved = self.client.put('/api/schedule', json=body)
        self.assertEqual(saved.status_code, 200, saved.text)
        current = self.client.get('/api/schedule').json()
        self.assertEqual(current['max_sources_per_round'], 123)
        self.assertEqual(current['max_pages_per_round'], 456)
        bad = self.client.put('/api/schedule', json=body | {'max_sources_per_round': 0})
        self.assertEqual(bad.status_code, 422)

    def test_project_revision_is_opaque_and_advances_on_write(self):
        created = self.client.post('/api/projects', json={
            'title': '设备采购公告', 'url': 'https://example.org/revision/1', 'published_at': '2026-12-01'})
        project = created.json()['project']
        self.assertEqual(project['edit_revision'], '1')
        updated = self.client.patch('/api/projects/' + project['id'], json={
            'title': '设备采购公告（修订）', 'expected_revision': project['edit_revision']})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()['project']['edit_revision'], '2')
        stale = self.client.patch('/api/projects/' + project['id'], json={
            'title': '设备采购公告（旧表单）', 'expected_revision': '0' * 64})
        self.assertEqual(stale.status_code, 409)


if __name__ == '__main__':
    unittest.main()
