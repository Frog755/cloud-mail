// D1 default sessions read from the primary. Do not cache grant lookups.
export const shareDomain = 'frog755.cc.cd';

function acceptsDomain(env) {
	const domains = typeof env.domain === 'string' ? JSON.parse(env.domain) : env.domain;
	return Array.isArray(domains) && domains.some(d => d.toLowerCase() === shareDomain);
}

export function normalize(value) {
	const parts = value.trim().split('@');
	if (parts.length > 2) return null;
	const [local, domain = shareDomain] = parts;
	if (!/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/.test(local) ||
		local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
		!/^[a-zA-Z0-9.-]+$/.test(domain)) return null;
	return (local + '@' + domain).toLowerCase();
}

// SQL uses the same predicate at issue and read time. A missing/disabled
// account must never silently turn an account grant into a catch-all grant.
const eligible = `u.status = 0 AND u.is_del = 0
	AND NOT EXISTS (SELECT 1 FROM user login
		WHERE login.email COLLATE NOCASE IN (s.address, s.base_address))
	AND ((s.account_id IS NOT NULL AND a.account_id = s.account_id AND a.user_id = u.user_id
			AND a.email = s.address COLLATE NOCASE AND a.status = 0 AND a.is_del = 0)
		OR (s.account_id IS NULL AND substr(s.address, instr(s.address, '@') + 1) = ?
			AND EXISTS (SELECT 1 FROM setting WHERE receive = 0 AND no_recipient = 0)
			AND NOT EXISTS (SELECT 1 FROM account claimed
				WHERE claimed.email COLLATE NOCASE IN (s.address, s.base_address))))`;

export function enabled(env, userId) {
	return Number.isSafeInteger(userId) && userId > 0 &&
		typeof env.CODE_SHARE_OWNERS === 'string' &&
		env.CODE_SHARE_OWNERS.split(',').some(id => id.trim() === String(userId));
}

function hex(bytes) {
	return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

async function digest(key) {
	return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))));
}

export async function list(db, owner) {
	const { results } = await db.prepare(`
		SELECT a.account_id AS accountId, a.email AS address, s.share_id AS shareId,
		       s.expires_at AS expiresAt, s.issued_at AS issuedAt, unixepoch() AS serverTime
		FROM account a JOIN user u ON u.user_id = a.user_id
		LEFT JOIN code_share s ON s.account_id = a.account_id AND s.user_id = a.user_id
			AND s.address = a.email AND s.revoked_at IS NULL
			AND (s.expires_at IS NULL OR s.expires_at > unixepoch())
		WHERE a.user_id = ? AND a.status = 0 AND a.is_del = 0 AND u.status = 0 AND u.is_del = 0
			AND NOT EXISTS (SELECT 1 FROM user login WHERE login.email = a.email COLLATE NOCASE)
		UNION ALL
		SELECT NULL, address, share_id, expires_at, issued_at, unixepoch() FROM code_share
		WHERE user_id = ? AND account_id IS NULL AND revoked_at IS NULL
			AND (expires_at IS NULL OR expires_at > unixepoch())
		ORDER BY expiresAt DESC, accountId DESC`).bind(owner, owner).all();
	return results;
}

