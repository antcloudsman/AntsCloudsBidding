const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { compileIsoScriptInChild } = require('./isoScriptRunner.cjs');
const { BrowserWindow, nativeImage } = require('electron');
const { INFOGRAPHIC_ICONS, ICON_ALIASES, FALLBACK_ICON_SVG } = require('../resources/coding-render/infographicIcons.cjs');

const DEFAULT_COMPONENT_CONCURRENCY = 5;
const MIN_COMPONENT_CONCURRENCY = 1;
const MAX_COMPONENT_CONCURRENCY = 20;
/** HTML 与 SVG 配图统一设计宽度，与生成 Prompt 一致；导出 Word 时再等比缩小 */
const HTML_DESIGN_WIDTH = 1240;
/** HTML 与 SVG 画布沿用正文画框比例，尺寸包含安全边距 */
const CODING_FRAME_HEIGHTS = { square: 1240, wide: 827, tall: 1653, panorama: 698 };
const HTML_CANVAS_PADDING = 40;
/** HTML 与 SVG 使用 2 倍像素输出，兼顾清晰度和长图内存占用 */
const HTML_CAPTURE_SCALE = 2;
/** HTML 中可见文字的最小设计字号，缩入 Word 后仍保持可读 */
const HTML_MIN_TEXT_FONT_SIZE = 24;
/** SVG 中可见文字经缩放折算后的最小显示字号 */
const SVG_MIN_TEXT_FONT_SIZE = 20;
/** HTML 高度超过该值后会在 Word 中触发二次缩小 */
const HTML_MAX_DESIGN_HEIGHT = 1800;
const CODING_RENDER_TIMEOUT_MS = 120000;
const ISO_SCRIPT_TIMEOUT_MS = 1500;
const INFOGRAPHIC_RENDER_WAIT_MS = 12000;
const ISO_KIT_PATH = path.join(__dirname, '../resources/coding-render/iso-kit.mjs');
const MAX_CAPTURE_SEGMENT_HEIGHT = 8192;
const LAYOUT_SETTLE_MS = 120;
const PAUSE_POLL_MS = 100;

let serviceInstance = null;
let cachedInfographicBundle = null;
let cachedBidIsoKitPromise = null;

// 若调用方已请求暂停则立即抛出。
function throwIfPaused(options, fallbackMessage = '转图已暂停') {
  if (options?.isPauseRequested?.()) {
    throw options.createPauseError?.() || new Error(fallbackMessage);
  }
}

// 限制组件并发量到合法区间。
function clampConcurrency(value, fallback = DEFAULT_COMPONENT_CONCURRENCY) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_COMPONENT_CONCURRENCY, Math.max(MIN_COMPONENT_CONCURRENCY, Math.round(number)));
}

// 简易异步并发池。
function createConcurrencyPool(getLimit) {
  let active = 0;
  const queue = [];

  function pump() {
    const limit = Math.max(1, Number(getLimit()) || DEFAULT_COMPONENT_CONCURRENCY);
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active += 1;
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  return function run(task) {
    return new Promise((resolve, reject) => {
      queue.push({ task, resolve, reject });
      pump();
    });
  };
}

// 等待指定毫秒。
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 创建隐藏渲染窗口。
function createRenderWindow(width, height) {
  const win = new BrowserWindow({
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      /**
       * S5-03：这个窗口加载的是模型生成、写到临时文件再用 file:// 打开的页面。
       * 关闭 webSecurity 会让页面里的脚本可以读任意 file:// 路径（如配置文件里的 API Key）
       * 并把内容发到外部。文档层已加 CSP 与主动内容剥离，这里同时恢复同源策略。
       */
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  return win;
}

// 确保页面调试器已附着。
async function ensureDebugger(webContents) {
  if (!webContents.debugger.isAttached()) {
    webContents.debugger.attach('1.3');
  }
}

// 设置设备视口尺寸。
async function setDeviceMetrics(webContents, width, height, deviceScaleFactor = 1) {
  await ensureDebugger(webContents);
  await webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    deviceScaleFactor: Math.max(1, Number(deviceScaleFactor) || 1),
    mobile: false,
  });
}

// 截取指定矩形区域 PNG。
async function captureClip(webContents, clip) {
  await ensureDebugger(webContents);
  const result = await webContents.debugger.sendCommand('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: clip.x,
      y: clip.y,
      width: clip.width,
      height: clip.height,
      scale: 1,
    },
  });
  if (!result?.data) throw new Error('页面截图失败：未返回图像数据');
  return Buffer.from(result.data, 'base64');
}

// 返回 PNG 的实际像素尺寸。
function getPngResult(buffer, fallbackWidth, fallbackHeight) {
  const image = nativeImage.createFromBuffer(buffer);
  const size = image.isEmpty() ? {} : image.getSize();
  return {
    buffer,
    width: Math.max(1, Number(size.width) || fallbackWidth),
    height: Math.max(1, Number(size.height) || fallbackHeight),
  };
}

// 用 nativeImage 纵向无缝拼接多段 PNG，尺寸以截图的实际像素为准。
function stitchPngVertically(buffers) {
  const images = buffers.map((buffer) => {
    const image = nativeImage.createFromBuffer(buffer);
    return { image, size: image.getSize() };
  });
  const totalWidth = Math.max(1, ...images.map(({ size }) => size.width));
  const totalHeight = Math.max(1, images.reduce((sum, { size }) => sum + size.height, 0));
  const canvas = Buffer.alloc(totalWidth * totalHeight * 4, 255);
  let offsetY = 0;
  for (const { image, size } of images) {
    const bitmap = image.toBitmap();
    const rowBytes = size.width * 4;
    for (let y = 0; y < size.height; y += 1) {
      const srcStart = y * rowBytes;
      const destStart = ((offsetY + y) * totalWidth) * 4;
      bitmap.copy(canvas, destStart, srcStart, srcStart + rowBytes);
    }
    offsetY += size.height;
  }
  const stitched = nativeImage.createFromBitmap(canvas, { width: totalWidth, height: totalHeight });
  const png = stitched.toPNG();
  if (!png?.length) throw new Error('拼接截图失败');
  return { buffer: png, width: totalWidth, height: totalHeight };
}

