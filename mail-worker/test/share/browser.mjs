import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const {chromium} = createRequire(import.meta.url)(process.env.PW_CORE || 'playwright-core');
const {fixture,origin} = await import('./fixture.mjs');
const {sessions,dispatch,mail,sql} = await fixture();
sql.exec('DELETE FROM account WHERE account_id IN (11,12)');
const browser = await chromium.launch({executablePath:process.env.CHROME,headless:true});
console.log('Chromium',browser.version());
try {
	const errors = [];
	const visits = [];
	async function open(owner) {
		const context = await browser.newContext({serviceWorkers:'block', viewport:{width:owner ? 900 : 360,height:800}});
		if (owner) await context.addInitScript(value => localStorage.setItem('token',value), sessions[1]);
		const tab = await context.newPage();
		tab.setDefaultTimeout(20000);
		tab.on('pageerror', () => errors.push('script error'));
		await tab.route('**/*',async route => {
			const req = route.request();
			const url = new URL(req.url());
			if (url.origin !== origin || url.search || url.hash) {
				errors.push('unexpected request');
				return route.abort();
			}
			const headers = await req.allHeaders();
			if (!owner && (headers.authorization || headers.cookie || headers.referer)) errors.push('unexpected credentials');
			const response = await dispatch(new Request(req.url(),{method:req.method(),headers,body:req.postData()}));
			visits.push([url.pathname,response.status]);
			console.log(owner ? 'owner' : 'guest',url.pathname,response.status,headers.origin === origin ? 'same-origin' : '-');
			return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:await response.text()});
		});
		return tab;
	}
	const owner = await open(true);
	await owner.goto(origin+'/api/code-share/manage');
	await owner.waitForSelector('#form:not([hidden])');
	assert.equal(await owner.inputValue('#minutes'),'15');
	await owner.fill('#account','New.123');
	await owner.selectOption('#minutes','permanent');
	assert.ok(await owner.isVisible('#warning'));
	await owner.click('#issue');
	await owner.waitForSelector('#result:not([hidden])');
	const [address,url] = (await owner.inputValue('#link')).split('\n');
	assert.equal(address,'new.123@frog755.cc.cd');
	await owner.reload();
	await owner.waitForSelector('section button');
	assert.match(await owner.innerText('section'),/永久/);
	assert.ok(url.startsWith(origin + '/api/code-share/view#') && new URL(url).hash.length === 65);
	const guest = await open(false);
	await guest.goto(url);
	await guest.waitForSelector('#refresh:not([hidden])');
	assert.ok(!guest.url().includes('#'));
	assert.ok(await guest.isHidden('#code'));
	assert.equal(await guest.evaluate(()=>localStorage.length + sessionStorage.length),0);
	assert.equal(await guest.evaluate(()=>document.body.scrollWidth <= innerWidth),true);
	assert.match(await guest.innerText('#expiry'),/永久/);
	mail({user_id:0,account_id:0,to_email:address,status:7,text:'PRIVATE MESSAGE'});
	await guest.click('#refresh');
	await guest.waitForFunction(()=>document.querySelector('#code').textContent === '012345');
	assert.ok(!(await guest.innerText('body')).includes('PRIVATE MESSAGE'));
	await owner.click('section button');
	await owner.waitForFunction(()=>document.querySelector('#message').textContent.startsWith('已撤销'));
	await guest.click('#refresh');
	await guest.waitForFunction(()=>document.querySelector('#message').textContent.includes('失效'));
	assert.equal(await guest.innerText('#code'),'');
	assert.equal(await guest.innerText('#address'),'');
	assert.deepEqual(errors,[]);
	assert.ok(visits.some(([path,status]) => path.endsWith('/read') && status === 404));
	console.log('PASS owner -> new link -> guest on mobile -> empty -> simulated delivery -> refresh -> revoke -> cleared');
} finally { await browser.close(); }
