// PDF 工具：全部在瀏覽器內執行，不連線到任何外部伺服器。
import * as pdfjs from './vendor/pdfjs/pdf.min.mjs';
import { PDFDocument } from './vendor/pdf-lib.esm.min.js';
import * as docx from './vendor/docx.min.mjs';
import { encryptOfficeFile } from './office-encrypt.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const base = (p) => new URL(p, import.meta.url).href;
const PDFJS_OPTIONS = {
  cMapUrl: base('./vendor/pdfjs/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: base('./vendor/pdfjs/standard_fonts/'),
  wasmUrl: base('./vendor/pdfjs/wasm/'),
  iccUrl: base('./vendor/pdfjs/iccs/'),
  isEvalSupported: false,
  enableXfa: false,
};

const $ = (id) => document.getElementById(id);
const state = { bytes: null, name: '', password: '', pdf: null, observer: null, busy: false };

// ---------- 共用小工具 ----------
function showMsg(el, text, kind = 'error') {
  el.textContent = text;
  el.className = `msg ${kind}`;
  el.hidden = !text;
}
function setProgress(ratio, text) {
  $('progress').hidden = false;
  $('progress-bar').style.width = `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`;
  $('progress-text').textContent = text;
}
const nextFrame = () => new Promise((r) => setTimeout(r, 0));
const formatSize = (n) => (n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const baseName = (name) => name.replace(/\.pdf$/i, '') || 'document';
const isPasswordError = (e) => e && (e.name === 'PasswordException' || e.constructor?.name === 'PasswordException');

function download(bytes, filename, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// 「1-3, 5, 8-」→ [0,1,2,4,7,8,...]（0 起算）
function parseRange(text, count) {
  const pages = new Set();
  const parts = text.replace(/[，、；;]/g, ',').replace(/[－—–~～]/g, '-').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('請輸入要匯出的頁碼，例如 1-3, 5');
  for (const part of parts) {
    const m = part.match(/^(\d*)\s*(-?)\s*(\d*)$/);
    if (!m || (!m[1] && !m[3])) throw new Error(`看不懂頁碼「${part}」，請用像 1-3, 5 的格式`);
    const from = m[1] ? +m[1] : 1;
    const to = m[2] ? (m[3] ? +m[3] : count) : from;
    if (from < 1 || to > count || from > to) throw new Error(`頁碼「${part}」超出範圍（這份檔案共 ${count} 頁）`);
    for (let i = from; i <= to; i++) pages.add(i - 1);
  }
  return [...pages].sort((a, b) => a - b);
}

// ---------- 步驟 1：選擇檔案 ----------
async function handleFile(file) {
  if (state.busy) return;
  showMsg($('file-msg'), '');
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    showMsg($('file-msg'), '這不是 PDF 檔，請選擇副檔名為 .pdf 的檔案。');
    return;
  }
  await closeFile();
  state.bytes = new Uint8Array(await file.arrayBuffer());
  state.name = file.name;
  const head = new TextDecoder('latin1').decode(state.bytes.subarray(0, 1024));
  if (!head.includes('%PDF')) {
    showMsg($('file-msg'), '這個檔案看起來不是有效的 PDF。');
    state.bytes = null;
    return;
  }
  await tryOpen('');
}

async function tryOpen(password) {
  const pwMsg = $('pw-msg');
  try {
    // pdf.js 會把資料轉移給 worker，所以傳一份複本，原始位元組留給 pdf-lib 用
    const task = pdfjs.getDocument({ ...PDFJS_OPTIONS, data: state.bytes.slice(), password });
    state.pdf = await task.promise;
    state.password = password;
    $('pw').value = '';
    $('step-password').hidden = true;
    showMsg(pwMsg, '');
    await showExport();
  } catch (e) {
    if (isPasswordError(e)) {
      $('step-password').hidden = false;
      $('step-export').hidden = true;
      if (e.code === pdfjs.PasswordResponses.INCORRECT_PASSWORD) {
        showMsg(pwMsg, '密碼不正確，請再試一次。（注意大小寫與全形／半形）');
        $('pw').select();
      } else {
        showMsg(pwMsg, '');
        $('pw').focus();
      }
      return;
    }
    console.error(e);
    showMsg($('file-msg'), `無法開啟這個 PDF：${e.message || e}`);
  }
}

async function closeFile() {
  if (state.observer) state.observer.disconnect();
  if (state.pdf) await state.pdf.destroy().catch(() => {});
  Object.assign(state, { bytes: null, name: '', password: '', pdf: null, observer: null });
  $('pages').replaceChildren();
  $('step-password').hidden = true;
  $('step-export').hidden = true;
  $('progress').hidden = true;
  showMsg($('export-msg'), '');
  showMsg($('pw-msg'), '');
  $('pw').value = $('new-pw').value = $('new-pw2').value = '';
  $('same-pw').checked = false;
  $('file').value = '';
}

// ---------- 步驟 3：預覽 ----------
async function showExport() {
  const n = state.pdf.numPages;
  $('file-info').textContent = `${state.name} · ${n} 頁 · ${formatSize(state.bytes.length)}${state.password ? ' · 已用密碼開啟' : ''}`;
  $('out-name').value = baseName(state.name);
  $('same-pw').disabled = !state.password;
  $('same-pw').parentElement.hidden = !state.password;
  $('step-export').hidden = false;
  updateOptions();

  const first = await state.pdf.getPage(1);
  const vp = first.getViewport({ scale: 1 });
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= n; i++) {
    const fig = document.createElement('figure');
    fig.className = 'page';
    fig.dataset.page = i;
    const canvas = document.createElement('canvas');
    canvas.className = 'sheet';
    canvas.width = 120;
    canvas.height = Math.round((120 * vp.height) / vp.width);
    const cap = document.createElement('figcaption');
    cap.textContent = `第 ${i} 頁`;
    fig.append(canvas, cap);
    frag.append(fig);
  }
  $('pages').replaceChildren(frag);

  const pdf = state.pdf;
  state.observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        state.observer.unobserve(entry.target);
        renderThumb(pdf, entry.target).catch((e) => console.warn('thumb', e));
      }
    },
    { rootMargin: '400px' },
  );
  for (const fig of $('pages').children) state.observer.observe(fig);
  $('step-export').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function renderThumb(pdf, fig) {
  if (pdf !== state.pdf) return;
  const page = await pdf.getPage(+fig.dataset.page);
  const canvas = fig.querySelector('canvas');
  const cssWidth = Math.max(canvas.clientWidth, 160);
  const vp1 = page.getViewport({ scale: 1 });
  const scale = (cssWidth * Math.min(window.devicePixelRatio || 1, 2)) / vp1.width;
  const vp = page.getViewport({ scale });
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport: vp, background: '#ffffff' }).promise;
  page.cleanup();
}

