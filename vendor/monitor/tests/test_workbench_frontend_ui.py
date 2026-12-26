"""Static regression tests for the workbench M1/M2 frontend fixes.

These tests read the shipped assets, so they require neither a browser nor a
running backend. Runtime syntax is checked separately with ``node --check``.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / 'apps' / 'workbench' / 'bidmonitor_workbench' / 'web'
INDEX = (WEB / 'index.html').read_text(encoding='utf-8')
APP_JS = (WEB / 'assets' / 'app.js').read_text(encoding='utf-8')
APP_CSS = (WEB / 'assets' / 'app.css').read_text(encoding='utf-8')
ACCOUNT_CSS = (WEB / 'assets' / 'account.css').read_text(encoding='utf-8')
ALERTS_JS = (WEB / 'assets' / 'alerts.js').read_text(encoding='utf-8')
LOGIN_JS = (WEB / 'assets' / 'login.js').read_text(encoding='utf-8')


def luminance(color):
    value = color.lstrip('#')
    if len(value) == 3:
        value = ''.join(ch * 2 for ch in value)
    channels = [int(value[i:i + 2], 16) / 255 for i in (0, 2, 4)]

    def linear(channel):
        return channel / 12.92 if channel <= 0.03928 else ((channel + 0.055) / 1.055) ** 2.4

    red, green, blue = (linear(channel) for channel in channels)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def contrast(foreground, background):
    first, second = luminance(foreground), luminance(background)
    high, low = max(first, second), min(first, second)
    return (high + 0.05) / (low + 0.05)


def rule_declarations(css, selector):
    match = re.search(re.escape(selector) + r'\{([^{}]*)\}', css)
    if not match:
        raise AssertionError(f'selector not found: {selector}')
    return match.group(1)


def color_of(css, selector, prop='color'):
    body = rule_declarations(css, selector)
    match = re.search(r'(?<![-\w])' + re.escape(prop) + r':\s*(#[0-9a-fA-F]{3,6})', body)
    if not match:
        raise AssertionError(f'{prop} not found in {selector}')
    return match.group(1)


class DialogAccessibilityTests(unittest.TestCase):
    def test_dialogs_are_labelled_by_visible_heading_ids(self):
        for dialog_id in ('detailDialog', 'projectDialog', 'accountDialog'):
            dialog = re.search(r'<dialog[^>]*\bid="' + dialog_id + r'"[^>]*>', INDEX)
            self.assertIsNotNone(dialog, dialog_id)
            labelledby = re.search(r'aria-labelledby="([^"]+)"', dialog.group(0))
            self.assertIsNotNone(labelledby, f'{dialog_id} lacks aria-labelledby')
            heading_id = labelledby.group(1)
            self.assertRegex(INDEX, r'<h[1-6][^>]*\bid="' + re.escape(heading_id) + r'"[^>]*>[^<]+</h[1-6]>')

    def test_detail_tabs_have_tab_semantics_and_keyboard_support(self):
        for pattern in ('role="tablist"', 'role="tab"', 'role="tabpanel"', 'aria-selected=', 'aria-controls="detail-article"', 'aria-controls="detail-follow"', 'aria-labelledby="detailTabArticle"'):
            self.assertIn(pattern, APP_JS)
        self.assertIn("event.key === 'ArrowRight'", APP_JS)
        self.assertIn("event.key === 'ArrowLeft'", APP_JS)
        self.assertIn("event.key === 'Home'", APP_JS)
        self.assertIn("event.key === 'End'", APP_JS)
        self.assertIn('s.hidden = !active;', APP_JS)

    def test_dialogs_have_status_regions_and_toast_updates_them(self):
        for dialog_id in ('detailDialog', 'projectDialog', 'accountDialog'):
            region = re.search(r'<dialog[^>]*\bid="' + dialog_id + r'"[^>]*>(.*?)</dialog>', INDEX, re.S)
            self.assertIsNotNone(region, dialog_id)
            self.assertIn('dialog-status', region.group(1), dialog_id)
            self.assertIn('aria-live="polite"', region.group(1), dialog_id)
        self.assertIn("document.querySelector('dialog[open] .dialog-status')", APP_JS)

    def test_contrast_of_muted_and_small_text_meets_4_5(self):
        root = re.search(r':root\{([^}]*)\}', APP_CSS).group(1)
        tokens = dict(re.findall(r'--([\w-]+):(#[0-9a-fA-F]{3,6})', root))
        self.assertIn('muted', tokens)
        for background in ('#ffffff', '#f5f7fb', '#edf3ff', '#f6f8fc', '#fbfcfe'):
            self.assertGreaterEqual(contrast(tokens['muted'], background), 4.5,
                                    f'--muted on {background}')
        self.assertGreaterEqual(contrast(color_of(APP_CSS, '.stat-foot'), '#ffffff'), 4.5)
        self.assertGreaterEqual(contrast(color_of(APP_CSS, '.notice'), '#ffffff'), 4.5)
        self.assertGreaterEqual(contrast(color_of(APP_CSS, '.drawer-top'), '#ffffff'), 4.5)
        self.assertGreaterEqual(contrast(color_of(APP_CSS, '.detail-tabs button'), '#ffffff'), 4.5)
        self.assertGreaterEqual(contrast(color_of(APP_CSS, '.error-box'), '#ffffff'), 4.5)
        for selector in ('.tag', '.tag.green', '.tag.orange', '.tag.purple', '.tag.red'):
            foreground = color_of(APP_CSS, selector)
            background = color_of(APP_CSS, selector, 'background')
            self.assertGreaterEqual(contrast(foreground, background), 4.5, selector)
        # account.css login/deployment text colors
        self.assertGreaterEqual(contrast(color_of(ACCOUNT_CSS, '.login-card p'), '#ffffff'), 4.5)
        self.assertGreaterEqual(contrast(color_of(ACCOUNT_CSS, '.deployment-notice'), color_of(ACCOUNT_CSS, '.deployment-notice', 'background')), 4.5)


class ChannelFormTests(unittest.TestCase):
    def test_dirty_state_blocks_stale_dry_run_and_disables_publish(self):
        self.assertIn('channelDirty = false', APP_JS)
        self.assertIn('function markChannelDirty()', APP_JS)
        self.assertIn("setChannelStatus('有未保存修改，请先保存再试采');", APP_JS)
        self.assertIn("if (channelDirty || !activeChannel) {", APP_JS)
        self.assertIn("if (channelDirty || $('#channelSource').value !== sourceId) return;", APP_JS)
        self.assertIn("if (event.target?.id === 'channelSource') return;", APP_JS)
        self.assertIn("for (const type of ['input', 'change'])", APP_JS)
        self.assertIn('function clearChannelTrial()', APP_JS)
        self.assertIn("const trial = $('#channelTrialResult');", APP_JS)
        # Publish only becomes enabled after a dated dry-run.
        self.assertIn('setChannelPublishEnabled(!!report.dated);', APP_JS)

    def test_source_loading_uses_request_sequence_and_current_selection(self):
        self.assertIn('channelsRequestSeq = 0', APP_JS)
        self.assertIn('const seq = ++channelsRequestSeq;', APP_JS)
        self.assertIn("seq !== channelsRequestSeq || $('#channelSource').value !== sourceId", APP_JS)
        self.assertIn('async function loadChannels(sourceId)', APP_JS)
        self.assertIn('async function loadChannelSources(preferredId)', APP_JS)
        self.assertIn('select.value = wanted;', APP_JS)

    def test_template_and_custom_source_select_the_newly_created_source(self):
        self.assertIn('await loadChannelSources(created.source.id);', APP_JS)
        self.assertIn("$('#channelSource').value === created.source.id", APP_JS)
        self.assertIn('await loadChannelSources(created.id);', APP_JS)

    def test_source_change_resets_active_channel_form_and_publish(self):
        self.assertIn('''$('#channelSource')?.addEventListener('change', e => {
  const sourceId = e.currentTarget.value;
  activeChannel = null;
  channelDirty = false;
  resetChannelForm();''', APP_JS)

    def test_operator_only_sees_manageable_sources_with_owner_fallback(self):
        self.assertIn('function canManageSource(source)', APP_JS)
        self.assertIn("if (typeof source?.can_manage === 'boolean') return source.can_manage;", APP_JS)
        self.assertIn("source.owner_user_id === currentAccount?.id", APP_JS)
        self.assertIn('const usable = configSources.filter(canManageSource);', APP_JS)
        self.assertIn("['template', 'customer'].includes(source?.origin)", APP_JS)
        self.assertNotIn("s.origin !== 'platform'", APP_JS)


class MobileAndErrorHandlingTests(unittest.TestCase):
    def test_mobile_account_entry_is_not_inside_hidden_topbar(self):
        sidebar = re.search(r'<aside class="sidebar">(.*?)</aside>', INDEX, re.S).group(1)
        self.assertIn('class="mobile-account"', sidebar)
        self.assertIn('data-account-open', sidebar)
        self.assertIn('data-logout', sidebar)
        self.assertIn('data-account-name', sidebar)
        self.assertNotIn('id="accountButton"', sidebar)
        self.assertIn("$$('#accountButton, [data-account-open]')", APP_JS)
        self.assertIn("$$('#logoutButton, [data-logout]')", APP_JS)
        self.assertIn("$$('[data-account-name]')", APP_JS)
        self.assertIn('.mobile-account{display:none}', APP_CSS)
        media = APP_CSS[APP_CSS.rindex('@media(max-width:760px)'):]
        self.assertIn('.mobile-account{display:flex', media)
        self.assertIn('flex-wrap:wrap', media)

    def test_export_uses_fetch_blob_and_stays_on_page_on_errors(self):
        self.assertIn("fetch('/api/export?' + searchParams(false)", APP_JS)
        self.assertIn('response.blob()', APP_JS)
        self.assertIn("URL.createObjectURL(blob)", APP_JS)
        self.assertIn("response.headers.get('X-Export-Truncated')", APP_JS)
        self.assertIn('function exportDateError()', APP_JS)
        self.assertIn("if (from > to) return '开始日期不能晚于结束日期';", APP_JS)
        self.assertIn('if (!from || !to) return', APP_JS)
        self.assertIn('if (response.status === 401) { location.replace(\'/login\' + location.hash); return; }', APP_JS)
        self.assertIn("setExportStatus(message, true); toast(message, true); return;", APP_JS)
        self.assertNotIn("location.href = '/api/export", APP_JS)
        self.assertIn('<p id="exportStatus" class="export-status" role="alert" hidden></p>', INDEX)

    def test_post_write_refresh_failure_does_not_report_write_failure(self):
        self.assertRegex(APP_JS, r"try \{ await loadCatalogue\(true\); \} catch \{ toast\('已保存，但来源列表刷新失败，请重试刷新'\); \}")
        self.assertIn('return data;', APP_JS)

    def test_settings_uses_all_settled_and_visible_error_region(self):
        self.assertIn('Promise.allSettled(tasks.map', APP_JS)
        self.assertNotIn('Promise.all([', APP_JS)
        self.assertIn('<p id="settingsError" class="error-box" role="alert" hidden></p>', INDEX)
        self.assertIn("settingsError.textContent = failures.join('；');", APP_JS)
        self.assertIn("window.addEventListener('hashchange', () => { route().catch(", APP_JS)
        self.assertIn("const templatesOk = await loadTemplates(force);", APP_JS)
        self.assertIn("const sourcesOk = await loadChannelSources(", APP_JS)
        self.assertIn('configPanelLoaded = !!(templatesOk && sourcesOk);', APP_JS)


class CompatibilityFallbackTests(unittest.TestCase):
    def test_old_browser_apis_are_not_required(self):
        self.assertNotIn('AbortSignal.timeout', APP_JS)
        self.assertNotIn('AbortSignal.timeout', LOGIN_JS)
        self.assertNotIn('AbortSignal.timeout', ALERTS_JS)
        self.assertIn('typeof AbortController', APP_JS)
        self.assertIn('typeof AbortController', LOGIN_JS)
        self.assertIn('setTimeout(() => controller.abort(),', LOGIN_JS)
        self.assertIn('登录超时', LOGIN_JS)
        self.assertIn('clearTimeout(timer)', LOGIN_JS)
        self.assertNotIn('createKey = contact ? null : crypto.randomUUID()', ALERTS_JS)
        self.assertIn("if (typeof crypto.randomUUID === 'function')", ALERTS_JS)
        self.assertIn('function createKeyValue()', ALERTS_JS)
        self.assertIn('crypto.getRandomValues(bytes)', ALERTS_JS)
        self.assertIn("'key-' + Date.now().toString(36)", ALERTS_JS)
        self.assertIn('createKey = contact ? null : createKeyValue();', ALERTS_JS)
        self.assertIn('无法打开联系人表单', ALERTS_JS)


if __name__ == '__main__':
    unittest.main()
