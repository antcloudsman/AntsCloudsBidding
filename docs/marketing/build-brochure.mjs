// 生成产品介绍与推广文案 HTML（供 Electron printToPDF 输出 PDF）。
// 运行：node docs/marketing/build-brochure.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const M = (name) => `data:image/png;base64,${fs.readFileSync(path.join(__dirname, name)).toString('base64')}`;
const LOGO = M('logo.png');
const QR = M('repo-qr.png');
const SHOT = {
  monitor: M('screenshots/01-bid-monitor.png'),
  plan: M('screenshots/02-technical-plan.png'),
  dupContent: M('screenshots/03-duplicate-content.png'),
  dupOutline: M('screenshots/04-duplicate-outline.png'),
  template: M('screenshots/05-template-settings.png'),
  convert: M('screenshots/06-word-batch-convert.png'),
  credential: M('screenshots/07-credential-library.png'),
  clause: M('screenshots/08-clause-library.png'),
  feasibility: M('screenshots/09-feasibility-report.png'),
};

const CSS = `
@page { size: A4; margin: 0; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html, body { margin: 0; padding: 0; }
body { font-family: 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', 'Segoe UI', sans-serif; color: #15243a; background: #fff; }
:root { --ink:#0b1f3a; --navy:#0b2a63; --blue:#1451c4; --sky:#4e8ce8; --ice:#eef4ff; --amber:#f5a623; --muted:#5f7189; --line:#dce5f0; }
.page { width: 210mm; height: 297mm; position: relative; overflow: hidden; background: #fff; page-break-after: always; break-after: page; }
.page:last-child { page-break-after: auto; break-after: auto; }
.hdr { position: absolute; top: 7mm; left: 14mm; right: 14mm; height: 8mm; display: flex; align-items: center; justify-content: space-between; font-size: 7.5pt; color: #6a7c95; border-bottom: 0.25mm solid #e4ebf5; padding-bottom: 2mm; }
.hdr .brand { display: flex; align-items: center; gap: 2mm; font-weight: 700; color: #0b2a63; font-size: 8.2pt; letter-spacing: .2pt; }
.hdr img { height: 5mm; width: 5mm; object-fit: contain; }
.hdr .sec { color: #8b9bb2; letter-spacing: 1pt; font-size: 6.8pt; }
.ftr { position: absolute; bottom: 5.5mm; left: 14mm; right: 14mm; display: flex; justify-content: space-between; align-items: center; font-size: 6.8pt; color: #8b9bb2; border-top: 0.25mm solid #edf1f7; padding-top: 1.8mm; }
.ftr .pno { font-weight: 700; color: #1451c4; letter-spacing: .4pt; }
.body { position: absolute; top: 19mm; left: 14mm; right: 14mm; bottom: 12.5mm; overflow: hidden; }

.kicker { font-size: 7.4pt; letter-spacing: 1.6pt; color: #1451c4; font-weight: 700; margin-bottom: 2mm; display: flex; align-items: center; gap: 2mm; }
.kicker i { display: inline-block; width: 5mm; height: 0.7mm; background: #f5a623; border-radius: 1mm; }
.h1 { font-size: 21pt; line-height: 1.3; font-weight: 800; color: #0b2a63; margin: 0 0 2.6mm; letter-spacing: -0.2pt; }
.h1 em { font-style: normal; color: #1451c4; }
.lead { font-size: 10pt; line-height: 1.8; color: #3d5068; margin: 0 0 3.5mm; }
.h2 { font-size: 12.5pt; font-weight: 700; color: #0b2a63; margin: 0 0 1.6mm; display: flex; align-items: center; gap: 2mm; }
.h2 .bar { width: 1.2mm; height: 4.6mm; background: #f5a623; border-radius: .6mm; }
.h3 { font-size: 10pt; font-weight: 700; color: #1451c4; margin: 0 0 1mm; }
.p { font-size: 9.3pt; line-height: 1.75; color: #33475f; margin: 0 0 2mm; }
.p b { color: #0b2a63; }
.small { font-size: 7.8pt; line-height: 1.6; color: #6a7c95; }
.mono { font-family: 'Consolas', 'SFMono-Regular', monospace; font-size: 8.4pt; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 3.4mm; }
.grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 3.2mm; }
.grid4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; }
.card { background: #f6f9fe; border: 0.25mm solid #dce7f5; border-radius: 2.6mm; padding: 3.2mm 3.6mm; }
.card.white { background: #fff; }
.card.ice { background: #eef4ff; border-color: #d5e3fa; }
.card.warm { background: #fff9ef; border-color: #f6e3c0; }
.card h3 { margin: 0 0 1.2mm; font-size: 10pt; color: #0b2a63; display: flex; align-items: center; gap: 1.8mm; }
.card p { margin: 0; font-size: 8.8pt; line-height: 1.7; color: #3d5068; }
.num-badge { display: inline-flex; width: 6.4mm; height: 6.4mm; border-radius: 1.8mm; align-items: center; justify-content: center; font-size: 8pt; font-weight: 800; color: #fff; background: linear-gradient(135deg, #1451c4, #4e8ce8); flex: none; }
.num-badge.amber { background: linear-gradient(135deg, #e89000, #f5a623); }
.num-badge.navy { background: linear-gradient(135deg, #0b2a63, #1d4f9e); }
.stat { background: #0b2a63; color: #fff; border-radius: 2.8mm; padding: 3.2mm 3.5mm; }
.stat .num { font-size: 19pt; font-weight: 800; color: #f5a623; line-height: 1.1; }
.stat .lbl { font-size: 8.2pt; color: #dbe7fb; margin-top: 1.2mm; }
.stat .sub { font-size: 7pt; color: #9fb8dd; margin-top: .6mm; }
.bullets { list-style: none; padding: 0; margin: 0; }
.bullets li { position: relative; padding-left: 4.2mm; font-size: 9.2pt; line-height: 1.72; color: #33475f; margin-bottom: 1.2mm; }
.bullets li::before { content: ''; position: absolute; left: .6mm; top: 2.5mm; width: 1.5mm; height: 1.5mm; border-radius: 50%; background: #f5a623; }
.bullets li b { color: #0b2a63; }
.bullets.blue li::before { background: #1451c4; border-radius: .4mm; }
ul.tight li { margin-bottom: .7mm; font-size: 8.9pt; }
.table { width: 100%; border-collapse: collapse; }
.table th { background: #0b2a63; color: #fff; text-align: left; padding: 2.1mm 2.4mm; font-weight: 600; font-size: 8.5pt; }
.table td { padding: 2.05mm 2.4mm; border-bottom: 0.2mm solid #e2eaf4; vertical-align: top; color: #2f445c; font-size: 8.6pt; line-height: 1.66; }
.table tr:nth-child(even) td { background: #f7faff; }
.table td b { color: #0b2a63; }
.callout { border-left: 1.2mm solid #f5a623; background: #fff8ec; padding: 2.8mm 3.6mm; border-radius: 0 2mm 2mm 0; font-size: 8.8pt; line-height: 1.7; color: #5d4a22; }
.callout b { color: #8a5a00; }
.note { background: #eef4ff; border: 0.25mm solid #d5e3fa; border-radius: 2.4mm; padding: 2.6mm 3.4mm; font-size: 8.5pt; line-height: 1.7; color: #28456f; }
.note b { color: #0b2a63; }
.tag { display: inline-block; padding: .7mm 2mm; border-radius: 4mm; background: #eaf2ff; color: #1451c4; font-size: 7.4pt; font-weight: 600; margin: 0 1mm 1mm 0; }
.tag.amber { background: #fff3dd; color: #a86400; }
.tag.green { background: #e9f8f0; color: #11744a; }
.shot { margin: 0; background: #fff; border: 0.3mm solid #d8e3f0; border-radius: 2.6mm; padding: 1.7mm; box-shadow: 0 1mm 4mm rgba(11,42,99,.10); }
.shot img { width: 100%; display: block; border-radius: 1.6mm; }
.shot figcaption { display: flex; justify-content: space-between; align-items: center; gap: 3mm; font-size: 7.6pt; color: #6a7c95; margin-top: 1.5mm; padding: 0 .6mm; }
.shot figcaption b { color: #1451c4; font-weight: 700; }
.flow { display: flex; align-items: stretch; gap: 1.2mm; }
.flow .step { flex: 1; background: #f2f7ff; border: 0.25mm solid #dce8f8; border-radius: 2.4mm; padding: 2.4mm 1.8mm; text-align: center; }
.flow .step .no { font-size: 7pt; font-weight: 800; color: #f5a623; letter-spacing: .6pt; }
.flow .step .t { font-size: 9.4pt; font-weight: 700; color: #0b2a63; margin: .8mm 0 .4mm; }
.flow .step .s { font-size: 7.2pt; color: #6a7c95; line-height: 1.5; }
.flow .arrow { flex: none; display: flex; align-items: center; color: #f5a623; font-weight: 800; font-size: 10pt; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 4mm; }
.two-col.wide-left { grid-template-columns: 1.15fr .85fr; }
.two-col.wide-right { grid-template-columns: .82fr 1.18fr; }
.toc-row { display: flex; align-items: baseline; gap: 2.2mm; padding: 2.9mm 0; border-bottom: 0.22mm solid #edf1f7; }
.toc-no { font-size: 8pt; font-weight: 800; color: #f5a623; width: 7mm; }
.toc-main { min-width: 0; }
.toc-title { font-size: 10pt; font-weight: 700; color: #0b2a63; }
.toc-desc { font-size: 7.8pt; color: #7b8ba0; margin-top: .6mm; }
.toc-dots { flex: 1; border-bottom: 0.35mm dotted #b8c6d8; transform: translateY(-1.1mm); }
.toc-page { font-size: 9pt; font-weight: 800; color: #1451c4; }
.divider { height: 0.25mm; background: #e4ebf5; margin: 3mm 0; }
.pill-row { display: flex; gap: 1.6mm; flex-wrap: wrap; }
.pill { padding: 1mm 2.6mm; border-radius: 1.6mm; font-size: 8.2pt; font-weight: 600; background: #eef4ff; color: #1451c4; }
.pill.dark { background: rgba(255,255,255,.12); color: #fff; border: .2mm solid rgba(255,255,255,.22); }
.quote { font-size: 10.2pt; line-height: 1.8; color: #0b2a63; font-weight: 600; border-left: 1.2mm solid #f5a623; padding: 1mm 0 1mm 3.6mm; margin: 3mm 0; }
.kv { display: grid; grid-template-columns: 22mm 1fr; gap: 1.2mm 2mm; font-size: 8.8pt; line-height: 1.65; color: #33475f; }
.kv .k { color: #7b8ba0; }
.kv .v { color: #0b2a63; font-weight: 600; }

/* page-specific density tuning (applied only to the page that owns the class) */
.pg2 .stat { padding: 3.8mm 3.8mm; }
.pg2 .toc-row { padding: 3.05mm 0; }
.pg3 .card { padding: 3.7mm 4mm; }
.pg3 .card p { font-size: 9.05pt; line-height: 1.78; }
.pg3 .card h3 { font-size: 10.4pt; margin-bottom: 1.5mm; }
.pg4 .table td { padding: 2.25mm 2.4mm; font-size: 8.8pt; }
.pg5 .bullets li { font-size: 9.65pt; line-height: 1.8; margin-bottom: 1.55mm; }
.pg5 .h2 { font-size: 13pt; }
.pg7 .lead { font-size: 10.1pt; }
.pg7 .card { padding: 3.5mm 3.8mm; }
.pg7 .card p { font-size: 8.95pt; line-height: 1.76; }
.pg7 .card h3 { font-size: 10.2pt; }
.pg11 .wstep { display: flex; gap: 3.6mm; padding: 3.05mm 0; border-bottom: .22mm solid #edf1f7; }
.pg11 .wstep .wt { font-size: 10.8pt; font-weight: 700; color: #0b2a63; margin-bottom: 1mm; }
.pg11 .wstep .wd { font-size: 9.25pt; line-height: 1.78; color: #3d5068; }
.pg11 .note, .pg11 .callout { font-size: 9.05pt; line-height: 1.78; }
.pg12 .card { padding: 3.5mm 3.8mm; }
.pg12 .card p { font-size: 9pt; line-height: 1.76; }
.pg12 .bullets li { font-size: 9.25pt; line-height: 1.78; }
.pg13 .table td { padding: 2.15mm 2.4mm; font-size: 8.8pt; }
.pg13 .tag { font-size: 7.85pt; padding: .9mm 2.2mm; margin: 0 1.3mm 1.3mm 0; }
.pg15 .card p { font-size: 9.45pt; line-height: 1.8; }
.pg15 .card.ice p { font-size: 9.35pt; }
.pg17 .card p { line-height: 1.75; }

/* Cover */
.cover { background: radial-gradient(120% 85% at 78% 12%, #1d62d6 0%, #0d3f99 38%, #081f4d 78%, #05142f 100%); color: #fff; }
.cover .glow1 { position: absolute; right: -40mm; top: -45mm; width: 150mm; height: 150mm; border-radius: 50%; background: radial-gradient(circle, rgba(78,140,232,.45), rgba(78,140,232,0) 68%); }
.cover .glow2 { position: absolute; left: -30mm; bottom: 30mm; width: 120mm; height: 120mm; border-radius: 50%; background: radial-gradient(circle, rgba(245,166,35,.18), rgba(245,166,35,0) 70%); }
.cover .gridlines { position: absolute; inset: 0; background-image: linear-gradient(rgba(255,255,255,.045) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.045) 1px, transparent 1px); background-size: 12mm 12mm; }
.cov-top { position: absolute; top: 13mm; left: 16mm; right: 16mm; display: flex; align-items: center; gap: 3.4mm; z-index: 3; }
.cov-logo { width: 14mm; height: 14mm; border-radius: 3.4mm; background: #fff; display: flex; align-items: center; justify-content: center; box-shadow: 0 1.5mm 5mm rgba(0,0,0,.25); }
.cov-logo img { width: 10.2mm; height: 10.2mm; object-fit: contain; }
.cov-brand { font-size: 11pt; font-weight: 700; letter-spacing: .6pt; }
.cov-brand small { display: block; font-size: 6.8pt; font-weight: 500; letter-spacing: 1.6pt; color: #b9d0f2; margin-top: .8mm; }
.cov-ed { margin-left: auto; font-size: 8.2pt; color: #cfe0fa; letter-spacing: .8pt; border: .25mm solid rgba(255,255,255,.28); padding: 1.4mm 3.4mm; border-radius: 5mm; background: rgba(255,255,255,.06); }
.cov-main { position: absolute; top: 47mm; left: 16mm; width: 145mm; z-index: 3; }
.cov-kick { font-size: 7.6pt; letter-spacing: 2.6pt; color: #f5a623; font-weight: 700; margin-bottom: 4mm; }
.cov-title { font-size: 40pt; font-weight: 800; line-height: 1.2; letter-spacing: 1pt; margin: 0; text-shadow: 0 1.5mm 6mm rgba(0,0,0,.22); }
.cov-title span { color: #fff; }
.cov-en { font-size: 9.6pt; letter-spacing: 3.4pt; color: #9fc0ef; font-weight: 600; margin-top: 3.5mm; }
.cov-line { width: 18mm; height: 1.2mm; background: #f5a623; border-radius: 1mm; margin: 6mm 0 5mm; }
.cov-tag { font-size: 17pt; line-height: 1.55; font-weight: 300; color: #e8f1ff; }
.cov-tag b { font-weight: 800; color: #fff; }
.cov-pills { margin-top: 6mm; display: flex; flex-wrap: wrap; gap: 1.8mm; }
.cov-pill { font-size: 8pt; padding: 1.1mm 3mm; border-radius: 5mm; background: rgba(255,255,255,.1); border: .22mm solid rgba(255,255,255,.2); color: #e9f2ff; }
.cov-meta { position: absolute; left: 16mm; top: 151mm; font-size: 8pt; color: #a9c3e9; letter-spacing: .8pt; z-index: 3; }
.cov-shot { position: absolute; left: 21mm; top: 171mm; width: 200mm; transform: rotate(-2deg); transform-origin: top left; z-index: 4; background: #fff; border-radius: 3.2mm; padding: 2mm; box-shadow: 0 6mm 18mm rgba(0,0,0,.45); }
.cov-shot img { display: block; width: 100%; border-radius: 2.2mm; }
.cov-shot-tag { position: absolute; right: 10mm; top: 162mm; z-index: 5; background: #f5a623; color: #14243d; font-size: 8pt; font-weight: 800; padding: 1.6mm 3.2mm; border-radius: 1.6mm; transform: rotate(3deg); box-shadow: 0 2mm 6mm rgba(0,0,0,.25); }

/* dark back cover */
.back { background: radial-gradient(110% 90% at 20% 0%, #1b5ac6 0%, #0c3a8e 40%, #061c46 85%); color: #fff; }
.back .glow1 { position: absolute; right: -30mm; bottom: -30mm; width: 160mm; height: 160mm; border-radius: 50%; background: radial-gradient(circle, rgba(245,166,35,.18), rgba(245,166,35,0) 70%); }
.back-inner { position: absolute; top: 26mm; left: 20mm; right: 20mm; bottom: 20mm; display: flex; flex-direction: column; }
.back-logo { width: 16mm; height: 16mm; border-radius: 4mm; background: #fff; display: flex; align-items: center; justify-content: center; margin-bottom: 6mm; }
.back-logo img { width: 11.5mm; height: 11.5mm; object-fit: contain; }
.back h1 { font-size: 27pt; line-height: 1.35; font-weight: 800; margin: 0 0 4mm; }
.back .bl { font-size: 11pt; line-height: 1.9; color: #d7e6fb; margin-bottom: 8mm; }
.back .qr-card { display: flex; align-items: center; gap: 5mm; background: rgba(255,255,255,.07); border: .25mm solid rgba(255,255,255,.18); border-radius: 3mm; padding: 4mm 5mm; margin-bottom: 7mm; }
.back .qr-box { width: 27mm; height: 27mm; background: #fff; border-radius: 2mm; padding: 1.6mm; }
.back .qr-box img { width: 100%; height: 100%; display: block; }
.back .qr-text .t { font-size: 10pt; font-weight: 700; margin-bottom: 1.2mm; }
.back .qr-text .s { font-size: 8.2pt; color: #b9d0f2; line-height: 1.7; word-break: break-all; }
.back .fine { font-size: 7.4pt; line-height: 1.75; color: #9db8de; margin-top: auto; border-top: .25mm solid rgba(255,255,255,.14); padding-top: 3.5mm; }
.back .pill-row { margin-top: 2mm; }
.back .tagline-en { font-size: 8pt; letter-spacing: 2.4pt; color: #9fc0ef; margin-bottom: 3mm; }
`;

