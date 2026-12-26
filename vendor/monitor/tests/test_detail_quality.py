"""Quality gate for generic bodies: shell/navigation pages must not become details."""
import unittest

from apps.workbench.bidmonitor_workbench.collectors.detail import extract_detail


class DetailFallbackQualityTests(unittest.TestCase):
    SHELL = (
        '<html><head><title>某市公共资源交易平台</title></head><body><div id="app">'
        "正在加载公告数据，请稍候。如果长时间未显示，请检查网络或刷新页面。本页面为单应用容器，"
        "当前接口未返回公告内容，请稍后重试或返回列表重新打开目标公告。当前位置：首页 交易信息 "
        "政府采购 结果公示 帮助中心 用户指南 联系我们 网站地图 主办单位 某市公共资源交易中心 "
        "版权所有 技术支持 某某科技发展有限公司 服务热线 000-0000000。</div></body></html>"
    )
    ARTICLE = (
        '<html><head><title>设备采购公告</title></head><body><div class="wrapper">'
        '<div class="content">一、项目基本情况：项目编号：TEST-2026-001。项目名称：某单位设备采购项目。'
        '预算金额：120万元。采购需求：采购一批实验室设备，具体参数详见采购文件。合同履行期限：合同签订后30日内交付。'
        '二、申请人的资格要求：满足政府采购法第二十二条规定，并具备相应行业资质。三、获取采购文件：时间2026年12月1日至2026年12月8日，'
        '地点为某市公共资源交易中心网站。四、提交投标文件截止时间及开标时间：2026年12月20日9时30分。'
        '五、公告期限：自本公告发布之日起5个工作日。六、其他补充事宜：无。七、凡对本次采购提出询问，请按公告中的联系方式联系采购人。</div>'
        '</div></body></html>'
    )

    def test_spa_loading_shell_is_rejected(self):
        with self.assertRaises(ValueError) as caught:
            extract_detail(self.SHELL, 'https://example.gov.cn/list')
        self.assertIn('未获取到可用公告正文', str(caught.exception))

    def test_real_plain_body_without_article_container_is_still_accepted(self):
        result = extract_detail(self.ARTICLE, 'https://example.gov.cn/notice/1')
        self.assertIn('项目编号：TEST-2026-001', result['content'])
        self.assertIn('TEST-2026-001', result.get('project_no', ''))
        self.assertEqual(result.get('budget'), '120 万元')

    def test_body_with_explicit_article_container_is_accepted(self):
        html = ('<html><body><nav>首页 政策 帮助 登录 注册</nav><article>'
                + '项目编号：ART-1。项目名称：设备采购。' + '采购内容与要求说明。' * 20
                + '</article><footer>版权所有 联系我们</footer></body></html>')
        result = extract_detail(html, 'https://example.gov.cn/notice/2')
        self.assertIn('ART-1', result['content'])
        self.assertNotIn('版权所有', result['content'])


if __name__ == '__main__':
    unittest.main()
