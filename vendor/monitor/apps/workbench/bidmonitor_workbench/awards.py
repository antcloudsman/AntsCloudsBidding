"""Public award-result collection, parsing and historical analysis.

Independent from the announcement store: source-specific APIs produce normalized
notices, winners and normalized amounts in a dedicated ``awards.db``.
"""
import hashlib
import html
import json
import os
import re
import sqlite3
import time
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import quote, urljoin, urlencode, urlsplit

from bs4 import BeautifulSoup

from .collectors import transport
from .collectors.detail import public_url
from .paths import database_path

CHINA_TZ = timezone(timedelta(hours=8))
UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/124.0 Safari/537.36')
ZHEJIANG_BASE = 'https://zfcg.czt.zj.gov.cn/'
ZHEJIANG_RESULT_CATEGORY = '110-188043'
ZHEJIANG_CONTRACT_CATEGORY = '110-220627'
GUIZHOU_BASE = 'http://www.ccgp-guizhou.gov.cn/'
GUIZHOU_RESULT_CATEGORY = 'ZcyAnnouncement5'
GUIZHOU_CONTRACT_CATEGORY = 'ZcyAnnouncement6'
SOURCES = {
    'zhejiang': {
        'name': '浙江政府采购网',
        'base': ZHEJIANG_BASE,
        'categories': {'result': ZHEJIANG_RESULT_CATEGORY, 'contract': ZHEJIANG_CONTRACT_CATEGORY},
    },
    'guizhou': {
        'name': '贵州政府采购网',
        'base': GUIZHOU_BASE,
        'categories': {'result': GUIZHOU_RESULT_CATEGORY, 'contract': GUIZHOU_CONTRACT_CATEGORY},
        'warmup': True,
        'referer': GUIZHOU_BASE,
        'interval_seconds': max(1.0, min(10.0, float(os.environ.get('BIDMONITOR_AWARDS_GUIZHOU_INTERVAL') or 2.0))),
    },
}

_UNIT_FACTORS = {
    '元': Decimal('100'),
    '万元': Decimal('1000000'),
    '亿元': Decimal('10000000000'),
}
_RATE_RE = re.compile(r'下浮率|费率|折扣率|优惠率|%|％')
_RESULT_NOTICE_RE = re.compile(
    r'结果公告|结果公示|中标公告|中标公示|中标结果|成交公告|成交公示|成交结果|中标成交(?:结果)?(?:公告|公示)')
_HARD_REJECT_WORDS = (
    '候选人', '废标', '流标', '更正', '澄清', '终止', '验收', '采购公告', '招标公告', '采购意向', '采购需求', '单一来源',
)
_CONTRACT_KEYWORDS = ('合同公告', '合同公示', '采购合同', '合同备案')
_TOTAL_LABEL_WORDS = (
    '总价', '合计', '总计', '总额', '总金额', '中标金额', '成交金额', '中标成交金额',
    '中标价', '成交价', '中标成交价', '投标总报价', '总报价', '中标总金额', '成交总金额',
)
_TOTAL_EXACT_LABELS = ('金额', '价格', '报价', '投标报价', '中标价格', '成交价格', '含税总价', '含税价')
# Verified Guizhou cooldown contract (do not change without updating tests):
#   * warmup/homepage or API HTTP 402/403 -> 300s; HTTP 429 -> 60s
#     (a positive Retry-After header overrides these defaults);
#   * JSON code=NEED_CAPTCHA / error=captcha.ticket.error -> 300s (raised with
#     status_code=429 for compatibility with the rate-limit error path);
#   * any other rate-limit status falls back to 120s.
# Every cooldown is clamped to 1..86400 seconds and written to the shared
# in-memory host cooldown plus the award_rate_limits ledger.
RATE_LIMIT_DEFAULT_COOLDOWN = {402: 300, 403: 300, 429: 60}
NEED_CAPTCHA_COOLDOWN_SECONDS = 300


def default_awards_db():
    configured = os.environ.get('BIDMONITOR_AWARDS_DB')
    if configured:
        return Path(configured)
    return Path(database_path()).with_name('awards.db')


def _stamp(value=None):
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def _iso_from_ms(value):
    try:
        return datetime.fromtimestamp(int(value) / 1000, CHINA_TZ).strftime('%Y-%m-%d %H:%M')
    except (TypeError, ValueError, OverflowError, OSError):
        return ''


def _date_bounds(value, end=False):
    """Turn YYYY-MM-DD into China-time epoch milliseconds for the ZCY API."""
    try:
        day = datetime.strptime(str(value), '%Y-%m-%d').replace(tzinfo=CHINA_TZ)
    except (TypeError, ValueError):
        raise ValueError('日期格式应为 YYYY-MM-DD') from None
    if end:
        day = day + timedelta(days=1) - timedelta(seconds=1)
    return int(day.timestamp() * 1000)


def _text(node):
    return re.sub(r'\s+', ' ', (node or '')).strip() if isinstance(node, str) else ''


def _clean_amount_label(prefix):
    label = re.sub(r'\s+', ' ', prefix or '').strip()
    label = label.strip(' \t\r\n：:，,；;。.-—–、（）()【】[]')
    label = re.sub(r'^其中\s*', '', label).strip()
    label = re.sub(r'^[\d一二三四五六七八九十]+[、.．)）]\s*', '', label).strip()
    return label


def _is_total_label(label):
    normalized = re.sub(r'[\s（）()【】\[\]，,。．.·:：、]', '', label or '')
    if not normalized:
        return False
    if normalized in _TOTAL_EXACT_LABELS:
        return True
    return any(word in normalized for word in _TOTAL_LABEL_WORDS)


