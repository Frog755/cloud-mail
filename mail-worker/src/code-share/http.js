import { enabled, issue, list, message, normalize, read, revoke } from './store.js';
import { page } from './pages.js';

const headers = {
	'Cache-Control': 'private, no-store, max-age=0',
	'Referrer-Policy': 'no-referrer',
	'X-Content-Type-Options': 'nosniff',
	'X-Robots-Tag': 'noindex, nofollow, noarchive',
	'X-Frame-Options': 'DENY',
	'Cross-Origin-Resource-Policy': 'same-origin'
};

const json = (value, status = 200) => Response.json(value, { status, headers });
const unavailable = () => json({ error: 'unavailable' }, 404);
const busy = () => json({ error: 'busy' }, 503);
const prefix = '/api/code-share/';

// no-referrer may serialize a same-origin POST Origin as "null".
// In that case require browser-supplied same-origin Fetch Metadata.
function sameOrigin(req, url) {
	const origin = req.headers.get('Origin');
	return origin === url.origin || (origin === 'null' && req.headers.get('Sec-Fetch-Site') === 'same-origin');
}

// The legacy redirect, visitor shell and key-only read bypass login.
// Everything else still passes through Cloud Mail session authentication.
export async function route(req, env, url, authenticated) {
	try {
		if (url.origin !== env.CODE_SHARE_ORIGIN || url.search || !env.CODE_SHARE_OWNERS?.trim()) {
			return unavailable();
		}
		const op = url.pathname.slice(prefix.length);
		if (req.method === 'GET' && op === 'manage') {
			return new Response(null, { status:302, headers:{...headers, Location:'/code-share'} });
		}
		if (req.method === 'GET' && op === 'view') return page(headers);
		if (req.method !== 'POST' || !sameOrigin(req, url)) return unavailable();
		if (op === 'read' || op === 'message') {
			const key = req.headers.get('X-Share-Key') || '';
			if (!/^[0-9a-f]{64}$/.test(key) || req.headers.has('Authorization')) return unavailable();
			if (req.body && req.headers.get('Content-Length') !== '0') return unavailable();
			const ip = req.headers.get('CF-Connecting-IP') || 'local';
			const rate = await env.CODE_SHARE_LIMIT.limit({ key: 'read:' + ip });
			if (!rate.success) return json({ error: 'slow' }, 429);
			const value = req.headers.get(op === 'read' ? 'X-Share-Before' : 'X-Share-Message');
			if (value !== null && (!/^[1-9][0-9]{0,15}$/.test(value) || !Number.isSafeInteger(Number(value)))) return unavailable();
			if (op === 'message' && value === null) return unavailable();
			const mailbox = req.headers.get('X-Share-Address');
			if (mailbox !== null && (mailbox.length > 254 || normalize(mailbox) !== mailbox)) return unavailable();
			const result = op === 'message' ? await message(env, key, Number(value), mailbox)
				: await read(env, key, value === null ? undefined : Number(value), mailbox);
			return result ? json(result) : unavailable();
		}
		if (!['list', 'issue', 'revoke'].includes(op)) return unavailable();
		if (!req.headers.get('Authorization')) return json({ code: 401 }, 401);
		const result = await authenticated();
		const response = new Response(result.body, result);
		response.headers.delete('Access-Control-Allow-Origin');
		for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
		return response;
	} catch {
		return busy();
	}
}

export async function manage(c) {
	try {
		const owner = c.get('user')?.userId;
		const { env } = c;
		const req = c.req.raw;
		const url = new URL(req.url);
		if (!enabled(env, owner) || url.origin !== env.CODE_SHARE_ORIGIN ||
			!sameOrigin(req, url) || url.search ||
			req.headers.get('Content-Type') !== 'application/json') return unavailable();
		const data = await req.json().catch(() => null);
		if (!data || typeof data !== 'object' || Array.isArray(data)) return unavailable();
		const fields = Object.keys(data).sort().join(',');
		if (url.pathname === '/code-share/list' && !fields) return json(await list(env.db, owner));
		if (url.pathname === '/code-share/revoke' && fields === 'shareId' &&
			typeof data.shareId === 'string' && data.shareId.length === 36) {
			const result = await revoke(env.db, owner, data.shareId);
			return result ? json(result) : unavailable();
		}
		if (url.pathname === '/code-share/issue' && (fields === 'address,minutes' ||
			(fields === 'accountId,address,minutes' && Number.isSafeInteger(data.accountId) && data.accountId > 0)) &&
			typeof data.address === 'string' && data.address.length <= 254 &&
			(data.minutes === 'permanent' || (Number.isSafeInteger(data.minutes) && data.minutes >= 1 && data.minutes <= 43200))) {
			if (!env.CODE_SHARE_LIMIT?.limit) return busy();
			const address = normalize(data.address);
			if (!address) return unavailable();
			const settings = c.get('setting');
			const result = await issue(env, owner, data.accountId ?? null, address, data.minutes,
				settings?.receive === 0 && settings.noRecipient === 0);
			return result ? json(result, 201) : unavailable();
		}
		return unavailable();
	} catch {
		return busy();
	}
}