// 把一頁畫成 JPEG（用於「版面一致」的 Word，以及備援的影像 PDF）
const MAX_PIXELS = 12_000_000; // iOS Safari 的 canvas 上限約 16.7M 像素，保留餘裕
async function renderPageJpeg(pageNo, dpi = 200) {
  const page = await state.pdf.getPage(pageNo);
  const vp1 = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const area = vp1.width * vp1.height * scale * scale;
  if (area > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / area);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  canvas.width = canvas.height = 0; // 釋放記憶體
  page.cleanup();
  return { data: new Uint8Array(await blob.arrayBuffer()), widthPt: vp1.width, heightPt: vp1.height };
}

// ---------- 匯出：PDF ----------
async function exportPdf(indices, enc) {
  setProgress(0.1, '正在解密並讀取 PDF…');
  let out;
  try {
    const src = await PDFDocument.load(state.bytes, { password: state.password, updateMetadata: false });
    let doc = src;
    if (indices.length !== src.getPageCount()) {
      setProgress(0.4, '正在擷取指定頁面…');
      doc = await PDFDocument.create({ updateMetadata: false });
      const pages = await doc.copyPages(src, indices);
      pages.forEach((p) => doc.addPage(p));
      const title = src.getTitle();
      if (title) doc.setTitle(title);
    }
    if (enc) {
      setProgress(0.7, '正在加密…');
      doc.encrypt(pdfEncryptOptions(enc));
    }
    setProgress(0.85, '正在產生檔案…');
    out = await doc.save();
  } catch (e) {
    if (isPasswordError(e)) throw e;
    console.warn('pdf-lib failed, falling back to image PDF', e);
    out = await imagePdf(indices, enc);
    return { bytes: out, note: '這份 PDF 的內部結構比較特殊，已改用「影像方式」重建：外觀相同，但文字無法選取。' };
  }
  return { bytes: out };
}

function pdfEncryptOptions(enc) {
  const ownerBytes = crypto.getRandomValues(new Uint8Array(24));
  return {
    userPassword: enc.password,
    ownerPassword: btoa(String.fromCharCode(...ownerBytes)),
    permissions: {
      printing: $('perm-print').checked ? 'highResolution' : false,
      copying: $('perm-copy').checked,
      contentAccessibility: true,
      modifying: $('perm-edit').checked,
      annotating: $('perm-edit').checked,
      fillingForms: true,
      documentAssembly: $('perm-edit').checked,
    },
  };
}