export async function issue(env, owner, accountId, address, minutes, receiveOpen) {
	const key = hex(crypto.getRandomValues(new Uint8Array(32)));
	const base = address.replace(/\+[^@]*@/, '@');
	// Resolve the exact address, authorize, capture the watermark and rotate
	// in one statement. For +tags reserve the fallback address as well.
	const row = await env.db.prepare(`
		WITH candidate AS (
			SELECT input.*, exact.account_id
			FROM (SELECT ? AS address, ? AS base_address) input
			LEFT JOIN account exact ON exact.email = input.address COLLATE NOCASE
		)
		INSERT INTO code_share (user_id, account_id, address, share_id, key_hash, issued_at, expires_at, after_id)
		SELECT u.user_id, s.account_id, s.address, ?, ?, unixepoch(), unixepoch() + ?,
		       (SELECT coalesce(max(email_id),0) FROM email)
		FROM candidate s JOIN user u ON u.user_id = ?
		LEFT JOIN account a ON a.account_id = s.account_id
		WHERE (? IS NULL OR s.account_id = ?) AND ${eligible}
		ON CONFLICT(address) DO UPDATE SET
			user_id = excluded.user_id, account_id = excluded.account_id, share_id = excluded.share_id,
			key_hash = excluded.key_hash, issued_at = excluded.issued_at, expires_at = excluded.expires_at,
			after_id = excluded.after_id, revoked_at = NULL, latest_id = NULL
		WHERE code_share.user_id = excluded.user_id OR revoked_at IS NOT NULL OR expires_at <= unixepoch()
		RETURNING address, account_id AS accountId, share_id AS shareId, expires_at AS expiresAt, issued_at AS issuedAt, unixepoch() AS serverTime
	`).bind(address, base, crypto.randomUUID(), await digest(key),
		minutes === 'permanent' ? null : minutes * 60, owner, accountId, accountId,
		receiveOpen && acceptsDomain(env) ? shareDomain : null).first();
	return row && { ...row, key };
}

export async function revoke(db, owner, shareId) {
	return db.prepare(`
		UPDATE code_share SET revoked_at = unixepoch(), latest_id = NULL
		WHERE user_id = ? AND share_id = ? AND revoked_at IS NULL
		RETURNING share_id AS shareId`).bind(owner, shareId).first();
}

// Native Cloud Mail code first. If AI is off, allow only a short number
// adjacent to an explicit code label. Never surface the source text.
function extract(row) {
	if (/^(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{4,8}$/.test(row.code || '')) return row.code;
	const body = (row.html || '').replace(/<[^>]{1,512}>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ');
	const label = /(?:验证码|驗證碼|校验码|动态码|登录码|登入码|登錄碼|登入碼|\b(?:login|sign[- ]?in|verification|security|one[- ]time)\s+code|\bOTP)\s*(?:is\b|为|是)?[\s:：-]{0,12}([0-9]{4,8})(?![a-zA-Z0-9])/i;
	for (const part of [row.subject, row.plain, body]) {
		const match = part?.match(label);
		if (match) return match[1];
	}
	return null;
}

export async function read(env, key) {
	const row = await env.db.prepare(`
		SELECT s.user_id, s.address, s.expires_at, unixepoch() AS now,
		       unixepoch(e.create_time) AS received, substr(e.code,1,9) AS code,
		       substr(e.subject,1,512) AS subject, substr(e.text,1,8192) AS plain,
		       substr(e.content,1,16384) AS html
		FROM code_share s
		LEFT JOIN account a ON a.account_id = s.account_id
		JOIN user u ON u.user_id = s.user_id
		LEFT JOIN email e ON e.email_id = s.latest_id AND e.email_id > s.after_id
			AND ((e.user_id = s.user_id AND e.account_id = s.account_id AND e.status = 0)
				OR (s.account_id IS NULL AND e.user_id = 0 AND e.account_id = 0 AND e.status = 7))
			AND e.to_email = s.address COLLATE NOCASE AND e.type = 0 AND e.is_del = 0
			AND unixepoch(e.create_time) BETWEEN s.issued_at AND unixepoch()
			AND (s.expires_at IS NULL OR unixepoch(e.create_time) < s.expires_at)
		WHERE s.key_hash = ? AND s.revoked_at IS NULL
			AND s.issued_at <= unixepoch() AND (s.expires_at IS NULL OR s.expires_at > unixepoch()) AND ${eligible}
			AND (u.email = ? OR EXISTS (
				SELECT 1 FROM role r JOIN role_perm rp ON rp.role_id = r.role_id
				JOIN perm p ON p.perm_id = rp.perm_id
				WHERE r.role_id = u.type AND p.type = 2 AND p.perm_key = 'account:query'
			))
	`).bind(await digest(key), acceptsDomain(env) ? shareDomain : null, env.admin || null).first();
	if (!row || !enabled(env, row.user_id)) return null;
	const code = extract(row);
	return {
		address: row.address, code, receivedAt: code ? row.received : null,
		expiresAt: row.expires_at, remaining: row.expires_at === null ? null : row.expires_at - row.now
	};
}