// 按内容高度完整截图，必要时分段后无缝拼接。
async function captureFullContent(webContents, width, height, options = {}) {
  throwIfPaused(options);
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const captureScale = Math.max(1, Math.round(Number(options.captureScale) || 1));
  const maxSegmentHeight = Math.max(1, Math.floor(MAX_CAPTURE_SEGMENT_HEIGHT / captureScale));
  if (safeHeight <= maxSegmentHeight) {
    await setDeviceMetrics(webContents, safeWidth, safeHeight, captureScale);
    throwIfPaused(options);
    const buffer = await captureClip(webContents, {
      x: 0,
      y: 0,
      width: safeWidth,
      height: safeHeight,
    });
    return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
  }

  const segments = [];
  let y = 0;
  while (y < safeHeight) {
    throwIfPaused(options);
    const segmentHeight = Math.min(maxSegmentHeight, safeHeight - y);
    await setDeviceMetrics(webContents, safeWidth, segmentHeight, captureScale);
    const buffer = await captureClip(webContents, {
      x: 0,
      y,
      width: safeWidth,
      height: segmentHeight,
    });
    segments.push(buffer);
    y += segmentHeight;
  }
  return stitchPngVertically(segments);
}

// 轮询页面资源与布局状态（单次不阻塞，便于主进程响应暂停）。
async function probeLayoutMetrics(webContents, minWidth) {
  const floorWidth = Math.max(1, Math.round(Number(minWidth) || 1));
  return webContents.executeJavaScript(`(() => {
    const root = document.documentElement;
    const body = document.body;
    const target = document.getElementById('yibiao-capture-root') || body || root;
    if (!target) return { ready: false, width: 0, height: 0 };
    const images = Array.from(document.images || []);
    const imagesReady = images.every((img) => img.complete);
    const fontsReady = !document.fonts || document.fonts.status === 'loaded' || document.fonts.status === 'idle';
    const rect = target.getBoundingClientRect();
    const width = Math.ceil(Math.max(
      rect.width,
      target.scrollWidth || 0,
      body?.scrollWidth || 0,
      root?.scrollWidth || 0,
      ${floorWidth},
    ));
    const height = Math.ceil(Math.max(
      rect.height,
      target.scrollHeight || 0,
      body?.scrollHeight || 0,
      root?.scrollHeight || 0,
      1,
    ));
    return { ready: imagesReady && fontsReady && width > 0 && height > 0, width, height };
  })()`, true);
}

// 在最终截图前，用浏览器实际排版结果检查模型生成 HTML 中可客观识别的文字和画布问题。
// 只检查文字的 transform；writing-mode 不在检查范围内，竖排文字保持允许。
function buildHtmlLayoutProbeScript() {
  return `(() => {
    const root=document.body;
    if(!root)return ['未找到截图画布'];
    const issues=[];
    const add=(value)=>{if(value&&!issues.includes(value)&&issues.length<12)issues.push(value)};
    const visible=(element)=>{const style=getComputedStyle(element);return style.display!=='none'&&style.visibility!=='hidden'&&Number(style.opacity||1)>0};
    const label=(element)=>{const tag=(element.tagName||'元素').toLowerCase();const className=String(element.className||'').trim().split(/\\s+/).filter(Boolean).slice(0,2).join('.');return className?tag+'.'+className:tag};
    const related=(left,right)=>left===right||left.contains(right)||right.contains(left);
    const canvasRect=root.getBoundingClientRect();
    const padding=getComputedStyle(root);
    const rootRect={left:canvasRect.left+parseFloat(padding.paddingLeft),right:canvasRect.right-parseFloat(padding.paddingRight),top:canvasRect.top+parseFloat(padding.paddingTop),bottom:canvasRect.bottom-parseFloat(padding.paddingBottom)};
    const minFontSize=${HTML_MIN_TEXT_FONT_SIZE};
    const textEntries=[];
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let node;
    while((node=walker.nextNode())){
      if(!node.nodeValue||!node.nodeValue.trim())continue;
      const element=node.parentElement;
      if(!element||!visible(element)||['script','style','noscript'].includes(element.tagName.toLowerCase()))continue;
      const range=document.createRange();range.selectNodeContents(node);
      const rects=Array.from(range.getClientRects()).filter((rect)=>rect.width>0&&rect.height>0);
      if(rects.length)textEntries.push({element,rects});
    }
    const hasInvalidTransform=(transform)=>{
      if(!transform||transform==='none')return false;
      const match=transform.match(/^matrix\\(([^)]+)\\)$/);
      if(match){const values=match[1].split(',').map(Number);return values.length!==6||Math.abs(values[1])>.01||Math.abs(values[2])>.01||values[0]<0||values[3]<0||Math.abs(Math.abs(values[0])-1)>.01||Math.abs(Math.abs(values[3])-1)>.01}
      const matrix3d=transform.match(/^matrix3d\\(([^)]+)\\)$/);
      if(matrix3d){const values=matrix3d[1].split(',').map(Number);return values.length!==16||Math.abs(values[1])>.01||Math.abs(values[4])>.01||Math.abs(values[0]-1)>.01||Math.abs(values[5]-1)>.01||values[0]<0||values[5]<0}
      return true;
    };
    for(const entry of textEntries){
      for(let element=entry.element;element&&element!==root.parentElement;element=element.parentElement){
        const style=getComputedStyle(element);
        if(hasInvalidTransform(style.transform)){add('文字存在旋转、倒置、镜像或缩放变形：'+label(element));break}
        if(style.position==='fixed'||style.position==='sticky'){add('文字使用固定或粘性定位，截图布局不稳定：'+label(element));break}
      }
      const fontSize=parseFloat(getComputedStyle(entry.element).fontSize||'0');
      if(fontSize>0&&fontSize<minFontSize)add('文字字号过小：'+label(entry.element)+' 为 '+fontSize+'px，至少需要 '+minFontSize+'px');
      for(const rect of entry.rects){
        if(rect.left<rootRect.left-1||rect.right>rootRect.right+1||rect.top<rootRect.top-1||rect.bottom>rootRect.bottom+1){add('文字超出截图画布：'+label(entry.element));break}
        for(let element=entry.element;element&&element!==root.parentElement;element=element.parentElement){
          const style=getComputedStyle(element);
          const clipsX=['hidden','clip','scroll','auto'].includes(style.overflowX);
          const clipsY=['hidden','clip','scroll','auto'].includes(style.overflowY);
          const box=element.getBoundingClientRect();
          if((clipsX&&(rect.left<box.left-1||rect.right>box.right+1))||(clipsY&&(rect.top<box.top-1||rect.bottom>box.bottom+1))){add('文字被容器裁切：'+label(element));break}
          if(style.textOverflow==='ellipsis'&&element.scrollWidth>element.clientWidth+1){add('文字被省略截断：'+label(element));break}
        }
      }
    }
    for(let index=0;index<textEntries.length;index+=1){
      for(let next=index+1;next<textEntries.length;next+=1){
        const left=textEntries[index];const right=textEntries[next];
        if(related(left.element,right.element)||left.element===right.element)continue;
        const overlaps=left.rects.some((a)=>right.rects.some((b)=>{
          const width=Math.max(0,Math.min(a.right,b.right)-Math.max(a.left,b.left));
          const height=Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top));
          return width*height>=Math.max(8,Math.min(a.width*a.height,b.width*b.height)*.2);
        }));
        if(overlaps)add('文字内容发生重叠：'+label(left.element)+' 与 '+label(right.element));
      }
    }
    for(const entry of textEntries){
      const rect=entry.rects[0];
      const points=[[rect.left+rect.width/2,rect.top+rect.height/2],[rect.left+Math.min(3,rect.width/2),rect.top+rect.height/2]];
      for(const [x,y] of points){
        if(x<rootRect.left||x>rootRect.right||y<rootRect.top||y>rootRect.bottom)continue;
        const top=document.elementsFromPoint(x,y).find((element)=>element!==document.documentElement&&element!==document.body);
        if(!top||related(top,entry.element)||!visible(top))continue;
        const style=getComputedStyle(top);
        const background=style.backgroundImage!=='none'||!/^rgba?\\([^)]*,\\s*0\\)$/.test(style.backgroundColor)||['img','svg','canvas','video'].includes(top.tagName.toLowerCase());
        if(background){add('文字被前景元素遮挡：'+label(entry.element)+' 被 '+label(top)+' 覆盖');break}
      }
    }
    for(const element of root.querySelectorAll('*')){
      if(!visible(element))continue;
      const rect=element.getBoundingClientRect();
      if(rect.width>0&&rect.height>0&&(rect.left<rootRect.left-1||rect.right>rootRect.right+1||rect.top<rootRect.top-1||rect.bottom>rootRect.bottom+1)){add('元素超出画布内容区域：'+label(element));}
    }
    if(!textEntries.length&&!root.querySelector('img,svg,canvas,video'))add('截图画布没有可见内容');
    return issues;
  })()`;
}