def _extract_amount(raw, default_unit=''):
    """Parse winner amounts without confusing rates/discounts/breakdowns with totals.

    ``default_unit`` is the unit declared by the table header (元/万元/亿元).  A
    number with no unit in the cell and no unit in the header is deliberately
    returned as ``unknown`` instead of silently being treated as yuan.

    A labelled total (总价/合计/中标金额 ...) wins over its breakdown items; the
    breakdown is still returned in ``components`` for separate storage.  Without
    any total label, labelled components are summed as a composite total.  Any
    rate/discount component makes the whole value non-summable (``rate``).
    """
    text = html.unescape(str(raw or '')).replace('\u3000', ' ').replace('\xa0', ' ')
    text = re.sub(r'(?<=\d),(?=\d)', '', text)
    text = re.sub(r'(\d)\s*\.\s*(\d)', r'\1.\2', text)
    text = re.sub(r'(?<=\d)\s+(?=\d)', '', text)
    text = re.sub(r'(\d)\s+(亿元|万元|元)', r'\1\2', text)
    text = text.strip()
    if not text:
        return None, '', []
    if _RATE_RE.search(text):
        return None, 'rate', []
    default_unit = default_unit if default_unit in _UNIT_FACTORS else ''
    components = []
    missing_unit = False
    for raw_segment in re.split(r'[，,；;\n]+', text):
        segment = re.sub(r'^\s*[（(]?\d+[)）、.．](?!\d)\s*', '', raw_segment).strip()
        if not segment:
            continue
        number_match = re.search(r'\d+(?:\.\d+)?', segment)
        if not number_match:
            continue
        prefix = segment[:number_match.start()]
        tail = segment[number_match.end():]
        unit_match = re.match(r'\s*[（(]?\s*(亿元|万元|元)\s*[）)]?', tail)
        unit = unit_match.group(1) if unit_match else ''
        if not unit:
            label_unit = re.search(r'[（(]\s*(亿元|万元|元)\s*[）)]', prefix)
            unit = label_unit.group(1) if label_unit else default_unit
        label = _clean_amount_label(prefix)
        if not unit:
            rest = tail.strip(' \t\r\n（）()【】[]：:，,；;。.')
            if rest in ('', '含税', '不含税', '人民币', '人民币整', '整', '含税价'):
                missing_unit = True
            continue
        value = Decimal(number_match.group(0)) * _UNIT_FACTORS[unit]
        cents = int(value.quantize(Decimal('1'), rounding=ROUND_HALF_UP))
        components.append({'label': label, 'raw': raw_segment.strip(), 'value_cents': cents, 'unit': unit})
    if missing_unit or not components:
        return None, 'unknown', []
    total_index = next((i for i, item in enumerate(components) if _is_total_label(item['label'])), None)
    if total_index is not None:
        total = components[total_index]['value_cents']
        kind = 'total_price'
        for index, item in enumerate(components):
            item['role'] = 'total' if index == total_index else 'breakdown'
    elif len(components) == 1:
        total = components[0]['value_cents']
        kind = 'total_price'
        components[0]['role'] = 'total'
    elif not components[0]['label'] and any(item['label'] for item in components[1:]):
        # "448000元，管理服务费：300000元" — a leading unlabelled amount is the total.
        total = components[0]['value_cents']
        kind = 'total_price'
        for index, item in enumerate(components):
            item['role'] = 'total' if index == 0 else 'breakdown'
    else:
        total = sum(item['value_cents'] for item in components)
        kind = 'composite_total'
        for item in components:
            item['role'] = 'component'
    return total, kind, components


def _header_amount_unit(header):
    match = re.search(r'(亿元|万元|元)', re.sub(r'\s+', '', header or ''))
    return match.group(1) if match else ''


def _amount_warnings(amount_raw, kind, extra=None):
    warnings = list(extra or [])
    if kind == 'rate':
        warnings.append('amount_rate_not_summable')
    elif kind == 'unknown' and re.search(r'\d', str(amount_raw or '')):
        warnings.append('amount_unit_missing')
    return warnings


def _amount_column(headers):
    """Pick the award amount column by semantics, not by first appearance.

    Priority: 中标/成交金额(价) > 其他金额 > 报价/价格.  Ties resolve to the
    right-most candidate and are reported so the caller can surface ambiguity.
    """
    candidates = []
    for index, header in enumerate(headers):
        h = re.sub(r'\s+', '', header or '')
        if not h or any(word in h for word in ('得分', '评分', '评审', '单价', '预算', '控制价', '最高限价', '数量', '候选人')):
            continue
        priority = None
        if ('中标' in h or '成交' in h) and ('金额' in h or '价' in h):
            priority = 0
        elif '金额' in h:
            priority = 1
        elif '报价' in h or '价格' in h or h.endswith('价') or '价(' in h or '价（' in h:
            priority = 2
        if priority is not None:
            candidates.append((priority, index))
    if not candidates:
        return None, []
    best_priority = min(priority for priority, _ in candidates)
    best = [index for priority, index in candidates if priority == best_priority]
    return best[-1], best


def _clean_content(raw_html):
    soup = BeautifulSoup(raw_html or '', 'lxml')
    for node in soup.select('style,script,noscript'):
        node.decompose()
    text = soup.get_text('\n', strip=True)
    return text[:200000]


def _section_name(text, label):
    # Anchor to the contact-details section at the start of a line; legal text
    # elsewhere often mentions "代理机构" without being the contact block.
    pattern = (r'(?:^|\n)\s*(?:\d+[.、]\s*)?' + label +
               r'(?:信息)?\s*[:：]?\s*\n?\s*名\s*称\s*[:：]\s*([^\n]{2,120})')
    match = re.search(pattern, text)
    return match.group(1).strip() if match else ''


def _entry_from_row(row, headers):
    cells = row.select('th,td')
    if len(cells) < 2:
        return None
    def index_of(*words):
        for i, header in enumerate(headers):
            if all(word in header for word in words):
                return i
        return None
    supplier_col = index_of('供应商', '名称')
    if supplier_col is None:
        supplier_col = index_of('供应商')
    amount_col, amount_candidates = _amount_column(headers)
    if supplier_col is None or amount_col is None or supplier_col >= len(cells) or amount_col >= len(cells):
        return None
    supplier = _text(cells[supplier_col].get_text(' ', strip=True))
    if (not supplier or supplier in ('/', '-', '无', '—') or len(supplier) < 2
            or supplier in ('供应商名称', '中标供应商名称', '中标（成交）供应商')
            or '供应商名称' in supplier and len(supplier) <= 10):
        return None
    if supplier_col < len(headers) and '得分' in headers[supplier_col]:
        return None
    amount_raw = _text(cells[amount_col].get_text(' ', strip=True))
    score_col = index_of('得分')
    lot_col = None
    for i, header in enumerate(headers):
        if ('标项' in header or '包号' in header or '标段' in header or header == '序号') and i != supplier_col:
            lot_col = i
            break
    score = _text(cells[score_col].get_text(' ', strip=True)) if score_col is not None and score_col < len(cells) else ''
    lot_value = _text(cells[lot_col].get_text(' ', strip=True)) if lot_col is not None and lot_col < len(cells) else ''
    header_unit = _header_amount_unit(headers[amount_col])
    total, kind, components = _extract_amount(amount_raw, header_unit)
    extra = ['amount_column_ambiguous'] if len(amount_candidates) > 1 else []
    return {'supplier': supplier, 'amount_text': amount_raw, 'amount_kind': kind,
            'amount_value_cents': total, 'amount_components': components, 'score': score, 'lot_name': lot_value,
            'amount_warnings': _amount_warnings(amount_raw, kind, extra)}


def _detail_url(source, article_id, parent_id=''):
    """Build the public detail URL for ``source`` (never cross-source)."""
    spec = SOURCES.get(source) or SOURCES['zhejiang']
    path = 'portal/detail' if spec.get('warmup') else 'site/detail'
    url = spec['base'].rstrip('/') + '/' + path + '?' + urlencode({'articleId': str(article_id or '')})
    if parent_id:
        url += '&' + urlencode({'parentId': parent_id})
    return url


def _redact_content(value, limit=200000):
    """Redact PII in stored notice body while preserving line structure."""
    text = str(value if value is not None else '')
    text = _CONTACT_LABEL_RE.sub('[已脱敏]', text)
    text = _ID_CARD_RE.sub('[已脱敏]', text)
    text = _EMAIL_RE.sub('[已脱敏]', text)
    text = _MOBILE_RE.sub('[已脱敏]', text)
    text = _LANDLINE_RE.sub('[已脱敏]', text)
    return text[:limit]


