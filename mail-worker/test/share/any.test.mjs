import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, legacy, upgrade, rollback, target } from './fixture.mjs';

const domain = '@frog755.cc.cd';
const address = 'demo.12' + domain;
const permanent = {address, minutes:'permanent'};
const orphan = {user_id:0, account_id:0, status:7, to_email:address};

test('upgrade populated v1 twice and roll back without reviving grants or touching mail', async () => {
	const {sql,mail,issue,read,post} = await fixture(legacy);
	sql.exec(`INSERT INTO code_share VALUES
		(11,1,'one@example.test','live',hex(randomblob(32)),unixepoch(),unixepoch()+300,NULL,0,NULL),
		(12,1,'two@example.test','dead',hex(randomblob(32)),unixepoch(),unixepoch()+300,unixepoch(),0,NULL)`);
	mail();
	const all = 'SELECT account_id,user_id,address,share_id,key_hash,issued_at,expires_at,revoked_at,after_id,latest_id FROM code_share ORDER BY account_id';
	const original = sql.prepare(all).all();
	assert.equal(original[0].latest_id,1);
	sql.exec(upgrade);
	assert.deepEqual(sql.prepare(all).all(),original);
	const a = await issue(permanent);
	const b = await issue();
	sql.exec(upgrade);
	assert.equal((await read(a.key)).status,200);
	assert.equal((await read(b.key)).status,200);
	assert.equal((await post('revoke',{shareId:b.shareId})).status,200);
	sql.exec(rollback);
	sql.exec(rollback);
	assert.equal(sql.prepare(all).all().length,2);
	assert.ok(sql.prepare(all).all().every(x=>x.revoked_at));
	assert.deepEqual(sql.prepare(all).all()[1],original[1]);
	assert.throws(()=>sql.exec('UPDATE code_share SET expires_at=NULL'),/NOT NULL/);
	mail();
	sql.exec(upgrade);
	for (const key of [a.key,b.key]) assert.equal((await read(key)).status,404);
	assert.equal(sql.prepare('SELECT count(*) n FROM email').get().n,2);
});

test('prefix, case folding, permanent rotation, independent addresses, owner-only list and revoke',async()=>{
	const {sql,post,sessions,issue,read,get,mail} = await fixture();
	const first = await issue({address:' Demo.12 ',minutes:5});
	assert.equal(first.address,address);
	const a = await issue({...permanent,address:address.toUpperCase()});
	const b = await issue({...permanent,address:'demo.13'});
	assert.equal((await read(first.key)).status,404);
	assert.equal(a.expiresAt,null);
	assert.equal(a.accountId,null);
	assert.equal(sql.prepare('SELECT count(*) n FROM account').get().n,4);
	assert.equal(sql.prepare('SELECT count(*) n FROM user').get().n,2);
	sql.exec('UPDATE code_share SET issued_at=unixepoch()-315360000');
	mail(orphan);
	assert.equal((await get(a.key)).code,'012345');
	assert.equal((await get(a.key)).remaining,null);
	assert.equal((await get(b.key)).code,null);
	assert.equal((await post('issue',permanent,sessions[2])).status,404);
	assert.equal((await post('revoke',{shareId:a.shareId},sessions[2])).status,404);
	const list = async session => (await (await post('list',{},session)).json()).filter(x=>x.shareId);
	assert.equal((await list(sessions[2])).length,0);
	assert.equal((await list()).length,2);
	assert.equal((await post('revoke',{shareId:a.shareId})).status,200);
	assert.equal((await read(a.key)).status,404);
	assert.deepEqual((await list()).map(x=>x.shareId),[b.shareId]);
});

test('reject primary, foreign, inactive, deleted, aliases and malformed addresses without accountId',async()=>{
	const {sql,post} = await fixture();
	sql.exec(`UPDATE user SET email='Admin@frog755.cc.cd' WHERE user_id=1;
		UPDATE user SET email='OnlyLogin@frog755.cc.cd' WHERE user_id=2;
		INSERT INTO account(user_id,email,status,is_del) VALUES
		(1,'Admin@frog755.cc.cd',0,0),(2,'Foreign@frog755.cc.cd',0,0),
		(1,'Disabled@frog755.cc.cd',1,0),(2,'Deleted@frog755.cc.cd',0,1)`);
	for (const value of ['admin','AdMiN+tag','ONLYLOGIN','onlylogin+tag','foreign','foreign+X+Y',
		'disabled','deleted','deleted+tag','', 'a b','a@x.test','a@@frog755.cc.cd','a@frog755.cc.cd.evil',
		'.x','x.','a..b','x\ny','x'.repeat(65), 'x,admin', 'a@', '@frog755.cc.cd']) {
		assert.equal((await post('issue',{...permanent,address:value})).status,404,value);
	}
	for (const changes of [{accountId:11},{accountId:null},{accountId:0},{minutes:null},{minutes:-1},{minutes:'0'},{userId:2}]) {
		assert.equal((await post('issue',{...permanent,...changes})).status,404);
	}
	assert.equal(sql.prepare('SELECT count(*) n FROM code_share').get().n,0);
});