async function imagePdf(indices, enc) {
  const doc = await PDFDocument.create();
  for (let k = 0; k < indices.length; k++) {
    setProgress(0.1 + (0.8 * k) / indices.length, `正在轉換第 ${indices[k] + 1} 頁（${k + 1}/${indices.length}）…`);
    const img = await renderPageJpeg(indices[k] + 1);
    const jpg = await doc.embedJpg(img.data);
    const page = doc.addPage([img.widthPt, img.heightPt]);
    page.drawImage(jpg, { x: 0, y: 0, width: img.widthPt, height: img.heightPt });
    await nextFrame();
  }
  if (enc) doc.encrypt(pdfEncryptOptions(enc));
  return doc.save();
}

// ---------- 匯出：Word（可編輯文字） ----------
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯　-〿]/;

// 把一頁的文字片段組成「行」
async function pageLines(pageNo) {
  const page = await state.pdf.getPage(pageNo);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const lines = [];
  let cur = null;
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    // 轉成頁面座標（處理旋轉頁面），y 往下為正
    const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
    const size = Math.hypot(it.transform[2], it.transform[3]) || Math.abs(it.height) || 10;
    const w = it.width || 0;
    if (!it.str.trim()) {
      if (cur && it.str.length) cur.text += cur.text.endsWith(' ') ? '' : ' ';
      if (it.hasEOL) cur = null;
      continue;
    }
    const sameLine = cur && Math.abs(y - cur.y) < Math.max(size, cur.size) * 0.5 && x > cur.left - size;
    if (!sameLine) {
      cur = { text: '', y, size, left: x, right: x, sizeWeight: 0, sizeSum: 0 };
      lines.push(cur);
    } else {
      const gap = x - cur.right;
      const last = cur.text.slice(-1);
      if (gap > size * 1.5) cur.text += '    ';
      else if (gap > size * 0.2 && last !== ' ' && !(CJK.test(last) && CJK.test(it.str[0]))) cur.text += ' ';
    }
    cur.text += it.str;
    cur.right = Math.max(cur.right, x + w);
    cur.sizeSum += size * it.str.length;
    cur.sizeWeight += it.str.length;
    if (it.hasEOL) cur = null;
  }
  page.cleanup();
  for (const l of lines) {
    l.size = l.sizeWeight ? l.sizeSum / l.sizeWeight : l.size;
    l.text = l.text.replace(/\s+$/, '');
  }
  return { lines: lines.filter((l) => l.text), width: vp.width, height: vp.height };
}

// 把連續的行合併成段落：行距正常、字級相同、上一行寫到接近右邊界時才合併
const LIST_START = /^([•●○■□◆◇▪\-–*]|\(?\d{1,3}[.)、]|[a-zA-Z][.)]|[一二三四五六七八九十]+、|（[一二三四五六七八九十\d]+）)/;
function linesToParagraphs(lines) {
  if (!lines.length) return [];
  const rightEdge = Math.max(...lines.map((l) => l.right));
  const leftEdge = Math.min(...lines.map((l) => l.left));
  const paras = [];
  let p = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const prev = lines[i - 1];
    const merge =
      p && prev &&
      Math.abs(l.size - prev.size) < 0.6 &&
      l.y - prev.y > 0 && l.y - prev.y < prev.size * 1.9 &&
      prev.right > leftEdge + (rightEdge - leftEdge) * 0.85 &&
      !LIST_START.test(l.text);
    if (merge) {
      const a = p.text.slice(-1);
      const b = l.text[0];
      if (CJK.test(a) || CJK.test(b)) p.text += l.text;
      else if (a === '-' && /[a-z]/.test(b)) p.text = p.text.slice(0, -1) + l.text;
      else p.text += ' ' + l.text;
    } else {
      p = { text: l.text, size: l.size, indent: l.left - leftEdge, spaceBefore: prev ? l.y - prev.y - prev.size * 1.2 : 0 };
      paras.push(p);
    }
  }
  return paras;
}

const docFont = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'Microsoft JhengHei', cs: 'Calibri' };
const pt2twip = (pt) => Math.round(pt * 20);