const total = 18;
let pages = [];
const esc = (s) => s;
function page(no, section, body, cls = '') {
  pages.push(`<section class="page ${cls}">
  <div class="hdr"><div class="brand"><img src="${LOGO}"><span>蚁创云智慧标书系统</span></div><div class="sec">${section}</div></div>
  <div class="body">${body}</div>
  <div class="ftr"><span>AntsClouds Bidding System · 产品介绍与推广文案 · v0.1.0</span><span class="pno">第 ${String(no).padStart(2, '0')} 页 / 共 ${total} 页</span></div>
</section>`);
}

/* ---------- P1 Cover ---------- */
pages.push(`<section class="page cover">
  <div class="glow1"></div><div class="glow2"></div><div class="gridlines"></div>
  <div class="cov-top"><div class="cov-logo"><img src="${LOGO}"></div><div class="cov-brand">蚁创云 · AntsClouds<small>ANTS CLOUDS BIDDING SYSTEM</small></div><div class="cov-ed">产品介绍 · 界面实拍 · 推广文案</div></div>
  <div class="cov-main">
    <div class="cov-kick">SMART BIDDING WORKBENCH · 2026</div>
    <h1 class="cov-title">蚁创云<br>智慧标书系统</h1>
    <div class="cov-en">ANTS CLOUDS BIDDING SYSTEM</div>
    <div class="cov-line"></div>
    <div class="cov-tag">从「找标」到「交标」，<br><b>一体化 AI 标书工作台</b></div>
    <div class="cov-pills"><span class="cov-pill">商机监测</span><span class="cov-pill">招标解析</span><span class="cov-pill">AI 编标</span><span class="cov-pill">多维查重</span><span class="cov-pill">废标风控</span><span class="cov-pill">一键成稿</span></div>
  </div>
  <div class="cov-meta">Windows x64 桌面端　·　v0.1.0　·　2026.12　·　开源许可 AGPL-3.0</div>
  <div class="cov-shot-tag">真实界面 · 实拍</div>
  <div class="cov-shot"><img src="${SHOT.monitor}"></div>
</section>`);

