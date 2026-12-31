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
async function open(f, path, owner = false) {
	const location = new URL(path, origin);
	const html = await (await f.dispatch(new Request(origin + location.pathname))).text();
	const elements = {};
	const timers = new Map();
	const listeners = {};
	const requests = [];
	function createElement(tag) {
		return {
			tag, hidden:false, textContent:'', value:'', selectedIndex:0, children:[],
			add(item){this.children.push(item);}, append(...items){this.children.push(...items);},
			replaceChildren(){this.children=[];}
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
		setInterval(){},addEventListener:on,performance,AbortSignal,
		fetch:async(path,init) => {
			const url = new URL(path,origin);
			const headers = new Headers(init.headers);
			requests.push({path,headers:new Headers(headers),init});
			headers.set('Origin',origin);
			return f.dispatch(new Request(url,{...init,headers}));
		}
	};
	if (owner) Object.assign(context,{
		localStorage:{getItem:name=>name === 'token' && f.sessions[1]},
		Option:class { constructor(text){this.text=text;} },confirm:()=>true
	});
	runInNewContext(html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1],context);
	return {el:elements,timers,listeners,requests,location,document:context.document};
}

test('isolated page scripts, issue -> empty -> poll -> hide -> revoke -> clear',async()=>{
	const f = await fixture();
	const owner = await open(f,'/api/code-share/manage',true);
	const {el} = owner;
	await until(()=>!el.form.hidden && !el.issue.disabled);
	el.account.selectedIndex = el.account.children.findIndex(item=>item.text===target.address);
	el.minutes.value = '15';
	el.form.onsubmit({preventDefault(){}});
	await until(()=>!el.result.hidden);
	const [address,url] = el.link.value.split('\n');
	assert.equal(address,target.address);
	assert.ok(url.startsWith(origin+'/api/code-share/view#') && new URL(url).hash.length===65);
	owner.timers.get(60000)();
	assert.equal(el.link.value,'');
	const visitor = await open(f,url);
	await until(()=>!visitor.el.refresh.hidden);
	assert.equal(visitor.location.hash,'');
	assert.equal(visitor.el.address.textContent,target.address);
	assert.equal(visitor.el.panel.hidden,true);
	f.mail({subject:'private',code:'0123'});
	await visitor.timers.get(10000)();
	assert.equal(visitor.el.code.textContent,'0123');
	assert.equal(visitor.el.panel.hidden,false);
	visitor.document.hidden = true;
	visitor.listeners.visibilitychange();
	assert.equal(visitor.el.code.textContent,'');
	visitor.document.hidden = false;
	visitor.listeners.visibilitychange();
	await until(()=>!visitor.el.refresh.disabled);
	await el.active.children[0].children[2].onclick();
	assert.equal(el.active.children.length,0);
	await visitor.el.refresh.onclick();
	assert.equal(visitor.el.code.textContent,'');
	assert.equal(visitor.el.address.textContent,'');
	assert.ok(visitor.el.refresh.hidden);
	assert.match(visitor.el.message.textContent,/失效/);
	for (const {path,headers,init} of visitor.requests) {
		assert.equal(path,'/api/code-share/read');
		assert.equal(init.credentials,'omit');
		assert.equal(init.cache,'no-store');
		assert.deepEqual([...headers.keys()],['x-share-key']);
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
	const deadline = [...view.timers.keys()].find(delay=>delay>800000);
	view.timers.get(deadline)();
	assert.equal(view.el.address.textContent,'');
	assert.ok(view.el.refresh.hidden);
});
