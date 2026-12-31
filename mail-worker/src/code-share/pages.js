import { shareDomain } from './store.js';

// Separate documents: the visitor never loads Vue, login storage, third-party
// scripts, analytics or mail HTML. No dynamic data is interpolated into HTML.
const style = `
*{box-sizing:border-box}body{margin:0;background:#f1f6f5;color:#142f31;font:16px/1.6 system-ui,sans-serif}
main{max-width:540px;margin:6vh auto;padding:22px}article{padding:clamp(18px,5vw,32px);background:white;border:1px solid #dbe6e6;border-radius:20px;box-shadow:0 12px 45px #1749320b}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px;color:#12695c;font-weight:700}
h1{font-size:25px;line-height:1.3;margin:0 0 12px}h2{font-size:17px;margin-top:25px}p,small{font-size:14px;color:#53686c;display:block}
a{color:#12695c}label{font-weight:600;display:block;margin:15px 0 6px}
input,select,textarea,button{font:inherit;border-radius:10px;border:1px solid #ccdada;padding:10px;width:100%;background:white;color:inherit}
button{background:#12695c;color:white;cursor:pointer;border:none;font-weight:600;margin-top:16px}
button:hover{background:#09534b}button:disabled{opacity:.55;cursor:wait}input:focus-visible,button:focus-visible,select:focus-visible{outline:3px solid #40b9aa}
textarea{resize:none;font:14px/1.5 monospace;overflow-wrap:anywhere}#address,strong{overflow-wrap:anywhere}
#panel{background:#eef8f4;border-radius:12px;padding:18px;text-align:center;margin:20px 0}
output{display:block;font:700 clamp(27px,8vw,42px) monospace;letter-spacing:.08em;color:#09534b;margin:10px 0;user-select:all}
#message{min-height:1.6em;color:#236b60}section{border-top:1px solid #e5eeee;margin-top:18px;padding-top:16px}
section button{width:auto;color:#b23939;background:#fff0ed;font-size:14px;padding:6px 16px;margin-top:6px}section button:hover{background:#ffe5dd}
[hidden]{display:none!important}
`;

const manage = `
<h1>接码链接</h1>
<p>请使用专用地址。任何持有链接的人都能看到有效期内最新来信中的验证码，包括登录码和重置码。请勿绑定重要账号。</p>
<form id="form" hidden>
<label for="account">收件地址</label><input id="account" list="suggestions" required maxlength="254" placeholder="输入前缀或完整邮箱" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="hint">
<datalist id="suggestions"></datalist>
<small id="hint">只填前缀会补上 @${shareDomain}。开启无人收件后无需注册，也可选择自己的附加地址。主邮箱和他人地址不可用。</small>
<label for="minutes">有效期</label><select id="minutes">
<option value="5">5 分钟</option><option value="15" selected>15 分钟</option><option value="30">30 分钟</option><option value="60">1 小时</option><option value="permanent">永久</option></select>
<small id="warning" hidden>永久链接不会自动到期。不再使用时请立即撤销。</small>
<button id="issue">生成链接</button>
</form>
<div id="result" hidden>
<label for="link">地址和链接只显示这一次，请私下交付</label>
<textarea rows="5" readonly autocomplete="off" id="link"></textarea>
<button id="copy">复制地址和链接</button>
</div>
<p id="message" role="status"></p>
<div id="active"></div>`;

const ownerScript = `
let accounts = [];
let pending = false;
let timer;
function forget() {
	$('link').value = '';
	$('result').hidden = true;
	clearTimeout(timer);
}
async function api(op, data = {}) {
	const token = localStorage.getItem('token');
	if (!token) throw Error('请先返回邮箱登录。');
	const response = await fetch('/api/code-share/' + op, {
		method: 'POST', headers: {'Content-Type':'application/json', Authorization: token},
		body: JSON.stringify(data), cache:'no-store', redirect:'error', credentials:'omit'
	});
	const value = await response.json();
	if (value?.code === 401) throw Error('登录已失效，请返回邮箱重新登录。');
	if (op === 'issue' && response.status === 404) throw Error('无法签发。请检查地址、分享权限和无人收件设置。');
	if (!response.ok || value?.code) throw Error('请确认分享权限、地址状态和服务配置，刷新后重试。');
	return value;
}
function showActive() {
	$('active').replaceChildren();
	for (const account of accounts) {
		if (!account.shareId || (account.expiresAt !== null && account.expiresAt * 1000 <= Date.now())) continue;
		const row = document.createElement('section');
		const name = document.createElement('strong');
		name.textContent = account.address;
		const time = document.createElement('small');
		time.textContent = account.expiresAt === null ? '永久有效，可随时撤销' : '有效至 ' + date(account.expiresAt);
		const button = document.createElement('button');
		button.textContent = '撤销链接';
		button.onclick = () => perform(async () => {
			forget();
			await api('revoke', {shareId: account.shareId});
			account.shareId = null;
			showActive();
			message('已撤销。对方已复制的内容无法收回。');
		});
		row.append(name,time,button);
		$('active').append(row);
	}
}
async function perform(action) {
	if (pending) return;
	pending = true;
	$('issue').disabled = true;
	message('正在处理…');
	try { await action(); }
	catch (err) { message(err.message || '操作失败，请刷新重试。'); }
	finally { pending = false; $('issue').disabled = false; }
}
$('account').oninput = forget;
$('minutes').onchange = () => {
	forget();
	$('warning').hidden = $('minutes').value !== 'permanent';
};
$('form').onsubmit = event => {
	event.preventDefault();
	const input = $('account').value.trim();
	if (!input || pending) return;
	const address = input.includes('@') ? input : input + '@${shareDomain}';
	const item = accounts.find(a => a.address.toLowerCase() === address.toLowerCase());
	if (item?.shareId && !confirm('重新签发会立即停用这个地址的旧链接。确认继续？')) return;
	perform(async () => {
		forget();
		const ttl = $('minutes').value;
		const data = await api('issue', {address, minutes:ttl === 'permanent' ? ttl : Number(ttl),
			...(item?.accountId ? {accountId:item.accountId} : {})});
		const grant = {address:data.address, accountId:data.accountId, shareId:data.shareId, expiresAt:data.expiresAt};
		if (item) Object.assign(item, grant);
		else accounts.unshift(grant);
		$('link').value = data.address + '\\n' + location.origin + '/api/code-share/view#' + data.key;
		$('result').hidden = false;
		timer = setTimeout(forget, 60000);
		showActive();
		message('链接将在 60 秒后从此页隐藏。');
	});
};
$('copy').onclick = async () => {
	try { await navigator.clipboard.writeText($('link').value); message('已复制，请妥善保管。'); }
	catch { $('link').select(); message('请手动复制选中的内容。'); }
};
addEventListener('pagehide', forget);
addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
perform(async () => {
	accounts = await api('list');
	for (const item of accounts) {
		if (item.accountId) $('suggestions').append(new Option(item.address, item.address));
	}
	$('form').hidden = false;
	showActive();
	message('');
});
setInterval(showActive, 30000);
`;

