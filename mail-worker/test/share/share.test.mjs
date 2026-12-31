import { test } from 'node:test';
import assert from 'node:assert/strict';
import {fixture, target, up, down, origin} from './fixture.mjs';

test('repeatable migration on upstream schema; rollback leaves mail intact', async () => {
	const { sql, mail, issue, read } = await fixture();
	sql.exec(up);
	const {key} = await issue();
	mail();
	assert.equal((await read(key)).status,200);
	sql.exec(down);
	sql.exec(down);
	assert.equal(sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'code_share%'").get().n,0);
	assert.equal((await read(key)).status,503);
	mail();
	assert.equal(sql.prepare('SELECT count(*) n FROM email').get().n,2);
	sql.exec(up);
	assert.equal((await read(key)).status,404);
});

test('management requires JWT, active KV session, owner allowlist and role', async () => {
	const {post, tokens, env, sessions} = await fixture();
	for (const op of ['list','issue','revoke']) {
		assert.equal((await (await post(op,{},null)).json()).code,401);
	}
	env.permissions = [];
	assert.equal((await (await post('issue',target)).json()).code,403);
	env.permissions = ['account:query'];
	env.CODE_SHARE_OWNERS = '2';
	assert.equal((await post('issue',target)).status,404);
	env.CODE_SHARE_OWNERS = '1';
	tokens.delete('auth-uid:1');
	assert.equal((await (await post('issue',target,sessions[1])).json()).code,401);
});

test('only own extra addresses; no account substitution, role or TTL override',async()=>{
	const {post,sql} = await fixture();
	const list = await (await post('list',{})).json();
	assert.deepEqual(list.map(x => x.accountId),[12,11]);
	for (const change of [
		{accountId:10,address:'main@example.test'}, {accountId:21,address:'three@example.test'},
		{address:'two@example.test'}, {userId:2}, {minutes:0}, {minutes:43201}, {minutes:true}, {minutes:'61'}, {minutes:'5'},
		{accountId:'11'}, {minutes:1.5}, {address:"' OR 1=1"}
	]) assert.equal((await post('issue',{...target,...change})).status,404);
	sql.exec('UPDATE account SET status=1 WHERE account_id=11');
	assert.equal((await post('issue',target)).status,404);
});

test('256 bit key shown once, hashed at rest, never a session; exact response fields',async()=>{
	const {post,read,mail,sql} = await fixture();
	const grant = await post('issue',target);
	assert.equal(grant.status,201);
	assert.match(grant.headers.get('cache-control'),/no-store/);
	const {key} = await grant.json();
	assert.match(key,/^[a-f0-9]{64}$/);
	assert.ok(!JSON.stringify(sql.prepare('SELECT * FROM code_share').get()).includes(key));
	const list = await (await post('list',{})).text();
	assert.ok(!list.includes(key) && !list.includes('key_hash'));
	assert.equal((await (await post('list',{},key)).json()).code,401);
	mail({text:'private',subject:'private',content:'<script>no</script>',send_email:'hidden@example.test',recipient:'[]'});
	const answer = await read(key);
	assert.match(answer.headers.get('cache-control'),/no-store/);
	assert.equal(answer.headers.get('access-control-allow-origin'),null);
	const data = await answer.json();
	assert.deepEqual(Object.keys(data).sort(),['address','code','expiresAt','receivedAt','remaining']);
	assert.equal(data.code,'012345');
	assert.equal(data.address,target.address);
	assert.ok(data.remaining > 890 && data.remaining <= 900);
});

test('watermark, other user, same owner other account, plus alias, send, orphan and backdated mail',async()=>{
	const {issue,mail,get,sql} = await fixture();
	const id = mail();
	const {key} = await issue();
	sql.exec('UPDATE email SET status=0 WHERE email_id=' + id);
	for (const item of [{user_id:2},{account_id:12},{to_email:'one+tag@example.test'},
		{to_email:'two@example.test'},{type:1},{status:7},{create_time:'2000-01-01 00:00:00'}]) {
		mail(item);
		assert.equal((await get(key)).code,null);
	}
	mail({to_email:'ONE@example.test',code:'A123B'});
	assert.equal((await get(key)).code,'A123B');
});

test('only newest; saving -> complete; deleted or unrecognized never reveals older code',async()=>{
	const {issue,mail,get,sql} = await fixture();
	const {key} = await issue();
	mail();
	const n = mail({status:6,is_del:1,code:'9999'});
	assert.equal((await get(key)).code,null);
	sql.exec('UPDATE email SET status=0,is_del=0 WHERE email_id=' + n);
	assert.equal((await get(key)).code,'9999');
	sql.exec('UPDATE email SET is_del=1 WHERE email_id=' + n);
	assert.equal((await get(key)).code,null);
	sql.exec('DELETE FROM email WHERE email_id=' + n);
	assert.equal((await get(key)).code,null);
	mail({code:'<img>',text:'Order 123456'});
	assert.equal((await get(key)).code,null);
});

test('AI off, Chinese and English labels; no long numbers or body fallback',async()=>{
	const {issue,mail,get} = await fixture();
	const {key} = await issue();
	for (const [part,expected] of [
		[{subject:'验证码为 0042'},'0042'], [{text:'Verification code is: 123456'},'123456'],
		[{content:'<b>验证码：</b> <i>12345678</i>'},'12345678'],
		[{text:'OTP 123456789'},null],[{code:'1234<script>'},null],[{text:'no code here'},null]
	]) {
		mail({code:'',...part});
		assert.equal((await get(key)).code,expected);
	}
});

test('rotation, stale revoke, foreign revoke, independent links and expiry boundary',async()=>{
	const {issue,read,get,post,sessions,mail,sql} = await fixture();
	const old = await issue();
	mail();
	const a = await issue();
	const b = await issue({accountId:12,address:'two@example.test',minutes:5});
	assert.notEqual(old.key,a.key);
	assert.equal((await read(old.key)).status,404);
	assert.equal((await get(a.key)).code,null);
	assert.equal((await post('revoke',{shareId:old.shareId})).status,404);
	assert.equal((await post('revoke',{shareId:a.shareId},sessions[2])).status,404);
	assert.equal((await read(a.key)).status,200);
	assert.equal((await post('revoke',{shareId:a.shareId})).status,200);
	assert.equal((await read(a.key)).status,404);
	assert.equal((await read(b.key)).status,200);
	sql.exec('UPDATE code_share SET issued_at=unixepoch()-300,expires_at=unixepoch() WHERE account_id=12');
	assert.equal((await read(b.key)).status,404);
});

for (const [name,statement] of Object.entries({
	rename:"UPDATE account SET email='new@example.test' WHERE account_id=11; UPDATE account SET email='one@example.test' WHERE account_id=11",
	transfer:'UPDATE account SET user_id=2 WHERE account_id=11; UPDATE account SET user_id=1 WHERE account_id=11',
	softDelete:'UPDATE account SET is_del=1; UPDATE account SET is_del=0',
	disable:'UPDATE account SET status=1; UPDATE account SET status=0',
	userBan:'UPDATE user SET status=1; UPDATE user SET status=0',
	userRestore:'UPDATE user SET is_del=1; UPDATE user SET is_del=0',
	recreate:"DELETE FROM account WHERE account_id=11; INSERT INTO account(account_id,user_id,email) VALUES(11,1,'one@example.test')",
	roleChange:'UPDATE user SET type=2 WHERE user_id=1',
	passwordChange:"UPDATE user SET password='new' WHERE user_id=1",
	removeUser:'DELETE FROM user WHERE user_id=1'
})) test('grant cannot revive after ' + name,async()=>{
	const {issue,read,sql,mail} = await fixture();
	const {key} = await issue();
	sql.exec(statement);
	mail();
	assert.equal((await read(key)).status,404);
	assert.equal(sql.prepare('SELECT count(*) n FROM code_share').get().n,0);
});

test('strict public operation, origin, no query/body/login token, generic rejection and throttling',async()=>{
	const {issue,read,post,dispatch,env,sessions} = await fixture();
	const {key} = await issue();
	const headers = {'X-Share-Key':key};
	for (const response of [
		await read('x'), await read('0'.repeat(64)), await read(key,{Origin:'https://other.test'}),
		await post('read?accountId=12',undefined,null,headers), await post('read',{emailId:1},null,headers),
		await post('read',undefined,sessions[1],headers), await dispatch(new Request(origin+'/api/code-share/read')),
		await post('read/extra',undefined,null,headers)
	]) {
		assert.equal(response.status,404);
		assert.deepEqual(await response.json(),{error:'unavailable'});
	}
	env.CODE_SHARE_LIMIT.limit = async () => ({success:false});
	assert.equal((await read(key)).status,429);
	delete env.CODE_SHARE_LIMIT;
	assert.equal((await read(key)).status,503);
	assert.equal((await post('issue',target)).status,503);
	delete env.CODE_SHARE_ORIGIN;
	assert.equal((await read(key)).status,404);
});

test('visitor shell is isolated, no third-party assets or session access',async()=>{
	const {dispatch} = await fixture();
	const res = await dispatch(new Request(origin+'/api/code-share/view'));
	assert.equal(res.status,200);
	assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/);
	assert.equal(res.headers.get('referrer-policy'),'no-referrer');
	assert.match(res.headers.get('cache-control'),/no-store/);
	assert.doesNotMatch(await res.text(),/localStorage|innerHTML|Authorization|<script src|https?:\/\//i);
});

test('no-referrer POST needs same-origin browser metadata when Origin is null', async()=>{
	const {issue,read} = await fixture();
	const {key} = await issue();
	assert.equal((await read(key,{Origin:'null','Sec-Fetch-Site':'cross-site'})).status,404);
	assert.equal((await read(key,{Origin:'null','Sec-Fetch-Site':'same-origin'})).status,200);
});

test('disabled rollout blocks pages, management and reads before hitting KV or D1', async () => {
	const {env, issue, dispatch, post, read} = await fixture();
	const {key} = await issue();
	env.CODE_SHARE_OWNERS = '';
	delete env.kv;
	delete env.db;
	for (const op of ['manage','view']) {
		assert.equal((await dispatch(new Request(origin + '/api/code-share/' + op))).status,404);
	}
	assert.equal((await post('issue',target)).status,404);
	assert.equal((await read(key)).status,404);
});

test('visitor reads never run automatic initialization or depend on login KV', async () => {
	const {env, issue, read, mail} = await fixture();
	const {key} = await issue();
	delete env.kv;
	mail();
	assert.equal((await (await read(key)).json()).code,'012345');
});

test('guest checks current role permissions, with the same site admin exception', async () => {
	const {env, sql, issue, read} = await fixture();
	const {key} = await issue();
	assert.equal((await read(key)).status,200);
	sql.exec('DELETE FROM role_perm WHERE perm_id=22');
	assert.equal((await read(key)).status,404);
	env.admin = 'other@example.test';
	assert.equal((await read(key)).status,404);
	env.admin = 'main@example.test';
	assert.equal((await read(key)).status,200);
});
