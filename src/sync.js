import {SyncModel} from './sync-model.js';
const ENDPOINT = 'https://grindlewald-sync.cf-cuicn.workers.dev';
const STORAGE = 'grindlewald-sync-v1';
// The TP-Link login travels encrypted with a key only paired devices can derive.
async function accountKey(token) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`grindlewald-tplink:${token}`));
  return crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);
}
const base64=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unbase64=text=>Uint8Array.from(atob(text),c=>c.charCodeAt(0));
export async function sealAccount(token, account) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv},await accountKey(token),new TextEncoder().encode(JSON.stringify(account)));
  return `${base64(iv)}.${base64(data)}`;
}
export async function openAccount(token, blob) {
  const [iv,data]=blob.split('.').map(unbase64);
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv},await accountKey(token),data)));
}

export async function createSync({platform, getSettings, applySettings, executeFloodlights, onChange = () => {},
  // Mac: () => its TP-Link login or null. Android: whether it's signed in, and how to sign in.
  floodlightAccount = {},
  load = async () => JSON.parse(localStorage.getItem(STORAGE) ?? 'null'),
  store = async value => localStorage.setItem(STORAGE, JSON.stringify(value)),
  copy = text => navigator.clipboard.writeText(text),
}) {
  const stored = await load() ?? {};
  let token=stored.token ?? '';
  let model=new SyncModel(platform, stored.model);
  let busy=false, timer, accountShared=false, accountTried=null;
  const status=document.querySelector('#sync-status');
  const code=document.querySelector('#sync-code');
  let saveChain=Promise.resolve(), lastPersisted=JSON.stringify(stored);
  const persist=()=>{
    const snapshot=JSON.stringify({token,model:model.state});
    saveChain=saveChain.catch(()=>{}).then(async()=>{
      if(snapshot===lastPersisted)return;
      await store(JSON.parse(snapshot)); lastPersisted=snapshot;
    });
    return saveChain;
  };
  const display=()=>{ code.value=token ? `grindlewald1:${token}` : ''; document.querySelector('#sync-disconnect').hidden=!token; };
  const request=async(path, body)=>{
    if (!token) throw Error('Pair your devices in Settings first');
    const response=await fetch(`${ENDPOINT}/${path}`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw Error(`Sync unavailable (${response.status})`);
    return response.json();
  };
  const capture=async()=>{ if (token) {model.capture(getSettings());await persist();} };
  const apply=async()=>{
    model.combineDuplicates();
    const before=getSettings(); const next=model.materialize(before);
    if (JSON.stringify([before.devices,before.presets,before.schedules]) !== JSON.stringify([next.devices,next.presets,next.schedules])) {
      await applySettings(next); onChange();
    }
    await persist();
  };
  async function exchange() {
    if (!token || busy) return;
    // Do not replace an editor while someone is typing in it.
    if (document.hasFocus() && document.activeElement?.matches('input,select,textarea')) return;
    busy=true;
    try {
      await capture();
      const result=await request('sync',{records:model.state.records,automations:true});
      await capture(); // Preserve edits made during the network request.
      model.merge(result.records); await apply();
      status.textContent='Synced';
      await syncAccount().catch(()=>{});
      if (platform==='macos') {
        const {command}=await request('control',{type:'claim'});
        if (command) {
          let result;
          try { result={ok:true,message:await executeFloodlights(command)}; }
          catch (error) {result={ok:false,message:String(error)};}
          await request('control',{type:'result',id:command.id,...result});
        }
      }
    } catch { status.textContent='Offline · changes saved here'; }
    finally { busy=false; }
  }
  async function syncAccount() {
    if (platform==='macos') {
      // Share the Mac's login once per launch, unless a device already shared one.
      if (accountShared || !floodlightAccount.load) return;
      const {blob}=await request('account',{type:'get'});
      const account=blob ? null : await floodlightAccount.load();
      if (account) await request('account',{type:'put',blob:await sealAccount(token,account)});
      accountShared=true;
    } else if (floodlightAccount.signIn && !floodlightAccount.signedIn()) {
      const {blob}=await request('account',{type:'get'});
      if (!blob || blob===accountTried) return;
      accountTried=blob; // Don't retry a login that failed until it changes.
      await floodlightAccount.signIn(await openAccount(token,blob));
    }
  }
  async function connect(join) {
    if (busy) return;
    busy=true;
    const previous={token,model};
    try {
      const value=code.value.trim().replace(/^grindlewald1:/,'');
      if (join && !/^[a-f0-9]{64}$/.test(value)) throw Error('Paste the pairing code from your other device');
      token=join ? value : Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
      model=new SyncModel(platform);
      const {records}=await request('sync',{records:{},automations:true});
      if (join) {
        model.merge(records);
        // Match existing lights by name; keep this device's Bluetooth identity.
        const local=getSettings();
        const remote=model.materialize(local);
        for (const kind of ['devices','presets']) {
          for (const item of local[kind]) {
            const matching=remote[kind].find(value=>value.name===item.name);
            if (!matching) remote[kind].push(item);
            else if (kind==='devices' && !item.identifier.startsWith('UNPAIRED-')) {
              const id=model.state.ids.devices[matching.identifier];
              const record=model.state.records[id];
              model.write(id,'devices',{...record.value,addresses:{...record.value.addresses,[platform]:item.identifier}});
              const oldIdentifier=matching.identifier;
              matching.identifier=item.identifier;
              const baseline=model.state.baseline.devices.find(value=>value.identifier===oldIdentifier);
              if(baseline) baseline.identifier=item.identifier;
              delete model.state.ids.devices[oldIdentifier];
              model.state.ids.devices[item.identifier]=id;
            }
          }
        }
        model.capture(remote);
        await applySettings(model.materialize(remote)); onChange();
      } else model.capture(getSettings());
      const result=await request('sync',{records:model.state.records,automations:true});model.merge(result.records);await apply();
      await persist();display();status.textContent='Synced';onChange();
    } catch(error) {token=previous.token;model=previous.model;status.textContent=String(error.message ?? error);}
    finally {busy=false;}
  }
  document.querySelector('#sync-create').onclick=()=>connect(false);
  document.querySelector('#sync-join').onclick=()=>connect(true);
  document.querySelector('#sync-copy').onclick=async()=>{
    try {await copy(code.value);status.textContent='Code copied';}
    catch {status.textContent='Could not copy the code';}
  };
  document.querySelector('#sync-disconnect').onclick=async()=>{token='';await persist();display();status.textContent='Sync off';onChange();};
  display();status.textContent=token?'Connecting…':'Pair once to share lights and presets';
  const schedule=()=>{clearTimeout(timer);timer=setTimeout(async()=>{await exchange();schedule();},platform==='macos'?5000:8000);};
  schedule();exchange();
  window.addEventListener('online',exchange);
  window.addEventListener('focus',exchange);
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) exchange();});
  return {
    paired(){return Boolean(token);},
    changed(){return capture();},
    async shareAccount(account){
      if(token)await request('account',{type:'put',blob:await sealAccount(token,account)});
    },
    renamePreset(oldName,name){if(token)model.renamePreset(oldName,name);},
    async observe(discovered){if(!token)return;await capture();if(model.observe(discovered)){await apply();exchange();}},
    async pair(identifier,replacement){await applySettings(model.pair(getSettings(),identifier,replacement));await persist();onChange();exchange();},
    async floodlights(args, signal){
      if(!token)throw Error('Sign in to TP-Link in Settings');
      const id=crypto.randomUUID();
      await request('control',{type:'request',id,on:args.on,offAfterSeconds:args.offAfterSeconds ?? null});
      signal?.addEventListener('abort',()=>request('control',{type:'cancel',id}).catch(()=>{}));
      for(let attempt=0;attempt<20 && !signal?.aborted;attempt++) {
        await new Promise(resolve=>setTimeout(resolve,1000));
        const {result}=await request('control',{type:'status',id});
        if(result){if(!result.ok)throw Error(result.message);return result.message;}
      }
      if(signal?.aborted)throw signal.reason;
      throw Error('No answer from your Mac. Sign in to TP-Link in Settings to control floodlights from this phone.');
    },
  };
}
