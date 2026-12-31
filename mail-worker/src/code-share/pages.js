// The visitor loads no application session, mail HTML or third-party assets.
const style = `
:root{color-scheme:light dark;--bg:#fafbfc;--card:#fff;--text:#242833;--muted:#585d69;--line:#e4e7ed;--accent:#1064c0;--tint:#edf6ff}
@media(prefers-color-scheme:dark){:root{--bg:#141414;--card:#1d1e21;--text:#f1f2f5;--muted:#b5bac5;--line:#393b40;--accent:#75baff;--tint:#182b41}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.6 Inter,"Helvetica Neue","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:620px;margin:clamp(0px,3vh,40px) auto;padding:16px}
header{display:flex;align-items:center;gap:10px;margin:8px 0 20px;font-size:18px;font-weight:600}
svg{background:#1890ff;border-radius:9px;padding:5px}
article{padding:clamp(16px,4vw,26px);background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:0 8px 30px #1b35500a}
h1{font-size:21px;margin:0 0 16px}
small,p{color:var(--muted);font-size:13px;display:block}
#address{display:block;font-size:16px;overflow-wrap:anywhere;user-select:all}
#panel{background:var(--tint);border-radius:10px;padding:16px;text-align:center;margin-top:16px}
output{display:block;font:700 clamp(23px,7vw,38px) monospace;letter-spacing:.07em;color:var(--accent);margin:8px 0;user-select:all}
button{font:inherit;font-weight:600;cursor:pointer;color:white;background:#1064c0;width:100%;padding:10px;border:1px solid transparent;border-radius:7px;margin-top:12px}
button:hover{filter:brightness(.93)}button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
button:disabled{opacity:.65;cursor:wait}.clear{color:var(--text);background:var(--card);border-color:var(--line)}
#copyCode{width:auto;padding:6px 18px}
#message{color:var(--accent);margin:14px 0 8px}
#message.closed{color:var(--text);border-top:1px solid var(--line);padding-top:16px}
#expiresIn{font-weight:600}
#session p{border-top:1px solid var(--line);margin:20px 0 0;padding-top:14px}
#panel{border:1px solid var(--accent)}
#panel:has(output[hidden]){border-color:var(--line)}
#waiting{display:block;margin:8px 0}
#toolbar,#pagination,.meta{display:flex;justify-content:space-between;align-items:center;gap:8px}
#toolbar button,#pagination button,#back{width:auto;padding:5px 12px;margin:0}
#inbox{margin:16px 0 6px;border:1px solid var(--line);border-radius:10px;overflow:hidden}
h2{font-size:16px;background:var(--bg);margin:0;padding:10px 14px}
#rows,#reader{overflow:auto;max-height:clamp(210px,40vh,420px);overscroll-behavior:contain}
#rows button{background:var(--card);color:var(--text);text-align:left;margin:0;border:none;border-radius:0;border-top:1px solid var(--line);padding:11px 14px}
#rows button:hover,#rows button:focus-visible{background:var(--tint);outline-offset:-3px}
.meta{color:var(--muted);font-size:12px;font-weight:400;margin-bottom:3px}
.meta span,#rows strong{white-space:nowrap;display:block;overflow:hidden;text-overflow:ellipsis}
.meta time{flex-shrink:0}
#pagination,#reader{padding:12px 14px;border-top:1px solid var(--line)}
#reader{overflow-wrap:anywhere}
#subject{margin:12px 0 4px;font-size:16px}
#body{white-space:pre-wrap;line-height:1.8;border-top:1px solid var(--line);margin-top:12px;padding-top:12px}
#empty{text-align:center}
[hidden]{display:none!important}
`;

const view = `
<h1>接收邮件</h1>
<div id="details" hidden>
<small>收件邮箱</small><strong id="address"></strong>
<small id="expiry"></small><small id="expiresIn"></small>
</div>
<div id="panel" hidden>
<small>最新验证码</small><output hidden id="code"></output><strong id="waiting">等待新邮件</strong><small id="received"></small>
<button id="copyCode">复制验证码</button>
</div>
<p role="status" id="message">正在检查链接…</p>
<div id="toolbar"><small id="next"></small>
<button hidden id="refresh">立即刷新</button>
</div>
<section id="inbox" hidden>
<h2>收件箱</h2>
<div id="listing">
<p id="empty">暂无来信</p>
<div id="rows"></div>
<div id="pagination" hidden>
<button class="clear" id="prev">上一页</button>
<small id="number"></small>
<button class="clear" id="older">下一页</button>
</div>
</div>
<div id="reader" hidden>
<button id="back" class="clear">‹ 返回列表</button>
<h3 id="subject"></h3><small id="from"></small><small id="sent"></small>
<div id="body" dir="auto" aria-live="polite"></div>
</div>
</section>
<div id="session">
<button id="end" class="clear">结束查看并清除本页内容</button>
<p>请勿转发链接或邮件内容。切到后台会隐藏内容，结束查看不会撤销链接。刷新整页需重新打开原链接。</p>
</div>`;