def parse_zcy_detail(detail, item=None, source='zhejiang'):
    """Normalize one ZCY detail payload (HTML content) into a notice + winners."""
    item = item or {}
    detail = detail or {}
    raw_content = detail.get('content') or ''
    soup = BeautifulSoup(raw_content, 'lxml')
    for node in soup.select('style,script,noscript'):
        node.decompose()
    text = soup.get_text('\n', strip=True)
    entries = []
    for table in soup.select('table'):
        rows = table.select('tr')
        if len(rows) < 2:
            continue
        headers = [_text(cell.get_text(' ', strip=True)) for cell in rows[0].select('th,td')]
        header_text = ' '.join(headers)
        if not (('供应商' in header_text and any(word in header_text for word in ('金额', '报价', '中标价', '成交价', '价格')))):
            continue
        for row in rows[1:]:
            entry = _entry_from_row(row, headers)
            if entry:
                entries.append(entry)
    if not entries:
        # Conservative text fallback for simple result notices outside standard tables.
        block = re.search(r'中标[（(]?成交[）)]?信息([\s\S]{0,6000}?)(?:四、|主要标的|$)', text)
        if block:
            for m in re.finditer(r'(?:供应商名称|中标供应商名称|成交供应商名称)\s*[:：]\s*([^\n]{2,100})', block.group(1)):
                supplier = m.group(1).strip()
                amount_match = re.search(r'(?:中标[（(]?成交[）)]?金额|成交金额|中标金额)\s*[:：]\s*([^\n]{2,100})', block.group(1))
                amount_raw = amount_match.group(1).strip() if amount_match else ''
                total, kind, components = _extract_amount(amount_raw)
                entries.append({'supplier': supplier, 'amount_text': amount_raw, 'amount_kind': kind,
                                'amount_value_cents': total, 'amount_components': components, 'score': '', 'lot_name': '',
                                'amount_warnings': _amount_warnings(amount_raw, kind)})
    purchaser = item.get('purchaseName') or _section_name(text, r'(?:采购人|采购单位)')
    agency = _section_name(text, r'(?:采购代理机构|代理机构)')
    if not agency or len(agency) > 100:
        agency = str(item.get('author') or '')[:100]
    project_code = detail.get('projectCode') or item.get('projectCode') or ''
    project_name = detail.get('projectName') or item.get('projectName') or ''
    title = detail.get('title') or item.get('title') or ''
    published_at = _iso_from_ms(detail.get('publishDate') or item.get('publishDate'))
    notice_kind = item.get('pathName') or detail.get('announcementType') or '中标（成交）结果公告'
    article_id = detail.get('articleId') or item.get('articleId') or ''
    url = _detail_url(source, article_id, item.get('parentId') or '')
    warnings = [{'supplier': entry.get('supplier', ''), 'code': code}
                for entry in entries for code in (entry.get('amount_warnings') or [])]
    return {
        'title': _text(title)[:500], 'url': url, 'project_code': str(project_code or '').strip(),
        'project_name': _text(project_name)[:500], 'purchaser': purchaser[:300], 'agency': agency[:300],
        'published_at': published_at, 'notice_kind': notice_kind[:80], 'content': text[:200000],
        'entries': entries, 'warnings': warnings,
    }


def _normalize_notice_text(value):
    return re.sub(r'[\s（）()【】\[\]《》<>·\-—_]+', '', value or '')


def is_award_result(item, category='result'):
    """Only final award/transaction result notices (and contract notices by category).

    ``category='contract'`` skips the result allow-list (contract notices are
    named 合同公告/合同公示) and only rejects candidates/corrections/terminations
    etc.  ``category='both'`` accepts either.  The default keeps result-only
    behaviour.  Bracketed variants such as 中标（成交）公告 are normalized so
    full-width and half-width parentheses are equivalent.
    """
    item = item or {}
    text = _normalize_notice_text(f"{item.get('title') or ''} {item.get('pathName') or ''}")
    category = str(category or 'result').strip().lower()
    if any(word in text for word in _HARD_REJECT_WORDS):
        return False
    result_match = bool(_RESULT_NOTICE_RE.search(text))
    if category == 'contract':
        return True
    if category == 'both':
        return result_match or any(word in text for word in _CONTRACT_KEYWORDS)
    if any(word in text for word in ('合同公告', '合同公示')):
        return False
    return result_match


# Supplier names in real result notices vary by whitespace, full/half-width
# brackets and the narrow 有限责任公司/有限公司 legal-form spelling.  Normalize
# only those inert differences: branch suffixes (分公司), bracket annotations
# and 股份有限公司 vs 有限公司 stay significant so distinct entities are never
# collapsed.
_SUPPLIER_WS_RE = re.compile(r'[\s\u3000\u00a0\u200b-\u200d\ufeff]+')
_SUPPLIER_BRACKET_MAP = str.maketrans({'（': '(', '）': ')', '【': '[', '】': ']',
                                       '〔': '(', '〕': ')', '［': '[', '］': ']'})
_SUPPLIER_PUNCT_RE = re.compile(r'[，,。．.·、；;：:“”"\'‘’]')


def normalize_supplier(value):
    """Return a conservative grouping/matching key for a supplier display name."""
    if value is None:
        return ''
    text = unicodedata.normalize('NFKC', str(value)).strip()
    text = _SUPPLIER_WS_RE.sub('', text)
    text = text.translate(_SUPPLIER_BRACKET_MAP)
    text = _SUPPLIER_PUNCT_RE.sub('', text).casefold()
    text = text.strip('()[]{}')
    if text.endswith('有限责任公司'):
        text = text[:-len('有限责任公司')] + '有限公司'
    return text


def _legacy_supplier_norm(value):
    """The pre-Wave2 norm still stored in supplier_norm for old rows."""
    return re.sub(r'[\s（）()【】\[\]，,。．.·]', '', str(value or '')).casefold()


def _escape_like(value):
    return str(value).replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')


_EMAIL_RE = re.compile(r'[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}')
_ID_CARD_RE = re.compile(r'(?<!\d)(?:\d{17}[\dXx]|\d{15})(?!\d)')
_MOBILE_RE = re.compile(r'(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)')
_LANDLINE_RE = re.compile(r'(?<!\d)0\d{2,3}[-\s]?\d{7,8}(?!\d)')
_CONTACT_LABEL_RE = re.compile(
    r'(?:联系人|联系电话|联系方式|手机号码?|电话号码?|固定电话|传真|电子邮箱|邮箱|身份证号码?|证件号码?|微信号?)'
    r'\s*[:：]\s*[^\s，,；;。|]+')
_RAW_META_INPUT_KEYS = (
    'articleId', 'article_id', 'parentId', 'parent_id', 'title', 'projectCode', 'project_code',
    'projectName', 'project_name', 'publishDate', 'publishTime', 'pathName', 'announcementType',
)


def _redact_text(value, limit=500):
    text = re.sub(r'\s+', ' ', str(value if value is not None else '')).strip()
    text = _CONTACT_LABEL_RE.sub('[已脱敏]', text)
    text = _ID_CARD_RE.sub('[已脱敏]', text)
    text = _EMAIL_RE.sub('[已脱敏]', text)
    text = _MOBILE_RE.sub('[已脱敏]', text)
    text = _LANDLINE_RE.sub('[已脱敏]', text)
    return text[:limit]