async function exportWordText(indices) {
  const pages = [];
  let chars = 0;
  for (let k = 0; k < indices.length; k++) {
    setProgress((0.7 * k) / indices.length, `正在讀取第 ${indices[k] + 1} 頁的文字（${k + 1}/${indices.length}）…`);
    const pg = await pageLines(indices[k] + 1);
    const paras = linesToParagraphs(pg.lines);
    chars += paras.reduce((n, p) => n + p.text.length, 0);
    pages.push({ ...pg, paras });
    if (k % 10 === 9) await nextFrame();
  }
  if (chars === 0) {
    throw new Error('這份 PDF 抓不到任何文字，很可能是掃描檔（內容其實是圖片）。請改選「Word（版面一致）」。');
  }

  const sizes = pages.flatMap((p) => p.paras.map((x) => x.size)).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)] || 11;
  const children = [];
  pages.forEach((pg, pi) => {
    if (!pg.paras.length) {
      children.push(new docx.Paragraph({ pageBreakBefore: pi > 0, children: [] }));
      return;
    }
    pg.paras.forEach((p, i) => {
      const size = Math.min(Math.max(p.size, 7), 40);
      const heading = p.size >= body * 1.25 && p.text.length < 120;
      children.push(
        new docx.Paragraph({
          pageBreakBefore: pi > 0 && i === 0,
          indent: p.indent > 8 ? { left: pt2twip(Math.min(p.indent, 200)) } : undefined,
          spacing: { before: i > 0 && p.spaceBefore > body * 0.4 ? pt2twip(Math.min(p.spaceBefore, 36)) : 0, after: 0 },
          children: p.text.split(/\t/).map((t) => new docx.TextRun({ text: t, size: Math.round(size * 2), bold: heading, font: docFont })),
        }),
      );
    });
  });

  const first = pages[0];
  const landscape = first.width > first.height;
  setProgress(0.8, '正在產生 Word 檔…');
  const doc = new docx.Document({
    creator: 'PDF 工具',
    styles: { default: { document: { run: { font: docFont, size: Math.round(body * 2) } } } },
    sections: [
      {
        properties: {
          page: {
            size: { width: pt2twip(Math.min(first.width, first.height)), height: pt2twip(Math.max(first.width, first.height)), orientation: landscape ? docx.PageOrientation.LANDSCAPE : docx.PageOrientation.PORTRAIT },
            margin: { top: 1134, bottom: 1134, left: 1134, right: 1134 },
          },
        },
        children,
      },
    ],
  });
  return new Uint8Array(await (await docx.Packer.toBlob(doc)).arrayBuffer());
}

// ---------- 匯出：Word（版面一致） ----------
async function exportWordImage(indices) {
  const sections = [];
  for (let k = 0; k < indices.length; k++) {
    setProgress((0.85 * k) / indices.length, `正在轉換第 ${indices[k] + 1} 頁（${k + 1}/${indices.length}）…`);
    const img = await renderPageJpeg(indices[k] + 1);
    const wPx = (img.widthPt * 96) / 72;
    const hPx = (img.heightPt * 96) / 72;
    const landscape = img.widthPt > img.heightPt;
    sections.push({
      properties: {
        page: {
          size: { width: pt2twip(Math.min(img.widthPt, img.heightPt)), height: pt2twip(Math.max(img.widthPt, img.heightPt)), orientation: landscape ? docx.PageOrientation.LANDSCAPE : docx.PageOrientation.PORTRAIT },
          margin: { top: 0, bottom: 0, left: 0, right: 0, header: 0, footer: 0 },
        },
      },
      children: [
        new docx.Paragraph({
          spacing: { before: 0, after: 0, line: 20, lineRule: docx.LineRuleType.EXACT },
          children: [
            new docx.ImageRun({
              type: 'jpg',
              data: img.data,
              transformation: { width: wPx, height: hPx },
              altText: { name: `Page ${indices[k] + 1}`, description: `第 ${indices[k] + 1} 頁`, title: `第 ${indices[k] + 1} 頁` },
              floating: {
                horizontalPosition: { relative: docx.HorizontalPositionRelativeFrom.PAGE, offset: 0 },
                verticalPosition: { relative: docx.VerticalPositionRelativeFrom.PAGE, offset: 0 },
                behindDocument: true,
                allowOverlap: true,
                lockAnchor: true,
              },
            }),
          ],
        }),
      ],
    });
    await nextFrame();
  }
  setProgress(0.9, '正在產生 Word 檔…');
  const doc = new docx.Document({ creator: 'PDF 工具', sections });
  return new Uint8Array(await (await docx.Packer.toBlob(doc)).arrayBuffer());
}