async function probeHtmlLayoutIssues(webContents) {
  const result = await webContents.executeJavaScript(buildHtmlLayoutProbeScript(), true);
  return Array.isArray(result) ? result.map((issue) => String(issue || '').trim()).filter(Boolean) : [];
}

// 在最终截图前，检查 SVG 渲染结果中的字号、越界、文字重叠和画布留白问题。
function buildSvgLayoutProbeScript(width, height) {
  return `(() => {
    const svg = document.querySelector('#yibiao-capture-root svg');
    if (!svg) return ['未找到可渲染的根 <svg> 元素'];
    const issues = [];
    const add = (value) => { if (value && !issues.includes(value) && issues.length < 12) issues.push(value); };
    const canvasW = ${Math.max(1, Math.round(width))};
    const canvasH = ${Math.max(1, Math.round(height))};
    const minFontSize = ${SVG_MIN_TEXT_FONT_SIZE};
    const inDefs = (el) => Boolean(el.closest && el.closest('defs, clipPath, mask, pattern, marker, symbol'));
    const isVisible = (el) => {
      if (!el || inDefs(el)) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
      return true;
    };
    const textLabel = (el) => {
      const content = String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 12);
      return content ? '“' + content + '”' : '文字元素';
    };
    const textEntries = [];
    const pushTextEntry = (el) => {
      if (!isVisible(el) || !String(el.textContent || '').trim()) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const style = getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize || '0');
      const ctm = typeof el.getScreenCTM === 'function' ? el.getScreenCTM() : null;
      const scale = ctm ? Math.hypot(ctm.a, ctm.b) || 1 : 1;
      const effectiveFontSize = Math.round(fontSize * scale * 10) / 10;
      if (effectiveFontSize > 0 && effectiveFontSize < minFontSize) {
        add('文字字号过小：' + textLabel(el) + ' 显示约 ' + effectiveFontSize + 'px，至少需要 ' + minFontSize + 'px');
      }
      if (rect.left < -2 || rect.right > canvasW + 2 || rect.top < -2 || rect.bottom > canvasH + 2) {
        add('文字超出 SVG 画布边界：' + textLabel(el));
      }
      textEntries.push({ el, rect });
    };
    for (const el of svg.querySelectorAll('text')) {
      if (!isVisible(el) || !String(el.textContent || '').trim()) continue;
      // 含 <tspan> 时按最内层 <tspan> 逐段收集，覆盖同一 <text> 内多行重叠的场景。
      const leafSpans = Array.from(el.querySelectorAll('tspan')).filter((span) => !span.querySelector('tspan') && String(span.textContent || '').trim());
      if (leafSpans.length) {
        for (const span of leafSpans) pushTextEntry(span);
      } else {
        pushTextEntry(el);
      }
    }
    for (let i = 0; i < textEntries.length; i += 1) {
      for (let j = i + 1; j < textEntries.length; j += 1) {
        const a = textEntries[i].rect;
        const b = textEntries[j].rect;
        const overlapW = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const overlapH = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        const overlapArea = overlapW * overlapH;
        const minArea = Math.min(a.width * a.height, b.width * b.height);
        if (overlapArea >= Math.max(8, minArea * 0.2)) {
          add('文字内容发生重叠：' + textLabel(textEntries[i].el) + ' 与 ' + textLabel(textEntries[j].el));
        }
      }
    }
    const shapeTags = new Set(['path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse']);
    const isSolidFill = (style) => style.fill && style.fill !== 'none' && style.fill !== 'transparent' && Number(style.fillOpacity || 1) >= 0.75 && Number(style.opacity || 1) >= 0.75;
    const isVisibleStroke = (style) => style.stroke && style.stroke !== 'none' && parseFloat(style.strokeWidth || '0') > 0 && Number(style.strokeOpacity || 1) >= 0.35 && Number(style.opacity || 1) >= 0.35;
    const isVisiblePaint = (style) => (style.fill && style.fill !== 'none' && style.fill !== 'transparent' && Number(style.fillOpacity || 1) >= 0.15 && Number(style.opacity || 1) >= 0.35) || isVisibleStroke(style);
    for (const entry of textEntries) {
      const { el, rect } = entry;
      const textRoot = el.tagName.toLowerCase() === 'tspan' ? el.closest('text') : el;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      // 检查 1：文字是否顶破紧邻其下方的所属矩形框容器。
      if (cx >= 0 && cx <= canvasW && cy >= 0 && cy <= canvasH) {
        const centerStack = document.elementsFromPoint(cx, cy);
        const textIdx = centerStack.findIndex((n) => n === el || n === textRoot);
        const belowStart = textIdx >= 0 ? textIdx + 1 : 0;
        for (let k = belowStart; k < centerStack.length; k += 1) {
          const cand = centerStack[k];
          if (!svg.contains(cand) || cand.tagName.toLowerCase() !== 'rect' || !isVisible(cand)) continue;
          const rb = cand.getBoundingClientRect();
          if (rb.width >= canvasW * 0.9 && rb.height >= canvasH * 0.9) continue;
          const cs = getComputedStyle(cand);
          if (!isVisiblePaint(cs)) continue;
          if (rb.height < rect.height * 1.1 || rb.width < Math.min(rect.width * 0.45, 48)) continue;
          if (rect.left < rb.left - 3 || rect.right > rb.right + 3 || rect.top < rb.top - 3 || rect.bottom > rb.bottom + 3) {
            add('文字超出所属矩形框边界：' + textLabel(el));
          }
          break;
        }
      }
      // 检查 2：文字是否被前景图形/线条遮挡，或直接裸压在连线上（缺少白底遮罩）。
      let occluded = false;
      let onLink = false;
      const sampleRatios = [0.1, 0.3, 0.5, 0.7, 0.9];
      for (const ratio of sampleRatios) {
        const px = rect.left + rect.width * ratio;
        const py = rect.top + rect.height / 2;
        if (px < 0 || px > canvasW || py < 0 || py > canvasH) continue;
        const stack = document.elementsFromPoint(px, py);
        const textIdx = stack.findIndex((n) => n === el || n === textRoot);
        if (textIdx > 0) {
          for (let k = 0; k < textIdx; k += 1) {
            const top = stack[k];
            const tag = top.tagName ? top.tagName.toLowerCase() : '';
            if (!svg.contains(top) || !shapeTags.has(tag) || !isVisible(top)) continue;
            if (isVisiblePaint(getComputedStyle(top))) {
              occluded = true;
              break;
            }
          }
        }
        if (occluded) break;
        if (textIdx >= 0 && !onLink) {
          for (let k = textIdx + 1; k < stack.length; k += 1) {
            const under = stack[k];
            const tag = under.tagName ? under.tagName.toLowerCase() : '';
            if (!svg.contains(under) || !shapeTags.has(tag) || !isVisible(under)) continue;
            const us = getComputedStyle(under);
            if (isSolidFill(us)) break;
            if ((tag === 'line' || tag === 'polyline' || (tag === 'path' && (!us.fill || us.fill === 'none'))) && isVisibleStroke(us)) {
              onLink = true;
              break;
            }
          }
        }
      }
      if (occluded) add('文字被线条或前景图形遮挡：' + textLabel(el));
      else if (onLink) add('文字压在连线上（缺少白底遮罩或位置偏移）：' + textLabel(el));
    }
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;
    let foregroundCount = 0;
    for (const el of svg.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use, image')) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      const tag = el.tagName.toLowerCase();
      // 跳过铺满整张画布的背景底色矩形，只统计有效前景图形的覆盖范围。
      if (tag === 'rect' && rect.width >= canvasW * 0.9 && rect.height >= canvasH * 0.9) continue;
      foregroundCount += 1;
      if (rect.left < -4 || rect.right > canvasW + 4 || rect.top < -4 || rect.bottom > canvasH + 4) {
        add('图形元素超出 SVG 画布边界：' + tag);
      }
      minL = Math.min(minL, Math.max(0, rect.left));
      minT = Math.min(minT, Math.max(0, rect.top));
      maxR = Math.max(maxR, Math.min(canvasW, rect.right));
      maxB = Math.max(maxB, Math.min(canvasH, rect.bottom));
    }
    if (!foregroundCount) {
      add('SVG 画布没有可见图形或文字内容');
    } else {
      const usedW = Math.max(0, maxR - minL);
      const usedH = Math.max(0, maxB - minT);
      if (usedW < canvasW * 0.45 || usedH < canvasH * 0.45) {
        add('SVG 有效图形仅占画布约 ' + Math.round((usedW / canvasW) * 100) + '%×' + Math.round((usedH / canvasH) * 100) + '%，存在大片留白，请优化构图与比例');
      }
    }
    return issues;
  })()`;
}