/* ---------- P2 Contents & overview ---------- */
page(2, 'CONTENTS / 目录与速览', `
  <div class="kicker"><i></i>CONTENTS</div>
  <div class="h1">本册导览</div>
  <div class="two-col wide-left" style="margin-top:2mm;">
    <div>
      ${[
        ['01', '产品概览', '一个工作台，贯通投标全流程', '03'],
        ['02', '用户与价值', '为认真做标书的人减掉重复劳动', '04'],
        ['03', '功能全景', '找标 · 管标 · 读标 · 写标 · 查标 · 交标', '05'],
        ['04', '界面实拍', '真实运行界面精选与解读', '09'],
        ['05', '典型工作流', '五步走完一份标书', '11'],
        ['06', '技术、安全与隐私', '本地优先的桌面架构', '12'],
        ['07', '产品规格与版本', '系统要求、能力清单与边界', '13'],
        ['08', '推广宣传文案', '标语、简介、长文、短视频与话术', '14'],
        ['09', '关于与获取', '开源许可、反馈渠道与声明', '18'],
      ].map(([no, title, desc, pg]) => `<div class="toc-row"><div class="toc-no">${no}</div><div class="toc-main"><div class="toc-title">${title}</div><div class="toc-desc">${desc}</div></div><div class="toc-dots"></div><div class="toc-page">${pg}</div></div>`).join('')}
    </div>
    <div>
      <div class="card" style="padding:4.2mm 4.4mm;">
        <div class="kicker" style="margin-bottom:2.4mm;"><i></i>PRODUCT SNAPSHOT</div>
        <div class="h2" style="margin-bottom:3mm;"><span class="bar"></span>产品速览</div>
        <div class="kv">
          <div class="k">中文名称</div><div class="v">蚁创云智慧标书系统</div>
          <div class="k">英文名称</div><div class="v">AntsClouds Bidding System</div>
          <div class="k">产品形态</div><div class="v">桌面客户端 · 单机应用</div>
          <div class="k">运行平台</div><div class="v">Windows x64（v0.1.0）</div>
          <div class="k">版本</div><div class="v">v0.1.0 · 候选发布版</div>
          <div class="k">开源许可</div><div class="v">GNU AGPL-3.0</div>
          <div class="k">模型方式</div><div class="v">用户自选服务商 / 自带 API Key</div>
          <div class="k">数据存储</div><div class="v">本机 SQLite + 本地工作区</div>
          <div class="k">仓库</div><div class="v mono" style="font-weight:500;font-size:7.6pt;">github.com/antcloudsman/<br>AntsCloudsBidding</div>
        </div>
      </div>
      <div class="card ice" style="margin-top:3.4mm;">
        <p style="font-size:8.4pt;"><b style="color:#0b2a63;">本册截图说明</b><br>全部界面截图来自 v0.1.0 打包版实际运行（Windows x64，2026-12-19）。其中招标文件、投标文件与企业资信信息均为虚构演示数据，仅用于展示产品能力；公告列表为公开招采信息。</p>
      </div>
    </div>
  </div>
  <div class="divider"></div>
  <div class="grid4">
    <div class="stat"><div class="num">6</div><div class="lbl">大业务环节</div><div class="sub">找标 · 管标 · 读标 · 写标 · 查标 · 交标</div></div>
    <div class="stat"><div class="num">4</div><div class="lbl">维标书查重</div><div class="sub">元数据 · 目录 · 正文 · 图片</div></div>
    <div class="stat"><div class="num">3</div><div class="lbl">类知识资产</div><div class="sub">文档知识库 · 图片知识库 · 资信库</div></div>
    <div class="stat"><div class="num">1</div><div class="lbl">个本地工作台</div><div class="sub">项目隔离 · 版本可溯 · 一键导出</div></div>
  </div>
  <div class="quote" style="margin:4.2mm 0 0;font-size:11pt;">让每一份标书，都有备而来。<span style="font-size:8.2pt;font-weight:400;color:#6a7c95;margin-left:2mm;">—— 蚁创云智慧标书系统 · v0.1.0</span></div>
`, 'pg2');

/* ---------- P3 Product overview ---------- */
page(3, '01 / PRODUCT OVERVIEW · 产品概览', `
  <div class="kicker"><i></i>01 / PRODUCT OVERVIEW</div>
  <div class="h1">一个工作台，<em>贯通投标全流程</em></div>
  <p class="lead">蚁创云智慧标书系统（AntsClouds Bidding System）是一款面向投标业务的一体化桌面智能工作台。它把分散在多个网页与工具里的「找标、判标、读标、写标、查标、交标」收进同一条工作流：从海量招标公告中发现商机，到解析招标文件、生成目录与正文，再到查重、废标与暗标检查，最后导出规范 Word 标书——让标书生产从“人找信息、人盯格式”，升级为“系统组织、人做决策”。</p>
  <div class="grid2">
    <div class="card"><h3><span class="num-badge">1</span>全链路闭环</h3><p>商机监测 → 项目全流程 → 招标解析 → 标书编制 → 标书检查 → 一键导出。同一项目主线下完成，不再来回切换工具与手工搬运内容。</p></div>
    <div class="card"><h3><span class="num-badge">2</span>本地工作台</h3><p>Electron 桌面客户端 + 本地 SQLite/文件工作区。项目绑定、工作区快照、项目档保存与恢复，多项目隔离，数据留在本机。</p></div>
    <div class="card"><h3><span class="num-badge">3</span>AI 深度协作</h3><p>目录生成、全局事实、正文编写、商务模版填写、废标/错别字/逻辑检查与复核均可由 AI 协作完成；支持多服务商与自定义 OpenAI 兼容接口。</p></div>
    <div class="card"><h3><span class="num-badge">4</span>交付级管控</h3><p>项目级必查项门禁、高风险问题阻塞、跳过检查留痕、检查结果随招标版本自动失效、导出模板与成稿导出，交付过程有据可查。</p></div>
  </div>
  <div style="margin-top:4.2mm;"><div class="h2"><span class="bar"></span>投标全流程，一条主线</div></div>
  <div class="flow">
    <div class="step"><div class="no">STEP 01</div><div class="t">找标</div><div class="s">监测公告<br>发现商机</div></div><div class="arrow">›</div>
    <div class="step"><div class="no">STEP 02</div><div class="t">管标</div><div class="s">项目建档<br>状态推进</div></div><div class="arrow">›</div>
    <div class="step"><div class="no">STEP 03</div><div class="t">读标</div><div class="s">招标解析<br>要点提取</div></div><div class="arrow">›</div>
    <div class="step"><div class="no">STEP 04</div><div class="t">写标</div><div class="s">目录正文<br>商务模版</div></div><div class="arrow">›</div>
    <div class="step"><div class="no">STEP 05</div><div class="t">查标</div><div class="s">查重 · 废标<br>暗标 · 门禁</div></div><div class="arrow">›</div>
    <div class="step"><div class="no">STEP 06</div><div class="t">交标</div><div class="s">模版导出<br>双层 PDF</div></div>
  </div>
  <div style="margin-top:3.6mm;"><div class="h2"><span class="bar"></span>我们的三条设计原则</div></div>
  <div class="grid3">
    <div class="card white"><h3><span class="num-badge navy">A</span>本地优先</h3><p>项目数据、文件与记录保存在本机；能离线完成的文档处理与检查，不依赖云端。</p></div>
    <div class="card white"><h3><span class="num-badge navy">B</span>人机协同</h3><p>AI 负责起草与提示，选标段、确认目录、确认商务字段、最终提交等关键决策始终由人拍板。</p></div>
    <div class="card white"><h3><span class="num-badge navy">C</span>交付可验</h3><p>检查门禁、版本失效、跳过原因留痕、导出产物登记，让每一次交付都有据可查。</p></div>
  </div>
  <div class="quote" style="margin:3.4mm 0 0;">“把时间留给策略，把繁琐交给蚂蚁。”<span style="font-size:8.2pt;font-weight:400;color:#6a7c95;margin-left:2mm;">—— 蚁创云的产品初心：做投标人的“副驾驶”，而不是替考者。</span></div>
`, 'pg3');

/* ---------- P4 Users / pain points ---------- */
page(4, '02 / WHO IT\'S FOR · 用户与价值', `
  <div class="kicker"><i></i>02 / WHO IT'S FOR</div>
  <div class="h1">为认真做标书的人，<em>减掉重复劳动</em></div>
  <p class="lead">无论你是独立投标专员，还是需要同时跟进多个项目的经营团队，蚁创云都能把重复、耗时、易出错的环节标准化，把人的精力留给策略判断与内容打磨。</p>
  <div class="grid4" style="margin-bottom:3.6mm;">
    <div class="card white"><h3 style="font-size:9.2pt;">投标专员 / 标书团队</h3><p style="font-size:8.2pt;">从找标到成稿，一个人也能有条不紊地管理完整流程。</p></div>
    <div class="card white"><h3 style="font-size:9.2pt;">中小企业经营负责人</h3><p style="font-size:8.2pt;">不再被格式与流程卡住，把精力放在业务与报价决策上。</p></div>
    <div class="card white"><h3 style="font-size:9.2pt;">咨询 / 代理机构</h3><p style="font-size:8.2pt;">批量为客户编制和检查标书，项目档隔离不同客户与标段。</p></div>
    <div class="card white"><h3 style="font-size:9.2pt;">可研报告编制团队</h3><p style="font-size:8.2pt;">资料分析、目录、关键参数与章节内容一体化编制。</p></div>
  </div>
  <div class="h2"><span class="bar"></span>常见痛点，对应解法</div>
  <table class="table">
    <tr><th style="width:26%;">你的日常</th><th style="width:42%;">蚁创云怎么解</th><th>带来的改变</th></tr>
    <tr><td><b>公告散落在多个网站，靠人盯</b></td><td>内置监测引擎；关键词、公告类型、发布时间筛选；监测订阅与站内收件箱</td><td>商机集中发现、及时建档，不再大海捞针</td></tr>
    <tr><td><b>招标文件动辄数百页，要点难提取</b></td><td>本地解析招标文件；多标段识别；解析「项目信息、资格、评分、废标项、暗标要求」等任务</td><td>关键条款结构化呈现，投标范围有据可依</td></tr>
    <tr><td><b>目录、正文从零写，时间不够用</b></td><td>AI 生成目录与正文、全局事实、商务模版填写；支持导入已有方案继续优化扩写</td><td>快速形成完整初稿，把时间还给内容打磨</td></tr>
    <tr><td><b>资质、业绩、人员材料东一份西一份</b></td><td>资信库（企业/资质/员工/业绩/财务）、文档知识库、图片知识库</td><td>沉淀为可复用资产，投标时随取随用</td></tr>
    <tr><td><b>怕查重、怕废标、怕暗标不合规</b></td><td>标书查重（四维）、废标项检查、暗标合规检查、错别字与逻辑检查；项目级检查门禁</td><td>提交前发现并处理风险，交付更有底气</td></tr>
    <tr><td><b>格式反复调、导出麻烦、多项目易混</b></td><td>模版设置与实时 Word 样张预览；一键导出 Word；项目档隔离与批量导出</td><td>统一版式、一键成稿、项目边界清晰</td></tr>
  </table>
  <div class="grid3" style="margin-top:3.4mm;">
    <div class="card"><h3 style="font-size:9.6pt;">以前 · 手工串联</h3><p>公告靠人刷、目录靠手搭、正文靠熬夜、格式靠反复调、风险靠经验与运气。</p></div>
    <div class="card ice"><h3 style="font-size:9.6pt;">现在 · 工作台协同</h3><p>商机集中看、目录按评分规划、正文协作起草、版式模板化、风险有门禁把关。</p></div>
    <div class="card warm"><h3 style="font-size:9.6pt;">我们不做 · 三条边界</h3><p>不承诺中标或通过率；不替代人工复核与决策；不内置、不代理、不转售模型额度。</p></div>
  </div>
  <div class="callout" style="margin-top:3.2mm;"><b>我们的态度：</b>AI 是副驾驶，不是替考者。系统负责组织流程、起草内容与提示风险；最终结论、报价与提交，由人来判断并负责。</div>
`, 'pg4');