const visitorScript = `
let key = '', mailbox = '';
function start() {
	const fragment = location.hash.slice(1);
	history.replaceState(null, '', location.pathname);
	stop();
	expires = 0;
	// Legacy links have only the key. Decode the mailbox once, preserving '+'.
	const parts = fragment.split('/');
	if (parts.length === 2) {
		try { mailbox = decodeURIComponent(parts[0]); } catch { return; }
		if (!/^[!-~]{1,64}@[-a-z0-9.]+$/.test(mailbox) || mailbox.length > 254) return stop();
	} else if (parts.length !== 1) return;
	key = parts.at(-1);
	if (!/^[0-9a-f]{64}$/.test(key)) return stop();
	$('session').hidden = false;
	$('message').className = '';
	message('正在检查链接…');
	check();
}
let poll, deadline, current, ticker, expires = 0, next = 0, blocked = 0;
const cursors = [Number.MAX_SAFE_INTEGER];
let reading, lastPage = '';
function closeMail() {
	reading = null;
	$('reader').hidden = true;
	$('listing').hidden = false;
	for (const id of ['subject','from','sent','body']) $(id).textContent = '';
}
function fetchShare(op, headers) {
	return fetch('/api/code-share/' + op, {
		method:'POST', credentials:'omit', cache:'no-store', redirect:'error',
		headers:{'X-Share-Key':key, ...(mailbox && {'X-Share-Address':mailbox}), ...headers}, signal:AbortSignal.timeout(8000)
	});
}
async function openMail(id) {
	closeMail();
	const request = {};
	reading = request;
	$('reader').hidden = false;
	$('listing').hidden = true;
	$('body').textContent = '正在打开…';
	$('reader').scrollTop = 0;
	$('back').focus();
	try {
		const response = await fetchShare('message', {'X-Share-Message': String(id)});
		if (reading !== request) return;
		if (response.status === 404) return stop();
		if (response.status === 429) {
			blocked = performance.now() + 60000;
			pause();
			return check();
		}
		if (!response.ok) throw Error();
		const { mail } = await response.json();
		if (reading !== request || document.hidden) return;
		if (expires && performance.now() >= expires) return stop();
		if (!mail) {
			$('body').textContent = '邮件已不可用，请返回列表刷新。';
			return;
		}
		$('subject').textContent = mail.subject || '（无主题）';
		$('from').textContent = [mail.name, mail.sender].filter(Boolean).join(' · ');
		$('sent').textContent = date(mail.receivedAt);
		$('body').textContent = mail.body || '（无文字正文）';
	} catch {
		if (reading === request) $('body').textContent = '暂时无法打开，请返回列表重试。';
	}
}
function changePage(cursor) {
	if (current || !key) return;
	if (cursor) cursors.push(cursor);
	else cursors.pop();
	$('rows').scrollTop = 0;
	check();
}
function renderInbox(inbox) {
	if (!inbox) return;
	$('inbox').hidden = false;
	const { items, more } = inbox;
	const signature = JSON.stringify([cursors.length, inbox]);
	if (signature === lastPage) return;
	lastPage = signature;
	$('rows').replaceChildren();
	for (const mail of items) {
		const row = document.createElement('button');
		const meta = document.createElement('span');
		meta.className = 'meta';
		const sender = document.createElement('span');
		sender.textContent = mail.name || mail.sender || '未知发件人';
		const time = document.createElement('time');
		time.textContent = date(mail.receivedAt);
		meta.append(sender, time);
		const title = document.createElement('strong');
		title.textContent = mail.subject || '（无主题）';
		row.append(meta, title);
		row.onclick = () => openMail(mail.id);
		$('rows').append(row);
	}
	$('empty').hidden = !!items.length;
	$('pagination').hidden = cursors.length === 1 && !more;
	$('number').textContent = '第 ' + cursors.length + ' 页';
	$('prev').disabled = cursors.length === 1;
	$('older').disabled = !more;
	$('older').onclick = () => changePage(items.at(-1).id);
}
$('prev').onclick = () => changePage();
$('back').onclick = closeMail;
function tick() {
	const now = performance.now();
	const left = Math.ceil((expires - now) / 1000);
	if (expires && left <= 0) return stop();
	if (!$('details').hidden && expires) {
		const days = Math.floor(left / 86400);
		const time = [Math.floor(left / 3600) % 24, Math.floor(left / 60) % 60, left % 60];
		$('expiresIn').textContent = '剩余 ' + (days ? days + ' 天 ' : '') + time.map(n => String(n).padStart(2,'0')).join(':');
	}
	$('next').textContent = next ? Math.max(0, Math.ceil((next - now)/1000)) + ' 秒后自动检查' : '';
	$('refresh').disabled = !!current || now < blocked;
}
function scheduleExpiry() {
	const left = expires - performance.now();
	if (left <= 0) return stop();
	deadline = setTimeout(scheduleExpiry, Math.min(left, 2147483647));
}
function clearDetails() {
	closeMail();
	lastPage = '';
	cursors.length = 1;
	$('inbox').hidden = true;
	$('rows').replaceChildren();
	$('older').onclick = null;
	$('number').textContent = '';
	$('details').hidden = true;
	$('expiresIn').textContent = '';
	$('copyCode').textContent = '复制验证码';
	$('code').textContent = $('received').textContent = '';
	$('panel').hidden = true;
	$('address').textContent = $('expiry').textContent = '';
}
function pause() {
	current = null;
	clearInterval(ticker);
	next = 0;
	$('next').textContent = '';
	clearTimeout(poll);
	$('refresh').hidden = true;
	clearDetails();
	message('正在检查链接…');
}
function stop(ended = false) {
	key = mailbox = '';
	pause();
	clearTimeout(deadline);
	$('session').hidden = true;
	$('message').className = 'closed';
	message(ended ? '已结束查看。本页内容已清除，链接未撤销。' : '链接无效或已失效，本页内容已清除。');
}
async function check() {
	if (current || document.hidden) return;
	if (expires && performance.now() >= expires) return stop();
	if (!key) return;
	clearTimeout(poll);
	clearInterval(ticker);
	ticker = setInterval(tick, 1000);
	if (performance.now() < blocked) {
		next = blocked;
		tick();
		message('请求过于频繁，请稍后重试。');
		poll = setTimeout(check, blocked - performance.now() + 1);
		return;
	}
	next = 0;
	$('next').textContent = '正在检查…';
	// Discard responses started before a tab switch, expiry or local exit.
	const request = {};
	current = request;
	$('refresh').disabled = true;
	let delay = 10000;
	const start = performance.now();
	try {
		const response = await fetchShare('read', {'X-Share-Before': String(cursors.at(-1))});
		if (current !== request) return;
		if (response.status === 404) return stop();
		if (response.status === 429) {
			delay = 60000;
			blocked = performance.now() + delay;
		}
		if (!response.ok) throw Error();
		const result = await response.json();
		if (current !== request || document.hidden) return;
		if (mailbox && result.address !== mailbox) return stop();
		clearTimeout(deadline);
		if (result.expiresAt === null && result.remaining === null) {
			$('expiry').textContent = '永久有效，提供者可随时撤销';
		} else {
			const ttl = result.remaining * 1000 - (performance.now() - start);
			if (!(ttl > 0)) return stop();
			expires = performance.now() + ttl;
			scheduleExpiry();
			$('expiry').textContent = '有效至 ' + date(result.expiresAt);
		}
		$('details').hidden = false;
		$('address').textContent = result.address;
		if ($('code').textContent !== result.code) $('copyCode').textContent = '复制验证码';
		$('panel').hidden = false;
		$('code').hidden = $('copyCode').hidden = !result.code;
		$('waiting').hidden = !!result.code;
		$('waiting').textContent = result.inbox?.items.length ? '最新来信未识别出验证码' : '等待新邮件';
		renderInbox(result.inbox);
		$('code').textContent = result.code || '';
		$('received').textContent = result.code ? date(result.receivedAt) + ' 收到' : '';
		message(!result.inbox ? '此链接仅提供验证码。' : result.code ? '已从最新来信中识别。' :
			result.inbox.items.length ? '可在下方打开邮件，手动查找验证码。' : '新邮件送达后将自动显示。');
	} catch {
		if (current !== request) return;
		clearDetails();
		if (key) message(delay === 60000 ? '请求过于频繁，一分钟后重试。' : '暂时无法读取，稍后自动重试。');
	} finally {
		if (current === request) {
			current = null;
			$('refresh').hidden = false;
			next = performance.now() + delay;
			tick();
			poll = setTimeout(check, delay);
		}
	}
}
$('copyCode').onclick = async () => {
	const code = $('code').textContent;
	if (!code) return;
	try {
		await navigator.clipboard.writeText(code);
		if (code === $('code').textContent) $('copyCode').textContent = '已复制';
	} catch {
		if (code === $('code').textContent) {
			getSelection().selectAllChildren($('code'));
			$('copyCode').textContent = '请手动复制选中内容';
		}
	}
};
$('refresh').onclick = check;
$('end').onclick = () => stop(true);
document.addEventListener('visibilitychange', () => {
	if (!key) return;
	if (document.hidden) pause();
	else check();
});
addEventListener('pagehide', () => stop());
addEventListener('hashchange', start);
start();
`;

export function page(headers) {
	const nonce = crypto.randomUUID();
	return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>接码链接 · Frog Mail</title><style nonce="${nonce}">${style}</style></head>
<body><main><header><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="1.7" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m3 6 9 7 9-7"/></svg>Frog Mail</header>
<article>${view}</article></main>
<script nonce="${nonce}">
'use strict';
const $ = id => document.getElementById(id);
const message = value => $('message').textContent = value;
const date = seconds => new Date(seconds * 1000).toLocaleString('zh-CN', {hour12:false});
${visitorScript}
</script></body></html>`, {
		headers: {
			...headers, 'Content-Type': 'text/html; charset=UTF-8',
			'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`
		}
	});
}
