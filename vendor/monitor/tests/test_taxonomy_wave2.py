"""Wave2 regressions for notice taxonomy and the channel filter contract."""
import unittest

from apps.workbench.bidmonitor_workbench.collectors.channels import (
    channel_config_problem, validate_channel_config)
from apps.workbench.bidmonitor_workbench.storage.taxonomy import (
    RESULT_TYPES, classify_notice, is_result_notice)


class AcceptanceTaxonomyTests(unittest.TestCase):
    def test_acceptance_phrases_are_classified_and_excluded(self):
        for title in (
            '某医院设备采购项目验收报告',
            '某学校食堂改造项目验收公示',
            '某道路工程验收情况公示',
            '某信息化项目验收意见',
            '某单位物业服务项目履约验收公告',
            '某单位设备采购项目验收结果公告',
            '某工程验收',
            '某工程验收（第二次）',
        ):
            with self.subTest(title=title):
                self.assertEqual(classify_notice(title), '验收公告')
                self.assertTrue(is_result_notice(title, classify_notice(title)))

    def test_result_phrases_keep_their_specific_kind(self):
        cases = {
            '某实验室设备采购项目中标结果公告': '中标结果',
            '某医院耗材采购项目成交结果公示': '中标结果',
            '某学校家具采购中标（成交）结果公告': '中标结果',
            '某单位食材配送项目中标、成交结果公告': '中标结果',
            '某单位物业服务采购项目采购结果公告': '中标结果',
            '某单位厨房设备采购中标公告': '中标结果',
            '某单位印刷服务采购成交公告': '中标结果',
            '某项目定标结果公示': '中标结果',
            '某项目中标候选人公示': '中标候选',
            '某项目成交候选人公告': '中标候选',
            '某项目政府采购合同公告': '合同公告',
            '某项目采购合同签订公示': '合同公告',
            '某县鸭产业发展项目交易证明书': '中标结果',
        }
        for title, kind in cases.items():
            with self.subTest(title=title):
                self.assertEqual(classify_notice(title), kind)
                self.assertIn(kind, RESULT_TYPES)
                self.assertTrue(is_result_notice(title, kind))
                # A correction does not turn a result notice back into a discovery notice.
                corrected = title + '（更正）'
                self.assertEqual(classify_notice(corrected), '变更公告')
                self.assertTrue(is_result_notice(corrected, classify_notice(corrected)))

    def test_non_result_titles_mentioning_a_previous_winner_are_kept(self):
        for title, kind in (
            ('某项目原中标人违约重新招标公告', '招标公告'),
            ('关于原中标人放弃中标资格重新招标的公告', '招标公告'),
            ('某项目原成交供应商违约重新采购公告', '招标公告'),
            ('某单位设备采购项目验收标准编制服务采购公告', '招标公告'),
            ('某单位设备采购项目合同变更公告', '变更公告'),
            ('某单位设备采购项目更正公告', '变更公告'),
        ):
            with self.subTest(title=title):
                self.assertEqual(classify_notice(title), kind)
                self.assertFalse(is_result_notice(title, classify_notice(title)))
                self.assertNotIn(kind, RESULT_TYPES)

    def test_explicit_result_type_is_respected_even_for_a_generic_title(self):
        self.assertTrue(is_result_notice('某单位采购项目公告', '中标结果'))
        self.assertTrue(is_result_notice('某单位采购项目公告', '验收公告'))
        self.assertFalse(is_result_notice('某单位设备采购公告', '招标公告'))
        self.assertFalse(is_result_notice('某单位设备采购公告', ''))


class ChannelFilterContractTests(unittest.TestCase):
    def _channel(self, **filters):
        return {
            'id': 'gz-1',
            'url': 'https://example.com/list/',
            'list': {'row': 'ul.list > li', 'link': 'a[href]', 'date': 'span.date'},
            'pagination': {'mode': 'link', 'max_pages': 3},
            'filters': {'require_date': True, 'exclude_results': True, **filters},
        }

    def test_valid_discovery_configurations_are_still_accepted(self):
        valid = [
            self._channel(),
            self._channel(require_date=False),
            self._channel(exclude_results=True, notice_types=['招标公告', '采购意向', '变更公告']),
            {'list': {'row': 'ul > li', 'detail_pattern': r'^/notice/\d+\.html$'},
             'filters': {'exclude_patterns': ['说明'], 'title_include': ['采购']},
             'schedule': {'interval_minutes': 30}},
            {'list': {'row': 'ul > li'}, 'notice_types': ['询价公告', '竞争性磋商']},
        ]
        for config in valid:
            with self.subTest(config=config):
                self.assertEqual(channel_config_problem(config), '')
                self.assertTrue(validate_channel_config(config))

    def test_exclude_results_false_is_rejected_with_a_clear_reason(self):
        for filters in ({'exclude_results': False}, {'exclude_results': 0}, {'exclude_results': None}):
            config = self._channel() | {'filters': filters}
            with self.subTest(filters=filters):
                problem = channel_config_problem(config)
                self.assertIn('exclude_results', problem)
                self.assertIn('契约冲突', problem)
                with self.assertRaises(ValueError):
                    validate_channel_config(config)

    def test_result_notice_types_are_rejected_in_filters_or_channel(self):
        for kind in sorted(RESULT_TYPES):
            with self.subTest(kind=kind):
                in_filters = self._channel() | {
                    'filters': {'require_date': True, 'exclude_results': True, 'notice_types': [kind]}}
                problem = channel_config_problem(in_filters)
                self.assertIn(kind, problem)
                self.assertIn('契约冲突', problem)
                with self.assertRaises(ValueError):
                    validate_channel_config(in_filters)
                at_channel = {'list': {'row': 'ul > li'}, 'notice_types': ['招标公告', kind]}
                problem = channel_config_problem(at_channel)
                self.assertIn(kind, problem)
                with self.assertRaises(ValueError):
                    validate_channel_config(at_channel)

    def test_notice_types_must_be_a_list_of_known_discovery_kinds(self):
        for value in ('中标结果', 12, {'招标公告'}):
            config = {'list': {'row': 'ul > li'}, 'filters': {'notice_types': value}}
            with self.subTest(value=value):
                # Sets are accepted by the validator only when iterable content is valid;
                # scalars must never be split into characters.
                if isinstance(value, set):
                    self.assertTrue(validate_channel_config(config))
                else:
                    self.assertIn('notice_types', channel_config_problem(config))
                    with self.assertRaises(ValueError):
                        validate_channel_config(config)


if __name__ == '__main__':
    unittest.main()