/* ---------- P5 Feature: bid monitoring & project ---------- */
page(5, '03 / CAPABILITIES · 功能全景（一）', `
  <div class="kicker"><i></i>03 / CAPABILITIES · 引擎与项目</div>
  <div class="h1">找标有雷达，<em>管标有章法</em></div>
  <div class="two-col" style="margin-bottom:2.8mm;">
    <div><div class="h2"><span class="bar"></span>商机监测 · 不错过值得投的标</div>
      <ul class="bullets">
        <li><b>内置监测引擎</b>：随客户端启动的本地招采监测服务，无需另装浏览器插件。</li>
        <li><b>多维检索</b>：关键词、公告类型（招标/采购意向/招标计划/变更/中标等）与发布时间过滤。</li>
        <li><b>转投标项目</b>：看中公告一键转为项目，缴费状态、跟进阶段全程留痕。</li>
        <li><b>监测订阅与收件箱</b>：按关注词筛选新公告，命中项进入收件箱，人工审核后再提交 AI 生成。</li>
      </ul></div>
    <div><div class="h2"><span class="bar"></span>项目全流程 · 每一步都有据可查</div>
      <ul class="bullets">
        <li><b>项目生命周期</b>：待评估 → 确认跟进 → 上传招标文件 → 分析 → 编制 → 检查 → 导出，状态清晰、非法流转被拒。</li>
        <li><b>门禁内建</b>：缴费状态、招标文件上传、必查项未通过时，标记完成与导出均会被阻止并给出原因。</li>
        <li><b>版本与影响分析</b>：重新上传招标文件生成新版本，自动对比新增/删除行与受影响章节。</li>
        <li><b>项目档</b>：工作区同一时间只容纳一个项目；另存为档案后可切换、恢复，并支持按项目批量导出 Word。</li>
      </ul></div>
  </div>
  <figure class="shot"><img src="${SHOT.monitor}"><figcaption><span><b>界面实拍 · 商机监测</b>　公开招标公告列表 + 关键词/类型/时间筛选 + 投标项目卡片（已确认跟进、上传招标文件、抓取附件、缴费确认等）</span><span>v0.1.0 · Windows x64</span></figcaption></figure>
  <p class="small" style="margin-top:2.2mm;">截图为本机监测引擎运行中状态（界面显示版本 2.3.1，当时本机公告库 33,645 条、第 1 / 1683 页）；公告数量与内容随招标源更新而变化。上方为公开招标信息，下方为投标项目卡片。</p>
`, 'pg5');

/* ---------- P6 Feature: read / write ---------- */
page(6, '03 / CAPABILITIES · 功能全景（二）', `
  <div class="kicker"><i></i>03 / CAPABILITIES · 招标解析与标书编制</div>
  <div class="h1">招标文件进，<em>成稿标书出</em></div>
  <div class="grid3" style="margin-bottom:2.8mm;">
    <div class="card"><h3><span class="num-badge navy">读</span>招标文件解析</h3>
      <ul class="bullets blue tight">
        <li>支持上传 <b>.docx / .doc / .wps</b> 等格式招标文件，本地转换为 Markdown 并展示原文。</li>
        <li>多标段识别：自动拆段提取标段候选，选择本次投标范围。</li>
        <li>解析任务覆盖项目信息、资格要求、评分项、废标项、暗标要求等。</li>
        <li>解析结果可复用到废标项检查、暗标检查与后续编制。</li>
      </ul></div>
    <div class="card"><h3><span class="num-badge navy">写</span>技术标与商务标</h3>
      <ul class="bullets blue tight">
        <li><b>目录生成 V2</b>：解析技术评分项 → 评分规划 → 叶子数量分配 → 人工确认目录 → 子目录生成与审核。</li>
        <li><b>全局事实与正文</b>：先沉淀项目事实，再逐节生成受限格式正文；支持暂停/继续、单节重做与失效章节重生成。</li>
        <li><b>商务模版</b>：按模版字段填写、插入资信图片、编制规则与页码。</li>
        <li><b>原方案优化</b>：导入已有技术方案，在保留体系的基础上扩写与优化。</li>
        <li><b>AI 调整</b>：用自然语言修改目录与章节，调整后自动衔接后续流程。</li>
      </ul></div>
    <div class="card warm"><h3><span class="num-badge amber">研</span>可行性研究报告 <span class="tag amber" style="margin-left:1mm;">Beta</span></h3>
      <ul class="bullets blue tight">
        <li>与投标文件并列的独立工作区，面向项目立项与可研编制场景。</li>
        <li>导入多份项目资料 → AI 资料分析 → 报告目录 → 关键参数 → 章节内容 → 导出成稿。</li>
        <li>支持项目信息维护（项目名称、建设单位、投资规模等），目录与章节可编辑。</li>
      </ul>
      <p class="small" style="margin-top:1.6mm;color:#8a6a2a;">提示：可研报告为 Beta 能力，生成内容同样需要人工复核后使用。</p>
    </div>
  </div>
  <figure class="shot"><img src="${SHOT.plan}"><figcaption><span><b>界面实拍 · 投标文件（招标文件）</b>　上传招标文件后本地解析为 Markdown 并按原文结构渲染，左侧展示文件信息与字数，可删除/继续上传或切换预览</span><span>演示数据 · 虚构招标文件</span></figcaption></figure>
`);

/* ---------- P7 Duplicate check ---------- */
page(7, '03 / CAPABILITIES · 功能全景（三）', `
  <div class="kicker"><i></i>03 / CAPABILITIES · 标书查重</div>
  <div class="h1">四个维度，<em>让重复无处藏身</em></div>
  <p class="lead">标书查重面向“多份投标文件互相比对”的真实场景：从隐藏元数据到目录结构、正文段落与图片哈希，四个维度一次筛查。可选上传招标文件，多份投标文件正常引用招标文件的内容不计入重复。</p>
  <div class="grid4" style="margin-bottom:3mm;">
    <div class="card"><h3><span class="num-badge">01</span>元数据</h3><p>检查设备、账号、编辑时间、作者、修订记录等隐藏信息，定位“同设备/同用户/时间相近”的异常。</p></div>
    <div class="card"><h3><span class="num-badge">02</span>目录</h3><p>比对章节结构与标题顺序，识别模板化复制与相似目录，给出目录重复清单。</p></div>
    <div class="card"><h3><span class="num-badge">03</span>正文</h3><p>筛查段落、表格和关键描述的重复内容，A/B 双方逐句对照，支持翻页查看。</p></div>
    <div class="card"><h3><span class="num-badge">04</span>图片</h3><p>对原图做哈希校验，定位完全一致的图片。</p></div>
  </div>
  <figure class="shot"><img src="${SHOT.dupContent}"><figcaption><span><b>界面实拍 · 查重结果（正文）</b>　示例中两份虚构投标文件检出 5 条重复句子；每条标注 A/B 来源，支持导出 Excel 留档</span><span>演示数据 · 虚构文件</span></figcaption></figure>
  <p class="small" style="margin-top:2.2mm;">注：图片维度基于哈希校验，只能识别同一张原图；截图、压缩、二次编辑后的相似图片无法识别。以上为演示数据，不代表真实项目结果；查重结果为辅助提示，是否构成抄袭或违规需由人工判定。</p>
  <div class="grid3" style="margin-top:3mm;">
    <div class="card white"><h3><span class="num-badge">A</span>提交前自查</h3><p>元数据看“是谁写的”，目录/正文看“是否雷同”，逐句对照后修改表述，降低雷同风险。</p></div>
    <div class="card white"><h3><span class="num-badge">B</span>多份互查</h3><p>一次上传多份投标文件，A/B 对照定位重复章节与句子；可选上传招标文件排除正常引用。</p></div>
    <div class="card white"><h3><span class="num-badge">C</span>留档与协作</h3><p>查重结果可导出 Excel 供团队复核与整改跟踪；检查结果同步到项目门禁。</p></div>
  </div>
`, 'pg7');

