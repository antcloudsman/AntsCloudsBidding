"""Copyable source templates built from the maintained public catalogue.

A template is a read-only seed. Instantiating one returns plain dicts so that a
later template edit can never reach an existing source, and every instance keeps
``template_id``/``template_version`` for provenance.

The first batch is the priority pilot channels: their selectors were verified
against the live sites, so they are the safest rules to copy.
"""
import copy
import hashlib
import json
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from .sources import catalogue

TEMPLATE_VERSION = '2026.12.1'


def _template_id(url):
    return 'tpl-' + hashlib.sha256(url.encode()).hexdigest()[:12]


def _pagination(entry):
    if entry.get('pagination_hint') == 'head_only':
        return {'mode': 'head_only', 'max_pages': 1}
    return {'mode': 'link', 'max_pages': 3}


def _channel(entry):
    rule = entry.get('audit') or {}
    channel = {
        'label': entry['name'].split(' · ', 1)[-1] or entry['name'],
        'url': entry['url'],
        'pagination': _pagination(entry),
        'list': {
            'row': rule.get('items', ''),
            'link': rule.get('link', 'a[href]'),
            'date': rule.get('date', ''),
            'detail_pattern': rule.get('detail_pattern', ''),
        },
        'filters': {'require_date': True, 'exclude_results': True},
    }
    if entry.get('detail_publication_selector'):
        channel['detail'] = {'publication_selector': entry['detail_publication_selector']}
    return channel


def templates():
    """Return the verified templates available for copying."""
    sources = {source['id']: source for source in catalogue()}
    path = Path(__file__).with_name('priority_channels.json')
    entries = json.loads(path.read_text(encoding='utf-8'))['channels']
    rows = []
    for entry in entries:
        source = sources.get(entry.get('source_id'))
        if not source:
            continue
        host = (urlsplit(entry['url']).hostname or '').removeprefix('www.')
        if not host:
            continue
        rows.append({
            'id': _template_id(entry['url']),
            'version': TEMPLATE_VERSION,
            'name': entry['name'],
            'kind': source.get('kind', '行业平台'),
            'province': source.get('province', '全国'),
            'hosts': [host],
            'channels': [_channel(entry)],
            'provenance': {
                'source_id': entry['source_id'],
                'evidence_url': source.get('url', ''),
                'checked_at': source.get('catalogue_checked_at', ''),
            },
        })
    return rows


def instantiate(template, key=None):
    """Return a deep copy marked as a template instance, independent of the template."""
    channels = template.get('channels') or []
    if not channels:
        raise ValueError('模板没有可复制的栏目')
    seed = template['id'] + template['version'] + (key or uuid.uuid4().hex)
    return {
        'id': 'site-' + hashlib.sha256(seed.encode()).hexdigest()[:20],
        'name': template['name'],
        'url': channels[0]['url'],
        'province': template.get('province', '全国'),
        'kind': template.get('kind', '行业平台'),
        'origin': 'template',
        'template_id': template['id'],
        'template_version': template['version'],
        'adapter': 'rules',
        'hosts': list(template.get('hosts') or []),
        'channels': [copy.deepcopy(channel) for channel in channels],
    }