def _minimized_raw_json(parsed, raw_json='', source=''):
    """Build the raw_json written for new notices.

    Only whitelisted notice metadata is kept; page HTML, detail payloads,
    contact blocks, phone/email/ID-card numbers and contact-person fields are
    never persisted.  Legacy rows are left untouched (no migration needed).
    """
    parsed = parsed or {}
    data = raw_json
    if isinstance(data, (bytes, bytearray)):
        try:
            data = data.decode('utf-8', 'ignore')
        except Exception:
            data = ''
    if isinstance(data, str):
        try:
            data = json.loads(data) if data.strip() else {}
        except (TypeError, ValueError):
            data = {}
    candidates = {}
    if isinstance(data, dict):
        layers = [data]
        for group in ('list', 'detail'):
            if isinstance(data.get(group), dict):
                layers.append(data[group])
        for layer in layers:
            for key in _RAW_META_INPUT_KEYS:
                value = layer.get(key)
                if value in (None, '') or isinstance(value, bool) or not isinstance(value, (str, int, float)):
                    continue
                candidates.setdefault(key, value)

    def first(*keys):
        return next((candidates[key] for key in keys if candidates.get(key) not in (None, '')), '')

    published = parsed.get('published_at') or _iso_from_ms(first('publishDate', 'publishTime'))
    meta = {
        'minimized': True,
        'articleId': _redact_text(first('articleId', 'article_id'), 100),
        'title': _redact_text(parsed.get('title') or first('title'), 500),
        'projectCode': _redact_text(parsed.get('project_code') or first('projectCode', 'project_code'), 200),
        'projectName': _redact_text(parsed.get('project_name') or first('projectName', 'project_name'), 500),
        'publishedAt': _redact_text(published, 64),
        'noticeKind': _redact_text(parsed.get('notice_kind') or first('pathName', 'announcementType'), 80),
        'source': _redact_text(source, 80),
    }
    return json.dumps(meta, ensure_ascii=False, sort_keys=True)


