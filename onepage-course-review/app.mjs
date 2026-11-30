import {VERSION, MODEL, RUBRIC, RULE_NOTE, CHUNK_SCHEMA, SCORE_SCHEMA, SYSTEM, escapeHtml as esc, projectKey, validateChunk, collectLedger, validateScore, qualificationLabel, markdownReport, csvCell} from './core.mjs';
import {loadPuter, isSignedIn, signInFromClick, friendlyError, jsonChat, uploadTemporary, deleteTemporary} from './provider.mjs';
import {prepareFile, loadForSplitting, makeChunk, openPdf, closePdf, paintPage} from './pdf.mjs';

const $ = id => document.getElementById(id);
const state = {jobs: [], selected: null, active: 0, paused: true, started: false, sdkReady: false, needsReauth: false, viewer: null, exported: false};
const labels = {queued: '等待评审', reading: '读取 PDF', reviewing: '核查原文', scoring: '生成评分', paused: '已暂停', failed: '需重试', done: '已完成'};
const activeStatuses = new Set(['reading', 'reviewing', 'scoring']);
class Paused extends Error {}
function checkpoint() { if (state.paused) throw new Paused(); }
function notice(message, error = false) { $('notice').textContent = message; $('notice').className = 'notice' + (error ? ' error' : ''); $('notice').hidden = !message; }
function completed() { return state.jobs.filter(job => job.result); }
function selectedJob() { return state.jobs.find(job => job.id === state.selected); }
function number(value) { return Number.isInteger(value) ? String(value) : value.toFixed(1); }
function setProgress(job, message, status) { job.progress = message; if (status) job.status = status; refresh(job.id); }
function refresh(jobId) { renderToolbar(); renderQueue(); if (!jobId || jobId === state.selected) renderResult(); }

