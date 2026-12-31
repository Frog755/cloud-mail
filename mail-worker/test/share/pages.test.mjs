import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture, origin, target } from './fixture.mjs';

async function until(predicate) {
	for (let i=0; i<200; i++) {
		if (predicate()) return;
		await wait(10);
	}
	assert.fail('Timeout waiting for page state');
}

// Execute the actual inline scripts against small DOM and clock doubles.
// Every request goes through the Worker entry. No external network.
async function open(f, path) {
	const location = new URL(path, origin);
	const html = await (await f.dispatch(new Request(origin + location.pathname))).text();
	const elements = {};
	let elapsed = 0;
	const timers = new Map();
	const listeners = {};
	const requests = [];
	function createElement(tag) {
		return {
			tag, hidden:false, textContent:'', value:'', selectedIndex:0, children:[],
			add(item){this.children.push(item);}, append(...items){this.children.push(...items);},
			focus(){},replaceChildren(){this.children=[];}
		};
	}
	for (const [markup,tag,id] of html.matchAll(/<(\w+)[^>]*?id="(\w+)"([^>]*)>/g)) {
		elements[id] = {...createElement(tag),hidden:markup.includes('hidden')};
	}
	const on = (name,fn) => { listeners[name]=fn; };
	const context = {
		document:{getElementById:id=>elements[id],createElement,addEventListener:on,hidden:false},
		location, history:{replaceState(_a,_b,path){location.href = new URL(path,origin).href;}},
		setTimeout(fn,ms){timers.set(ms,fn);return ms;},clearTimeout(ms){timers.delete(ms);},
		setInterval(){},clearInterval(){},addEventListener:on,performance:{now:()=>elapsed},AbortSignal,
		fetch:async(path,init) => {
			const url = new URL(path,origin);
			const headers = new Headers(init.headers);
			requests.push({path,headers:new Headers(headers),init});
			headers.set('Origin',origin);
			return f.dispatch(new Request(url,{...init,headers}));
		}
	};
	runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1],context);
	return {advance:ms=>elapsed+=ms,el:elements,timers,listeners,requests,location,document:context.document};
}

test('isolated page scripts, issue -> empty -> poll -> hide -> revoke -> clear',async()=>{
	const f = await fixture();
	const {key,shareId} = await f.issue();
	const url = origin + '/api/code-share/view#' + key;
	const visitor = await open(f,url);
	await until(()=>!visitor.el.refresh.hidden);
	assert.equal(visitor.location.hash,'');
	assert.equal(visitor.el.address.textContent,target.address);
	assert.equal(visitor.el.panel.hidden,false);
	assert.ok(visitor.el.code.hidden && !visitor.el.empty.hidden);
	f.mail({subject:'private',code:'0123'});
	await visitor.timers.get(10000)();
	assert.equal(visitor.el.code.textContent,'0123');
	assert.equal(visitor.el.panel.hidden,false);
	visitor.document.hidden = true;
	visitor.listeners.visibilitychange();
	assert.equal(visitor.el.code.textContent,'');
	assert.equal(visitor.el.address.textContent,'');
	assert.equal(visitor.el.expiry.textContent,'');
	assert.equal(visitor.el.received.textContent,'');
	assert.ok(!visitor.timers.has(10000));
	visitor.document.hidden = false;
	visitor.listeners.visibilitychange();
	await until(()=>!visitor.el.refresh.disabled);
	assert.equal((await f.post('revoke',{shareId})).status,200);
	await visitor.el.refresh.onclick();
	assert.equal(visitor.el.code.textContent,'');
	assert.equal(visitor.el.address.textContent,'');
	assert.ok(visitor.el.refresh.hidden);
	assert.match(visitor.el.message.textContent,/失效/);
	for (const {path,headers,init} of visitor.requests) {
		assert.equal(path,'/api/code-share/read');
		assert.equal(init.credentials,'omit');
		assert.equal(init.cache,'no-store');
		assert.deepEqual([...headers.keys()],['x-share-before','x-share-key']);
	}
});

test('page clears data on network failure and deadline; invalid fragment never posts',async()=>{
	const f = await fixture();
	const bad = await open(f,'/api/code-share/view#bad');
	assert.equal(bad.requests.length,0);
	const {key} = await f.issue();
	f.mail();
	const view = await open(f,'/api/code-share/view#'+key);
	await until(()=>!view.el.refresh.hidden);
	assert.equal(view.el.code.textContent,'012345');
	f.env.CODE_SHARE_LIMIT.limit = () => {throw Error('offline');};
	await view.el.refresh.onclick();
	assert.equal(view.el.code.textContent,'');
	assert.equal(view.el.address.textContent,'');
	assert.equal(view.el.expiry.textContent,'');
	const deadline = [...view.timers.keys()].find(delay=>delay>800000);
	view.advance(910000);
	view.timers.get(deadline)();
	assert.equal(view.el.address.textContent,'');
	assert.ok(view.el.refresh.hidden);
});

test('legacy management address redirects to the private application route', async () => {
	const f = await fixture();
	const response = await f.dispatch(new Request(origin+'/api/code-share/manage'));
	assert.equal(response.status,302);
	assert.equal(response.headers.get('Location'),'/code-share');
	assert.match(response.headers.get('Cache-Control'),/no-store/);
});

