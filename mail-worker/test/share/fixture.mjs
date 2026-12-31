import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const file = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
export const legacy = file('sql/code-share.up.sql');
export const upgrade = file('sql/code-share-any.up.sql');
export const rollback = file('sql/code-share-any.down.sql');
export const product = file('sql/code-share-product.up.sql');
export const undoProduct = file('sql/code-share-product.down.sql');
export const up = legacy + upgrade + product;
export const down = file('sql/code-share.down.sql');
const init = file('src/init/init.js');
const stub = source => ({url:'data:text/javascript,' + encodeURIComponent(source),shortCircuit:true});

// Run the Worker entry, Hono registration, security and JWT code. Keep
// unrelated services (including every outbound transport) out of this process.
registerHooks({
	resolve(spec, context, next) {
		if (spec.startsWith('node:')) return next(spec, context);
		if (spec === 'hono' || spec === 'hono/cors') {
			if (!process.env.HONO_DIST) return next(spec, context);
			return {url:pathToFileURL(process.env.HONO_DIST + (spec === 'hono' ? '/index.js' : '/middleware/cors/index.js')).href,shortCircuit:true};
		}
		if (spec === 'dayjs') return stub('export default () => ({startOfDay(){return this},startOf(){return this},isSame(){return true}})');
		if (spec.endsWith('/setting-service')) return next(spec + '.js', context);
		if (spec.endsWith('/entity/orm') || spec.endsWith('/entity/setting')) return stub('export default null');
		if (spec.endsWith('/perm-service')) return stub('export default {userPermKeys: async c => c.env.permissions}');
		if (spec.endsWith('/i18n/i18n')) return stub('export const t = x => x');
		if (spec.endsWith('/email/email')) return stub('export const email = null');
		if (spec.endsWith('/websocket/connect')) return stub('export const handleWsUpgrade = null');
		if (spec.endsWith('/websocket/hub')) return stub('export const MailHub = null');
		if (spec.endsWith('-service') || spec.includes('/service/') || (spec.startsWith('../api/') && !spec.includes('code-share'))) return stub('export default {}');
		if (spec.startsWith('.') && !spec.endsWith('.js') && !spec.endsWith('.mjs')) {
			const url = new URL(spec + '.js',context.parentURL);
			if (existsSync(url)) return {url:url.href,shortCircuit:true};
		}
		return next(spec,context);
	}
});

const { default: worker } = await import('../../src/index.js');
const { default: jwt } = await import('../../src/utils/jwt-utils.js');
export const origin = 'https://mail.example.test';
export const target = { accountId:11, address:'one@example.test', minutes:15 };

export async function fixture(schema = up) {
	const sql = new DatabaseSync(':memory:');
	for (const table of ['user','account','email','role','role_perm','perm','setting']) {
		const ddl = init.split('CREATE TABLE IF NOT EXISTS ' + table + ' (')[1].split(String.fromCharCode(96))[0];
		sql.exec('CREATE TABLE ' + table + ' (' + ddl);
	}
	sql.exec(init.match(/ALTER TABLE email ADD COLUMN code [^;]+;/)[0]);
	sql.exec(`
		CREATE UNIQUE INDEX idx_account_email_nocase ON account (email COLLATE NOCASE);
		INSERT INTO setting(receive,no_recipient) VALUES(0,0);
		INSERT INTO role(role_id,name) VALUES(1,'default');
		INSERT INTO perm(perm_id,name,perm_key) VALUES(22,'query','account:query');
		INSERT INTO role_perm(role_id,perm_id) VALUES(1,22);
		INSERT INTO user(user_id,email,password,salt) VALUES(1,'main@example.test','p','s'),(2,'other@example.test','p','s');
		INSERT INTO account(account_id,user_id,email) VALUES
			(10,1,'main@example.test'), (11,1,'one@example.test'), (12,1,'two@example.test'), (21,2,'three@example.test');
	`);
	sql.exec(schema);
	const tokens = new Map();
	// Exercise main's real settingService.query/load with a versioned KV entry.
	// The bundled Worker smoke test covers cold initialization with D1.
	tokens.set('setting:', {version:300, receive:0, noRecipient:0, emailPrefixFilter:'', autoRefresh:2});
	const env = {
		jwt_secret: crypto.randomUUID(), CODE_SHARE_ORIGIN:origin, CODE_SHARE_OWNERS:'1,2',
		CODE_SHARE_LIMIT:{ limit: async () => ({success:true}) },
		permissions:['account:query'],
		domain:['example.test','frog755.cc.cd'],
		kv:{ get: async id => structuredClone(tokens.get(id)) },
		db:{ prepare(query) {
			const s = sql.prepare(query);
			return { bind(...args) { return {
				first:async () => s.get(...args) ?? null,
				all:async () => ({results:s.all(...args)})
			}; } };
		} }
	};
	const sessions = {};
	for (const userId of [1,2]) {
		const token = crypto.randomUUID();
		tokens.set('auth-uid:' + userId,{tokens:[token], user:{ userId, email:userId === 1 ? 'main@example.test' : 'other@example.test' }});
		sessions[userId] = await jwt.generateToken({env},{userId,token,gen:1});
	}
	function dispatch(request) {
		return worker.fetch(request,env,{});
	}
	function post(path, body, session = sessions[1], headers={}) {
		return dispatch(new Request(origin + '/api/code-share/' + path,{
			method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...(session ? {Authorization:session} : {}),...headers},
			body:body === undefined ? undefined : JSON.stringify(body)
		}));
	}
	const issue = async (data=target) => (await post('issue',data)).json();
	const read = (key,headers={}) => post('read',undefined,null,{'X-Share-Key':key,...headers});
	const get = async key => (await read(key)).json();
	function mail(values={}) {
		const row = {user_id:1,account_id:11,to_email:target.address,code:'012345',...values};
		return sql.prepare('INSERT INTO email (' + Object.keys(row).join(',') + ') VALUES (' + Object.keys(row).map(()=>'?').join(',') + ')').run(...Object.values(row)).lastInsertRowid;
	}
	return { sql, env, tokens, sessions, dispatch, post, issue, read, get, mail };
}