async function probeSvgLayoutIssues(webContents, width, height) {
  const result = await webContents.executeJavaScript(buildSvgLayoutProbeScript(width, height), true);
  return Array.isArray(result) ? result.map((issue) => String(issue || '').trim()).filter(Boolean) : [];
}

// 等待页面布局与资源稳定，并返回内容真实宽高；等待期间响应暂停。
async function waitForLayoutReady(webContents, timeoutMs, minWidth = 1, options = {}) {
  const started = Date.now();
  let stableSince = 0;
  let lastKey = '';

  while (Date.now() - started < timeoutMs) {
    throwIfPaused(options);
    try {
      const metrics = await probeLayoutMetrics(webContents, minWidth);
      if (metrics?.ready && metrics.width > 0 && metrics.height > 0) {
        const key = `${metrics.width}x${metrics.height}`;
        if (key !== lastKey) {
          lastKey = key;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= LAYOUT_SETTLE_MS) {
          return { width: metrics.width, height: metrics.height };
        }
      } else {
        lastKey = '';
        stableSince = 0;
      }
    } catch {
      lastKey = '';
      stableSince = 0;
    }
    await delay(PAUSE_POLL_MS);
  }
  throw new Error('等待页面布局稳定超时');
}

// body 本身作为固定画布，保留生成源码的 Flex/Grid 父子关系。
/**
 * S5-03：转图窗口加载的 HTML/SVG 来自模型生成（可被招标文件内容提示注入）。
 * 即使窗口已关闭 webSecurity，也必须在文档层：
 * 1) 剥掉脚本、内联事件、javascript: 协议与可加载外部文档的元素；
 * 2) 用 CSP 限定资源只能来自本地图片/字体，禁止脚本执行与任何网络连接。
 */
