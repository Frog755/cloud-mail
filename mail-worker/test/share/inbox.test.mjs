import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture } from './fixture.mjs';

const address = 'visitor+tag@frog755.cc.cd';
const delivered = {user_id:0, account_id:0, to_email:address, status:7, code:''};
const inbox = (f, key, before=Number.MAX_SAFE_INTEGER) => f.read(key, {'X-Share-Before':String(before)});
const detail = (f, key, id) => f.post('message',undefined,null,{'X-Share-Key':key,'X-Share-Message':String(id)});

test('inbox includes history, paginates and keeps the original code watermark', async () => {
	const f = await fixture();
	const history = Array.from({length:22}, () => f.mail({...delivered,code:'1234', text:'history'})).reverse();
	const {key} = await f.issue({address,minutes:5});
	const first = await (await inbox(f,key)).json();
	assert.equal(first.code,null);
	assert.equal(first.inbox.more,true);
	assert.deepEqual(first.inbox.items.map(x=>x.id),history.slice(0,20));
	assert.deepEqual(Object.keys(first.inbox.items[0]).sort(),['id','name','receivedAt','sender','subject']);
	f.mail(delivered);
	const last = await (await inbox(f,key,first.inbox.items.at(-1).id)).json();
	assert.deepEqual(last.inbox.items.map(x=>x.id),history.slice(20));
	assert.equal(last.inbox.more,false);
	assert.equal((await (await detail(f,key,history.at(-1))).json()).mail.body,'history');
});

test('list and detail require exact delivery scope, never disclose other recipients or active markup',async()=>{
	const f = await fixture();
	const {key} = await f.issue({address,minutes:1});
	const other = [{to_email:'visitor@frog755.cc.cd'},{to_email:'visitor+alt@frog755.cc.cd'},
		{user_id:1},{account_id:11},{status:6},{status:0},{is_del:1},{type:1}];
	for (const data of other) {
		const wrong = f.mail({...delivered,...data});
		assert.equal((await (await detail(f,key,wrong)).json()).mail,null);
	}
	const id = f.mail({...delivered,to_email:address.toUpperCase(),content:
		'<html><head><style>secret</style></head><body><p>A &amp; B<br>line</p><script>bad()</script><img src="elsewhere"></body></html>'});
	const list = await (await inbox(f,key)).json();
	assert.deepEqual(list.inbox.items.map(x=>x.id),[id]);
	const res = await detail(f,key,id);
	assert.match(res.headers.get('Cache-Control'),/no-store/);
	const {mail} = await res.json();
	assert.deepEqual(Object.keys(mail).sort(),['body','id','name','receivedAt','sender','subject']);
	assert.equal(mail.body,'A & B\nline');
	f.sql.exec('UPDATE email SET is_del=1');
	assert.equal((await (await detail(f,key,id)).json()).mail,null);
});

test('account mail remains scoped and full text is independent of code extraction limits',async()=>{
	const f = await fixture();
	const {key} = await f.issue();
	const text = 'a'.repeat(32000);
	const id = f.mail({text,content:'<div>alternative</div>'});
	for(const data of [{user_id:2},{account_id:12},{to_email:'two@example.test'},{status:7}]) f.mail(data);
	assert.deepEqual((await (await inbox(f,key)).json()).inbox.items.map(x=>x.id),[id]);
	assert.ok((await (await detail(f,key,id)).json()).mail.body === text);
	for(const bad of ['-1','0','1.1','abc','9007199254740992']) {
		assert.equal((await inbox(f,key,bad)).status,404);
		assert.equal((await detail(f,key,bad)).status,404);
	}
});

test('legacy link can still read the code but gains no mailbox access',async()=>{
	const f = await fixture();
	const {key} = await f.issue();
	f.sql.prepare('UPDATE code_share SET key_hash=?').run(createHash('sha256').update(key).digest('hex'));
	const id = f.mail();
	const result = await (await inbox(f,key)).json();
	assert.ok(result.code && !result.inbox);
	assert.equal((await detail(f,key,id)).status,404);
});

for (const reason of ['expiry','revocation','rotation','permission','owner','claim']) {
	test('deny inbox and detail after '+reason,async()=>{
		const f = await fixture();
		const {key,shareId} = await f.issue({address,minutes:5});
		const id = f.mail(delivered);
		assert.equal((await detail(f,key,id)).status,200);
		if (reason === 'expiry') f.sql.exec('UPDATE code_share SET issued_at=unixepoch()-300, expires_at=unixepoch()');
		if (reason === 'revocation') await f.post('revoke',{shareId});
		if (reason === 'rotation') await f.issue({address,minutes:5});
		if (reason === 'permission') f.sql.exec('DELETE FROM role_perm');
		if (reason === 'owner') f.env.CODE_SHARE_OWNERS='2';
		if (reason === 'claim') f.sql.prepare('INSERT INTO account(user_id,email) VALUES(1,?)').run(address);
		for(const res of [await f.read(key),await inbox(f,key),await detail(f,key,id)]) {
			assert.equal(res.status,404);
			assert.deepEqual(await res.json(),{error:'unavailable'});
		}
	});
}