/* ---------- P8 Compliance checks & gate ---------- */
page(8, '03 / CAPABILITIES · 功能全景（四）', `
  <div class="kicker"><i></i>03 / CAPABILITIES · 合规检查与门禁</div>
  <div class="h1">把风险，<em>留在提交之前</em></div>
  <div class="two-col wide-left">
    <div>
      <div class="h2"><span class="bar"></span>废标项检查</div>
      <ul class="bullets">
        <li>上传招标文件与投标文件，逐条核对资格、响应格式与强制性要求，定位投标文件中的风险证据。</li>
        <li>同时提供错别字、逻辑谬误检查（可选开关）；结果可导出 Excel。</li>
        <li>检查结果自动同步到项目检查门禁，高风险问题未处理将阻塞导出。</li>
      </ul>
      <div class="h2" style="margin-top:2.6mm;"><span class="bar"></span>暗标合规检查</div>
      <ul class="bullets">
        <li>针对技术标 .docx 检查匿名性与排版格式合规（如公司名称、页眉页脚、字体字号等规则），支持预设管理。</li>
        <li>检查与修复都在<b>副本</b>上进行，不改动原文件；修复后可再次复核，结果留存。</li>
        <li>支持规则说明与 AI 复核；图片/截图内的文字无法自动识别，需人工核对。</li>
      </ul>
      <div class="h2" style="margin-top:2.6mm;"><span class="bar"></span>项目级检查门禁</div>
      <ul class="bullets">
        <li>每个项目可配置必查项（暗标合规、废标项、查重，可增减错别字/逻辑）；减少必查项需二次确认。</li>
        <li>未检查阻止“标记完成/导出”；高风险问题阻塞；确需跳过时必须填写原因并入项目事件留痕。</li>
        <li>检查结果与招标版本绑定，换版后旧结论自动失效，避免“用旧检查放行新标书”。</li>
      </ul>
    </div>
    <div>
      <figure class="shot" style="margin-top:1mm;"><img src="${SHOT.dupOutline}"><figcaption><span><b>界面实拍 · 查重结果（目录）</b>　按目录维度列出重复章节，A/B 文件一目了然</span></figcaption></figure>
      <div class="callout" style="margin-top:3mm;"><b>还有 AI 评标（模拟）：</b>对标书进行模拟评审与打分，出具评标报告，帮助团队在提交前从评委视角发现短板。</div>
      <div class="note" style="margin-top:3mm;"><b>说明：</b>合规检查是辅助工具，不构成法律意见或评标结论；最终以招标文件原文与人工复核为准。</div>
    </div>
  </div>
  <figure class="shot" style="width:168mm;margin:2.8mm auto 0;"><img src="${SHOT.clause}"><figcaption><span><b>界面实拍 · 招标监测 → 废标条款库</b>　解析出的无效投标/废标项条款自动沉淀入库，可按分类查看并用于风险补全与跨项目复用</span></figcaption></figure>
`);

/* ---------- P9 Templates & delivery ---------- */
page(9, '04 / REAL SCREENS · 界面实拍（一）', `
  <div class="kicker"><i></i>04 / REAL SCREENS · 模版与交付</div>
  <div class="h1">好内容，也要<em>好版式</em></div>
  <p class="lead">模版设置让你像搭积木一样配置标书的“样子”：从系统预设出发，一键复制成自己的模版，右侧实时生成 Word 样张预览，改一处配置、看一处效果。</p>
  <div class="grid3" style="margin-bottom:2.6mm;">
    <div class="card"><h3>预设模板</h3><p>内置「标准投标简版」「A4 图文版」「A3 横版图文」等系统预设，覆盖常见投标版式；复制后即可自由调整。</p></div>
    <div class="card"><h3>实时样张</h3><p>页面、页边距、标题、正文、表格、图片等版式参数所见即所得，实时渲染 Word 样张。</p></div>
    <div class="card"><h3>Word 成稿</h3><p>按模板导出规范 Word；支持项目档批量导出与导出产物登记留痕，便于版本与交付管理。</p></div>
  </div>
  <figure class="shot"><img src="${SHOT.template}"><figcaption><span><b>界面实拍 · 模版设置</b>　左侧模板列表（系统预设 + 我的模板），右侧实时 Word 样张预览；所见即所得</span><span>演示环境</span></figcaption></figure>
  <div class="two-col" style="margin-top:2.8mm;">
    <div><div class="h2"><span class="bar"></span>Word 批量转换（双层 PDF、图片）</div><p class="p" style="font-size:8.8pt;">把 Word 批量转换为可搜索、可复制的双层 PDF，或按页输出 150 dpi JPG 图片。PDF 在图片下叠加对齐文字层，并按标题生成书签；自动调用本机 Microsoft Word、WPS Office 或 LibreOffice。可选下载 OCR 组件，让文档内图片（证书、扫描件）中的文字也可搜索。</p></div>
    <div><figure class="shot"><img src="${SHOT.convert}"><figcaption><span><b>界面实拍 · Word 批量转换</b></span></figcaption></figure></div>
  </div>
`);

/* ---------- P10 Knowledge assets ---------- */
page(10, '04 / REAL SCREENS · 界面实拍（二）', `
  <div class="kicker"><i></i>04 / REAL SCREENS · 知识资产</div>
  <div class="h1">让每一次投标，<em>都沉淀为下一次的底气</em></div>
  <div class="h2"><span class="bar"></span>资信库 · 企业级投标资料中台</div>
  <p class="p" style="font-size:9.2pt;">集中维护企业的资信数据与原始图片：基本信息、公司介绍、资质证书、员工、项目业绩、财务信息、其他资料与水印设置，所有字段按需选择录入，帮助商务标与资信响应快速取材。</p>
  <div class="pill-row" style="margin-bottom:2.4mm;"><span class="tag">系统密钥环加密</span><span class="tag">优先加密 / 严格加密</span><span class="tag">资质 · 员工 · 业绩</span><span class="tag">用于商务标与资信响应</span></div>
  <figure class="shot"><img src="${SHOT.credential}"><figcaption><span><b>界面实拍 · 资信库</b>　演示公司「云岭数科信息技术有限公司（演示）」：企业信息、3 名员工、2 项业绩与加密状态提示（虚构数据）</span><span>v0.1.0 · Windows x64</span></figcaption></figure>
  <div class="two-col" style="margin-top:3.4mm;gap:4.6mm;">
    <div>
      <div class="h2"><span class="bar"></span>废标条款库 · 风险条款的“经验复利”</div>
      <p class="p" style="font-size:9pt;">把解析出的“无效投标 / 废标项”条款自动沉淀入库，去重并统计来源次数。新项目解析完成后，可对照历史条款库识别“同类标书常见但本文件没写”的风险缺口，把过往经验变成团队资产。</p>
      <ul class="bullets tight" style="margin-top:1.2mm;"><li>自动沉淀：解析到无效投标/废标项条款即入库去重，同一标书重复解析不会重复计数。</li><li>来源计次：同一条款在不同标书出现次数清晰可见，识别高频风险条款。</li><li>风险补全 / 条款缺口：用历史条款库比对当前招标文件，提示可能遗漏的条款。</li></ul>
    </div>
    <div>
      <div class="h2"><span class="bar"></span>文档知识库与图片知识库</div>
      <div class="card" style="margin-bottom:2.4mm;"><h3>文档知识库</h3><p>按文件夹管理历史资料、案例素材与可复用知识条目，支持检索与上传；在标书编制时可作为参考资料引用，让 AI 写出更贴近企业实际的内容。</p></div>
      <div class="card"><h3>图片知识库</h3><p>管理图片素材、图示与视觉参考资料；结合资信库中的证书、业绩与人员图片，为标书配图与版面提供素材支撑。</p></div>
    </div>
  </div>
  <p class="small" style="margin-top:2.6mm;">注：上图为演示环境中的虚构企业数据；敏感字段（身份证号、银行账号等）默认优先使用系统密钥环加密存储，可在资信库中切换「严格加密」策略。条款库界面截图见第 8 页。</p>
`, 'pg10');

/* ---------- P11 Workflow ---------- */
page(11, '05 / WORKFLOW · 典型工作流', `
  <div class="kicker"><i></i>05 / WORKFLOW · 典型工作流</div>
  <div class="h1">五步，<em>走完一份标书</em></div>
  <p class="lead">蚁创云把“找标 → 解析 → 目录 → 正文 → 检查 → 导出”装进一条引导式工作流：每一步一个主按钮，需要你决策的地方明确停下等你确认，其余交给系统组织。</p>
  <div style="margin-top:1mm;">
    ${[
      ['01', '找标与建档', '进入「商机监测」，用关键词/类型/时间检索招标公告，或通过监测订阅从收件箱审核命中公告。看到值得投的标，一键转为投标项目并推进到“已确认跟进”。'],
      ['02', '上传与解析招标文件', '在项目上传招标文件（.docx/.doc/.wps），系统本地解析并展示原文；多标段项目按提示选择本次投标范围；按需运行投标解析任务（项目信息、资格、评分、废标项、暗标要求等）。'],
      ['03', '生成目录并确认', '“生成目录”按技术评分项规划目录结构与叶子数量，关键步骤等你确认（可勾选保留章节、调整属性与处理模式）；确认后继续生成子目录并审核，不满意可用自然语言让 AI 调整。'],
      ['04', '生成正文与商务标', '先生成全局事实，再逐节生成正文；可随时暂停/继续、单节重做或重生成失效章节。有商务模版时可填写字段、插入资信材料、编制规则与页码。所有 AI 产出请人工复核与润色。'],
      ['05', '检查、守门、导出', '导出前运行标书检查：查重（四维）、废标项、暗标合规、错别字/逻辑等；必查项未通过会被门禁阻止。确认通过后选择导出模板，一键导出 Word；需要时用“Word 批量转换”生成双层 PDF 或图片。'],
    ].map(([no, t, d]) => `<div class="wstep"><div style="flex:none;width:11mm;"><div style="width:9.6mm;height:9.6mm;border-radius:50%;background:linear-gradient(135deg,#1451c4,#4e8ce8);color:#fff;font-weight:800;font-size:9pt;display:flex;align-items:center;justify-content:center;">${no}</div></div><div><div class="wt">${t}</div><div class="wd">${d}</div></div></div>`).join('')}
  </div>
  <div class="two-col" style="margin-top:3.2mm;">
    <div class="note"><b>全程可暂停、可重来：</b>长任务支持暂停后继续（已完成的小节与正文会保留），单节修改、单节重做与重生成失效章节按需触发；任务与操作日志随项目留存。</div>
    <div class="callout"><b>人机分工：</b>系统负责组织流程、起草内容与提示风险；选标段、确认目录、确认商务模版字段、缴费与下载招标文件等关键决策始终由人完成。</div>
  </div>
  <div style="margin-top:3.2mm;"><div class="h2"><span class="bar"></span>关键节点，由你拍板</div></div>
  <div class="grid3">
    <div class="card white"><h3><span class="num-badge amber">1</span>选择投标范围</h3><p>多标段项目解析完成后，按标段行内单选，确认本次投标范围再进入目录与正文。</p></div>
    <div class="card white"><h3><span class="num-badge amber">2</span>确认目录方案</h3><p>一级目录生成后停在“需确认”，可勾选保留章节、调整属性与处理模式；确认后才继续展开。</p></div>
    <div class="card white"><h3><span class="num-badge amber">3</span>确认商务模版字段</h3><p>商务模版生成遇到需确认的字段值时进入待确认状态，提示你前往核对后再继续。</p></div>
  </div>
`, 'pg11');