const RENDER_CSP_BASE = [
  "default-src 'none'",
  "img-src file: data: blob:",
  "style-src 'unsafe-inline'",
  "font-src data: file:",
  "media-src file: data: blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function cspMetaTag(scriptPolicy = "script-src 'none'") {
  return `<meta http-equiv="Content-Security-Policy" content="${RENDER_CSP_BASE}; ${scriptPolicy}">`;
}

function stripActiveContent(source) {
  return String(source || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/>/gi, '')
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/<iframe\b[^>]*\/>/gi, '')
    .replace(/<(object|embed|base)\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|xlink:href)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');
}

function buildHtmlDocument(html, height) {
  const source = stripActiveContent(String(html || '').trim());
  const styleTag = `<style id="yibiao-capture-style">
html, body {
  margin: 0 !important;
  width: ${HTML_DESIGN_WIDTH}px !important;
  min-width: ${HTML_DESIGN_WIDTH}px !important;
  max-width: ${HTML_DESIGN_WIDTH}px !important;
  height: ${height}px !important;
  min-height: ${height}px !important;
  max-height: ${height}px !important;
  overflow: visible !important;
  box-sizing: border-box !important;
}
html { padding: 0 !important; background: #ffffff; }
body { padding: ${HTML_CANVAS_PADDING}px !important; }
*, *::before, *::after { box-sizing: border-box; }
img, svg, canvas, video { max-width: 100%; height: auto; }
</style>`;
  if (/<html[\s>]/i.test(source)) {
    if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `<meta charset="utf-8">${cspMetaTag()}${styleTag}</head>`);
    return source.replace(/<html([^>]*)>/i, `<html$1><head><meta charset="utf-8">${cspMetaTag()}${styleTag}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${cspMetaTag()}${styleTag}</head><body>${source}</body></html>`;
}

function buildExactHtmlDocument(html, width, height) {
  const source = stripActiveContent(String(html || '').trim());
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  ${cspMetaTag()}
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${safeWidth}px !important;
      height: ${safeHeight}px !important;
      overflow: hidden !important;
      background: #ffffff !important;
    }
    #yibiao-capture-root {
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      overflow: hidden;
    }
    *, *::before, *::after { box-sizing: border-box; }
  </style>
</head>
<body>
  <div id="yibiao-capture-root">${source}</div>
</body>
</html>`;
}

// 去掉 XML/DOCTYPE 头部声明并包装纯 SVG 到固定尺寸画布中，避免视口塌缩。
function buildSvgDocument(svgSource, width, height) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const cleaned = stripActiveContent(String(svgSource || '')
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim());
  /**
   * S5-03：SVG 同样来自模型生成。
   * 用一次性 nonce 只放行下面这段系统脚本（测量 SVG 是否可见），
   * 模型源码里的脚本/内联事件一律不执行；网络连接与外部文档也被 CSP 禁止。
   */
  const scriptNonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  ${cspMetaTag(`script-src 'nonce-${scriptNonce}'`)}
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${safeWidth}px !important;
      height: ${safeHeight}px !important;
      overflow: hidden !important;
      background: #ffffff !important;
    }
    #yibiao-capture-root {
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      overflow: hidden;
      background: #ffffff;
    }
    #yibiao-capture-root > svg {
      display: block;
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      max-width: none;
      max-height: none;
    }
  </style>
</head>
<body>
  <div id="yibiao-capture-root">${cleaned}</div>
  <script nonce="${scriptNonce}">
    (() => {
      window.__yibiaoSvgError = '';
      const root = document.getElementById('yibiao-capture-root');
      const svgEl = root ? root.querySelector('svg') : null;
      if (!svgEl) {
        window.__yibiaoSvgError = 'SVG 源码缺少有效的根 <svg> 元素';
        return;
      }
      if (!svgEl.getAttribute('viewBox')) {
        const parseDim = (value) => {
          const n = parseFloat(String(value || '').replace('px', '').trim());
          return Number.isFinite(n) && n > 0 ? n : 0;
        };
        const rawW = parseDim(svgEl.getAttribute('width')) || ${safeWidth};
        const rawH = parseDim(svgEl.getAttribute('height')) || ${safeHeight};
        svgEl.setAttribute('viewBox', '0 0 ' + rawW + ' ' + rawH);
      }
      svgEl.setAttribute('width', '${safeWidth}');
      svgEl.setAttribute('height', '${safeHeight}');
      // 无论是否开启 Coding 绘图优化，空白 SVG 或仅有背景底框的画布都视为转图失败。
      const hasVisible = Array.from(svgEl.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use, image')).some((el) => {
        if (el.closest('defs, clipPath, mask, pattern, marker, symbol')) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return false;
        return !(el.tagName.toLowerCase() === 'rect' && rect.width >= ${safeWidth} * 0.9 && rect.height >= ${safeHeight} * 0.9);
      });
      if (!hasVisible) {
        window.__yibiaoSvgError = 'SVG 源码没有可渲染的可见图形内容';
      }
    })();
  </script>
</body>
</html>`;
}

// 缓存读取本地 @antv/infographic UMD 脚本，兼容 dev 与 app.asar 打包态。
function getInfographicBundleSource() {
  if (!cachedInfographicBundle) {
    const entryPath = require.resolve('@antv/infographic');
    const bundlePath = path.resolve(path.dirname(entryPath), '..', 'dist', 'infographic.min.js');
    cachedInfographicBundle = fs.readFileSync(bundlePath, 'utf8');
  }
  return cachedInfographicBundle;
}

// 构造 AntV Infographic 离屏渲染壳页面。
function buildInfographicShellDocument(width, height) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${safeWidth}px !important;
      height: ${safeHeight}px !important;
      overflow: hidden !important;
      background: #ffffff !important;
      font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    }
    #yibiao-infographic-root {
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      overflow: hidden;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #yibiao-infographic-root > svg {
      display: block;
      max-width: 100%;
      max-height: 100%;
    }
  </style>
</head>
<body>
  <div id="yibiao-infographic-root"></div>