class AwardStore:
    def __init__(self, path=None):
        self.path = Path(path or default_awards_db())
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS award_notices (
                    id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
                    project_code TEXT NOT NULL DEFAULT '', project_name TEXT NOT NULL DEFAULT '',
                    purchaser TEXT NOT NULL DEFAULT '', agency TEXT NOT NULL DEFAULT '',
                    published_at TEXT NOT NULL DEFAULT '', notice_kind TEXT NOT NULL DEFAULT '',
                    content TEXT NOT NULL DEFAULT '', raw_json TEXT NOT NULL DEFAULT '',
                    parse_status TEXT NOT NULL DEFAULT 'parsed', fetched_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS award_notices_date ON award_notices(published_at DESC);
                CREATE INDEX IF NOT EXISTS award_notices_project ON award_notices(project_code);
                CREATE TABLE IF NOT EXISTS award_entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, notice_id TEXT NOT NULL REFERENCES award_notices(id),
                    seq INTEGER NOT NULL DEFAULT 0, supplier TEXT NOT NULL, supplier_norm TEXT NOT NULL,
                    amount_text TEXT NOT NULL DEFAULT '', amount_kind TEXT NOT NULL DEFAULT '',
                    amount_value_cents INTEGER, amount_components TEXT NOT NULL DEFAULT '[]',
                    score TEXT NOT NULL DEFAULT '', lot_name TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL, UNIQUE(notice_id, seq, supplier, amount_text)
                );
                CREATE INDEX IF NOT EXISTS award_entries_supplier ON award_entries(supplier_norm);
                CREATE INDEX IF NOT EXISTS award_entries_notice ON award_entries(notice_id);
                CREATE TABLE IF NOT EXISTS award_collect_state (
                    scope TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT '', keyword TEXT NOT NULL DEFAULT '',
                    purchaser TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '{}',
                    updated_at TEXT NOT NULL
                );
            ''')

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.path, timeout=20)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        try:
            with db:
                yield db
        finally:
            db.close()

    def has_notice(self, notice_id):
        with self.connection() as db:
            return db.execute('SELECT 1 FROM award_notices WHERE id=?', (notice_id,)).fetchone() is not None

    def get_collect_state(self, scope):
        """Return the persisted incremental cursor/date window for a collect scope."""
        with self.connection() as db:
            row = db.execute('SELECT state FROM award_collect_state WHERE scope=?', (scope,)).fetchone()
        if not row:
            return None
        try:
            value = json.loads(row['state'])
        except (TypeError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    def save_collect_state(self, scope, state, *, source='', category='', keyword='', purchaser=''):
        payload = json.dumps(state or {}, ensure_ascii=False, sort_keys=True)
        with self.connection() as db:
            db.execute('''INSERT OR REPLACE INTO award_collect_state
                          (scope,source,category,keyword,purchaser,state,updated_at)
                          VALUES(?,?,?,?,?,?,?)''',
                       (scope, source, category, keyword, purchaser, payload, _stamp()))

    def save_notice(self, notice_id, source, parsed, raw_json=''):
        entries = parsed.get('entries') or []
        minimized_raw = _minimized_raw_json(parsed, raw_json, source)
        with self.connection() as db:
            db.execute('''INSERT INTO award_notices(id,source,title,url,project_code,project_name,purchaser,agency,
                          published_at,notice_kind,content,raw_json,parse_status,fetched_at)
                          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                       (notice_id, source, parsed['title'], parsed['url'], parsed['project_code'],
                        parsed['project_name'], parsed['purchaser'], parsed['agency'], parsed['published_at'],
                        parsed['notice_kind'], _redact_content(parsed.get('content') or ''), minimized_raw,
                        'parsed' if entries else 'no_award_data', _stamp()))
            for seq, entry in enumerate(entries, 1):
                supplier = entry['supplier']
                norm = normalize_supplier(supplier) or _legacy_supplier_norm(supplier)
                db.execute('''INSERT OR IGNORE INTO award_entries(notice_id,seq,supplier,supplier_norm,amount_text,
                              amount_kind,amount_value_cents,amount_components,score,lot_name,created_at)
                              VALUES(?,?,?,?,?,?,?,?,?,?,?)''',
                           (notice_id, seq, supplier, norm, entry['amount_text'], entry['amount_kind'],
                            entry['amount_value_cents'], json.dumps(entry['amount_components'], ensure_ascii=False),
                            entry['score'], entry['lot_name'], _stamp()))

    def sanitize_legacy_raw_json(self):
        """Minimize legacy raw_json rows in-place (keeps old search/analyze data intact)."""
        changed = 0
        with self.connection() as db:
            rows = db.execute(
                'SELECT id,source,title,project_code,published_at,notice_kind,raw_json FROM award_notices '
                "WHERE raw_json IS NOT NULL AND raw_json<>''").fetchall()
            for row in rows:
                parsed = {'title': row['title'], 'project_code': row['project_code'],
                          'published_at': row['published_at'], 'notice_kind': row['notice_kind']}
                minimized = _minimized_raw_json(parsed, row['raw_json'], row['source'])
                if minimized != row['raw_json']:
                    db.execute('UPDATE award_notices SET raw_json=? WHERE id=?', (minimized, row['id']))
                    changed += 1
        return {'scanned': len(rows), 'sanitized': changed}

    def repair_legacy_notices(self):
        """Fix legacy Guizhou detail URLs and redact PII in stored content bodies."""
        from urllib.parse import parse_qs
        changed_url, changed_content = 0, 0
        with self.connection() as db:
            rows = db.execute(
                'SELECT id,source,url,content FROM award_notices').fetchall()
            for row in rows:
                url = row['url'] or ''
                updates, args = [], []
                if row['source'] == SOURCES['guizhou']['name'] and '/portal/detail' not in url:
                    query = parse_qs(urlsplit(url).query)
                    article_id = (query.get('articleId') or [''])[0]
                    if article_id:
                        fixed = _detail_url('guizhou', article_id, (query.get('parentId') or [''])[0])
                        if fixed != url:
                            updates.append('url=?'); args.append(fixed); changed_url += 1
                content = row['content'] or ''
                cleaned = _redact_content(content)
                if cleaned != content:
                    updates.append('content=?'); args.append(cleaned); changed_content += 1
                if updates:
                    db.execute('UPDATE award_notices SET ' + ','.join(updates) + ' WHERE id=?',
                               (*args, row['id']))
        return {'scanned': len(rows), 'url_fixed': changed_url, 'content_sanitized': changed_content}

    def _filters(self, q='', supplier='', purchaser='', date_from='', date_to='', project_code=''):
        clauses, args = [], []
        if q:
            like = '%' + q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
            clauses.append('''(n.title LIKE ? ESCAPE '\\' OR n.project_name LIKE ? ESCAPE '\\'
                OR n.project_code LIKE ? ESCAPE '\\' OR n.purchaser LIKE ? ESCAPE '\\'
                OR EXISTS (SELECT 1 FROM award_entries e2 WHERE e2.notice_id=n.id AND e2.supplier LIKE ? ESCAPE '\\'))''')
            args.extend([like] * 5)
        if supplier:
            # Match on the normalized key so whitespace/bracket/legal-suffix
            # variants find each other.  The legacy pattern keeps pre-Wave2
            # supplier_norm values (which did not fold suffixes) searchable.
            patterns = []
            norm_supplier = normalize_supplier(supplier)
            candidates = [norm_supplier, _legacy_supplier_norm(supplier)]
            if norm_supplier.endswith('有限公司'):
                # Old rows stored the unfolded 有限责任公司 spelling.
                candidates.append(norm_supplier[:-len('有限公司')] + '有限责任公司')
            for candidate in dict.fromkeys(candidates):
                if candidate:
                    patterns.append('%' + _escape_like(candidate) + '%')
            if not patterns:
                patterns = ['%' + _escape_like(str(supplier).strip()) + '%']
            sub = ' OR '.join(["e3.supplier_norm LIKE ? ESCAPE '\\'"] * len(patterns))
            clauses.append(f"EXISTS (SELECT 1 FROM award_entries e3 WHERE e3.notice_id=n.id AND ({sub}))")
            args.extend(patterns)
        if purchaser:
            clauses.append("n.purchaser LIKE ? ESCAPE '\\'")
            args.append('%' + purchaser + '%')
        if project_code:
            clauses.append('n.project_code=?')
            args.append(project_code)
        if date_from:
            clauses.append('substr(n.published_at,1,10)>=?')
            args.append(date_from)
        if date_to:
            clauses.append("n.published_at<>'' AND substr(n.published_at,1,10)<=?")
            args.append(date_to)
        return (' WHERE ' + ' AND '.join(clauses)) if clauses else '', args

    def search(self, q='', supplier='', purchaser='', date_from='', date_to='', project_code='', limit=50, offset=0):
        where, args = self._filters(q, supplier, purchaser, date_from, date_to, project_code)
        limit = max(1, min(int(limit), 500)); offset = max(0, int(offset))
        with self.connection() as db:
            total = db.execute('SELECT count(*) FROM award_notices n' + where, args).fetchone()[0]
            rows = db.execute('SELECT n.* FROM award_notices n' + where +
                              ' ORDER BY n.published_at DESC, n.id LIMIT ? OFFSET ?', (*args, limit, offset)).fetchall()
            items = []
            for row in rows:
                item = dict(row)
                item.pop('content', None); item.pop('raw_json', None)
                item['entries'] = [dict(e) for e in db.execute(
                    'SELECT seq,supplier,amount_text,amount_kind,amount_value_cents,amount_components,score,lot_name '
                    'FROM award_entries WHERE notice_id=? ORDER BY seq,id', (row['id'],))]
                for entry in item['entries']:
                    entry.pop('amount_components', None)
                items.append(item)
        return {'total': total, 'items': items, 'limit': limit, 'offset': offset}

    def analyze(self, q='', purchaser='', date_from='', date_to='', limit=20):
        where, args = self._filters(q=q, purchaser=purchaser, date_from=date_from, date_to=date_to)
        with self.connection() as db:
            notices = db.execute('SELECT n.id,n.title,n.published_at,n.purchaser,n.project_code,n.project_name,' +
                                 'n.url,n.notice_kind FROM award_notices n' + where +
                                 ' ORDER BY n.published_at DESC LIMIT 200', args).fetchall()
            notice_count = db.execute('SELECT count(*) FROM award_notices n' + where, args).fetchone()[0]
            entries = db.execute('''SELECT e.notice_id,e.supplier,e.amount_text,e.amount_kind,e.amount_value_cents,
                                           n.title,n.published_at,n.purchaser,n.url
                                    FROM award_entries e JOIN award_notices n ON n.id=e.notice_id''' + where +
                                   ' ORDER BY e.id', args).fetchall()
        suppliers = {}
        for row in entries:
            raw_supplier = row['supplier']
            key = normalize_supplier(raw_supplier) or raw_supplier
            bucket = suppliers.setdefault(key, {'supplier': key, 'notice_ids': set(), 'win_count': 0,
                                                 'amount_count': 0, 'total_amount_cents': 0,
                                                 'max_amount_cents': 0, 'min_amount_cents': None, 'latest': '',
                                                 'display_counts': {}})
            # Display name: the most frequent original spelling, ties go to the
            # first one seen in insertion order.
            bucket['display_counts'][raw_supplier] = bucket['display_counts'].get(raw_supplier, 0) + 1
            bucket['notice_ids'].add(row['notice_id']); bucket['win_count'] += 1
            if row['amount_value_cents'] is not None:
                bucket['amount_count'] += 1
                bucket['total_amount_cents'] += int(row['amount_value_cents'])
                bucket['max_amount_cents'] = max(bucket['max_amount_cents'], int(row['amount_value_cents']))
                bucket['min_amount_cents'] = (int(row['amount_value_cents']) if bucket['min_amount_cents'] is None
                                              else min(bucket['min_amount_cents'], int(row['amount_value_cents'])))
            bucket['latest'] = max(bucket['latest'], row['published_at'] or '')
        ranking = []
        for bucket in suppliers.values():
            bucket = dict(bucket)
            display_names = bucket.pop('display_counts')
            bucket['supplier'] = max(display_names.items(), key=lambda item: item[1])[0]
            bucket['notice_count'] = len(bucket.pop('notice_ids'))
            if bucket['amount_count']:
                bucket['avg_amount_cents'] = round(bucket['total_amount_cents'] / bucket['amount_count'])
            else:
                bucket['avg_amount_cents'] = None
            ranking.append(bucket)
        ranking.sort(key=lambda x: (-x['notice_count'], -x['total_amount_cents'], x['supplier']))
        return {
            'notice_count': notice_count, 'entry_count': len(entries),
            'entry_with_amount_count': sum(1 for e in entries if e['amount_value_cents'] is not None),
            'total_amount_cents': sum(int(e['amount_value_cents']) for e in entries if e['amount_value_cents'] is not None),
            'top_suppliers': ranking[:max(1, min(int(limit), 100))],
            'latest_notices': [dict(n) for n in notices[:max(1, min(int(limit), 100))]],
            'amount_note': '总金额只汇总可归一化为人民币元的总价类条目；费率/下浮率不纳入金额合计。',
        }


