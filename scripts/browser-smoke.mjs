// CI-only browser journey, with synthetic data and actual app UI.
import {chromium} from '/tmp/browser-tests/node_modules/playwright/index.mjs';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const server=createServer(async(req,res)=>{
 try {
  const path=new URL(req.url,'http://localhost').pathname;
  if(path.includes('..'))throw Error();
  const body=await readFile('src'+(path==='/'?'/index.html':path));
  res.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.css')?'text/css':'text/html');res.end(body);
 } catch {res.statusCode=404;res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch();
try {
 for(const mobile of [false,true]) {
  const context=await browser.newContext({viewport:mobile?{width:393,height:852}:{width:528,height:715},...(mobile?{userAgent:'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',isMobile:true,hasTouch:true}:{})});
  const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('#quick-presets button').first().waitFor();
  // Light picker: a press selects only that light; drag or shift adds others.
  const lights=page.locator('#light-picker [data-light]');
  const pressed=async()=>lights.evaluateAll(buttons=>buttons.map(button=>button.getAttribute('aria-pressed')));
  assert.deepEqual(await pressed(),['true','true']);
  if(mobile) {
   await lights.nth(0).tap();
   assert.deepEqual(await pressed(),['true','false']);
   await lights.nth(0).tap();
  } else {
   const centers=await lights.evaluateAll(buttons=>buttons.map(button=>{const box=button.getBoundingClientRect();return [box.x+box.width/2,box.y+box.height/2];}));
   const drag=async(from,to)=>{await page.mouse.move(...centers[from]);await page.mouse.down();await page.mouse.move(...centers[to],{steps:5});await page.mouse.up();};
   await lights.nth(1).click();
   assert.deepEqual(await pressed(),['false','true']);
   await drag(0,1);
   assert.deepEqual(await pressed(),['true','true']);
   await lights.nth(1).click();
   await lights.nth(1).click();
   assert.deepEqual(await pressed(),['true','true']);
   await lights.nth(0).click({modifiers:['Shift']});
   assert.deepEqual(await pressed(),['false','true']);
   await lights.nth(0).focus();
   await page.keyboard.press('Enter');
   assert.deepEqual(await pressed(),['true','false']);
   await lights.nth(1).focus();
   await page.keyboard.press('Shift+Enter');
  }
  assert.deepEqual(await pressed(),['true','true']);
  // The hue knob stays at the end it is moved to, though both ends are red.
  const hue=page.locator('#hue-track');
  await hue.press('End');
  assert.equal(await hue.getAttribute('aria-valuenow'),'360');
  await hue.press('Home');
  assert.equal(await hue.getAttribute('aria-valuenow'),'0');
  await page.locator('[data-page="settings-page"]').click();
  await page.locator('#add-preset').click();
  // The new preset opens by itself, and a blank or taken name never blocks saving.
  const presetName=page.locator('[data-preset-field="name"]');
  assert.equal(await presetName.inputValue(),'preset-6');
  await presetName.fill('');
  await presetName.press('Tab');
  assert.equal(await presetName.inputValue(),'preset-6');
  await presetName.fill('Daytime');
  await presetName.press('Tab');
  await page.waitForFunction(()=>document.querySelector('[data-preset-field="name"]')?.value==='Daytime 2');
  await page.locator('[data-preset-field="name"]').last().fill('CI palette');
  await page.locator('[data-preset-field="name"]').last().press('Tab');
  // Brightness label follows the slider while dragging, before it is released.
  const presetBrightness=page.locator('#preset-editor [data-preset-field="brightness"]').last();
  await presetBrightness.evaluate(input=>{input.value='73';input.dispatchEvent(new Event('input',{bubbles:true}));});
  assert.equal(await presetBrightness.evaluate(input=>input.closest('label').querySelector('span').textContent),'73%');
  await presetBrightness.dispatchEvent('change');
  await page.locator('[data-page="controller-page"]').click();
  await page.locator('#quick-presets button').filter({hasText:'CI palette'}).click();
  await page.locator('[data-page="settings-page"]').click();
  await page.locator('#discover-button').click();
  await page.locator('[data-add-discovered]').first().click();
  if(mobile) {
   await page.locator('[data-page="automations-page"]').click();
   await page.locator('#schedule-editor').filter({hasText:'Pair with your Mac in Settings.'}).waitFor();
   assert.equal(await page.locator('#add-schedule').isHidden(),true);
   assert.equal(await page.locator('#shortcuts-page').count(),0);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   assert.equal(await page.evaluate(()=>{const nav=document.querySelector('nav').getBoundingClientRect();return [...document.querySelectorAll('nav button')].every(button=>button.getBoundingClientRect().bottom<=nav.bottom);}),true);
  } else {
   await page.locator('[data-page="automations-page"]').click();
   await page.locator('#add-schedule').click();
   await page.keyboard.press('Meta+2');
   await page.locator('[data-run-shortcut="demo-lid"]').click();
   await page.locator('#status').filter({hasText:'Lid closed: stay on done'}).waitFor();
   assert.equal(await page.locator('#shortcut-approval').isHidden(),true);
   await page.locator('#edit-shortcuts').click();
   await page.locator('#add-shortcut').click();
   assert.equal(await page.locator('.shortcut-editor').count(),1);
   assert.equal(await page.locator('#shortcut-list .shortcut-button').count(),4);
  }
  assert.deepEqual(errors,[]);
  await context.close();
 }

 const contexts=[];
 const open=async mobile=>{
  const context=await browser.newContext({viewport:{width:393,height:852},...(mobile?{userAgent:'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36',isMobile:true,hasTouch:true}:{})});
  contexts.push(context);
  await context.addInitScript(({mobile})=>{
   const defaults={devices:mobile?[]:[{name:'CI light',identifier:'SYNTHETIC-DESKTOP',profile:'h6005',enabled:true}],presets:mobile?[]:[{name:'CI evening',mode:'color',value:'#ff4500',brightness:0.4}],schedules:[],color:'#ff4500',white:'#ffd5ad',mode:'color',brightness:0.4,connectionHoldSeconds:6,breathingIntervalMs:350,breathingColorStep:1,whiteBreathingSweepSeconds:30};
   window.__TAURI__={core:{invoke:async(command,args={})=>{
    if(command==='copy_error_details'){localStorage.setItem('copied-code',args.text);return;}
    if(command==='load_sync_state')return JSON.parse(localStorage.getItem('native-sync-state')??'null');
    if(command==='save_sync_state'){localStorage.setItem('native-sync-state',JSON.stringify(args.value));return;}
    if(command==='get_settings')return JSON.parse(localStorage.getItem('native-settings')??JSON.stringify(defaults));
    if(command==='save_settings'){localStorage.setItem('native-settings',JSON.stringify(args.settings));return;}
    if(command==='connection_status')return {effectActive:false};
    if(command==='privileged_service_status')return {installed:false,healthy:false,current:false,message:'Not installed'};
    if(command==='discover_lights')return [{name:'Govee H6005',identifier:'SYNTHETIC-ANDROID'}];
    if(command==='home_network_status')return {fingerprint:null};
    if(command==='mobile_action')return args.action==='version'?'0.1.0':'';
    if(command==='floodlight_account'){
     if(args.request.email)localStorage.setItem('tplink',args.request.email);
     if(args.request.signOut)localStorage.removeItem('tplink');
     return localStorage.getItem('tplink')??'';
    }
    if(command==='set_floodlights'&&mobile)return new Promise(()=>{});
    if(command==='floodlight_credentials')return localStorage.getItem('share-login')?{email:'ci@example.com',password:'synthetic'}:null;
    if(command==='set_floodlights'){localStorage.setItem('floodlight-request',JSON.stringify(args));return 'Floodlights on';}
    return 'Updated';
   }},event:{listen:async()=>()=>{}}};
  },{mobile});
  const page=await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-page="settings-page"]').click();
  return page;
 };
 const desktop=await open(false), phone=await open(true);
 await desktop.locator('#sync-create').click();
 await desktop.locator('#sync-status').filter({hasText:'Synced'}).waitFor({timeout:30000});
 const code=await desktop.locator('#sync-code').inputValue();
 await desktop.locator('#sync-copy').click();
 await desktop.locator('#sync-status').filter({hasText:'Code copied'}).waitFor();
 assert.equal(await desktop.evaluate(()=>localStorage.getItem('copied-code')===document.querySelector('#sync-code').value),true);
 await phone.locator('#sync-code').fill(code);
 await phone.locator('#sync-join').click();
 await phone.locator('#sync-status').filter({hasText:'Synced'}).waitFor({timeout:30000});
 await phone.locator('#device-editor').filter({hasText:'CI light'}).waitFor();
 await phone.locator('#discover-button').click();
 await phone.locator('[data-pair-light]').click();
 await phone.locator('#device-editor .light-tile').filter({hasText:'H6005'}).waitFor();
 await phone.locator('#device-editor [data-expand-editor]').first().click();
 await phone.waitForFunction(()=>document.querySelector('[data-device-field="identifier"]')?.value==='SYNTHETIC-ANDROID');
 await phone.context().setOffline(true);
 await phone.locator('#add-preset').click();
 await phone.locator('[data-preset-field="name"]').last().fill('Offline palette');
 await phone.locator('[data-preset-field="name"]').last().press('Tab');
 await phone.locator('[data-page="controller-page"]').click();
 await phone.context().setOffline(false);
 await desktop.locator('#preset-editor').filter({hasText:'Offline palette'}).waitFor({timeout:30000});
 await desktop.reload();
 await desktop.locator('[data-page="settings-page"]').click();
 await desktop.locator('#device-editor [data-expand-editor]').first().click();
 await desktop.waitForFunction(()=>document.querySelector('[data-device-field="identifier"]')?.value==='SYNTHETIC-DESKTOP');
 await desktop.locator('#preset-editor').filter({hasText:'Offline palette'}).waitFor();
 await desktop.locator('[data-page="controller-page"]').click();
 await phone.locator('[data-floodlights="true"]:not([data-floodlights-off-after])').click();
 await phone.locator('#status').filter({hasText:/^Floodlights on$/}).waitFor({timeout:30000});
 assert.equal(await desktop.evaluate(()=>JSON.parse(localStorage.getItem('floodlight-request')).on),true);
 // A Mac launch with a TP-Link login shares it; the phone signs in by itself.
 await desktop.evaluate(()=>localStorage.setItem('share-login','1'));
 await desktop.reload();
 await phone.locator('[data-page="settings-page"]').click();
 await phone.locator('#tplink-status').filter({hasText:'ci@example.com'}).waitFor({timeout:30000});
 assert.equal(await phone.evaluate(()=>localStorage.getItem('tplink')),'ci@example.com');
 // Signed in, the phone controls floodlights itself; Cancel stops waiting.
 assert.equal(await phone.locator('#tplink-form').isHidden(),true);
 await phone.locator('[data-page="controller-page"]').click();
 await phone.locator('[data-floodlights="false"]').click();
 await phone.locator('#status-cancel').click();
 await phone.locator('#status').filter({hasText:/^Cancelled$/}).waitFor();
 assert.equal(await phone.locator('#status-cancel').isHidden(),true);
 assert.equal(await phone.locator('[data-floodlights="false"]').isEnabled(),true);
 for(const context of contexts)await context.close();
} finally {await browser.close();server.close();}