const view = `
<h1>接收验证码</h1>
<strong id="address"></strong>
<div id="panel" hidden><small>最新验证码</small><output id="code"></output><small id="received"></small></div>
<p role="status" id="message">正在检查链接…</p>
<small id="expiry"></small>
<button hidden id="refresh">立即刷新</button>
<p>每 10 秒自动检查。请勿转发链接，刷新整页后需重新打开原链接。</p>`;

const visitorScript = `
let key = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
let poll, deadline, running = false;
function clearCode() {
	$('code').textContent = $('received').textContent = '';
	$('panel').hidden = true;
}
function stop() {
	key = '';
	clearTimeout(poll);
	clearTimeout(deadline);
	clearCode();
	$('address').textContent = $('expiry').textContent = '';
	$('refresh').hidden = true;
	message('链接无效或已失效，请向提供者索取新链接。');
}
async function check() {
	if (running || document.hidden) return;
	if (!/^[0-9a-f]{64}$/.test(key)) return stop();
	clearTimeout(poll);
	running = true;
	$('refresh').disabled = true;
	let delay = 10000;
	const start = performance.now();
	try {
		const response = await fetch('/api/code-share/read', {
			method:'POST', credentials:'omit', cache:'no-store', redirect:'error',
			headers:{'X-Share-Key':key}, signal:AbortSignal.timeout(8000)
		});
		if (response.status === 404) return stop();
		if (response.status === 429) delay = 60000;
		if (!response.ok) throw Error();
		const result = await response.json();
		if (!key || document.hidden) return;
		clearTimeout(deadline);
		if (result.expiresAt === null && result.remaining === null) {
			$('expiry').textContent = '永久有效，提供者可随时撤销';
		} else {
			const ttl = result.remaining * 1000 - (performance.now() - start);
			if (!(ttl > 0)) return stop();
			deadline = setTimeout(stop, ttl);
			$('expiry').textContent = '有效至 ' + date(result.expiresAt);
		}
		$('address').textContent = result.address;
		$('panel').hidden = !result.code;
		$('code').textContent = result.code || '';
		$('received').textContent = result.code ? date(result.receivedAt) + ' 收到' : '';
		message(result.code ? '仅显示最新来信中识别出的验证码。' : '等待新邮件，或最新来信未识别出验证码。');
	} catch {
		clearCode();
		if (key) message(delay === 60000 ? '请求过于频繁，一分钟后重试。' : '暂时无法读取，稍后自动重试。');
	} finally {
		running = false;
		if (key) {
			$('refresh').hidden = $('refresh').disabled = false;
			poll = setTimeout(check, delay);
		}
	}
}
$('refresh').onclick = check;
document.addEventListener('visibilitychange', () => document.hidden ? clearCode() : check());
addEventListener('pagehide', stop);
check();
`;

export function page(op, headers) {
	const nonce = crypto.randomUUID();
	const owner = op === 'manage';
	return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>接码链接 · Frog Mail</title><style nonce="${nonce}">${style}</style></head>
<body><main><header>Frog Mail ${owner ? '<a href="/settings">返回邮箱</a>' : ''}</header>
<article>${owner ? manage : view}</article></main>
<script nonce="${nonce}">
'use strict';
const $ = id => document.getElementById(id);
const message = value => $('message').textContent = value;
const date = seconds => new Date(seconds * 1000).toLocaleString('zh-CN', {hour12:false});
${owner ? ownerScript : visitorScript}
</script></body></html>`, {
		headers: {
			...headers, 'Content-Type': 'text/html; charset=UTF-8',
			'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
		}
	});
}