class AwardRateLimitError(RuntimeError):
    """Dedicated exception for source throttling / access blocks (403/429/402)."""

    def __init__(self, message='', *, status_code=None, retry_after=0, host='',
                 cooldown_until='', cooldown_seconds=0):
        super().__init__(message)
        self.status_code = status_code
        self.retry_after = int(retry_after or 0)
        self.host = host or ''
        self.cooldown_until = cooldown_until or ''
        self.cooldown_seconds = int(cooldown_seconds or self.retry_after or 0)


# Backwards-friendly aliases for callers that prefer a different name.
AwardRateLimited = AwardRateLimitError
AwardSourceBlocked = AwardRateLimitError
AwardCooldownError = AwardRateLimitError


def _response_header(response, name):
    headers = getattr(response, 'headers', None) or {}
    if not hasattr(headers, 'get'):
        return ''
    for key in (name, name.lower(), name.upper()):
        value = headers.get(key)
        if value is not None:
            return value
    return ''


def _parse_retry_after(value):
    """Parse Retry-After as seconds or an HTTP-date; return 0 when absent/invalid."""
    if value is None:
        return 0
    text = str(value).strip()
    if not text:
        return 0
    if re.fullmatch(r'\d+(?:\.\d+)?', text):
        return int(float(text))
    try:
        when = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError, OverflowError):
        return 0
    if when is None:
        return 0
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0, int((when - datetime.now(timezone.utc)).total_seconds()))


def _is_rate_limit_error(error):
    if isinstance(error, (AwardRateLimitError, transport.SourceConnectionCooldown)):
        return True
    return getattr(error, 'status_code', None) in (402, 403, 429)


