import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve, extname } from 'node:path';
const {chromium} = createRequire(import.meta.url)(process.env.PW_CORE || 'playwright-core');
const {fixture,origin} = await import('./fixture.mjs');
const {sessions,dispatch,mail,sql,issue} = await fixture();
sql.exec('DELETE FROM account WHERE account_id IN (11,12)');
const dist = resolve('dist');
const browser = await chromium.launch({executablePath:process.env.CHROME,headless:true});
console.log('Chromium',browser.version());
const types = {'.css':'text/css','.js':'application/javascript','.html':'text/html','.png':'image/png','.woff':'font/woff','.svg':'image/svg+xml'};
let holdIssue;
const errors = [];
const visits = [];
const shot = async (tab,name,mask=[]) => {
	if (process.env.SHARE_EVIDENCE) await tab.screenshot({animations:'disabled',path:process.env.SHARE_EVIDENCE+'/'+name+'.png',mask,maskColor:'#8eabc7'});
};
async function open(owner,enabled=true,perm=true) {
	const context = await browser.newContext({serviceWorkers:'block',locale:'zh-CN',
		viewport:owner ? {width:1360,height:960} : {width:360,height:800}});
	if (owner) await context.addInitScript(value => localStorage.setItem('token',value), sessions[1]);
	// Never write synthetic credentials into the computer's clipboard.
	await context.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{
		writeText:async text=>{ window.copied = text; }
	}}));
	const tab = await context.newPage();
	tab.setDefaultTimeout(6000);
	tab.on('pageerror', err => { console.error(err.message.slice(0,140)); errors.push('script error'); });
	await tab.routeWebSocket(/.*/,socket=>socket.close());
	await tab.route('**/*',async route => {
		const req = route.request();
		const url = new URL(req.url());
		const path = url.pathname;
		if (url.origin !== origin) {
			if (!owner) errors.push('external visitor request');
			return route.abort();
		}
		if (owner && !path.startsWith('/api/')) {
			const file = resolve(dist,'.'+(extname(path) ? path : '/index.html'));
			if (!file.startsWith(dist+'/')) return route.abort();
			try { return route.fulfill({body:readFileSync(file),contentType:types[extname(file)] || 'application/octet-stream'}); }
			catch { return route.abort(); }
		}
		if (owner && !path.startsWith('/api/code-share/')) {
			// Only the surrounding application shell uses canned responses.
			const user = {name:'Owner',email:'main@example.test',account:{accountId:10,email:'main@example.test'},
				userId:1,role:{name:'Owner'},permKeys:perm?['account:query']:[],codeShareEnabled:enabled};
			const data = path.endsWith('/loginUserInfo') ? user : path.endsWith('/websiteConfig') ?
				{title:'Frog Mail',domainList:['example.test'],manyEmail:1,notice:1} : [];
			return route.fulfill({json:{code:200,data}});
		}
		if (url.search || url.hash || !path.startsWith('/api/code-share/')) {
			errors.push('unexpected request');
			return route.abort();
		}
		const headers = await req.allHeaders();
		if (!owner && (headers.authorization || headers.cookie || headers.referer)) errors.push('unexpected credentials');
		const response = await dispatch(new Request(req.url(),{method:req.method(),headers,body:req.postData()}));
		if (holdIssue && path.endsWith('/issue')) {
			holdIssue.arrived.resolve();
			await holdIssue.promise;
		}
		visits.push([path,response.status]);
		console.log(owner ? 'owner' : 'guest',path,response.status);
		return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
	});
	return tab;
}
async function fits(tab) {
	assert.equal(await tab.evaluate(()=>[document.body,...document.querySelectorAll('.shares, .wrap, #result')].every(e=>e.scrollWidth<=e.clientWidth+1)),true);
}
try {
	for (const [enabled,perm] of [[false,true],[true,false]]) {
		const locked = await open(true,enabled,perm);
		await locked.goto(origin+'/code-share');
		await locked.waitForURL('**/settings');
		assert.equal(await locked.getByText('接码链接',{exact:true}).count(),0);
		await locked.close();
	}
	assert.equal(visits.length,0);
	console.log('PASS missing owner flag or permission hides menu and blocks direct entry');
	const owner = await open(true);
	await owner.goto(origin+'/settings');
	await owner.locator('aside').getByText('接码链接').click();
	await owner.waitForURL('**/code-share');
	await owner.waitForSelector('#account');
	assert.equal(await owner.inputValue('#minutes'),'15');
	await owner.fill('#account','New.123');
	await owner.selectOption('#minutes','custom');
	for (const n of ['0','1.2','-1','721','1e2']) {
		await owner.fill('#duration',n);
		assert.ok(await owner.isDisabled('#issue'));
	}
	await owner.selectOption('#unit','1440');
	await owner.fill('#duration','30');
	await owner.click('#issue');
	await owner.waitForSelector('#result');
	const address = await owner.inputValue('#email');
	const url = await owner.inputValue('#link');
	assert.equal(address,'new.123@frog755.cc.cd');
	assert.ok(url.startsWith(origin + '/api/code-share/view#' + address + '/'));
	assert.ok(/^[a-f0-9]{64}$/.test(new URL(url).hash.split('/')[1]));
	for (const [label,expected] of [['复制邮箱',address],['复制链接',url],['复制完整信息','邮箱账号：'+address+'\n接码链接：'+url]]) {
		await owner.getByRole('button',{name:label,exact:true}).click();
		assert.ok(await owner.evaluate(()=>window.copied)===expected);
	}
	assert.ok(!(await owner.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).includes(new URL(url).hash));
	await fits(owner);
	await shot(owner,'owner',[owner.locator('#link')]);
	await owner.setViewportSize({width:360,height:820});
	await fits(owner);
	await owner.waitForFunction(()=>document.querySelector('aside').getBoundingClientRect().right <= 0);
	await owner.locator('#result').evaluate(el=>el.scrollIntoView({block:'center'}));
	await shot(owner,'mobile',[owner.locator('#link')]);
	await owner.click('#clearResult');
	assert.equal(await owner.locator('#link').count(),0);
	await owner.setViewportSize({width:1360,height:960});
	await owner.reload();
	await owner.waitForSelector('.row');
	assert.ok(!(await owner.innerText('body')).includes(new URL(url).hash));
	await owner.fill('#account','backup');
	await owner.selectOption('#minutes','permanent');
	assert.ok(await owner.isVisible('#warning'));
	await owner.click('#issue');
	await owner.waitForSelector('#result');
	await owner.selectOption('.filters select','forever');
	assert.equal(await owner.locator('.row').count(),1);
	assert.match(await owner.innerText('.row'),/永久/);
	await owner.selectOption('.filters select','all');
	await owner.fill('input[type=search]','new.');
	assert.equal(await owner.locator('.row').count(),1);
	await owner.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
	assert.ok(await owner.isHidden('#result'));
	console.log('PASS Vue sidebar, validation, 30 days, split fields, three copy actions, mobile, permanent, filter, search, privacy');
	const guest = await open(false);
	await guest.goto(url);
	await guest.waitForSelector('#refresh:not([hidden])');
	assert.ok(!guest.url().includes('#'));
	assert.equal(await guest.textContent('#address'),address);
	assert.ok(await guest.isHidden('#code'));
	assert.equal(await guest.evaluate(()=>localStorage.length + sessionStorage.length),0);
	await fits(guest);
	assert.match(await guest.innerText('#expiresIn'),/天/);
	await shot(guest,'waiting');
	const incoming = {user_id:0,account_id:0,to_email:address,status:7,code:''};
	for (let i=0;i<20;i++) mail({...incoming,subject:'row '+i});
	mail({...incoming,subject:'<img src=x>',content:'<p>Manual<br>lookup</p><script>bad()</script>'});
	await guest.click('#refresh');
	await guest.waitForSelector('#rows button');
	assert.ok(await guest.isHidden('#code'));
	assert.equal(await guest.locator('#rows img').count(),0);
	await guest.click('#older');
	await guest.waitForFunction(()=>document.querySelectorAll('#rows button').length===1);
	await guest.click('#prev');
	await guest.waitForFunction(()=>document.querySelectorAll('#rows button').length===20);
	await guest.locator('#rows button').first().click();
	await guest.waitForFunction(()=>document.querySelector('#body').textContent.includes('lookup'));
	await fits(guest);
	await guest.click('#back');
	mail({user_id:0,account_id:0,to_email:address,status:7,text:'PRIVATE MESSAGE'});
	await guest.click('#refresh');
	await guest.waitForFunction(()=>document.querySelector('#code').textContent === '012345');
	assert.ok(!(await guest.innerText('body')).includes('PRIVATE MESSAGE'));
	await guest.click('#copyCode');
	assert.ok(await guest.evaluate(()=>window.copied==='012345'));
	await guest.emulateMedia({colorScheme:'dark'});
	await shot(guest,'guest',[guest.locator('#code')]);
	await guest.locator('#rows button').first().click();
	await guest.waitForFunction(()=>document.querySelector('#body').textContent.includes('PRIVATE'));
	await fits(guest);
	const second = await open(false);
	await second.goto(url);
	await second.waitForSelector('#panel:not([hidden])');
	await second.click('#end');
	assert.match(await second.innerText('#message'),/已结束查看/);
	assert.ok(await second.isHidden('#refresh'));
	assert.ok(await second.isHidden('#session'));
	for (const id of ['code','received','address','expiry','expiresIn']) assert.equal(await second.textContent('#'+id),'');
	await shot(second,'ended');
	owner.once('dialog',d=>d.accept());
	await owner.click('.revoke');
	await owner.waitForFunction(()=>document.querySelector('#message')?.textContent.startsWith('已撤销'));
	await guest.click('#refresh');
	await guest.waitForFunction(()=>document.querySelector('#message').textContent.includes('失效'));
	assert.equal(await guest.innerText('#code'),'');
	assert.equal(await guest.innerText('#address'),'');
	assert.ok(await guest.isHidden('#session'));
	assert.ok(await guest.isHidden('#inbox'));
	assert.equal(await guest.textContent('#body'),'');
	assert.equal(await guest.locator('#rows button').count(),0);
	await shot(guest,'revoked');
	assert.ok(visits.some(([path,status]) => path.endsWith('/read') && status === 404));
	// Switch away while a slow successful issue is in flight. The result
	// must stay hidden, while the new grant can still be revoked.
	await owner.fill('#account','delayed');
	holdIssue = Promise.withResolvers();
	holdIssue.arrived = Promise.withResolvers();
	await owner.click('#issue');
	await holdIssue.arrived.promise;
	await owner.evaluate(()=>{
		Object.defineProperty(document,'hidden',{configurable:true,value:true});
		document.dispatchEvent(new Event('visibilitychange'));
		delete document.hidden;
		document.dispatchEvent(new Event('visibilitychange'));
	});
	holdIssue.resolve();
	await owner.waitForFunction(()=>document.getElementById('message')?.textContent.includes('已清除'));
	assert.ok(await owner.isHidden('#result'));
	holdIssue = null;
	await owner.fill('input[type=search]','delayed');
	assert.ok(await owner.isVisible('.revoke'));
	await owner.locator('.row button').first().click();
	owner.once('dialog',d=>d.accept());
	await owner.click('#issue');
	await owner.waitForSelector('#result');
	assert.match(await owner.innerText('#result'),/永久/);
	const previous = await owner.inputValue('#link');
	owner.once('dialog',d=>d.accept());
	await owner.click('#issue');
	await owner.waitForFunction(old=>document.getElementById('link') && document.getElementById('link').value!==old,previous);
	const oldGuest = await open(false);
	await oldGuest.goto(previous);
	await oldGuest.waitForSelector('.closed');
	assert.match(await oldGuest.innerText('#message'),/失效/);
	await owner.click('#clearResult');
	for(let i=0;i<12;i++) await issue({address:'page.'+i,minutes:i%2?75:15});
	await owner.getByRole('button',{name:'刷新列表'}).click();
	await owner.waitForSelector('.el-pagination');
	assert.equal(await owner.locator('.row').count(),10);
	await owner.locator('.btn-next').click();
	assert.equal(await owner.locator('.row').count(),4);
	await owner.selectOption('.filters select','soon');
	assert.equal(await owner.locator('.row').count(),6);
	await owner.evaluate(()=>document.documentElement.classList.add('dark'));
	await owner.locator('main.shares').evaluate(el=>el.scrollTop=0);
	await owner.waitForFunction(()=>[...document.querySelectorAll('.row .el-tag')].every(tag=>tag.textContent.includes('剩余') && getComputedStyle(tag).opacity==='1'));
	await shot(owner,'list');
	console.log('PASS delayed issue, rotation -> old link 404, 14 grants, pagination, expiring filter, dark theme');
	assert.deepEqual(errors,[]);
	console.log('PASS isolated mobile visitor, synthetic message, local exit, revoke -> 404 -> clear');
} finally { await browser.close(); }
