import {normalize} from './core.mjs';
let pdfjsPromise;
let libPromise;
export async function getPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('./vendor/pdfjs/pdf.mjs').then(module => {
    module.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdfjs/pdf.worker.mjs', import.meta.url).href;
    return module;
  }).catch(error => {pdfjsPromise = null; throw error;});
  return pdfjsPromise;
}
export function getPdfLib() {
  if (window.PDFLib) return Promise.resolve(window.PDFLib);
  if (!libPromise) libPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = './vendor/pdf-lib/pdf-lib.min.js';
    script.onload = () => resolve(window.PDFLib); script.onerror = () => {libPromise = null; reject(new Error('PDF 分页组件加载失败，请刷新后重试。'));};
    document.head.append(script);
  });
  return libPromise;
}
export async function openPdf(file) {
  const pdfjs = await getPdfjs();
  const data = new Uint8Array(await file.arrayBuffer());
  const task = pdfjs.getDocument({data,
    cMapUrl: new URL('./vendor/pdfjs/cmaps/', import.meta.url).href, cMapPacked: true,
    standardFontDataUrl: new URL('./vendor/pdfjs/standard_fonts/', import.meta.url).href,
    wasmUrl: new URL('./vendor/pdfjs/wasm/', import.meta.url).href,
    isEvalSupported: false,
  });
  task.onPassword = () => {task.destroy();};
  try { return await task.promise; }
  catch (error) { if (/password|destroyed/i.test(error?.message || '') || error?.name === 'PasswordException') throw new Error(`${file.name} 有密码保护，请解密后重新上传。`); throw new Error(`${file.name} 无法读取为 PDF，请检查文件是否损坏。`); }
}
export async function closePdf(doc) { if (doc) await doc.loadingTask.destroy(); }
export async function prepareFile(fileState, update) {
  const doc = await openPdf(fileState.file);
  try {
    if (!fileState.chunks) {
      fileState.pages = [];
      for (let number = 1; number <= doc.numPages; number++) {
        const page = await doc.getPage(number);
        const content = await page.getTextContent();
        const text = content.items.map(item => item.str ?? '').join(' ');
        fileState.pages.push({number, text, imageHeavy: normalize(text).length < 30});
        page.cleanup(); update(`读取 ${fileState.name}：${number} / ${doc.numPages} 页`);
      }
      const buffer = await fileState.file.arrayBuffer();
      fileState.sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))].map(x => x.toString(16).padStart(2, '0')).join('');
      fileState.chunks = [];
      let chunk = [];
      let characters = 0;
      for (const page of fileState.pages) {
        if (chunk.length && (chunk.length >= 8 || characters + page.text.length > 38000)) {fileState.chunks.push({pages: chunk, result: null}); chunk = []; characters = 0;}
        chunk.push(page.number); characters += page.text.length;
      }
      if (chunk.length) fileState.chunks.push({pages: chunk, result: null});
    }
    return doc.numPages;
  } finally { await closePdf(doc); }
}
export async function loadForSplitting(fileState) {
  const {PDFDocument} = await getPdfLib();
  try {return await PDFDocument.load(await fileState.file.arrayBuffer(), {updateMetadata: false});}
  catch (error) {throw new Error(/encrypt|password/i.test(error?.message || '') ? `${fileState.name} 有密码保护，请解密后上传。` : `${fileState.name} 无法分页，请检查 PDF 是否有效。`);}
}
export async function makeChunk(source, numbers) {
  const {PDFDocument} = await getPdfLib();
  const target = await PDFDocument.create();
  for (const page of await target.copyPages(source, numbers.map(n => n - 1))) target.addPage(page);
  return target.save();
}
export async function paintPage(doc, number, canvas, overlay, quote = '') {
  const page = await doc.getPage(number);
  const base = page.getViewport({scale: 1});
  const available = Math.max(240, (canvas.closest('.pdf-stage')?.clientWidth || canvas.parentElement.clientWidth) - 24);
  const scale = Math.min(1.8, available / base.width);
  const viewport = page.getViewport({scale});
  const density = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(viewport.width * density); canvas.height = Math.round(viewport.height * density);
  canvas.style.width = `${viewport.width}px`; canvas.style.height = `${viewport.height}px`;
  overlay.style.width = `${viewport.width}px`; overlay.style.height = `${viewport.height}px`; overlay.replaceChildren();
  await page.render({canvasContext: canvas.getContext('2d'), viewport, transform: density === 1 ? undefined : [density, 0, 0, density, 0, 0]}).promise;
  const pdfjs = await getPdfjs();
  const content = await page.getTextContent();
  const joined = content.items.map(item => normalize(item.str || '')).join('');
  const needle = normalize(quote);
  const start = needle ? joined.indexOf(needle) : -1;
  let offset = 0;
  if (start >= 0) for (const item of content.items) {
    const length = normalize(item.str || '').length;
    if (length && offset < start + needle.length && offset + length > start) {
      const matrix = pdfjs.Util.transform(viewport.transform, item.transform);
      const height = Math.max(8, Math.hypot(matrix[2], matrix[3]));
      const mark = document.createElement('span'); mark.className = 'pdf-highlight';
      mark.style.left = `${Math.max(0, matrix[4] - 2)}px`; mark.style.top = `${Math.max(0, matrix[5] - height - 1)}px`;
      mark.style.width = `${Math.max(4, Math.abs(item.width * scale) + 4)}px`; mark.style.height = `${height + 5}px`;
      overlay.append(mark);
    }
    offset += length;
  }
  return {matched: start >= 0, pages: doc.numPages};
}