class AwardFetcher:
    """Rate-limited HTTP access to official award pages through the shared egress guard."""

    def __init__(self, session_factory=transport.public_session):
        self.session_factory = session_factory
        self._guizhou_session = None
        self._guizhou_last_request = 0.0

    def _reset_guizhou_session(self):
        session = self._guizhou_session
        self._guizhou_session = None
        if session is not None:
            try:
                session.close()
            except Exception:
                pass

    def _rate_limit(self, host, status, retry_header='', *, base_cooldown=120):
        retry_after = _parse_retry_after(retry_header)
        cooldown = retry_after if retry_after > 0 else base_cooldown
        cooldown = min(max(1, int(cooldown)), 86400)
        if host:
            transport.record_host_cooldown(host, cooldown)
        cooldown_until = (datetime.now(timezone.utc) + timedelta(seconds=cooldown)).isoformat(timespec='seconds')
        raise AwardRateLimitError(
            f'Award source returned HTTP {status} for {host}', status_code=status,
            retry_after=retry_after if retry_after > 0 else cooldown, host=host or '',
            cooldown_until=cooldown_until, cooldown_seconds=cooldown)

    def _warm_guizhou_session(self, spec):
        """Open the homepage once to obtain the anti-bot session cookie.

        The ZCY API returns ``429 NEED_CAPTCHA``/``captcha.ticket.error`` for a
        cold requests session.  A normal browser first loads the homepage and
        then calls ``/portal/category`` and ``/portal/detail`` with that cookie
        plus Referer/Origin; keeping this one warmed session for the whole
        award run avoids both the captcha and needless re-warming requests.
        """
        if self._guizhou_session is not None:
            return self._guizhou_session
        base = spec['base']
        host = urlsplit(base).hostname or ''
        try:
            transport.acquire_host(host)
        except transport.SourceConnectionCooldown as error:
            raise AwardRateLimitError(str(error), host=host) from error
        session = self.session_factory()
        headers = {'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                   'Accept-Language': 'zh-CN,zh;q=0.9', 'Referer': base}
        try:
            response = session.get(base, headers=headers, timeout=(8, 25))
        except transport.SourceConnectionCooldown as error:
            session.close()
            raise AwardRateLimitError(str(error), host=host) from error
        except Exception:
            session.close()
            raise
        status = int(getattr(response, 'status_code', 0) or 0)
        if status in (402, 403, 429):
            session.close()
            self._rate_limit(host, status, _response_header(response, 'Retry-After'),
                             base_cooldown=RATE_LIMIT_DEFAULT_COOLDOWN.get(status, 120))
        try:
            response.raise_for_status()
        except Exception:
            session.close()
            raise
        self._guizhou_session = session
        self._guizhou_last_request = time.monotonic()
        return session

    def _guizhou_request(self, spec, path, *, method='GET', params=None, body=None):
        base = spec['base']
        host = urlsplit(base).hostname or ''
        url = urljoin(base, path)
        if params:
            url += ('&' if '?' in url else '?') + urlencode(params)
        public_url(base)
        public_url(url)
        session = self._warm_guizhou_session(spec)
        interval = float(spec.get('interval_seconds') or 2.0)
        wait = self._guizhou_last_request + interval - time.monotonic()
        if wait > 0:
            time.sleep(min(wait, 10.0))
        try:
            transport.acquire_host(host)
        except transport.SourceConnectionCooldown as error:
            raise AwardRateLimitError(str(error), host=host) from error
        headers = {'User-Agent': UA, 'Accept': 'application/json, text/plain, */*',
                   'Accept-Language': 'zh-CN,zh;q=0.9', 'Origin': base.rstrip('/'),
                   'Referer': spec.get('referer') or base, 'X-Requested-With': 'XMLHttpRequest'}
        try:
            response = session.request(method, url, json=body, headers=headers, timeout=(8, 25))
        except transport.SourceConnectionCooldown as error:
            raise AwardRateLimitError(str(error), host=host) from error
        self._guizhou_last_request = time.monotonic()
        status = int(getattr(response, 'status_code', 0) or 0)
        if status in (402, 403, 429):
            self._reset_guizhou_session()
            self._rate_limit(host, status, _response_header(response, 'Retry-After'),
                             base_cooldown=RATE_LIMIT_DEFAULT_COOLDOWN.get(status, 120))
        if status == 401:
            self._reset_guizhou_session()
            raise ValueError(f'Award source returned HTTP 401 for {host}')
        response.raise_for_status()
        data = response.json()
        if isinstance(data, dict) and (data.get('code') == 'NEED_CAPTCHA' or data.get('error') == 'captcha.ticket.error'):
            self._reset_guizhou_session()
            self._rate_limit(host, 429, base_cooldown=NEED_CAPTCHA_COOLDOWN_SECONDS)
        if isinstance(data, dict) and data.get('success') is False:
            self._reset_guizhou_session()
            raise ValueError('Award API returned success=false')
        return data

    def _request(self, base, path, *, method='GET', params=None, body=None):
        url = urljoin(base, path)
        if params:
            url += ('&' if '?' in url else '?') + urlencode(params)
        host = urlsplit(url).hostname
        public_url(url)
        try:
            transport.acquire_host(host)
        except transport.SourceConnectionCooldown as error:
            raise AwardRateLimitError(str(error), host=host or '') from error
        headers = {'User-Agent': UA, 'Accept': 'application/json, text/plain, */*',
                   'Accept-Language': 'zh-CN,zh;q=0.9'}
        try:
            with self.session_factory() as session:
                response = session.request(method, url, json=body, headers=headers, timeout=(8, 25))
        except transport.SourceConnectionCooldown as error:
            raise AwardRateLimitError(str(error), host=host or '') from error
        status = int(getattr(response, 'status_code', 0) or 0)
        if status in (402, 403, 429):
            retry_after = _parse_retry_after(_response_header(response, 'Retry-After'))
            cooldown = retry_after if retry_after > 0 else RATE_LIMIT_DEFAULT_COOLDOWN.get(status, 120)
            cooldown = min(max(1, int(cooldown)), 86400)
            if host:
                transport.record_host_cooldown(host, cooldown)
            cooldown_until = (datetime.now(timezone.utc) + timedelta(seconds=cooldown)).isoformat(timespec='seconds')
            raise AwardRateLimitError(
                f'Award source returned HTTP {status} for {host}', status_code=status,
                retry_after=retry_after if retry_after > 0 else cooldown, host=host or '',
                cooldown_until=cooldown_until, cooldown_seconds=cooldown)
        if status == 401:
            raise ValueError(f'Award source returned HTTP 401 for {host}')
        response.raise_for_status()
        return response.json()

    def category(self, source='zhejiang', *, category='result', page=1, page_size=15, keyword='', start='', end='', purchaser=''):
        spec = SOURCES[source]
        code = spec['categories'].get(category, category)
        body = {'categoryCode': code, 'pageNo': int(page), 'pageSize': int(page_size)}
        if keyword:
            body['keyword'] = keyword
        if purchaser:
            body['purchaseName'] = purchaser
        if start:
            body['publishDateBegin'] = _date_bounds(start)
        if end:
            body['publishDateEnd'] = _date_bounds(end, end=True)
        if spec.get('warmup'):
            data = self._guizhou_request(spec, 'portal/category', method='POST', body=body)
        else:
            data = self._request(spec['base'], 'portal/category', method='POST', body=body)
        if not data.get('success'):
            raise ValueError('Award category API returned success=false')
        result = ((data.get('result') or {}).get('data') or {})
        if not isinstance(result.get('data'), list):
            raise ValueError('Award category API response missing list')
        return result

    def detail(self, source='zhejiang', article_id=''):
        spec = SOURCES[source]
        if spec.get('warmup'):
            data = self._guizhou_request(spec, 'portal/detail', params={'articleId': article_id})
        else:
            data = self._request(spec['base'], 'portal/detail', params={'articleId': article_id})
        result = data.get('result') or {}
        if not data.get('success') or not isinstance(result.get('data'), dict):
            raise ValueError('Award detail API returned no record')
        return result['data']


def _collect_scope(source, category, keyword, purchaser, page_size, start, end):
    payload = json.dumps({'v': 1, 'source': source, 'category': category, 'keyword': keyword,
                          'purchaser': purchaser, 'page_size': int(page_size),
                          'start': start, 'end': end}, ensure_ascii=False, sort_keys=True)
    return 'scope-' + hashlib.sha256(payload.encode('utf-8')).hexdigest()[:32]


def _load_collect_state(store, scope):
    loader = getattr(store, 'get_collect_state', None)
    if callable(loader):
        state = loader(scope)
        if isinstance(state, dict):
            return state
    return {}


def _save_collect_state(store, scope, state, *, source, category, keyword, purchaser):
    saver = getattr(store, 'save_collect_state', None)
    if callable(saver):
        saver(scope, state, source=source, category=category, keyword=keyword, purchaser=purchaser)


def _cursor_view(state):
    keys = ('window_start', 'window_end', 'next_page', 'exhausted', 'watermark', 'cooldown_until')
    return {key: state.get(key) for key in keys}


def _item_published_date(item):
    for key in ('publishDate', 'publishTime', 'distributeTime', 'showTime'):
        value = item.get(key)
        if value in (None, ''):
            continue
        if isinstance(value, (int, float)) or (isinstance(value, str) and value.strip().isdigit()):
            text = _iso_from_ms(value)
            if text:
                return text[:10]
        match = re.search(r'(\d{4}-\d{2}-\d{2})', str(value))
        if match:
            return match.group(1)
    return ''


def _open_collect_window(state, *, start, end, today):
    """Initialize or advance the persisted date window for one collect scope."""
    if not state.get('initialized'):
        state.update({'window_start': start, 'window_end': end or '', 'next_page': 1,
                      'exhausted': False, 'watermark': '', 'initialized': True,
                      'created_at': _stamp()})
    elif state.get('exhausted'):
        if start or end:
            # Fixed caller-supplied window: rescan from page 1 (seen notices are skipped).
            state.update({'window_start': start, 'window_end': end or '', 'next_page': 1,
                          'exhausted': False, 'window_opened_at': _stamp()})
        else:
            # Rolling incremental window: resume from one day before the covered date.
            watermark = str(state.get('watermark') or state.get('window_end') or today)[:10]
            try:
                watermark_day = datetime.strptime(watermark, '%Y-%m-%d').date()
            except ValueError:
                watermark_day = datetime.strptime(today, '%Y-%m-%d').date()
            new_start = (watermark_day - timedelta(days=1)).strftime('%Y-%m-%d')
            state.update({'window_start': new_start, 'window_end': today, 'next_page': 1,
                          'exhausted': False, 'window_opened_at': _stamp()})
    for key, default in (('window_start', start), ('window_end', end or ''), ('next_page', 1),
                         ('exhausted', False), ('watermark', '')):
        state.setdefault(key, default)
    return state


def _abort_report(report, store, scope, state, error, *, source, category, keyword, purchaser,
                  article_id=None, progress=None):
    state['next_page'] = state.get('_active_page', state.get('next_page', 1))
    state.pop('_active_page', None)
    state['last_error'] = f'{type(error).__name__}: {error}'[:300]
    state['last_abort_at'] = _stamp()
    state['cooldown_until'] = getattr(error, 'cooldown_until', '') or ''
    _save_collect_state(store, scope, state, source=source, category=category,
                        keyword=keyword, purchaser=purchaser)
    report['aborted'] = True
    report['rate_limited'] = True
    report['abort_reason'] = state['last_error']
    report['cooldown_until'] = state['cooldown_until']
    report['retry_after'] = int(getattr(error, 'retry_after', 0) or 0)
    report['http_status'] = getattr(error, 'status_code', None)
    report['errors'].append({'articleId': article_id or '', 'error': state['last_error']})
    report.setdefault('cursors', {})[category] = _cursor_view(state)
    if progress:
        progress(report)
    return report


def collect_awards(store, fetcher=None, *, source='zhejiang', keyword='', start='', end='', purchaser='',
                   categories=('result',), max_pages=2, page_size=10, progress=None):
    """Collect result/contract notices into the award store with a persistent cursor.

    Progress (date window, next page, watermark) is stored in the award store's
    own ``award_collect_state`` table, so a repeated run resumes the same
    window/page instead of restarting from page 1.  A 402/403/429 response or a
    shared-host cooldown aborts the whole round immediately while keeping the
    cursor at the interrupted page; the next run resumes there without skipping
    items and without re-fetching notices already saved.
    """
    if source not in SOURCES:
        raise ValueError('不支持的中标来源')
    fetcher = fetcher or AwardFetcher()
    keyword = str(keyword or '').strip()
    purchaser = str(purchaser or '').strip()
    start = str(start or '').strip()
    end = str(end or '').strip()
    if start:
        _date_bounds(start)
    if end:
        _date_bounds(end)
    max_pages = max(1, int(max_pages))
    page_size = max(1, int(page_size))
    if isinstance(categories, str):
        raw_categories = [categories]
    else:
        raw_categories = list(categories or ())
    categories = []
    for category in raw_categories:
        if str(category).strip().lower() == 'both':
            categories.extend(['result', 'contract'])
        elif str(category).strip():
            categories.append(str(category).strip())
    today = datetime.now(CHINA_TZ).strftime('%Y-%m-%d')
    report = {'source': source, 'keyword': keyword, 'pages': 0, 'listed': 0, 'saved': 0,
              'skipped': 0, 'filtered': 0, 'no_award_data': 0, 'entries': 0, 'errors': [], 'notices': [],
              'warnings': [], 'aborted': False, 'rate_limited': False, 'abort_reason': '',
              'cooldown_until': '', 'retry_after': 0, 'http_status': None, 'resumed': False, 'cursors': {}}
    for category in categories:
        scope = _collect_scope(source, category, keyword, purchaser, page_size, start, end)
        state = _open_collect_window(_load_collect_state(store, scope), start=start, end=end, today=today)
        if int(state.get('next_page') or 1) > 1:
            report['resumed'] = True
        state['last_run_at'] = _stamp()
        for page in range(int(state['next_page']), int(state['next_page']) + max_pages):
            state['_active_page'] = page
            state.pop('failed_at_page', None)
            try:
                data = fetcher.category(source, category=category, page=page, page_size=page_size,
                                        keyword=keyword, start=state.get('window_start') or '',
                                        end=state.get('window_end') or '', purchaser=purchaser)
            except Exception as error:
                if _is_rate_limit_error(error):
                    return _abort_report(report, store, scope, state, error, source=source, category=category,
                                         keyword=keyword, purchaser=purchaser, progress=progress)
                state.pop('_active_page', None)
                report['errors'].append({'articleId': '', 'error': f'{type(error).__name__}: {error}'[:300]})
                break
            rows = data.get('data') or []
            total = data.get('total') or 0
            report['pages'] += 1
            if not rows:
                state['exhausted'] = True
                state['watermark'] = max(str(state.get('watermark') or ''),
                                         today if not state.get('window_end') else str(state.get('window_end'))[:10])
                state['next_page'] = 1
                state['finished_at'] = _stamp()
                state.pop('_active_page', None)
                _save_collect_state(store, scope, state, source=source, category=category,
                                    keyword=keyword, purchaser=purchaser)
                break
            for item in rows:
                report['listed'] += 1
                published = _item_published_date(item)
                if published and published > str(state.get('watermark') or ''):
                    state['watermark'] = published
                if not is_award_result(item, category=category):
                    report['filtered'] += 1
                    continue
                article_id = item.get('articleId')
                if not article_id:
                    continue
                notice_prefix = 'zj-' if source == 'zhejiang' else 'gz-'
                notice_id = notice_prefix + hashlib.sha256(str(article_id).encode()).hexdigest()[:24]
                if store.has_notice(notice_id):
                    report['skipped'] += 1
                    continue
                try:
                    detail = fetcher.detail(source=source, article_id=article_id)
                    parsed = parse_zcy_detail(detail, item, source=source)
                    if parsed.get('published_at'):
                        parsed_date = str(parsed['published_at'])[:10]
                        if parsed_date > str(state.get('watermark') or ''):
                            state['watermark'] = parsed_date
                    store.save_notice(notice_id, SOURCES[source]['name'], parsed,
                                      json.dumps({'list': item, 'detail': detail}, ensure_ascii=False))
                    if parsed['entries']:
                        report['saved'] += 1
                        report['entries'] += len(parsed['entries'])
                        report['notices'].append({'id': notice_id, 'title': parsed['title'],
                                                  'published_at': parsed['published_at'],
                                                  'suppliers': [e['supplier'] for e in parsed['entries']],
                                                  'amounts': [e['amount_text'] for e in parsed['entries']]})
                    else:
                        report['no_award_data'] += 1
                    for warning in parsed.get('warnings') or []:
                        report['warnings'].append({'articleId': str(article_id), 'notice_id': notice_id,
                                                   **warning})
                    if progress:
                        progress(report)
                except Exception as error:
                    if _is_rate_limit_error(error):
                        return _abort_report(report, store, scope, state, error, source=source,
                                             category=category, keyword=keyword, purchaser=purchaser,
                                             article_id=str(article_id), progress=progress)
                    report['errors'].append({'articleId': article_id, 'error': f'{type(error).__name__}: {error}'[:300]})
                    failed = state.setdefault('failed_items', [])
                    if str(article_id) not in failed:
                        failed.append(str(article_id))
                    state['failed_at_page'] = page
            state.pop('_active_page', None)
            page_failed = state.get('failed_at_page') == page
            if page_failed:
                # Keep the cursor on this page so failed items are retried next round.
                state['next_page'] = page
                state['exhausted'] = False
                _save_collect_state(store, scope, state, source=source, category=category,
                                    keyword=keyword, purchaser=purchaser)
                break
            if state.get('failed_items'):
                state.pop('failed_items', None)
            state.pop('failed_at_page', None)
            finished = len(rows) < page_size or bool(total and page * page_size >= total)
            if finished:
                state['exhausted'] = True
                state['next_page'] = 1
                state['finished_at'] = _stamp()
                state['watermark'] = max(str(state.get('watermark') or ''),
                                         today if not state.get('window_end') else str(state.get('window_end'))[:10])
                _save_collect_state(store, scope, state, source=source, category=category,
                                    keyword=keyword, purchaser=purchaser)
                break
            state['next_page'] = page + 1
            _save_collect_state(store, scope, state, source=source, category=category,
                                keyword=keyword, purchaser=purchaser)
        state.pop('_active_page', None)
        state['last_run_at'] = _stamp()
        _save_collect_state(store, scope, state, source=source, category=category,
                            keyword=keyword, purchaser=purchaser)
        report['cursors'][category] = _cursor_view(state)
        if report['aborted']:
            return report
    return report