</body>
</html>`;
}

// 在离屏页内完成 AntV Infographic 离线字体接管、本地图标注册与 DSL 渲染。
function buildInfographicRenderScript(dsl, width, height) {
  const payload = JSON.stringify({
    dsl: String(dsl || ''),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    icons: INFOGRAPHIC_ICONS,
    aliases: ICON_ALIASES,
    fallbackIcon: FALLBACK_ICON_SVG,
    waitMs: INFOGRAPHIC_RENDER_WAIT_MS,
  });
  return `(async () => {
    const cfg = ${payload};
    const lib = window.AntVInfographic;
    if (!lib || !lib.Infographic) return { error: '本地 AntV Infographic 渲染引擎加载失败' };
    // 禁用内置远端字体 CSS，改为本机系统中文字体，保证 100% 离线且无外网等待。
    const cjkFont = 'Microsoft YaHei, PingFang SC, Noto Sans SC, sans-serif';
    for (const font of (lib.getFonts ? lib.getFonts() : [])) {
      const family = String(font.fontFamily || '').replace(/^["']|["']$/g, '');
      if (family) lib.registerFont({ fontFamily: family, name: font.name || family, baseUrl: '', fontWeight: {} });
    }
    if (lib.setDefaultFont) lib.setDefaultFont(cjkFont);

    const iconKeys = Object.keys(cfg.icons);
    const resolveOfflineSvg = (raw) => {
      const text = String(raw || '').trim();
      if (!text) return cfg.fallbackIcon;
      const lower = text.toLowerCase();
      const stripped = lower.replace(/^(?:local|mdi|lucide|icon|ref:custom):?\\//, '').replace(/^(?:local|mdi|lucide):/, '').trim();
      if (cfg.icons[stripped]) return cfg.icons[stripped];
      if (cfg.aliases[stripped]) return cfg.icons[cfg.aliases[stripped]];
      for (const [alias, target] of Object.entries(cfg.aliases)) {
        if (lower.includes(alias) || text.includes(alias)) return cfg.icons[target];
      }
      for (const key of iconKeys) {
        if (stripped.includes(key)) return cfg.icons[key];
      }
      return cfg.fallbackIcon;
    };
    lib.registerResourceLoader((resourceCfg) => lib.loadSVGResource(resolveOfflineSvg(resourceCfg?.data)));

    const parsed = lib.parseSyntax(cfg.dsl);
    if (parsed.errors && parsed.errors.length) {
      const detail = parsed.errors.slice(0, 5).map((e) => '第' + (e.line || '?') + '行 ' + (e.message || e.code || '语法错误')).join('；');
      return { error: 'Infographic DSL 语法错误：' + detail };
    }
    const templateName = parsed.options && parsed.options.template;
    if (!templateName || !lib.getTemplate(templateName)) {
      return { error: '未知的 Infographic 模板名：' + (templateName || '空') + '，请从提示词列出的精选模板中选择' };
    }

    const container = document.getElementById('yibiao-infographic-root');
    return await new Promise((resolve) => {
      let settled = false;
      let renderError = '';
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({ error: renderError || 'Infographic 渲染超时' });
      }, cfg.waitMs);

      const infographic = new lib.Infographic({
        container,
        width: cfg.width,
        height: cfg.height,
        padding: 28,
        theme: 'light',
        themeConfig: {
          colorBg: '#ffffff',
          colorPrimary: '#1d4ed8',
          palette: ['#1d4ed8', '#0284c7', '#0f766e', '#2563eb', '#0d9488', '#334155'],
          base: { text: { 'font-family': cjkFont } },
        },
      });
      infographic.on('error', (err) => {
        if (Array.isArray(err)) renderError = err.map((e) => e.message || String(e)).join('；');
        else renderError = (err && err.message) || String(err || 'Infographic 渲染失败');
      });
      const verifySvg = () => {
        const svgEl = container && container.querySelector('svg');
        if (!svgEl) return finish({ error: renderError || 'Infographic 未生成有效 <svg>' });
        svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        svgEl.style.width = cfg.width + 'px';
        svgEl.style.height = cfg.height + 'px';
        const hasVisible = Array.from(svgEl.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use')).some((el) => {
          if (el.closest('defs, clipPath, mask, pattern, marker, symbol')) return false;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 && rect.height <= 0) return false;
          return !(el.tagName.toLowerCase() === 'rect' && rect.width >= cfg.width * 0.9 && rect.height >= cfg.height * 0.9);
        });
        if (!hasVisible) return finish({ error: renderError || 'Infographic 渲染结果为空，请检查 data 字段是否与模板匹配' });
        finish({ ok: true });
      };
      infographic.on('loaded', () => setTimeout(verifySvg, 80));
      try {
        infographic.render(cfg.dsl);
      } catch (err) {
        finish({ error: 'Infographic 渲染异常：' + (err && err.message ? err.message : String(err)) });
      }
    });
  })()`;
}

// kit 构建已抽到纯模块（resources/coding-render/bid-iso-kit.mjs），
// 主进程与子进程共用同一份实现；这里只负责懒加载与缓存。
const BID_ISO_KIT_PATH = path.join(__dirname, '../resources/coding-render/bid-iso-kit.mjs');
async function getBidIsoKit() {
  if (!cachedBidIsoKitPromise) {
    cachedBidIsoKitPromise = Promise.all([
      import(pathToFileURL(ISO_KIT_PATH).href),
      import(pathToFileURL(BID_ISO_KIT_PATH).href),
    ]).then(([rawKit, enhanced]) => enhanced.buildBidIsoKit(rawKit));
  }
  return cachedBidIsoKitPromise;
}

/**
 * 把 Anatomy iso-kit 构图脚本编译成纯静态 <svg> 源码。
 *
 * H-4：不能在本进程用 `vm.runInNewContext` 执行模型生成的脚本——
 * 上下文里注入的是宿主 Object/Math 等，`Object.constructor('return process')()`
 * 就能逃逸到主进程（vm 不是安全边界）。这里改由独立子进程执行，
 * 主进程只接收 SVG 字符串（见 isoScriptRunner.cjs）。
 */
async function compileIsoScriptToSvg(scriptSource, width, height) {
  const source = String(scriptSource || '').trim().replace(/;+\s*$/, '');
  if (!source) throw new Error('Anatomy 等轴测脚本不能为空');
  let output;
  try {
    output = await compileIsoScriptInChild({
      scriptSource: source,
      width,
      height,
      timeoutMs: Math.max(ISO_SCRIPT_TIMEOUT_MS, 10_000),
    });
  } catch (error) {
    throw new Error(`Anatomy 等轴测脚本执行失败：${error.message}`);
  }
  if (typeof output !== 'string' || !/<svg[\s>]/i.test(output) || !/<\/svg>/i.test(output)) {
    throw new Error('Anatomy 等轴测脚本必须返回完整的 <svg>…</svg> 字符串（建议调用 kit.bidFigureSvg(...)）');
  }
  return output;
}

// 写入临时 HTML 文件并加载渲染页面；加载期间响应暂停。
async function loadHtmlDocument(win, html, timeoutMs, options = {}) {
  throwIfPaused(options);
  const tempDir = path.join(os.tmpdir(), 'yibiao-local-image-render');
  fs.mkdirSync(tempDir, { recursive: true });
  const tempFile = path.join(tempDir, `render-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
  fs.writeFileSync(tempFile, html, 'utf-8');
  const fileUrl = pathToFileURL(tempFile).href;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('加载渲染页面超时')), timeoutMs);
      const pauseWatcher = options.isPauseRequested
        ? setInterval(() => {
          if (options.isPauseRequested?.() && !settled) {
            try {
              win.webContents.stop();
            } catch {
              // ignore
            }
            finish(options.createPauseError?.() || new Error('转图已暂停'));
          }
        }, PAUSE_POLL_MS)
        : null;

      const cleanup = () => {
        clearTimeout(timer);
        if (pauseWatcher) clearInterval(pauseWatcher);
        win.webContents.removeListener('did-finish-load', onLoad);
        win.webContents.removeListener('did-fail-load', onFail);
      };

      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };

      const onLoad = () => finish(null);
      const onFail = (_event, code, description) => {
        if (options.isPauseRequested?.()) {
          finish(options.createPauseError?.() || new Error('转图已暂停'));
          return;
        }
        finish(new Error(`加载渲染页面失败：${description || code}`));
      };

      win.webContents.once('did-finish-load', onLoad);
      win.webContents.once('did-fail-load', onFail);
      win.loadURL(fileUrl).catch((error) => {
        if (options.isPauseRequested?.()) {
          finish(options.createPauseError?.() || new Error('转图已暂停'));
          return;
        }
        finish(error);
      });
    });
  } finally {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore
    }
  }
}