function renderToolbar() {
  const done = completed().length;
  const files = state.jobs.reduce((sum, job) => sum + job.files.length, 0);
  $('batch-section').hidden = !state.jobs.length;
  $('batch-count').textContent = `${files} 份 PDF · ${state.jobs.length} 个项目 · 已完成 ${done} 个`;
  $('queue-summary').textContent = `${done} / ${state.jobs.length}`;
  const pending = state.jobs.some(job => ['queued', 'paused'].includes(job.status));
  $('start-batch').disabled = !state.jobs.length || (!state.paused && state.active > 0) || (!pending && state.active === 0);
  $('start-batch').textContent = !state.sdkReady ? '连接 AI 并开始' : state.paused && state.started ? '继续评审' : '开始评审';
  $('pause-batch').hidden = state.paused || !state.active;
  $('retry-failed').hidden = !state.jobs.some(job => job.status === 'failed');
  $('retry-failed').disabled = state.active > 0;
  $('clear-batch').disabled = state.active > 0;
  for (const id of ['export-markdown', 'export-csv', 'export-json']) $(id).disabled = !done;
  $('export-hint').textContent = done ? `已完成 ${done} 个项目，可导出当前全部结果。原始 PDF 不包含在导出文件中。` : '完成的项目可随时导出，关闭页面前请保存。';
  $('batch-progress').hidden = !state.started;
  const finished = state.jobs.filter(job => job.status === 'done' || job.status === 'failed').length;
  $('progress-bar').style.width = `${state.jobs.length ? 100 * finished / state.jobs.length : 0}%`;
}
function renderQueue() {
  $('job-list').innerHTML = state.jobs.map(job => {
    const statusClass = job.status === 'done' ? 'done' : job.status === 'failed' ? 'failed' : job.status === 'paused' ? 'paused' : activeStatuses.has(job.status) ? 'processing' : '';
    return `<div class="job-card${state.selected === job.id ? ' selected' : ''}" role="button" tabindex="0" data-job="${esc(job.id)}" aria-label="查看${esc(job.title)}"${state.selected === job.id ? ' aria-current="true"' : ''}><div class="job-card-head"><span class="job-name">${esc(job.title)}</span>${job.result ? `<span class="job-score">${number(job.result.total)}</span>` : ''}</div><div class="job-meta"><span class="status ${statusClass}">${labels[job.status]}</span><span>${job.files.length} 份${job.files.every(f => f.pages) ? ' · ' + job.files.reduce((sum, f) => sum + f.pages.length, 0) + ' 页' : ''}</span>${!activeStatuses.has(job.status) && !job.result ? `<button class="job-remove" data-remove="${esc(job.id)}" aria-label="移除${esc(job.title)}">移除</button>` : ''}</div>${job.progress ? `<div class="job-progress">${esc(job.progress)}</div>` : ''}</div>`;
  }).join('');
}
function evidenceHTML(ids, result) {
  return [...new Set(ids)].map(id => {
    const c = result.citations.find(value => value.id === id);
    if (!c) return '';
    return `<div class="evidence"><blockquote>“${esc(c.quote)}”</blockquote><div class="evidence-foot"><button class="citation" data-citation="${esc(c.id)}">PDF 第 ${c.page} 页${c.location ? ' · ' + esc(c.location) : ''} ↗</button><span class="evidence-mark${c.verification === 'image_review' ? ' image' : ''}">${c.verification === 'text_match' ? '引文已匹配文本层' : '图像识读 · 待复核'}</span></div><div class="evidence-file">${esc(c.file_name)}</div></div>`;
  }).join('');
}
function renderResult() {
  const job = selectedJob();
  const panel = $('result-panel');
  if (!job) { panel.innerHTML = '<div class="empty-result"><span aria-hidden="true">✓</span><h3>结果会显示在这里</h3><p>选好文件后点击「开始评审」。无需填写分数、理由或证据。</p></div>'; return; }
  if (!job.result) {
    const heading = job.status === 'failed' ? '这个项目尚未生成有效评分' : job.status === 'queued' ? '材料已加入队列' : job.status === 'paused' ? '进度已保留' : '正在核查原文';
    panel.innerHTML = `<div class="empty-result"><span aria-hidden="true">${job.status === 'failed' ? '!' : '…'}</span><h3>${heading}</h3><p>${esc(job.progress || '点击「开始评审」，系统会自动读取 PDF、核对量表并定位证据。')}</p></div>`;
    return;
  }
  const r = job.result;
  const badgeClass = r.textbook.status === 'confirmed' ? 'failed' : r.textbook.status === 'ambiguous' ? 'paused' : 'done';
  panel.innerHTML = `<div class="result-header"><div class="result-eyebrow">${esc(r.identity.project_id || job.key || '课程评审')} · ${r.pages_reviewed.length} 页原始材料</div><h2>${esc(r.identity.title || job.title)}</h2><div class="result-totals"><div class="score-large">${number(r.total)} <small>/ 100${r.provisional ? ' · 暂评' : ' · 建议分'}</small></div><span class="status ${badgeClass}">${qualificationLabel(r)}</span></div><p class="result-sources">${job.files.map(f => esc(f.name)).join('；')}${r.identity.school ? '<br>' + esc(r.identity.school) : ''}</p></div><section class="qualification"><h3>教材资格核查${r.textbook.status === 'confirmed' ? ' · 分数仅供质量诊断，不能覆盖否决项' : ''}</h3><p>${esc(r.textbook.reason)}</p>${evidenceHTML(r.textbook.evidence_ids, r)}</section>${r.criteria.map(d => `<section class="criterion" data-dimension="${d.id}"><div class="criterion-title"><h3>${d.name}</h3><span class="dimension-score">${number(d.score)} <small>/ ${d.max}</small></span></div><p class="standard"><span class="label">评分标准</span>${esc(d.standard)}</p><p class="reason"><span class="label">打分依据</span>${esc(d.reason)}</p>${d.deductions.length ? `<ul class="deductions">${d.deductions.map(x => `<li>扣 ${number(x.points)} 分：${esc(x.reason)}${x.missing_after_full_review ? '<br><span class="missing">已核本项目全部已读页，当前未找到对应证据；不以某一句话证明“没有”。</span>' : ''}</li>`).join('')}</ul>` : ''}${evidenceHTML([...d.positive_evidence_ids, ...d.deductions.flatMap(x => x.evidence_ids)], r)}</section>`).join('')}${r.warnings.length ? `<div class="result-warnings"><ul>${r.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}<div class="result-foot">AI 模型：${MODEL} · 固定量表 v${VERSION} · 页码均为原 PDF 实际页序。${r.textbook.status === 'not_found' ? '“未见确证”不等于证明不存在。' : ''}</div>`;
}

function addFiles(files) {
  let added = 0, duplicates = 0;
  const rejected = [];
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {rejected.push(`${file.name} 不是 PDF`); continue;}
    if (!file.size) {rejected.push(`${file.name} 是空文件`); continue;}
    if (file.size > 100 * 1024 * 1024) {rejected.push(`${file.name} 超过单文件 100 MB 上限`); continue;}
    if (state.jobs.some(job => job.files.some(f => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified))) {duplicates++; continue;}
    const key = projectKey(file.name);
    let job = key ? state.jobs.find(j => j.key === key) : null;
    if (job && (job.result || activeStatuses.has(job.status) || job.files.some(f => f.chunks?.some(c => c.result)))) {rejected.push(`${file.name} 对应项目已经开始评审，请先完成或移除该项目后，将全部分册一起上传`); continue;}
    const fileState = {id: crypto.randomUUID(), file, name: file.name, size: file.size, lastModified: file.lastModified};
    if (!job) {job = {id: crypto.randomUUID(), key, title: file.name.replace(/\.pdf$/i, ''), files: [], status: 'queued', progress: '', result: null, cleanupWarnings: []}; state.jobs.push(job);}
    job.files.push(fileState); if (job.files.length > 1) job.title = `${key} · ${job.files.length} 份材料`;
    if (!state.selected) state.selected = job.id;
    added++;
  }
  if (added) state.exported = false;
  notice([added ? `已加入 ${added} 份 PDF。` : '', duplicates ? `${duplicates} 份重复文件已跳过。` : '', ...rejected].filter(Boolean).join(' '), rejected.length > 0);
  refresh();
  if (state.started && !state.paused) pump();
}

async function requestValidated(prompt, schema, name, path, validator) {
  let repair = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    checkpoint();
    let raw;
    try {raw = await jsonChat(prompt, schema, name, path, repair);}
    catch (error) {if (error.validation && attempt === 0) {repair = error.message; continue;} throw error;}
    try {return validator(raw);}
    catch (error) {if (attempt === 1) throw error; repair = error.message;}
  }
}
function chunkPrompt(job, file, chunk) {
  const pages = chunk.pages.map((number, index) => ({original_pdf_page: number, attachment_page: index + 1, text_layer: file.pages[number - 1].text, text_layer_sparse: file.pages[number - 1].imageHeavy}));
  return `任务：逐页读取这一段 PDF，为后续完整课程评分建立证据，不在分段阶段打分。附件页序与原始 PDF 页序的映射见输入。所有引用的 page 必须填写 original_pdf_page，不能用附件页序或印刷页码。
对五个维度记录有实质价值的长处、问题和上下文，按相同事实合并观察；每条给出本段原文，通常1至3处。不要为凑五维而引用无关句。仅本段未出现某材料时不得写成全课程没有。只返回实际观察，允许 observations 为空。
quote 要逐字摘录，可跨换行，不使用省略号拼接。可在 text_layer 中逐字匹配的引文 source 填 text；图像、表格或文本层有错序/漏字时，核对附件原页后用 image，不伪称已匹配。location 给出页内小标题/表格对应课程行/段落特征，不能编行号。教材事实必须核对本课归属；只有计划、表头、他课行、公开出版读物等要排除。
不能读清的原始 PDF 页号放 unreadable_pages；真正空白分隔页不算无法读清。身份无法确认时字段填空字符串，不猜。一个合订文件包含多个独立申报课程且无法作为一个课程评分时 multiple_projects=true。不要把多个课时当多个课程。
INPUT_JSON\n${JSON.stringify({project_key: job.key, file_id: file.id, file_name: file.name, other_files_in_same_project: job.files.map(f => f.name), pages})}\nEND_INPUT`;
}
function scorePayload(job, ledger, observations = ledger.observations) {
  const refs = new Set([...observations.flatMap(o => o.evidence_ids), ...ledger.textbook.flatMap(t => t.evidence_ids)]);
  return {identities: [...new Map(ledger.identities.map(i => [JSON.stringify(i), i])).values()], scope: job.files.map(f => ({file_id: f.id, file_name: f.name, original_pdf_pages: f.pages.length, all_chunks_reviewed: f.chunks.every(c => c.result)})), observations, textbook: ledger.textbook, citations: ledger.citations.filter(c => refs.has(c.id)), unreadable_pages: ledger.unreadable_pages};
}
async function compactIfNeeded(job, ledger) {
  let observations = ledger.observations;
  for (let round = 0; JSON.stringify(scorePayload(job, ledger, observations)).length > 170000; round++) {
    if (round >= 4) throw new Error('单个课程证据量超出当前模型上下文，已保留分段进度；请按独立课程整理材料后重试。没有截断原文后继续给分。');
    setProgress(job, '材料较多，正在合并重复证据，保留各维度独立问题和原文位置', 'scoring');
    const compacted = [];
    for (const dimension of RUBRIC) {
      let batch = [], characters = 0;
      const groups = [];
      for (const item of observations.filter(o => o.dimension_id === dimension.id)) {
        const refs = new Set(item.evidence_ids);
        const length = JSON.stringify({item, citations: ledger.citations.filter(c => refs.has(c.id))}).length;
        if (batch.length && characters + length > 38000) {groups.push(batch); batch = []; characters = 0;}
        batch.push(item); characters += length;
      }
      if (batch.length) groups.push(batch);
      for (const items of groups) {
        checkpoint();
        const refs = new Set(items.flatMap(o => o.evidence_ids));
        const schema = {type: 'object', properties: {observations: {type: 'array', items: {type: 'object', properties: {dimension_id: {type: 'string', enum: [dimension.id]}, polarity: {type: 'string', enum: ['strength', 'issue', 'context']}, finding: {type: 'string'}, evidence_ids: {type: 'array', items: {type: 'string'}}}, required: ['dimension_id', 'polarity', 'finding', 'evidence_ids'], additionalProperties: false}}}, required: ['observations'], additionalProperties: false};
        const prompt = `任务：合并 ${dimension.name} 的重复观察。保留全部不同实质问题和主要长处，合并同根重复描述。每个合并后的发现保留最有代表性的原文 evidence_ids，不能新增编号、改变事实、把缺口说成事实不存在。不要评分。\n${JSON.stringify({observations: items, citations: ledger.citations.filter(c => refs.has(c.id))})}`;
        const result = await requestValidated(prompt, schema, 'course_evidence_compaction', null, raw => {
          if (!Array.isArray(raw.observations) || (!raw.observations.length && items.length)) throw new Error('合并证据时丢失了全部观察。');
          for (const o of raw.observations) if (o.dimension_id !== dimension.id || !['strength', 'issue', 'context'].includes(o.polarity) || typeof o.finding !== 'string' || !o.finding.trim() || !Array.isArray(o.evidence_ids) || !o.evidence_ids.length || o.evidence_ids.some(id => !refs.has(id))) throw new Error('合并证据包含无效的原文引用。');
          return raw;
        });
        compacted.push(...result.observations);
      }
    }
    observations = compacted;
  }
  return scorePayload(job, ledger, observations);
}

async function processJob(job) {
  job.startedAt ||= new Date().toISOString();
  for (const file of job.files) {
    checkpoint();
    if (!file.chunks) await prepareFile(file, message => setProgress(job, message, 'reading'));
    checkpoint();
    let source;
    try {
      for (let index = 0; index < file.chunks.length; index++) {
        const chunk = file.chunks[index];
        if (chunk.result) continue;
        checkpoint();
        source ||= await loadForSplitting(file);
        const bytes = await makeChunk(source, chunk.pages);
        if (bytes.byteLength > 18 * 1024 * 1024) {
          if (chunk.pages.length === 1) throw new Error(`${file.name} 第 ${chunk.pages[0]} 页单页超过 AI 附件大小限制，请压缩 PDF 后重试。`);
          const half = Math.ceil(chunk.pages.length / 2);
          file.chunks.splice(index, 1, {pages: chunk.pages.slice(0, half), result: null}, {pages: chunk.pages.slice(half), result: null});
          index--; continue;
        }
        checkpoint();
        setProgress(job, `核查 ${file.name}：第 ${chunk.pages[0]}–${chunk.pages.at(-1)} 页（${index + 1}/${file.chunks.length} 段）`, 'reviewing');
        let path;
        try {
          path = await uploadTemporary(bytes);
          chunk.result = await requestValidated(chunkPrompt(job, file, chunk), CHUNK_SCHEMA, 'course_page_evidence', path, raw => validateChunk(raw, file, chunk.pages.map(n => file.pages[n - 1])));
          state.exported = false;
        } finally {
          if (path) try {await deleteTemporary(path);} catch {job.cleanupWarnings.push(`AI 服务中的临时 PDF 未确认删除：${path}。请到 Puter 文件存储检查并删除。`);}
        }
      }
    } finally {source = null;}
  }
  checkpoint();
  const ledger = collectLedger(job.files.flatMap(f => f.chunks.map(c => c.result)));
  const payload = await compactIfNeeded(job, ledger);
  checkpoint();
  setProgress(job, `已核查 ${ledger.pages_reviewed.length} 页，正在按五项量表评分并校验引用`, 'scoring');
  const prompt = `任务：基于所有文件已完成的逐页核查，为一个完整课程评分。不要按分段平均分。固定五项：${JSON.stringify(RUBRIC)}。
输入含所有材料的范围与原文证据。每个维度 score 以0.5分为最小单位；从该项满分减去 deductions[].points 得到，数值必须完全一致。reason 同时解释认可了哪些内容、为何扣这些分。得分大于0必须有 positive_evidence_ids 支持。每条 deduction 引用相关 evidence_ids；只在所有分册全部核查、无未读清页且仍未找到必需内容时，才可 missing_after_full_review=true 并明确已查范围，不能编引文证明不存在。没有当前规则支持的新硬性要求不能扣分。
issue_id 为跨维度唯一的实质问题标识，同一实质问题只能在一个主要维度扣分；其他维度可解释但不重复扣。不以某一局部问题否定全部已有长处。reason 和扣分理由必须具体到本课事实，不套模板。
教材核查独立：本课已有教材的明确实页、自述或本课学校表对应行填有才可 confirmed；“校本课程”、计划编写、表头、别课记录不得触发；存在性质歧义标 ambiguous。not_found 表述“已核范围未见明确证据”，不能保证绝对不存在。必须引用已有证据ID，不能凭关键词否决。图像引文另标待核；不可读页、外部资源未核等如实写 warnings。
identity 综合课程题名、完整编号、学校与分册一致性；发现多个独立课程或明显错混材料时 multiple_projects=true，不强行合并评分。仅输出所需JSON。
INPUT_JSON\n${JSON.stringify(payload)}\nEND_INPUT`;
  job.result = await requestValidated(prompt, SCORE_SCHEMA, 'course_final_scoring', null, raw => validateScore(raw, ledger));
  job.result.warnings.push(...[...new Set(job.cleanupWarnings)]);
  job.completedAt = new Date().toISOString(); job.status = 'done'; job.progress = `已完成 ${ledger.pages_reviewed.length} 页核查 · ${job.result.provisional ? '含待复核证据' : '分值和引用已通过结构校验'}`;
  state.exported = false;
}
function pump() {
  if (state.paused) {refresh(); return;}
  while (state.active < 2) {
    const job = state.jobs.find(j => ['queued', 'paused'].includes(j.status));
    if (!job) break;
    job.status = 'reading'; state.active++;
    processJob(job).catch(error => {
      if (error instanceof Paused) {job.status = 'paused'; job.progress = '已保留完成的分段，继续时不会重跑已成功核查的段落。'; return;}
      const failure = friendlyError(error);
      job.status = ['quota', 'auth'].includes(failure.kind) ? 'paused' : 'failed'; job.progress = failure.message;
      if (['quota', 'auth'].includes(failure.kind)) {state.paused = true; state.needsReauth = failure.kind === 'auth'; notice(failure.message, true);}
    }).finally(() => {
      state.active--; refresh(job.id); pump();
      if (!state.active && !state.paused && !state.jobs.some(j => j.status === 'queued')) {
        const failed = state.jobs.filter(j => j.status === 'failed').length;
        notice(failed ? `本批已处理完：${completed().length} 个项目完成，${failed} 个项目未生成有效评分，可单独重试。` : `本批 ${completed().length} 个项目已完成，可查看原文或导出结果。`, failed > 0);
      }
    });
  }
  refresh();
}
async function startFromClick() {
  if (!state.sdkReady) {notice('正在连接 AI 服务，文件已保留。连接成功后请再点开始。'); await connectService(); return;}
  let authorization;
  try {authorization = state.needsReauth ? window.puter.auth.signIn({request_auth: true}) : signInFromClick();}
  catch (error) {notice(friendlyError(error).message, true); return;}
  $('start-batch').disabled = true;
  try {
    await authorization;
    if (!isSignedIn()) throw new Error('AI 登录未完成，请重试。');
    state.needsReauth = false; state.paused = false; state.started = true; notice(''); pump();
  } catch (error) {notice(friendlyError(error).message, true); renderToolbar();}
}
async function connectService() {
  $('ai-status').textContent = '正在连接 AI 服务…';
  try {await loadPuter(); state.sdkReady = true; $('ai-status').textContent = isSignedIn() ? 'AI 已连接 · 已登录' : 'AI 已连接 · 首次需登录'; $('ai-status').classList.add('ready');}
  catch {state.sdkReady = false; $('ai-status').textContent = 'AI 暂未连接 · 开始时可重试'; $('ai-status').classList.remove('ready');}
  renderToolbar();
}

function download(filename, body, type) {
  const url = URL.createObjectURL(new Blob([body], {type}));
  const a = document.createElement('a'); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000); state.exported = true;
}
function exportAll(format) {
  const jobs = completed(); if (!jobs.length) return;
  const date = new Date().toISOString().slice(0, 10);
  if (format === 'md') download(`精品课程详细评审_${date}.md`, markdownReport(jobs), 'text/markdown;charset=utf-8');
  else if (format === 'csv') {
    const rows = [['项目编号', '课程名称', '来源文件', ...RUBRIC.map(d => `${d.name}（${d.max}）`), '总分（100）', '资格核查', '是否暂评', '教材核查依据'], ...jobs.map(j => [j.result.identity.project_id || j.key, j.result.identity.title || j.title, j.files.map(f => f.name).join('；'), ...j.result.criteria.map(d => d.score), j.result.total, qualificationLabel(j.result), j.result.provisional ? '是' : '否', j.result.textbook.reason])];
    download(`精品课程评分汇总_${date}.csv`, '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
  } else download(`精品课程评审记录_${date}.json`, JSON.stringify({version: VERSION, rubric: RUBRIC, rule_note: RULE_NOTE, model: MODEL, exported_at: new Date().toISOString(), projects: jobs.map(j => ({files: j.files.map(f => ({id: f.id, name: f.name, sha256: f.sha256, pages: f.pages.length})), started_at: j.startedAt, completed_at: j.completedAt, ...j.result}))}, null, 2), 'application/json;charset=utf-8');
}

async function showCitation(id) {
  const job = selectedJob();
  const citation = job?.result?.citations.find(c => c.id === id);
  const file = citation && job.files.find(f => f.id === citation.file_id);
  if (!file) return;
  await closeViewer();
  const url = URL.createObjectURL(file.file);
  state.viewer = {file, citation, page: citation.page, doc: null, url, busy: false};
  $('pdf-heading').textContent = file.name;
  $('pdf-location').textContent = citation.location || '原始 PDF 实际页序';
  $('pdf-quote').textContent = citation.quote;
  $('pdf-match-note').textContent = '正在读取原页…';
  $('pdf-dialog').showModal();
  $('pdf-canvas').hidden = true; $('pdf-overlay').replaceChildren();
  const viewer = state.viewer;
  try {viewer.doc = await openPdf(file.file); if (state.viewer !== viewer) {await closePdf(viewer.doc); return;} await renderViewer();}
  catch (error) {if (state.viewer === viewer) $('pdf-match-note').textContent = error.message;}
}
async function renderViewer() {
  const viewer = state.viewer;
  if (!viewer?.doc || viewer.busy) return;
  viewer.busy = true; $('previous-page').disabled = true; $('next-page').disabled = true;
  $('pdf-page-label').textContent = `PDF 第 ${viewer.page} / ${viewer.doc.numPages} 页`;
  $('open-original').href = viewer.url + '#page=' + viewer.page;
  $('pdf-canvas').hidden = false;
  try {
    const quote = viewer.page === viewer.citation.page ? viewer.citation.quote : '';
    const result = await paintPage(viewer.doc, viewer.page, $('pdf-canvas'), $('pdf-overlay'), quote);
    if (state.viewer !== viewer) return;
    if (quote && result.matched) $('pdf-overlay').querySelector('.pdf-highlight')?.scrollIntoView({block: 'center', inline: 'nearest'});
    $('pdf-match-note').textContent = quote ? result.matched ? '黄色标记为引文所在的文本行。页码按原文件实际页序。' : '当前引文属于图像或未匹配到文本层，请在此原页对照核查；未生成虚假的高亮位置。' : '正在查看相邻原页。';
  } catch (error) {if (state.viewer === viewer) $('pdf-match-note').textContent = '原页暂未完成渲染，可点击「单独打开原文件」查看。';}
  finally {viewer.busy = false; if (state.viewer === viewer) {$('previous-page').disabled = viewer.page <= 1; $('next-page').disabled = viewer.page >= viewer.doc.numPages;}}
}
async function closeViewer() {
  const viewer = state.viewer; state.viewer = null;
  if (viewer) {URL.revokeObjectURL(viewer.url); if (viewer.doc) try {await closePdf(viewer.doc);} catch {}}
}

$('pdf-files').addEventListener('change', event => {addFiles(event.target.files); event.target.value = '';});
for (const event of ['dragenter', 'dragover']) $('dropzone').addEventListener(event, e => {e.preventDefault(); $('dropzone').classList.add('dragging');});
for (const event of ['dragleave', 'drop']) $('dropzone').addEventListener(event, e => {e.preventDefault(); $('dropzone').classList.remove('dragging');});
$('dropzone').addEventListener('drop', event => addFiles(event.dataTransfer.files));
$('start-batch').addEventListener('click', startFromClick);
$('pause-batch').addEventListener('click', () => {state.paused = true; notice('已暂停后续调用。已经发出的 AI 请求会完成，成功分段会保留；已发出调用的费用按 AI 服务计收。'); refresh();});
$('retry-failed').addEventListener('click', () => {for (const job of state.jobs) if (job.status === 'failed') {job.status = 'queued'; job.progress = '等待重试，已成功核查的分段会复用。';} refresh(); startFromClick();});
$('clear-batch').addEventListener('click', () => {if (state.active) return; if (state.jobs.length && !window.confirm('清空本批 PDF 和结果？尚未导出的结果将丢失。')) return; state.jobs = []; state.selected = null; state.paused = true; state.started = false; state.exported = false; notice(''); refresh();});
$('job-list').addEventListener('click', event => {
  const remove = event.target.closest('[data-remove]');
  if (remove) {const job = state.jobs.find(j => j.id === remove.dataset.remove); if (!job || activeStatuses.has(job.status)) return; state.jobs = state.jobs.filter(j => j.id !== job.id); if (state.selected === job.id) state.selected = state.jobs[0]?.id || null; refresh(); return;}
  const card = event.target.closest('[data-job]'); if (card) {state.selected = card.dataset.job; refresh();}
});
$('job-list').addEventListener('keydown', event => {if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('[data-job]')) {event.preventDefault(); state.selected = event.target.dataset.job; refresh();}});
$('result-panel').addEventListener('click', event => {const link = event.target.closest('[data-citation]'); if (link) showCitation(link.dataset.citation);});
$('show-rubric').addEventListener('click', () => $('rubric-dialog').showModal());
for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => $(button.dataset.close).close());
$('pdf-dialog').addEventListener('close', closeViewer);
$('previous-page').addEventListener('click', () => {if (state.viewer && !state.viewer.busy && state.viewer.page > 1) {state.viewer.page--; renderViewer();}});
$('next-page').addEventListener('click', () => {if (state.viewer && !state.viewer.busy && state.viewer.page < state.viewer.doc.numPages) {state.viewer.page++; renderViewer();}});
$('export-markdown').addEventListener('click', () => exportAll('md'));
$('export-csv').addEventListener('click', () => exportAll('csv'));
$('export-json').addEventListener('click', () => exportAll('json'));
$('rubric-list').innerHTML = RUBRIC.map(d => `<div class="rubric-row"><h3>${d.name}<span>${d.max} 分</span></h3><p>${esc(d.standard)}</p></div>`).join('');
window.addEventListener('beforeunload', event => {if (state.active || (state.jobs.length && !state.exported)) {event.preventDefault(); event.returnValue = '';}});
refresh(); connectService();
