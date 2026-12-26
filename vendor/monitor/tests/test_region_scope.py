"""Guizhou-first collection scope and regional taxonomy tests."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.collectors.collection import (
    CollectionService, collection_region_scope, region_matches_source, select_region_sources,
)
from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore
from apps.workbench.bidmonitor_workbench.storage.taxonomy import classify_notice, is_result_notice


class RegionScopeTests(unittest.TestCase):
    def test_env_scope_default_empty_and_trimmed(self):
        self.assertEqual(collection_region_scope({}), '')
        self.assertEqual(collection_region_scope({'BIDMONITOR_COLLECT_REGION': ' 贵州 '}), '贵州')

    def test_region_match_uses_province_names_and_aliases(self):
        self.assertTrue(region_matches_source({'province': '贵州', 'name': '某省站'}, '贵州'))
        self.assertTrue(region_matches_source({'province': '待核实', 'name': '贵阳市公共资源交易中心'}, '贵州'))
        self.assertTrue(region_matches_source({'province': '待核实', 'name': '黔南州交易中心'}, '贵州'))
        self.assertFalse(region_matches_source({'province': '广东', 'name': '广东省政府采购网'}, '贵州'))
        self.assertFalse(region_matches_source({'province': '全国', 'name': '全国平台'}, '贵州'))

    def test_primary_only_selects_provincial_adapters_and_approved_sources(self):
        sources = [
            {'id': 'direct-trade-52', 'province': '贵州', 'name': '贵州公共资源交易', 'adapter': 'province_guizhou'},
            {'id': 'direct-gov-52', 'province': '贵州', 'name': '贵州政府采购网', 'adapter': 'province_zcy'},
            {'id': 'site-city', 'province': '贵州', 'name': '贵阳市公共资源交易中心', 'adapter': 'generic'},
            {'id': 'site-approved', 'province': '贵州', 'name': '贵州某大学', 'adapter': 'generic', 'auto_verified': 1},
            {'id': 'direct-trade-44', 'province': '广东', 'name': '广东公共资源交易', 'adapter': 'province_other'},
        ]
        picked = select_region_sources(sources, '贵州', primary_only=True)
        self.assertEqual([s['id'] for s in picked], ['direct-trade-52', 'direct-gov-52', 'site-approved'])
        all_matched = select_region_sources(sources, '贵州', primary_only=False)
        self.assertIn('site-city', [s['id'] for s in all_matched])
        self.assertNotIn('direct-trade-44', [s['id'] for s in all_matched])

    def test_guizhou_taxonomy_treats_certificate_and_acceptance_as_results(self):
        self.assertEqual(classify_notice('某县2026年鸭产业发展项目交易证明书'), '中标结果')
        self.assertTrue(is_result_notice('某工程验收', classify_notice('某工程验收')))
        self.assertEqual(classify_notice('某工程验收'), '验收公告')
        self.assertEqual(classify_notice('某单位设备采购公告'), '招标公告')

    def test_blocked_primary_source_stays_enabled_in_cooldown(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            source = {'id': 'direct-trade-52', 'name': '贵州公共资源交易', 'province': '贵州',
                      'adapter': 'province_guizhou', 'url': 'https://ggzy.guizhou.gov.cn/', 'kind': '公共资源'}
            def blocked(*args, **kwargs):
                raise FeedUnavailable('来源限制访问（HTTP 429）', 'blocked', 3600)
            with patch.dict(os.environ, {'BIDMONITOR_COLLECT_REGION': '贵州', 'BIDMONITOR_EGRESS_MODE': 'direct'}):
                service = CollectionService(store, runner=blocked, sources=[source])
                service._one(service.sources()[0], 1)
            with store.connection() as db:
                row = db.execute('SELECT enabled,status,retry_at FROM workbench_sources WHERE id=?', ('direct-trade-52',)).fetchone()
            self.assertEqual(row['enabled'], 1)
            self.assertEqual(row['status'], 'blocked')
            self.assertTrue(row['retry_at'])


if __name__ == '__main__':
    unittest.main()