/* ---------- P12 Tech & Security ---------- */
page(12, '06 / TECH · 技术、安全与隐私', `
  <div class="kicker"><i></i>06 / ARCHITECTURE · 技术与安全</div>
  <div class="h1">本地优先，<em>数据留在自己手里</em></div>
  <p class="lead">蚁创云是单机桌面应用：项目数据、招标文件、生成内容与导出产物都保存在你的电脑上。AI 能力通过你自行选择的模型服务获得，软件不内置、不代理、不转售模型额度。</p>
  <div class="grid2">
    <div class="card"><h3><span class="num-badge navy">A</span>桌面架构</h3>
      <p>Electron 41 桌面壳，React + TypeScript 渲染层；主进程负责业务服务与文件访问，渲染进程通过预加载桥（contextBridge）按白名单调用本地能力；未开启 Node 集成。内置招采监测引擎以本地独立进程运行，工作台与主界面隔离。</p></div>
    <div class="card"><h3><span class="num-badge navy">B</span>本地数据与可靠性</h3>
      <p>本地 SQLite（WAL、外键约束、忙等待超时）；导入/移除招标文件等破坏性操作采用事务暂存与回滚；工作区快照/槽位保存与恢复；所有用户数据位于用户目录，可自行备份或清除。</p></div>
    <div class="card"><h3><span class="num-badge navy">C</span>文档处理与导出</h3>
      <p>本地文档解析（docx / doc / wps / pdf / xlsx 等）；.NET 10 Open XML 助手负责 Word 导出与模版样张预览；文档转双层 PDF / 图片支持调用 Word、WPS 或 LibreOffice，可选 OCR 组件。</p></div>
    <div class="card"><h3><span class="num-badge navy">D</span>隐私与网络边界</h3>
      <p>默认不向维护者或第三方服务器上报数据。联网仅发生在：你配置的模型服务（发送任务所需文本/图片与你的 API Key）、公开招投标网站采集、检查 GitHub 更新、你启用的可选服务（如 MinerU 解析、Parallel 搜索等）。</p></div>
  </div>
  <div class="grid2" style="margin-top:3.2mm;">
    <div>
      <div class="h2"><span class="bar"></span>敏感数据保护</div>
      <ul class="bullets">
        <li><b>资信库敏感字段</b>（身份证号、银行账号等）：默认优先用系统密钥环加密存储（Windows 为 DPAPI），界面明确提示加密状态；可切换「严格加密」策略，无密钥环时拒绝保存。</li>
        <li><b>模型 API Key</b>：当前版本以本地配置文件保存（未加密）。请妥善保管本机账户与磁盘；我们计划在后续版本迁移到系统密钥环。</li>
        <li><b>AI 原始日志</b>：记录请求与响应前移除 Authorization / x-api-key 等凭据请求头。</li>
      </ul>
    </div>
    <div>
      <div class="h2"><span class="bar"></span>已停用的历史上报</div>
      <ul class="bullets blue">
        <li>AI 请求统计上报：已置空，不再发送。</li>
        <li>远端模型信息查询（analytics.agnet.top）：已停用。</li>
        <li>远端公告 / 广告 / 插件市场：本整合版本已停用对应远端服务。</li>
      </ul>
      <p class="small" style="margin-top:1mm;">完整说明见仓库 docs/PRIVACY.md。模型服务商、招标平台等第三方服务的数据处理以其各自隐私政策为准。</p>
    </div>
  </div>
  <div style="margin-top:3mm;"><div class="h2"><span class="bar"></span>可靠性四件套</div></div>
  <div class="grid4">
    <div class="card white"><h3 style="font-size:9.5pt;">单实例锁</h3><p>防止重复启动与多进程并发写同一份本地数据。</p></div>
    <div class="card white"><h3 style="font-size:9.5pt;">项目隔离</h3><p>工作区与项目绑定校验，切换前检查任务空闲，避免串项目。</p></div>
    <div class="card white"><h3 style="font-size:9.5pt;">事务回滚</h3><p>导入/替换失败时保留原件与旧状态，并清理暂存文件。</p></div>
    <div class="card white"><h3 style="font-size:9.5pt;">版本门禁</h3><p>招标文件换版后旧检查结论自动失效，必须按当前版本重新检查。</p></div>
  </div>
  <div class="note" style="margin-top:3mm;"><b>安全边界：</b>URL 同源与协议白名单（外部链接、登录窗口）· 导出打开文件类型白名单 · 远程图片/附件下载超时与大小上限 · 模型生成 HTML 转图隔离（CSP + 无脚本）· 数据变更事务回滚 · SQLite 完整性约束。</div>
`, 'pg12');

/* ---------- P13 Specs ---------- */
page(13, '07 / SPECIFICATIONS · 产品规格与版本', `
  <div class="kicker"><i></i>07 / SPECIFICATIONS · 规格说明</div>
  <div class="h1">产品规格与<em>版本说明</em></div>
  <div class="two-col wide-left">
    <div>
      <div class="h2"><span class="bar"></span>版本与运行环境</div>
      <table class="table" style="font-size:8.4pt;">
        <tr><td style="width:34%;color:#7b8ba0;">产品名称</td><td><b>蚁创云智慧标书系统</b>（AntsClouds Bidding System）</td></tr>
        <tr><td style="color:#7b8ba0;">当前版本</td><td>v0.1.0（候选发布版，2026-12）</td></tr>
        <tr><td style="color:#7b8ba0;">运行平台</td><td>Windows x64（win-unpacked 绿色版 / NSIS 安装包）</td></tr>
        <tr><td style="color:#7b8ba0;">客户端技术栈</td><td>Electron 41 · React · TypeScript · Vite · SQLite</td></tr>
        <tr><td style="color:#7b8ba0;">内置监测引擎</td><td>BidMonitor-AI 2.3.1（本地独立进程）</td></tr>
        <tr><td style="color:#7b8ba0;">Word 导出</td><td>Open XML 助手（.NET 10）</td></tr>
        <tr><td style="color:#7b8ba0;">开源许可</td><td>GNU AGPL-3.0（保留上游 NOTICE 归属声明）</td></tr>
        <tr><td style="color:#7b8ba0;">项目仓库</td><td class="mono" style="font-size:7.6pt;">github.com/antcloudsman/AntsCloudsBidding</td></tr>
      </table>
      <div class="h2" style="margin-top:3.6mm;"><span class="bar"></span>功能模块清单</div>
      <div class="pill-row" style="gap:1.4mm;">
        <span class="tag">商机监测</span><span class="tag">监测订阅</span><span class="tag">投标项目全流程</span><span class="tag">项目档</span><span class="tag">招标文件解析</span><span class="tag">技术方案编制</span><span class="tag">商务模版填写</span><span class="tag">规则与页码</span><span class="tag">原方案优化</span><span class="tag">AI 目录调整</span><span class="tag">模版设置</span><span class="tag">文档知识库</span><span class="tag">图片知识库</span><span class="tag">资信库</span><span class="tag">标书查重</span><span class="tag">废标项检查</span><span class="tag">暗标合规检查</span><span class="tag">AI 评标（模拟）</span><span class="tag">废标条款库</span><span class="tag">可行性研究报告（Beta）</span><span class="tag">Word 批量转双层 PDF / 图片</span><span class="tag">插件管理</span><span class="tag">精选资源</span>
      </div>
    </div>
    <div>
      <div class="h2"><span class="bar"></span>使用前提与说明</div>
      <ul class="bullets">
        <li><b>模型服务：</b>AI 相关能力需配置可用的文本/图像模型服务（例如官方 API、DeepSeek、火山方舟、Google AI Studio、自定义 OpenAI 兼容接口或本地 ComfyUI）；可使用你已有的 API Key。</li>
        <li><b>办公软件：</b>部分 Word/PDF 转换需要本机安装 Microsoft Word、WPS Office 或 LibreOffice；未安装时对应功能不可用或使用内置可用后端。</li>
        <li><b>人工把关：</b>AI 生成内容可能存在偏差或遗漏，必须由具备相应能力的人员审核；系统不构成法律意见或评标结论。</li>
        <li><b>网络：</b>招标公告采集与模型调用依赖网络；离线环境下可作为本地文档处理与检查工具使用（模型相关功能不可用）。</li>
      </ul>
      <div class="callout" style="margin-top:2.4mm;"><b>版本说明：</b>v0.1.0 为候选发布版。Windows 安装包当前未进行商业代码签名（SignPath 申请中），系统可能出现“未知发布者”提示；请从官方仓库 Releases 页面下载并核对文件哈希与来源。</div>
      <div class="note" style="margin-top:2.6mm;"><b>操作与文档：</b>仓库 docs/ 目录提供 使用说明、隐私政策、测试报告、开发计划等文档；本册内容如与具体版本存在差异，以随版本发布的实际功能与文档为准。</div>
    </div>
  </div>
  <div style="margin-top:3.4mm;"><div class="h2"><span class="bar"></span>我们坚持的四条红线</div></div>
  <div class="grid4">
    <div class="card warm"><h3 style="font-size:9.6pt;">不承诺中标</h3><p>只提供辅助工具，不保证中标、通过率或收益。</p></div>
    <div class="card warm"><h3 style="font-size:9.6pt;">不替代人工</h3><p>AI 产出与检查结果须由具备能力的人员复核后使用。</p></div>
    <div class="card warm"><h3 style="font-size:9.6pt;">不转售额度</h3><p>不内置、不代理、不转售模型额度，服务商与账户由你选择。</p></div>
    <div class="card warm"><h3 style="font-size:9.6pt;">不上报数据</h3><p>默认不向维护者或其它第三方服务器上报你的数据。</p></div>
  </div>
`);

