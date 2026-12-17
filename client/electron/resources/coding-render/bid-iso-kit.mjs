/**
 * 标书增强版 iso-kit（纯模块，不依赖 Electron）。
 *
 * 为什么单独成模块：Anatomy 构图脚本是模型生成并写进工作区的代码，
 * 必须放到**独立子进程**里执行（见 isoScriptRunner.cjs），不能在主进程用 vm 直接跑
 * ——vm 里注入宿主对象时不是安全边界，脚本可经 constructor 链逃逸到主进程。
 * 抽成纯模块后，主进程与子进程共用同一份 kit 构建逻辑，不需要复制代码。
 */

export const ISO_TINT_SWATCHES = {
  blue: '#1d4ed8',
  green: '#0f766e',
  amber: '#d97706',
  red: '#dc2626',
  slate: '#475569',
};

// 面向 1240px 标书高清亮色工程图的 Anatomy 样式扩展（在原版 ISO_CSS 之上增强线宽、中文字体与 5 组克制功能色）。
export const BID_ISO_EXTRA_CSS = `
.iso[data-theme="light"]{
  --anatomy-page:#ffffff;--anatomy-card:#ffffff;--anatomy-paper:#ffffff;
  --anatomy-face:#ffffff;--anatomy-top:#f8fafc;
  --anatomy-shade-0:#cbd5e1;--anatomy-shade-1:#d8e1eb;--anatomy-shade-2:#e2e8f0;--anatomy-shade-3:#edf2f7;
  --anatomy-lit-top:#ffffff;--anatomy-lit-shade:#e2e8f0;
  --anatomy-hi:#1e293b;--anatomy-mid:#475569;--anatomy-lo:#94a3b8;--anatomy-faint:#cbd5e1;--anatomy-lit:#0f172a;
  --anatomy-blue:#1d4ed8;--anatomy-green:#0f766e;--anatomy-red:#dc2626;
  --anatomy-weight:1.4px;
  --anatomy-sans:"Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif;
}
.iso-tint-blue>.iso-top{fill:#eff6ff}.iso-tint-blue>.iso-shade[data-shade="0"]{fill:#93c5fd}.iso-tint-blue>.iso-shade[data-shade="1"]{fill:#bfdbfe}.iso-tint-blue>.iso-shade[data-shade="2"]{fill:#dbeafe}.iso-tint-blue>.iso-shade[data-shade="3"]{fill:#e0f2fe}.iso-tint-blue>.iso-edge{stroke:#1d4ed8}
.iso-tint-green>.iso-top{fill:#ecfdf5}.iso-tint-green>.iso-shade[data-shade="0"]{fill:#6ee7b7}.iso-tint-green>.iso-shade[data-shade="1"]{fill:#a7f3d0}.iso-tint-green>.iso-shade[data-shade="2"]{fill:#d1fae5}.iso-tint-green>.iso-shade[data-shade="3"]{fill:#dcfce7}.iso-tint-green>.iso-edge{stroke:#0f766e}
.iso-tint-amber>.iso-top{fill:#fffbeb}.iso-tint-amber>.iso-shade[data-shade="0"]{fill:#fcd34d}.iso-tint-amber>.iso-shade[data-shade="1"]{fill:#fde68a}.iso-tint-amber>.iso-shade[data-shade="2"]{fill:#fef3c7}.iso-tint-amber>.iso-shade[data-shade="3"]{fill:#fef9c3}.iso-tint-amber>.iso-edge{stroke:#b45309}
.iso-tint-red>.iso-top{fill:#fef2f2}.iso-tint-red>.iso-shade[data-shade="0"]{fill:#fca5a5}.iso-tint-red>.iso-shade[data-shade="1"]{fill:#fecaca}.iso-tint-red>.iso-shade[data-shade="2"]{fill:#fee2e2}.iso-tint-red>.iso-shade[data-shade="3"]{fill:#ffe4e6}.iso-tint-red>.iso-edge{stroke:#b91c1c}
.iso-tint-slate>.iso-top{fill:#f1f5f9}.iso-tint-slate>.iso-shade[data-shade="0"]{fill:#94a3b8}.iso-tint-slate>.iso-shade[data-shade="1"]{fill:#cbd5e1}.iso-tint-slate>.iso-shade[data-shade="2"]{fill:#e2e8f0}.iso-tint-slate>.iso-shade[data-shade="3"]{fill:#f1f5f9}.iso-tint-slate>.iso-edge{stroke:#334155}
.iso-bid-title{font-family:var(--anatomy-sans);font-size:32px;font-weight:700;fill:#0f172a}
.iso-bid-subtitle{font-family:var(--anatomy-sans);font-size:22px;font-weight:400;fill:#475569}
.iso-callout-line{fill:none;stroke:#475569;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.iso-callout-dot{fill:#1d4ed8;stroke:#ffffff;stroke-width:1.5}
.iso-callout-pill{fill:#ffffff;stroke:#cbd5e1;stroke-width:1.2}
.iso-callout-text{font-family:var(--anatomy-sans);font-size:22px;font-weight:600;fill:#0f172a}
.iso-legend-text{font-family:var(--anatomy-sans);font-size:21px;font-weight:500;fill:#334155}
`;