// ---------- 匯出主流程 ----------
function readOptions() {
  const format = document.querySelector('input[name=format]:checked').value;
  const n = state.pdf.numPages;
  const indices = document.querySelector('input[name=range]:checked').value === 'all'
    ? [...Array(n).keys()]
    : parseRange($('range-input').value, n);
  let enc = null;
  if (document.querySelector('input[name=encrypt]:checked').value === 'yes') {
    const pw = $('same-pw').checked ? state.password : $('new-pw').value;
    if (!pw) throw new Error('請輸入要給匯出檔案的新密碼。');
    if (!$('same-pw').checked && pw !== $('new-pw2').value) throw new Error('兩次輸入的新密碼不一樣，請重新確認。');
    enc = { password: pw };
  }
  const name = ($('out-name').value.trim() || baseName(state.name)).replace(/[\\/:*?"<>|]/g, '_');
  return { format, indices, enc, name };
}

async function runExport() {
  if (state.busy || !state.pdf) return;
  const msg = $('export-msg');
  showMsg(msg, '');
  $('progress').hidden = true;
  let opts;
  try {
    opts = readOptions();
  } catch (e) {
    showMsg(msg, e.message);
    return;
  }
  state.busy = true;
  $('export').disabled = true;
  $('export').textContent = '處理中…';
  try {
    let result;
    if (opts.format === 'pdf') {
      result = await exportPdf(opts.indices, opts.enc);
      download(result.bytes, `${opts.name}.pdf`, 'application/pdf');
    } else {
      const bytes = opts.format === 'word-text' ? await exportWordText(opts.indices) : await exportWordImage(opts.indices);
      let out = bytes;
      if (opts.enc) {
        out = await encryptOfficeFile(bytes, opts.enc.password, (r) => setProgress(0.9 + r * 0.1, '正在為 Word 檔加上密碼…'));
      }
      result = { bytes: out };
      download(out, `${opts.name}.docx`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    }
    setProgress(1, '完成');
    const what = { pdf: 'PDF', 'word-text': 'Word（可編輯文字）', 'word-image': 'Word（版面一致）' }[opts.format];
    const extra = opts.enc ? '，已加上開啟密碼' : '，沒有密碼';
    showMsg(msg, `已匯出 ${what}，共 ${opts.indices.length} 頁${extra}（${formatSize(result.bytes.length)}）。${result.note ? '\n' + result.note : ''}`, result.note ? 'warn' : 'ok');
  } catch (e) {
    console.error(e);
    $('progress').hidden = true;
    showMsg(msg, e.message ? `匯出失敗：${e.message}` : '匯出失敗，請再試一次。');
  } finally {
    state.busy = false;
    $('export').disabled = false;
    $('export').textContent = '匯出並下載';
  }
}

// ---------- 介面事件 ----------
function updateOptions() {
  const format = document.querySelector('input[name=format]:checked').value;
  const encrypt = document.querySelector('input[name=encrypt]:checked').value === 'yes';
  $('enc-options').hidden = !encrypt;
  $('pdf-perms').hidden = format !== 'pdf';
  $('word-enc-note').hidden = format === 'pdf';
  $('range-input').disabled = document.querySelector('input[name=range]:checked').value !== 'custom';
  const same = $('same-pw').checked;
  $('new-pw').disabled = $('new-pw2').disabled = same;
  if (same) $('new-pw').value = $('new-pw2').value = '';
  $('new-pw').placeholder = $('new-pw2').placeholder = same ? '（使用原本的密碼）' : '';
}

$('file').addEventListener('change', (e) => handleFile(e.target.files[0]));
const drop = $('drop');
for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); handleFile(e.dataTransfer.files[0]); });
// 拖曳到頁面其他地方時不要讓瀏覽器直接打開檔案
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

$('pw-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const pw = $('pw').value;
  if (!pw) { showMsg($('pw-msg'), '請輸入密碼。'); return; }
  tryOpen(pw);
});
$('pw-toggle').addEventListener('click', () => {
  const show = $('pw').type === 'password';
  $('pw').type = show ? 'text' : 'password';
  $('pw-toggle').textContent = show ? '隱藏' : '顯示';
  $('pw-toggle').setAttribute('aria-pressed', String(show));
});
$('close-file').addEventListener('click', () => { closeFile(); $('step-file').scrollIntoView({ behavior: 'smooth' }); });
document.querySelectorAll('input[name=format], input[name=encrypt], input[name=range], #same-pw').forEach((el) => el.addEventListener('change', updateOptions));
document.querySelectorAll('input[name=range]').forEach((el) => el.addEventListener('change', () => { if (el.value === 'custom' && el.checked) $('range-input').focus(); }));
$('range-input').addEventListener('focus', () => { document.querySelector('input[name=range][value=custom]').checked = true; updateOptions(); });
$('export').addEventListener('click', runExport);
