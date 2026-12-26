"""Desktop collection is retired: the workbench is the only collector.

The desktop app keeps its local database and configuration editor so an existing
installation can still look things up and export its source list. Starting a crawl
is refused unless the operator explicitly re-enables the old path with
``BIDMONITOR_DESKTOP_COLLECT=1`` for a one-off comparison.
"""
import copy
import os
from pathlib import Path

# User-facing text: no local server commands or Python instructions.
MESSAGE = ('采集功能已迁移到团队工作台，请联系管理员获取工作台地址；'
           '桌面版仅保留历史查询与来源配置导出。')
HELP_FALLBACK = ('桌面版仅用于查看历史结果、规则预览和导出已有来源配置。'
                 '新增来源、试采和发布栏目请在团队工作台完成；如不清楚工作台地址，请联系管理员。')
# Server operators' migration command; kept out of end-user dialogs and logs.
ADMIN_IMPORT_HINT = ('管理员迁移旧配置：python -m apps.workbench.bidmonitor_workbench.manage '
                     'import-desktop --dry-run 先预览，去掉 --dry-run 正式导入。')
HELP_FILENAME = 'README.md'
PRESERVED_NOTIFY_KEYS = ('phone_list',)


def collection_enabled(environ=None):
    """Default off; only an explicit opt-in keeps the legacy desktop crawler alive."""
    environ = os.environ if environ is None else environ
    return environ.get('BIDMONITOR_DESKTOP_COLLECT') == '1'


def refusal_message():
    return MESSAGE


def help_path(project_root, meipass=None):
    """Locate the bundled README resource (PyInstaller _MEIPASS) or a dev checkout copy."""
    roots = []
    if meipass:
        roots.append(Path(meipass))
    roots.append(Path(project_root))
    for base in roots:
        candidate = base / HELP_FILENAME
        if candidate.is_file():
            return candidate
    return None


def _merge_notify_config(old, edited):
    """Overlay only the fields a notification dialog actually edits.

    Unknown extension keys and non-edited fields (for example phone_list, which
    lives in contacts) are preserved. Empty inputs never erase stored values.
    """
    merged = copy.deepcopy(old) if isinstance(old, dict) else {}
    if not isinstance(edited, dict):
        return merged
    for key, value in edited.items():
        if key in PRESERVED_NOTIFY_KEYS:
            continue
        if value is None or (isinstance(value, str) and not value.strip()):
            continue
        merged[key] = copy.deepcopy(value)
    return merged


def merge_sms_config(old, edited):
    """Merge SMS API dialog edits into the existing SMS configuration."""
    return _merge_notify_config(old, edited)


def merge_voice_config(old, edited):
    """Merge voice API dialog edits into the existing voice configuration."""
    return _merge_notify_config(old, edited)
