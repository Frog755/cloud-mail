// D1 default sessions read from the primary. Do not cache grant lookups.
const eligible = `a.status = 0 AND a.is_del = 0 AND u.status = 0 AND u.is_del = 0
	AND a.email <> u.email COLLATE NOCASE`;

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
		       s.expires_at AS expiresAt
		FROM account a JOIN user u ON u.user_id = a.user_id
		LEFT JOIN code_share s ON s.account_id = a.account_id AND s.user_id = a.user_id
			AND s.address = a.email AND s.revoked_at IS NULL AND s.expires_at > unixepoch()
		WHERE a.user_id = ? AND ${eligible}
		ORDER BY s.expires_at DESC, a.account_id DESC`).bind(owner).all();
	return results;
}

export async function issue(db, owner, accountId, address, minutes) {
	const key = hex(crypto.getRandomValues(new Uint8Array(32)));
	// Authorize, capture the mail watermark and rotate atomically. A stale UI
	// cannot issue for an address that has been renamed or reassigned.
	const row = await db.prepare(`
		INSERT INTO code_share (user_id, account_id, address, share_id, key_hash, issued_at, expires_at, after_id)
		SELECT a.user_id, a.account_id, a.email, ?, ?, unixepoch(), unixepoch() + ?,
		       (SELECT coalesce(max(email_id),0) FROM email)
		FROM account a JOIN user u ON u.user_id = a.user_id
		WHERE a.user_id = ? AND a.account_id = ? AND a.email = ? AND ${eligible}
		ON CONFLICT(account_id) DO UPDATE SET
			user_id = excluded.user_id, address = excluded.address, share_id = excluded.share_id,
			key_hash = excluded.key_hash, issued_at = excluded.issued_at, expires_at = excluded.expires_at,
			after_id = excluded.after_id, revoked_at = NULL, latest_id = NULL
		RETURNING address, share_id AS shareId, expires_at AS expiresAt
	`).bind(crypto.randomUUID(), await digest(key), minutes * 60, owner, accountId, address).first();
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
	const body = (row.html || '').replace(/<[^>]{1,512}>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ');
	const label = /(?:验证码|驗證碼|校验码|动态码|\bverification code|\bsecurity code|\bone[- ]time code|\bOTP)\s*(?:is\b|为|是)?[\s:：-]{0,12}([0-9]{4,8})(?![a-zA-Z0-9])/i;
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
		JOIN account a ON a.account_id = s.account_id AND a.user_id = s.user_id AND a.email = s.address
		JOIN user u ON u.user_id = s.user_id
		LEFT JOIN email e ON e.email_id = s.latest_id AND e.email_id > s.after_id
			AND e.user_id = s.user_id AND e.account_id = s.account_id
			AND e.to_email = s.address COLLATE NOCASE AND e.type = 0 AND e.status = 0 AND e.is_del = 0
			AND unixepoch(e.create_time) BETWEEN s.issued_at AND unixepoch()
			AND unixepoch(e.create_time) < s.expires_at
		WHERE s.key_hash = ? AND s.revoked_at IS NULL
			AND s.issued_at <= unixepoch() AND s.expires_at > unixepoch() AND ${eligible}
			AND (u.email = ? OR EXISTS (
				SELECT 1 FROM role r JOIN role_perm rp ON rp.role_id = r.role_id
				JOIN perm p ON p.perm_id = rp.perm_id
				WHERE r.role_id = u.type AND p.type = 2 AND p.perm_key = 'account:query'
			))
	`).bind(await digest(key), env.admin || null).first();
	if (!row || !enabled(env, row.user_id)) return null;
	const code = extract(row);
	return {
		address: row.address, code, receivedAt: code ? row.received : null,
		expiresAt: row.expires_at, remaining: row.expires_at - row.now
	};
}