// XML 文本转义。
export function escapeXml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 估算中英文混排显示宽度，用于为引出标注白底胶囊与图例自动留足边距。
export function estimateBidTextWidth(text, fontSize) {
  let width = 0;
  for (const ch of String(text || '')) {
    width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? fontSize * 1.05 : fontSize * 0.62;
  }
  return width;
}

// 懒加载内置 iso-kit.mjs 并封装标书增强工具（calloutSvg 与 bidFigureSvg）。

/**
 * 用原始 iso-kit 模块构建标书增强 kit。
 * @param {object} rawKit iso-kit.mjs 的模块命名空间（含 ISO_CSS 与绘图函数）
 */
export function buildBidIsoKit(rawKit) {
  const fullCss = `${rawKit.ISO_CSS}\n${BID_ISO_EXTRA_CSS}`;

  // 生成带锚点、折引线、自适应白底胶囊与清晰中文文字的 2D 引出标注，确保不压线、不穿框。
  function calloutSvg({ anchor, elbow, labelPos, text, align = 'left', tone = 'blue' }) {
    const [ax, ay] = anchor;
    const [lx, ly] = labelPos;
    const label = String(text || '').trim();
    const fontSize = 22;
    const padX = 14;
    const pillH = 38;
    const pillW = Math.max(72, Math.ceil(estimateBidTextWidth(label, fontSize)) + padX * 2);
    const pillX = align === 'right' ? lx - pillW : align === 'center' ? lx - pillW / 2 : lx;
    const pillY = ly - pillH / 2;
    const textX = align === 'right' ? lx - padX : align === 'center' ? lx : lx + padX;
    const textAnchor = align === 'right' ? 'end' : align === 'center' ? 'middle' : 'start';
    const lineEnd = align === 'right' ? [pillX + pillW, ly] : align === 'center' ? [lx, pillY + pillH] : [pillX, ly];
    const pts = elbow ? [anchor, elbow, lineEnd] : [anchor, lineEnd];
    const d = pts.map(([x, y], idx) => `${idx ? 'L' : 'M'}${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`).join('');
    const dotColor = ISO_TINT_SWATCHES[tone] || tone || '#1d4ed8';
    return `<g class="iso-callout">`
      + `<path class="iso-callout-line" d="${d}"/>`
      + `<circle class="iso-callout-dot" cx="${Math.round(ax * 10) / 10}" cy="${Math.round(ay * 10) / 10}" r="4.5" style="fill:${escapeXml(dotColor)}"/>`
      + `<rect class="iso-callout-pill" x="${Math.round(pillX * 10) / 10}" y="${Math.round(pillY * 10) / 10}" width="${pillW}" height="${pillH}" rx="6"/>`
      + `<text class="iso-callout-text" x="${Math.round(textX * 10) / 10}" y="${Math.round(ly * 10) / 10}" text-anchor="${textAnchor}" dominant-baseline="central">${escapeXml(label)}</text>`
      + `</g>`;
  }

  // 输出适配 1240px 标书画布的完整亮色等轴测 <svg>，自动承载标题区、3D 主体、引出标注层与底部图例。
  function bidFigureSvg({ width = HTML_DESIGN_WIDTH, height = 827, title = '', subtitle = '', body = [], overlays = [], legend = [], extraCss = '' } = {}) {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const parts = [
      `<style>${fullCss}${extraCss ? `\n${extraCss}` : ''}</style>`,
      `<rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff"/>`,
    ];
    if (title || subtitle) {
      parts.push('<g id="layer-header">');
      if (title) parts.push(`<text class="iso-bid-title" x="48" y="64">${escapeXml(title)}</text>`);
      if (subtitle) parts.push(`<text class="iso-bid-subtitle" x="48" y="98">${escapeXml(subtitle)}</text>`);
      parts.push('</g>');
    }
    const bodyMarkup = Array.isArray(body) ? body.join('') : String(body || '');
    parts.push(`<g id="layer-iso">${bodyMarkup}</g>`);
    const overlayMarkup = Array.isArray(overlays) ? overlays.join('') : String(overlays || '');
    if (overlayMarkup) parts.push(`<g id="layer-overlays">${overlayMarkup}</g>`);
    if (Array.isArray(legend) && legend.length) {
      const swatchW = 20;
      const gapItem = 32;
      const items = legend.map((item) => {
        const label = String(item?.label || '').trim();
        const color = ISO_TINT_SWATCHES[item?.tint] || item?.color || '#475569';
        const itemW = swatchW + 10 + Math.ceil(estimateBidTextWidth(label, 21));
        return { label, color, itemW };
      }).filter((item) => item.label);
      if (items.length) {
        const maxRowW = w - 96;
        const rows = [];
        let currentRow = [];
        let currentW = 0;
        for (const item of items) {
          const nextW = currentRow.length ? currentW + gapItem + item.itemW : item.itemW;
          if (currentRow.length && nextW > maxRowW) {
            rows.push({ items: currentRow, width: currentW });
            currentRow = [item];
            currentW = item.itemW;
          } else {
            currentRow.push(item);
            currentW = nextW;
          }
        }
        if (currentRow.length) rows.push({ items: currentRow, width: currentW });
        const rowStep = 34;
        const firstRowY = h - 38 - (rows.length - 1) * rowStep;
        const legendParts = [`<line x1="48" y1="${firstRowY - 24}" x2="${w - 48}" y2="${firstRowY - 24}" stroke="#e2e8f0" stroke-width="1"/>`];
        rows.forEach((row, rIdx) => {
          let cursorX = Math.max(48, Math.round((w - row.width) / 2));
          const legendY = firstRowY + rIdx * rowStep;
          for (const item of row.items) {
            legendParts.push(`<rect x="${cursorX}" y="${legendY - 8}" width="${swatchW}" height="16" rx="3" fill="${escapeXml(item.color)}" fill-opacity="0.22" stroke="${escapeXml(item.color)}" stroke-width="1.5"/>`);
            legendParts.push(`<text class="iso-legend-text" x="${cursorX + swatchW + 10}" y="${legendY}" dominant-baseline="central">${escapeXml(item.label)}</text>`);
            cursorX += item.itemW + gapItem;
          }
        });
        parts.push(`<g id="layer-legend">${legendParts.join('')}</g>`);
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" class="iso-svg iso" data-theme="light" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${parts.join('')}</svg>`;
  }

  return Object.freeze({ ...rawKit, calloutSvg, bidFigureSvg, ISO_TINT_SWATCHES });
}