test('only post-issue completed 0/0/NOONE exact envelope, no fallback or body',async()=>{
	const {mail,issue,get,sql} = await fixture();
	mail(orphan);
	const {key} = await issue(permanent);
	assert.equal((await get(key)).code,null);
	for (const other of [{to_email:'demo.12+tag'+domain},{user_id:2},{account_id:21},{status:0},
		{type:1},{create_time:'2000-01-01 00:00:00'},{to_email:'other'+domain,recipient:address}]) {
		mail({...orphan,...other});
		assert.equal((await get(key)).code,null);
	}
	const id = mail({...orphan,to_email:address.toUpperCase(),status:6,is_del:1,text:'private'});
	assert.equal((await get(key)).code,null);
	sql.exec('UPDATE email SET status=7,is_del=0 WHERE email_id='+id);
	const value = await get(key);
	assert.equal(value.code,'012345');
	assert.ok(!JSON.stringify(value).includes('private'));
	sql.exec('UPDATE email SET user_id=2 WHERE email_id='+id);
	assert.equal((await get(key)).code,null);
	mail(orphan);
	mail({...orphan,code:'',text:'private'});
	assert.equal((await get(key)).code,null);
});

test('site setting, domain, owner and role checked again for permanent links',async()=>{
	const {post,read,issue,env,sql,tokens} = await fixture();
	const {key} = await issue(permanent);
	for (const column of ['receive','no_recipient']) {
		sql.exec('UPDATE setting SET '+column+'=1');
		assert.equal((await post('issue',permanent)).status,404);
		assert.equal((await read(key)).status,404);
		assert.equal((await post('issue',target)).status,201);
		sql.exec('UPDATE setting SET '+column+'=0');
	}
	tokens.get('setting:').noRecipient = 1;
	assert.equal((await post('issue',permanent)).status,404);
	env.domain = ['example.test'];
	assert.equal((await read(key)).status,404);
	env.domain = '["frog755.cc.cd"]';
	assert.equal((await read(key)).status,200);
	env.CODE_SHARE_OWNERS='2';
	assert.equal((await read(key)).status,404);
	env.CODE_SHARE_OWNERS='1';
	sql.exec('DELETE FROM role_perm');
	assert.equal((await read(key)).status,404);
});

for (const [name,statement] of Object.entries({
	account:"INSERT INTO account(user_id,email) VALUES(2,'CLAIM@frog755.cc.cd'); DELETE FROM account WHERE user_id=2",
	rename:"UPDATE account SET email='claim@frog755.cc.cd' WHERE account_id=21; DELETE FROM account WHERE account_id=21",
	login:"INSERT INTO user(email,password,salt) VALUES('claim@frog755.cc.cd','x','s'); DELETE FROM user WHERE user_id=3",
	loginRename:"UPDATE user SET email='CLAIM@frog755.cc.cd' WHERE user_id=2; UPDATE user SET email='old@example.test' WHERE user_id=2"
})) test('temporary claim invalidates exact and +tag grants forever: '+name,async()=>{
	const {issue,sql,read} = await fixture();
	const grants = await Promise.all(['claim','claim+tag'].map(address=>issue({...permanent,address})));
	for (const {key} of grants) assert.equal((await read(key)).status,200);
	sql.exec(statement);
	for (const {key} of grants) assert.equal((await read(key)).status,404);
	assert.equal(sql.prepare('SELECT count(*) n FROM code_share').get().n,0);
});

test('read independently blocks ownership change even without invalidation trigger',async()=>{
	const {issue,sql,read} = await fixture();
	const {key} = await issue(permanent);
	sql.exec("DROP TRIGGER code_share_account_insert; INSERT INTO account(user_id,email) VALUES(2,'DEMO.12@frog755.cc.cd')");
	assert.equal((await read(key)).status,404);
});

test('short options still expire on unregistered addresses, permanent own extra stays account-bound',async()=>{
	const {issue,sql,get,read,mail} = await fixture();
	for (const minutes of [5,15,30,60]) {
		const {key} = await issue({address,minutes});
		const {remaining} = await get(key);
		assert.ok(remaining>minutes*60-5 && remaining<=minutes*60);
		sql.exec('UPDATE code_share SET issued_at=unixepoch()-300,expires_at=unixepoch()');
		assert.equal((await read(key)).status,404);
	}
	const {key} = await issue({address:target.address,minutes:'permanent'});
	mail({...orphan,to_email:target.address});
	assert.equal((await get(key)).code,null);
	mail();
	assert.equal((await get(key)).code,'012345');
	sql.exec('DELETE FROM account WHERE account_id=11');
	assert.equal((await read(key)).status,404);
});
