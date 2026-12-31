// Run against the Wrangler dry-run bundle. No remote bindings or delivery.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import jwt from '../../src/utils/jwt-utils.js';

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve('wrangler'))('miniflare');
const origin = 'https://mail.example.test';
const address = 'extra@example.test';
const jwt_secret = crypto.randomUUID();
const modules = [
	{type:'ESModule', path:'test.js', contents:`
		import worker from './app.js';
		export default {
			async fetch(req, env, ctx) {
				if (new URL(req.url).pathname !== '/simulate') return worker.fetch(req,env,ctx);
				let rejected = false;
				await worker.email({
					to:req.headers.get('envelope'), from:'sender@example.test',
					raw:req.body, setReject(){ rejected = true; }
				},env,ctx);
				return new Response(null, {status:rejected ? 400 : 204});
			}
		};
	`},
	{type:'ESModule', path:'app.js', contents:readFileSync(process.argv[2], 'utf8')}
];
const mf = new Miniflare(convertV4MiniflareOptions({cf:false, name:'mail',
	modules, compatibilityDate:'2025-06-04',
	d1Databases:['db'], kvNamespaces:['kv'],
	bindings:{domain:['example.test','frog755.cc.cd'], jwt_secret, CODE_SHARE_ORIGIN:origin, CODE_SHARE_OWNERS:'1'},
	ratelimits:{CODE_SHARE_LIMIT:{namespace_id:'755361',simple:{limit:30,period:60}}},
	outboundService:() => { throw Error('external requests disabled'); }
}));
try {
	const db = await mf.getD1Database('db','mail');
	const kv = await mf.getKVNamespace('kv','mail');
	const run = query => db.prepare(query).run();
	const scalar = query => db.prepare(query).first('n');
	async function migrate(direction, name = 'code-share') {
		const sql = readFileSync(new URL('../../sql/' + name + '.' + direction + '.sql',import.meta.url),'utf8');
		// Keep trigger bodies intact.
		const statements = sql.replace(/^--.*$/gm,'').trim().split(/;\s*(?=CREATE |DROP |INSERT |ALTER )/);
		await db.batch(statements.map(statement => db.prepare(statement)));
	}
	const get = (path, headers={}) => mf.dispatchFetch(origin+'/api/'+path,{headers});
	const session = crypto.randomUUID();
	const Authorization = await jwt.generateToken({env:{jwt_secret}}, {userId:1,token:session,gen:1});
	const manage = (op, data) => mf.dispatchFetch(origin+'/api/code-share/'+op,{
		method:'POST',headers:{Origin:origin,Authorization,'Content-Type':'application/json'},body:JSON.stringify(data)
	});
	const read = key => mf.dispatchFetch(origin+'/api/code-share/read',{
		method:'POST',headers:{Origin:origin,'X-Share-Key':key}
	});
	async function receive(envelope) {
		const r = await mf.dispatchFetch(origin+'/simulate',{
			method:'POST', headers:{envelope},
			body:['From: sender@example.test','To: unrelated@example.test','Subject: Verification code: 032156',
				'Content-Type: text/plain; charset=utf-8','','private body'].join('\r\n')
		});
		assert.equal(r.status,204);
	}
	const config = async () => {
		assert.equal((await (await get('setting/websiteConfig',{Authorization})).json()).code,200);
		assert.equal((await kv.get('setting:','json')).version,300);
		assert.equal(await scalar("SELECT count(*) n FROM sqlite_master WHERE name='idx_user_email_unique_nocase'"),1);
	};
	await config();
	assert.equal(await scalar("SELECT count(*) n FROM sqlite_master WHERE name='code_share'"),0);
	console.log('PASS cold start with empty local D1 + KV');
	await run("INSERT INTO user(user_id,email,password,salt) VALUES(1,'owner@example.test','x','s')");
	await run("INSERT INTO account(account_id,user_id,email) VALUES(1,1,'owner@example.test'),(2,1,'extra@example.test')");
	await run('DROP INDEX idx_user_email_unique_nocase');
	await run('CREATE UNIQUE INDEX idx_user_email_nocase ON user(email COLLATE NOCASE)');
	await kv.put('setting:', '{}');
	await migrate('up');
	await migrate('up');
	// A real v1-format grant issued before the first delivery and the table swap.
	const oldKey = randomBytes(32).toString('hex');
	await db.prepare(`INSERT INTO code_share
		(account_id,user_id,address,share_id,key_hash,issued_at,expires_at,after_id)
		VALUES(2,1,?,?,?,unixepoch(),unixepoch()+900,0)`)
		.bind(address,crypto.randomUUID(),createHash('sha256').update(oldKey).digest('hex')).run();
	await receive(address);
	await config();
	assert.equal(await scalar("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'code_share*'"),7);
	assert.equal(await scalar('SELECT count(*) n FROM email WHERE status=0 AND is_del=0'),1);
	console.log('PASS old index + stale settings, migration twice, reinitialization on inbound event');
	await kv.put('auth-uid:1', JSON.stringify({user:{userId:1,email:'owner@example.test'},tokens:[session],refreshTime:new Date().toISOString()}));
	const info = await (await get('my/loginUserInfo',{Authorization})).json();
	assert.equal(info.data?.codeShareEnabled,true);
	const target = {accountId:2,address,minutes:5};
	const orphan = {address:'random.001',minutes:'permanent'};
	await migrate('up','code-share-any');
	await migrate('up','code-share-any');
	assert.equal((await (await read(oldKey)).json()).code,'032156');
	console.log('PASS populated v1 -> v2 twice, original bearer and tracked delivery preserved');
	assert.equal((await manage('issue',orphan)).status,404);
	await run('UPDATE setting SET no_recipient = 0');
	await kv.put('setting:', '{}');
	await config();
	const full = orphan.address + '@frog755.cc.cd';
	await receive(full);
	const made = await manage('issue',orphan);
	assert.equal(made.status,201);
	const grant = await made.json();
	assert.equal(grant.expiresAt,null);
	assert.equal(grant.address,full);
	assert.equal((await (await read(grant.key)).json()).code,null);
	await receive('random.002@frog755.cc.cd');
	assert.equal((await (await read(grant.key)).json()).code,null);
	await receive(full.toUpperCase());
	assert.equal(await scalar("SELECT count(*) n FROM email WHERE account_id=0 AND user_id=0 AND status=7 AND is_del=0"),3);
	assert.equal(await scalar("SELECT count(*) n FROM account"),2);
	assert.equal((await (await read(grant.key)).json()).code,'032156');
	const guest = (op,headers) => mf.dispatchFetch(origin+'/api/code-share/'+op,{
		method:'POST',headers:{Origin:origin,'X-Share-Key':grant.key,...headers}
	});
	const page = await (await guest('read',{'X-Share-Before':String(Number.MAX_SAFE_INTEGER)})).json();
	assert.equal(page.inbox.items.length,2);
	const openMail = () => guest('message',{'X-Share-Message':String(page.inbox.items[1].id)});
	assert.ok((await (await openMail()).json()).mail.body.includes('private body'));
	assert.equal((await manage('revoke',{shareId:grant.shareId})).status,200);
	assert.equal((await openMail()).status,404);
	console.log('PASS D1 catch-all history, detail and revocation');
	assert.equal((await read(grant.key)).status,404);
	const rotated = await (await manage('issue',orphan)).json();
	await run("INSERT INTO account(account_id,user_id,email) VALUES(3,1,'RANDOM.001@frog755.cc.cd')");
	await run("DELETE FROM account WHERE account_id=3");
	assert.equal((await read(rotated.key)).status,404);
	console.log('PASS migrated D1, closed/open catch-all, MIME -> (0,0,7), exact envelope, permanent revoke, claim/delete');
	await migrate('up','code-share-product');
	await migrate('up','code-share-product');
	const custom = await manage('issue',{...orphan, address:'long.duration',minutes:43200});
	assert.equal(custom.status,201);
	const long = await custom.json();
	assert.equal(long.expiresAt - long.issuedAt,2592000);
	assert.equal((await read(long.key)).status,200);
	assert.equal((await manage('issue',{...target,minutes:43201})).status,404);
	await migrate('down','code-share-product');
	await migrate('down','code-share-product');
	assert.equal((await read(long.key)).status,404);
	assert.equal((await read(oldKey)).status,200);
	await migrate('up','code-share-product');
	assert.equal((await read(long.key)).status,404);
	console.log('PASS D1 v3 migration twice, 30 day bound, rollback twice and no revival');
	const res = await manage('issue',target);
	assert.equal(res.status,201);
	const {key,shareId} = await res.json();
	assert.equal((await read(oldKey)).status,404);
	assert.equal((await (await read(key)).json()).code,null);
	await receive('extra+other@example.test');
	assert.equal((await (await read(key)).json()).code,null);
	await receive(address);
	const result = await (await read(key)).json();
	assert.equal(result.code,'032156');
	assert.equal(result.address,address);
	assert.ok(!JSON.stringify(result).includes('private body'));
	console.log('PASS real JWT, permissions, D1 issue, bundled MIME handler, envelope and alias isolation');
	await run('DELETE FROM role_perm WHERE role_id=1 AND perm_id=22');
	assert.equal((await read(key)).status,404);
	assert.equal((await (await manage('issue',target)).json()).code,403);
	assert.equal((await manage('revoke',{shareId})).status,200);
	assert.equal((await read(key)).status,404);
	await migrate('down','code-share-product');
	await migrate('down','code-share-any');
	await migrate('down','code-share-any');
	assert.equal(await scalar("SELECT count(*) n FROM code_share WHERE account_id=2 AND revoked_at IS NOT NULL"),1);
	await migrate('down');
	await migrate('down');
	await receive(address);
	assert.equal(await scalar('SELECT count(*) n FROM email WHERE status=0 AND is_del=0'),4);
	assert.equal(await scalar("SELECT count(*) n FROM sqlite_master WHERE name GLOB 'code_share*'"),0);
	console.log('PASS permission removal, revoke, 404, rollback twice and continued delivery');
} finally {
	await mf.dispose();
}
