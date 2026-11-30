import {MODEL, SYSTEM, parseJSON} from './core.mjs';

let sdkPromise;
export function loadPuter() {
  if (window.puter?.ai?.chat) return Promise.resolve(window.puter);
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(() => {sdkPromise = null; script.remove(); reject(new Error('AI 服务连接超时，请检查网络后重试。'));}, 30000);
    script.src = 'https://js.puter.com/v2/'; script.async = true;
    script.onload = () => {clearTimeout(timer); if (window.puter?.ai?.chat) resolve(window.puter); else {sdkPromise = null; reject(new Error('AI 服务未能初始化，请稍后重试。'));}};
    script.onerror = () => {clearTimeout(timer); sdkPromise = null; script.remove(); reject(new Error('无法连接 AI 服务。请检查网络后重试，已选择的文件会保留。'));};
    document.head.append(script);
  });
  return sdkPromise;
}
export function isSignedIn() { return Boolean(window.puter?.auth?.isSignedIn()); }
export function signInFromClick() {
  // Must run directly in the button's click handler, before asynchronous PDF work.
  if (!window.puter?.auth) throw new Error('AI 服务仍在加载，请稍后再点开始评审。');
  return isSignedIn() ? Promise.resolve() : window.puter.auth.signIn();
}
export function friendlyError(error) {
  const raw = [error?.code, error?.error?.code, error?.message, error?.msg, error?.error?.message, typeof error === 'string' ? error : ''].filter(x => typeof x === 'string').join(' ');
  if (/insufficient|quota|credit|balance|billing|spending|usage.limit|no.funds/i.test(raw)) return {kind: 'quota', message: 'AI 账号额度不足，批次已暂停。已完成的结果仍可导出；补充额度后点击继续。'};
  if (/popup_blocked/i.test(raw)) return {kind: 'auth', message: '浏览器拦截了 AI 登录窗口。请允许本站弹出登录窗口，再点开始评审。'};
  if (/auth_window_closed|user.*cancel|user.*denied/i.test(raw)) return {kind: 'auth', message: '尚未完成 AI 服务授权。文件已保留，点击开始评审可再次登录。'};
  if (/401|unauthori|auth.*invalid|auth.*expired|login.required|token.*expired/i.test(raw)) return {kind: 'auth', message: 'AI 登录已失效，请重新登录后继续。'};
  if (/429|rate.limit|too.many/i.test(raw)) return {kind: 'temporary', message: 'AI 服务正在限流，请稍后重试未完成的项目。'};
  if (/fetch|network|connection|timeout|timed.out|502|503|504/i.test(raw)) return {kind: 'network', message: 'AI 连接中断或等待超时，未生成的分数不会补造。请稍后重试该项目。'};
  return {kind: 'other', message: raw.slice(0, 700) || 'AI 服务未返回有效结果，请稍后重试。'};
}
function deadline(promise, milliseconds) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('AI request timeout；该次请求可能仍在服务端运行，不自动重复计费调用。')), milliseconds); })]).finally(() => clearTimeout(timer));
}
export async function jsonChat(prompt, schema, schemaName, filePath = null, repair = '') {
  const puter = await loadPuter();
  const content = [];
  if (filePath) content.push({type: 'file', puter_path: filePath});
  content.push({type: 'text', text: prompt + (repair ? '\n\n上一次输出未通过本地验证。请纠正这些错误，重新输出完整JSON：' + repair : '')});
  const response = await deadline(puter.ai.chat([{role: 'system', content: SYSTEM}, {role: 'user', content}], {
    model: MODEL,
    stream: false,
    max_tokens: 16000,
    outputFormat: {type: 'json_schema', name: schemaName, strict: true, schema},
  }), 300000);
  try { return parseJSON(response); }
  catch (error) { error.validation = true; throw error; }
}
export async function uploadTemporary(bytes) {
  const puter = await loadPuter();
  const name = `course-review-${crypto.randomUUID()}.pdf`;
  const file = await deadline(puter.fs.write(name, new Blob([bytes], {type: 'application/pdf'}), {overwrite: false, dedupeName: true}), 180000);
  const path = file?.path || file?.uid;
  if (!path) throw new Error('AI 服务没有返回临时 PDF 路径，尚未开始评审。');
  return path;
}
export async function deleteTemporary(path) { await deadline(window.puter.fs.delete(path, {recursive: false}), 30000); }