// 关闭窗口并拆卸调试器。
function destroyWindow(win) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.webContents?.debugger?.isAttached?.()) {
      win.webContents.debugger.detach();
    }
  } catch {
    // ignore
  }
  win.destroy();
}

// 在超时控制下执行任务。
async function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 创建本地 Coding 转图服务（HTML 与 SVG 共用并发池）。
function createLocalImageRenderService({ configStore } = {}) {
  const runCodingImage = createConcurrencyPool(() => clampConcurrency(
    configStore?.load?.()?.components?.coding_image_concurrency_limit,
    DEFAULT_COMPONENT_CONCURRENCY,
  ));

  // 按固定画布渲染 SVG 为 PNG，开启 checkLayout 时执行 Coding 绘图优化体检。
  async function renderSvgToPng(svgSource, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'SVG 转图已暂停');
      const width = HTML_DESIGN_WIDTH;
      const height = CODING_FRAME_HEIGHTS[options.frameSize];
      if (!height) throw new Error(`SVG 配图画框比例无效：${options.frameSize || '空'}`);
      const documentHtml = buildSvgDocument(svgSource, width, height);
      const win = createRenderWindow(width, height);
      try {
        await withTimeout(
          loadHtmlDocument(win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'SVG 页面加载超时',
        );
        throwIfPaused(options, 'SVG 转图已暂停');
        await setDeviceMetrics(win.webContents, width, height);
        const svgError = await win.webContents.executeJavaScript('String(window.__yibiaoSvgError || "")', true);
        if (svgError) throw new Error(svgError);
        await withTimeout(
          waitForLayoutReady(win.webContents, CODING_RENDER_TIMEOUT_MS, width, options),
          CODING_RENDER_TIMEOUT_MS,
          'SVG 布局等待超时',
        );
        const layoutIssues = options.checkLayout === false ? [] : await probeSvgLayoutIssues(win.webContents, width, height);
        throwIfPaused(options, 'SVG 转图已暂停');
        const captured = await captureFullContent(win.webContents, width, height, {
          ...options,
          captureScale: HTML_CAPTURE_SCALE,
        });
        return { ...captured, layout_issues: layoutIssues };
      } finally {
        destroyWindow(win);
      }
    });
  }

  // 按指定像素尺寸精确渲染 SVG，供开发者版面预算测试使用。
  async function renderExactSvgToPng({ svg, width, height, scale = 2 } = {}, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'SVG 转图已暂停');
      const safeWidth = Math.max(1, Math.round(Number(width) || 1));
      const safeHeight = Math.max(1, Math.round(Number(height) || 1));
      const captureScale = Math.max(1, Math.round(Number(scale) || 2));
      const documentHtml = buildSvgDocument(svg, safeWidth, safeHeight);
      const win = createRenderWindow(safeWidth, safeHeight);
      try {
        await withTimeout(
          loadHtmlDocument(win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'SVG 页面加载超时',
        );
        throwIfPaused(options, 'SVG 转图已暂停');
        await setDeviceMetrics(win.webContents, safeWidth, safeHeight, captureScale);
        const svgError = await win.webContents.executeJavaScript('String(window.__yibiaoSvgError || "")', true);
        if (svgError) throw new Error(svgError);
        await delay(LAYOUT_SETTLE_MS);
        throwIfPaused(options, 'SVG 转图已暂停');
        const buffer = await captureClip(win.webContents, {
          x: 0,
          y: 0,
          width: safeWidth,
          height: safeHeight,
        });
        return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
      } finally {
        destroyWindow(win);
      }
    });
  }

  // 只做 HTML 渲染和布局质检，不生成 PNG
  async function probeHtmlLayoutOnly(html, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'HTML 质检已暂停');
      const width = HTML_DESIGN_WIDTH;
      const height = CODING_FRAME_HEIGHTS[options.frameSize];
      const documentHtml = buildHtmlDocument(html, height);
      const win = createRenderWindow(width, height);
      try {
        await withTimeout(
          loadHtmlDocument(win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'HTML 页面加载超时',
        );
        throwIfPaused(options, 'HTML 质检已暂停');
        await setDeviceMetrics(win.webContents, width, height);
        await withTimeout(
          waitForLayoutReady(win.webContents, CODING_RENDER_TIMEOUT_MS, HTML_DESIGN_WIDTH, options),
          CODING_RENDER_TIMEOUT_MS,
          'HTML 布局等待超时',
        );
        const layoutIssues = await probeHtmlLayoutIssues(win.webContents);
        return { width, height, layout_issues: layoutIssues };
      } finally {
        destroyWindow(win);
      }
    });
  }

  // 按固定画布截图，溢出通过 layout_issues 反馈，不扩展截图或缩小内容。
  async function renderHtmlToPng(html, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'HTML 转图已暂停');
      const width = HTML_DESIGN_WIDTH;
      const height = CODING_FRAME_HEIGHTS[options.frameSize];
      const documentHtml = buildHtmlDocument(html, height);
      const win = createRenderWindow(width, height);
      try {
        await withTimeout(
          loadHtmlDocument(win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'HTML 页面加载超时',
        );
        throwIfPaused(options, 'HTML 转图已暂停');
        // 布局和截图使用相同视口，避免百分比或视口单位在截图时发生重排。
        await setDeviceMetrics(win.webContents, width, height);
        await withTimeout(
          waitForLayoutReady(win.webContents, CODING_RENDER_TIMEOUT_MS, HTML_DESIGN_WIDTH, options),
          CODING_RENDER_TIMEOUT_MS,
          'HTML 布局等待超时',
        );
        // 正文可关闭二次优化；其他调用默认保留现有布局检测。
        const layoutIssues = options.checkLayout === false ? [] : await probeHtmlLayoutIssues(win.webContents);
        throwIfPaused(options, 'HTML 转图已暂停');
        const captured = await captureFullContent(win.webContents, width, height, {
          ...options,
          captureScale: HTML_CAPTURE_SCALE,
        });
        return { ...captured, layout_issues: layoutIssues };
      } finally {
        destroyWindow(win);
      }
    });
  }

  async function renderExactHtmlToPng({ html, width, height, scale = 2 } = {}, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'HTML 转图已暂停');
      const safeWidth = Math.max(1, Math.round(Number(width) || 1));
      const safeHeight = Math.max(1, Math.round(Number(height) || 1));
      const captureScale = Math.max(1, Math.round(Number(scale) || 2));
      const documentHtml = buildExactHtmlDocument(html, safeWidth, safeHeight);
      const win = createRenderWindow(safeWidth, safeHeight);
      try {
        await withTimeout(
          loadHtmlDocument(win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'HTML 页面加载超时',
        );
        throwIfPaused(options, 'HTML 转图已暂停');
        await setDeviceMetrics(win.webContents, safeWidth, safeHeight, captureScale);
        await delay(LAYOUT_SETTLE_MS);
        throwIfPaused(options, 'HTML 转图已暂停');
        const buffer = await captureClip(win.webContents, {
          x: 0,
          y: 0,
          width: safeWidth,
          height: safeHeight,
        });
        return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
      } finally {
        destroyWindow(win);
      }
    });
  }

  // 离屏运行 @antv/infographic 引擎渲染信息图 DSL（纯本地字体与图标字典，无外网请求）。
  async function renderInfographicToPng(dslSource, options = {}) {
    return runCodingImage(async () => {
      throwIfPaused(options, 'Infographic 转图已暂停');
      const width = HTML_DESIGN_WIDTH;
      const height = CODING_FRAME_HEIGHTS[options.frameSize];
      if (!height) throw new Error(`Infographic 配图画框比例无效：${options.frameSize || '空'}`);
      const dsl = String(dslSource || '').trim();
      if (!dsl) throw new Error('Infographic DSL 源码不能为空');
      if (/\bref:(?:remote|url|search):/i.test(dsl)) {
        throw new Error('Infographic 源码禁止引用外网资源（ref:remote/url/search），请使用内置离线图标名称');
      }
      const shellHtml = buildInfographicShellDocument(width, height);
      const win = createRenderWindow(width, height);
      try {
        await withTimeout(
          loadHtmlDocument(win, shellHtml, CODING_RENDER_TIMEOUT_MS, options),
          CODING_RENDER_TIMEOUT_MS,
          'Infographic 页面加载超时',
        );
        throwIfPaused(options, 'Infographic 转图已暂停');
        await setDeviceMetrics(win.webContents, width, height);
        await win.webContents.executeJavaScript(getInfographicBundleSource(), true);
        throwIfPaused(options, 'Infographic 转图已暂停');
        const rendered = await withTimeout(
          win.webContents.executeJavaScript(buildInfographicRenderScript(dsl, width, height), true),
          INFOGRAPHIC_RENDER_WAIT_MS + 5000,
          'Infographic 渲染等待超时',
        );
        if (rendered?.error) throw new Error(rendered.error);
        await delay(LAYOUT_SETTLE_MS);
        throwIfPaused(options, 'Infographic 转图已暂停');
        const captured = await captureFullContent(win.webContents, width, height, {
          ...options,
          captureScale: HTML_CAPTURE_SCALE,
        });
        return { ...captured, layout_issues: [] };
      } finally {
        destroyWindow(win);
      }
    });
  }

  // 先在本地 VM 编译 Anatomy iso-kit 等轴测脚本为纯 SVG，再复用 SVG 渲染与 Coding 绘图优化体检。
  async function renderIsoScriptToPng(scriptSource, options = {}) {
    throwIfPaused(options, 'Anatomy 转图已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    if (!height) throw new Error(`Anatomy 配图画框比例无效：${options.frameSize || '空'}`);
    const svg = await compileIsoScriptToSvg(scriptSource, width, height);
    return renderSvgToPng(svg, options);
  }

  return {
    renderSvgToPng,
    renderInfographicToPng,
    renderIsoScriptToPng,
    renderExactSvgToPng,
    renderHtmlToPng,
    renderExactHtmlToPng,
    probeHtmlLayoutOnly,
    htmlDesignWidth: HTML_DESIGN_WIDTH,
  };
}

// 初始化全局本地转图服务。
function initLocalImageRenderService(options = {}) {
  serviceInstance = createLocalImageRenderService(options);
  return serviceInstance;
}

// 获取全局本地转图服务。
function getLocalImageRenderService() {
  if (!serviceInstance) {
    serviceInstance = createLocalImageRenderService();
  }
  return serviceInstance;
}

module.exports = {
  CODING_FRAME_HEIGHTS,
  HTML_CAPTURE_SCALE,
  HTML_DESIGN_WIDTH,
  HTML_MAX_DESIGN_HEIGHT,
  createLocalImageRenderService,
  getLocalImageRenderService,
  initLocalImageRenderService,
  __test__: { buildHtmlLayoutProbeScript, buildSvgLayoutProbeScript, compileIsoScriptToSvg },
};