test('long expiry is scheduled in safe steps, 429 disables manual checks', async () => {
	const f = await fixture();
	const {key} = await f.issue({...target,minutes:43200});
	const view = await open(f,'/api/code-share/view#'+key);
	await until(()=>!view.el.refresh.hidden);
	assert.ok(view.timers.has(2147483647));
	assert.match(view.el.expiresIn.textContent,/天/);
	view.advance(2147483647);
	view.timers.get(2147483647)();
	assert.ok([...view.timers.keys()].some(n=>n>440000000 && n<450000000));
	f.env.CODE_SHARE_LIMIT.limit = async () => ({success:false});
	await view.el.refresh.onclick();
	assert.ok(view.el.refresh.disabled);
	assert.equal(view.el.address.textContent,'');
	await view.el.refresh.onclick();
	assert.equal(view.requests.length,2);
	view.advance(450000000);
	await view.el.refresh.onclick();
	assert.ok(view.el.session.hidden);
});

test('ending a visit discards late responses and never resumes polling', async () => {
	const f = await fixture();
	const {key} = await f.issue();
	f.mail();
	const view = await open(f,'/api/code-share/view#'+key);
	await until(()=>!view.el.refresh.hidden);
	const pending = view.el.refresh.onclick();
	view.el.end.onclick();
	await pending;
	view.listeners.visibilitychange();
	for (const field of ['address','code','expiry','received']) assert.equal(view.el[field].textContent,'');
	assert.ok(view.el.session.hidden && view.el.refresh.hidden && view.el.panel.hidden);
	assert.equal(view.timers.size,0);
	assert.equal(view.requests.length,2);
	assert.match(view.el.message.textContent,/已结束查看/);
});

test('read a message without a code, discard late detail, clear inbox and body on expiry',async()=>{
	const f = await fixture();
	const {key} = await f.issue();
	f.mail({code:'',text:'body'});
	const v = await open(f,'/api/code-share/view#'+key);
	await until(()=>!v.el.refresh.hidden);
	assert.ok(v.el.code.hidden && !v.el.inbox.hidden);
	const row = v.el.rows.children[0];
	const pending = row.onclick();
	v.el.back.onclick();
	await pending;
	assert.equal(v.el.body.textContent,'');
	await row.onclick();
	assert.equal(v.el.body.textContent,'body');
	const deadline = [...v.timers.keys()].find(delay=>delay>800000);
	v.advance(910000);
	v.timers.get(deadline)();
	assert.ok(v.el.inbox.hidden && v.el.reader.hidden && v.el.panel.hidden);
	assert.equal(v.el.rows.children.length,0);
	assert.equal(v.el.body.textContent,'');
});

test('readable fragment binds both reads to the granted address and clears on revocation',async()=>{
	const f = await fixture();
	const address = 'one+%/#@frog755.cc.cd';
	const {key,shareId} = await f.issue({address,minutes:5});
	f.mail({user_id:0,account_id:0,status:7,to_email:address,text:'test'});
	const v = await open(f,'/api/code-share/view#one+%25%2F%23@frog755.cc.cd/'+key);
	await until(()=>!v.el.refresh.hidden);
	assert.ok(!v.location.hash && !v.location.search);
	assert.equal(v.el.address.textContent,address);
	await v.el.rows.children[0].onclick();
	assert.ok(v.el.body.textContent && v.el.code.textContent);
	for (const {headers,path} of v.requests) {
		assert.equal(headers.get('X-Share-Address'),address);
		assert.ok(!path.includes('@') && !path.includes(key));
	}
	await f.post('revoke',{shareId});
	await v.el.refresh.onclick();
	assert.ok(!v.el.address.textContent && !v.el.body.textContent && !v.el.code.textContent && v.el.inbox.hidden);
});

test('mismatched address, malformed fragments and same-tab change never show the previous grant',async()=>{
	const f = await fixture();
	const {key} = await f.issue();
	const id = f.mail();
	const v = await open(f,'/api/code-share/view#'+key);
	await until(()=>!v.el.refresh.hidden);
	const wrong = 'two@example.test';
	v.location.hash = wrong+'/'+key;
	v.listeners.hashchange();
	assert.ok(v.el.inbox.hidden && !v.el.address.textContent && !v.el.code.textContent);
	await until(()=>v.el.session.hidden);
	assert.ok(!v.location.hash && v.el.session.hidden);
	const res = await f.post('message',undefined,null,{'X-Share-Key':key,'X-Share-Address':wrong,'X-Share-Message':String(id)});
	assert.equal(res.status,404);
	for (const prefix of ['/', 'x/y/', 'broken%zz@example.test/', '%0A@example.test/', 'no-domain/']) {
		const bad = await open(f,'/api/code-share/view#'+prefix+key);
		assert.ok(!bad.location.hash && bad.el.session.hidden && !bad.requests.length);
	}
	v.location.hash = target.address+'/'+key;
	v.listeners.hashchange();
	await until(()=>!v.el.refresh.hidden);
	assert.equal(v.el.address.textContent,target.address);
});