/* ---------- P14 Promo A: slogans & blurbs ---------- */
page(14, '08 / PROMO COPY · 推广宣传文案（一）', `
  <div class="kicker"><i></i>08 / PROMO COPY · 品牌与短文案</div>
  <div class="h1">拿来即用的<em>推广文案</em></div>
  <p class="lead">以下文案围绕“真实、务实、可信”撰写，可用于官网、宣传册、海报、公众号、短视频、社群与销售私信。请按渠道裁剪使用；不要添加“保中标”“100% 通过”等无法兑现的承诺。</p>
  <div class="h2"><span class="bar"></span>品牌 Slogan 候选</div>
  <div class="grid2" style="margin-bottom:3mm;">
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">让每一份标书，都有备而来。</div><div class="small" style="margin-top:1mm;">品牌主张 / 封面主标题</div></div>
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">从找标到交标，一个工作台全部搞定。</div><div class="small" style="margin-top:1mm;">功能卖点型 / 投放主图</div></div>
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">找标有雷达，写标有章法，交标有底气。</div><div class="small" style="margin-top:1mm;">节奏型 / 海报、短视频口播</div></div>
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">把时间留给策略，把繁琐交给蚂蚁。</div><div class="small" style="margin-top:1mm;">情感型 / 品牌故事</div></div>
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">招标文件进，成稿标书出。</div><div class="small" style="margin-top:1mm;">利益点型 / 直击效率</div></div>
    <div class="card white"><div style="font-size:12pt;font-weight:800;color:#0b2a63;">不只写得快，更要交得稳。</div><div class="small" style="margin-top:1mm;">质量信任型 / 查重与门禁</div></div>
  </div>
  <div class="h2"><span class="bar"></span>多版本简介（可直接复制）</div>
  <div class="grid2">
    <div>
      <div class="card ice" style="margin-bottom:2.8mm;"><h3 style="font-size:9.4pt;">一句话简介 · 约 30 字</h3><p style="font-size:9.2pt;">蚁创云智慧标书系统，是覆盖找标、写标、查标、交标的一体化桌面 AI 标书工作台。</p></div>
      <div class="card ice" style="margin-bottom:2.8mm;"><h3 style="font-size:9.4pt;">50 字简介</h3><p style="font-size:9.2pt;">找标、读标、写标、查标、交标，一站式 AI 标书工作台，让每一份标书都有备而来。</p></div>
      <div class="card ice"><h3 style="font-size:9.4pt;">三句话简介 · 约 100 字</h3><p style="font-size:9.2pt;">蚁创云智慧标书系统是一款本地化、一体化的投标全流程桌面工作台。它内置招投标监测引擎，帮助团队发现商机并管理项目；基于用户自选的 AI 模型，完成招标解析、目录与正文生成、商务标和可研报告编制；再以查重、废标项、暗标合规等检查与项目门禁守住交付质量，一键导出规范 Word 标书。</p></div>
    </div>
    <div>
      <div class="card warm" style="margin-bottom:2.8mm;"><h3 style="font-size:9.4pt;">100 字通用简介</h3><p style="font-size:9.2pt;">蚁创云智慧标书系统，把商机监测、招标解析、AI 目录与正文生成、商务模版、知识资产、标书查重、废标项检查和合规门禁放进同一个桌面工作台。数据本地保存，模型自由选择；从招标文件到 Word 成稿，让标书制作更高效、更可控、更有章法。</p></div>
      <div class="card warm"><h3 style="font-size:9.4pt;">200 字正式简介</h3><p style="font-size:8.9pt;">蚁创云智慧标书系统（AntsClouds Bidding System）是一款面向投标团队的一体化桌面智能工作台，覆盖“找标—管标—读标—写标—查标—交标”全流程。内置招投标监测引擎，支持公告检索、订阅与项目建档；上传招标文件后，可完成本地解析、多标段识别与要点提取；基于你自选的 AI 模型，生成目录、全局事实与正文，支持商务模版填写与可行性研究报告编制；在导出前提供查重（元数据/目录/正文/图片）、废标项、暗标合规检查及项目级必查项门禁。项目数据保存在本机，支持项目档隔离与恢复。让标书生产从“人盯格式”走向“系统组织、人做决策”。</p></div>
    </div>
  </div>
`);

/* ---------- P15 Promo B: social/mail ---------- */
page(15, '08 / PROMO COPY · 推广宣传文案（二）', `
  <div class="kicker"><i></i>08 / PROMO COPY · 朋友圈 / 社群 / 私信 / 邮件</div>
  <div class="h1">不同渠道，<em>同一份底气</em></div>
  <div class="two-col" style="gap:4.6mm;">
    <div>
      <div class="h2"><span class="bar"></span>朋友圈文案</div>
      <div class="card white" style="margin-bottom:2.8mm;padding:3.4mm 3.8mm;"><p style="font-size:9.45pt;line-height:1.82;">做标书最怕什么？<br>找标跑断腿、读标看花眼、写标熬夜赶、交标心里慌。<br><br>蚁创云智慧标书系统，把这些装进一个工作台：<br>商机监测 → 招标解析 → AI 编标 → 查重 / 废标 / 暗标检查 → 一键导出 Word。<br><br>数据留在本地，模型自己选。<br>让每一份标书，都有备而来。💼✨<br><span style="color:#1451c4;">#智慧标书 #AI办公 #投标</span></p></div>
      <div class="card white" style="margin-bottom:2.8mm;padding:3.4mm 3.8mm;"><p style="font-size:9.45pt;line-height:1.82;">以前：招标文件 300 页，目录写到凌晨两点。<br>现在：上传招标文件 → 生成目录 → 确认方案 → 生成正文 → 标书检查 → 导出成稿。<br><br>一个工作台，走完一个标。<br>蚁创云智慧标书系统，为认真做标书的你。🛠️</p></div>
      <div class="h2"><span class="bar"></span>社群 / 短视频评论区钩子</div>
      <div class="card ice" style="margin-bottom:2.6mm;padding:3.2mm 3.8mm;"><p style="font-size:9.35pt;line-height:1.8;">“你平时做一份标书要多久？我们做了个把找标、写标、查标、导标串起来的工作台，评论区扣「标书」看 3 分钟演示。”</p></div>
      <div class="card ice" style="padding:3.2mm 3.8mm;"><p style="font-size:9.35pt;line-height:1.8;">“招标文件里最怕漏掉哪一条？评论区说说，我们整理了常见废标项清单，关注后回复「清单」领取。”</p></div>
    </div>
    <div>
      <div class="h2"><span class="bar"></span>销售私信 / 邀约话术</div>
      <div class="card white" style="margin-bottom:2.8mm;padding:3.4mm 3.8mm;"><p style="font-size:9.3pt;line-height:1.8;">你好，我们做了一款一体化的标书 AI 工作台「蚁创云智慧标书系统」。它不只是帮你写正文：从招标公告监测、招标文件解析、AI 目录与正文、商务模版、资信库，到查重、废标项与暗标合规检查，最后可以一键导出 Word。数据保存在本地，模型可以自选（也支持自带 API Key）。<br><br>如果方便的话，我发你一份产品介绍和试用包，你可以拿一份真实招标文件体验下“上传 → 成稿”的流程。</p></div>
      <div class="h2"><span class="bar"></span>邮件 / 公众号推送标题与正文</div>
      <div class="card white" style="padding:3.4mm 3.8mm;"><p style="font-size:8.9pt;line-height:1.78;"><b style="color:#0b2a63;">标题备选：</b><br>· 把标书制作搬进一个工作台，蚁创云智慧标书系统 v0.1.0 发布<br>· 找标、写标、查标、导标，一个 AI 工作台就够了<br>· 做标书的人，值得一个真正的工作台<br><br><b style="color:#0b2a63;">正文（约 160 字）：</b><br>过去做一份标书，要在公告网站、Word、表格、网盘之间来回切换。蚁创云智慧标书系统把这些收进同一条工作流：内置招投标监测引擎帮你发现商机，本地工作区承接招标解析、目录与正文生成、商务模版与可研编制，标书检查与项目门禁在导出前把关。<br><br>它是本地桌面应用，项目数据留在你的电脑；模型服务由你自行选择。v0.1.0 候选版现已开放体验，欢迎下载试用并反馈。<br><span style="color:#6a7c95;">（下载方式 / 仓库链接 / 联系方式）</span></p></div>
    </div>
  </div>
  <div style="margin-top:3.2mm;"><div class="h2"><span class="bar"></span>更多渠道 · 一句话文案</div></div>
  <div class="grid3">
    <div class="card"><h3>小红书 / 图文标题</h3><p>标书人必看｜把找标、写标、查标、导标装进一个工作台，准点下班不是梦。</p></div>
    <div class="card"><h3>抖音 / 视频号简介</h3><p>做标书还在熬夜？上传招标文件，AI 搭目录、写正文、查重复。蚁创云智慧标书系统，本地数据、自选模型。</p></div>
    <div class="card"><h3>知乎 / 搜一搜摘要</h3><p>一体化 AI 标书工作台：商机监测、招标解析、目录正文生成、四维查重、废标风控，一键导出规范 Word。</p></div>
  </div>
`);

/* ---------- P16 Promo C: article + video ---------- */
page(16, '08 / PROMO COPY · 推广宣传文案（三）', `
  <div class="kicker"><i></i>08 / PROMO COPY · 公众号长文与短视频脚本</div>
  <div class="h1">讲一个<em>投标人的真实故事</em></div>
  <div class="two-col wide-left" style="gap:4mm;">
    <div>
      <div class="h2" style="margin-bottom:1.4mm;"><span class="bar"></span>公众号长文 · 约 620 字</div>
      <div class="card white" style="padding:2.8mm 3.4mm;">
        <div style="font-size:11pt;font-weight:800;color:#0b2a63;line-height:1.5;margin-bottom:1.4mm;">做标书的人，值得一个真正的工作台</div>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;">每个做过标书的人，大概都经历过这样的夜晚：浏览器里开着十几个公告网站，Word 里躺着改到第八版的目录，微信群里还在催“资质文件发我一下”。标书不是写不出来，而是太多时间花在了“找、等、对、搬”上。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;">我们想做的，是把这些重复劳动接过去。蚁创云智慧标书系统，是一款为投标人打造的桌面 AI 工作台。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;"><b>第一，商机别靠盯。</b>它内置招采监测引擎，把公开招标公告汇到一处，按关键词、公告类型、时间筛选；看到值得投的标，一键转为项目，缴费、跟进、版本全程留痕。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;"><b>第二，读标别靠翻。</b>上传招标文件，系统本地解析成结构清晰的文本；多标段、评分项、资格要求、废标项、暗标要求，让关键条款不再埋在几百页里。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;"><b>第三，写标别硬熬。</b>目录生成按技术评分项规划，叶子数量、评分映射都有校验；确认目录后，全局事实、正文、商务模版与规则页码依次协同。已有方案可以导入继续扩写，不满意可让 AI 按自然语言调整。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;"><b>第四，交标要有底。</b>标书查重从元数据、目录、正文、图片四个维度筛查；废标项、暗标合规、错别字与逻辑检查逐项把关。项目级必查项门禁会在未检查或高风险未处理时阻止导出，跳检必须写清原因。最后，一键导出规范 Word，或批量转双层 PDF。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:1.5mm;">我们始终认为：<b>AI 是副驾驶，不是替考者。</b>系统负责组织流程、起草内容与提示风险；是否投标、如何报价、最终提交什么，始终由人判断并负责。蚁创云也不承诺中标或通过率。</p>
        <p class="p" style="font-size:8.25pt;line-height:1.64;margin-bottom:0;">它把项目数据留在你的电脑，模型服务由你自行选择。v0.1.0 候选版已开放体验。让每一份标书，都有备而来。</p>
      </div>
    </div>
    <div>
      <div class="h2" style="margin-bottom:1.4mm;"><span class="bar"></span>短视频口播脚本 · 30 秒</div>
      <div class="card ice" style="margin-bottom:2.6mm;padding:2.5mm 3.1mm;">
        <p style="font-size:8.1pt;line-height:1.62;"><b>【0-3s 钩子】</b>画面：深夜 Word 界面 + 时间 02:17。<br>口播：“做一份标书，你熬到几点？”<br><b>【3-10s 痛点】</b>画面：公告网页、目录、聊天窗口快速切换。<br>口播：“找标、读标、写标、查标……时间都花在来回折腾上。”<br><b>【10-23s 亮相】</b>画面：打开蚁创云界面，商机监测 → 上传招标文件 → 目录生成 → 查重结果。<br>口播：“蚁创云智慧标书系统，一个工作台走完投标全流程：内置商机监测，AI 生成目录和正文，多维查重、废标与暗标检查，最后一键导出 Word。”<br><b>【23-30s 行动】</b>画面：产品 LOGO + 标语。<br>口播：“让每一份标书，都有备而来。v0.1.0 开放体验，评论区了解。”</p>
      </div>
      <div class="h2" style="margin-bottom:1.4mm;"><span class="bar"></span>短视频口播脚本 · 60 秒（分镜）</div>
      <table class="table" style="font-size:7.35pt;">
        <tr><th style="width:15%;">时间</th><th style="width:40%;">画面</th><th>口播</th></tr>
        <tr><td>0–5s</td><td>公告网页堆满屏幕，鼠标滚动</td><td>每天几百条公告，哪些值得投？</td></tr>
        <tr><td>5–15s</td><td>切到蚁创云「商机监测」，筛选、转项目</td><td>蚁创云内置监测引擎，公告集中看，看中一键转项目。</td></tr>
        <tr><td>15–28s</td><td>上传招标文件，右侧显示解析内容</td><td>招标文件传进来，本地解析成结构清晰的文本；评分项、资格条件、废标项一目了然。</td></tr>
        <tr><td>28–42s</td><td>生成目录、确认、正文列表、商务模版</td><td>AI 按评分项规划目录，确认后生成正文；商务模版、规则页码协同推进。</td></tr>
        <tr><td>42–54s</td><td>查重结果（A/B 对照）、检查门禁</td><td>交之前先过四维查重、废标项和暗标合规；必查项没过，门禁不放行。</td></tr>
        <tr><td>54–60s</td><td>导出 Word、LOGO + 标语</td><td>一键导出成稿。蚁创云智慧标书系统，让每一份标书都有备而来。</td></tr>
      </table>
      <p class="small" style="margin-top:1.8mm;">脚本说明：口播约 2.6–3 字/秒；画面直接录屏产品真实界面即可，无需演员。</p>
    </div>
  </div>
`);

/* ---------- P17 Promo D: posters, FAQ, compliance ---------- */
page(17, '08 / PROMO COPY · 推广宣传文案（四）', `
  <div class="kicker"><i></i>08 / PROMO COPY · 海报、FAQ 与合规提示</div>
  <div class="h1">海报大字与<em>销售 FAQ</em></div>
  <div class="two-col">
    <div>
      <div class="h2"><span class="bar"></span>海报 / 横幅 / 开屏文案</div>
      <div class="card white" style="margin-bottom:2.8mm;"><p style="font-size:9pt;"><b style="color:#0b2a63;">主标题：</b>找标有雷达，写标有章法，交标有底气<br><b style="color:#0b2a63;">副标题：</b>蚁创云智慧标书系统｜一体化 AI 标书工作台<br><b style="color:#0b2a63;">卖点角标：</b>商机监测 · 招标解析 · AI 编标 · 四维查重 · 废标风控 · 一键成稿<br><b style="color:#0b2a63;">底部：</b>Windows 桌面端｜v0.1.0｜开源 AGPL-3.0</p></div>
      <div class="card white" style="margin-bottom:2.8mm;"><p style="font-size:9pt;"><b style="color:#0b2a63;">横幅 / 展会背板：</b>从招标文件到成稿标书，一个工作台。<br><b style="color:#0b2a63;">电梯 / 电梯屏：</b>让每一份标书，都有备而来。<br><b style="color:#0b2a63;">公众号头图：</b>找标 · 读标 · 写标 · 查标 · 交标 —— 一个工作台，全部搞定。<br><b style="color:#0b2a63;">开屏 / 启动页：</b>蚁创云智慧标书系统｜你的标书 AI 工作台</p></div>
      <div class="h2"><span class="bar"></span>短文案 / 短信 / 通知栏</div>
      <div class="card ice" style="margin-bottom:2.8mm;"><p style="font-size:8.8pt;">【蚁创云】标书人的一体化 AI 工作台：找标、写标、查标、导标一个软件搞定。本地数据、自选模型。回复“了解”获取产品介绍与体验包。</p></div>
      <div class="card ice"><p style="font-size:8.8pt;">【蚁创云】上传招标文件，AI 帮你搭目录、写正文、查重复、守门禁。v0.1.0 候选版开放体验中 → github.com/antcloudsman/AntsCloudsBidding</p></div>
    </div>
    <div>
      <div class="h2"><span class="bar"></span>销售 / 客服 FAQ 话术</div>
      <div class="card white" style="padding:2.8mm 3.4mm;">
        <p class="p" style="font-size:8.4pt;margin-bottom:1.8mm;"><b>Q：能保证中标吗？</b><br>A：不能。蚁创云是投标辅助工具，不构成评标结论或法律意见；AI 生成内容需要人工复核，最终投标决策与提交由您负责。</p>
        <p class="p" style="font-size:8.4pt;margin-bottom:1.8mm;"><b>Q：模型怎么收费？要另外买吗？</b><br>A：软件不内置、不代理、不转售模型额度。您可以选择官方 API，也可以配置自己的 API Key（DeepSeek、火山方舟、Google AI Studio、自定义 OpenAI 兼容服务或本地 ComfyUI 等），费用按所选服务商结算。</p>
        <p class="p" style="font-size:8.4pt;margin-bottom:1.8mm;"><b>Q：我的标书数据安全吗？会被上传吗？</b><br>A：项目数据、招标文件与生成内容默认保存在本机。需要 AI 处理时，相应文本/图片会发送给您配置的模型服务商；默认不向维护者或其它第三方上报数据。详细清单见《隐私政策》。</p>
        <p class="p" style="font-size:8.4pt;margin-bottom:1.8mm;"><b>Q：支持哪些文件格式？</b><br>A：招标文件常见支持 .docx / .doc / .wps 等（Word 等由本地解析）；成稿导出 Word；Word 可批量转换为双层 PDF / JPG；可研报告支持导入资料文档。</p>
        <p class="p" style="font-size:8.4pt;margin-bottom:1.8mm;"><b>Q：和普通 AI 写作工具有什么区别？</b><br>A：不只写文字：它覆盖商机、项目、解析、编制、检查、门禁、导出，并把项目档、资信库、知识库、条款库沉淀为可复用资产；重点是“全流程可控的交付”，而非单点生成。</p>
        <p class="p" style="font-size:8.4pt;margin-bottom:0;"><b>Q：安装时提示“未知发布者”怎么办？</b><br>A：当前 v0.1.0 安装包尚未完成代码签名（SignPath 申请中）。请从官方仓库 Releases 下载，并核对 SHA-256；内测/内部使用请遵循所在组织的安全规定。</p>
      </div>
    </div>
  </div>
  <div class="callout" style="margin-top:3mm;"><b>宣传合规提示：</b>请勿使用“保中标”“100% 通过”“代替专家评审”等绝对化或误导性表述；不得伪造业绩、资质或客户案例；引用产品界面与数据时请注明“演示数据”或“以实际版本为准”。本册中的界面截图来自测试环境，部分数据为虚构演示数据。</div>
`);

/* ---------- P18 Back / About ---------- */
pages.push(`<section class="page back">
  <div class="glow1"></div>
  <div class="back-inner">
    <div class="back-logo"><img src="${LOGO}"></div>
    <div class="tagline-en">ANTS CLOUDS BIDDING SYSTEM</div>
    <h1>让每一份标书，<br>都有备而来。</h1>
    <div class="bl">蚁创云智慧标书系统，把找标、读标、写标、查标、交标收进一个本地 AI 工作台。<br>把时间留给策略，把繁琐交给蚂蚁。</div>
    <div class="pill-row"><span class="pill dark">商机监测</span><span class="pill dark">招标解析</span><span class="pill dark">AI 编标</span><span class="pill dark">四维查重</span><span class="pill dark">废标风控</span><span class="pill dark">一键成稿</span></div>
    <div class="qr-card" style="margin-top:7mm;">
      <div class="qr-box"><img src="${QR}"></div>
      <div class="qr-text"><div class="t">获取源码与发布版本</div><div class="s">GitHub　github.com/antcloudsman/AntsCloudsBidding<br>开源许可：GNU AGPL-3.0　·　欢迎 Star、Issue 与贡献<br>使用说明与隐私政策见仓库 docs/ 目录</div></div>
    </div>
    <div class="bl" style="font-size:9.2pt;margin-bottom:4mm;">关于蚁创云：我们相信，好的工具不该替人做决定，而应该把人从机械重复中解放出来。<br>蚁创云智慧标书系统 v0.1.0 · Windows x64 · 2026.12</div>
    <div class="fine">免责声明：本册为产品介绍与推广素材，不构成任何中标承诺、收益保证或法律意见。AI 生成内容及检查结果仅供参考，可能存在错误或遗漏，须由具备相应能力的人员依据招标文件原文复核；最终投标文件及提交行为由使用者自行负责。界面截图来自 v0.1.0 打包版实际运行，其中招标、投标、企业资信等部分数据为虚构演示数据；产品功能与界面以随版本发布的实际版本为准。本项目整合 OpenBidKit / 易标投标工具箱（AGPL-3.0，作者 mark / yibiaoai）与 BidMonitor-AI（MIT）等开源项目，原始归属声明见仓库 NOTICE。© 2026 AntsClouds contributors.</div>
  </div>
</section>`);

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>蚁创云智慧标书系统 · 产品介绍与推广文案</title><style>${CSS}</style></head><body>${pages.join('\n')}</body></html>`;
const outDir = path.join(ROOT, 'docs', 'marketing');
fs.writeFileSync(path.join(outDir, 'brochure.html'), html, 'utf-8');
console.log('HTML written:', (html.length / 1024 / 1024).toFixed(2), 'MB, pages:', pages.length);
